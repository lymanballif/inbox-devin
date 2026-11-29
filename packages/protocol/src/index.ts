import type { Action, AgentActivity, Briefing, Draft, Event, PendingDraft, SplitRule, SyncStatus, Thread, ThreadDetail, View } from "@inbox/schema"

export const DEFAULT_PORT = 4317

export type Api = {
  "GET /api/threads": { query: { view: View; limit?: number }; response: { threads: Thread[]; counts: Record<View, number> } }
  "GET /api/threads/:id": { response: ThreadDetail }
  "POST /api/actions": { body: Action; response: { undoId: string; threads: Thread[] } }
  "POST /api/undo": { body: { undoId: string }; response: { threads: Thread[] } }
  "POST /api/send": { body: Draft; response: { thread: Thread } }
  "GET /api/drafts": { response: { drafts: PendingDraft[] } }
  "POST /api/drafts": { body: Draft; response: { draft: PendingDraft } }
  "POST /api/drafts/:id/send-edited": { body: Draft; response: { thread: Thread } }
  "POST /api/drafts/:id/approve": { response: { thread: Thread } }
  "DELETE /api/drafts/:id": { response: { ok: true } }
  "GET /api/search": { query: { q: string; limit?: number }; response: { threads: Thread[] } }
  "GET /api/status": { response: { account: { email: string; name: string }; sync: SyncStatus } }
  "POST /api/agent/ask": { body: { prompt: string; threadId?: string }; response: { answer: string } }
  "GET /api/plugins": { response: { plugins: { name: string; file: string; commands: { id: string; title: string }[]; error?: string }[] } }
  "POST /api/plugins/commands/:id": { response: { ok: true } }
  "GET /api/pairing": { response: { url: string; svg: string } }
  "GET /api/agent/briefing": { response: Briefing }
  "GET /api/agent/activity": { response: { activity: AgentActivity[] } }
  "POST /api/threads/:id/unsubscribe": { response: { kind: string; url?: string; done?: boolean; draftId?: string } }
  "POST /api/rules/split": { body: { email: string; important: boolean }; response: { rule: SplitRule; reclassified: number } }
}

export type EventStreamMessage = Event

export const EVENT_PATH = "/api/events"
export const MCP_PATH = "/mcp"
