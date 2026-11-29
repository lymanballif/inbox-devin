import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs"
import { homedir, networkInterfaces } from "node:os"
import { join } from "node:path"
import { FakeProvider, Inbox, Store } from "@inbox/core"
import { DEFAULT_PORT } from "@inbox/protocol"
import { createHandler } from "./index.ts"

const home = process.env.INBOX_HOME ?? join(homedir(), ".inbox")
mkdirSync(home, { recursive: true })
const tokenPath = join(home, "token")
if (!existsSync(tokenPath)) writeFileSync(tokenPath, crypto.randomUUID().replaceAll("-", ""), { mode: 0o600 })
const token = readFileSync(tokenPath, "utf8").trim()

const store = new Store(process.env.INBOX_DB ?? join(home, "inbox.db"))
const inbox = new Inbox(store, new FakeProvider())
await inbox.start()

const port = Number(process.env.INBOX_PORT ?? DEFAULT_PORT)
const hostname = process.env.INBOX_HOST ?? "127.0.0.1"
const server = Bun.serve({
  port,
  hostname,
  idleTimeout: 0,
  fetch: createHandler(inbox, { token, staticDir: join(import.meta.dir, "../../app/dist") }),
})

console.log(`inbox server on http://${server.hostname}:${server.port}`)
if (hostname === "0.0.0.0")
  Object.values(networkInterfaces())
    .flat()
    .filter((n) => n?.family === "IPv4" && !n.internal)
    .forEach((n) => console.log(`pair a phone: http://${n!.address}:${server.port}/pair?token=${token}`))
