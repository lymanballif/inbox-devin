import { expect, test } from "bun:test"
import { FakeProvider } from "../src/fake.ts"
import { Inbox } from "../src/inbox.ts"
import { Store } from "../src/store.ts"

test("two accounts ingest with account tagging and unified list", async () => {
  const store = new Store()
  const work = new FakeProvider()
  const personal = new FakeProvider()
  const inbox = new Inbox(store, new Map([["work", work], ["personal", personal]]))
  await inbox.start()
  const threads = inbox.list("important").threads
  expect(threads.length).toBeGreaterThan(0)
  const accounts = new Set(threads.map((t) => t.accountId))
  expect(accounts.has("work")).toBe(true)
  expect(accounts.has("personal")).toBe(true)
  inbox.stop()
})

test("sends and actions route through the thread's account provider", async () => {
  const store = new Store()
  const work = new FakeProvider()
  const personal = new FakeProvider()
  const inbox = new Inbox(store, new Map([["work", work], ["personal", personal]]))
  await inbox.start()
  const workThread = inbox.list("important").threads.find((t) => t.accountId === "work")!
  const personalThread = inbox.list("important").threads.find((t) => t.accountId === "personal")!
  inbox.act({ type: "done", threadIds: [personalThread.id] })
  await inbox.flush()
  expect(personal.applied.length).toBe(1)
  expect(work.applied.length).toBe(0)
  inbox.send({ threadId: workThread.id, to: [{ name: "", email: "x@example.com" }], cc: [], subject: "s", body: "b" }, undefined, true)
  await inbox.flush()
  expect(work.sent.length).toBe(1)
  expect(personal.sent.length).toBe(0)
  inbox.stop()
})
