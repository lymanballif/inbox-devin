import { afterAll, beforeAll, expect, test } from "bun:test"
import { FakeProvider, Inbox, Store } from "@inbox/core"
import { createHandler } from "@inbox/server"

const inbox = new Inbox(new Store(), new FakeProvider({ extra: 10 }))
let server: ReturnType<typeof Bun.serve>
let base = ""

beforeAll(async () => {
  await inbox.initialSync()
  server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: createHandler(inbox, { token: "secret", mcpToken: "mcp-secret" }) })
  base = `http://127.0.0.1:${server.port}`
})

afterAll(() => server.stop(true))

test("lists threads and counts", async () => {
  const body = await (await fetch(`${base}/api/threads?view=important`)).json()
  expect(body.threads.length).toBeGreaterThan(0)
  expect(body.counts.important).toBe(body.threads.length)
})

test("rejects non-loopback hosts without a token", async () => {
  const response = await fetch(`${base}/api/threads`, { headers: { host: "192.168.1.5:4317" } })
  expect(response.status).toBe(401)
  const ok = await fetch(`${base}/api/threads`, { headers: { host: "192.168.1.5:4317", authorization: "Bearer secret" } })
  expect(ok.status).toBe(200)
})

test("LAN peers require HTTPS and a token even when spoofing localhost Host", async () => {
  const handler = createHandler(inbox, { token: "secret" })
  const lan = { requestIP: () => ({ address: "192.168.1.9" }) }
  expect((await handler(new Request("http://localhost:4317/api/threads", { headers: { authorization: "Bearer secret" } }), lan)).status).toBe(403)
  expect((await handler(new Request("http://192.168.1.5:4317/pair?token=secret"), lan)).status).toBe(403)
  expect((await handler(new Request("https://localhost:4317/api/threads"), lan)).status).toBe(401)
  const paired = new Request("https://localhost:4317/api/threads", { headers: { authorization: "Bearer secret" } })
  expect((await handler(paired, lan)).status).toBe(200)
  const pairRes = await handler(new Request("https://192.168.1.5:4317/pair?token=secret"), lan)
  expect(pairRes.status).toBe(302)
  expect(pairRes.headers.get("set-cookie")).toContain("Secure")
})

test("rejects cross-origin writes", async () => {
  const id = inbox.list("important").threads[0]!.id
  const response = await fetch(`${base}/api/actions`, {
    method: "POST",
    headers: { origin: "https://evil.example", "content-type": "text/plain" },
    body: JSON.stringify({ type: "trash", threadIds: [id] }),
  })
  expect(response.status).toBe(403)
  expect(inbox.thread(id)!.trashed).toBe(false)
})

test("actions stream over SSE", async () => {
  const controller = new AbortController()
  const response = await fetch(`${base}/api/events`, { signal: controller.signal })
  const reader = response.body!.getReader()
  await reader.read()
  const id = inbox.list("important").threads[0]!.id
  await fetch(`${base}/api/actions`, { method: "POST", body: JSON.stringify({ type: "star", threadIds: [id] }) })
  const chunk = new TextDecoder().decode((await reader.read()).value)
  expect(chunk).toContain('"thread.updated"')
  controller.abort()
})

test("invalid actions are rejected", async () => {
  const response = await fetch(`${base}/api/actions`, { method: "POST", body: JSON.stringify({ type: "nope", threadIds: [] }) })
  expect(response.status).toBe(400)
})

test("MCP requires its own token and lists/calls tools", async () => {
  const unauth = await fetch(`${base}/mcp`, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) })
  expect(unauth.status).toBe(401)
  const wrongToken = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: { authorization: "Bearer secret" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  })
  expect(wrongToken.status).toBe(401)

  const rpc = (method: string, params?: object) =>
    fetch(`${base}/mcp`, {
      method: "POST",
      headers: { authorization: "Bearer mcp-secret" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }).then((r) => r.json())
  const list = await rpc("tools/list")
  const names = list.result.tools.map((t: { name: string }) => t.name)
  expect(names).toContain("search_mail")
  expect(names).toContain("draft_mail")
  expect(names).not.toContain("send_mail")
  const call = await rpc("tools/call", { name: "search_mail", arguments: { query: "ramen" } })
  expect(JSON.parse(call.result.content[0].text)[0].subject).toBe("Lunch?")
})

test("MCP draft_mail cannot self-approve and requires user authorization", async () => {
  const sentBefore = inbox.list("sent").threads.length
  const call = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: { authorization: "Bearer mcp-secret" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "draft_mail", arguments: { to: ["alex@example.com"], subject: "Hello", body: "Draft from agent" } },
    }),
  }).then((r) => r.json())
  const payload = JSON.parse(call.result.content[0].text)
  expect(payload.status).toBe("pending_approval")
  expect(inbox.list("sent").threads.length).toBe(sentBefore)

  const approveUrl = `${base}/api/drafts/${encodeURIComponent(payload.draft.id)}/approve`
  expect((await fetch(approveUrl, { method: "POST" })).status).toBe(401)
  expect((await fetch(approveUrl, { method: "POST", headers: { authorization: "Bearer mcp-secret" } })).status).toBe(401)
  expect(inbox.list("sent").threads.length).toBe(sentBefore)

  const drafts = await fetch(`${base}/api/drafts`).then((r) => r.json())
  expect(drafts.drafts.some((d: { id: string }) => d.id === payload.draft.id)).toBe(true)

  const approve = await fetch(approveUrl, { method: "POST", headers: { authorization: "Bearer secret" } })
  expect(approve.status).toBe(200)
  expect(inbox.list("sent").threads.length).toBe(sentBefore + 1)

  // Older browsers (e.g. Safari 16.3) omit Sec-Fetch-Site on same-origin POSTs and send Origin instead.
  const sameOriginSend = await fetch(`${base}/api/send`, {
    method: "POST",
    headers: { origin: base, "content-type": "application/json" },
    body: JSON.stringify({ to: ["alex@example.com"], subject: "Safari", body: "Works" }),
  })
  expect(sameOriginSend.status).toBe(200)
})

const mcpRpc = (method: string, params?: object) =>
  fetch(`${base}/mcp`, {
    method: "POST",
    headers: { authorization: "Bearer mcp-secret", "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: Math.floor(Math.random() * 1e6), method, params }),
  }).then((r) => r.json())

test("MCP tool errors use isError and unknown tools use JSON-RPC error", async () => {
  const badCall = await mcpRpc("tools/call", { name: "apply_action", arguments: { type: "bogus", threadIds: ["t1"] } })
  expect(badCall.result.isError).toBe(true)
  expect(badCall.error).toBeUndefined()

  const unknown = await mcpRpc("tools/call", { name: "send_mail", arguments: {} })
  expect(unknown.error).toMatchObject({ code: -32602 })
  expect(unknown.result).toBeUndefined()

  const unknownMethod = await mcpRpc("bogus/method", {})
  expect(unknownMethod.error).toMatchObject({ code: -32601 })
})

test("MCP draft_mail schema includes cc", async () => {
  const list = await mcpRpc("tools/list", {})
  const draftTool = list.result.tools.find((t: { name: string }) => t.name === "draft_mail")
  expect(draftTool.inputSchema.properties.cc).toBeDefined()
})

test("ask agent uses tools and drafts wait for approval", async () => {
  // Mock OpenRouter: first response calls search_mail, second drafts a reply, third answers.
  const requests: { messages: unknown[]; tools: unknown }[] = []
  let round = 0
  const mock = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (request) => {
      requests.push(await request.json())
      round++
      const toolCall = (name: string, args: object, id: string) => ({
        choices: [{ message: { role: "assistant", content: null, tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }] } }],
      })
      if (round === 1) return Response.json(toolCall("search_mail", { query: "ramen" }, "c1"))
      if (round === 2) return Response.json(toolCall("draft_mail", { to: ["marcus@larkspur.example"], subject: "Re: Lunch?", body: "Ramen at 12:30 works" }, "c2"))
      return Response.json({ choices: [{ message: { role: "assistant", content: "I drafted a reply to Marcus about lunch — it's waiting for your approval." } }] })
    },
  })
  const originalBase = process.env.OPENROUTER_BASE_URL
  const originalKey = process.env.OPENROUTER_API_KEY
  process.env.OPENROUTER_BASE_URL = `http://127.0.0.1:${mock.port}/api/v1`
  process.env.OPENROUTER_API_KEY = "test-key"
  try {
    const answer = await fetch(`${base}/api/agent/ask`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "Draft a reply to Marcus about lunch" }),
    }).then((r) => r.json())
    expect(answer.answer).toMatch(/waiting for your approval/)
    // The agent saw tool results fed back: round 3's request includes tool messages.
    expect(requests.length).toBe(3)
    expect((requests[2]!.messages as { role: string }[]).some((m) => m.role === "tool")).toBe(true)
    // The draft exists and is pending — nothing was sent.
    const drafts = inbox.drafts()
    expect(drafts.some((d) => d.body === "Ramen at 12:30 works" && d.source === "agent")).toBe(true)
    const sentBefore = inbox.list("sent").threads.length
    await inbox.flush()
    expect(inbox.list("sent").threads.length).toBe(sentBefore)
  } finally {
    if (originalBase === undefined) delete process.env.OPENROUTER_BASE_URL
    else process.env.OPENROUTER_BASE_URL = originalBase
    if (originalKey === undefined) delete process.env.OPENROUTER_API_KEY
    else process.env.OPENROUTER_API_KEY = originalKey
    mock.stop(true)
  }
})
