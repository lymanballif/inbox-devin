import { expect, test } from "bun:test"
import { buildMime, decodeEncodedWord, parseMime } from "../src/gmail/mime.ts"

const sample = [
  "From: Priya Raman <priya@example.com>",
  "To: jordan@example.com, Sam <sam@example.com>",
  "Cc: cc@example.com",
  "Subject: =?utf-8?q?Hello_=c3=a9?=",
  "Date: Wed, 29 Nov 2026 10:00:00 +0000",
  "Message-ID: <abc@example.com>",
  "List-Unsubscribe: <https://example.com/unsub>",
  "MIME-Version: 1.0",
  'Content-Type: multipart/mixed; boundary="b1"',
  "",
  "--b1",
  "Content-Type: multipart/alternative; boundary=\"b2\"",
  "",
  "--b2",
  "Content-Type: text/plain; charset=utf-8",
  "",
  "plain body here",
  "--b2",
  "Content-Type: text/html; charset=utf-8",
  "",
  "<p>html body</p>",
  "--b2--",
  "--b1",
  'Content-Type: application/pdf; name="doc.pdf"',
  "Content-Transfer-Encoding: base64",
  'Content-Disposition: attachment; filename="doc.pdf"',
  "",
  "aGVsbG8=",
  "--b1--",
].join("\r\n")

test("parses multipart text, html, attachments, headers", () => {
  const parsed = parseMime(sample)
  expect(parsed.text).toContain("plain body here")
  expect(parsed.html).toContain("<p>html body</p>")
  expect(parsed.subject).toBe("Hello é")
  expect(parsed.from).toBe("priya@example.com")
  expect(parsed.to).toEqual(["jordan@example.com", "sam@example.com"])
  expect(parsed.cc).toEqual(["cc@example.com"])
  expect(parsed.attachments).toHaveLength(1)
  expect(parsed.attachments[0]!.filename).toBe("doc.pdf")
  expect(parsed.attachments[0]!.size).toBe(5)
  expect(parsed.headers.messageId).toBe("<abc@example.com>")
  expect(parsed.headers.listUnsubscribe).toContain("unsub")
})

test("quoted-printable and base64 bodies decode", () => {
  const qp = parseMime(["Content-Type: text/plain", "Content-Transfer-Encoding: quoted-printable", "", "hello=20there"].join("\r\n"))
  expect(qp.text.trim()).toBe("hello there")
  const b64 = parseMime(["Content-Type: text/plain", "Content-Transfer-Encoding: base64", "", "aGVsbG8gd29ybGQ="].join("\r\n"))
  expect(b64.text.trim()).toBe("hello world")
})

test("buildMime round-trips through parseMime", () => {
  const raw = buildMime({
    from: "me@example.com",
    to: [{ name: "Tomás", email: "tomas@example.com" }],
    cc: [],
    subject: "héllo",
    body: "body text",
    attachments: [{ filename: "a.txt", mimeType: "text/plain", data: new TextEncoder().encode("hi") }],
  })
  const parsed = parseMime(raw)
  expect(parsed.to).toEqual(["tomas@example.com"])
  expect(parsed.subject).toBe("héllo")
  expect(parsed.text).toContain("body text")
  expect(parsed.attachments[0]?.filename).toBe("a.txt")
})

test("decodeEncodedWord passes plain text through", () => {
  expect(decodeEncodedWord("plain subject")).toBe("plain subject")
})
