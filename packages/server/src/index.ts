import { existsSync } from "node:fs"
import { join, resolve, sep } from "node:path"
import type { Inbox } from "@inbox/core"
import { EVENT_PATH, MCP_PATH } from "@inbox/protocol"
import { parseAction, parseDraft, views, type View } from "@inbox/schema"
import { ask, HttpError, mcp } from "./agent.ts"
import { generateBriefing, teachSplit, unsubscribeThread } from "./workflows.ts"

export type ServerOptions = { token: string; mcpToken?: string; staticDir?: string; pairingUrl?: string; caCert?: string; home?: string }

export function createHandler(inbox: Inbox, options: ServerOptions) {
  const mcpToken = options.mcpToken ?? crypto.randomUUID().replaceAll("-", "")
  if (mcpToken === options.token) throw new Error("mcpToken must differ from token")
  return async (request: Request, server?: Peer) => {
    const url = new URL(request.url)
    const peer = server?.requestIP(request)?.address ?? "127.0.0.1"
    if (url.pathname === "/pair") return pair(url, options.token, peer)
    // The local CA is public key material: phones download and trust it once during pairing.
    if (url.pathname === "/ca.pem" && options.caCert)
      return new Response(options.caCert, { headers: { "content-type": "application/x-x509-ca-cert", "content-disposition": "attachment; filename=inbox-ca.pem" } })
    if (url.pathname === MCP_PATH) {
      if (!LOOPBACK.includes(peer) && url.protocol !== "https:") return json({ error: "LAN access requires HTTPS" }, 403)
      if (request.headers.get("authorization") !== `Bearer ${mcpToken}`) return json({ error: "unauthorized" }, 401)
      if (crossSite(request)) return json({ error: "cross-origin request rejected" }, 403)
      return route(inbox, request, url, options.pairingUrl, options).catch((error: Error) =>
        json({ error: error.message }, error instanceof HttpError ? error.status : 400),
      )
    }
    if (url.pathname.startsWith("/api/")) {
      if (!LOOPBACK.includes(peer) && url.protocol !== "https:") return json({ error: "LAN access requires HTTPS" }, 403)
      const isSendOrApprove =
        request.method === "POST" &&
        (url.pathname === "/api/send" || url.pathname === "/api/scheduled" || (url.pathname.startsWith("/api/drafts/") && (url.pathname.endsWith("/approve") || url.pathname.endsWith("/send-edited"))))
      if (isSendOrApprove ? !authorizedUserAction(request, url, options.token, peer) : !authorized(request, url, options.token, peer))
        return json({ error: "unauthorized" }, 401)
      if (crossSite(request)) return json({ error: "cross-origin request rejected" }, 403)
      return route(inbox, request, url, options.pairingUrl, options).catch((error: Error) =>
        json({ error: error.message }, error instanceof HttpError ? error.status : 400),
      )
    }
    return serveStatic(url, options.staticDir)
  }
}


// Attachments are cached under ~/.inbox/attachments/<sha256> so each part downloads once;
// content-addressed names mean a poisoned filename can never escape the cache directory.
async function attachmentResponse(inbox: Inbox, options: ServerOptions | undefined, messageId: string, attachmentId: string) {
  const message = inbox.store.message(messageId)
  const meta = message?.attachments?.find((a) => a.id === attachmentId)
  if (!message || !meta) return json({ error: "unknown attachment" }, 404)
  const { createHash } = await import("node:crypto")
  const { mkdirSync, existsSync, writeFileSync, readFileSync } = await import("node:fs")
  const { join } = await import("node:path")
  const dir = join(options?.home ?? join(process.env.HOME ?? "~", ".inbox"), "attachments")
  const key = createHash("sha256").update(`${messageId}/${attachmentId}`).digest("hex")
  const file = join(dir, key)
  if (!existsSync(file)) {
    if (!inbox.provider.fetchAttachment) return json({ error: "provider does not support attachments" }, 404)
    mkdirSync(dir, { recursive: true })
    const fetched = await inbox.provider.fetchAttachment(messageId, attachmentId)
    writeFileSync(file, fetched.data)
  }
  const data = readFileSync(file)
  return new Response(data, {
    headers: {
      "content-type": meta.mimeType || "application/octet-stream",
      "content-disposition": `attachment; filename="${meta.filename.replace(/"/g, "")}"`,
    },
  })
}

async function route(inbox: Inbox, request: Request, url: URL, pairingUrl?: string, serverOptions?: ServerOptions) {
  const method = request.method
  const path = url.pathname
  if (method === "GET" && path === EVENT_PATH) return events(inbox, request)
    if (method === "GET" && path.includes("/attachments/")) {
    const parts = path.split("/")
    const messageId = decodeURIComponent(parts[3] ?? "")
    const attachmentId = decodeURIComponent(parts[5] ?? "")
    return attachmentResponse(inbox, serverOptions, messageId, attachmentId)
  }
if (method === "GET" && path === "/api/threads") {
    const view = (url.searchParams.get("view") ?? "important") as View
    if (!views.includes(view)) throw new HttpError(400, "invalid view")
    return json(inbox.list(view, Number(url.searchParams.get("limit") ?? 500)))
  }
  if (method === "GET" && path.startsWith("/api/threads/")) {
    const thread = inbox.thread(decodeURIComponent(path.slice("/api/threads/".length)))
    return thread ? json(thread) : json({ error: "not found" }, 404)
  }
  if (method === "POST" && path === "/api/actions") return json(inbox.act(parseAction(await request.json())))
  if (method === "POST" && path === "/api/undo") {
    const body = (await request.json()) as { undoId?: string }
    return json(inbox.revert(String(body.undoId)))
  }
  if (method === "POST" && path === "/api/send") return json(inbox.send(parseDraft(await request.json())))
  if (method === "GET" && path === "/api/drafts") return json({ drafts: inbox.drafts() })
  if (method === "POST" && path === "/api/drafts") return json({ draft: inbox.saveDraft(parseDraft(await request.json()), "user") })
  if (method === "POST" && path.startsWith("/api/drafts/") && path.endsWith("/approve")) {
    const id = decodeURIComponent(path.slice("/api/drafts/".length, -"/approve".length))
    const result = inbox.approveDraft(id)
    return result ? json(result) : json({ error: "draft not found" }, 404)
  }
  if (method === "POST" && path.startsWith("/api/drafts/") && path.endsWith("/send-edited")) {
    const id = decodeURIComponent(path.slice("/api/drafts/".length, -"/send-edited".length))
    const result = inbox.sendEditedDraft(id, parseDraft(await request.json()))
    return result ? json(result) : json({ error: "draft not found" }, 404)
  }
  if (method === "DELETE" && path.startsWith("/api/drafts/")) {
    const id = decodeURIComponent(path.slice("/api/drafts/".length))
    return inbox.discardDraft(id) ? json({ ok: true }) : json({ error: "draft not found" }, 404)
  }
  if (method === "GET" && path === "/api/contacts") return json({ contacts: inbox.store.searchContacts(url.searchParams.get("q") ?? "") })
  if (method === "GET" && path.startsWith("/api/contacts/") && path.endsWith("/threads")) {
    const email = decodeURIComponent(path.slice("/api/contacts/".length, -"/threads".length))
    return json({ threads: inbox.store.threadsWithContact(email) })
  }
  if (method === "GET" && path === "/api/signature") return json({ signature: inbox.store.meta("signature") ?? "" })
  if (method === "PUT" && path === "/api/signature") {
    const body = (await request.json()) as { signature?: unknown }
    if (typeof body.signature === "string" && body.signature.length > 2000) throw new HttpError(400, "Signature too long — 2000 characters max")
    inbox.store.setMeta("signature", typeof body.signature === "string" ? body.signature : "")
    return json({ ok: true })
  }
  if (method === "GET" && path === "/api/snippets") return json({ snippets: inbox.store.snippets() })
  if (method === "POST" && path === "/api/snippets") {
    const body = (await request.json()) as { shortcut?: string; title?: string; subject?: string; body?: string }
    if (!body.shortcut || typeof body.body !== "string") throw new HttpError(400, "shortcut and body required")
    const snippet = { id: `snip-${crypto.randomUUID()}`, shortcut: body.shortcut, title: body.title ?? body.shortcut, subject: body.subject ?? "", body: body.body, updatedAt: Date.now() }
    inbox.store.putSnippet(snippet)
    return json({ snippet })
  }
  if (method === "DELETE" && path.startsWith("/api/snippets/")) {
    const id = decodeURIComponent(path.slice("/api/snippets/".length))
    return inbox.store.deleteSnippet(id) ? json({ ok: true }) : json({ error: "not found" }, 404)
  }
  if (method === "GET" && path === "/api/scheduled") return json({ scheduled: inbox.listScheduledSends() })
  if (method === "POST" && path === "/api/scheduled") {
    const body = (await request.json()) as { draft?: unknown; sendAt?: number }
    if (typeof body.sendAt !== "number") throw new HttpError(400, "sendAt required")
    return json(inbox.scheduleSend(parseDraft(body.draft), body.sendAt))
  }
  if (method === "DELETE" && path.startsWith("/api/scheduled/")) {
    const id = decodeURIComponent(path.slice("/api/scheduled/".length))
    return inbox.cancelScheduledSend(id) ? json({ ok: true }) : json({ error: "not found" }, 404)
  }
  if (method === "GET" && path === "/api/search")
    return json({ threads: inbox.search(url.searchParams.get("q") ?? "", Number(url.searchParams.get("limit") ?? 100)) })
  if (method === "GET" && path === "/api/status") return json({ account: inbox.account(), sync: inbox.syncStatus() })
  if (method === "GET" && path === "/api/plugins") return json({ plugins: inbox.plugins?.info() ?? [] })
  if (method === "POST" && path === "/api/agent/briefing") return json(await generateBriefing(inbox))
  if (method === "GET" && path === "/api/agent/activity") return json({ activity: inbox.store.agentActivity() })
  if (method === "POST" && path.startsWith("/api/threads/") && path.endsWith("/unsubscribe")) {
    const id = decodeURIComponent(path.slice("/api/threads/".length, -"/unsubscribe".length))
    return json(await unsubscribeThread(inbox, id))
  }
  if (method === "POST" && path === "/api/rules/split") {
    const body = (await request.json()) as { email?: string; important?: boolean }
    if (typeof body.email !== "string" || typeof body.important !== "boolean") throw new HttpError(400, "email and important required")
    return json(teachSplit(inbox, body.email, body.important))
  }
  if (method === "GET" && path === "/api/pairing") {
    if (!pairingUrl) return json({ error: "pairing is only available when the server is reachable over the LAN" }, 404)
    const QRCode = await import("qrcode")
    const svg = await QRCode.default.toString(pairingUrl, { type: "svg", margin: 1 })
    return json({ url: pairingUrl, svg })
  }
  if (method === "POST" && path.startsWith("/api/plugins/commands/")) {
    const id = decodeURIComponent(path.slice("/api/plugins/commands/".length))
    if (!inbox.plugins) return json({ error: "no plugins loaded" }, 404)
    return (await inbox.plugins.runCommand(id)) ? json({ ok: true }) : json({ error: "command not found" }, 404)
  }
  if (method === "POST" && path === "/api/agent/ask") {
    const body = (await request.json()) as { prompt?: string; threadId?: string }
    return json({ answer: await ask(inbox, String(body.prompt ?? ""), body.threadId) })
  }
  if (method === "POST" && path === MCP_PATH) {
    const result = mcp(inbox, await request.json())
    return result ? json(result) : new Response(null, { status: 202 })
  }
  return json({ error: "not found" }, 404)
}

function events(inbox: Inbox, request: Request) {
  const encoder = new TextEncoder()
  const stream = new ReadableStream({
    start(controller) {
      const send = (data: string) => controller.enqueue(encoder.encode(data))
      send(`retry: 1000\ndata: ${JSON.stringify({ type: "sync.status", status: inbox.syncStatus() })}\n\n`)
      const unsubscribe = inbox.bus.subscribe((event) => send(`data: ${JSON.stringify(event)}\n\n`))
      const heartbeat = setInterval(() => send(": ping\n\n"), 15_000)
      request.signal.addEventListener("abort", () => {
        unsubscribe()
        clearInterval(heartbeat)
        controller.close()
      })
    },
  })
  return new Response(stream, {
    headers: { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" },
  })
}

type Peer = { requestIP(request: Request): { address: string } | null }

const LOOPBACK = ["127.0.0.1", "::1", "::ffff:127.0.0.1", "localhost", "[::1]"]

// Requests from a loopback peer addressed to localhost are trusted (the Host check blocks DNS
// rebinding); anything else (phone on the LAN) needs the pairing token as a bearer header or cookie.
function authorized(request: Request, url: URL, token: string, peer = "127.0.0.1") {
  if (LOOPBACK.includes(peer) && LOOPBACK.includes(url.hostname) && !request.headers.get("x-forwarded-for")) return true
  if (request.headers.get("authorization") === `Bearer ${token}`) return true
  return (request.headers.get("cookie") ?? "").split(/;\s*/).includes(`inbox_token=${token}`)
}

// Sending and approving drafts require the user token or a same-origin local browser UI request,
// so an MCP agent (which only holds mcpToken) cannot self-approve its own drafts.
function authorizedUserAction(request: Request, url: URL, token: string, peer = "127.0.0.1") {
  const auth = request.headers.get("authorization")
  if (auth) return auth === `Bearer ${token}`
  if ((request.headers.get("cookie") ?? "").split(/;\s*/).includes(`inbox_token=${token}`)) return true
  if (!LOOPBACK.includes(peer) || !LOOPBACK.includes(url.hostname) || request.headers.get("x-forwarded-for")) return false
  if (request.headers.get("sec-fetch-site") === "same-origin") return true
  const origin = request.headers.get("origin")
  return origin !== null && URL.canParse(origin) && new URL(origin).host === request.headers.get("host")
}

// Loopback trust needs no credential, so block writes a foreign web page could fire at localhost.
function crossSite(request: Request) {
  if (request.method === "GET") return false
  if (request.headers.get("sec-fetch-site") === "cross-site") return true
  const origin = request.headers.get("origin")
  return origin !== null && URL.canParse(origin) && new URL(origin).host !== request.headers.get("host")
}

function pair(url: URL, token: string, peer = "127.0.0.1") {
  if (!LOOPBACK.includes(peer) && url.protocol !== "https:") return new Response("LAN pairing requires HTTPS", { status: 403 })
  if (url.searchParams.get("token") !== token) return new Response("invalid pairing token", { status: 401 })
  const secure = url.protocol === "https:" ? "; Secure" : ""
  return new Response(null, {
    status: 302,
    headers: { location: "/", "set-cookie": `inbox_token=${token}; Path=/; HttpOnly; SameSite=Strict${secure}; Max-Age=31536000` },
  })
}

async function serveStatic(url: URL, dir?: string) {
  if (!dir || !existsSync(dir)) return new Response("UI not built. Run `bun run build`, or use the Vite dev server.", { status: 404 })
  let pathname: string
  try {
    pathname = decodeURIComponent(url.pathname)
  } catch {
    return new Response("not found", { status: 404 })
  }
  const root = resolve(dir)
  const path = resolve(root, `.${pathname}`)
  if (path !== root && !path.startsWith(root + sep)) return new Response("not found", { status: 404 })
  const file = Bun.file(path)
  if (url.pathname !== "/" && (await file.exists())) return new Response(file)
  return new Response(Bun.file(join(root, "index.html")))
}

function json(body: unknown, status = 200) {
  return Response.json(body, { status })
}
