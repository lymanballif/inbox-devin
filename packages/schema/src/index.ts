export type Address = { name: string; email: string }

export type Message = {
  id: string
  threadId: string
  from: Address
  to: Address[]
  cc: Address[]
  subject: string
  snippet: string
  body: string
  date: number
  unread: boolean
}

export type Thread = {
  id: string
  subject: string
  snippet: string
  participants: Address[]
  messageCount: number
  lastDate: number
  unread: boolean
  starred: boolean
  important: boolean
  done: boolean
  trashed: boolean
  sent: boolean
  snoozedUntil: number | null
  labels: string[]
  hasAttachment: boolean
}

export type ThreadDetail = Thread & { messages: Message[] }

export const views = ["important", "other", "starred", "snoozed", "sent", "done", "trash"] as const
export type View = (typeof views)[number]

export const actionTypes = [
  "done",
  "undone",
  "trash",
  "untrash",
  "star",
  "unstar",
  "read",
  "unread",
  "label",
  "unlabel",
  "snooze",
] as const
export type ActionType = (typeof actionTypes)[number]

export type Action = { type: ActionType; threadIds: string[]; label?: string; until?: number }

export type Draft = {
  threadId: string | null
  to: Address[]
  cc: Address[]
  subject: string
  body: string
}

export type PendingDraft = Draft & { id: string; createdAt: number; source: "agent" | "user" }

export type SyncStatus = { state: "idle" | "syncing" | "offline" | "error"; pending: number; message?: string }

export type Event =
  | { type: "thread.updated"; thread: Thread }
  | { type: "thread.removed"; id: string }
  | { type: "draft.created"; draft: PendingDraft }
  | { type: "draft.removed"; id: string }
  | { type: "sync.status"; status: SyncStatus }

export function threadInView(thread: Thread, view: View, now = Date.now()) {
  const snoozed = thread.snoozedUntil !== null && thread.snoozedUntil > now
  if (view === "trash") return thread.trashed
  if (thread.trashed) return false
  if (view === "starred") return thread.starred
  if (view === "sent") return thread.sent
  if (view === "snoozed") return snoozed
  if (view === "done") return thread.done
  if (thread.done || snoozed) return false
  return view === "important" ? thread.important : !thread.important
}

export function applyAction(thread: Thread, action: Action): Thread {
  switch (action.type) {
    case "done":
      return { ...thread, done: true, snoozedUntil: null }
    case "undone":
      return { ...thread, done: false }
    case "trash":
      return { ...thread, trashed: true }
    case "untrash":
      return { ...thread, trashed: false }
    case "star":
      return { ...thread, starred: true }
    case "unstar":
      return { ...thread, starred: false }
    case "read":
      return { ...thread, unread: false }
    case "unread":
      return { ...thread, unread: true }
    case "label":
      return thread.labels.includes(action.label!) ? thread : { ...thread, labels: [...thread.labels, action.label!] }
    case "unlabel":
      return { ...thread, labels: thread.labels.filter((l) => l !== action.label) }
    case "snooze":
      return { ...thread, snoozedUntil: action.until!, done: false }
  }
}

export function parseAction(input: unknown): Action {
  if (!input || typeof input !== "object") throw new Error("action must be an object")
  const value = input as Record<string, unknown>
  if (!actionTypes.includes(value.type as ActionType)) throw new Error("invalid action type")
  if (!Array.isArray(value.threadIds) || !value.threadIds.every((id) => typeof id === "string"))
    throw new Error("threadIds must be string[]")
  const type = value.type as ActionType
  if ((type === "label" || type === "unlabel") && (typeof value.label !== "string" || !value.label))
    throw new Error("label required")
  if (type === "snooze" && typeof value.until !== "number") throw new Error("until required")
  return {
    type,
    threadIds: value.threadIds,
    label: typeof value.label === "string" ? value.label : undefined,
    until: typeof value.until === "number" ? value.until : undefined,
  }
}

export function parseDraft(input: unknown): Draft {
  if (!input || typeof input !== "object") throw new Error("draft must be an object")
  const value = input as Record<string, unknown>
  const addresses = (raw: unknown) => {
    if (!Array.isArray(raw)) return []
    return raw.flatMap((a) => {
      if (typeof a === "string") return a.trim() ? [{ name: "", email: a.trim() }] : []
      if (a && typeof a === "object" && typeof (a as Address).email === "string")
        return [{ name: String((a as Address).name ?? ""), email: (a as Address).email }]
      return []
    })
  }
  const to = addresses(value.to)
  if (!to.length) throw new Error("draft needs at least one recipient")
  return {
    threadId: typeof value.threadId === "string" ? value.threadId : null,
    to,
    cc: addresses(value.cc),
    subject: typeof value.subject === "string" ? value.subject : "",
    body: typeof value.body === "string" ? value.body : "",
  }
}
