import { Database } from "bun:sqlite"
import type { Account, Action, AgentActivity, Message, PendingDraft, Snippet, SplitRule, Thread, View } from "@inbox/schema"
import { threadInView, views } from "@inbox/schema"

type ThreadRow = {
  id: string
  account_id: string
  subject: string
  snippet: string
  participants: string
  message_count: number
  last_date: number
  unread: number
  starred: number
  important: number
  done: number
  trashed: number
  sent: number
  snoozed_until: number | null
  snooze_mode: string
  labels: string
  has_attachment: number
}

type MessageRow = {
  id: string
  thread_id: string
  account_id: string
  from_json: string
  to_json: string
  cc_json: string
  subject: string
  snippet: string
  body: string
  body_html: string | null
  attachments: string
  headers: string
  date: number
  unread: number
}

type DraftRow = {
  id: string
  thread_id: string | null
  account_id: string
  to_json: string
  cc_json: string
  subject: string
  body: string
  source: "agent" | "user"
  reason: string | null
  attachments: string
  in_reply_to: string | null
  created_at: number
}

export type OutboxItem = { id: number; kind: "action" | "send"; payload: string; attempts: number }

export const MAX_OUTBOX_ATTEMPTS = 8

export class Store {
  readonly db: Database

  constructor(path = ":memory:") {
    this.db = new Database(path, { create: true })
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;")
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS thread (
        id TEXT PRIMARY KEY,
        subject TEXT NOT NULL,
        snippet TEXT NOT NULL,
        participants TEXT NOT NULL,
        message_count INTEGER NOT NULL,
        last_date INTEGER NOT NULL,
        unread INTEGER NOT NULL,
        starred INTEGER NOT NULL,
        important INTEGER NOT NULL,
        done INTEGER NOT NULL,
        trashed INTEGER NOT NULL,
        sent INTEGER NOT NULL,
        snoozed_until INTEGER,
        labels TEXT NOT NULL,
        has_attachment INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS thread_last_date ON thread(last_date DESC);
      CREATE TABLE IF NOT EXISTS message (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL REFERENCES thread(id) ON DELETE CASCADE,
        from_json TEXT NOT NULL,
        to_json TEXT NOT NULL,
        cc_json TEXT NOT NULL,
        subject TEXT NOT NULL,
        snippet TEXT NOT NULL,
        body TEXT NOT NULL,
        date INTEGER NOT NULL,
        unread INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS message_thread ON message(thread_id, date);
      CREATE VIRTUAL TABLE IF NOT EXISTS message_fts USING fts5(
        message_id UNINDEXED, thread_id UNINDEXED, subject, sender, body, tokenize = 'porter unicode61'
      );
      CREATE TABLE IF NOT EXISTS outbox (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        kind TEXT NOT NULL,
        payload TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS draft (
        id TEXT PRIMARY KEY,
        thread_id TEXT,
        to_json TEXT NOT NULL,
        cc_json TEXT NOT NULL,
        subject TEXT NOT NULL,
        body TEXT NOT NULL,
        source TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS event_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        type TEXT NOT NULL,
        payload TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS account (
        id TEXT PRIMARY KEY,
        provider TEXT NOT NULL,
        email TEXT NOT NULL,
        name TEXT NOT NULL,
        color TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS contact (
        email TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        interaction_count INTEGER NOT NULL DEFAULT 0,
        last_seen_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS user_rule (
        id TEXT PRIMARY KEY,
        pattern TEXT NOT NULL,
        important INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS agent_run (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        kind TEXT NOT NULL,
        thread_id TEXT,
        status TEXT NOT NULL,
        summary TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS agent_run_dedupe ON agent_run(kind, thread_id);
      CREATE TABLE IF NOT EXISTS snippet (
        id TEXT PRIMARY KEY,
        shortcut TEXT NOT NULL UNIQUE,
        title TEXT NOT NULL,
        subject TEXT NOT NULL,
        body TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS scheduled_send (
        id TEXT PRIMARY KEY,
        draft_json TEXT NOT NULL,
        send_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
    `)
    // Migrate pre-backoff outbox tables.
    const columns = this.db.query<{ name: string }, []>("PRAGMA table_info(outbox)").all().map((c) => c.name)
    if (!columns.includes("next_attempt_at"))
      this.db.exec("ALTER TABLE outbox ADD COLUMN next_attempt_at INTEGER NOT NULL DEFAULT 0")
    this.migrate()
  }

  // Additive column migrations: new columns default so existing rows keep working.
  private migrate() {
    const add = (table: string, column: string, ddl: string) => {
      const cols = this.db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all().map((c) => c.name)
      if (!cols.includes(column)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`)
    }
    add("thread", "account_id", "account_id TEXT NOT NULL DEFAULT 'default'")
    add("thread", "snooze_mode", "snooze_mode TEXT NOT NULL DEFAULT 'always'")
    add("message", "account_id", "account_id TEXT NOT NULL DEFAULT 'default'")
    add("message", "body_html", "body_html TEXT")
    add("message", "attachments", "attachments TEXT NOT NULL DEFAULT '[]'")
    add("message", "headers", "headers TEXT NOT NULL DEFAULT '{}'")
    add("draft", "account_id", "account_id TEXT NOT NULL DEFAULT 'default'")
    add("draft", "reason", "reason TEXT")
    add("draft", "attachments", "attachments TEXT NOT NULL DEFAULT '[]'")
    add("draft", "in_reply_to", "in_reply_to TEXT")
  }

  threadCount() {
    return this.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM thread").get()!.n
  }

  listThreads(view: View, limit = 500, now = Date.now()) {
    const where = viewSql(view)
    return this.db
      .query<ThreadRow, { $now: number; $limit: number }>(
        `SELECT * FROM thread WHERE ${where} ORDER BY last_date DESC LIMIT $limit`,
      )
      .all({ $now: now, $limit: limit })
      .map(toThread)
  }

  dueSnoozed(now: number) {
    return this.db
      .query<ThreadRow, { $now: number }>("SELECT * FROM thread WHERE snoozed_until IS NOT NULL AND snoozed_until <= $now")
      .all({ $now: now })
      .map(toThread)
  }

  // One scan instead of seven: each view is a conditional aggregate over the same rows.
  counts(now = Date.now()) {
    const snoozed = "(snoozed_until IS NOT NULL AND snoozed_until > $now)"
    const row = this.db
      .query<Record<string, number>, { $now: number }>(
        `SELECT
          SUM(CASE WHEN trashed = 1 THEN 1 ELSE 0 END) AS trash,
          SUM(CASE WHEN trashed = 0 AND starred = 1 THEN 1 ELSE 0 END) AS starred,
          SUM(CASE WHEN trashed = 0 AND sent = 1 THEN 1 ELSE 0 END) AS sent,
          SUM(CASE WHEN trashed = 0 AND ${snoozed} THEN 1 ELSE 0 END) AS snoozed,
          SUM(CASE WHEN trashed = 0 AND done = 1 THEN 1 ELSE 0 END) AS done,
          SUM(CASE WHEN trashed = 0 AND done = 0 AND NOT ${snoozed} AND important = 1 THEN 1 ELSE 0 END) AS important,
          SUM(CASE WHEN trashed = 0 AND done = 0 AND NOT ${snoozed} AND important = 0 THEN 1 ELSE 0 END) AS other
        FROM thread`,
      )
      .get({ $now: now })!
    return Object.fromEntries(views.map((view) => [view, row[view] ?? 0])) as Record<View, number>
  }

  getThread(id: string) {
    const row = this.db.query<ThreadRow, [string]>("SELECT * FROM thread WHERE id = ?").get(id)
    return row ? toThread(row) : null
  }

  getThreads(ids: string[]) {
    return ids.flatMap((id) => this.getThread(id) ?? [])
  }

  message(id: string) {
    const row = this.db.query<MessageRow, [string]>("SELECT * FROM message WHERE id = ?").get(id)
    return row ? toMessage(row) : null
  }

  messages(threadId: string) {
    return this.db
      .query<MessageRow, [string]>("SELECT * FROM message WHERE thread_id = ? ORDER BY date ASC")
      .all(threadId)
      .map(toMessage)
  }

  // After a send, the provider's real thread/message ids replace the provisional local
  // ones so future replies and syncs attach to the same conversation.
  rekeyThread(oldId: string, newId: string, messageMap?: Map<string, string>) {
    if (oldId === newId) return
    this.db.run("UPDATE thread SET id = ? WHERE id = ?", [newId, oldId])
    this.db.run("UPDATE message SET thread_id = ? WHERE thread_id = ?", [newId, oldId])
    if (messageMap) for (const [oldMid, newMid] of messageMap) this.db.run("UPDATE message SET id = ? WHERE id = ?", [newMid, oldMid])
  }

  putThread(thread: Thread) {
    this.db
      .query(
        `INSERT INTO thread (id, account_id, subject, snippet, participants, message_count, last_date, unread, starred, important, done, trashed, sent, snoozed_until, snooze_mode, labels, has_attachment)
         VALUES ($id,$account_id,$subject,$snippet,$participants,$message_count,$last_date,$unread,$starred,$important,$done,$trashed,$sent,$snoozed_until,$snooze_mode,$labels,$has_attachment)
         ON CONFLICT(id) DO UPDATE SET account_id=excluded.account_id, subject=excluded.subject, snippet=excluded.snippet, participants=excluded.participants,
           message_count=excluded.message_count, last_date=excluded.last_date, unread=excluded.unread, starred=excluded.starred,
           important=excluded.important, done=excluded.done, trashed=excluded.trashed, sent=excluded.sent,
           snoozed_until=excluded.snoozed_until, snooze_mode=excluded.snooze_mode, labels=excluded.labels, has_attachment=excluded.has_attachment`,
      )
      .run({
        $id: thread.id,
        $account_id: thread.accountId ?? "default",
        $subject: thread.subject,
        $snippet: thread.snippet,
        $participants: JSON.stringify(thread.participants),
        $message_count: thread.messageCount,
        $last_date: thread.lastDate,
        $unread: +thread.unread,
        $starred: +thread.starred,
        $important: +thread.important,
        $done: +thread.done,
        $trashed: +thread.trashed,
        $sent: +thread.sent,
        $snoozed_until: thread.snoozedUntil,
        $snooze_mode: thread.snoozeMode ?? "always",
        $labels: JSON.stringify(thread.labels),
        $has_attachment: +thread.hasAttachment,
      })
  }

  hasMessage(id: string) {
    return this.db.query("SELECT 1 FROM message WHERE id = ?").get(id) !== null
  }

  putMessage(message: Message) {
    const exists = this.db.query("SELECT 1 FROM message WHERE id = ?").get(message.id)
    this.db
      .query(
        `INSERT OR REPLACE INTO message (id, thread_id, account_id, from_json, to_json, cc_json, subject, snippet, body, body_html, attachments, headers, date, unread)
         VALUES ($id,$thread_id,$account_id,$from_json,$to_json,$cc_json,$subject,$snippet,$body,$body_html,$attachments,$headers,$date,$unread)`,
      )
      .run({
        $id: message.id,
        $thread_id: message.threadId,
        $account_id: message.accountId ?? "default",
        $from_json: JSON.stringify(message.from),
        $to_json: JSON.stringify(message.to),
        $cc_json: JSON.stringify(message.cc),
        $subject: message.subject,
        $snippet: message.snippet,
        $body: message.body,
        $body_html: message.bodyHtml ?? null,
        $attachments: JSON.stringify(message.attachments ?? []),
        $headers: JSON.stringify(message.headers ?? {}),
        $date: message.date,
        $unread: +message.unread,
      })
    this.touchContact(message.from, message.date)
    for (const recipient of [...message.to, ...message.cc]) this.touchContact(recipient, message.date)
    if (exists) this.db.query("DELETE FROM message_fts WHERE message_id = ?").run(message.id)
    this.db
      .query("INSERT INTO message_fts (message_id, thread_id, subject, sender, body) VALUES (?, ?, ?, ?, ?)")
      .run(message.id, message.threadId, message.subject, `${message.from.name} ${message.from.email}`, message.body)
  }

  markMessagesRead(threadId: string, unread: boolean) {
    this.db.query("UPDATE message SET unread = ? WHERE thread_id = ?").run(+unread, threadId)
  }

  markMessagesUnread(ids: string[]) {
    this.transaction(() => ids.forEach((id) => this.db.query("UPDATE message SET unread = 1 WHERE id = ?").run(id)))
  }

  search(query: string, limit = 100) {
    const match = toFtsQuery(query)
    if (!match) return []
    const ids = this.db
      .query<{ thread_id: string }, { $match: string; $limit: number }>(
        `SELECT thread_id, MIN(rank) AS r FROM message_fts WHERE message_fts MATCH $match GROUP BY thread_id ORDER BY r LIMIT $limit`,
      )
      .all({ $match: match, $limit: limit })
      .map((row) => row.thread_id)
    return this.getThreads(ids)
  }

  enqueue(kind: OutboxItem["kind"], payload: Action | object) {
    this.db.query("INSERT INTO outbox (kind, payload, created_at) VALUES (?, ?, ?)").run(kind, JSON.stringify(payload), Date.now())
  }

  pending(limit = 20, now = Date.now()) {
    return this.db
      .query<OutboxItem, [number, number, number]>(
        "SELECT id, kind, payload, attempts FROM outbox WHERE next_attempt_at <= ? AND attempts < ? ORDER BY id LIMIT ?",
      )
      .all(now, MAX_OUTBOX_ATTEMPTS, limit)
  }

  deadCount() {
    return this.db.query<{ n: number }, [number]>("SELECT COUNT(*) AS n FROM outbox WHERE attempts >= ?").get(MAX_OUTBOX_ATTEMPTS)!.n
  }

  pendingCount() {
    return this.db.query<{ n: number }, [number]>("SELECT COUNT(*) AS n FROM outbox WHERE attempts < ?").get(MAX_OUTBOX_ATTEMPTS)!.n
  }

  completeOutbox(id: number) {
    this.db.query("DELETE FROM outbox WHERE id = ?").run(id)
  }

  // Exponential backoff capped at 5 minutes, so one rejected action can't hot-loop or jam the queue forever.
  failOutbox(id: number, now = Date.now()) {
    const row = this.db.query<{ attempts: number }, [number]>("SELECT attempts FROM outbox WHERE id = ?").get(id)
    if (!row) return
    const attempts = row.attempts + 1
    const delay = Math.min(1000 * 2 ** Math.min(attempts, 9), 300_000)
    this.db.query("UPDATE outbox SET attempts = ?, next_attempt_at = ? WHERE id = ?").run(attempts, now + delay, id)
  }

  listDrafts() {
    return this.db.query<DraftRow, []>("SELECT * FROM draft ORDER BY created_at DESC").all().map(toDraft)
  }

  getDraft(id: string) {
    const row = this.db.query<DraftRow, [string]>("SELECT * FROM draft WHERE id = ?").get(id)
    return row ? toDraft(row) : null
  }

  putDraft(draft: PendingDraft) {
    this.db
      .query(
        "INSERT OR REPLACE INTO draft (id, thread_id, account_id, to_json, cc_json, subject, body, source, reason, attachments, in_reply_to, created_at) VALUES ($id, $thread_id, $account_id, $to, $cc, $subject, $body, $source, $reason, $attachments, $in_reply_to, $created_at)",
      )
      .run({
        $id: draft.id,
        $thread_id: draft.threadId,
        $account_id: draft.accountId ?? "default",
        $to: JSON.stringify(draft.to),
        $cc: JSON.stringify(draft.cc),
        $subject: draft.subject,
        $body: draft.body,
        $source: draft.source,
        $reason: draft.reason ?? null,
        $attachments: JSON.stringify(draft.attachments ?? []),
        $in_reply_to: draft.inReplyTo ?? null,
        $created_at: draft.createdAt,
      })
  }

  deleteDraft(id: string) {
    return this.db.query("DELETE FROM draft WHERE id = ?").run(id).changes > 0
  }

  meta(key: string) {
    return this.db.query<{ value: string }, [string]>("SELECT value FROM meta WHERE key = ?").get(key)?.value ?? null
  }

  setMeta(key: string, value: string) {
    this.db.query("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(key, value)
  }

  logEvent(type: string, payload: unknown, now = Date.now()) {
    this.db.query("INSERT INTO event_log (type, payload, created_at) VALUES (?, ?, ?)").run(type, JSON.stringify(payload), now)
  }

  events(after = 0, limit = 500) {
    return this.db
      .query<{ id: number; type: string; payload: string; created_at: number }, [number, number]>(
        "SELECT * FROM event_log WHERE id > ? ORDER BY id LIMIT ?",
      )
      .all(after, limit)
  }

  transaction<T>(fn: () => T) {
    return this.db.transaction(fn)()
  }

  // --- contacts ---
  touchContact(address: { name: string; email: string }, seenAt: number) {
    if (!address.email.includes("@")) return
    this.db
      .query(
        `INSERT INTO contact (email, name, interaction_count, last_seen_at) VALUES ($email, $name, 1, $seen)
         ON CONFLICT(email) DO UPDATE SET
           name = CASE WHEN excluded.name != '' THEN excluded.name ELSE contact.name END,
           interaction_count = contact.interaction_count + 1,
           last_seen_at = MAX(contact.last_seen_at, excluded.last_seen_at)`,
      )
      .run({ $email: address.email.toLowerCase(), $name: address.name, $seen: seenAt })
  }

  searchContacts(prefix: string, limit = 8) {
    const like = `${escapeLike(prefix.toLowerCase())}%`
    return this.db
      .query<{ email: string; name: string; interaction_count: number; last_seen_at: number }, [string, string, number]>(
        `SELECT * FROM contact WHERE email LIKE ? ESCAPE '\\' OR lower(name) LIKE ? ESCAPE '\\'
         ORDER BY interaction_count * 1000000 + last_seen_at DESC LIMIT ?`,
      )
      .all(like, like, limit)
      .map((row) => ({ email: row.email, name: row.name, interactionCount: row.interaction_count, lastSeenAt: row.last_seen_at }))
  }

  threadsWithContact(email: string, limit = 10) {
    const like = `%"${escapeLike(email.toLowerCase())}"%`
    return this.db
      .query<ThreadRow, [string, number]>(
        "SELECT * FROM thread WHERE lower(participants) LIKE ? ESCAPE '\\' ORDER BY last_date DESC LIMIT ?",
      )
      .all(like, limit)
      .map(toThread)
  }

  // --- split rules ---
  splitRules(): SplitRule[] {
    return this.db
      .query<{ id: string; pattern: string; important: number; created_at: number }, []>("SELECT * FROM user_rule ORDER BY created_at")
      .all()
      .map((row) => ({ id: row.id, pattern: row.pattern, important: !!row.important, createdAt: row.created_at }))
  }

  addSplitRule(pattern: string, important: boolean, now = Date.now()) {
    const rule: SplitRule = { id: `rule-${crypto.randomUUID()}`, pattern: pattern.toLowerCase(), important, createdAt: now }
    this.db.query("INSERT INTO user_rule (id, pattern, important, created_at) VALUES (?, ?, ?, ?)").run(rule.id, rule.pattern, +important, now)
    return rule
  }

  deleteSplitRule(id: string) {
    return this.db.query("DELETE FROM user_rule WHERE id = ?").run(id).changes > 0
  }

  // --- agent runs ---
  logAgentRun(kind: string, threadId: string | null, status: string, summary: string, now = Date.now()) {
    this.db.query("INSERT INTO agent_run (kind, thread_id, status, summary, created_at) VALUES (?, ?, ?, ?, ?)").run(kind, threadId, status, summary, now)
  }

  hasAgentRun(kind: string, threadId: string) {
    return this.db.query("SELECT 1 FROM agent_run WHERE kind = ? AND thread_id = ?").get(kind, threadId) !== null
  }

  agentActivity(limit = 50): AgentActivity[] {
    return this.db
      .query<{ id: number; kind: string; thread_id: string | null; status: string; summary: string; created_at: number }, [number]>(
        "SELECT * FROM agent_run ORDER BY id DESC LIMIT ?",
      )
      .all(limit)
      .map((row) => ({ id: row.id, kind: row.kind, threadId: row.thread_id, status: row.status, summary: row.summary, createdAt: row.created_at }))
  }

  // --- snippets ---
  snippets(): Snippet[] {
    return this.db
      .query<{ id: string; shortcut: string; title: string; subject: string; body: string; updated_at: number }, []>("SELECT * FROM snippet ORDER BY shortcut")
      .all()
      .map((row) => ({ id: row.id, shortcut: row.shortcut, title: row.title, subject: row.subject, body: row.body, updatedAt: row.updated_at }))
  }

  putSnippet(snippet: Snippet) {
    this.db
      .query("INSERT OR REPLACE INTO snippet (id, shortcut, title, subject, body, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(snippet.id, snippet.shortcut, snippet.title, snippet.subject, snippet.body, snippet.updatedAt)
  }

  deleteSnippet(id: string) {
    return this.db.query("DELETE FROM snippet WHERE id = ?").run(id).changes > 0
  }

  // --- scheduled sends ---
  scheduleSend(id: string, draftJson: string, sendAt: number, now = Date.now()) {
    this.db.query("INSERT OR REPLACE INTO scheduled_send (id, draft_json, send_at, created_at) VALUES (?, ?, ?, ?)").run(id, draftJson, sendAt, now)
  }

  dueScheduledSends(now: number) {
    return this.db
      .query<{ id: string; draft_json: string; send_at: number }, [number]>("SELECT id, draft_json, send_at FROM scheduled_send WHERE send_at <= ? ORDER BY send_at")
      .all(now)
  }

  listScheduledSends() {
    return this.db
      .query<{ id: string; draft_json: string; send_at: number; created_at: number }, []>("SELECT * FROM scheduled_send ORDER BY send_at")
      .all()
      .map((row) => ({ id: row.id, draft: JSON.parse(row.draft_json), sendAt: row.send_at, createdAt: row.created_at }))
  }

  deleteScheduledSend(id: string) {
    return this.db.query("DELETE FROM scheduled_send WHERE id = ?").run(id).changes > 0
  }

  // --- accounts ---
  putAccount(account: Account, now = Date.now()) {
    this.db
      .query("INSERT OR REPLACE INTO account (id, provider, email, name, color, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(account.id, account.provider, account.email, account.name, account.color ?? null, now)
  }

  accounts(): Account[] {
    return this.db
      .query<{ id: string; provider: Account["provider"]; email: string; name: string; color: string | null }, []>("SELECT * FROM account ORDER BY created_at")
      .all()
      .map((row) => ({ id: row.id, provider: row.provider, email: row.email, name: row.name, color: row.color ?? undefined }))
  }
}

function escapeLike(value: string) {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`)
}

function viewSql(view: View) {
  const snoozed = "(snoozed_until IS NOT NULL AND snoozed_until > $now)"
  switch (view) {
    case "trash":
      return "trashed = 1"
    case "starred":
      return "trashed = 0 AND starred = 1"
    case "sent":
      return "trashed = 0 AND sent = 1"
    case "snoozed":
      return `trashed = 0 AND ${snoozed}`
    case "done":
      return "trashed = 0 AND done = 1"
    case "important":
      return `trashed = 0 AND done = 0 AND NOT ${snoozed} AND important = 1`
    case "other":
      return `trashed = 0 AND done = 0 AND NOT ${snoozed} AND important = 0`
  }
}

function toFtsQuery(query: string) {
  return query
    .split(/\s+/)
    .map((term) => term.replace(/["*^():]/g, ""))
    .filter(Boolean)
    .map((term) => `"${term}"*`)
    .join(" ")
}

function toThread(row: ThreadRow): Thread {
  return {
    id: row.id,
    accountId: row.account_id,
    subject: row.subject,
    snippet: row.snippet,
    participants: JSON.parse(row.participants),
    messageCount: row.message_count,
    lastDate: row.last_date,
    unread: !!row.unread,
    starred: !!row.starred,
    important: !!row.important,
    done: !!row.done,
    trashed: !!row.trashed,
    sent: !!row.sent,
    snoozedUntil: row.snoozed_until,
    snoozeMode: (row.snooze_mode === "if_no_reply" ? "if_no_reply" : "always") as Thread["snoozeMode"],
    labels: JSON.parse(row.labels),
    hasAttachment: !!row.has_attachment,
  }
}

function toMessage(row: MessageRow): Message {
  return {
    id: row.id,
    threadId: row.thread_id,
    accountId: row.account_id,
    from: JSON.parse(row.from_json),
    to: JSON.parse(row.to_json),
    cc: JSON.parse(row.cc_json),
    subject: row.subject,
    snippet: row.snippet,
    body: row.body,
    bodyHtml: row.body_html,
    attachments: JSON.parse(row.attachments),
    headers: JSON.parse(row.headers),
    date: row.date,
    unread: !!row.unread,
  }
}

function toDraft(row: DraftRow): PendingDraft {
  return {
    id: row.id,
    threadId: row.thread_id,
    accountId: row.account_id,
    to: JSON.parse(row.to_json),
    cc: JSON.parse(row.cc_json),
    subject: row.subject,
    body: row.body,
    source: row.source,
    reason: row.reason ?? undefined,
    attachments: JSON.parse(row.attachments),
    inReplyTo: row.in_reply_to,
    createdAt: row.created_at,
  }
}

export { threadInView }
