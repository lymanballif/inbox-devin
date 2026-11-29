# Inbox — agent-first, local-server email client

Source: https://x.com/ryanvogel/status/2127055611481497953 ("the same design as OpenCode").

## Architecture (from the video — non-negotiable)

```
Gmail ──► Server (on your Mac, always running) ──► Mac app
              │                                ├─► Browser
         All your mail (local)                 └─► Phone
              └──── replicates ────► second Mac: its own Server + its own copy (later)
```

- **One server, many windows.** A small local server holds all mail. Every UI (Mac app, browser, phone) is a thin window onto it.
- **Fast, offline, always running.** UI reads from the local server, never from Gmail. Server keeps syncing after the app quits.
- **Your mail, on your machines.** No Inbox cloud in the middle. Gmail is only an upstream.
- **Agent first, adaptable, extendable server and UI.**

## Package layout (mirrors OpenCode's dependency direction)

Bun + TypeScript monorepo. Minimal dependencies: `bun:sqlite`, `Bun.serve`, one UI framework (SolidJS + Vite), Playwright for e2e. Nothing else without a reason.

| Package | Role | May depend on |
|---|---|---|
| `packages/schema` | Types + runtime validators: Account, Thread, Message, Label, Draft, Action, Event | — |
| `packages/core` | SQLite store (FTS5 search), sync engine, provider interface (Gmail, Fake), outbox, event bus, plugin host | schema |
| `packages/protocol` | HTTP route contract + event union (single source of truth for the API) | schema |
| `packages/server` | `Bun.serve` on `127.0.0.1:4317`: REST API, `GET /event` SSE stream, `/mcp` endpoint, serves built UI, token auth + phone pairing | core, protocol |
| `packages/client` | Typed fetch client + SSE subscription with reconnect | schema, protocol (never core/server) |
| `packages/app` | SolidJS web UI (desktop + responsive phone/PWA) | client |
| `packages/desktop` | Thin Tauri shell that opens the local server URL (M5) | — |

## Data + sync

- SQLite at `~/.inbox/inbox.db`: `account`, `thread`, `message`, `label`, `thread_label`, `outbox`, `event_log`, `message_fts` (FTS5).
- **Local-first actions:** archive/star/read/label/snooze/send are applied to SQLite immediately, emitted on the bus (UI updates < 50 ms), and queued in `outbox`; a worker replays them to Gmail with retry. Works offline.
- **Gmail provider:** OAuth installed-app flow (loopback redirect), initial sync via `threads.list`/`threads.get` (newest first, paged), incremental via `history.list` polling (~15 s) with full-resync fallback on expired historyId.
- **Fake provider:** seeded fixture mailbox (names/subjects like the video) so everything runs and is testable with no credentials. Default in dev.
- `event_log` is append-only and ordered — designed so a second Mac can replicate later (out of scope v1).

## API sketch (protocol)

`GET /thread?view=important|other|starred|sent|done&cursor=` · `GET /thread/:id` · `POST /action` `{type, threadIds, ...}` · `POST /undo` · `POST /draft` · `POST /send` · `GET /search?q=` · `GET /event` (SSE: `thread.updated`, `thread.removed`, `sync.status`, `draft.updated`) · `POST /agent/ask` · `/mcp`.

## Agent first

- `/mcp` exposes tools: `search_mail`, `list_threads`, `get_thread`, `apply_action`, `draft_mail` (no direct send — drafts always wait for explicit user approval in the UI; the MCP token cannot approve or send).
- In-app agent (⌘J "Ask"): OpenRouter tool-calling loop over the same tool registry — summarize, search, triage, and draft. Key from `OPENROUTER_API_KEY`, model via `INBOX_AGENT_MODEL`.
- Plugins in `~/.inbox/plugins/*.ts`: default-export `{ name, onMessageReceived, classify, commands }` — ingest-time importance classification, new-message hooks, and server-side commands that surface in the palette.
- Outbox retries use exponential backoff (≤ 5 min) and dead-letter after 8 attempts; a rejected action never blocks the queue behind it.
- Every bus event is appended to an ordered `event_log` table — the replication source for a second machine later.

## Speed (budgets, enforced by tests where possible)

- Keypress → UI change: < 16 ms for navigation, < 50 ms for actions (optimistic).
- Warm open: list painted < 300 ms. Thread open < 30 ms (prefetch next/prev bodies).
- Search: < 50 ms on 50k messages (FTS5).
- Virtualized list; no layout thrash; no network on the keypress path.

## Hotkeys (Superhuman set)

| Key | Action | Key | Action |
|---|---|---|---|
| `j` / `k` | next / prev | `Enter` / `o` | open |
| `Esc` | back | `e` | mark done (archive) |
| `Shift+E` | mark not done | `#` | trash |
| `h` | remind me (snooze) | `s` | star |
| `u` | toggle read | `l` | label |
| `x` | select | `Shift+J/K` | extend selection |
| `r` / `a` / `f` | reply / reply all / forward | `c` | compose |
| `Cmd+Enter` | send | `/` | search |
| `Cmd+K` | command palette | `z` | undo |
| `Tab` / `Shift+Tab` | next / prev split | `g i/s/d/t/e` | go inbox/starred/drafts/sent/done |
| `?` | shortcut cheatsheet | `Cmd+Shift+,` | settings |

All actions are also palette commands (one registry drives hotkeys, palette, and cheatsheet).

## Milestones

1. **Scaffold + server:** workspace, schema, protocol, core store + Fake provider, server REST + SSE, client. `bun test` green.
2. **UI + hotkeys:** split inbox (Important/Other), thread view, compose, palette, cheatsheet, optimistic actions + undo, dark UI matching the video. Playwright hotkey e2e.
3. **Gmail:** OAuth, initial + incremental sync, outbox replay. (Needs a Google OAuth client ID/secret from John.)
4. **Agent:** `/mcp`, Ask/summarize/draft via OpenRouter, plugin hooks.
5. **Always running + many windows:** launchd agent (`bun packages/server/src/install-service.ts`), phone pairing (terminal + in-app QR, HTTPS with persistent local CA) + PWA, Tauri shell.

## Model policy (John's rule)

Expensive models (Opus / Ultra) for planning and reviewing ONLY. SWE-2.1 for all implementation.
