// Built-in proactive agent workflows, registered as a plugin at server startup.
// Everything here is approval-gated by design: workflows only ever create PendingDrafts
// or reversible triage actions — nothing leaves the mailbox without explicit user approval.
import type { Inbox, Plugin } from "@inbox/core"
import type { Message, Thread } from "@inbox/schema"

const AUTODRAFT_KIND = "auto_draft"

type ChatResponse = { choices?: { message?: { content?: string | null } }[] }

export async function llm(prompt: string, system: string) {
  const key = process.env.OPENROUTER_API_KEY
  if (!key) throw new Error("OPENROUTER_API_KEY is not set")
  const response = await fetch(`${process.env.OPENROUTER_BASE_URL ?? "https://openrouter.ai/api/v1"}/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify({
      model: process.env.INBOX_AGENT_MODEL ?? "openrouter/auto",
      messages: [
        { role: "system", content: system },
        { role: "user", content: prompt },
      ],
    }),
  })
  if (!response.ok) throw new Error(`LLM request failed: ${response.status}`)
  return ((await response.json()) as ChatResponse).choices?.[0]?.message?.content?.trim() ?? ""
}

function autoDraftEnabled() {
  return process.env.INBOX_AUTO_DRAFT !== "0"
}

function isBulk(message: Message) {
  return Boolean(message.headers?.listUnsubscribe) || /^noreply@|^no-reply@|mailer-daemon/i.test(message.from.email)
}

async function maybeAutoDraft(message: Message, inbox: Inbox) {
  if (!autoDraftEnabled() || !process.env.OPENROUTER_API_KEY) return
  if (isBulk(message)) return
  if (message.from.email.toLowerCase() === inbox.account().email.toLowerCase()) return
  if (inbox.store.hasAgentRun(AUTODRAFT_KIND, message.threadId)) return
  const detail = inbox.thread(message.threadId)
  if (!detail || detail.done || detail.trashed) return

  // Remember the attempt even when the answer is "no reply needed" so sync loops never re-ask.
  inbox.store.logAgentRun(AUTODRAFT_KIND, message.threadId, "started", `Considering ${message.subject}`)
  try {
    // Style samples must be the user's own writing — the newest message in a Sent
    // thread can be someone else's unread reply.
    const selfEmail = inbox.account().email.toLowerCase()
    const sampleBodies = (selfOnly: boolean) =>
      inbox
        .list("sent", 5)
        .threads.slice(0, 3)
        .flatMap((t) => {
          const messages = inbox.thread(t.id)?.messages ?? []
          const candidates = selfOnly ? messages.filter((m) => m.from.email.toLowerCase() === selfEmail) : messages
          return candidates.at(-1)?.body.slice(0, 300) ?? []
        })
        .filter(Boolean)
    // Gmail aliases send From a different address than the account identity; when every
    // sample is alias-sent the strict filter yields nothing, so fall back to the latest
    // sent messages rather than drafting with no sense of the user's voice at all.
    const tone = sampleBodies(true).join("\n---\n") || sampleBodies(false).join("\n---\n")
    const transcript = detail.messages
      .slice(-4)
      .map((m) => `${m.from.name || m.from.email}: ${m.body.slice(0, 600)}`)
      .join("\n---\n")
    const raw = await llm(
      `THREAD:\n${transcript}\n\nUSER'S RECENT WRITING STYLE (match it loosely):\n${tone || "(no samples)"}`,
      `You triage email for ${inbox.account().name}. Decide whether the latest message expects a reply from them.
Reply with exactly one of:
NO_REPLY — for newsletters, notifications, FYIs, or anything not needing a response.
DRAFT: <one short reason line>\n<the full reply body> — when a reply is clearly warranted.
Never include a signoff name other than the user's first name. Plain text only, no placeholders.`,
    )
    if (!raw.startsWith("DRAFT:")) {
      inbox.store.logAgentRun(AUTODRAFT_KIND, message.threadId, "skipped", "No reply needed")
      return
    }
    const rest = raw.slice("DRAFT:".length).trim()
    const newline = rest.indexOf("\n")
    const reason = (newline === -1 ? rest : rest.slice(0, newline)).trim().slice(0, 140)
    const body = (newline === -1 ? "" : rest.slice(newline + 1)).trim()
    if (!body) {
      inbox.store.logAgentRun(AUTODRAFT_KIND, message.threadId, "skipped", "Empty draft body")
      return
    }
    const replyTo = detail.messages.at(-1)!
    inbox.saveDraft(
      {
        threadId: message.threadId,
        to: [replyTo.from],
        cc: [],
        subject: detail.subject.startsWith("Re:") ? detail.subject : `Re: ${detail.subject}`,
        body,
        reason,
        inReplyTo: replyTo.headers?.messageId ?? null,
      },
      "agent",
    )
    inbox.store.logAgentRun(AUTODRAFT_KIND, message.threadId, "drafted", reason)
  } catch (error) {
    inbox.store.logAgentRun(AUTODRAFT_KIND, message.threadId, "error", error instanceof Error ? error.message : String(error))
  }
}

export function workflowsPlugin(inbox: Inbox): Plugin {
  return {
    name: "agent-workflows",
    // User-taught sender rules win over provider importance. Patterns are lowercase
    // substrings matched against participant emails (e.g. "@acme.com" or "newsletter@").
    classify(thread: Thread) {
      const emails = thread.participants.map((p) => p.email.toLowerCase()).join(" ")
      for (const rule of inbox.store.splitRules()) if (emails.includes(rule.pattern)) return rule.important
      return undefined
    },
    onMessageReceived: (message, target) => maybeAutoDraft(message, target),
  }
}

export async function generateBriefing(inbox: Inbox) {
  const unread = inbox.list("important", 20).threads.filter((t) => t.unread)
  const drafts = inbox.drafts().filter((d) => d.source === "agent")
  const waking = inbox.list("snoozed", 20).threads.filter((t) => (t.snoozedUntil ?? 0) < Date.now() + 24 * 3600 * 1000)
  const items = [
    ...unread.map((t) => ({ threadId: t.id, reason: "unread important", subject: t.subject, participants: t.participants })),
    ...drafts.map((d) => ({ threadId: d.threadId ?? "", reason: `draft waiting${d.reason ? `: ${d.reason}` : ""}`, subject: d.subject, participants: d.to })),
    ...waking.map((t) => ({ threadId: t.id, reason: "snooze ending soon", subject: t.subject, participants: t.participants })),
  ]
  let summary = `${unread.length} unread important, ${drafts.length} drafts waiting, ${waking.length} snoozes ending soon.`
  if (process.env.OPENROUTER_API_KEY && items.length) {
    try {
      const digest = items.map((item) => `- [${item.reason}] ${item.subject} (${item.participants[0]?.name ?? item.participants[0]?.email ?? ""})`).join("\n")
      const written = await llm(digest, "Write a 2-3 sentence morning briefing for this mailbox. Be concrete: name the most important threads. No fluff.")
      if (written) summary = written
    } catch {
      // Fall back to the mechanical summary — briefing must never fail because the LLM is down.
    }
  }
  return { generatedAt: Date.now(), summary, items }
}

// --- Unsubscribe (RFC 8058 one-click, mailto drafts, or web link handoff) ---

function isPrivateHost(hostname: string) {
  return (
    hostname === "localhost" ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal") ||
    /^127\.|^10\.|^192\.168\.|^169\.254\.|^0\.|^::1$/.test(hostname) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(hostname)
  )
}

export type UnsubscribeResult =
  | { kind: "none" }
  | { kind: "oneclick"; url: string; done: boolean }
  | { kind: "mailto"; draftId: string }
  | { kind: "link"; url: string }

export async function unsubscribeThread(inbox: Inbox, threadId: string): Promise<UnsubscribeResult> {
  const detail = inbox.thread(threadId)
  if (!detail) return { kind: "none" }
  const message = [...detail.messages].reverse().find((m) => m.headers?.listUnsubscribe)
  if (!message) return { kind: "none" }
  const targets = message.headers!.listUnsubscribe!.split(",").map((part) => part.trim().replace(/^<|>$/g, ""))
  const https = targets.find((t) => t.startsWith("https://"))
  const mailto = targets.find((t) => t.startsWith("mailto:"))
  const oneClick = message.headers!.listUnsubscribePost?.toLowerCase().includes("one-click") ?? false

  if (https && oneClick) {
    const url = new URL(https)
    if (isPrivateHost(url.hostname)) return { kind: "oneclick", url: https, done: false }
    try {
      // Redirects are followed manually: each hop's host is validated, so a public URL
      // can't bounce the request into private network services (SSRF).
      let current = url
      let hops = 0
      for (; hops <= 3; hops++) {
        const response = await fetch(current, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: "List-Unsubscribe=One-Click",
          signal: AbortSignal.timeout(10_000),
          redirect: "manual",
        })
        if (response.status >= 300 && response.status < 400) {
          const location = response.headers.get("location")
          if (!location) break
          const next = new URL(location, current)
          if (next.protocol !== "https:" || isPrivateHost(next.hostname)) return { kind: "oneclick", url: https, done: false }
          current = next
          continue
        }
        break
      }
      if (hops > 3) return { kind: "oneclick", url: https, done: false }
      inbox.store.logAgentRun("unsubscribe", threadId, "done", `One-click unsubscribe to ${url.hostname}`)
      return { kind: "oneclick", url: https, done: true }
    } catch {
      return { kind: "oneclick", url: https, done: false }
    }
  }
  if (mailto) {
    const address = mailto.slice("mailto:".length).split("?")[0]!
    const draft = inbox.saveDraft(
      { threadId: null, to: [{ name: "", email: decodeURIComponent(address) }], cc: [], subject: "unsubscribe", body: "unsubscribe" },
      "user",
    )
    return { kind: "mailto", draftId: draft.id }
  }
  if (https) return { kind: "link", url: https }
  return { kind: "none" }
}

// --- Split rules: teach the split inbox where a sender belongs ---

export function teachSplit(inbox: Inbox, email: string, important: boolean) {
  const pattern = email.toLowerCase()
  const rule = inbox.store.addSplitRule(pattern, important)
  // Reclassify existing threads from this sender in one transaction.
  const affected = inbox.store.threadsWithContact(pattern, 500).filter((thread) => thread.important !== important)
  inbox.store.transaction(() => {
    for (const thread of affected) inbox.store.putThread({ ...thread, important })
  })
  for (const thread of affected) inbox.bus.publish({ type: "thread.updated", thread: { ...thread, important } })
  inbox.store.logAgentRun("rule", null, "done", `${pattern} → ${important ? "important" : "other"} (${affected.length} reclassified)`)
  return { rule, reclassified: affected.length }
}
