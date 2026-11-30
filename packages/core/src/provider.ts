import type { Action, Address, Draft, Message, Thread } from "@inbox/schema"

export type SyncBatch = { threads: Thread[]; messages: Message[] }

export interface Provider {
  readonly account: Address
  initialSync(): AsyncIterable<SyncBatch>
  poll(): Promise<SyncBatch | null>
  apply(action: Action): Promise<void>
  send(draft: Draft): Promise<{ messageId: string; threadId: string }>
  fetchAttachment?(messageId: string, attachmentId: string): Promise<{ data: Uint8Array; mimeType: string }>
}
