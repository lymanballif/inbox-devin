// Install the inbox server as a launchd agent so it keeps running after logout/reboot.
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

const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${bun}</string>
    <string>${main}</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>WorkingDirectory</key>
  <string>${resolve(import.meta.dir, "../../..")}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>INBOX_HOME</key>
    <string>${inboxHome}</string>
    <key>INBOX_HOST</key>
    <string>0.0.0.0</string>
    <key>PATH</key>
    <string>/usr/local/bin:/usr/bin:/bin:${join(bun, "..")}</string>
  </dict>
  <key>StandardOutPath</key>
  <string>${join(inboxHome, "server.log")}</string>
  <key>StandardErrorPath</key>
  <string>${join(inboxHome, "server.log")}</string>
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
console.log(`inbox server installed and running as ${LABEL}`)
console.log(`logs: ${join(inboxHome, "server.log")}`)
console.log(`uninstall: launchctl bootout gui/$(id -u)/${LABEL} && rm ${path}`)
if (!existsSync(join(inboxHome, "token"))) console.log("note: first run will create ~/.inbox/token — check the log for the pairing URL")
