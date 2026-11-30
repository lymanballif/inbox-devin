import { batch } from "solid-js"
import { createStore } from "solid-js/store"
import { createClient } from "@inbox/client"
import type { Action, ActionType, Address, Draft, PendingDraft, SyncStatus, Thread, ThreadDetail, View } from "@inbox/schema"
import { applyAction, threadInView, views } from "@inbox/schema"

export const client = createClient()

export type Overlay = "palette" | "help" | "snooze" | "label" | "ask" | "drafts" | "pair" | "briefing" | "snippets" | "signature" | null
export type ComposeState = { threadId: string | null; to: string; cc: string; subject: string; body: string; draftId?: string; attachments?: { filename: string; mimeType: string; dataBase64: string }[] }

export const splits: View[] = ["important", "other"]
export const viewNames: Record<View, string> = {
  important: "Important",
  other: "Other",
  starred: "Starred",
  snoozed: "Reminders",
  sent: "Sent",
  done: "Done",
  trash: "Trash",
}

const [state, setState] = createStore({
  view: "important" as View,
  threads: [] as Thread[],
  counts: Object.fromEntries(views.map((v) => [v, 0])) as Record<View, number>,
  cursor: 0,
  selected: [] as string[],
  openId: null as string | null,
  details: {} as Record<string, ThreadDetail>,
  search: null as { query: string; threads: Thread[] } | null,
  overlay: null as Overlay,
  compose: null as ComposeState | null,
  toast: null as { text: string; undoId?: string } | null,
  account: { name: "", email: "" } as Address,
  sync: { state: "idle", pending: 0 } as SyncStatus,
  answer: null as string | null,
  drafts: [] as PendingDraft[],
  connected: false,
  pluginCommands: [] as { id: string; title: string }[],
  pairing: null as { url: string; svg: string } | null,
  briefing: null as BriefingState | null,
  sidebar: false,
  sidebarThreads: [] as Thread[],
  sidebarContact: null as { email: string; name: string } | null,
  snippetList: [] as import("@inbox/schema").Snippet[],
  undoableSend: null as { id: string; expiresAt: number; at: number; draft: Draft } | null,
  accountFilter: null as string | null,
  signature: "",
})

export { state }

const listCache = new Map<View, Thread[]>()
const undoStack: string[] = []
const undoTimestamps = new Map<string, number>()
let toastTimer: ReturnType<typeof setTimeout> | undefined

export const visible = () => {
  const all = state.search?.threads ?? state.threads
  return state.accountFilter ? all.filter((t) => (t.accountId ?? "default") === state.accountFilter) : all
}
export const accounts = () => [...new Set(state.threads.map((t) => t.accountId ?? "default"))]
export const current = () => visible()[state.cursor]
export const targets = () => (state.openId ? [state.openId] : state.selected.length ? state.selected : current() ? [current()!.id] : [])

export async function boot() {
  void loadSignature()
  client.subscribe(
    onEvent,
    () => {
      // On reconnect the stream replayed nothing, so re-pull the view and drafts we may have missed.
      // Skip the first connect: boot() is already pulling everything.
      if (everConnected && !state.connected) void resync()
      everConnected = true
      setState("connected", true)
    },
    () => setState("connected", false),
  )
  const [status, pending] = await Promise.all([client.status(), client.drafts(), loadView(state.view)])
  setState({ account: status.account, sync: status.sync, drafts: pending.drafts })
  splits.filter((v) => v !== state.view).forEach((v) => void prefetchView(v))
  const plugins = await client.plugins().catch(() => null)
  if (plugins) setState("pluginCommands", plugins.plugins.flatMap((p) => p.commands))
}

let everConnected = false

async function resync() {
  // Refresh in place: keep the cursor, selection and open thread where the user left them.
  const [pending, result] = await Promise.all([client.drafts(), client.threads(state.view)])
  listCache.set(state.view, result.threads)
  batch(() => {
    setState({ drafts: pending.drafts, threads: result.threads, counts: result.counts })
    if (state.cursor >= result.threads.length) setState("cursor", Math.max(0, result.threads.length - 1))
  })
  const openId = state.openId
  if (openId) void client.thread(openId).then((detail) => detail && setState("details", openId, detail))
}

export async function loadView(view: View) {
  const cached = listCache.get(view)
  batch(() => {
    setState({ view, cursor: 0, selected: [], openId: null, search: null })
    if (cached) setState("threads", cached)
  })
  const result = await client.threads(view)
  listCache.set(view, result.threads)
  if (state.view !== view) return
  batch(() => {
    setState({ threads: result.threads, counts: result.counts })
    if (state.cursor >= result.threads.length) setState("cursor", Math.max(0, result.threads.length - 1))
  })
  prefetchAround()
}

async function prefetchView(view: View) {
  const result = await client.threads(view)
  listCache.set(view, result.threads)
  setState("counts", result.counts)
}

export function move(delta: number, extend = false) {
  const list = visible()
  if (!list.length) return
  const next = Math.min(list.length - 1, Math.max(0, state.cursor + delta))
  batch(() => {
    if (extend) {
      const ids = new Set(state.selected)
      ids.add(list[state.cursor]!.id)
      ids.add(list[next]!.id)
      setState("selected", [...ids])
    }
    setState("cursor", next)
    if (state.openId) setState("openId", list[next]!.id)
  })
  prefetchAround()
  if (state.openId) markReadOnOpen()
}

export function setCursorByThread(id: string) {
  const index = visible().findIndex((t) => t.id === id)
  if (index >= 0) setState("cursor", index)
}

export function setCursor(index: number) {
  setState("cursor", index)
  prefetchAround()
}

export function toggleSelect() {
  const id = current()?.id
  if (!id) return
  setState("selected", (ids) => (ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id]))
}

export function clearSelection() {
  setState("selected", [])
}

export function open(index = state.cursor) {
  const thread = visible()[index]
  if (!thread) return
  batch(() => setState({ cursor: index, openId: thread.id }))
  void ensureDetail(thread.id)
  markReadOnOpen()
}

// Open a thread by id even when it is not in the current visible list (briefing, deep links).
export function openThreadById(id: string) {
  if (state.search) endSearch()
  const index = visible().findIndex((t) => t.id === id)
  batch(() => setState({ openId: id, selected: [], ...(index >= 0 ? { cursor: index } : {}) }))
  void ensureDetail(id)
  markReadOnOpen()
}

export function close() {
  setState("openId", null)
}

function markReadOnOpen() {
  const id = state.openId
  const thread = id ? (findThread(id) as Thread | null) : null
  if (thread?.unread) void act("read", { silent: true, ids: [thread.id] })
}

export async function ensureDetail(id: string) {
  if (state.details[id]) return state.details[id]
  const detail = await client.thread(id)
  setState("details", id, detail)
  return detail
}

function prefetchAround() {
  const list = visible()
  ;[state.cursor, state.cursor + 1, state.cursor - 1].forEach((i) => {
    const t = list[i]
    if (t && !state.details[t.id]) void ensureDetail(t.id)
  })
}

const verbs: Partial<Record<ActionType, string>> = {
  done: "Marked done",
  undone: "Moved to inbox",
  trash: "Trashed",
  star: "Starred",
  unstar: "Unstarred",
  unread: "Marked unread",
  read: "Marked read",
  label: "Labeled",
  snooze: "Reminder set",
}

let actsInFlight = 0
const actWaiters: (() => void)[] = []

export async function act(type: ActionType, options: { silent?: boolean; ids?: string[]; label?: string; until?: number; mode?: "always" | "if_no_reply" } = {}) {
  const ids = options.ids ?? targets()
  if (!ids.length) return
  actsInFlight++
  try {
    return await actInner(type, options, ids)
  } finally {
    actsInFlight--
    if (!actsInFlight) actWaiters.splice(0).forEach((resolve) => resolve())
  }
}

async function actInner(type: ActionType, options: { silent?: boolean; ids?: string[]; label?: string; until?: number; mode?: "always" | "if_no_reply" }, ids: string[]) {
  const action: Action = { type, threadIds: ids, label: options.label, until: options.until, mode: options.mode }
  const wasOpen = state.openId
  const wasVisible = wasOpen !== null && visible().some((t) => t.id === wasOpen)
  applyLocal(ids.flatMap((id) => findThread(id) ?? []).map((t) => applyAction(t, action)))
  setState("selected", [])
  // Only move off the open thread when this action actually removed it from the visible
  // list. A thread opened outside the list (briefing, deep link) stays open — marking it
  // read must not close it or jump the view to another conversation.
  if (wasOpen && wasVisible && !visible().some((t) => t.id === wasOpen)) {
    const next = visible()[state.cursor]
    setState("openId", next ? next.id : null)
    if (next) {
      void ensureDetail(next.id)
      markReadOnOpen()
    }
  }
  const result = await client.act(action).catch((error: Error) => {
    showToast(`Failed: ${error.message}`)
    void loadView(state.view)
    return null
  })
  if (!result || options.silent) return
  undoStack.push(result.undoId)
  undoTimestamps.set(result.undoId, Date.now())
  showToast(`${verbs[type] ?? "Done"}${ids.length > 1 ? ` · ${ids.length} conversations` : ""}`, result.undoId)
}

export async function undo() {
  // z undoes the most recent thing: a still-pending send cancels only when nothing newer
  // (like archiving a conversation) happened after it. A failed cancel means the mail
  // already went out — report that instead of silently undoing an older action.
  const pendingSend = state.undoableSend
  const lastActionAt = Math.max(0, ...undoTimestamps.values())
  if (pendingSend && Date.now() < pendingSend.expiresAt && pendingSend.at >= lastActionAt) {
    setState("undoableSend", null)
    const cancelled = await client.cancelScheduledSend(pendingSend.id).then(() => true, () => false)
    if (cancelled) {
      // Restore the composer with the draft so the user can correct and resend —
      // the cancelled copy would otherwise be unrecoverable.
      const d = pendingSend.draft
      setState("compose", { threadId: d.threadId ?? null, to: d.to.map((p) => p.email).join(", "), cc: d.cc.map((p) => p.email).join(", "), subject: d.subject, body: d.body, ...(d.attachments?.length ? { attachments: d.attachments } : {}) })
      return showToast("Send cancelled — edit and resend")
    }
    return showToast("Already sent — too late to undo")
  }
  // Fast typists press z before the action's server roundtrip lands — wait for it,
  // otherwise the undo entry isn't on the stack yet and z reverts the wrong action.
  if (actsInFlight) await new Promise<void>((resolve) => actWaiters.push(resolve))
  const id = undoStack.pop()
  undoTimestamps.delete(id ?? "")
  if (!id) return showToast("Nothing to undo")
  const result = await client.undo(id).catch(() => null)
  if (!result) return showToast("Nothing to undo")
  applyLocal(result.threads)
  showToast("Undone")
}

export function toggle(on: ActionType, off: ActionType, flag: (t: Thread) => boolean) {
  const ids = targets()
  const first = findThread(ids[0] ?? "")
  if (!first) return
  void act(flag(first) ? off : on, { ids })
}

function findThread(id: string) {
  return visible().find((t) => t.id === id) ?? state.details[id] ?? null
}

// Merge threads into the visible list: keep the cursor on the same row index (Superhuman
// behaviour: archiving moves you to the next conversation) and re-sort inserted threads.
function applyLocal(updated: Thread[]) {
  batch(() => {
    updated.forEach((thread) => {
      if (state.details[thread.id]) setState("details", thread.id, (d) => ({ ...d, ...thread, messages: d.messages }))
      listCache.forEach((list, view) => listCache.set(view, merge(list, thread, view)))
      if (state.search) setState("search", "threads", (list) => list.map((t) => (t.id === thread.id ? thread : t)))
      setState("threads", (list) => merge(list, thread, state.view))
    })
    const length = visible().length
    if (state.cursor >= length) setState("cursor", Math.max(0, length - 1))
    setState("counts", recount())
  })
}

function merge(list: Thread[], thread: Thread, view: View) {
  const index = list.findIndex((t) => t.id === thread.id)
  const belongs = threadInView(thread, view)
  if (index >= 0 && !belongs) return list.filter((t) => t.id !== thread.id)
  if (index >= 0) return list.map((t) => (t.id === thread.id ? thread : t))
  if (!belongs) return list
  const at = list.findIndex((t) => t.lastDate < thread.lastDate)
  return at < 0 ? [...list, thread] : [...list.slice(0, at), thread, ...list.slice(at)]
}

function recount() {
  return { ...state.counts, ...Object.fromEntries([...listCache].map(([view, list]) => [view, list.length])) }
}

function onEvent(event: Parameters<Parameters<typeof client.subscribe>[0]>[0]) {
  if (event.type === "sync.status") return setState("sync", event.status)
  if (event.type === "draft.created")
    return setState("drafts", (list) => (list.some((d) => d.id === event.draft.id) ? list : [event.draft, ...list]))
  if (event.type === "draft.removed") return setState("drafts", (list) => list.filter((d) => d.id !== event.id))
  if (event.type === "thread.updated") {
    const id = event.thread.id
    if (state.details[id] && state.details[id]!.messageCount !== event.thread.messageCount)
      void client.thread(id).then((detail) => setState("details", id, detail))
    return applyLocal([event.thread])
  }
}

let searchSeq = 0

export async function runSearch(query: string) {
  const seq = ++searchSeq
  if (!query.trim()) return setState("search", { query, threads: [] })
  const result = await client.search(query).catch(() => null)
  // A newer keystroke or a cancelled search supersedes this response.
  if (!result || seq !== searchSeq || !state.search) return
  setState({ search: { query, threads: result.threads }, cursor: 0 })
}

export function startSearch() {
  batch(() => setState({ search: { query: "", threads: [] }, cursor: 0, openId: null, selected: [] }))
}

export function endSearch() {
  searchSeq++
  batch(() => setState({ search: null, cursor: 0, openId: null, selected: [] }))
}

export type BriefingState = { generatedAt: number; summary: string; items: { threadId: string; reason: string; subject: string; participants: { name: string; email: string }[] }[] }

export async function openBriefing() {
  setOverlay("briefing")
  setState("briefing", null)
  setState("briefing", await client.briefing().catch(() => null))
}

export function setOverlay(overlay: Overlay) {
  setState({ overlay, answer: overlay === "ask" ? null : state.answer })
  if (overlay === "pair") void client.pairing().then((p) => setState("pairing", p), () => setState("pairing", null))
}

export function showToast(text: string, undoId?: string) {
  clearTimeout(toastTimer)
  setState("toast", { text, undoId })
  toastTimer = setTimeout(() => setState("toast", null), 4000)
}

export async function startCompose(kind: "new" | "reply" | "replyAll" | "forward") {
  if (state.compose) return
  const signature = state.signature ? `\n\n${state.signature}` : ""
  if (kind === "new") return setState("compose", { threadId: null, to: "", cc: "", subject: "", body: signature ? signature.slice(2) : "" })
  const id = state.openId ?? current()?.id
  if (!id) return
  const detail = await ensureDetail(id)
  const last = detail.messages.at(-1)!
  const me = state.account.email
  const replyTo = last.from.email === me ? last.to : [last.from]
  const everyone = [...replyTo, ...last.to, ...last.cc].filter((a, i, all) => a.email !== me && all.findIndex((b) => b.email === a.email) === i)
  const quote = `\n\nOn ${new Date(last.date).toLocaleString()}, ${last.from.name || last.from.email} wrote:\n${last.body.replace(/^/gm, "> ")}`
  const subject = detail.subject.replace(/^(re|fwd):\s*/i, "")
  setState("compose", {
    threadId: kind === "forward" ? null : detail.id,
    to: kind === "forward" ? "" : (kind === "replyAll" ? everyone : replyTo).map((a) => a.email).join(", "),
    cc: "",
    subject: `${kind === "forward" ? "Fwd" : "Re"}: ${subject}`,
    body: kind === "forward" ? signature + quote : (signature ? signature.slice(2) : ""),
  })
}

export function updateCompose(patch: Partial<ComposeState>) {
  setState("compose", (c) => (c ? { ...c, ...patch } : c))
}

export function closeCompose() {
  setState("compose", null)
}

export async function sendCompose() {
  const compose = state.compose
  if (!compose) return
  const split = (value: string) => value.split(/[,;\s]+/).filter(Boolean)
  const draft: Draft = { threadId: compose.threadId, to: split(compose.to).map((email) => ({ name: "", email })), cc: split(compose.cc).map((email) => ({ name: "", email })), subject: compose.subject, body: compose.body , ...(compose.attachments?.length ? { attachments: compose.attachments } : {}) }
  if (!draft.to.length) return showToast("Add a recipient")
  // A half-typed autocomplete token (sas) must not silently become the recipient.
  if (draft.to.some((p) => !p.email.includes("@"))) return showToast("Finish or remove the incomplete recipient")
  setState("compose", null)
  // An edited pending draft is consumed atomically with the send; if another window
  // already approved or discarded it, the send fails and the composer comes back.
  const request = compose.draftId ? client.sendEditedDraft(compose.draftId, draft) : client.send(draft)
  await request.then(
    (result) => {
      const scheduledId = (result as { scheduledId?: string }).scheduledId
      if (scheduledId) {
        setState("undoableSend", { id: scheduledId, expiresAt: Date.now() + 10_000, at: Date.now(), draft })
        showToast("Sending… z to undo")
      } else showToast("Sent")
    },
    (error: Error) => {
      setState("compose", compose)
      showToast(`Send failed: ${error.message}`)
    },
  )
}

export async function scheduleComposeSend(sendAt: number) {
  const compose = state.compose
  if (!compose) return
  const split = (value: string) => value.split(/[,;\s]+/).filter(Boolean)
  const draft: Draft = { threadId: compose.threadId, to: split(compose.to).map((email) => ({ name: "", email })), cc: split(compose.cc).map((email) => ({ name: "", email })), subject: compose.subject, body: compose.body , ...(compose.attachments?.length ? { attachments: compose.attachments } : {}) }
  if (!draft.to.length) return showToast("Add a recipient")
  const sourceDraftId = compose.draftId
  setState("compose", null)
  await client.scheduleSend(draft, sendAt).then(
    async () => {
      // The scheduled edit supersedes the pending draft it came from — leaving it in
      // the approval queue would send the unedited original separately.
      if (sourceDraftId) await client.discardDraft(sourceDraftId).catch(() => {})
      showToast(`Scheduled for ${new Date(sendAt).toLocaleString(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" })}`)
    },
    (error: Error) => {
      setState("compose", compose)
      showToast(`Schedule failed: ${error.message}`)
    },
  )
}

export async function searchContactSuggestions(prefix: string) {
  if (!prefix.trim()) return []
  const result = await client.contacts(prefix.trim()).catch(() => null)
  return result?.contacts ?? []
}

export async function insertSnippet() {
  const snippets = (await client.snippets().catch(() => null))?.snippets ?? []
  if (!snippets.length) return showToast("No snippets yet — create one from the palette")
  return snippets
}

export async function toggleSidebar() {
  if (state.sidebar) {
    setState({ sidebar: false, sidebarContact: null, sidebarThreads: [] })
    return
  }
  const id = targets()[0]
  const thread = (id ? findThread(id) : null) as Thread | null
  const contact = thread?.participants.find((p) => p.email !== state.account?.email) ?? thread?.participants[0]
  if (!contact) return showToast("No contact for this conversation")
  setState({ sidebar: true, sidebarContact: { email: contact.email, name: contact.name }, sidebarThreads: [] })
  const result = await client.contactThreads(contact.email).catch(() => null)
  if (state.sidebarContact?.email === contact.email) setState("sidebarThreads", result?.threads ?? [])
}

export async function openSnippets() {
  if (!state.compose) return showToast("Open the composer to insert a snippet")
  const snippets = (await client.snippets().catch(() => null))?.snippets ?? []
  if (!snippets.length) return showToast("No snippets yet — create one from the palette")
  setState("snippetList", snippets)
  setOverlay("snippets")
}

export async function applySnippet(id: string) {
  const snippet = state.snippetList.find((snip) => snip.id === id)
  const compose = state.compose
  setOverlay(null)
  if (!snippet || !compose) return
  const firstEmail = (compose.to.split(/[,;\s]+/)[0] ?? "").trim()
  // Prefer the contact's real first name over the email username (Hi Tomás, not Hi tomas).
  const contact = firstEmail.includes("@") ? await client.contacts(firstEmail).then((r) => r.contacts.find((c) => c.email.toLowerCase() === firstEmail.toLowerCase()), () => undefined) : undefined
  const firstName = contact?.name.trim().split(/\s/)[0] || firstEmail.split("@")[0] || ""
  const body = snippet.body.replaceAll("{first_name}", firstName)
  updateCompose({ body: compose.body ? `${compose.body}\n${body}` : body, ...(compose.subject ? {} : { subject: snippet.subject }) })
}

export async function createSnippetFromComposer() {
  const compose = state.compose
  if (!compose?.body.trim()) return showToast("Write the snippet body in the composer first")
  const shortcut = compose.body.trim().split(/\s/)[0]?.replace(/[^a-z0-9-]/gi, "").toLowerCase() || "snippet"
  await client.saveSnippet({ shortcut: `${shortcut}-${crypto.randomUUID().slice(0, 8)}`, title: compose.subject || shortcut, subject: compose.subject, body: compose.body })
  showToast("Snippet saved")
}

export async function attachFiles(files: FileList | null) {
  const compose = state.compose
  if (!compose || !files?.length) return
  // Capture the compose session: reads are async, and if the user closes or
  // replaces this draft while a file is being read, the completed read must
  // not land on the replacement message.
  const session = compose
  const attachments = [...(compose.attachments ?? [])]
  for (const file of files) {
    if (file.size > 25 * 1024 * 1024) {
      showToast(`${file.name} exceeds 25 MB`)
      continue
    }
    const buffer = await file.arrayBuffer()
    if (state.compose !== session) return
    let binary = ""
    for (const byte of new Uint8Array(buffer)) binary += String.fromCharCode(byte)
    attachments.push({ filename: file.name, mimeType: file.type || "application/octet-stream", dataBase64: btoa(binary) })
  }
  if (state.compose !== session) return
  updateCompose({ attachments })
}

export function removeAttachment(index: number) {
  const compose = state.compose
  if (!compose?.attachments) return
  updateCompose({ attachments: compose.attachments.filter((_, i) => i !== index) })
}

export async function loadSignature() {
  setState("signature", (await client.signature().catch(() => ({ signature: "" }))).signature)
}

export async function saveSignature(signature: string) {
  if (signature.length > 2000) return showToast("Signature too long — 2000 characters max")
  await client.saveSignature(signature)
  setState("signature", signature)
  setOverlay(null)
  showToast("Signature saved")
}

export function filterAccount(index: number | null) {
  const list = accounts()
  const account = index === null ? null : list[index]
  if (index !== null && !account) return showToast("No such account")
  setState({ accountFilter: account ?? null, cursor: 0, selected: [] })
  showToast(account ? `Account: ${account}` : "All accounts")
}

export async function unsubscribeCurrent() {
  const id = targets()[0]
  if (!id) return
  const result = await client.unsubscribe(id)
  if (result.kind === "oneclick") showToast(result.done ? "Unsubscribed" : "Unsubscribe failed — try the link")
  else if (result.kind === "mailto") showToast("Unsubscribe draft queued — approve it in drafts (g d)")
  else if (result.kind === "link" && result.url) { window.open(result.url, "_blank", "noopener"); showToast("Opened unsubscribe page") }
  else showToast("No unsubscribe link found")
}

export async function teachSplitCurrent(important: boolean) {
  const id = targets()[0]
  const thread = (id ? findThread(id) : null) as Thread | null
  const email = thread?.participants.find((p: { email: string }) => p.email !== state.account?.email)?.email ?? thread?.participants[0]?.email
  if (!email) return
  const result = await client.teachSplit(email, important)
  showToast(`${email} → ${important ? "Important" : "Other"} (${result.reclassified} moved)`)
  void resync()
}

export function editDraft(id: string) {
  const draft = state.drafts.find((d) => d.id === id)
  if (!draft || state.compose) return
  batch(() => {
    setState("overlay", null)
    setState("compose", {
      threadId: draft.threadId,
      to: draft.to.map((a) => a.email).join(", "),
      cc: draft.cc.map((a) => a.email).join(", "),
      subject: draft.subject,
      body: draft.body,
      draftId: draft.id,
      ...(draft.attachments?.length ? { attachments: draft.attachments } : {}),
    })
  })
}

export async function approveDraft(id: string) {
  await client.approveDraft(id).then(
    () => {
      setState("drafts", (list) => list.filter((d) => d.id !== id))
      if (!state.drafts.length && state.overlay === "drafts") setState("overlay", null)
      showToast("Draft approved and sent")
    },
    (error: Error) => showToast(`Approve failed: ${error.message}`),
  )
}

export async function discardDraft(id: string) {
  await client.discardDraft(id).then(
    () => {
      setState("drafts", (list) => list.filter((d) => d.id !== id))
      if (!state.drafts.length && state.overlay === "drafts") setState("overlay", null)
      showToast("Draft discarded")
    },
    (error: Error) => showToast(`Discard failed: ${error.message}`),
  )
}

export async function ask(prompt: string) {
  setState("answer", "Thinking…")
  const result = await client.ask(prompt, state.openId ?? undefined).catch((error: Error) => ({ answer: error.message }))
  setState("answer", result.answer)
}

export function snoozeOptions(now = new Date()) {
  const at = (days: number, hour: number) => {
    const d = new Date(now)
    d.setDate(d.getDate() + days)
    d.setHours(hour, 0, 0, 0)
    return d.getTime()
  }
  const saturday = (6 - now.getDay() + 7) % 7 || 7
  const monday = (1 - now.getDay() + 7) % 7 || 7
  return [
    { label: "Later today", until: now.getTime() + 3 * 3_600_000 },
    { label: "Tomorrow", until: at(1, 8) },
    { label: "This weekend", until: at(saturday, 8) },
    { label: "Next week", until: at(monday, 8) },
  ]
}
