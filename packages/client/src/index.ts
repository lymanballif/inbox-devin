import type { Api } from "@inbox/protocol"
import { EVENT_PATH } from "@inbox/protocol"
import type { Action, Draft, Event, View } from "@inbox/schema"

type Response<K extends keyof Api> = Api[K]["response"]

export function createClient(base = "") {
  const request = async <T>(path: string, init?: RequestInit) => {
    const response = await fetch(base + path, {
      ...init,
      headers: init?.body ? { "content-type": "application/json" } : undefined,
      credentials: "include",
    })
    const body = await response.json()
    if (!response.ok) throw new Error(body.error ?? `HTTP ${response.status}`)
    return body as T
  }
  const post = <T>(path: string, body: unknown) => request<T>(path, { method: "POST", body: JSON.stringify(body) })

  return {
    threads: (view: View, limit?: number) =>
      request<Response<"GET /api/threads">>(`/api/threads?view=${view}${limit ? `&limit=${limit}` : ""}`),
    thread: (id: string) => request<Response<"GET /api/threads/:id">>(`/api/threads/${encodeURIComponent(id)}`),
    act: (action: Action) => post<Response<"POST /api/actions">>("/api/actions", action),
    undo: (undoId: string) => post<Response<"POST /api/undo">>("/api/undo", { undoId }),
    send: (draft: Draft) => post<Response<"POST /api/send">>("/api/send", draft),
    drafts: () => request<Response<"GET /api/drafts">>("/api/drafts"),
    sendEditedDraft: (id: string, draft: Draft) => post<Response<"POST /api/drafts/:id/send-edited">>(`/api/drafts/${encodeURIComponent(id)}/send-edited`, draft),
    approveDraft: (id: string) => post<Response<"POST /api/drafts/:id/approve">>(`/api/drafts/${encodeURIComponent(id)}/approve`, {}),
    discardDraft: (id: string) => request<Response<"DELETE /api/drafts/:id">>(`/api/drafts/${encodeURIComponent(id)}`, { method: "DELETE" }),
    search: (q: string) => request<Response<"GET /api/search">>(`/api/search?q=${encodeURIComponent(q)}`),
    status: () => request<Response<"GET /api/status">>("/api/status"),
    ask: (prompt: string, threadId?: string) => post<Response<"POST /api/agent/ask">>("/api/agent/ask", { prompt, threadId }),
    plugins: () => request<Response<"GET /api/plugins">>("/api/plugins"),
    briefing: () => post<Response<"POST /api/agent/briefing">>("/api/agent/briefing", {}),
    agentActivity: () => request<Response<"GET /api/agent/activity">>("/api/agent/activity"),
    unsubscribe: (id: string) => post<Response<"POST /api/threads/:id/unsubscribe">>(`/api/threads/${encodeURIComponent(id)}/unsubscribe`, {}),
    teachSplit: (email: string, important: boolean) => post<Response<"POST /api/rules/split">>("/api/rules/split", { email, important }),
    contacts: (q: string) => request<Response<"GET /api/contacts">>(`/api/contacts?q=${encodeURIComponent(q)}`),
    contactThreads: (email: string) => request<Response<"GET /api/contacts/:email/threads">>(`/api/contacts/${encodeURIComponent(email)}/threads`),
    signature: () => request<Response<"GET /api/signature">>("/api/signature"),
    saveSignature: (signature: string) => request<Response<"PUT /api/signature">>("/api/signature", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ signature }) }),
    snippets: () => request<Response<"GET /api/snippets">>("/api/snippets"),
    saveSnippet: (snippet: { shortcut: string; title: string; subject: string; body: string }) => post<Response<"POST /api/snippets">>("/api/snippets", snippet),
    deleteSnippet: (id: string) => request<Response<"DELETE /api/snippets/:id">>(`/api/snippets/${encodeURIComponent(id)}`, { method: "DELETE" }),
    scheduledSends: () => request<Response<"GET /api/scheduled">>("/api/scheduled"),
    scheduleSend: (draft: Draft, sendAt: number) => post<Response<"POST /api/scheduled">>("/api/scheduled", { draft, sendAt }),
    cancelScheduledSend: (id: string) => request<Response<"DELETE /api/scheduled/:id">>(`/api/scheduled/${encodeURIComponent(id)}`, { method: "DELETE" }),
    pairing: () => request<Response<"GET /api/pairing">>("/api/pairing"),
    runPluginCommand: (id: string) => post<Response<"POST /api/plugins/commands/:id">>(`/api/plugins/commands/${encodeURIComponent(id)}`, {}),
    subscribe(onEvent: (event: Event) => void, onOpen?: () => void, onError?: () => void) {
      const source = new EventSource(base + EVENT_PATH, { withCredentials: true })
      source.onmessage = (message) => onEvent(JSON.parse(message.data))
      if (onOpen) source.onopen = onOpen
      if (onError) source.onerror = onError
      return () => source.close()
    },
  }
}

export type Client = ReturnType<typeof createClient>
