import { defineConfig } from "vite"
import solid from "vite-plugin-solid"

const target = `http://127.0.0.1:${process.env.INBOX_PORT ?? 4317}`

export default defineConfig({
  plugins: [solid()],
  server: { port: 5317, proxy: { "/api": target, "/mcp": target, "/pair": target } },
  build: { target: "es2022" },
})
