// Install the inbox server as a launchd agent: starts at login and restarts on crash.
// (A LaunchAgent cannot outlive the login session — true pre-login always-on would need
// a root LaunchDaemon, which is out of scope for a per-user mailbox.)
// Usage: bun packages/server/src/install-service.ts
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"

const LABEL = "com.inbox.server"

if (process.platform !== "darwin") {
  console.error("launchd is macOS-only. On Linux, use systemd --user instead.")
  process.exit(1)
}

const home = homedir()
const bun = process.execPath
const main = resolve(import.meta.dir, "main.ts")
const inboxHome = process.env.INBOX_HOME ?? join(home, ".inbox")
mkdirSync(inboxHome, { recursive: true })

// plist is XML: paths with & < > must be escaped or launchd rejects the service outright.
const xml = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")

// Carry the install-time INBOX_* configuration into the agent: without it the service
// silently falls back to defaults (e.g. a custom INBOX_DB would open the wrong mailbox).
// Path values are resolved against the installer's cwd — the service's working directory
// is the repository root, so a relative path would otherwise point somewhere else.
const PATH_KEYS = new Set(["INBOX_DB", "INBOX_TLS_CERT", "INBOX_TLS_KEY"])
const passthrough = Object.entries(process.env)
  .filter(([key, value]) => key.startsWith("INBOX_") && value !== undefined && !["INBOX_HOME", "INBOX_HOST"].includes(key))
  .map(([key, value]) => {
    const carried = PATH_KEYS.has(key) ? resolve(value!) : value!
    return `    <key>${xml(key)}</key>\n    <string>${xml(carried)}</string>`
  })
  .join("\n")

const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml(bun)}</string>
    <string>${xml(main)}</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>WorkingDirectory</key>
  <string>${xml(resolve(import.meta.dir, "../../.."))}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>INBOX_HOME</key>
    <string>${xml(inboxHome)}</string>
    <key>INBOX_HOST</key>
    <string>0.0.0.0</string>
${passthrough}
    <key>PATH</key>
    <string>/usr/local/bin:/usr/bin:/bin:${xml(join(bun, ".."))}</string>
  </dict>
  <key>StandardOutPath</key>
  <string>${xml(join(inboxHome, "server.log"))}</string>
  <key>StandardErrorPath</key>
  <string>${xml(join(inboxHome, "server.log"))}</string>
</dict>
</plist>
`

const dir = join(home, "Library", "LaunchAgents")
mkdirSync(dir, { recursive: true })
const path = join(dir, `${LABEL}.plist`)
writeFileSync(path, plist)

const unload = Bun.spawnSync(["launchctl", "bootout", `gui/${process.getuid!()}/${LABEL}`])
// bootout fails when nothing is loaded yet — that is fine.
const load = Bun.spawnSync(["launchctl", "bootstrap", `gui/${process.getuid!()}`, path])
if (load.exitCode !== 0) {
  console.error(`launchctl bootstrap failed: ${load.stderr.toString()}`)
  console.error(`plist written to ${path} — load manually with:\n  launchctl bootstrap gui/$(id -u) ${path}`)
  process.exit(1)
}
console.log(`inbox server installed and running as ${LABEL} — it starts at login and restarts on crash`)
console.log(`logs: ${join(inboxHome, "server.log")}`)
console.log(`uninstall: launchctl bootout gui/$(id -u)/${LABEL} && rm ${path}`)
if (!existsSync(join(inboxHome, "token"))) console.log("note: first run will create ~/.inbox/token — check the log for the pairing URL")
