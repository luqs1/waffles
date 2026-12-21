// The Apple Mail reader: every account the person has added to Mail on this
// Mac, from where Mail already keeps it.
//
//   index   ~/Library/Mail/V10/MailData/Envelope Index, SQLite in WAL mode,
//           opened read-only (never written; never immutable=1, which would
//           skip the WAL and read stale data). One row per message: sender,
//           subject, dates, mailbox, read flag, Mail's own thread
//           (conversation_id) and flags for list mail. Columns come and go
//           between macOS releases, so the optional ones are looked up first.
//           Dates are Unix seconds (older stores: seconds from 2001, told
//           apart by size).
//   files   each message's .emlx under the account's mailbox folders, named
//           by the row's ROWID (mime.ts makes words of it).
//   accounts  the host in each mailbox URL (imap://<uuid>/INBOX, ews://…);
//           the owner's addresses are what each account sends from.
//
// Gmail in Mail: a message lives in All Mail and carries labels (the `labels`
// table): INBOX, Sent Mail. Junk, Trash, Drafts and Outbox are left out.
//
// Mail's folder is protected: reading it needs Full Disk Access.

import { Database } from 'bun:sqlite'
import { closeSync, existsSync, openSync, readdirSync, readSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { MailAccount } from '../types'
import { accessHint } from '../whatsapp-local'
import { parseMail } from './mime'
import { MailError, type MailContent, type MailReader, type MailRow, type MailSession, type Recipient } from './reader'

// The newest V<n> folder under ~/Library/Mail. WAFFLES_MAIL_DIR points somewhere
// else (tests point it nowhere, so they never read real mail).
export function defaultMailDir(env = process.env): string {
  if (env.WAFFLES_MAIL_DIR) return env.WAFFLES_MAIL_DIR
  const base = join(homedir(), 'Library', 'Mail')
  let best = join(base, 'V10'), n = -1
  try {
    for (const d of readdirSync(base)) { const m = /^V(\d+)$/.exec(d); if (m && Number(m[1]) > n) { n = Number(m[1]); best = join(base, d) } }
  } catch {}
  return best
}

const COCOA = 978307200

type Role = 'inbox' | 'sent' | 'drafts' | 'junk' | 'trash' | 'outbox' | 'archive' | 'all' | 'other'
export type Mbox = { id: number; account: string; scheme: string; path: string[]; role: Role }
export const SKIPPED_ROLES: Role[] = ['drafts', 'junk', 'trash', 'outbox']

export function mailboxRole(last: string): Role {
  const s = last.toLowerCase()
  if (s === 'inbox') return 'inbox'
  if (/^(sent|sent messages|sent items|sent mail)$/.test(s)) return 'sent'
  if (/^drafts?$/.test(s)) return 'drafts'
  if (/^(junk|junk e-?mail|spam|bulk mail)$/.test(s)) return 'junk'
  if (/^(trash|deleted messages|deleted items|bin)$/.test(s)) return 'trash'
  if (s === 'outbox') return 'outbox'
  if (/^archives?$/.test(s)) return 'archive'
  if (s === 'all mail') return 'all'
  return 'other'
}
export function parseMailboxUrl(id: number, url: string): Mbox {
  const m = /^([a-z]+):\/\/([^/]*)\/?(.*)$/i.exec(url)
  const scheme = (m?.[1] || 'local').toLowerCase()
  const host = m?.[2] || ''
  const path = (m?.[3] || '').split('/').filter(Boolean).map((p) => { try { return decodeURIComponent(p) } catch { return p } })
  // imap://<account uuid>/INBOX, ews://<uuid>/Inbox; older stores put user@host there.
  const account = scheme === 'local' || !host ? 'local' : host.includes('@') ? host.split('@').pop()! : host
  return { id, account, scheme, path, role: mailboxRole(path[path.length - 1] || '') }
}

// Where Mail keeps a message's file: <account>/<a>.mbox/<b>.mbox/<store>/Data/<digits of ROWID/1000, reversed>/Messages/<ROWID>.emlx
export function shard(rowid: number): string {
  const n = Math.floor(rowid / 1000)
  return n > 0 ? String(n).split('').reverse().join('/') : ''
}

export function readMailboxes(db: Database): Map<number, Mbox> {
  const out = new Map<number, Mbox>()
  for (const r of db.query('SELECT ROWID id, url FROM mailboxes').all() as { id: number; url: string }[]) out.set(r.id, parseMailboxUrl(r.id, r.url))
  return out
}

// The owner's own addresses, per account: what they send from (the Sent
// mailbox, or Gmail's Sent label), not a one-off "send as". Plus any given.
export function ownAddresses(db: Database, boxes: Map<number, Mbox>, labels: boolean, extra: string[] = []): { all: Set<string>; byAccount: Map<string, string[]> } {
  const sent = [...boxes.values()].filter((b) => b.role === 'sent').map((b) => b.id)
  const counts = new Map<string, Map<string, number>>()
  const add = (rows: { addr: string; mbox: number; n: number }[]) => {
    for (const r of rows) {
      const acct = boxes.get(r.mbox)?.account
      if (!acct || !r.addr) continue
      const m = counts.get(acct) || new Map<string, number>()
      m.set(r.addr.toLowerCase(), (m.get(r.addr.toLowerCase()) || 0) + r.n)
      counts.set(acct, m)
    }
  }
  if (sent.length) {
    add(db.query(`SELECT a.address addr, m.mailbox mbox, COUNT(*) n FROM messages m JOIN addresses a ON a.ROWID = m.sender WHERE m.mailbox IN (${sent.join(',')}) GROUP BY 1, 2`).all() as any)
    if (labels) add(db.query(`SELECT a.address addr, l.mailbox_id mbox, COUNT(*) n FROM labels l JOIN messages m ON m.ROWID = l.message_id JOIN addresses a ON a.ROWID = m.sender WHERE l.mailbox_id IN (${sent.join(',')}) GROUP BY 1, 2`).all() as any)
  }
  const byAccount = new Map<string, string[]>()
  const all = new Set(extra.map((a) => a.toLowerCase()))
  for (const [acct, m] of counts) {
    const total = [...m.values()].reduce((a, b) => a + b, 0)
    const mine = [...m.entries()].filter(([, n]) => n >= 2 || n / total >= 0.1).sort((a, b) => b[1] - a[1]).map(([a]) => a)
    byAccount.set(acct, mine)
    for (const a of mine) all.add(a)
  }
  return { all, byAccount }
}

type Raw = {
  id: number; conv: number; sent: number | null; received: number | null; read: number; mbox: number
  sender: string | null; senderName: string | null; subject: string | null; summary: string | null
  unsub: number; list: number; auto: number
}

export type AppleMailOptions = {
  dataDir?: string // the V10 folder. Tests point this at a fixture.
  ownAddresses?: string[]
  appRunning?: () => boolean | null // tests; default: ask the system
  // Why this process may not read Mail's folder (mac.ts: on a Mac only Waffles.app's node does).
  blocked?: { code: string; message: string } | null
}

export class AppleMailReader implements MailReader {
  readonly id = 'apple-mail'
  readonly name = 'Apple Mail'
  readonly closedMessage = "Mail isn't open on this Mac, so email isn't updating. Open Mail and it will catch up."
  readonly dir: string
  private dbPath: string
  private app: { at: number; running: boolean | null } = { at: 0, running: null }
  private dataDirs = new Map<string, string[]>() // account → its mailboxes' Data folders (kept: folders rarely change)
  private own: { at: number; v: ReturnType<typeof ownAddresses> } | null = null

  constructor(private opts: AppleMailOptions = {}) {
    // Blocked (mac.ts): not even a look inside ~/Library/Mail to find the newest folder.
    this.dir = opts.dataDir || (opts.blocked ? join(homedir(), 'Library', 'Mail', 'V10') : defaultMailDir())
    this.dbPath = join(this.dir, 'MailData', 'Envelope Index')
  }

  available() { return !this.opts.blocked && existsSync(this.dbPath) }

  stamp() {
    if (this.opts.blocked) return 'blocked'
    const parts: string[] = []
    for (const p of [this.dbPath, `${this.dbPath}-wal`]) { try { const s = statSync(p); parts.push(`${s.mtimeMs}:${s.size}`) } catch { parts.push('-') } }
    return parts.join('|')
  }

  appRunning(): boolean | null {
    if (this.opts.appRunning) return this.opts.appRunning()
    if (process.platform !== 'darwin' || this.opts.dataDir || process.env.WAFFLES_MAIL_DIR) return null
    if (Date.now() - this.app.at < 15_000) return this.app.running
    let running: boolean | null = null
    try { running = Bun.spawnSync(['/usr/bin/pgrep', '-x', 'Mail'], { stdout: 'ignore', stderr: 'ignore' }).exitCode === 0 } catch {}
    this.app = { at: Date.now(), running }
    return running
  }

  open(): MailSession {
    if (this.opts.blocked) throw new MailError(this.opts.blocked.code, this.opts.blocked.message)
    if (!existsSync(this.dir) && !existsSync(this.dbPath)) {
      throw new MailError('mail_not_set_up', "Mail isn't set up on this Mac. Add your accounts in the Mail app (Mail › Add Account), let it download, then try again.")
    }
    let db: Database
    try {
      db = new Database(this.dbPath, { readonly: true })
      db.exec('PRAGMA busy_timeout = 2000')
      db.query('SELECT MAX(ROWID) FROM messages').get()
    } catch (e) {
      const msg = (e as Error).message || ''
      if (!existsSync(this.dbPath) && !/authoriz|permit|denied/i.test(msg)) {
        throw new MailError('mail_not_set_up', "Mail hasn't got any mail on this Mac yet. Open Mail, add your accounts, then try again.")
      }
      throw new MailError('mail_db_unreadable', `Waffles can't read Mail's messages on this Mac. ${accessHint()}`)
    }
    try { return this.session(db) } catch (e) { db.close(); throw e }
  }

  private session(db: Database): MailSession {
    const reader = this
    // Which columns this version of Mail has.
    const cols = new Set((db.query('PRAGMA table_info(messages)').all() as { name: string }[]).map((c) => c.name))
    if (!cols.has('conversation_id')) throw new MailError('mail_unknown_format', "This version of Mail keeps its messages in a way Waffles doesn't know yet.")
    const tables = new Set((db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((t) => t.name))
    const topDate = (db.query('SELECT MAX(date_received) d FROM messages').get() as { d: number | null }).d || 0
    const shift = topDate > 0 && topDate < 1.2e9 ? COCOA : 0
    const ms = (secs: number | null) => (secs ? Math.round((secs + shift) * 1000) : 0)
    const secs = (t: number) => t / 1000 - shift
    const labels = tables.has('labels')
    const summaries = tables.has('summaries') && cols.has('summary')
    const boxes = readMailboxes(db)
    const skip = new Set([...boxes.values()].filter((b) => SKIPPED_ROLES.includes(b.role)).map((b) => b.id))
    const opt = (col: string, as: string) => (cols.has(col) ? `IFNULL(m.${col}, 0) ${as}` : `0 ${as}`)
    const select = (where: string) => `SELECT m.ROWID id, m.conversation_id conv, m.date_sent sent, m.date_received received, m.read read, m.mailbox mbox,
      a.address sender, a.comment senderName, s.subject subject, ${summaries ? 'su.summary' : 'NULL'} summary,
      ${opt('unsubscribe_type', 'unsub')}, ${opt('list_id_hash', 'list')}, ${opt('automated_conversation', 'auto')}
      FROM messages m LEFT JOIN addresses a ON a.ROWID = m.sender LEFT JOIN subjects s ON s.ROWID = m.subject
      ${summaries ? 'LEFT JOIN summaries su ON su.ROWID = m.summary' : ''}
      WHERE IFNULL(m.deleted, 0) = 0 AND ${where}`
    const row = (r: Raw): MailRow => ({
      id: String(r.id), thread: String(r.conv), account: boxes.get(r.mbox)?.account || 'local', ts: ms(r.received || r.sent), read: !!r.read,
      sender: (r.sender || '').toLowerCase(), senderName: (r.senderName || '').trim(), subject: r.subject || '', ...(r.summary ? { summary: r.summary } : {}),
      unsub: r.unsub > 0, list: r.list !== 0, auto: r.auto > 0, ref: { rowid: r.id, mbox: r.mbox },
    })
    const rows = (raws: Raw[]) => raws.filter((r) => boxes.has(r.mbox) && !skip.has(r.mbox)).map(row)
    const ids = (rs: MailRow[]) => rs.map((r) => Number(r.id)).filter(Number.isInteger).join(',')
    const topRow = () => (db.query('SELECT MAX(ROWID) top FROM messages').get() as { top: number | null }).top || 0
    const cursorOf = (c: unknown) => (typeof c === 'number' && Number.isInteger(c) && c >= 0 ? c : 0)

    return {
      close: () => db.close(),

      own() {
        if (!reader.own || Date.now() - reader.own.at > 10 * 60_000) reader.own = { at: Date.now(), v: ownAddresses(db, boxes, labels, reader.opts.ownAddresses) }
        return reader.own.v
      },

      accounts() {
        const own = this.own()
        const counts = new Map<number, number>()
        for (const r of db.query('SELECT mailbox, COUNT(*) n FROM messages WHERE IFNULL(deleted, 0) = 0 GROUP BY 1').all() as { mailbox: number; n: number }[]) counts.set(r.mailbox, r.n)
        const by = new Map<string, Omit<MailAccount, 'on'>>()
        for (const b of boxes.values()) {
          const a = by.get(b.account) || { id: b.account, address: null, addresses: [], kind: b.account === 'local' ? 'local' as const : b.scheme === 'ews' ? 'exchange' as const : 'imap' as const, messages: 0 }
          if (b.path[0] === '[Gmail]' || b.path[0] === '[Google Mail]') a.kind = 'gmail'
          a.messages = (a.messages || 0) + (skip.has(b.id) ? 0 : counts.get(b.id) || 0)
          by.set(b.account, a)
        }
        for (const a of by.values()) { a.addresses = own.byAccount.get(a.id) || []; a.address = a.addresses[0] || null }
        return [...by.values()].filter((a) => a.id !== 'local' || (a.messages || 0) > 0).sort((x, y) => (y.messages || 0) - (x.messages || 0))
      },

      top: () => topRow(),
      // Mail rebuilt its index: ROWIDs start again below where we were.
      behind: (c) => topRow() < cursorOf(c),

      after(c, limit) {
        const from = cursorOf(c)
        const raws = db.query(`${select('m.ROWID > ?1')} ORDER BY m.ROWID LIMIT ?2`).all(from, limit) as Raw[]
        // Rows that aren't messages we carry (junk, deleted) are stepped over: the cursor passes them too.
        const next = raws.length ? raws[raws.length - 1].id : Math.max(from, topRow())
        return { rows: rows(raws), next }
      },

      window(since, upTo) {
        return rows(db.query(`${select('m.ROWID <= ?1 AND (?2 IS NULL OR m.date_received >= ?2)')}`).all(cursorOf(upTo), since === null ? null : secs(since)) as Raw[])
      },

      thread(t, since, limit) {
        return rows(db.query(`${select('m.conversation_id = ?1 AND (?2 IS NULL OR m.date_received >= ?2)')} ORDER BY m.date_received DESC, m.ROWID DESC LIMIT ?3`)
          .all(Number(t), since === null ? null : secs(since), limit || -1) as Raw[]).reverse()
      },

      first(t) {
        const r = db.query(`${select('m.conversation_id = ?')} ORDER BY m.date_sent ASC, m.ROWID ASC LIMIT 1`).get(Number(t)) as Raw | null
        return r ? row(r) : null
      },

      recentThreads(since) {
        return (db.query('SELECT DISTINCT conversation_id conv FROM messages WHERE date_received >= ? AND IFNULL(deleted, 0) = 0').all(secs(since)) as { conv: number }[]).map((r) => String(r.conv))
      },

      states(threads) {
        const out = new Map<string, { unread: number; archived: boolean }>()
        const own = this.own().all
        const inboxes = new Set([...boxes.values()].filter((b) => b.role === 'inbox').map((b) => b.id))
        for (let i = 0; i < threads.length; i += 400) {
          const part = threads.slice(i, i + 400).map(Number).filter(Number.isFinite)
          if (!part.length) continue
          const rs = db.query(`SELECT m.ROWID id, m.conversation_id conv, m.read read, m.mailbox mbox, a.address sender FROM messages m LEFT JOIN addresses a ON a.ROWID = m.sender WHERE IFNULL(m.deleted, 0) = 0 AND m.conversation_id IN (${part.join(',')})`).all() as { id: number; conv: number; read: number; mbox: number; sender: string | null }[]
          const labelled = new Set<number>()
          if (labels && inboxes.size && rs.length) {
            for (const x of db.query(`SELECT message_id id FROM labels WHERE mailbox_id IN (${[...inboxes].join(',')}) AND message_id IN (${rs.map((r) => r.id).join(',')})`).all() as { id: number }[]) labelled.add(x.id)
          }
          for (const r of rs) {
            if (!boxes.has(r.mbox) || skip.has(r.mbox)) continue
            const s = out.get(String(r.conv)) || { unread: 0, archived: true }
            if (!r.read && !own.has((r.sender || '').toLowerCase())) s.unread++
            if (inboxes.has(r.mbox) || labelled.has(r.id)) s.archived = false
            out.set(String(r.conv), s)
          }
        }
        return out
      },

      recipients(rs) {
        const out = new Map<string, Recipient[]>()
        if (!rs.length) return out
        const type = (t: number): Recipient['type'] => (t === 1 ? 'cc' : t === 2 ? 'bcc' : 'to')
        for (const x of db.query(`SELECT r.message msg, r.type type, a.address address, a.comment name FROM recipients r JOIN addresses a ON a.ROWID = r.address WHERE r.message IN (${ids(rs)}) ORDER BY r.message, r.type, r.position`).all() as { msg: number; type: number; address: string; name: string }[]) {
          const k = String(x.msg)
          out.set(k, [...(out.get(k) || []), { address: x.address.toLowerCase(), name: x.name || '', type: type(x.type) }])
        }
        return out
      },

      attachments(rs) {
        const out = new Map<string, string[]>()
        if (!rs.length || !tables.has('attachments')) return out
        for (const x of db.query(`SELECT message msg, name FROM attachments WHERE message IN (${ids(rs)})`).all() as { msg: number; name: string | null }[]) {
          if (x.name) out.set(String(x.msg), [...(out.get(String(x.msg)) || []), x.name])
        }
        return out
      },

      content(r, maxChars): MailContent | null {
        const ref = r.ref as { rowid: number; mbox: number }
        const p = reader.emlxPath(ref.rowid, boxes.get(ref.mbox))
        const buf = p ? readHead(p) : null
        return buf ? parseMail(buf, { maxChars }) : null
      },
    }
  }

  // ── Files ───────────────────────────────────────────────────────────────
  private accountDataDirs(account: string): string[] {
    const hit = this.dataDirs.get(account)
    if (hit) return hit
    const out: string[] = []
    const walk = (d: string, depth: number) => {
      if (depth > 8) return
      let ents: import('node:fs').Dirent[]
      try { ents = readdirSync(d, { withFileTypes: true }) } catch { return }
      for (const e of ents) {
        if (!e.isDirectory()) continue
        if (e.name === 'Data') out.push(join(d, e.name))
        else if (e.name !== 'Attachments' && e.name !== 'Messages') walk(join(d, e.name), depth + 1)
      }
    }
    walk(this.accountRoot(account), 0)
    this.dataDirs.set(account, out)
    return out
  }
  private accountRoot(account: string) { return account === 'local' ? join(this.dir, 'Mailboxes') : join(this.dir, account) }

  // Its own mailbox's folder first, then the account's others (a Gmail message may sit in another label's folder).
  private emlxPath(rowid: number, b: Mbox | undefined): string | null {
    if (!b) return null
    const sub = shard(rowid)
    const names = [`${rowid}.emlx`, `${rowid}.partial.emlx`]
    const mine = join(this.accountRoot(b.account), ...b.path.map((p) => `${p}.mbox`))
    const dirs = this.accountDataDirs(b.account)
    const ordered = [...dirs.filter((d) => d.startsWith(mine + '/')), ...dirs.filter((d) => !d.startsWith(mine + '/'))]
    for (const d of ordered) for (const n of names) { const p = join(d, sub, 'Messages', n); if (existsSync(p)) return p }
    return null
  }
}

// The start of a message file: the words come first; a big attachment's tail isn't needed.
function readHead(p: string, max = 2 * 1024 * 1024): Uint8Array | null {
  try {
    const n = Math.min(statSync(p).size, max)
    const buf = new Uint8Array(n)
    const fd = openSync(p, 'r')
    try { readSync(fd, buf, 0, n, 0) } finally { closeSync(fd) }
    return buf
  } catch { return null }
}
