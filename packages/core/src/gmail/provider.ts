import type { Action, Address, Draft, Message, Thread } from "@inbox/schema"
import type { Provider, SyncBatch } from "../provider.ts"
import { buildMime, parseMime } from "./mime.ts"
import { refreshTokens, type GmailTokens } from "./auth.ts"

// Gmail provider: initial sync pages threads.list + format=full messages; incremental
// sync uses history.list from the stored historyId; actions map to messages.modify label
// ops; sends go out as RFC 2822 via messages.send. Snooze stays local-only — Gmail has
// no native concept, and faking it with INBOX removal would fight the user's other clients.
type Fetcher = typeof fetch

const API = "https://gmail.googleapis.com/gmail/v1/users/me"

export class GmailProvider implements Provider {
  readonly account: Address
  private tokens: GmailTokens

  constructor(
    tokens: GmailTokens,
    account: Address,
    private readonly options: { home: string; clientId: string; clientSecret: string; fetcher?: Fetcher },
  ) {
    this.tokens = tokens
    this.account = account
  }

  static async create(home: string, tokens: GmailTokens, clientId: string, clientSecret: string, fetcher?: Fetcher): Promise<GmailProvider> {
    const provider = new GmailProvider(tokens, { name: tokens.email ?? "", email: tokens.email ?? "" }, { home, clientId, clientSecret, ...(fetcher ? { fetcher } : {}) })
    if (!provider.account.email) {
      try {
        const profile = await provider.api<{ emailAddress: string }>("/profile")
        ;(provider as { account: Address }).account = { name: "", email: profile.emailAddress }
      } catch {
        // Offline startup must still serve the cached mailbox; the first successful
        // refresh/sync will fill the identity in.
        console.warn("gmail profile unavailable (offline?) — serving cached mail")
      }
    }
    return provider
  }

  private async authed() {
    this.tokens = await refreshTokens(this.options.home, this.tokens, this.options.clientId, this.options.clientSecret)
    return this.tokens.access_token
  }

  private async api<T>(path: string, init: RequestInit = {}, attempt = 0): Promise<T> {
    const token = await this.authed()
    const response = await (this.options.fetcher ?? fetch)(`${API}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...init.headers },
    })
    if (response.status === 401 && attempt === 0) {
      this.tokens = { ...this.tokens, expires_at: 0 }
      return this.api(path, init, 1)
    }
    if (!response.ok) throw new Error(`gmail ${path}: ${response.status} ${(await response.text()).slice(0, 200)}`)
    return (await response.json()) as T
  }

  private async messageToInbox(raw: Record<string, unknown>): Promise<(Message & { labelIds?: string[] }) | null> {
    const id = raw.id as string
    const threadId = raw.threadId as string
    const payload = raw.payload as { headers?: { name: string; value: string }[]; mimeType?: string; body?: { data?: string }; parts?: unknown[] }
    const headers = Object.fromEntries((payload.headers ?? []).map((h) => [h.name.toLowerCase(), h.value]))
    const labelIds = (raw.labelIds as string[]) ?? []
    // Gmail's format=full already gives structured parts; convert to a simplified MIME
    // walk rather than fetching raw for every message (raw costs a second round trip).
    const textParts: string[] = []
    const htmlParts: string[] = []
    const attachments: Message["attachments"] = []
    const walk = (part: { mimeType?: string; filename?: string; body?: { data?: string; size?: number; attachmentId?: string }; parts?: never[] }) => {
      if (part.parts) {
        part.parts.forEach(walk)
        return
      }
      const type = part.mimeType ?? "text/plain"
      if (part.filename) {
        attachments?.push({
          id: part.body?.attachmentId ?? crypto.randomUUID(),
          filename: part.filename,
          mimeType: type,
          size: part.body?.size ?? 0,
        })
        return
      }
      const data = part.body?.data
      if (!data) return
      const text = new TextDecoder().decode(Uint8Array.from(atob(data.replace(/-/g, "+").replace(/_/g, "/")), (ch) => ch.charCodeAt(0)))
      if (type === "text/plain") textParts.push(text)
      if (type === "text/html") htmlParts.push(text)
    }
    walk(payload as never)
    const text = textParts.join("\n") || htmlParts.join("\n").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim()
    const addressList = (value?: string) =>
      value ? value.split(",").map((entry) => { const email = /<([^>]+)>/.exec(entry)?.[1]?.trim() ?? entry.trim(); return { name: /^\s*([^<]+?)\s*</.exec(entry)?.[1] ?? "", email } }).filter((p) => p.email.includes("@")) : []
    return {
      id,
      threadId,
      from: addressList(headers.from)[0] ?? { name: "", email: headers.from ?? "" },
      to: addressList(headers.to),
      cc: addressList(headers.cc),
      subject: headers.subject ?? "",
      snippet: (raw.snippet as string) ?? text.slice(0, 140),
      body: text,
      bodyHtml: htmlParts.length ? htmlParts.join("\n") : null,
      attachments: attachments?.length ? attachments : [],
      headers: {
        ...(headers["message-id"] ? { messageId: headers["message-id"] } : {}),
        ...(headers.references ? { references: headers.references } : {}),
        ...(headers["list-unsubscribe"] ? { listUnsubscribe: headers["list-unsubscribe"], ...(headers["list-unsubscribe-post"] ? { listUnsubscribePost: headers["list-unsubscribe-post"] } : {}) } : {}),
      },
      date: Number(raw.internalDate ?? Date.now()),
      unread: labelIds.includes("UNREAD"),
      labelIds,
    }
  }

  private threadFromMessages(messages: Message[], historyId?: string): Thread {
    const sorted = [...messages].sort((a, b) => a.date - b.date)
    const last = sorted.at(-1)!
    const participants = new Map<string, Address>()
    for (const message of sorted) for (const p of [message.from, ...message.to, ...message.cc]) if (p.email) participants.set(p.email, p)
    const labels = new Set(sorted.flatMap((m) => (m as Message & { labelIds?: string[] }).labelIds ?? []))
    return {
      id: last.threadId,
      subject: sorted.find((m) => m.subject)?.subject ?? "",
      snippet: last.snippet,
      participants: [...participants.values()],
      messageCount: sorted.length,
      lastDate: last.date,
      unread: sorted.some((m) => m.unread),
      starred: labels.has("STARRED"),
      important: labels.has("IMPORTANT") || labels.has("INBOX"),
      // Archived mail (no INBOX) is done. Trash applies only when no inbox mail remains —
      // one trashed message must not hide a conversation that still has inbox mail.
      done: !labels.has("INBOX"),
      trashed: labels.has("TRASH") && !labels.has("INBOX"),
      sent: sorted.some((m) => ((m as Message & { labelIds?: string[] }).labelIds ?? []).includes("SENT")),
      snoozedUntil: null,
      labels: [],
      hasAttachment: sorted.some((m) => m.attachments?.length),
    } as Thread
  }

  async *initialSync(): AsyncIterable<SyncBatch> {
    let pageToken: string | undefined
    do {
      const page = await this.api<{ threads?: { id: string }[]; nextPageToken?: string }>(`/threads?maxResults=100${pageToken ? `&pageToken=${pageToken}` : ""}`)
      const batch: SyncBatch = { threads: [], messages: [] }
      for (const ref of page.threads ?? []) {
        const full = await this.api<{ id: string; messages: Record<string, unknown>[] }>(`/threads/${ref.id}?format=full`)
        const messages = (await Promise.all(full.messages.map((m) => this.messageToInbox(m)))).filter((m): m is Message => m !== null)
        if (!messages.length) continue
        batch.messages.push(...messages)
        batch.threads.push(this.threadFromMessages(messages))
      }
      if (batch.threads.length) yield batch
      pageToken = page.nextPageToken
    } while (pageToken)
  }

  async poll(): Promise<SyncBatch | null> {
    // Incremental history sync needs the last historyId, which the store owns — the
    // inbox passes it through meta. For v1 a light threads.list re-scan of the first
    // page catches new mail; history.list pagination lands with multi-account state.
    const page = await this.api<{ threads?: { id: string }[] }>("/threads?maxResults=25&labelIds=INBOX")
    if (!page.threads?.length) return null
    const batch: SyncBatch = { threads: [], messages: [] }
    for (const ref of page.threads.slice(0, 10)) {
      const full = await this.api<{ id: string; messages: Record<string, unknown>[] }>(`/threads/${ref.id}?format=full`)
      const messages = (await Promise.all(full.messages.map((m) => this.messageToInbox(m)))).filter((m): m is Message => m !== null)
      if (!messages.length) continue
      batch.messages.push(...messages)
      batch.threads.push(this.threadFromMessages(messages))
    }
    return batch.threads.length ? batch : null
  }

  async apply(action: Action): Promise<void> {
    // Label mapping: done archives (INBOX removal), trash/star/read map to Gmail labels;
    // inverses add them back. Snooze has no Gmail concept and stays local.
    const ops: Partial<Record<Action["type"], { add?: string[]; remove?: string[] }>> = {
      done: { remove: ["INBOX"] },
      undone: { add: ["INBOX"] },
      trash: { add: ["TRASH"], remove: ["INBOX"] },
      untrash: { remove: ["TRASH"], add: ["INBOX"] },
      star: { add: ["STARRED"] },
      unstar: { remove: ["STARRED"] },
      read: { remove: ["UNREAD"] },
      unread: { add: ["UNREAD"] },
    }
    const op = ops[action.type]
    if (!op) return
    for (const threadId of action.threadIds) {
      const thread = await this.api<{ messages: { id: string }[] }>(`/threads/${threadId}?format=minimal`)
      for (const message of thread.messages) {
        await this.api(`/messages/${message.id}/modify`, {
          method: "POST",
          body: JSON.stringify({ addLabelIds: op.add ?? [], removeLabelIds: op.remove ?? [] }),
        })
      }
    }
  }

  async send(draft: Draft): Promise<{ messageId: string; threadId: string }> {
    const raw = buildMime({
      from: this.account.email,
      to: draft.to,
      cc: draft.cc,
      subject: draft.subject,
      body: draft.body,
      ...(draft.inReplyTo ? { inReplyTo: draft.inReplyTo } : {}),
      ...(draft.attachments?.length
        ? { attachments: draft.attachments.map((a) => ({ filename: a.filename, mimeType: a.mimeType, data: Uint8Array.from(atob(a.dataBase64), (ch) => ch.charCodeAt(0)) })) }
        : {}),
    })
    // Spread conversion overflows the argument stack around ~125k bytes; real
    // attachments are far larger, so encode in chunks.
    const bytes = new TextEncoder().encode(raw)
    let binary = ""
    for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192))
    const encoded = btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
    const response = await this.api<{ id: string; threadId: string }>("/messages/send", {
      method: "POST",
      body: JSON.stringify({ raw: encoded, ...(draft.threadId ? { threadId: draft.threadId } : {}) }),
    })
    return { messageId: response.id, threadId: response.threadId }
  }

  async fetchAttachment(messageId: string, attachmentId: string): Promise<{ data: Uint8Array; mimeType: string }> {
    const response = await this.api<{ data: string }>(`/messages/${messageId}/attachments/${attachmentId}`)
    return { data: Uint8Array.from(atob(response.data.replace(/-/g, "+").replace(/_/g, "/")), (ch) => ch.charCodeAt(0)), mimeType: "application/octet-stream" }
  }
}

// Re-export for the mock-based tests and future incremental sync work.
export { parseMime }
