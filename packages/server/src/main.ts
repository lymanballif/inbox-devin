import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { homedir, networkInterfaces } from "node:os"
import { join } from "node:path"
import { FakeProvider, Inbox, Store } from "@inbox/core"
import { DEFAULT_PORT } from "@inbox/protocol"
import { createHandler } from "./index.ts"

const LOOPBACK_HOSTS = ["127.0.0.1", "::1", "localhost"]

function lanAddresses() {
  return Object.values(networkInterfaces())
    .flat()
    .filter((n): n is NonNullable<typeof n> => Boolean(n && n.family === "IPv4" && !n.internal))
    .map((n) => n.address)
}

function resolveTls(home: string, hostname: string) {
  const certEnv = process.env.INBOX_TLS_CERT
  const keyEnv = process.env.INBOX_TLS_KEY
  if (Boolean(certEnv) !== Boolean(keyEnv)) throw new Error("Set both INBOX_TLS_CERT and INBOX_TLS_KEY")
  if (certEnv && keyEnv) return { cert: Bun.file(certEnv), key: Bun.file(keyEnv) }
  if (LOOPBACK_HOSTS.includes(hostname)) return undefined

  const certPath = join(home, "tls-cert.pem")
  const keyPath = join(home, "tls-key.pem")
  const sansPath = join(home, "tls-sans")
  const ips = lanAddresses().sort()
  const sans = ["DNS:localhost", "IP:127.0.0.1", ...ips.map((ip) => `IP:${ip}`)].join(",")
  const saved = existsSync(sansPath) ? readFileSync(sansPath, "utf8").trim().split(",") : []
  const covered =
    hostname !== "0.0.0.0" ? saved.includes(`IP:${hostname}`) : !ips.length || ips.some((ip) => saved.includes(`IP:${ip}`))
  if (!existsSync(certPath) || !existsSync(keyPath) || !covered) {
    writeFileSync(keyPath, "", { mode: 0o600 })
    const result = Bun.spawnSync([
      "openssl",
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-keyout",
      keyPath,
      "-out",
      certPath,
      "-days",
      "365",
      "-nodes",
      "-subj",
      "/CN=inbox-local",
      "-addext",
      `subjectAltName=${sans}`,
    ])
    if (result.exitCode !== 0)
      throw new Error(
        `Refusing to serve cleartext HTTP on ${hostname}. Set INBOX_TLS_CERT and INBOX_TLS_KEY, install openssl, or bind to 127.0.0.1.`,
      )
    chmodSync(keyPath, 0o600)
    writeFileSync(sansPath, sans)
  }
  return { cert: Bun.file(certPath), key: Bun.file(keyPath) }
}

const home = process.env.INBOX_HOME ?? join(homedir(), ".inbox")
mkdirSync(home, { recursive: true })
const tokenPath = join(home, "token")
if (!existsSync(tokenPath)) writeFileSync(tokenPath, crypto.randomUUID().replaceAll("-", ""), { mode: 0o600 })
const token = readFileSync(tokenPath, "utf8").trim()
const mcpTokenPath = join(home, "mcp-token")
if (!existsSync(mcpTokenPath)) writeFileSync(mcpTokenPath, crypto.randomUUID().replaceAll("-", ""), { mode: 0o600 })
const mcpToken = process.env.INBOX_MCP_TOKEN ?? readFileSync(mcpTokenPath, "utf8").trim()

const store = new Store(process.env.INBOX_DB ?? join(home, "inbox.db"))
const inbox = new Inbox(store, new FakeProvider())
await inbox.start()

const port = Number(process.env.INBOX_PORT ?? DEFAULT_PORT)
const hostname = process.env.INBOX_HOST ?? "127.0.0.1"
const tls = resolveTls(home, hostname)
const scheme = tls ? "https" : "http"
const server = Bun.serve({
  port,
  hostname,
  tls,
  idleTimeout: 0,
  fetch: createHandler(inbox, { token, mcpToken, staticDir: join(import.meta.dir, "../../app/dist") }),
})

console.log(`inbox server on ${scheme}://${server.hostname}:${server.port}`)
if (hostname === "0.0.0.0")
  lanAddresses().forEach((ip) => console.log(`pair a phone: ${scheme}://${ip}:${server.port}/pair?token=${token}`))
