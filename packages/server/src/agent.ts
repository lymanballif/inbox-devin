import type { Inbox } from "@inbox/core"
import { parseAction, parseDraft } from "@inbox/schema"

export async function ask(inbox: Inbox, prompt: string, threadId?: string) {
  const key = process.env.OPENROUTER_API_KEY
  if (!key) throw new HttpError(503, "Set OPENROUTER_API_KEY to use the agent")
  const thread = threadId ? inbox.thread(threadId) : null
  const context = thread
    ? `Current thread "${thread.subject}":\n${thread.messages.map((m) => `From ${m.from.name} <${m.from.email}>:\n${m.body}`).join("\n\n")}`
    : `Inbox (most recent):\n${inbox
        .list("important", 30)
        .threads.map((t) => `- [${t.id}] ${t.participants[0]?.name}: ${t.subject} — ${t.snippet}`)
        .join("\n")}`
  const response = await fetch("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify({
      model: process.env.INBOX_AGENT_MODEL ?? "openrouter/auto",
      messages: [
        { role: "system", content: `You are the assistant inside an email client for ${inbox.account().name}. Be brief and concrete.` },
        { role: "user", content: `${context}\n\n${prompt}` },
      ],
    }),
  })
  if (!response.ok) throw new HttpError(502, `Agent request failed: ${response.status}`)
  const json = (await response.json()) as { choices?: { message?: { content?: string } }[] }
  return json.choices?.[0]?.message?.content ?? ""
}

const tools = [
  {
    name: "search_mail",
    description: "Full-text search over all local mail. Returns matching threads.",
    inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
  },
  {
    name: "list_threads",
    description: "List threads in a view: important, other, starred, snoozed, sent, done, trash.",
    inputSchema: { type: "object", properties: { view: { type: "string" }, limit: { type: "number" } }, required: ["view"] },
  },
  {
    name: "get_thread",
    description: "Get a thread with all of its messages.",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  },
  {
    name: "apply_action",
    description: "Apply an action (done, undone, trash, star, unstar, read, unread, label, unlabel, snooze) to threads.",
    inputSchema: {
      type: "object",
      properties: { type: { type: "string" }, threadIds: { type: "array", items: { type: "string" } }, label: { type: "string" }, until: { type: "number" } },
      required: ["type", "threadIds"],
    },
  },
  {
    name: "draft_mail",
    description: "Create an email draft that waits for user approval before sending. Provide to (array of emails), subject, body, and optional threadId to reply.",
    inputSchema: {
      type: "object",
      properties: { to: { type: "array", items: { type: "string" } }, subject: { type: "string" }, body: { type: "string" }, threadId: { type: "string" } },
      required: ["to", "body"],
    },
  },
]

type RpcRequest = { jsonrpc: "2.0"; id?: number | string; method: string; params?: Record<string, unknown> }

export function mcp(inbox: Inbox, request: RpcRequest) {
  const reply = (result: unknown) => ({ jsonrpc: "2.0", id: request.id, result })
  if (request.method === "initialize")
    return reply({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "inbox", version: "0.1.0" } })
  if (request.method === "tools/list") return reply({ tools })
  if (request.method === "tools/call") {
    const args = (request.params?.arguments ?? {}) as Record<string, unknown>
    const result = callTool(inbox, String(request.params?.name), args)
    return reply({ content: [{ type: "text", text: JSON.stringify(result) }] })
  }
  if (request.method.startsWith("notifications/")) return null
  return { jsonrpc: "2.0", id: request.id, error: { code: -32601, message: `Unknown method ${request.method}` } }
}

function callTool(inbox: Inbox, name: string, args: Record<string, unknown>) {
  if (name === "search_mail") return inbox.search(String(args.query))
  if (name === "list_threads") return inbox.list(args.view as never, Number(args.limit ?? 50)).threads
  if (name === "get_thread") return inbox.thread(String(args.id))
  if (name === "apply_action") return inbox.act(parseAction(args)).threads
  if (name === "draft_mail") return { status: "pending_approval", draft: inbox.saveDraft(parseDraft(args), "agent") }
  throw new Error(`Unknown tool ${name}`)
}

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}
