import { createSignal } from "solid-js"
import type { View } from "@inbox/schema"
import * as s from "./state.ts"

export type Scope = "list" | "thread" | "mail" | "global"
export type Command = { id: string; title: string; keys: string[]; scope: Scope; group: string; run: () => void }

const go = (view: View) => () => void s.loadView(view)
const nextSplit = (delta: number) => () => {
  const index = s.splits.indexOf(s.state.view)
  void s.loadView(s.splits[(index + delta + s.splits.length) % s.splits.length]!)
}

export const commands: Command[] = [
  { id: "next", title: "Next conversation", keys: ["j", "ArrowDown"], scope: "mail", group: "Navigate", run: () => s.move(1) },
  { id: "prev", title: "Previous conversation", keys: ["k", "ArrowUp"], scope: "mail", group: "Navigate", run: () => s.move(-1) },
  { id: "open", title: "Open conversation", keys: ["Enter", "o"], scope: "list", group: "Navigate", run: () => s.open() },
  { id: "back", title: "Back", keys: ["Escape"], scope: "mail", group: "Navigate", run: back },
  { id: "select", title: "Select conversation", keys: ["x"], scope: "list", group: "Navigate", run: s.toggleSelect },
  { id: "extendDown", title: "Extend selection down", keys: ["J", "shift+ArrowDown"], scope: "list", group: "Navigate", run: () => s.move(1, true) },
  { id: "extendUp", title: "Extend selection up", keys: ["K", "shift+ArrowUp"], scope: "list", group: "Navigate", run: () => s.move(-1, true) },
  { id: "nextSplit", title: "Next split", keys: ["Tab"], scope: "list", group: "Navigate", run: nextSplit(1) },
  { id: "prevSplit", title: "Previous split", keys: ["shift+Tab"], scope: "list", group: "Navigate", run: nextSplit(-1) },
  { id: "done", title: "Mark done", keys: ["e", "y"], scope: "mail", group: "Triage", run: () => void s.act("done") },
  { id: "undone", title: "Mark not done", keys: ["E", "shift+y"], scope: "mail", group: "Triage", run: () => void s.act("undone") },
  { id: "trash", title: "Trash", keys: ["#", "Delete"], scope: "mail", group: "Triage", run: () => s.toggle("trash", "untrash", (t) => t.trashed) },
  { id: "untrash", title: "Move out of trash", keys: [], scope: "mail", group: "Triage", run: () => void s.act("untrash") },
  { id: "star", title: "Star / unstar", keys: ["s"], scope: "mail", group: "Triage", run: () => s.toggle("star", "unstar", (t) => t.starred) },
  { id: "unread", title: "Mark read / unread", keys: ["u"], scope: "mail", group: "Triage", run: () => s.toggle("unread", "read", (t) => t.unread) },
  { id: "unsubscribe", title: "Unsubscribe from sender", keys: [], scope: "mail", group: "Triage", run: () => void s.unsubscribeCurrent() },
  { id: "splitImportant", title: "Always Important: sender", keys: [], scope: "mail", group: "Triage", run: () => void s.teachSplitCurrent(true) },
  { id: "splitOther", title: "Always Other: sender", keys: [], scope: "mail", group: "Triage", run: () => void s.teachSplitCurrent(false) },
  { id: "briefing", title: "Agent briefing", keys: [], scope: "global", group: "Go", run: () => void s.openBriefing() },
  { id: "snippets", title: "Insert snippet", keys: [], scope: "global", group: "Compose", run: () => void s.openSnippets() },
  { id: "saveSnippet", title: "Save composer as snippet", keys: [], scope: "global", group: "Compose", run: () => void s.createSnippetFromComposer() },
  { id: "sidebar", title: "Contact sidebar", keys: ["i"], scope: "mail", group: "Navigate", run: () => void s.toggleSidebar() },
  { id: "signature", title: "Edit signature", keys: [], scope: "mail", group: "Actions", run: () => s.setOverlay("signature") },
  { id: "allAccounts", title: "All accounts", keys: ["0"], scope: "list", group: "Navigate", run: () => s.filterAccount(null) },
  { id: "account1", title: "First account", keys: ["1"], scope: "list", group: "Navigate", run: () => s.filterAccount(0) },
  { id: "account2", title: "Second account", keys: ["2"], scope: "list", group: "Navigate", run: () => s.filterAccount(1) },
  { id: "snooze", title: "Remind me", keys: ["h"], scope: "mail", group: "Triage", run: () => s.setOverlay("snooze") },
  { id: "label", title: "Add label", keys: ["l"], scope: "mail", group: "Triage", run: () => s.setOverlay("label") },
  { id: "undo", title: "Undo", keys: ["z", "mod+z"], scope: "global", group: "Triage", run: () => void s.undo() },
  { id: "compose", title: "Compose", keys: ["c"], scope: "global", group: "Write", run: () => void s.startCompose("new") },
  { id: "reply", title: "Reply", keys: ["r"], scope: "mail", group: "Write", run: () => void s.startCompose("reply") },
  { id: "replyAll", title: "Reply all", keys: ["a", "Enter"], scope: "thread", group: "Write", run: () => void s.startCompose("replyAll") },
  { id: "forward", title: "Forward", keys: ["f"], scope: "mail", group: "Write", run: () => void s.startCompose("forward") },
  { id: "search", title: "Search", keys: ["/"], scope: "global", group: "Go", run: s.startSearch },
  { id: "palette", title: "Command palette", keys: ["mod+k"], scope: "global", group: "Go", run: () => s.setOverlay("palette") },
  { id: "ask", title: "Ask AI", keys: ["mod+j"], scope: "global", group: "Go", run: () => s.setOverlay("ask") },
  { id: "help", title: "Keyboard shortcuts", keys: ["?"], scope: "global", group: "Go", run: () => s.setOverlay("help") },
  { id: "goImportant", title: "Go to Important", keys: ["g i"], scope: "global", group: "Go", run: go("important") },
  { id: "goOther", title: "Go to Other", keys: ["g o"], scope: "global", group: "Go", run: go("other") },
  { id: "goStarred", title: "Go to Starred", keys: ["g s"], scope: "global", group: "Go", run: go("starred") },
  { id: "goDone", title: "Go to Done", keys: ["g e"], scope: "global", group: "Go", run: go("done") },
  { id: "goSent", title: "Go to Sent", keys: ["g t"], scope: "global", group: "Go", run: go("sent") },
  { id: "goSnoozed", title: "Go to Reminders", keys: ["g h"], scope: "global", group: "Go", run: go("snoozed") },
  { id: "goTrash", title: "Go to Trash", keys: ["g #"], scope: "global", group: "Go", run: go("trash") },
  { id: "goDrafts", title: "Go to Drafts", keys: ["g d"], scope: "global", group: "Go", run: () => s.setOverlay("drafts") },
  { id: "pair", title: "Pair a phone", keys: [], scope: "global", group: "Go", run: () => s.setOverlay("pair") },
]

function back() {
  if (s.state.openId) return s.close()
  if (s.state.selected.length) return s.clearSelection()
  if (s.state.search) return s.endSearch()
}

export function keyId(event: KeyboardEvent) {
  const mod = event.metaKey || event.ctrlKey ? "mod+" : ""
  if (event.key.length === 1) return `${mod}${event.key}`
  return `${mod}${event.shiftKey ? "shift+" : ""}${event.key}`
}

export function formatKey(key: string) {
  const mac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform)
  return key
    .replace("mod+", mac ? "⌘" : "Ctrl+")
    .replace("shift+", "⇧")
    .replace("ArrowDown", "↓")
    .replace("ArrowUp", "↑")
    .replace("Escape", "Esc")
    .replace("Enter", "↵")
}

let pending: string | null = null
let pendingTimer: ReturnType<typeof setTimeout> | undefined
export const [pendingChord, setPendingChord] = createSignal<string | null>(null)

function setPending(value: string | null) {
  pending = value
  setPendingChord(value)
}

export function handleKey(event: KeyboardEvent) {
  const target = event.target as HTMLElement
  const typing = target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName)
  if (typing || s.state.overlay || s.state.compose || event.altKey) return
  // Enter/Space on a focused button is its native activation — intercepting it here
  // would both eat the click and fire an unrelated binding (reply-all on Enter).
  if (target.tagName === "BUTTON" && (event.key === "Enter" || event.key === " ")) return
  if (["Shift", "Control", "Meta", "Alt", "CapsLock"].includes(event.key)) return
  const id = keyId(event)
  const sequence = pending ? `${pending} ${id}` : id
  setPending(null)
  clearTimeout(pendingTimer)
  const scope: Scope = s.state.openId ? "thread" : "list"
  const matches = (c: Command) => c.keys.includes(sequence) && (c.scope === "global" || c.scope === scope || c.scope === "mail")
  // Thread-scoped bindings (e.g. Enter = reply all) win over list/mail ones for the same key.
  const command = commands.find((c) => matches(c) && c.scope === scope) ?? commands.find(matches)
  if (command) {
    event.preventDefault()
    command.run()
    return
  }
  if (commands.some((c) => c.keys.some((k) => k.startsWith(`${id} `)))) {
    event.preventDefault()
    setPending(id)
    pendingTimer = setTimeout(() => setPending(null), 1200)
  }
}
