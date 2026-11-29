import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { isIP } from "node:net"
import { homedir, networkInterfaces } from "node:os"
import { join } from "node:path"
import { FakeProvider, Inbox, PluginHost, Store } from "@inbox/core"
import { DEFAULT_PORT } from "@inbox/protocol"
import { createHandler } from "./index.ts"
import { workflowsPlugin } from "./workflows.ts"

const LOOPBACK_HOSTS = ["127.0.0.1", "::1", "localhost"]

function lanAddresses() {
  return Object.values(networkInterfaces())
    .flat()
    .filter((n): n is NonNullable<typeof n> => Boolean(n && n.family === "IPv4" && !n.internal))
    .map((n) => n.address)
}

// Rank addresses a phone can actually reach first: typical home subnets before VM bridges
// and other virtual interfaces. Plain lexicographic sorting would pick e.g. a docker bridge.
function lanRank(address: string) {
  if (address.startsWith("192.168.")) return 0
  if (address.startsWith("10.")) return 1
  const second = Number(address.split(".")[1])
  if (address.startsWith("172.") && second >= 16 && second <= 31) return 2
  return 3
}

function reachableLan() {
  return lanAddresses().sort((a, b) => lanRank(a) - lanRank(b) || a.localeCompare(b))
}

function runOpenssl(args: string[], hostname: string) {
  const result = Bun.spawnSync(["openssl", ...args])
  if (result.exitCode !== 0)
    throw new Error(
      `Refusing to serve cleartext HTTP on ${hostname}. Set INBOX_TLS_CERT and INBOX_TLS_KEY, install openssl, or bind to 127.0.0.1.`,
    )
}

function resolveTls(home: string, hostname: string) {
  const certEnv = process.env.INBOX_TLS_CERT
  const keyEnv = process.env.INBOX_TLS_KEY
  if (Boolean(certEnv) !== Boolean(keyEnv)) throw new Error("Set both INBOX_TLS_CERT and INBOX_TLS_KEY")
  if (certEnv && keyEnv) return { cert: Bun.file(certEnv), key: Bun.file(keyEnv) }
  if (LOOPBACK_HOSTS.includes(hostname)) return undefined

  // Keep one persistent local CA so re-issuing leaf certs for new LAN IPs never breaks device trust.
  const caCertPath = join(home, "ca-cert.pem")
  const caKeyPath = join(home, "ca-key.pem")
  const caCreated = !existsSync(caCertPath) || !existsSync(caKeyPath)
  if (caCreated) {
    writeFileSync(caKeyPath, "", { mode: 0o600 })
    runOpenssl(
      [
        "req",
        "-x509",
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:prime256v1",
        "-keyout",
        caKeyPath,
        "-out",
        caCertPath,
        "-days",
        "3650",
        "-nodes",
        "-subj",
        "/CN=inbox-local-ca",
        "-addext",
        "basicConstraints=critical,CA:TRUE",
        "-addext",
        "keyUsage=critical,keyCertSign,cRLSign",
      ],
      hostname,
    )
    chmodSync(caKeyPath, 0o600)
  }

  const certPath = join(home, "tls-cert.pem")
  const keyPath = join(home, "tls-key.pem")
  const sansPath = join(home, "tls-sans")
  const hosts = hostname === "0.0.0.0" ? reachableLan() : [hostname]
  const needed = hosts.map((host) => `${isIP(host) ? "IP" : "DNS"}:${host}`)
  const saved = existsSync(sansPath) ? readFileSync(sansPath, "utf8").trim().split(",") : []
  const covered = needed.every((san) => saved.includes(san))
  if (caCreated || !existsSync(certPath) || !existsSync(keyPath) || !covered) {
    const sans = ["DNS:localhost", "IP:127.0.0.1", ...needed].join(",")
    const csrPath = join(home, "tls.csr")
    const extPath = join(home, "tls.ext")
    writeFileSync(keyPath, "", { mode: 0o600 })
    writeFileSync(
      extPath,
      `subjectAltName=${sans}\nbasicConstraints=CA:FALSE\nkeyUsage=digitalSignature\nextendedKeyUsage=serverAuth\n`,
    )
    runOpenssl(
      [
        "req",
        "-new",
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:prime256v1",
        "-keyout",
        keyPath,
        "-out",
        csrPath,
        "-nodes",
        "-subj",
        "/CN=inbox-local",
      ],
      hostname,
    )
    runOpenssl(
      [
        "x509",
        "-req",
        "-in",
        csrPath,
        "-CA",
        caCertPath,
        "-CAkey",
        caKeyPath,
        "-CAcreateserial",
        "-out",
        certPath,
        "-days",
        "365",
        "-extfile",
        extPath,
      ],
      hostname,
    )
    chmodSync(keyPath, 0o600)
    writeFileSync(sansPath, sans)
    rmSync(csrPath, { force: true })
    rmSync(extPath, { force: true })
  }
  const cert = `${readFileSync(certPath, "utf8")}\n${readFileSync(caCertPath, "utf8")}`
  return { cert, key: Bun.file(keyPath), caCert: readFileSync(caCertPath, "utf8") }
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

// Gmail connects when OAuth tokens exist and the client credentials are configured
// (INBOX_GMAIL_CLIENT_ID / INBOX_GMAIL_CLIENT_SECRET). `bun main.ts auth` runs the
// loopback consent flow. Until then the demo provider keeps the app fully usable.
const gmailClientId = process.env.INBOX_GMAIL_CLIENT_ID ?? ""
const gmailClientSecret = process.env.INBOX_GMAIL_CLIENT_SECRET ?? ""
if (process.argv[2] === "auth") {
  const { runOAuthFlow } = await import("../../core/src/gmail/auth.ts")
  if (!gmailClientId || !gmailClientSecret) {
    console.error("Set INBOX_GMAIL_CLIENT_ID and INBOX_GMAIL_CLIENT_SECRET first (Google Cloud desktop OAuth client).")
    process.exit(1)
  }
  const tokens = await runOAuthFlow(home, gmailClientId, gmailClientSecret)
  console.log(`Gmail connected${tokens.email ? ` as ${tokens.email}` : ""} — restart the server to sync.`)
  process.exit(0)
}
const { loadTokens } = await import("../../core/src/gmail/auth.ts")
const gmailTokens = loadTokens(home)
// Tokens exist but credentials don't: falling back to the demo provider here would
// silently drop queued real sends — refuse to start instead.
if (gmailTokens && (!gmailClientId || !gmailClientSecret)) {
  console.error("Gmail is connected but INBOX_GMAIL_CLIENT_ID and INBOX_GMAIL_CLIENT_SECRET must both be set. Set them, or remove ~/.inbox/gmail-auth.json to use the demo mailbox.")
  process.exit(1)
}
const provider = gmailTokens && gmailClientId
  ? await (await import("../../core/src/gmail/provider.ts")).GmailProvider.create(home, gmailTokens, gmailClientId, gmailClientSecret)
  : new FakeProvider({ trickle: !!process.env.INBOX_DEMO_TRICKLE })
if (gmailTokens && gmailClientId) console.log(`gmail provider active (${provider.account.email})`)
const inbox = new Inbox(store, provider, join(home, "attachments"))
const plugins = await PluginHost.load(join(home, "plugins"), inbox)
plugins.plugins.push({ plugin: workflowsPlugin(inbox), file: "(built-in)" })
inbox.plugins = plugins
plugins.errors.forEach((e) => console.warn(`plugin ${e.file} failed to load: ${e.error}`))
await inbox.start({ undoSendMs: Number(process.env.INBOX_UNDO_SEND_MS ?? '5000') })

const port = Number(process.env.INBOX_PORT ?? DEFAULT_PORT)
const hostname = process.env.INBOX_HOST ?? "127.0.0.1"
const tls = resolveTls(home, hostname)
const scheme = tls ? "https" : "http"
// Pairing advertises the most reachable LAN address; the leaf cert covers every LAN address as a SAN.
const lan = hostname === "0.0.0.0" ? reachableLan()[0] : LOOPBACK_HOSTS.includes(hostname) ? undefined : hostname
const pairingUrl = lan ? `${scheme}://${lan}:${port}/pair?token=${token}` : undefined
const server = Bun.serve({
  port,
  hostname,
  tls,
  idleTimeout: 0,
  fetch: createHandler(inbox, { token, mcpToken, staticDir: join(import.meta.dir, "../../app/dist"), pairingUrl, caCert: tls?.caCert }),
})

console.log(`inbox server on ${scheme}://${server.hostname}:${server.port}`)
if (pairingUrl) {
  console.log(`pair a phone: ${pairingUrl}`)
  const alternates = hostname === "0.0.0.0" ? reachableLan().slice(1) : []
  if (alternates.length)
    console.log(`if that address is unreachable from the phone, try: ${alternates.map((a) => `${scheme}://${a}:${port}/pair?token=${token}`).join("  ")}`)
  const QRCode = await import("qrcode")
  console.log(await QRCode.default.toString(pairingUrl, { type: "terminal", small: true }))
}
