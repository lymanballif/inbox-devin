import { existsSync } from "node:fs"
import type { Message, Thread } from "@inbox/schema"
import type { Inbox } from "./inbox.ts"

// A plugin is a TypeScript/JavaScript file in ~/.inbox/plugins default-exporting this shape.
export type Plugin = {
  name: string
  // Called once for each genuinely new message the sync engine ingests.
  onMessageReceived?: (message: Message, inbox: Inbox) => void | Promise<void>
  // Decide importance at ingest time: return true/false to override, undefined to keep the provider's value.
  classify?: (thread: Thread) => boolean | undefined
  // Extra commands for the palette. `run` executes on the server with full Inbox access.
  commands?: { id: string; title: string; run: (inbox: Inbox) => void | Promise<void> }[]
}

export type PluginInfo = { name: string; file: string; commands: { id: string; title: string }[]; error?: string }

export class PluginHost {
  readonly plugins: { plugin: Plugin; file: string }[] = []
  readonly errors: { file: string; error: string }[] = []

  private constructor(readonly inbox: Inbox) {}

  static async load(dir: string, inbox: Inbox) {
    const host = new PluginHost(inbox)
    if (!existsSync(dir)) return host
    const glob = new Bun.Glob("*.{ts,js}")
    for await (const file of glob.scan({ cwd: dir, absolute: true })) {
      try {
        const mod = await import(file)
        const plugin = mod.default as Plugin
        if (!plugin || typeof plugin.name !== "string") throw new Error("plugin must default-export { name }")
        host.plugins.push({ plugin, file })
      } catch (error) {
        host.errors.push({ file, error: error instanceof Error ? error.message : String(error) })
      }
    }
    return host
  }

  classify(thread: Thread) {
    for (const { plugin } of this.plugins) {
      const verdict = plugin.classify?.(thread)
      if (verdict !== undefined) return verdict
    }
    return undefined
  }

  async notifyReceived(messages: Message[]) {
    for (const { plugin } of this.plugins)
      if (plugin.onMessageReceived)
        for (const message of messages)
          await Promise.resolve()
            .then(() => plugin.onMessageReceived!(message, this.inbox))
            .catch(() => {})
  }

  info(): PluginInfo[] {
    return [
      ...this.plugins.map(({ plugin, file }) => ({
        name: plugin.name,
        file,
        commands: (plugin.commands ?? []).map((c) => ({ id: c.id, title: c.title })),
      })),
      ...this.errors.map((e) => ({ name: "(failed to load)", file: e.file, commands: [], error: e.error })),
    ]
  }

  async runCommand(id: string) {
    for (const { plugin } of this.plugins) {
      const command = plugin.commands?.find((c) => c.id === id)
      if (command) {
        await command.run(this.inbox)
        return true
      }
    }
    return false
  }
}
