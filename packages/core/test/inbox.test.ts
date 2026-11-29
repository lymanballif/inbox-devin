import { expect, test } from "bun:test"
import { FakeProvider, Inbox, Store } from "@inbox/core"

async function setup(extra = 20) {
  const provider = new FakeProvider({ now: Date.UTC(2026, 10, 29, 12), extra })
  const inbox = new Inbox(new Store(), provider)
  await inbox.initialSync()
  return { inbox, provider }
}

test("initial sync splits important and other", async () => {
  const { inbox } = await setup()
  const important = inbox.list("important")
  expect(important.threads.length).toBeGreaterThan(5)
  expect(important.threads.every((t) => t.important && !t.done)).toBe(true)
  expect(important.threads[0]!.subject).toBe("Sunday afternoon")
  expect(important.counts.other).toBeGreaterThan(0)
})

test("done applies locally, emits, queues outbox, and replays to provider", async () => {
  const { inbox, provider } = await setup()
  const events: string[] = []
  inbox.bus.subscribe((event) => events.push(event.type))
  const id = inbox.list("important").threads[0]!.id
  const result = inbox.act({ type: "done", threadIds: [id] })
  expect(inbox.list("important").threads.some((t) => t.id === id)).toBe(false)
  expect(inbox.list("done").threads.some((t) => t.id === id)).toBe(true)
  expect(events).toContain("thread.updated")
  await inbox.flush()
  expect(provider.applied).toEqual([{ type: "done", threadIds: [id] }])
  expect(inbox.syncStatus().pending).toBe(0)

  inbox.revert(result.undoId)
  expect(inbox.list("important").threads.some((t) => t.id === id)).toBe(true)
  await inbox.flush()
  expect(provider.applied.at(-1)).toEqual({ type: "undone", threadIds: [id] })
})

test("offline provider keeps actions queued", async () => {
  const { inbox, provider } = await setup()
  provider.apply = () => Promise.reject(new Error("offline"))
  const id = inbox.list("important").threads[0]!.id
  inbox.act({ type: "star", threadIds: [id] })
  await inbox.flush()
  expect(inbox.syncStatus()).toMatchObject({ state: "offline", pending: 1 })
  expect(inbox.thread(id)!.starred).toBe(true)
})

test("search uses FTS with prefix matching", async () => {
  const { inbox } = await setup()
  expect(inbox.search("ramen").map((t) => t.subject)).toEqual(["Lunch?"])
  expect(inbox.search("menu boa").map((t) => t.subject)).toContain("Wren & Fox menu boards")
  expect(inbox.search('"; DROP')).toEqual([])
})

test("snooze hides a thread until the time passes", async () => {
  const { inbox } = await setup()
  const id = inbox.list("important").threads[0]!.id
  inbox.act({ type: "snooze", threadIds: [id], until: Date.now() + 60_000 })
  expect(inbox.list("important").threads.some((t) => t.id === id)).toBe(false)
  expect(inbox.list("snoozed").threads.some((t) => t.id === id)).toBe(true)
})

test("send appends to an existing thread and queues delivery", async () => {
  const { inbox, provider } = await setup()
  const id = inbox.list("important").threads[0]!.id
  inbox.send({ threadId: id, to: [{ name: "", email: "sasha@cloudbox.example" }], cc: [], subject: "Re: Sunday afternoon", body: "Yes please!" })
  expect(inbox.thread(id)!.messages.at(-1)!.body).toBe("Yes please!")
  await inbox.flush()
  expect(provider.sent).toHaveLength(1)
})

test("list and search stay fast on a large mailbox", async () => {
  const { inbox } = await setup(20_000)
  const listStart = performance.now()
  inbox.list("other", 500)
  const listMs = performance.now() - listStart
  const searchStart = performance.now()
  inbox.search("invoice")
  const searchMs = performance.now() - searchStart
  expect(listMs).toBeLessThan(50)
  expect(searchMs).toBeLessThan(50)
}, 60_000)

test("undo only reverts the action's flags, keeping a later reply", async () => {
  const { inbox } = await setup()
  const id = inbox.list("important").threads[0]!.id
  const { undoId } = inbox.act({ type: "star", threadIds: [id] })
  inbox.send({ threadId: id, to: [{ name: "", email: "a@example.com" }], cc: [], subject: "Re", body: "later reply" })
  const count = inbox.thread(id)!.messageCount
  inbox.revert(undoId)
  expect(inbox.thread(id)).toMatchObject({ starred: false, messageCount: count, sent: true, snippet: "later reply" })
})

test("wakeSnoozed re-announces threads whose reminder came due", async () => {
  const { inbox } = await setup()
  const id = inbox.list("important").threads[0]!.id
  const due = Date.now() + 1000
  inbox.act({ type: "snooze", threadIds: [id], until: due })
  const woken: string[] = []
  inbox.bus.subscribe((event) => event.type === "thread.updated" && woken.push(event.thread.id))
  inbox.wakeSnoozed(due - 1)
  expect(woken).toEqual([])
  inbox.wakeSnoozed(due)
  expect(woken).toEqual([id])
  expect(inbox.thread(id)!.snoozedUntil).toBeNull()
})

test("undoing a snooze on a done thread keeps it done", async () => {
  const { inbox } = await setup()
  const id = inbox.list("important").threads[0]!.id
  inbox.act({ type: "done", threadIds: [id] })
  const { undoId } = inbox.act({ type: "snooze", threadIds: [id], until: Date.now() + 60_000 })
  inbox.revert(undoId)
  expect(inbox.thread(id)).toMatchObject({ done: true })
  expect(inbox.list("done").threads.some((t) => t.id === id)).toBe(true)
})

test("undoing read restores only the messages that were unread", async () => {
  const { inbox } = await setup()
  const thread = inbox.list("important").threads.find((t) => t.unread && t.messageCount > 1)!
  const unreadBefore = inbox.thread(thread.id)!.messages.map((m) => m.unread)
  const { undoId } = inbox.act({ type: "read", threadIds: [thread.id] })
  inbox.revert(undoId)
  expect(inbox.thread(thread.id)!.messages.map((m) => m.unread)).toEqual(unreadBefore)
  expect(unreadBefore).toContain(false)
})

test("agent drafts stay pending until approved or discarded", async () => {
  const { inbox, provider } = await setup()
  const draft = inbox.saveDraft({ threadId: null, to: [{ name: "", email: "sam@example.com" }], cc: [], subject: "Check in", body: "Ready?" })
  await inbox.flush()
  expect(provider.sent).toHaveLength(0)
  expect(inbox.drafts().map((d) => d.id)).toEqual([draft.id])

  const approved = inbox.approveDraft(draft.id)
  await inbox.flush()
  expect(approved?.thread.sent).toBe(true)
  expect(provider.sent).toHaveLength(1)
  expect(inbox.drafts()).toHaveLength(0)
  expect(inbox.approveDraft(draft.id)).toBeNull()

  const second = inbox.saveDraft({ threadId: null, to: [{ name: "", email: "sam@example.com" }], cc: [], subject: "Drop", body: "Never mind" })
  expect(inbox.discardDraft(second.id)).toBe(true)
  expect(inbox.drafts()).toHaveLength(0)
  expect(provider.sent).toHaveLength(1)
})

test("approveDraft rolls back draft deletion if writing the message fails", async () => {
  const { inbox } = await setup()
  const draft = inbox.saveDraft({ threadId: null, to: [{ name: "", email: "sam@example.com" }], cc: [], subject: "Keep", body: "Retry me" })
  const orig = inbox.store.putMessage.bind(inbox.store)
  inbox.store.putMessage = () => {
    throw new Error("disk full")
  }
  expect(() => inbox.approveDraft(draft.id)).toThrow("disk full")
  inbox.store.putMessage = orig
  expect(inbox.drafts().map((d) => d.id)).toEqual([draft.id])
})

test("failed outbox items back off and later items are not blocked", async () => {
  const { inbox, provider } = await setup()
  const first = inbox.list("important").threads[0]!.id
  const second = inbox.list("important").threads[1]!.id
  let failFirst = true
  const applied: string[] = []
  provider.apply = (action) => {
    if (failFirst && action.threadIds[0] === first) return Promise.reject(new Error("rejected"))
    applied.push(action.threadIds[0]!)
    return Promise.resolve()
  }
  inbox.act({ type: "star", threadIds: [first] })
  inbox.act({ type: "star", threadIds: [second] })
  await inbox.flush()
  // The failing item stays queued but the one behind it was still delivered.
  expect(applied).toContain(second)
  expect(inbox.syncStatus().pending).toBe(1)
  // Backoff: an immediate re-flush does not retry the failed item yet.
  failFirst = false
  await inbox.flush()
  expect(applied).not.toContain(first)
})

test("outbox items give up after the max attempts and surface an error state", async () => {
  const { inbox } = await setup()
  inbox.store.enqueue("action", { type: "star", threadIds: ["t1"] })
  const item = inbox.store.pending()[0]!
  for (let i = 0; i < 8; i++) inbox.store.failOutbox(item.id)
  expect(inbox.store.pending()).toHaveLength(0)
  expect(inbox.store.deadCount()).toBe(1)
  expect(inbox.syncStatus().state).toBe("error")
  expect(inbox.syncStatus().message).toMatch(/failed permanently/)
})

test("wakeSnoozed catches reminders that expired while the server was down", async () => {
  const { inbox } = await setup()
  const id = inbox.list("important").threads[0]!.id
  inbox.act({ type: "snooze", threadIds: [id], until: Date.now() - 1000 })
  const woken: string[] = []
  inbox.bus.subscribe((event) => event.type === "thread.updated" && woken.push(event.thread.id))
  inbox.wakeSnoozed()
  expect(woken).toEqual([id])
  expect(inbox.list("important").threads.some((t) => t.id === id)).toBe(true)
  // Not re-announced on the next pass.
  woken.length = 0
  inbox.wakeSnoozed()
  expect(woken).toEqual([])
})
