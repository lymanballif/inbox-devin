import type { Action, Draft, Event, SyncStatus, Thread, ThreadDetail, View } from "@inbox/schema"

export const DEFAULT_PORT = 4317

export type Api = {
  "GET /api/threads": { query: { view: View; limit?: number }; response: { threads: Thread[]; counts: Record<View, number> } }
  "GET /api/threads/:id": { response: ThreadDetail }
  "POST /api/actions": { body: Action; response: { undoId: string; threads: Thread[] } }
  "POST /api/undo": { body: { undoId: string }; response: { threads: Thread[] } }
  "POST /api/send": { body: Draft; response: { thread: Thread } }
  "GET /api/search": { query: { q: string; limit?: number }; response: { threads: Thread[] } }
  "GET /api/status": { response: { account: { email: string; name: string }; sync: SyncStatus } }
  "POST /api/agent/ask": { body: { prompt: string; threadId?: string }; response: { answer: string } }
}

export type EventStreamMessage = Event

export const EVENT_PATH = "/api/events"
export const MCP_PATH = "/mcp"
