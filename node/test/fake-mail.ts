// A pretend Apple Mail store: an Envelope Index with the tables and columns
// the email bridge reads (as observed on macOS 15/26, V10), and .emlx files
// laid out the way Mail lays them out. Built from nothing; nothing here
// opens or can reach the real ~/Library/Mail.

import { Database } from 'bun:sqlite'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { shard } from '../src/bridges/mail/apple-mail'

export type FakeMail = ReturnType<typeof fakeMail>
type Addr = { address: string; name?: string }
export type FakeMessage = {
  account: string // account uuid
  mailbox?: string // path, e.g. 'INBOX', 'Sent Messages'; Gmail accounts: the label (the row itself lives in All Mail)
  from: Addr
  to?: Addr[]
  cc?: Addr[]
  subject: string
  text?: string
  html?: string
  attachments?: string[]
  date?: number // ms
  read?: boolean
  conv: string // any key: messages with the same key are one thread
  messageId?: string
  headers?: Record<string, string>
  noFile?: boolean // not downloaded: no .emlx
  unsub?: boolean // Mail saw List-Unsubscribe
  list?: boolean // Mail saw List-Id
  automated?: boolean
  summary?: string
}

export function fakeMail(dir: string, o: { cocoa?: boolean } = {}) {
  mkdirSync(join(dir, 'MailData'), { recursive: true })
  const db = new Database(join(dir, 'MailData', 'Envelope Index'))
  db.exec('PRAGMA journal_mode = WAL')
  db.exec(`
    CREATE TABLE addresses (ROWID INTEGER PRIMARY KEY AUTOINCREMENT, address TEXT COLLATE NOCASE NOT NULL, comment TEXT NOT NULL DEFAULT '', UNIQUE (address, comment));
    CREATE TABLE subjects (ROWID INTEGER PRIMARY KEY AUTOINCREMENT, subject TEXT NOT NULL, UNIQUE (subject));
    CREATE TABLE summaries (ROWID INTEGER PRIMARY KEY AUTOINCREMENT, summary TEXT);
    CREATE TABLE mailboxes (ROWID INTEGER PRIMARY KEY AUTOINCREMENT, url TEXT NOT NULL, total_count INTEGER NOT NULL DEFAULT 0, unread_count INTEGER NOT NULL DEFAULT 0, deleted_count INTEGER NOT NULL DEFAULT 0, UNIQUE (url));
    CREATE TABLE messages (ROWID INTEGER PRIMARY KEY AUTOINCREMENT, message_id INTEGER NOT NULL DEFAULT 0, global_message_id INTEGER NOT NULL DEFAULT 0, remote_id INTEGER,
      sender INTEGER, subject_prefix TEXT, subject INTEGER NOT NULL, summary INTEGER, date_sent INTEGER, date_received INTEGER, mailbox INTEGER NOT NULL,
      flags INTEGER NOT NULL DEFAULT 0, read INTEGER NOT NULL DEFAULT 0, flagged INTEGER NOT NULL DEFAULT 0, deleted INTEGER NOT NULL DEFAULT 0, size INTEGER NOT NULL DEFAULT 0,
      conversation_id INTEGER NOT NULL DEFAULT 0, date_last_viewed INTEGER, list_id_hash INTEGER, unsubscribe_type INTEGER, automated_conversation INTEGER DEFAULT 0);
    CREATE TABLE recipients (ROWID INTEGER PRIMARY KEY, message INTEGER NOT NULL, address INTEGER NOT NULL, type INTEGER, position INTEGER, UNIQUE (message, type, position));
    CREATE TABLE labels (message_id INTEGER NOT NULL, mailbox_id INTEGER NOT NULL);
    CREATE TABLE attachments (ROWID INTEGER PRIMARY KEY, message INTEGER NOT NULL, attachment_id TEXT, name TEXT);
    CREATE INDEX messages_conversation ON messages (conversation_id);
  `)
  const offset = o.cocoa ? 978307200 : 0
  const secs = (ms: number) => Math.floor(ms / 1000) - offset
  const accounts = new Map<string, { kind: 'gmail' | 'imap' | 'ews'; store: string }>()
  const boxes = new Map<string, number>()
  const convs = new Map<string, number>()
  let n = 0

  const box = (account: string, path: string) => {
    const a = accounts.get(account)!
    const url = `${a.kind === 'ews' ? 'ews' : 'imap'}://${account}/${path.split('/').map(encodeURIComponent).join('/')}`
    const k = `${account}|${path}`
    if (!boxes.has(k)) boxes.set(k, (db.query('INSERT INTO mailboxes (url) VALUES (?) RETURNING ROWID id').get(url) as { id: number }).id)
    return boxes.get(k)!
  }
  const addr = (a: Addr) => {
    db.query('INSERT OR IGNORE INTO addresses (address, comment) VALUES (?, ?)').run(a.address, a.name || '')
    return (db.query('SELECT ROWID id FROM addresses WHERE address = ? AND comment = ?').get(a.address, a.name || '') as { id: number }).id
  }
  const subj = (s: string) => {
    db.query('INSERT OR IGNORE INTO subjects (subject) VALUES (?)').run(s)
    return (db.query('SELECT ROWID id FROM subjects WHERE subject = ?').get(s) as { id: number }).id
  }
  const fmt = (a: Addr) => (a.name ? `"${a.name}" <${a.address}>` : a.address)

  function account(id: string, kind: 'gmail' | 'imap' | 'ews' = 'imap') {
    accounts.set(id, { kind, store: `STORE-${id.slice(0, 4)}` })
    for (const p of kind === 'gmail' ? ['INBOX', '[Gmail]/All Mail', '[Gmail]/Sent Mail', '[Gmail]/Spam', '[Gmail]/Trash'] : kind === 'ews' ? ['Inbox', 'Sent Items', 'Archive', 'Junk Email', 'Deleted Items'] : ['INBOX', 'Sent Messages', 'Archive', 'Junk', 'Deleted Messages']) box(id, p)
    return id
  }

  function raw(m: FakeMessage, mid: string, date: number) {
    const head = [
      `From: ${fmt(m.from)}`,
      ...(m.to?.length ? [`To: ${m.to.map(fmt).join(', ')}`] : []),
      ...(m.cc?.length ? [`Cc: ${m.cc.map(fmt).join(', ')}`] : []),
      `Subject: ${m.subject}`,
      `Date: ${new Date(date).toUTCString()}`,
      `Message-ID: <${mid}>`,
      'MIME-Version: 1.0',
      ...Object.entries(m.headers || {}).map(([k, v]) => `${k}: ${v}`),
    ]
    const textPart = m.html !== undefined && m.text !== undefined
      ? ['Content-Type: multipart/alternative; boundary="alt"', '', '--alt', 'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: 8bit', '', m.text, '--alt', 'Content-Type: text/html; charset=utf-8', 'Content-Transfer-Encoding: quoted-printable', '', qp(m.html), '--alt--'].join('\r\n')
      : m.html !== undefined
        ? ['Content-Type: text/html; charset=utf-8', 'Content-Transfer-Encoding: quoted-printable', '', qp(m.html)].join('\r\n')
        : ['Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: 8bit', '', m.text ?? ''].join('\r\n')
    if (!m.attachments?.length) return `${head.join('\r\n')}\r\n${textPart}\r\n`
    const parts = [`--mix\r\n${textPart}`, ...m.attachments.map((name) => `--mix\r\nContent-Type: application/octet-stream; name="${name}"\r\nContent-Disposition: attachment; filename="${name}"\r\nContent-Transfer-Encoding: base64\r\n\r\nAAAA`)]
    return `${head.join('\r\n')}\r\nContent-Type: multipart/mixed; boundary="mix"\r\n\r\n${parts.join('\r\n')}\r\n--mix--\r\n`
  }

  // A message as Mail records it. Returns its ROWID.
  function message(m: FakeMessage): number {
    const a = accounts.get(m.account)
    if (!a) throw new Error(`no account ${m.account}`)
    const date = m.date ?? Date.now()
    const mid = m.messageId ?? `fake-${++n}@example.test`
    if (!convs.has(m.conv)) convs.set(m.conv, 1000 + convs.size)
    const label = m.mailbox ?? (a.kind === 'ews' ? 'Inbox' : 'INBOX')
    const home = a.kind === 'gmail' && !label.startsWith('[Gmail]/Spam') && !label.startsWith('[Gmail]/Trash') ? '[Gmail]/All Mail' : label
    const summary = m.summary ? (db.query('INSERT INTO summaries (summary) VALUES (?) RETURNING ROWID id').get(m.summary) as { id: number }).id : null
    const id = (db.query(`INSERT INTO messages (sender, subject_prefix, subject, summary, date_sent, date_received, mailbox, read, conversation_id, list_id_hash, unsubscribe_type, automated_conversation)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING ROWID id`).get(
      addr(m.from), /^re:/i.test(m.subject) ? 'Re: ' : '', subj(m.subject.replace(/^(re|fwd?):\s*/i, '')), summary, secs(date), secs(date), box(m.account, home), m.read ? 1 : 0,
      convs.get(m.conv)!, m.list ? 12345 : 0, m.unsub ? 1 : 0, m.automated ? 1 : 0) as { id: number }).id
    let pos = 0
    for (const [type, list] of [[0, m.to || []], [1, m.cc || []]] as [number, Addr[]][]) for (const r of list) db.query('INSERT INTO recipients (message, address, type, position) VALUES (?, ?, ?, ?)').run(id, addr(r), type, pos++)
    if (a.kind === 'gmail') db.query('INSERT INTO labels (message_id, mailbox_id) VALUES (?, ?)').run(id, box(m.account, label))
    for (const name of m.attachments || []) db.query('INSERT INTO attachments (message, attachment_id, name) VALUES (?, ?, ?)').run(id, '2', name)
    if (!m.noFile) {
      const parts = home.split('/').map((p) => `${p}.mbox`)
      const d = join(dir, m.account, ...parts, a.store, 'Data', shard(id), 'Messages')
      mkdirSync(d, { recursive: true })
      const body = Buffer.from(raw(m, mid, date), 'utf8')
      writeFileSync(join(d, `${id}.emlx`), Buffer.concat([Buffer.from(`${body.length}        \n`), body, Buffer.from('<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>flags</key><integer>8590195713</integer></dict></plist>\n')]))
    }
    return id
  }

  return {
    dir,
    db,
    account,
    message,
    read(id: number, read = true) { db.query('UPDATE messages SET read = ? WHERE ROWID = ?').run(read ? 1 : 0, id) },
    // Archive: out of the inbox (IMAP: moved to Archive; Gmail: the INBOX label taken off).
    archive(id: number) {
      const row = db.query('SELECT mailbox FROM messages WHERE ROWID = ?').get(id) as { mailbox: number }
      const url = (db.query('SELECT url FROM mailboxes WHERE ROWID = ?').get(row.mailbox) as { url: string }).url
      const acct = /^\w+:\/\/([^/]+)/.exec(url)![1]
      if (accounts.get(acct)!.kind === 'gmail') db.query('DELETE FROM labels WHERE message_id = ? AND mailbox_id = ?').run(id, box(acct, 'INBOX'))
      else db.query('UPDATE messages SET mailbox = ? WHERE ROWID = ?').run(box(acct, accounts.get(acct)!.kind === 'ews' ? 'Archive' : 'Archive'), id)
    },
    close() { db.close() },
  }
}

function qp(s: string): string {
  const bytes = Buffer.from(s, 'utf8')
  let out = '', line = 0
  for (const b of bytes) {
    const ch = b === 0x0a ? '\r\n' : (b >= 33 && b <= 126 && b !== 61) || b === 32 ? String.fromCharCode(b) : `=${b.toString(16).toUpperCase().padStart(2, '0')}`
    if (ch === '\r\n') { out += ch; line = 0; continue }
    if (line + ch.length > 75) { out += '=\r\n'; line = 0 }
    out += ch
    line += ch.length
  }
  return out
}
