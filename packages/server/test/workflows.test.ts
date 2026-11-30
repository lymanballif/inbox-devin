import { afterEach, expect, test } from "bun:test"
import { FakeProvider, Inbox, Store } from "@inbox/core"
import type { Message, Thread } from "@inbox/schema"
import { teachSplit, unsubscribeThread, workflowsPlugin } from "../src/workflows.ts"

const originalKey = process.env.OPENROUTER_API_KEY
const originalBase = process.env.OPENROUTER_BASE_URL
afterEach(() => {
  if (originalKey === undefined) delete process.env.OPENROUTER_API_KEY
  else process.env.OPENROUTER_API_KEY = originalKey
  if (originalBase === undefined) delete process.env.OPENROUTER_BASE_URL
  else process.env.OPENROUTER_BASE_URL = originalBase
})

function mockLlm(reply: string) {
  const requests: unknown[] = []
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (request) => {
      requests.push(await request.json())
      return Response.json({ choices: [{ message: { content: reply } }] })
    },
  })
  process.env.OPENROUTER_API_KEY = "test-key"
  process.env.OPENROUTER_BASE_URL = `http://127.0.0.1:${server.port}/api/v1`
  return { server, requests }
}

function incomingMessage(threadId: string, overrides: Partial<Message> = {}): Message {
  return {
    id: `m-${crypto.randomUUID()}`,
    threadId,
    from: { name: "Ada", email: "ada@example.com" },
    to: [{ name: "Me", email: "me@example.com" }],
    cc: [],
    subject: "Lunch tomorrow?",
    snippet: "Are you free",
    body: "Are you free for lunch tomorrow?",
    date: Date.now(),
    unread: true,
    ...overrides,
  }
}

async function setup() {
  const store = new Store()
  const inbox = new Inbox(store, new FakeProvider({ extra: 2 }))
  await inbox.initialSync()
  const plugin = workflowsPlugin(inbox)
  return { store, inbox, plugin }
}

test("auto-draft creates exactly one approval-gated draft for reply-worthy mail", async () => {
  const { server } = mockLlm("DRAFT: Ada asked about lunch\nYes, noon works — see you there.")
  const { inbox, plugin } = await setup()
  const sentBefore = inbox.list("sent").threads.length
  const message = incomingMessage("t-new")
  inbox.store.putThread({ id: "t-new", subject: message.subject, snippet: message.snippet, participants: [message.from], messageCount: 1, lastDate: message.date, unread: true, starred: false, important: true, done: false, trashed: false, sent: false, snoozedUntil: null, labels: [], hasAttachment: false })
  inbox.store.putMessage(message)
  await plugin.onMessageReceived!(message, inbox)
  const drafts = inbox.drafts()
  expect(drafts.length).toBe(1)
  expect(drafts[0]!.source).toBe("agent")
  expect(drafts[0]!.body).toBe("Yes, noon works — see you there.")
  expect(drafts[0]!.reason).toBe("Ada asked about lunch")
  expect(inbox.list("sent").threads.length).toBe(sentBefore)
  // Second notification for the same thread must not duplicate.
  await plugin.onMessageReceived!(message, inbox)
  expect(inbox.drafts().length).toBe(1)
  server.stop(true)
})

test("auto-draft skips newsletters, bulk senders, and NO_REPLY verdicts", async () => {
  const { server } = mockLlm("NO_REPLY")
  const { inbox, plugin } = await setup()
  const bulk = incomingMessage("t-bulk", { headers: { listUnsubscribe: "<https://x.example/unsub>" } })
  inbox.store.putThread({ id: "t-bulk", subject: bulk.subject, snippet: "", participants: [bulk.from], messageCount: 1, lastDate: bulk.date, unread: true, starred: false, important: true, done: false, trashed: false, sent: false, snoozedUntil: null, labels: [], hasAttachment: false })
  inbox.store.putMessage(bulk)
  await plugin.onMessageReceived!(bulk, inbox)
  expect(inbox.drafts().length).toBe(0)

  const fyi = incomingMessage("t-fyi")
  inbox.store.putThread({ id: "t-fyi", subject: fyi.subject, snippet: "", participants: [fyi.from], messageCount: 1, lastDate: fyi.date, unread: true, starred: false, important: true, done: false, trashed: false, sent: false, snoozedUntil: null, labels: [], hasAttachment: false })
  inbox.store.putMessage(fyi)
  await plugin.onMessageReceived!(fyi, inbox)
  expect(inbox.drafts().length).toBe(0)
  expect(inbox.store.hasAgentRun("auto_draft", "t-fyi")).toBe(true)
  server.stop(true)
})

test("unsubscribe blocks private hosts and reports one-click results", async () => {
  const { inbox } = await setup()
  const ssrf = incomingMessage("t-ssrf", { headers: { listUnsubscribe: "<https://192.168.1.1/unsub>", listUnsubscribePost: "List-Unsubscribe=One-Click" } })
  inbox.store.putThread({ id: "t-ssrf", subject: "x", snippet: "", participants: [ssrf.from], messageCount: 1, lastDate: ssrf.date, unread: true, starred: false, important: true, done: false, trashed: false, sent: false, snoozedUntil: null, labels: [], hasAttachment: false })
  inbox.store.putMessage(ssrf)
  const blocked = await unsubscribeThread(inbox, "t-ssrf")
  expect(blocked).toEqual({ kind: "oneclick", url: "https://192.168.1.1/unsub", done: false })

  const mailtoMsg = incomingMessage("t-mailto", { headers: { listUnsubscribe: "<mailto:unsub@example.com>" } })
  inbox.store.putThread({ id: "t-mailto", subject: "x", snippet: "", participants: [mailtoMsg.from], messageCount: 1, lastDate: mailtoMsg.date, unread: true, starred: false, important: true, done: false, trashed: false, sent: false, snoozedUntil: null, labels: [], hasAttachment: false })
  inbox.store.putMessage(mailtoMsg)
  const result = await unsubscribeThread(inbox, "t-mailto")
  expect(result.kind).toBe("mailto")
  expect(inbox.store.getDraft((result as { draftId: string }).draftId)!.to[0]!.email).toBe("unsub@example.com")
})

test("teachSplit persists the rule and reclassifies existing threads", async () => {
  const { inbox } = await setup()
  const target = inbox.list("important").threads[0]!
  const email = target.participants[0]!.email
  const { rule, reclassified } = teachSplit(inbox, email, false)
  expect(rule.pattern).toBe(email.toLowerCase())
  expect(reclassified).toBeGreaterThanOrEqual(1)
  expect(inbox.thread(target.id)!.important).toBe(false)
  // The rule drives future classification through the plugin.
  const plugin = workflowsPlugin(inbox)
  expect(plugin.classify!({ ...target, important: true } as Thread)).toBe(false)
})
