import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js"
import { HtmlBody } from "./HtmlBody.tsx"
import type { Thread } from "@inbox/schema"
import { commands, formatKey, handleKey, pendingChord } from "./commands.ts"
import * as s from "./state.ts"

const ROW = 34

export function App() {
  onMount(() => {
    void s.boot()
    window.addEventListener("keydown", handleKey)
    onCleanup(() => window.removeEventListener("keydown", handleKey))
  })
  return (
    <div class="app">
      <main class="main">
        <Header />
        <Show when={s.state.openId} fallback={<List />}>
          <ThreadView />
        </Show>
      </main>
      <Side />
      <Show when={s.state.compose}>
        <Compose />
      </Show>
      <Show when={s.state.overlay === "palette"}>
        <Palette />
      </Show>
      <Show when={s.state.overlay === "help"}>
        <Help />
      </Show>
      <Show when={s.state.overlay === "snooze"}>
        <Snooze />
      </Show>
      <Show when={s.state.overlay === "label"}>
        <Prompt title="Add label" placeholder="Label name" onSubmit={(label) => void s.act("label", { label })} />
      </Show>
      <Show when={s.state.overlay === "ask"}>
        <Ask />
      </Show>
      <Show when={s.state.overlay === "drafts"}>
        <Drafts />
      </Show>
      <Show when={s.state.overlay === "pair"}>
        <Pair />
      </Show>
      <Show when={s.state.overlay === "briefing"}>
        <Briefing />
      </Show>
      <Show when={s.state.overlay === "signature"}>
          <Signature />
        </Show>
        <Show when={s.state.overlay === "snippets"}>
        <Snippets />
      </Show>
      <Show when={pendingChord()}>
        {(chord) => <div class="chord" data-testid="chord">{chord()} …</div>}
      </Show>
      <Show when={s.state.toast}>
        {(toast) => (
          <div class="toast" data-testid="toast">
            {toast().text}
            <Show when={toast().undoId}>
              <button onClick={() => void s.undo()}>
                Undo <kbd>Z</kbd>
              </button>
            </Show>
          </div>
        )}
      </Show>
    </div>
  )
}

function Header() {
  let input: HTMLInputElement | undefined
  return (
    <header class="header">
      <Show
        when={s.state.search}
        fallback={
          <nav class="splits">
            <button class="icon" title="Command palette (⌘K)" onClick={() => s.setOverlay("palette")}>
              ☰
            </button>
            <Show when={s.state.accountFilter}>
              {(account) => (
                <button class="pill account-filter" data-testid="account-filter" title="Clear account filter (0)" onClick={() => s.filterAccount(null)}>
                  {account()}
                </button>
              )}
            </Show>
            <For each={s.state.view === "important" || s.state.view === "other" ? s.splits : [s.state.view]}>
              {(view) => (
                <button class="split" classList={{ active: s.state.view === view }} onClick={() => void s.loadView(view)}>
                  {s.viewNames[view]} <span class="count">{s.state.counts[view]}</span>
                </button>
              )}
            </For>
          </nav>
        }
      >
        <input
          ref={(el) => {
            input = el
            queueMicrotask(() => el.focus())
          }}
          class="search"
          placeholder="Search mail"
          data-testid="search"
          value={s.state.search?.query ?? ""}
          onInput={(e) => void s.runSearch(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape") s.endSearch()
            if (e.key === "Enter" || e.key === "ArrowDown") {
              e.preventDefault()
              input?.blur()
            }
          }}
        />
      </Show>
      <div class="tools">
        <Show when={s.state.drafts.length > 0}>
          <button class="pill" data-testid="drafts-pill" onClick={() => s.setOverlay("drafts")}>
            {s.state.drafts.length} {s.state.drafts.length === 1 ? "draft" : "drafts"} to approve
          </button>
        </Show>
        <span class={`sync ${s.state.sync.state}`} title={`${s.state.sync.state}${s.state.sync.pending ? ` · ${s.state.sync.pending} pending` : ""}`} />
        <button class="icon" title="Search (/)" onClick={() => (s.state.search ? s.endSearch() : s.startSearch())}>
          ⌕
        </button>
        <button class="icon" title="Compose (C)" onClick={() => void s.startCompose("new")}>
          ✎
        </button>
      </div>
    </header>
  )
}

type Item = { kind: "header"; label: string } | { kind: "thread"; thread: Thread; index: number }

function groupLabels(date: number, now: Date) {
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  if (date >= start) return "Today"
  if (date >= start - 86_400_000) return "Yesterday"
  if (date >= new Date(now.getFullYear(), now.getMonth(), 1).getTime()) return "Earlier this month"
  return new Date(date).toLocaleDateString(undefined, { month: "long", year: "numeric" })
}

function List() {
  const [scroll, setScroll] = createSignal(0)
  const [height, setHeight] = createSignal(800)
  let el: HTMLDivElement | undefined
  const items = createMemo(() => {
    const now = new Date()
    const out: Item[] = []
    let last = ""
    s.visible().forEach((thread, index) => {
      const label = groupLabels(thread.lastDate, now)
      if (label !== last) out.push({ kind: "header", label })
      last = label
      out.push({ kind: "thread", thread, index })
    })
    return out
  })
  const rowOf = createMemo(() => {
    const map = new Map<number, number>()
    items().forEach((item, row) => item.kind === "thread" && map.set(item.index, row))
    return map
  })
  const windowed = createMemo(() => {
    const first = Math.max(0, Math.floor(scroll() / ROW) - 10)
    const last = Math.min(items().length, Math.ceil((scroll() + height()) / ROW) + 10)
    return items().slice(first, last).map((item, i) => ({ item, row: first + i }))
  })
  onMount(() => {
    const observer = new ResizeObserver(() => setHeight(el!.clientHeight))
    observer.observe(el!)
    onCleanup(() => observer.disconnect())
  })
  createEffect(() => {
    const row = rowOf().get(s.state.cursor)
    if (row === undefined || !el) return
    const top = row * ROW
    if (top < el.scrollTop + ROW) el.scrollTop = Math.max(0, top - ROW)
    else if (top + ROW > el.scrollTop + el.clientHeight) el.scrollTop = top + ROW * 2 - el.clientHeight
  })
  return (
    <div class="list" ref={el} onScroll={(e) => setScroll(e.currentTarget.scrollTop)} data-testid="list">
      <Show when={s.visible().length === 0}>
        <div class="empty">{s.state.search ? (s.state.search.query ? "No results" : "Type to search") : "Inbox zero. Nice."}</div>
      </Show>
      <div style={{ height: `${items().length * ROW}px`, position: "relative" }}>
        <For each={windowed()}>
          {(entry) => {
            const item = entry.item
            if (item.kind === "header")
              return (
                <div class="group" style={{ top: `${entry.row * ROW}px` }}>
                  {item.label}
                </div>
              )
            return <Row thread={item.thread} index={item.index} top={entry.row * ROW} />
          }}
        </For>
      </div>
    </div>
  )
}

// Touch swipe for phone clients: right swipe dones the conversation, left snoozes
// until tomorrow — the same verbs as e/h on desktop, fired when the row travels far
// enough that the intent is unambiguous.
function swipeGestures(el: HTMLElement, thread: () => Thread) {
  let startX = 0
  let startY = 0
  let tracking = false
  el.addEventListener("touchstart", (e) => {
    const touch = e.touches[0]!
    startX = touch.clientX
    startY = touch.clientY
    tracking = true
  }, { passive: true })
  el.addEventListener("touchmove", (e) => {
    if (!tracking) return
    const touch = e.touches[0]!
    const dx = touch.clientX - startX
    const dy = touch.clientY - startY
    if (Math.abs(dy) > Math.abs(dx)) return tracking = false
    el.style.transform = `translateX(${dx * 0.6}px)`
    el.style.background = dx > 60 ? "#15321f" : dx < -60 ? "#2d2413" : ""
  }, { passive: true })
  el.addEventListener("touchend", (e) => {
    if (!tracking) return
    tracking = false
    // Degenerate touchend events (synthesized or interrupted) can carry no
    // changedTouches; treat those as zero-travel rather than throwing.
    const dx = (e.changedTouches[0]?.clientX ?? startX) - startX
    el.style.transform = ""
    el.style.background = ""
    if (Math.abs(dx) < 80) return
    s.setCursorByThread(thread().id)
    if (dx > 0) void s.act("done")
    else {
      const tomorrow = new Date()
      tomorrow.setDate(tomorrow.getDate() + 1)
      tomorrow.setHours(8, 0, 0, 0)
      void s.act("snooze", { until: tomorrow.getTime() })
    }
  })
}

function Row(props: { thread: Thread; index: number; top: number }) {
  const t = () => props.thread
  const names = () => {
    const me = s.state.account.email
    const list = t().participants.map((p) => (p.email === me ? "me" : p.name.split(" ")[0] || p.email))
    return t().participants.length === 1 ? t().participants[0]!.name || t().participants[0]!.email : list.join(", ")
  }
  return (
    <div
      class="row"
      data-testid="row"
      data-id={t().id}
      classList={{ cursor: s.state.cursor === props.index, unread: t().unread, selected: s.state.selected.includes(t().id) }}
      style={{ top: `${props.top}px` }}
      onMouseMove={(e) => (e.movementX !== 0 || e.movementY !== 0) && s.state.cursor !== props.index && s.setCursor(props.index)}
      onClick={() => s.open(props.index)}
      ref={(el) => swipeGestures(el, t)}
    >
      <span class="dot" />
      <span class="from">
        {names()}
        <Show when={t().messageCount > 1}>
          <span class="n">{t().messageCount}</span>
        </Show>
      </span>
      <span class="subject">
        {t().subject}
        <span class="snippet">{t().snippet}</span>
      </span>
      <span class="flags">
        <Show when={t().hasAttachment}>⌁</Show>
        <Show when={t().starred}>★</Show>
        <For each={t().labels}>{(label) => <span class="label">{label}</span>}</For>
      </span>
      <span class="date">{formatDate(t().lastDate)}</span>
    </div>
  )
}

function ThreadView() {
  const detail = () => (s.state.openId ? s.state.details[s.state.openId] : undefined)
  return (
    <>
      <div class="thread-bar" data-testid="thread-bar">
        <button class="back" onClick={() => s.close()}>← Back</button>
        <span style={{ flex: 1 }} />
        <button onClick={() => void s.act("done")}>Done</button>
        <button onClick={() => void s.startCompose("reply")}>Reply</button>
      </div>
      <div class="thread" data-testid="thread">
      <Show when={detail()} fallback={<div class="empty">Loading…</div>}>
        {(d) => (
          <>
            <h1>
              {d().subject}
              <Show when={d().starred}>
                <span class="star">★</span>
              </Show>
              <For each={d().labels}>{(label) => <span class="label">{label}</span>}</For>
            </h1>
            <For each={d().messages}>
              {(m) => (
                <article class="message">
                  <div class="meta">
                    <strong>{m.from.name || m.from.email}</strong>
                    <span>to {m.to.map((a) => a.name || a.email).join(", ")}</span>
                    <time>{new Date(m.date).toLocaleString()}</time>
                  </div>
                  <Show when={m.bodyHtml} fallback={<div class="body">{m.body}</div>}>
                    <HtmlBody html={m.bodyHtml!} />
                  </Show>
                  <Show when={m.attachments?.length}>
                    <div class="attachments">
                      <For each={m.attachments}>
                        {(att) => (
                          <a class="attachment-chip" data-testid="attachment" href={`/api/messages/${encodeURIComponent(m.id)}/attachments/${encodeURIComponent(att.id)}`}>
                            {att.filename} <span>{Math.ceil(att.size / 1024)} KB</span>
                          </a>
                        )}
                      </For>
                    </div>
                  </Show>
                </article>
              )}
            </For>
            <div class="hint">
              <kbd>↵</kbd> reply all · <kbd>R</kbd> reply · <kbd>F</kbd> forward · <kbd>E</kbd> done · <kbd>Esc</kbd> back
            </div>
          </>
        )}
      </Show>
      </div>
    </>
  )
}

function Side() {
  const thread = () => (s.state.openId ? s.state.details[s.state.openId] : s.current())
  const person = () => {
    if (s.state.sidebarContact) return s.state.sidebarContact
    const t = thread()
    if (!t) return null
    return t.participants.find((p) => p.email !== s.state.account.email) ?? t.participants[0]
  }
  const open = (threadId: string) => s.openThreadById(threadId)
  return (
    <aside class="side">
      <Show when={person()}>
        {(p) => (
          <div class="person">
            <strong>{p().name}</strong>
            <span>{p().email}</span>
          </div>
        )}
      </Show>
      <Show when={s.state.sidebar && s.state.sidebarContact}>
        <div class="side-threads" data-testid="contact-sidebar">
          <div class="side-threads-head">
            <span>Past threads</span>
            <button class="icon" title="Close contact sidebar (i)" onClick={() => void s.toggleSidebar()}>×</button>
          </div>
          <div class="side-threads-list">
            <For each={s.state.sidebarThreads} fallback={<div class="empty">Loading…</div>}>
              {(t) => (
                <button class="sidebar-thread" onClick={() => open(t.id)}>
                  <span>{t.subject || "(no subject)"}</span>
                  <span class="sidebar-date">{new Date(t.lastDate).toLocaleDateString()}</span>
                </button>
              )}
            </For>
          </div>
        </div>
      </Show>
      <div class="account">
        <span>{s.state.account.email}</span>
        <button class="icon" title="Keyboard shortcuts (?)" onClick={() => s.setOverlay("help")}>
          ?
        </button>
      </div>
    </aside>
  )
}

function RecipientInput(props: { placeholder: string; value: string; onChange: (value: string) => void; autofocus?: boolean }) {
  const [suggestions, setSuggestions] = createSignal<{ email: string; name: string }[]>([])
  const [open, setOpen] = createSignal(false)
  const [active, setActive] = createSignal(0)
  let timer: ReturnType<typeof setTimeout> | undefined
  let fetchedToken = ""
  const currentToken = () => props.value.split(/[,;]/).at(-1)?.trim() ?? ""
  const complete = (email: string) => {
    const parts = props.value.split(/[,;]/)
    parts[parts.length - 1] = ` ${email}`
    props.onChange(parts.join(",").replace(/^,/, "").trimStart() + ", ")
    setOpen(false)
  }
  // Completed recipient tokens — split on whitespace as well since sendCompose treats
  // space-separated addresses as separate recipients.
  const tokens = (value: string) => value.split(/[,;]/).slice(0, -1).flatMap((t) => t.trim().toLowerCase().split(/\s+/)).filter(Boolean)
  const query = (value: string) => {
    props.onChange(value)
    clearTimeout(timer)
    const token = value.split(/[,;]/).at(-1)?.trim() ?? ""
    if (token.length < 2) return setOpen(false)
    timer = setTimeout(() => {
      fetchedToken = token
      void s.searchContactSuggestions(token).then((hits) => {
        if (currentToken() !== token) return
        // Dedupe against completed recipient tokens by exact address, not substring:
        // joann@example.com must not hide ann@example.com.
        const taken = tokens(value)
        const filtered = hits.filter((h) => !taken.includes(h.email.toLowerCase()))
        setSuggestions(filtered)
        setActive(0)
        setOpen(filtered.length > 0)
      })
    }, 120)
  }
  return (
    <div class="recipient-field">
      <input
        placeholder={props.placeholder}
        value={props.value}
        data-testid={`recipient-${props.placeholder.toLowerCase()}`}
        onInput={(e) => query(e.currentTarget.value)}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" && open()) {
            e.preventDefault()
            setActive((i) => Math.min(i + 1, suggestions().length - 1))
            return
          }
          if (e.key === "ArrowUp" && open()) {
            e.preventDefault()
            setActive((i) => Math.max(i - 1, 0))
            return
          }
          // Cmd/Ctrl+Enter is the send shortcut — never swallow it for completion.
          if ((e.key === "Tab" || e.key === "Enter") && !e.metaKey && !e.ctrlKey && open()) {
            // Stale dropdown (typed past the fetched token): ignore it so Tab moves on
            // instead of completing an unrelated contact.
            if (currentToken() !== fetchedToken) {
              setOpen(false)
              return
            }
            const hit = suggestions()[active()]
            if (hit) {
              e.preventDefault()
              e.stopPropagation()
              complete(hit.email)
            }
          }
          if (e.key === "Escape" && open()) {
            e.stopPropagation()
            setOpen(false)
          }
        }}
        onBlur={() => setTimeout(() => setOpen(false), 150)}
        ref={(el) => props.autofocus && queueMicrotask(() => el.focus())}
      />
      <Show when={open()}>
        <div class="autocomplete" data-testid="autocomplete">
          <For each={suggestions()}>
            {(hit, index) => (
              <button
                class="autocomplete-item"
                classList={{ active: index() === active() }}
                onMouseDown={(e) => { e.preventDefault(); complete(hit.email) }}
              >
                <strong>{hit.name || hit.email}</strong>
                <span>{hit.email}</span>
              </button>
            )}
          </For>
        </div>
      </Show>
    </div>
  )
}

function Compose() {
  // Solid re-evaluates child bindings during the same flush that nulls the compose,
  // before <Show> disposes — so a null-safe fallback is required here, not optional.
  const EMPTY: import("./state").ComposeState = { threadId: null, to: "", cc: "", subject: "", body: "" }
  const c = () => s.state.compose ?? EMPTY
  const [sendLaterOpen, setSendLaterOpen] = createSignal(false)
  const keys = (e: KeyboardEvent) => {
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
      e.preventDefault()
      void s.sendCompose()
    }
    if (e.key === "Escape") s.closeCompose()
  }
  const laterOptions = () => {
    const now = new Date()
    const tomorrow = new Date(now)
    tomorrow.setDate(now.getDate() + 1)
    tomorrow.setHours(8, 0, 0, 0)
    const monday = new Date(now)
    monday.setDate(now.getDate() + ((8 - now.getDay()) % 7 || 7))
    monday.setHours(8, 0, 0, 0)
    return [
      { label: "In an hour", sendAt: Date.now() + 3_600_000 },
      { label: "Tomorrow 8am", sendAt: tomorrow.getTime() },
      { label: "Monday 8am", sendAt: monday.getTime() },
    ]
  }
  return (
    <div class="compose" data-testid="compose" onKeyDown={keys}>
      <RecipientInput placeholder="To" value={c().to} onChange={(to) => s.updateCompose({ to })} autofocus={!c().to} />
      <RecipientInput placeholder="Cc" value={c().cc} onChange={(cc) => s.updateCompose({ cc })} />
      <input placeholder="Subject" value={c().subject} onInput={(e) => s.updateCompose({ subject: e.currentTarget.value })} />
      <textarea placeholder="Write…" value={c().body} onInput={(e) => s.updateCompose({ body: e.currentTarget.value })} ref={(el) => c().to && queueMicrotask(() => { el.focus(); el.setSelectionRange(0, 0) })} />
      <Show when={c().attachments?.length}>
        <div class="compose-attachments" data-testid="compose-attachments">
          <For each={c().attachments}>
            {(att, index) => (
              <span class="attachment-chip">
                {att.filename}
                <button class="ghost" onClick={() => s.removeAttachment(index())}>×</button>
              </span>
            )}
          </For>
        </div>
      </Show>
      <div class="actions">
        <button onClick={() => void s.sendCompose()}>
          Send <kbd>{formatKey("mod+Enter")}</kbd>
        </button>
        <button class="ghost" data-testid="insert-snippet" onClick={() => void s.openSnippets()}>
          Snippet
        </button>
        <label
          class="ghost attach-label"
          data-testid="attach-button"
          tabindex="0"
          onKeyDown={(e) => {
            // Modified Enter (⌘/Ctrl+Enter) is the composer's send shortcut —
            // it must pass through untouched instead of also opening the picker.
            if ((e.key !== "Enter" && e.key !== " ") || e.metaKey || e.ctrlKey || e.altKey) return
            e.preventDefault()
            e.currentTarget.querySelector("input")?.click()
          }}
        >
          Attach
          <input type="file" multiple style={{ display: "none" }} onChange={(e) => void s.attachFiles(e.currentTarget.files)} />
        </label>
        <span class="send-later-wrap">
          <button class="ghost" data-testid="send-later" onClick={() => setSendLaterOpen((v) => !v)}>
            Send later
          </button>
          <Show when={sendLaterOpen()}>
            <div class="send-later" data-testid="send-later-menu">
              <For each={laterOptions()}>
                {(option) => (
                  <button onClick={() => { setSendLaterOpen(false); void s.scheduleComposeSend(option.sendAt) }}>
                    {option.label}
                  </button>
                )}
              </For>
            </div>
          </Show>
        </span>
        <button class="ghost" onClick={s.closeCompose}>
          Discard <kbd>Esc</kbd>
        </button>
      </div>
    </div>
  )
}

function Modal(props: { children: unknown; class?: string }) {
  return (
    <div class="backdrop" onClick={(e) => e.target === e.currentTarget && s.setOverlay(null)}>
      <div class={`modal ${props.class ?? ""}`}>{props.children as never}</div>
    </div>
  )
}

function Palette() {
  const [query, setQuery] = createSignal("")
  const [index, setIndex] = createSignal(0)
  type Entry = { title: string; keys: string[]; run: () => void }
  const all = createMemo<Entry[]>(() => [
    ...commands.filter((c) => c.id !== "palette"),
    ...s.state.pluginCommands.map((c) => ({
      title: c.title,
      keys: [] as string[],
      run: () => void s.client.runPluginCommand(c.id).then(
        () => s.showToast(`Ran: ${c.title}`),
        (error: Error) => s.showToast(`Plugin command failed: ${error.message}`),
      ),
    })),
  ])
  const matches = createMemo(() => {
    const q = query().toLowerCase()
    return all().filter((c) => fuzzy(c.title.toLowerCase(), q))
  })
  const run = (i: number) => {
    const command = matches()[i]
    s.setOverlay(null)
    command?.run()
  }
  return (
    <Modal class="palette">
      <input
        data-testid="palette"
        placeholder="Type a command"
        ref={(el) => queueMicrotask(() => el.focus())}
        onInput={(e) => {
          setQuery(e.currentTarget.value)
          setIndex(0)
        }}
        onKeyDown={(e) => {
          if (e.key === "Escape") s.setOverlay(null)
          if (e.key === "ArrowDown" || (e.ctrlKey && e.key === "n")) setIndex((i) => Math.min(matches().length - 1, i + 1))
          if (e.key === "ArrowUp" || (e.ctrlKey && e.key === "p")) setIndex((i) => Math.max(0, i - 1))
          if (e.key === "Enter") run(index())
          if (["ArrowDown", "ArrowUp", "Enter"].includes(e.key)) e.preventDefault()
        }}
      />
      <ul>
        <For each={matches()}>
          {(c, i) => (
            <li classList={{ active: i() === index() }} onMouseMove={() => setIndex(i())} onClick={() => run(i())}>
              {c.title}
              <span class="keys">{c.keys.slice(0, 1).map(formatKey).join(" ")}</span>
            </li>
          )}
        </For>
      </ul>
    </Modal>
  )
}

function fuzzy(text: string, query: string) {
  let at = 0
  for (const ch of query) {
    at = text.indexOf(ch, at)
    if (at < 0) return false
    at++
  }
  return true
}

function Help() {
  const groups = [...new Set(commands.map((c) => c.group))]
  return (
    <Modal class="help">
      <div onKeyDown={(e) => e.key === "Escape" && s.setOverlay(null)} tabindex="-1" ref={(el) => queueMicrotask(() => el.focus())}>
        <h2>Keyboard shortcuts</h2>
        <div class="columns">
          <For each={groups}>
            {(group) => (
              <section>
                <h3>{group}</h3>
                <For each={commands.filter((c) => c.group === group)}>
                  {(c) => (
                    <div class="shortcut">
                      <span>{c.title}</span>
                      <span>
                        <For each={c.keys}>{(k) => <kbd>{formatKey(k)}</kbd>}</For>
                      </span>
                    </div>
                  )}
                </For>
              </section>
            )}
          </For>
        </div>
      </div>
    </Modal>
  )
}

function Snooze() {
  const [ifNoReply, setIfNoReply] = createSignal(false)
  const options = s.snoozeOptions()
  const pick = (until: number) => {
    s.setOverlay(null)
    void s.act("snooze", { until, mode: ifNoReply() ? "if_no_reply" : "always" })
  }
  return (
    <Modal class="palette">
      <div
        tabindex="-1"
        data-testid="snooze"
        ref={(el) => queueMicrotask(() => el.focus())}
        onKeyDown={(e) => {
          if (e.key === "Escape") s.setOverlay(null)
          if (e.key === "n") return setIfNoReply((v) => !v)
          const option = options[Number(e.key) - 1]
          if (option) pick(option.until)
        }}
      >
        <h2>Remind me</h2>
        <button class="snooze-mode" classList={{ on: ifNoReply() }} data-testid="snooze-mode" onClick={() => setIfNoReply((v) => !v)}>
          only if no reply <kbd>n</kbd>
        </button>
        <ul>
          <For each={options}>
            {(o, i) => (
              <li onClick={() => pick(o.until)}>
                {o.label}
                <span class="keys">
                  {new Date(o.until).toLocaleString(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" })} <kbd>{i() + 1}</kbd>
                </span>
              </li>
            )}
          </For>
        </ul>
      </div>
    </Modal>
  )
}

function Prompt(props: { title: string; placeholder: string; onSubmit: (value: string) => void }) {
  return (
    <Modal class="palette">
      <input
        placeholder={props.placeholder}
        ref={(el) => queueMicrotask(() => el.focus())}
        onKeyDown={(e) => {
          if (e.key === "Escape") s.setOverlay(null)
          if (e.key === "Enter" && e.currentTarget.value.trim()) {
            const value = e.currentTarget.value.trim()
            s.setOverlay(null)
            props.onSubmit(value)
          }
        }}
      />
    </Modal>
  )
}

function Ask() {
  return (
    <Modal class="palette">
      <input
        placeholder={s.state.openId ? "Ask about this conversation…" : "Ask about your inbox…"}
        ref={(el) => queueMicrotask(() => el.focus())}
        onKeyDown={(e) => {
          if (e.key === "Escape") s.setOverlay(null)
          if (e.key === "Enter" && e.currentTarget.value.trim()) void s.ask(e.currentTarget.value.trim())
        }}
      />
      <Show when={s.state.answer}>
        <div class="answer">{s.state.answer}</div>
      </Show>
    </Modal>
  )
}

function Drafts() {
  const [cursor, setCursor] = createSignal(0)
  const clamped = () => Math.min(cursor(), s.state.drafts.length - 1)
  const focused = () => s.state.drafts[clamped()]
  const retreat = () => setCursor((i) => Math.min(i, Math.max(0, s.state.drafts.length - 2)))
  const keymap: Record<string, () => void> = {
    j: () => setCursor((i) => Math.min(i + 1, s.state.drafts.length - 1)),
    k: () => setCursor((i) => Math.max(i - 1, 0)),
    Enter: () => focused() && void s.approveDraft(focused()!.id).then(retreat),
    e: () => focused() && s.editDraft(focused()!.id),
    d: () => focused() && void s.discardDraft(focused()!.id).then(retreat),
  }
  return (
    <Modal class="palette">
      <div
        tabindex="-1"
        data-testid="drafts"
        ref={(el) => queueMicrotask(() => el.focus())}
        onKeyDown={(e) => {
          if (e.key === "Escape") return s.setOverlay(null)
          // Buttons handle their own Enter/click — running the keymap too would
          // approve the highlighted draft while the user meant to edit or discard it.
          if ((e.target as HTMLElement).tagName === "BUTTON") return
          // Repeating destructive keys cascades through the queue without the user
          // seeing what they approved or discarded; only navigation may repeat.
          if (e.repeat && e.key !== "j" && e.key !== "k") return
          keymap[e.key]?.()
        }}
      >
        <h2>Drafts awaiting approval</h2>
        <p class="hint">j/k move · Enter approve &amp; send · e edit · d discard</p>
        <div class="draft-list">
          <For each={s.state.drafts} fallback={<div class="empty">No pending drafts.</div>}>
            {(draft, index) => (
              <div class="draft-card" classList={{ focused: index() === clamped() }} data-testid="draft-card">
                <div class="draft-meta">
                  <strong>{draft.subject || "(no subject)"}</strong>
                  <span>To: {draft.to.map((a) => a.email).join(", ")}</span>
                  <Show when={draft.cc.length > 0}>
                    <span>Cc: {draft.cc.map((a) => a.email).join(", ")}</span>
                  </Show>
                  <Show when={draft.reason}>
                    {(reason) => <span class="draft-reason">agent: {reason()}</span>}
                  </Show>
                </div>
                <div class="draft-body">{draft.body}</div>
                <div class="draft-actions">
                  <button class="primary" data-testid="approve-draft" onClick={() => void s.approveDraft(draft.id)}>
                    Approve &amp; send
                  </button>
                  <button data-testid="edit-draft" onClick={() => s.editDraft(draft.id)}>
                    Edit
                  </button>
                  <button class="ghost" data-testid="discard-draft" onClick={() => void s.discardDraft(draft.id)}>
                    Discard
                  </button>
                </div>
              </div>
            )}
          </For>
        </div>
      </div>
    </Modal>
  )
}

function Briefing() {
  const [cursor, setCursor] = createSignal(0)
  const open = (threadId: string) => {
    s.setOverlay(null)
    if (threadId) return s.openThreadById(threadId)
    s.setOverlay("drafts")
  }
  const keymap: Record<string, () => void> = {
    j: () => setCursor((i) => Math.min(i + 1, (s.state.briefing?.items.length ?? 1) - 1)),
    k: () => setCursor((i) => Math.max(i - 1, 0)),
    Enter: () => {
      const item = s.state.briefing?.items[cursor()]
      if (item) open(item.threadId)
    },
  }
  return (
    <Modal class="palette">
      <div
        tabindex="-1"
        data-testid="briefing"
        ref={(el) => queueMicrotask(() => el.focus())}
        onKeyDown={(e) => {
          if (e.key === "Escape") return s.setOverlay(null)
          if ((e.target as HTMLElement).tagName === "BUTTON") return
          if (!e.repeat) keymap[e.key]?.()
        }}
      >
        <h2>Briefing</h2>
        <Show when={s.state.briefing} fallback={<div class="empty">Generating briefing…</div>}>
          {(briefing) => (
            <>
              <p class="briefing-summary">{briefing().summary}</p>
              <div class="draft-list">
                <For each={briefing().items} fallback={<div class="empty">Inbox zero — nothing needs you.</div>}>
                  {(item, index) => (
                    <button class={`briefing-item${index() === cursor() ? " cursor" : ""}`} data-testid="briefing-item" onClick={() => open(item.threadId)}>
                      <span class="briefing-reason">{item.reason}</span>
                      <strong>{item.subject || "(no subject)"}</strong>
                      <span>{item.participants[0]?.name || item.participants[0]?.email}</span>
                    </button>
                  )}
                </For>
              </div>
            </>
          )}
        </Show>
      </div>
    </Modal>
  )
}

function Signature() {
  let area: HTMLTextAreaElement | undefined
  return (
    <Modal class="palette">
      <div tabindex="-1" data-testid="signature-editor" ref={(el) => queueMicrotask(() => area?.focus())}>
        <h2>Signature</h2>
        <textarea
          ref={area}
          rows={5}
          value={s.state.signature}
          onKeyDown={(e) => {
            if (e.key === "Escape") s.setOverlay(null)
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) void s.saveSignature(area?.value ?? "")
          }}
        />
        <div class="actions">
          <button onClick={() => void s.saveSignature(area?.value ?? "")}>
            Save <kbd>{formatKey("mod+Enter")}</kbd>
          </button>
          <button class="ghost" onClick={() => s.setOverlay(null)}>Cancel</button>
        </div>
      </div>
    </Modal>
  )
}

function Snippets() {
  return (
    <Modal class="palette">
      <div
        tabindex="-1"
        data-testid="snippets"
        ref={(el) => queueMicrotask(() => el.focus())}
        onKeyDown={(e) => {
          if (e.key === "Escape") return s.setOverlay(null)
          const snippet = s.state.snippetList[Number(e.key) - 1]
          if (snippet) s.applySnippet(snippet.id)
        }}
      >
        <h2>Insert snippet</h2>
        <ul>
          <For each={s.state.snippetList}>
            {(snippet, i) => (
              <li data-testid="snippet-item" onClick={() => s.applySnippet(snippet.id)}>
                {snippet.title}
                <span class="keys">
                  <kbd>{i() + 1}</kbd>
                </span>
              </li>
            )}
          </For>
        </ul>
      </div>
    </Modal>
  )
}


function Pair() {
  return (
    <Modal class="palette">
      <div tabindex="-1" data-testid="pair" ref={(el) => queueMicrotask(() => el.focus())} onKeyDown={(e) => e.key === "Escape" && s.setOverlay(null)}>
        <h2>Pair a phone</h2>
        <Show when={s.state.pairing} fallback={<div class="empty">Pairing is only available when the server is reachable over the LAN.</div>}>
          {(p) => (
            <>
              <div class="qr" innerHTML={p().svg} />
              <p class="pair-hint">
                Scan with your phone. If the browser warns about the certificate, download <a href="/ca.pem">the Inbox CA</a> on the phone and trust it once — devices stay trusted across restarts and IP changes.
              </p>
            </>
          )}
        </Show>
      </div>
    </Modal>
  )
}

function formatDate(date: number) {
  const d = new Date(date)
  const now = new Date()
  if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })
  if (now.getTime() - date < 6 * 86_400_000) return d.toLocaleDateString(undefined, { weekday: "short" })
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric" })
}
