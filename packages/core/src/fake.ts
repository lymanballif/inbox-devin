import type { Action, Address, Draft, Message, Thread } from "@inbox/schema"
import type { Provider, SyncBatch } from "./provider.ts"

const me: Address = { name: "Jordan Lee", email: "jordan@cloudbox.example" }

const people = {
  sasha: { name: "Sasha Ellis", email: "sasha@cloudbox.example" },
  marcus: { name: "Marcus Bell", email: "marcus@larkspur.example" },
  priya: { name: "Priya Raman", email: "priya@larkspur.example" },
  tomas: { name: "Tomás Ortega", email: "tomas@larkspur.example" },
  ana: { name: "Ana Moreau", email: "ana@mail.example" },
  hana: { name: "Hana Sato", email: "hana@larkspur.example" },
  juliet: { name: "Juliet Marsh", email: "juliet@wrenfox.example" },
  sam: { name: "Sam Whitaker", email: "sam@climb.example" },
  fergus: { name: "Fergus Doyle", email: "fergus@crews.example" },
  leah: { name: "Leah Brennan", email: "leah@mail.example" },
  grace: { name: "Grace Liu", email: "grace@larkspur.example" },
  dev: { name: "Dev Malhotra", email: "dev@larkspur.example" },
  theo: { name: "Theo Brandt", email: "theo@brandtcycles.example" },
  tara: { name: "Tara Quinn", email: "tara@clinic.example" },
}

type Seed = { from: Address; subject: string; body: string; important: boolean; hoursAgo: number; replies?: string[]; starred?: boolean; attachment?: boolean; html?: boolean }

const seeds: Seed[] = [
  { from: people.sasha, subject: "Sunday afternoon", body: "Mum says she can take Pip on Sunday afternoon if we want to go to the cinema. Anything you want to see?", important: true, hoursAgo: 1 },
  { from: people.marcus, subject: "Lunch?", body: "Thai place or the new ramen counter? I can do 12:30.", important: true, hoursAgo: 1.5 },
  { from: people.priya, subject: "Q1 planning doc, your section", body: "Hi Jordan, I've started the Q1 planning doc and left a section for sync reliability. Could you fill in the milestones by Thursday?", important: true, hoursAgo: 2 , html: true },
  { from: people.marcus, subject: "Flaky sync test on CI", body: "Pinned and removed the retry. Twelve green runs in a row. The pull request is up if either of you wants to look.", important: true, hoursAgo: 3, replies: ["Nice — approving now.", "Merged, thanks both."] },
  { from: people.ana, subject: "Saturday?", body: "Actually the forecast says rain until 10, so maybe 10 instead? I'll text you on Saturday morning either way.", important: true, hoursAgo: 4, replies: ["10 works.", "Great, see you then.", "Bring the umbrella!"] },
  { from: people.sasha, subject: "Pip's party on Saturday", body: "Perfect. The party starts at 4 so that's plenty of time. Can you also grab candles?", important: true, hoursAgo: 5, replies: ["Will do."] },
  { from: people.hana, subject: "New empty states for the notebook view", body: "Good call. Updated in the same file, and I matched the tables to the new spacing scale.", important: false, hoursAgo: 6, attachment: true, starred: true, replies: ["Looks great.", "Shipped to staging."] },
  { from: people.juliet, subject: "Wren & Fox menu boards", body: "Hi Jordan, We love the new menu boards! Two small things: could the prices be a touch larger, and can we swap the logo to the cream version?", important: true, hoursAgo: 7, attachment: true, starred: true },
  { from: people.sam, subject: "Climbing gym membership", body: "The gym is doing two-for-one on annual memberships until the end of the month. Want to split one?", important: false, hoursAgo: 8 },
  { from: people.priya, subject: "Conflict viewer design review", body: "Booking an hour to go through the conflict viewer before we build it. Hana will bring the prototypes.", important: true, hoursAgo: 26 },
  { from: people.fergus, subject: "Crew list for Sunday", body: "Morning all, Crews for Sunday's outing: Eight: Doyle, Ellis, Brennan, Aas, Moreau, Kim, Sato, Lee.", important: false, hoursAgo: 30 },
  { from: people.tomas, subject: "Code freeze for 4.13", body: "Reminder that we freeze 4.13 on Monday. If you have anything that needs to go in, get it reviewed by Friday.", important: true, hoursAgo: 33 },
  { from: people.leah, subject: "Book club: December pick", body: "Salt and Distance, no question. I've heard the ending is something else.", important: false, hoursAgo: 36, replies: ["Seconded."] },
  { from: people.grace, subject: "Your laptop refresh", body: "Hi Jordan, Your laptop is due for a refresh this quarter, and the new ones arrived on Monday. Pick a slot to swap.", important: true, hoursAgo: 40 },
  { from: people.dev, subject: "All hands moved to Friday", body: "Hi all, We're moving this month's all hands to Friday so the Larkspur team can join in person.", important: false, hoursAgo: 44 },
  { from: people.theo, subject: "Website quote for Brandt Cycles", body: "Hi Jordan, Juliet at Wren & Fox recommended you. We're a small bike repair shop and need a simple site with booking.", important: true, hoursAgo: 46 },
  { from: people.tara, subject: "Your check-up on Tuesday", body: "Hi Jordan, Just a reminder of your check-up on Tuesday 2 December at 09:40. Reply to reschedule.", important: false, hoursAgo: 80 },
]

const filler = ["Weekly metrics digest", "Invoice #4821", "Your receipt from Ferry Co.", "Release notes 4.12.3", "Standup notes", "Design crit recap", "Library hold ready", "Train tickets confirmed", "Quarterly newsletter", "Parking permit renewal"]


function demoPdf(filename: string): Uint8Array {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length 61 >>\nstream\nBT /F1 18 Tf 72 720 Td (Demo attachment: ${filename.replace(/[()\\]/g, "")}) Tj ET\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ]
  let pdf = "%PDF-1.4\n"
  const offsets: number[] = []
  objects.forEach((body, i) => {
    offsets.push(pdf.length)
    pdf += `${i + 1} 0 obj\n${body}\nendobj\n`
  })
  const xref = pdf.length
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (const offset of offsets) pdf += `${String(offset).padStart(10, "0")} 00000 n \n`
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`
  return new TextEncoder().encode(pdf)
}

export class FakeProvider implements Provider {
  readonly account = me
  readonly applied: Action[] = []
  readonly sent: Draft[] = []
  private now: number
  private extra: number

  constructor(options: { now?: number; extra?: number; trickle?: boolean } = {}) {
    this.now = options.now ?? Date.now()
    this.extra = options.extra ?? 120
    this.trickle = options.trickle ?? false
  }

  // Demo trickle: every few minutes a new short message arrives on an existing
  // important thread, so the proactive agent's auto-draft pipeline is visible
  // against the fake provider. Off by default so tests stay deterministic.
  private trickle: boolean
  private trickleCount = 0
  private lastTrickle = 0

  async *initialSync(): AsyncIterable<SyncBatch> {
    const all = [...seeds.map((seed, index) => build(seed, `t${index + 1}`, this.now)), ...this.fillers()]
    for (let i = 0; i < all.length; i += 50) {
      const chunk = all.slice(i, i + 50)
      yield { threads: chunk.map((c) => c.thread), messages: chunk.flatMap((c) => c.messages) }
    }
  }

  async poll() {
    if (!this.trickle) return null
    const now = Date.now()
    if (now - this.lastTrickle < 180_000) return null
    this.lastTrickle = now
    this.trickleCount += 1
    const n = this.trickleCount
    const seed = seeds[n % seeds.length]!
    const id = `t${(n % seeds.length) + 1}`
    const body = `Following up on this — any thoughts? (demo reply ${n})`
    const message: Message = {
      id: `${id}-trickle-${n}`,
      threadId: id,
      from: seed.from,
      to: [me],
      cc: [],
      subject: `Re: ${seed.subject}`,
      snippet: body,
      body,
      date: now,
      unread: true,
    }
    const existing = build(seed, id, now)
    const thread: Thread = { ...existing.thread, snippet: body, lastDate: now, unread: true, messageCount: existing.thread.messageCount + 1 }
    return { threads: [thread], messages: [message] }
  }

  async apply(action: Action) {
    this.applied.push(action)
  }

  async send(draft: Draft) {
    this.sent.push(draft)
    return { messageId: `sent-${crypto.randomUUID()}`, threadId: draft.threadId ?? `sent-thread-${crypto.randomUUID()}` }
  }

  async fetchAttachment() {
    return { data: demoPdf("menu-boards-v2.pdf"), mimeType: "application/pdf" }
  }


  private fillers() {
    return Array.from({ length: this.extra }, (_, i) =>
      build(
        {
          from: Object.values(people)[i % Object.values(people).length]!,
          subject: `${filler[i % filler.length]} ${Math.floor(i / filler.length) + 1}`,
          body: `Automated message ${i + 1}. ${filler[i % filler.length]} — nothing needs your attention here.`,
          important: false,
          hoursAgo: 100 + i * 7,
        },
        `f${i + 1}`,
        this.now,
        i % 3 === 0,
      ),
    )
  }
}

function build(seed: Seed, id: string, now: number, done = false) {
  const authors = [seed.from, ...(seed.replies ?? []).map((_, i) => (i % 2 === 0 ? me : seed.from))]
  const bodies = [seed.body, ...(seed.replies ?? [])]
  const last = now - seed.hoursAgo * 3_600_000
  const messages: Message[] = bodies.map((body, i) => ({
    id: `${id}-m${i + 1}`,
    threadId: id,
    from: authors[i]!,
    to: [authors[i] === me ? seed.from : me],
    cc: [],
    subject: i === 0 ? seed.subject : `Re: ${seed.subject}`,
    snippet: body.slice(0, 140),
    body,
    date: last - (bodies.length - 1 - i) * 1_200_000,
    unread: i === bodies.length - 1 && seed.hoursAgo < 12 && authors[i] !== me,
  }))
  if (seed.html) {
    const first = messages[0]!
    first.bodyHtml = `<div style="font-family: Georgia, serif"><p>Hi Jordan,</p><p>${first.body.replace(/^Hi Jordan,\s*/, "")}</p><p>Preview image (blocked by default):</p><img src="https://example.com/tracker.png" width="1" height="1" alt=""><p>— ${seed.from.name || seed.from.email}</p></div>`
  }
  if (seed.attachment) messages[0]!.attachments = [{ id: `${id}-att1`, filename: "menu-boards-v2.pdf", mimeType: "application/pdf", size: 248_000 }]
  const lastMessage = messages.at(-1)!
  const thread: Thread = {
    id,
    subject: seed.subject,
    snippet: seed.body.slice(0, 140),
    participants: [...new Map(authors.map((a) => [a.email, a])).values()],
    messageCount: messages.length,
    lastDate: lastMessage.date,
    unread: messages.some((m) => m.unread),
    starred: !!seed.starred,
    important: seed.important,
    done,
    trashed: false,
    sent: authors.includes(me),
    snoozedUntil: null,
    labels: [],
    hasAttachment: !!seed.attachment,
  }
  return { thread, messages }
}
