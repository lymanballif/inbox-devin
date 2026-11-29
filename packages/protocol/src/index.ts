import type { Action, AgentActivity, Briefing, Draft, Event, PendingDraft, Snippet, SplitRule, SyncStatus, Thread, ThreadDetail, View } from "@inbox/schema"

export const DEFAULT_PORT = 4317

export type Api = {
  "GET /api/threads": { query: { view: View; limit?: number }; response: { threads: Thread[]; counts: Record<View, number> } }
  "GET /api/threads/:id": { response: ThreadDetail }
  "POST /api/actions": { body: Action; response: { undoId: string; threads: Thread[] } }
  "POST /api/undo": { body: { undoId: string }; response: { threads: Thread[] } }
  "POST /api/send": { body: Draft; response: { thread: Thread | null; scheduledId?: string } }
  "GET /api/drafts": { response: { drafts: PendingDraft[] } }
  "POST /api/drafts": { body: Draft; response: { draft: PendingDraft } }
  "POST /api/drafts/:id/send-edited": { body: Draft; response: { thread: Thread | null; scheduledId?: string } }
  "POST /api/drafts/:id/approve": { response: { thread: Thread | null; scheduledId?: string } }
  "DELETE /api/drafts/:id": { response: { ok: true } }
  "GET /api/search": { query: { q: string; limit?: number }; response: { threads: Thread[] } }
  "GET /api/status": { response: { account: { email: string; name: string }; sync: SyncStatus } }
  "POST /api/agent/ask": { body: { prompt: string; threadId?: string }; response: { answer: string } }
  "GET /api/plugins": { response: { plugins: { name: string; file: string; commands: { id: string; title: string }[]; error?: string }[] } }
  "POST /api/plugins/commands/:id": { response: { ok: true } }
  "GET /api/pairing": { response: { url: string; svg: string } }
  "POST /api/agent/briefing": { response: Briefing }
  "GET /api/agent/activity": { response: { activity: AgentActivity[] } }
  "POST /api/threads/:id/unsubscribe": { response: { kind: string; url?: string; done?: boolean; draftId?: string } }
  "POST /api/rules/split": { body: { email: string; important: boolean }; response: { rule: SplitRule; reclassified: number } }
  "GET /api/contacts": { query: { q: string }; response: { contacts: { email: string; name: string }[] } }
  "GET /api/contacts/:email/threads": { response: { threads: Thread[] } }
  "GET /api/signature": { response: { signature: string } }
  "PUT /api/signature": { response: { ok: true } }
  "GET /api/snippets": { response: { snippets: Snippet[] } }
  "POST /api/snippets": { body: { shortcut: string; title: string; subject: string; body: string }; response: { snippet: Snippet } }
  "DELETE /api/snippets/:id": { response: { ok: true } }
  "GET /api/scheduled": { response: { scheduled: { id: string; draft: Draft; sendAt: number }[] } }
  "POST /api/scheduled": { body: { draft: Draft; sendAt: number }; response: { id: string; sendAt: number } }
  "DELETE /api/scheduled/:id": { response: { ok: true } }
}

export type EventStreamMessage = Event

export const EVENT_PATH = "/api/events"
export const MCP_PATH = "/mcp"
