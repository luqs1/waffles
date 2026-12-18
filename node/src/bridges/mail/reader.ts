// What a mail app's local store must answer for the email bridge (../email.ts).
//
// The bridge does everything that is about email in general: which threads
// are conversations, cleaning words, ids, chats, the bounded import, the
// cursor, unread mirroring, accounts switched on or off. A reader only knows
// one app's files: where they are, how to list rows, how to get a message's
// words. Apple Mail (./apple-mail.ts) is the first; Superhuman, Outlook for
// Mac or an IMAP reader would be others (docs/email-local-stores.md).
//
// Rules for a reader:
//   - read-only, always; never write to the app's files
//   - leave out junk, trash, drafts and outbox itself (it knows its folders)
//   - ids it hands out (row, thread, account, cursor) are its own and opaque
//     to the bridge, but stable while its store is; account ids must not
//     collide with another reader's (prefix them if they might)
//   - throw MailError with a code and a message the person can act on

import type { MailAccount } from '../types'
import type { ParsedMail } from './mime'

export class MailError extends Error {
  constructor(public code: string, message: string) { super(message) }
}

// One message as the store indexes it (no words yet: those come from `content`).
export type MailRow = {
  id: string // unique within the reader
  thread: string // the app's own thread
  account: string
  ts: number // ms
  read: boolean
  sender: string // address, lower case
  senderName: string
  subject: string // without Re:/Fwd:, as far as the app strips it
  summary?: string // the app's own one-line preview, if it keeps one
  // Bulk marks the index itself carries (List-Unsubscribe, List-Id, automated).
  unsub: boolean
  list: boolean
  auto: boolean
  ref?: unknown // the reader's own, for finding the message again
}
export type Recipient = { address: string; name: string; type: 'to' | 'cc' | 'bcc' }
export type MailContent = Pick<ParsedMail, 'messageId' | 'text' | 'attachments' | 'bulk'>
export type Cursor = unknown // JSON; the reader's own idea of "how far"

export interface MailSession {
  close(): void
  accounts(): Omit<MailAccount, 'on'>[]
  own(): { all: Set<string>; byAccount: Map<string, string[]> } // the owner's addresses
  top(): Cursor // the newest position right now
  behind(cursor: Cursor): boolean // the store went backwards (rebuilt): import again
  after(cursor: Cursor, limit: number): { rows: MailRow[]; next: Cursor } // new rows, oldest first
  window(sinceMs: number | null, upTo: Cursor): MailRow[] // every row in a time window, for planning an import
  thread(thread: string, sinceMs: number | null, limit: number): MailRow[] // newest `limit`, oldest first
  first(thread: string): MailRow | null // the thread's first message ever (its chat id comes from it)
  recentThreads(sinceMs: number): string[]
  states(threads: string[]): Map<string, { unread: number; archived: boolean }> // unread from others; out of every inbox
  recipients(rows: MailRow[]): Map<string, Recipient[]>
  attachments(rows: MailRow[]): Map<string, string[]> // names the index knows, by row id
  content(row: MailRow, maxChars: number): MailContent | null // null: not on this machine
}

export interface MailReader {
  readonly id: string // stable: state is kept under it ('apple-mail')
  readonly name: string // 'Apple Mail'
  available(): boolean // its data is on this machine
  stamp(): string // cheap: changes when the store does
  appRunning(): boolean | null // is the app open (it only syncs then)? null: can't tell
  closedMessage: string // what to tell the person when it isn't
  open(): MailSession
  dir?: string // where its data is, for code that reads it directly (relationships)

  // Readers that keep their own copy (a network account synced into a local
  // cache) also have a life of their own:
  start?(): void // begin syncing
  stop?(): Promise<void>
  progress?: { done: number; total: number } | null // a first sync under way
  // Adding an account by signing in: the page for the person's browser, and when they're done.
  connect?(o?: { hint?: string }): Promise<{ url: string; done: Promise<{ address: string }> }>
  disconnect?(address: string): Promise<void>
  forgetAll?(): void // email switched off: credentials and cache gone
}
