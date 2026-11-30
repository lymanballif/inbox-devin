import { expect, test } from "bun:test"
import { FakeProvider, Inbox, Store } from "@inbox/core"
import type { Message, Thread } from "@inbox/schema"

async function setup(extra = 20) {
  const provider = new FakeProvider({ now: Date.UTC(2026, 10, 29, 12), extra })
  const inbox = new Inbox(new Store(), provider)
  await inbox.initialSync()
  return { inbox, provider }
}

test("initial sync splits important and other", async () => {
  const { inbox } = await setup()
  const important = inbox.list("important")
  expect(important.threads.length).toBeGreaterThan(5)
  expect(important.threads.every((t) => t.important && !t.done)).toBe(true)
  expect(important.threads[0]!.subject).toBe("Sunday afternoon")
  expect(important.counts.other).toBeGreaterThan(0)
})

test("done applies locally, emits, queues outbox, and replays to provider", async () => {
  const { inbox, provider } = await setup()
  const events: string[] = []
  inbox.bus.subscribe((event) => events.push(event.type))
  const id = inbox.list("important").threads[0]!.id
  const result = inbox.act({ type: "done", threadIds: [id] })
  expect(inbox.list("important").threads.some((t) => t.id === id)).toBe(false)
  expect(inbox.list("done").threads.some((t) => t.id === id)).toBe(true)
  expect(events).toContain("thread.updated")
  await inbox.flush()
  expect(provider.applied).toEqual([{ type: "done", threadIds: [id], accountId: "default" }])
  expect(inbox.syncStatus().pending).toBe(0)

  inbox.revert(result.undoId)
  expect(inbox.list("important").threads.some((t) => t.id === id)).toBe(true)
  await inbox.flush()
  expect(provider.applied.at(-1)).toEqual({ type: "undone", threadIds: [id], accountId: "default" })
})

test("offline provider keeps actions queued", async () => {
  const { inbox, provider } = await setup()
  provider.apply = () => Promise.reject(new Error("offline"))
  const id = inbox.list("important").threads[0]!.id
  inbox.act({ type: "star", threadIds: [id] })
  await inbox.flush()
  expect(inbox.syncStatus()).toMatchObject({ state: "offline", pending: 1 })
  expect(inbox.thread(id)!.starred).toBe(true)
})

test("search uses FTS with prefix matching", async () => {
  const { inbox } = await setup()
  expect(inbox.search("ramen").map((t) => t.subject)).toEqual(["Lunch?"])
  expect(inbox.search("menu boa").map((t) => t.subject)).toContain("Wren & Fox menu boards")
  expect(inbox.search('"; DROP')).toEqual([])
})

test("snooze hides a thread until the time passes", async () => {
  const { inbox } = await setup()
  const id = inbox.list("important").threads[0]!.id
  inbox.act({ type: "snooze", threadIds: [id], until: Date.now() + 60_000 })
  expect(inbox.list("important").threads.some((t) => t.id === id)).toBe(false)
  expect(inbox.list("snoozed").threads.some((t) => t.id === id)).toBe(true)
})

test("send appends to an existing thread and queues delivery", async () => {
  const { inbox, provider } = await setup()
  const id = inbox.list("important").threads[0]!.id
  inbox.send({ threadId: id, to: [{ name: "", email: "sasha@cloudbox.example" }], cc: [], subject: "Re: Sunday afternoon", body: "Yes please!" })
  expect(inbox.thread(id)!.messages.at(-1)!.body).toBe("Yes please!")
  await inbox.flush()
  expect(provider.sent).toHaveLength(1)
})

test("list and search stay fast on a large mailbox", async () => {
  const { inbox } = await setup(20_000)
  const listStart = performance.now()
  inbox.list("other", 500)
  const listMs = performance.now() - listStart
  const searchStart = performance.now()
  inbox.search("invoice")
  const searchMs = performance.now() - searchStart
  expect(listMs).toBeLessThan(50)
  expect(searchMs).toBeLessThan(50)
}, 60_000)

test("undo only reverts the action's flags, keeping a later reply", async () => {
  const { inbox } = await setup()
  const id = inbox.list("important").threads[0]!.id
  const { undoId } = inbox.act({ type: "star", threadIds: [id] })
  inbox.send({ threadId: id, to: [{ name: "", email: "a@example.com" }], cc: [], subject: "Re", body: "later reply" })
  const count = inbox.thread(id)!.messageCount
  inbox.revert(undoId)
  expect(inbox.thread(id)).toMatchObject({ starred: false, messageCount: count, sent: true, snippet: "later reply" })
})

test("wakeSnoozed re-announces threads whose reminder came due", async () => {
  const { inbox } = await setup()
  const id = inbox.list("important").threads[0]!.id
  const due = Date.now() + 1000
  inbox.act({ type: "snooze", threadIds: [id], until: due })
  const woken: string[] = []
  inbox.bus.subscribe((event) => event.type === "thread.updated" && woken.push(event.thread.id))
  inbox.wakeSnoozed(due - 1)
  expect(woken).toEqual([])
  inbox.wakeSnoozed(due)
  expect(woken).toEqual([id])
  expect(inbox.thread(id)!.snoozedUntil).toBeNull()
})

test("undoing a snooze on a done thread keeps it done", async () => {
  const { inbox } = await setup()
  const id = inbox.list("important").threads[0]!.id
  inbox.act({ type: "done", threadIds: [id] })
  const { undoId } = inbox.act({ type: "snooze", threadIds: [id], until: Date.now() + 60_000 })
  inbox.revert(undoId)
  expect(inbox.thread(id)).toMatchObject({ done: true })
  expect(inbox.list("done").threads.some((t) => t.id === id)).toBe(true)
})

test("undoing read restores only the messages that were unread", async () => {
  const { inbox } = await setup()
  const thread = inbox.list("important").threads.find((t) => t.unread && t.messageCount > 1)!
  const unreadBefore = inbox.thread(thread.id)!.messages.map((m) => m.unread)
  const { undoId } = inbox.act({ type: "read", threadIds: [thread.id] })
  inbox.revert(undoId)
  expect(inbox.thread(thread.id)!.messages.map((m) => m.unread)).toEqual(unreadBefore)
  expect(unreadBefore).toContain(false)
})

test("agent drafts stay pending until approved or discarded", async () => {
  const { inbox, provider } = await setup()
  const draft = inbox.saveDraft({ threadId: null, to: [{ name: "", email: "sam@example.com" }], cc: [], subject: "Check in", body: "Ready?" })
  await inbox.flush()
  expect(provider.sent).toHaveLength(0)
  expect(inbox.drafts().map((d) => d.id)).toEqual([draft.id])

  const approved = inbox.approveDraft(draft.id)
  await inbox.flush()
  expect(approved?.thread!.sent).toBe(true)
  expect(provider.sent).toHaveLength(1)
  expect(inbox.drafts()).toHaveLength(0)
  expect(inbox.approveDraft(draft.id)).toBeNull()

  const second = inbox.saveDraft({ threadId: null, to: [{ name: "", email: "sam@example.com" }], cc: [], subject: "Drop", body: "Never mind" })
  expect(inbox.discardDraft(second.id)).toBe(true)
  expect(inbox.drafts()).toHaveLength(0)
  expect(provider.sent).toHaveLength(1)
})

test("approveDraft rolls back draft deletion if writing the message fails", async () => {
  const { inbox } = await setup()
  const draft = inbox.saveDraft({ threadId: null, to: [{ name: "", email: "sam@example.com" }], cc: [], subject: "Keep", body: "Retry me" })
  const orig = inbox.store.putMessage.bind(inbox.store)
  inbox.store.putMessage = () => {
    throw new Error("disk full")
  }
  expect(() => inbox.approveDraft(draft.id)).toThrow("disk full")
  inbox.store.putMessage = orig
  expect(inbox.drafts().map((d) => d.id)).toEqual([draft.id])
})

test("failed outbox items back off and later items are not blocked", async () => {
  const { inbox, provider } = await setup()
  const first = inbox.list("important").threads[0]!.id
  const second = inbox.list("important").threads[1]!.id
  let failFirst = true
  const applied: string[] = []
  provider.apply = (action) => {
    if (failFirst && action.threadIds[0] === first) return Promise.reject(new Error("rejected"))
    applied.push(action.threadIds[0]!)
    return Promise.resolve()
  }
  inbox.act({ type: "star", threadIds: [first] })
  inbox.act({ type: "star", threadIds: [second] })
  await inbox.flush()
  // The failing item stays queued but the one behind it was still delivered.
  expect(applied).toContain(second)
  expect(inbox.syncStatus().pending).toBe(1)
  // Backoff: an immediate re-flush does not retry the failed item yet.
  failFirst = false
  await inbox.flush()
  expect(applied).not.toContain(first)
})

test("outbox items give up after the max attempts and surface an error state", async () => {
  const { inbox } = await setup()
  inbox.store.enqueue("action", { type: "star", threadIds: ["t1"] })
  const item = inbox.store.pending()[0]!
  for (let i = 0; i < 8; i++) inbox.store.failOutbox(item.id)
  expect(inbox.store.pending()).toHaveLength(0)
  expect(inbox.store.deadCount()).toBe(1)
  expect(inbox.syncStatus().state).toBe("error")
  expect(inbox.syncStatus().message).toMatch(/failed permanently/)
})

test("wakeSnoozed catches reminders that expired while the server was down", async () => {
  const { inbox } = await setup()
  const id = inbox.list("important").threads[0]!.id
  inbox.act({ type: "snooze", threadIds: [id], until: Date.now() - 1000 })
  const woken: string[] = []
  inbox.bus.subscribe((event) => event.type === "thread.updated" && woken.push(event.thread.id))
  inbox.wakeSnoozed()
  expect(woken).toEqual([id])
  expect(inbox.list("important").threads.some((t) => t.id === id)).toBe(true)
  // Not re-announced on the next pass.
  woken.length = 0
  inbox.wakeSnoozed()
  expect(woken).toEqual([])
})

test("plugins classify at ingest, receive new messages, and run commands", async () => {
  const { mkdtempSync, writeFileSync } = await import("node:fs")
  const { tmpdir } = await import("node:os")
  const { join } = await import("node:path")
  const { PluginHost } = await import("@inbox/core")
  const dir = mkdtempSync(join(tmpdir(), "inbox-plugins-"))
  writeFileSync(
    join(dir, "test-plugin.ts"),
    `export default {
      name: "test-plugin",
      classify(thread) { if (thread.subject === "Lunch?") return false },
      onMessageReceived(message, inbox) { globalThis.__received = (globalThis.__received ?? 0) + 1 },
      commands: [{ id: "mark-all-read", title: "Mark everything read", run(inbox) {
        const ids = inbox.list("important").threads.filter((t) => t.unread).map((t) => t.id)
        if (ids.length) inbox.act({ type: "read", threadIds: ids })
      } }],
    }`,
  )
  writeFileSync(join(dir, "broken.ts"), `throw new Error("bad plugin")`)

  const provider = new FakeProvider({ now: Date.UTC(2026, 10, 29, 12), extra: 5 })
  const inbox = new Inbox(new Store(), provider)
  const host = await PluginHost.load(dir, inbox)
  inbox.plugins = host
  expect(host.errors).toHaveLength(1)
  expect(host.errors[0]!.error).toBe("bad plugin")

  await inbox.initialSync()
  // classify demoted "Lunch?" out of important.
  expect(inbox.list("important").threads.some((t) => t.subject === "Lunch?")).toBe(false)
  expect(inbox.list("other").threads.some((t) => t.subject === "Lunch?")).toBe(true)
  // onMessageReceived fired for freshly ingested messages.
  expect((globalThis as never as { __received: number }).__received).toBeGreaterThan(0)
  // info lists commands and the load error.
  const info = host.info()
  expect(info.find((p) => p.name === "test-plugin")!.commands[0]).toEqual({ id: "mark-all-read", title: "Mark everything read" })
  // runCommand executes against the live inbox.
  expect(inbox.list("important").threads.some((t) => t.unread)).toBe(true)
  expect(await host.runCommand("mark-all-read")).toBe(true)
  expect(inbox.list("important").threads.some((t) => t.unread)).toBe(false)
  expect(await host.runCommand("missing")).toBe(false)
  delete (globalThis as never as { __received?: number }).__received
})

test("event log records thread updates in order", async () => {
  const { inbox } = await setup()
  const before = inbox.store.events().map((e) => e.id).at(-1) ?? 0
  const id = inbox.list("important").threads[0]!.id
  inbox.act({ type: "star", threadIds: [id] })
  const entries = inbox.store.events(before)
  expect(entries.length).toBeGreaterThan(0)
  expect(entries.at(-1)!.type).toBe("thread.updated")
  expect(JSON.parse(entries.at(-1)!.payload).thread.id).toBe(id)
  expect(entries.map((e) => e.id)).toEqual([...entries.map((e) => e.id)].sort((a, b) => a - b))
})

test("sendEditedDraft consumes the draft atomically and 404s once handled", async () => {
  const { inbox } = await setup()
  const draft = inbox.saveDraft({ threadId: null, to: [{ name: "", email: "a@b.c" }], cc: [], subject: "Hi", body: "original" }, "agent")
  const edited = { threadId: null, to: [{ name: "", email: "a@b.c" }], cc: [], subject: "Hi", body: "edited body" }
  const result = inbox.sendEditedDraft(draft.id, edited)!
  expect(result).not.toBeNull()
  expect(inbox.drafts().find((d) => d.id === draft.id)).toBeUndefined()
  expect(inbox.thread(result.thread!.id)!.messages.at(-1)!.body).toBe("edited body")
  // a second window racing to send the same draft now fails instead of double-sending
  expect(inbox.sendEditedDraft(draft.id, edited)).toBeNull()
})

test("if_no_reply snooze cancels when a reply arrives", async () => {
  const { inbox } = await setup()
  const thread = inbox.list("important").threads[0]!
  inbox.act({ type: "snooze", threadIds: [thread.id], until: Date.now() + 3_600_000, mode: "if_no_reply" })
  expect(inbox.thread(thread.id)!.snoozeMode).toBe("if_no_reply")
  expect(inbox.thread(thread.id)!.snoozedUntil).not.toBeNull()
  // a reply from the other party cancels the reminder
  const reply = inbox.thread(thread.id)!.messages[0]!
  ;(inbox as unknown as { ingest: (t: Thread[], m: Message[]) => void }).ingest([], [
    { ...reply, id: `m-reply-${crypto.randomUUID()}`, from: { name: "Them", email: "them@example.com" }, date: Date.now() },
  ])
  expect(inbox.thread(thread.id)!.snoozedUntil).toBeNull()
})

test("if_no_reply snooze survives the user's own messages", async () => {
  const { inbox } = await setup()
  const thread = inbox.list("important").threads[0]!
  inbox.act({ type: "snooze", threadIds: [thread.id], until: Date.now() + 3_600_000, mode: "if_no_reply" })
  const own = inbox.thread(thread.id)!.messages[0]!
  ;(inbox as unknown as { ingest: (t: Thread[], m: Message[]) => void }).ingest([], [
    { ...own, id: `m-own-${crypto.randomUUID()}`, from: inbox.account(), date: Date.now() },
  ])
  expect(inbox.thread(thread.id)!.snoozedUntil).not.toBeNull()
})

test("scheduled sends go out when due and are consumed atomically", async () => {
  const { inbox } = await setup()
  const draft = { threadId: null, to: [{ name: "", email: "later@example.com" }], cc: [], subject: "Later", body: "send me later" }
  const future = inbox.scheduleSend(draft, Date.now() + 3_600_000)
  await inbox.sendScheduled()
  expect(inbox.list("sent").threads.some((t) => t.subject === "Later")).toBe(false)
  const due = inbox.scheduleSend(draft, Date.now() - 1000)
  await inbox.sendScheduled()
  expect(inbox.list("sent").threads.some((t) => t.subject === "Later")).toBe(true)
  expect(inbox.listScheduledSends().some((s) => s.id === due.id)).toBe(false)
  expect(inbox.listScheduledSends().some((s) => s.id === future.id)).toBe(true)
  // a second pass does not double-send
  const sentCount = inbox.list("sent").threads.filter((t) => t.subject === "Later").length
  await inbox.sendScheduled()
  expect(inbox.list("sent").threads.filter((t) => t.subject === "Later").length).toBe(sentCount)
})

test("contacts are built from ingested mail and ranked by frequency", async () => {
  const { inbox } = await setup()
  const contacts = inbox.store.searchContacts("")
  expect(contacts.length).toBeGreaterThan(0)
  const first = inbox.list("important").threads[0]!.participants[0]!
  const hits = inbox.store.searchContacts(first.email.slice(0, 4))
  expect(hits.some((c) => c.email === first.email.toLowerCase())).toBe(true)
})

test("undoing a star does not revert a later read", async () => {
  const { inbox } = await setup()
  const thread = inbox.list("important").threads.find((t) => t.unread)!
  const { undoId } = inbox.act({ type: "star", threadIds: [thread.id] })
  inbox.act({ type: "read", threadIds: [thread.id] })
  inbox.revert(undoId)
  const reverted = inbox.thread(thread.id)!
  expect(reverted.starred).toBe(false)
  expect(reverted.unread).toBe(false)
  expect(inbox.thread(thread.id)!.messages.every((m) => !m.unread)).toBe(true)
})
