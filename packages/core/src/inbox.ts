import { createHash } from "node:crypto"
import { mkdirSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { Action, Draft, Message, PendingDraft, SyncStatus, Thread, ThreadDetail, View } from "@inbox/schema"
import { applyAction } from "@inbox/schema"
import { Bus } from "./bus.ts"
import type { PluginHost } from "./plugins.ts"
import type { Provider } from "./provider.ts"
import { Store } from "./store.ts"

const UNDO_LIMIT = 100

export class Inbox {
  readonly bus = new Bus()
  plugins?: PluginHost
  private undo = new Map<string, { threads: Thread[]; unreadIds: string[]; action: Action }>()
  private status: SyncStatus = { state: "idle", pending: 0 }
  private timers: ReturnType<typeof setInterval>[] = []
  private flushing: Promise<void> | null = null
  private options: { undoSendMs?: number } = {}

  readonly providers: Map<string, Provider>
  readonly provider: Provider

  constructor(
    readonly store: Store,
    provider: Provider | Map<string, Provider>,
    readonly attachmentsDir?: string,
  ) {
    // Multi-account: providers keyed by account id; the first is the default for sends
    // and identity. Single-provider callers behave exactly as before ("default").
    this.providers = provider instanceof Map ? provider : new Map([["default", provider]])
    this.provider = this.providers.values().next().value!
    // Append-only ordered log of everything on the bus — the replication source for a second machine later.
    // Best effort: publish runs after the mutation commits, so a logging failure must not
    // propagate back into the API and make a committed action look failed (a retry would duplicate it).
    this.bus.subscribe((event) => {
      if (event.type === "sync.status") return
      try {
        this.store.logEvent(event.type, event)
      } catch (error) {
        console.warn("event log write failed:", error instanceof Error ? error.message : error)
      }
    })
  }

  async start(options: { pollMs?: number; flushMs?: number; snoozeMs?: number; undoSendMs?: number } = {}) {
    this.options = options
    // The sync watermark is per provider account: connecting Gmail to a database that
    // only ever saw the demo provider must import, not skip.
    const providerKey = `synced:${[...this.providers.values()].map((p) => p.account.email || "?").join(",")}`
    if (!this.store.meta(providerKey)) await this.initialSync()
    // Catch up reminders that came due while the server was off or asleep.
    this.wakeSnoozed()
    void this.sendScheduled()
    this.timers.push(setInterval(() => void this.flush(), options.flushMs ?? 1000))
    this.timers.push(setInterval(() => void this.poll(), options.pollMs ?? 15_000))
    this.timers.push(setInterval(() => this.wakeSnoozed(), options.snoozeMs ?? 30_000))
    this.timers.push(setInterval(() => void this.sendScheduled(), options.snoozeMs ?? 30_000))
  }

  // Clear reminders that came due and re-announce them, so clients show them regardless of their own clock.
  // Since clearing sets snoozed_until NULL, querying every past-due row is safe: each thread wakes exactly once,
  // even across restarts or long sleeps.
  wakeSnoozed(now = Date.now()) {
    const woken = this.store.dueSnoozed(now).map((thread) => ({ ...thread, snoozedUntil: null }))
    if (!woken.length) return
    this.store.transaction(() => woken.forEach((thread) => this.store.putThread(thread)))
    woken.forEach((thread) => this.bus.publish({ type: "thread.updated", thread }))
  }

  stop() {
    this.timers.forEach(clearInterval)
    this.timers = []
  }

  async initialSync() {
    this.setStatus({ state: "syncing" })
    for (const [accountId, provider] of this.providers)
      for await (const batch of provider.initialSync()) this.ingest(batch.threads, batch.messages, accountId)
    this.store.setMeta(`synced:${[...this.providers.values()].map((p) => p.account.email || "?").join(",")}`, String(Date.now()))
    this.setStatus({ state: "idle" })
  }

  async poll() {
    for (const [accountId, provider] of this.providers) {
      const batch = await provider.poll().catch((error: Error) => {
        this.setStatus({ state: "offline", message: error.message })
        return null
      })
      if (batch) this.ingest(batch.threads, batch.messages, accountId)
    }
  }

  account() {
    return this.provider.account
  }

  syncStatus() {
    const dead = this.store.deadCount()
    if (dead) return { ...this.status, state: "error" as const, message: `${dead} action${dead === 1 ? "" : "s"} failed permanently`, pending: this.store.pendingCount() }
    return { ...this.status, pending: this.store.pendingCount() }
  }

  list(view: View, limit?: number) {
    return { threads: this.store.listThreads(view, limit), counts: { ...this.store.counts(), drafts: this.store.listDrafts().length } }
  }

  thread(id: string): ThreadDetail | null {
    const thread = this.store.getThread(id)
    return thread ? { ...thread, messages: this.store.messages(id) } : null
  }

  search(query: string, limit?: number) {
    return this.store.search(query, limit)
  }

  act(action: Action) {
    const before = this.store.getThreads(action.threadIds)
    const after = before.map((thread) => applyAction(thread, action))
    // Remember which messages were unread so undoing "read" restores exactly those.
    const unreadIds = action.type === "read" ? before.flatMap((t) => this.store.messages(t.id).filter((m) => m.unread).map((m) => m.id)) : []
    this.store.transaction(() => {
      after.forEach((thread) => this.store.putThread(thread))
      if (action.type === "read" || action.type === "unread")
        after.forEach((thread) => this.store.markMessagesRead(thread.id, action.type === "unread"))
      this.store.enqueue("action", { ...action, accountId: before[0]?.accountId ?? "default" })
    })
    after.forEach((thread) => this.bus.publish({ type: "thread.updated", thread }))
    const undoId = crypto.randomUUID()
    this.undo.set(undoId, { threads: before, unreadIds, action })
    if (this.undo.size > UNDO_LIMIT) this.undo.delete(this.undo.keys().next().value!)
    this.publishStatus()
    void this.flush()
    return { undoId, threads: after }
  }

  revert(undoId: string) {
    const entry = this.undo.get(undoId)
    if (!entry) throw new Error("nothing to undo")
    const before = entry.threads
    this.undo.delete(undoId)
    // Undo only flips the flags the action changed, so later changes (e.g. a reply) survive.
    const reverted = this.store.getThreads(before.map((t) => t.id)).map((now) => {
      const prev = before.find((t) => t.id === now.id)!
      // Only revert flags the original action itself touches: the raw diff cannot
      // tell the action's own changes from later ones, so undoing a star after the
      // conversation was read would otherwise spuriously mark it unread again.
      const inverse = inverseActions(now, prev).filter((a) => UNDO_DOMAINS[entry.action.type]?.includes(a.type))
      return { thread: inverse.reduce(applyAction, now), inverse }
    })
    this.store.transaction(() =>
      reverted.forEach((r) => {
        this.store.putThread(r.thread)
        r.inverse.forEach((action) => {
          if (action.type === "unread" && entry.unreadIds.length) this.store.markMessagesUnread(entry.unreadIds)
          else if (action.type === "read" || action.type === "unread") this.store.markMessagesRead(r.thread.id, action.type === "unread")
          this.store.enqueue("action", { ...action, accountId: before[0]?.accountId ?? "default" })
        })
      }),
    )
    const threads = reverted.map((r) => r.thread)
    threads.forEach((thread) => this.bus.publish({ type: "thread.updated", thread }))
    this.publishStatus()
    void this.flush()
    return { threads }
  }

  drafts() {
    return this.store.listDrafts()
  }

  saveDraft(draft: Draft & { reason?: string }, source: PendingDraft["source"] = "agent") {
    const pending: PendingDraft = { ...draft, id: `draft-${crypto.randomUUID()}`, createdAt: Date.now(), source }
    this.store.putDraft(pending)
    this.bus.publish({ type: "draft.created", draft: pending })
    return pending
  }

  approveDraft(id: string) {
    const existing = this.store.getDraft(id)
    if (!existing) return null
    const draft: Draft = { threadId: existing.threadId, to: existing.to, cc: existing.cc, subject: existing.subject, body: existing.body }
    const result = this.send(draft, () => {
      if (!this.store.deleteDraft(id)) throw new Error("draft already handled")
    })
    this.bus.publish({ type: "draft.removed", id })
    return result
  }

  // Send caller-edited content for a pending draft in one transaction: the draft is
  // consumed atomically with the send, so another window approving or discarding it
  // first makes this fail instead of silently double-sending.
  sendEditedDraft(id: string, edited: Draft) {
    if (!this.store.getDraft(id)) return null
    const result = this.send(edited, () => {
      if (!this.store.deleteDraft(id)) throw new Error("draft already handled")
    })
    this.bus.publish({ type: "draft.removed", id })
    return result
  }

  discardDraft(id: string) {
    if (!this.store.deleteDraft(id)) return false
    this.bus.publish({ type: "draft.removed", id })
    return true
  }

  scheduleSend(draft: Draft, sendAt: number) {
    const id = `sched-${crypto.randomUUID()}`
    this.store.scheduleSend(id, JSON.stringify(draft), sendAt)
    return { id, sendAt }
  }

  cancelScheduledSend(id: string) {
    return this.store.deleteScheduledSend(id)
  }

  listScheduledSends() {
    return this.store.listScheduledSends()
  }

  // Sends due scheduled drafts; the row is deleted in the same transaction as the send,
  // so a crash mid-send can at worst re-queue (same as the outbox), never double-delete.
  async sendScheduled(now = Date.now()) {
    for (const due of this.store.dueScheduledSends(now)) {
      try {
        this.send(JSON.parse(due.draft_json) as Draft, () => {
          if (!this.store.deleteScheduledSend(due.id)) throw new Error("scheduled send already handled")
        }, true)
      } catch (error) {
        console.warn("scheduled send failed:", error instanceof Error ? error.message : error)
      }
    }
  }

  send(draft: Draft, inTx?: () => void, bypassDelay = false) {
    // Undo-send window: the draft is held as a scheduled send for a few seconds so z
    // can cancel it. Persisted in SQLite (restart-safe) with an in-memory timer so it
    // doesn't wait for the 30s sweep; sendScheduled bypasses this to actually deliver.
    const delay = this.options.undoSendMs ?? 0
    if (!bypassDelay && delay > 0) {
      // The source (e.g. an approved pending draft) is consumed atomically with the
      // schedule — approving twice or restarting must never re-queue the draft.
      let scheduledId = ""
      this.store.transaction(() => {
        inTx?.()
        scheduledId = this.scheduleSend(draft, Date.now() + delay).id
      })
      setTimeout(() => void this.sendScheduled(), delay + 150)
      return { thread: null as Thread | null, scheduledId }
    }
    const now = Date.now()
    const existing = draft.threadId ? this.store.getThread(draft.threadId) : null
    const accountProvider = (existing?.accountId && this.providers.get(existing.accountId)) || this.provider
    // Threading headers: Gmail (and other clients) attach replies reliably only when
    // In-Reply-To/References reference the original Message-ID chain.
    if (!draft.inReplyTo && existing) {
      const lastMessage = this.store.messages(existing.id).at(-1)
      if (lastMessage?.headers?.messageId) {
        draft = { ...draft, inReplyTo: lastMessage.headers.messageId, ...(lastMessage.headers.references ? { references: `${lastMessage.headers.references} ${lastMessage.headers.messageId}` } : {}) }
      }
    }
    const threadId = existing?.id ?? `local-${crypto.randomUUID()}`
    const message: Message = {
      id: `local-${crypto.randomUUID()}`,
      threadId,
      from: accountProvider.account,
      to: draft.to,
      cc: draft.cc,
      subject: draft.subject,
      snippet: draft.body.slice(0, 140),
      body: draft.body,
      // Keep the attachment metadata on the local sent copy so the Sent view shows
      // what went out; content itself lives at the provider once sync reconciles.
      ...(draft.attachments?.length
        ? { attachments: draft.attachments.map((a, i) => ({ id: `local-att-${i}-${crypto.randomUUID().slice(0, 8)}`, filename: a.filename, mimeType: a.mimeType, size: Math.round((a.dataBase64.length * 3) / 4) })) }
        : {}),
      date: now,
      unread: false,
    }
    // Locally-sent attachments never get provider-issued ids, so the download
    // endpoint can't fetch them upstream — persist the content up front under the
    // exact cache key the endpoint computes (sha256 of messageId/attachmentId).
    // Best effort with private permissions: mail delivery is primary — if the cache
    // is unwritable the message must still go out (the download just can't be served
    // locally), and other local users must not read outgoing files through a
    // traversable inbox directory.
    const dir = this.attachmentsDir
    if (draft.attachments?.length && dir) {
      try {
        mkdirSync(dir, { recursive: true, mode: 0o700 })
        message.attachments?.forEach((att, i) => {
          const key = createHash("sha256").update(`${message.id}/${att.id}`).digest("hex")
          // Write-then-rename: a partial write (disk full, crash) never becomes a
          // cache entry the endpoint would serve as a corrupt download.
          const tmp = join(dir, `${key}.tmp-${process.pid}`)
          writeFileSync(tmp, Buffer.from(draft.attachments![i]!.dataBase64, "base64"), { mode: 0o600 })
          renameSync(tmp, join(dir, key))
        })
      } catch (error) {
        console.warn("attachment cache write failed:", error instanceof Error ? error.message : error)
      }
    }
    const thread: Thread = existing
      ? { ...existing, messageCount: existing.messageCount + 1, lastDate: now, snippet: message.snippet, sent: true, ...(draft.attachments?.length ? { hasAttachment: true } : {}) }
      : {
          id: threadId,
          subject: draft.subject,
          snippet: message.snippet,
          participants: [accountProvider.account, ...draft.to, ...draft.cc],
          messageCount: 1,
          lastDate: now,
          unread: false,
          starred: false,
          important: true,
          done: true,
          trashed: false,
          sent: true,
          snoozedUntil: null,
          labels: [],
          hasAttachment: false,
        }
    this.store.transaction(() => {
      inTx?.()
      this.store.putThread(thread)
      this.store.putMessage(message)
      this.store.enqueue("send", { ...draft, threadId: existing?.id ?? null, accountId: existing?.accountId ?? "default", __localThreadId: threadId })
    })
    this.bus.publish({ type: "thread.updated", thread })
    this.publishStatus()
    void this.flush()
    return { thread: thread as Thread | null }
  }

  flush() {
    this.flushing ??= this.drain().finally(() => {
      this.flushing = null
    })
    return this.flushing
  }

  private async drain(): Promise<void> {
    const items = this.store.pending()
    if (!items.length) return
    let blocked = false
    for (const item of items) {
      const payload = JSON.parse(item.payload)
      const route = (payload.accountId && this.providers.get(payload.accountId)) || this.provider
      const ok = await (item.kind === "send"
        ? route.send(payload).then((result: { messageId: string; threadId: string }) => {
            // Reconcile provisional ids: a new conversation exists locally as local-<uuid>
            // until the provider mints its real id; rekey so replies and resync attach.
            const target = payload.__localThreadId as string | undefined
            if (!payload.threadId && result.threadId && target && target !== result.threadId) this.store.rekeyThread(target, result.threadId)
          })
        : route.apply(payload)
      ).then(
        () => true,
        (error: Error) => {
          this.setStatus({ state: "offline", message: error.message })
          return false
        },
      )
      if (!ok) {
        this.store.failOutbox(item.id)
        blocked = true
        continue
      }
      this.store.completeOutbox(item.id)
    }
    if (!blocked) this.setStatus({ state: "idle" })
    return this.drain()
  }

  private ingest(threads: Thread[], messages: Message[], accountId = "default") {
    const nsOf = (account: string, id: string) => (account === "default" || id.startsWith(`${account}:`) ? id : `${account}:${id}`)
    const freshThreadIds = new Set(messages.filter((m) => !this.store.hasMessage(nsOf(accountId, m.id))).map((m) => nsOf(accountId, m.threadId)))
    // Multi-account providers can mint colliding ids (two Gmail accounts both have a
    // thread "18f…"), so non-default accounts are namespaced. Idempotent: poll re-ingests
    // must not double-prefix. The default account stays bare for single-install simplicity.
    const ns = (id: string) => (accountId === "default" || id.startsWith(`${accountId}:`) ? id : `${accountId}:${id}`)
    threads = threads.map((thread) => {
      const stored = this.store.getThread(ns(thread.id))
      // Local-only state survives provider refreshes: snoozes, reminders and local
      // labels are ours, and done/trash may have been applied locally but not yet synced.
      const preserve = stored ? { snoozedUntil: stored.snoozedUntil, snoozeMode: stored.snoozeMode, labels: stored.labels, done: stored.done, trashed: stored.trashed } : {}
      // A new reply unarchives: keeping the old done flag would hide the reply in Done.
      const unarchive = freshThreadIds.has(ns(thread.id)) && stored?.done ? { done: false, trashed: false } : {}
      return { ...thread, ...preserve, ...unarchive, accountId, id: ns(thread.id) }
    })
    messages = messages.map((message) => ({ ...message, accountId, id: ns(message.id), threadId: ns(message.threadId) }))
    // Only notify plugins about messages we haven't stored before.
    const fresh = messages.filter((message) => !this.store.hasMessage(message.id))
    const classified = this.plugins
      ? threads.map((thread) => {
          const verdict = this.plugins!.classify(thread)
          return verdict === undefined || verdict === thread.important ? thread : { ...thread, important: verdict }
        })
      : threads
    // "Remind me if no reply": a fresh incoming message from anyone else on the thread
    // means the reply arrived, so the pending reminder cancels automatically.
    const selfEmail = this.provider.account.email.toLowerCase()
    const replied = new Set(
      fresh.filter((m) => m.from.email.toLowerCase() !== selfEmail).map((m) => m.threadId),
    )
    const cancel = (thread: Thread) =>
      replied.has(thread.id) && thread.snoozeMode === "if_no_reply" && thread.snoozedUntil !== null
        ? { ...thread, snoozedUntil: null }
        : thread
    const merged = classified.map(cancel)
    // Replies can arrive without a thread object in the batch (incremental sync);
    // cancellation must apply to the stored thread regardless.
    for (const threadId of replied) {
      if (merged.some((t) => t.id === threadId)) continue
      const existing = this.store.getThread(threadId)
      if (existing) {
        const cancelled = cancel(existing)
        if (cancelled !== existing) merged.push(cancelled)
      }
    }
    // People who join mid-thread (new recipients, cc additions) become participants,
    // so contact history and sender rules see the whole conversation.
    const withParticipants = merged.map((thread) => {
      const seen = new Set(thread.participants.map((p) => p.email.toLowerCase()))
      const additions: typeof thread.participants = []
      for (const person of messages.filter((m) => m.threadId === thread.id).flatMap((m) => [m.from, ...m.to, ...m.cc])) {
        if (!person.email || seen.has(person.email.toLowerCase())) continue
        seen.add(person.email.toLowerCase())
        additions.push(person)
      }
      if (!additions.length) return thread
      return { ...thread, participants: [...thread.participants, ...additions] }
    })
    this.store.transaction(() => {
      withParticipants.forEach((thread) => this.store.putThread(thread))
      messages.forEach((message) => this.store.putMessage(message))
    })
    withParticipants.forEach((thread) => this.bus.publish({ type: "thread.updated", thread }))
    if (fresh.length && this.plugins) void this.plugins.notifyReceived(fresh)
  }

  private setStatus(status: Partial<SyncStatus>) {
    this.status = { ...this.status, message: undefined, ...status }
    this.publishStatus()
  }

  private publishStatus() {
    this.bus.publish({ type: "sync.status", status: this.syncStatus() })
  }
}

// Which inverse action types undoing each action may emit. Snooze and done are
// coupled both ways (snooze clears done; done clears the snooze), so they share
// a domain; everything else reverts only its own flag.
const UNDO_DOMAINS: Record<string, Action["type"][]> = {
  star: ["star", "unstar"],
  unstar: ["star", "unstar"],
  read: ["read", "unread"],
  unread: ["read", "unread"],
  done: ["done", "undone", "snooze"],
  undone: ["done", "undone", "snooze"],
  snooze: ["snooze", "done", "undone"],
  trash: ["trash", "untrash"],
  untrash: ["trash", "untrash"],
  label: ["label", "unlabel"],
  unlabel: ["label", "unlabel"],
}

function inverseActions(now: Thread, prev: Thread): Action[] {
  const ids = [now.id]
  const flip = (changed: boolean, on: boolean, yes: Action["type"], no: Action["type"]): Action[] =>
    changed ? [{ type: on ? yes : no, threadIds: ids }] : []
  // Snooze goes first: applying it clears `done`, so the done flip must come after.
  return [
    ...(now.snoozedUntil !== prev.snoozedUntil || now.snoozeMode !== prev.snoozeMode
      ? [{ type: "snooze", threadIds: ids, until: prev.snoozedUntil ?? 0, mode: prev.snoozeMode } as Action]
      : []),
    ...flip(now.done !== prev.done, prev.done, "done", "undone"),
    ...flip(now.trashed !== prev.trashed, prev.trashed, "trash", "untrash"),
    ...flip(now.starred !== prev.starred, prev.starred, "star", "unstar"),
    ...flip(now.unread !== prev.unread, prev.unread, "unread", "read"),
    ...prev.labels.filter((l) => !now.labels.includes(l)).map((label): Action => ({ type: "label", threadIds: ids, label })),
    ...now.labels.filter((l) => !prev.labels.includes(l)).map((label): Action => ({ type: "unlabel", threadIds: ids, label })),
  ]
}
