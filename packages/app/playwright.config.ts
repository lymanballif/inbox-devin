import { defineConfig } from "@playwright/test"

const port = 4399

export default defineConfig({
  testDir: "e2e",
  workers: 1,
  use: { baseURL: `http://127.0.0.1:${port}` },
  webServer: {
    command: `rm -rf /tmp/inbox-e2e && bun ../server/src/main.ts`,
    env: { INBOX_HOME: "/tmp/inbox-e2e", INBOX_PORT: String(port), INBOX_MCP_TOKEN: "e2e-mcp-token", INBOX_UNDO_SEND_MS: "0" },
    url: `http://127.0.0.1:${port}/api/status`,
    reuseExistingServer: false,
  },
})
