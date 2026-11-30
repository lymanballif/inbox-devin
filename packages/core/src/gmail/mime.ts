import type { AttachmentMeta, MessageHeaders } from "@inbox/schema"

// Minimal RFC 2822/2045 MIME machinery for the Gmail provider: parses messages the
// Gmail API returns in raw format, and builds outgoing messages for gmail.users.messages.send.
// Scope is deliberate: nested multiparts recurse, but unusual encodings fall back to raw text
// rather than throwing — mail in the wild is messy and a lost body is worse than an ugly one.

export type ParsedMime = {
  text: string
  html: string | null
  attachments: AttachmentMeta[]
  inlineData: Map<string, Uint8Array>
  headers: MessageHeaders
  subject: string
  from: string
  to: string[]
  cc: string[]
  date: number
}

type Part = {
  headers: Map<string, string>
  body: string
  parts: Part[]
}

function parseHeaders(block: string): Map<string, string> {
  const headers = new Map<string, string>()
  let current = ""
  for (const line of block.split("\r\n")) {
    if (/^[ \t]/.test(line) && current) {
      headers.set(current, `${headers.get(current)} ${line.trim()}`)
      continue
    }
    const colon = line.indexOf(":")
    if (colon < 1) continue
    current = line.slice(0, colon).toLowerCase()
    headers.set(current, line.slice(colon + 1).trim())
  }
  return headers
}

function parsePart(raw: string): Part {
  const split = raw.indexOf("\r\n\r\n")
  const headers = parseHeaders(split < 0 ? raw : raw.slice(0, split))
  const body = split < 0 ? "" : raw.slice(split + 4)
  const contentType = headers.get("content-type") ?? "text/plain"
  const boundary = /boundary="?([^";]+)"?/i.exec(contentType)?.[1]
  const parts: Part[] = []
  if (contentType.toLowerCase().startsWith("multipart/") && boundary) {
    for (const segment of body.split(`--${boundary}`)) {
      const trimmed = segment.replace(/^\r\n/, "").replace(/\r\n$/, "")
      if (!trimmed || trimmed === "--" || trimmed.startsWith("--")) continue
      parts.push(parsePart(trimmed))
    }
  }
  return { headers, body, parts }
}

function decodeBody(part: Part): string {
  const encoding = (part.headers.get("content-transfer-encoding") ?? "").toLowerCase()
  if (encoding === "base64") return decodeBase64Text(part.body.replace(/\s/g, ""))
  if (encoding === "quoted-printable") return decodeQuotedPrintable(part.body)
  return part.body
}

export function decodeBase64Text(input: string): string {
  return new TextDecoder().decode(Uint8Array.from(atob(input), (ch) => ch.charCodeAt(0)))
}

function decodeBase64Bytes(input: string): Uint8Array {
  return Uint8Array.from(atob(input.replace(/\s/g, "")), (ch) => ch.charCodeAt(0))
}

function decodeQuotedPrintable(input: string): string {
  const bytes: number[] = []
  for (let i = 0; i < input.length; i++) {
    if (input[i] === "=" && i + 2 < input.length) {
      if (input[i + 1] === "\r" || input[i + 1] === "\n") {
        i += input[i + 1] === "\r" ? 2 : 1
        continue
      }
      const hex = Number.parseInt(input.slice(i + 1, i + 3), 16)
      if (!Number.isNaN(hex)) {
        bytes.push(hex)
        i += 2
        continue
      }
    }
    bytes.push(input.charCodeAt(i))
  }
  return new TextDecoder().decode(new Uint8Array(bytes))
}

export function decodeEncodedWord(value: string): string {
  // RFC 2047: =?utf-8?b?....?= / =?utf-8?q?....?= — common in subjects and display names.
  return value.replace(/=\?([^?]+)\?([bBqQ])\?([^?]*)\?=/g, (_match, charset: string, encoding: string, text: string) => {
    try {
      if (encoding.toUpperCase() === "B") return new TextDecoder(charset).decode(Uint8Array.from(atob(text), (ch) => ch.charCodeAt(0)))
      return new TextDecoder(charset).decode(new Uint8Array(decodeQuotedPrintableBytes(text.replace(/_/g, " "))))
    } catch {
      return text
    }
  })
}

function decodeQuotedPrintableBytes(input: string): number[] {
  const bytes: number[] = []
  for (let i = 0; i < input.length; i++) {
    if (input[i] === "=" && i + 2 < input.length) {
      const hex = Number.parseInt(input.slice(i + 1, i + 3), 16)
      if (!Number.isNaN(hex)) {
        bytes.push(hex)
        i += 2
        continue
      }
    }
    bytes.push(input.charCodeAt(i))
  }
  return bytes
}

export function parseMime(raw: string): ParsedMime {
  const root = parsePart(raw.replace(/\n/g, "\r\n").replace(/\r\r\n/g, "\r\n"))
  const textParts: string[] = []
  const htmlParts: string[] = []
  const attachments: AttachmentMeta[] = []
  const inlineData = new Map<string, Uint8Array>()

  const walk = (part: Part) => {
    if (part.parts.length) {
      part.parts.forEach(walk)
      return
    }
    const type = (part.headers.get("content-type") ?? "text/plain").split(";")[0]!.trim().toLowerCase()
    const disposition = (part.headers.get("content-disposition") ?? "").toLowerCase()
    const filename = /filename="?([^";]+)"?/i.exec(part.headers.get("content-disposition") ?? "")?.[1]
      ?? /name="?([^";]+)"?/i.exec(part.headers.get("content-type") ?? "")?.[1]
    if (disposition.startsWith("attachment") || (filename && disposition.startsWith("inline"))) {
      const id = part.headers.get("x-attachment-id") ?? crypto.randomUUID()
      const contentId = part.headers.get("content-id")?.replace(/[<>]/g, "")
      const data = decodeBase64Bytes(part.body)
      attachments.push({ id, filename: filename ?? "attachment", mimeType: type, size: data.length, ...(contentId ? { contentId } : {}) })
      inlineData.set(id, data)
      return
    }
    if (type === "text/html") htmlParts.push(decodeBody(part))
    else if (type === "text/plain") textParts.push(decodeBody(part))
  }
  walk(root)

  const headers: MessageHeaders = {}
  const messageId = root.headers.get("message-id")
  const references = root.headers.get("references")
  const listUnsub = root.headers.get("list-unsubscribe")
  if (messageId) headers.messageId = messageId
  if (references) headers.references = references
  if (listUnsub) {
    const post = root.headers.get("list-unsubscribe-post")
    headers.listUnsubscribe = listUnsub
    if (post) headers.listUnsubscribePost = post
  }
  const addressList = (value: string | undefined) =>
    value ? value.split(",").map((entry) => /<([^>]+)>/.exec(entry)?.[1]?.trim() ?? entry.trim()).filter((entry) => entry.includes("@")) : []
  const dateHeader = root.headers.get("date")
  return {
    text: textParts.join("\n") || (htmlParts.length ? htmlParts.join("\n").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim() : ""),
    html: htmlParts.length ? htmlParts.join("\n") : null,
    attachments,
    inlineData,
    headers,
    subject: decodeEncodedWord(root.headers.get("subject") ?? ""),
    from: /<([^>]+)>/.exec(root.headers.get("from") ?? "")?.[1]?.trim() ?? (root.headers.get("from") ?? "").trim(),
    to: addressList(root.headers.get("to")),
    cc: addressList(root.headers.get("cc")),
    date: dateHeader ? Date.parse(dateHeader) || Date.now() : Date.now(),
  }
}

function encodeBase64(input: string): string {
  const bytes = new TextEncoder().encode(input)
  let binary = ""
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

// CR/LF in any header value would let a crafted address or subject inject extra
// headers (hidden recipients) that the draft preview doesn't show — strip them.
function safeHeader(value: string): string {
  return value.replace(/[\r\n]+/g, " ").trim()
}

export function buildMime(options: {
  from: string
  to: { name: string; email: string }[]
  cc: { name: string; email: string }[]
  subject: string
  body: string
  inReplyTo?: string
  references?: string
  attachments?: { filename: string; mimeType: string; data: Uint8Array }[]
}): string {
  const encodeAddress = (p: { name: string; email: string }) => (p.name ? `${encodeWordIfNeeded(safeHeader(p.name))} <${safeHeader(p.email)}>` : safeHeader(p.email))
  const lines = [
    `From: ${safeHeader(options.from)}`,
    `To: ${options.to.map(encodeAddress).join(", ")}`,
    ...(options.cc.length ? [`Cc: ${options.cc.map(encodeAddress).join(", ")}`] : []),
    `Subject: ${encodeWordIfNeeded(safeHeader(options.subject))}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${crypto.randomUUID()}@inbox.local>`,
    ...(options.inReplyTo ? [`In-Reply-To: ${safeHeader(options.inReplyTo)}`, `References: ${safeHeader(options.references ?? options.inReplyTo)}`] : []),
    "MIME-Version: 1.0",
  ]
  const textPart = `Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${encodeBase64(options.body)}`
  if (!options.attachments?.length) {
    lines.push("Content-Type: text/plain; charset=utf-8", "Content-Transfer-Encoding: base64", "", encodeBase64(options.body))
    return lines.join("\r\n")
  }
  const boundary = `inbox-${crypto.randomUUID()}`
  lines.push(`Content-Type: multipart/mixed; boundary="${boundary}"`, "")
  const segments = [`--${boundary}`, textPart]
  for (const att of options.attachments) {
    let binary = ""
    for (const byte of att.data) binary += String.fromCharCode(byte)
    segments.push(
      `--${boundary}`,
      `Content-Type: ${att.mimeType}; name="${safeHeader(att.filename)}"`,
      "Content-Transfer-Encoding: base64",
      `Content-Disposition: attachment; filename="${safeHeader(att.filename)}"`,
      "",
      btoa(binary),
    )
  }
  segments.push(`--${boundary}--`)
  return `${lines.join("\r\n")}\r\n${segments.join("\r\n")}`
}

function encodeWordIfNeeded(value: string): string {
  // eslint-disable-next-line no-control-regex
  return /[^\x00-\x7F]/.test(value) ? `=?utf-8?b?${encodeBase64(value)}?=` : value
}
