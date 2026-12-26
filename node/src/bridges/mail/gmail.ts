// The Gmail reader: for people who read Gmail in a browser, so there is no
// mail app on the machine to read from. The second approach (authorisation),
// after reading what is already on the device.
//
//   sign-in  OAuth for a desktop app: the person's browser opens Google's
//            consent page, Google sends them back to a one-off listener on
//            127.0.0.1, and we trade the code (with PKCE) for a refresh
//            token. Scope: gmail.readonly, nothing else. Several accounts.
//   sync     each account into a local cache (cache.sqlite), the same way a
//            mail app keeps its store: a full sync of the last year, then
//            Gmail's history for what changed since (new mail, read/unread,
//            archived, deleted). Words are cleaned on the way in (mime.ts);
//            the raw message is not kept. The bridge then reads the cache
//            like any other app's store.
//   secrets  refresh tokens in accounts.json, mode 0600, under the node's
//            home; access tokens only in memory. Neither is ever logged,
//            returned from a call, or put in an error message.
//
// Gmail's own judgement rides along: its categories (Promotions, Social,
// Updates, Forums) count as bulk marks, and Spam, Trash, Drafts and chats are
// left out.

import { Database } from 'bun:sqlite'
import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { writePrivate } from '../../paths'
import type { MailAccount } from '../types'
import { parseMail } from './mime'
import { redactSecrets } from '../../redact'
import { MailError, type MailContent, type MailReader, type MailRow, type MailSession, type Recipient } from './reader'

export const GMAIL_SCOPE = 'https://www.googleapis.com/auth/gmail.readonly'
const SKIP_LABELS = ['SPAM', 'TRASH', 'DRAFT', 'CHAT']
const CATEGORY_BULK = ['CATEGORY_PROMOTIONS', 'CATEGORY_SOCIAL', 'CATEGORY_UPDATES', 'CATEGORY_FORUMS']

export type GmailClient = { id: string; secret?: string }
export type GmailEndpoints = { auth: string; token: string; api: string; revoke: string }
export const GOOGLE: GmailEndpoints = { auth: 'https://accounts.google.com/o/oauth2/v2/auth', token: 'https://oauth2.googleapis.com/token', api: 'https://gmail.googleapis.com', revoke: 'https://oauth2.googleapis.com/revoke' }

// Waffles's own OAuth client (a "Desktop app" client: Google says its secret
// is not a secret for installed apps). From the environment until it is
// built in.
export function gmailClient(env = process.env): GmailClient | null {
  return env.WAFFLES_GMAIL_CLIENT_ID ? { id: env.WAFFLES_GMAIL_CLIENT_ID, ...(env.WAFFLES_GMAIL_CLIENT_SECRET ? { secret: env.WAFFLES_GMAIL_CLIENT_SECRET } : {}) } : null
}

// Google's endpoints, or a stand-in's (WAFFLES_GMAIL_BASE: tests and the check script against a fake).
export function gmailEndpoints(env = process.env): GmailEndpoints {
  const b = env.WAFFLES_GMAIL_BASE?.replace(/\/+$/, '')
  return b ? { auth: `${b}/auth`, token: `${b}/token`, api: b, revoke: `${b}/revoke` } : GOOGLE
}

export type GmailOptions = {
  home: string
  client: GmailClient | null
  endpoints?: Partial<GmailEndpoints>
  log?: (...a: unknown[]) => void
  fetch?: typeof fetch
  syncMs?: number // how often to ask Gmail what changed (default 60 s)
  days?: number // how far back a full sync goes (default 365; WAFFLES_MAIL_HISTORY_DAYS)
  concurrency?: number // messages fetched at once (default 5)
}

type Stored = { address: string; refresh: string; added: number; problem?: string | null }

const b64url = (b: Buffer) => b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
const fromB64url = (s: string) => Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64')

class HttpError extends Error {
  constructor(public status: number, message: string) { super(message) }
}

export class GmailReader implements MailReader {
  readonly id = 'gmail'
  readonly name = 'Gmail'
  readonly closedMessage = ''
  private stateDir: string // its own keys and cache (never another program's data, so not `dir`)
  private file: string
  private cachePath: string
  private ep: GmailEndpoints
  private log: (...a: unknown[]) => void
  private fetch: typeof fetch
  private tokens = new Map<string, { token: string; until: number }>() // in memory only
  private timer: ReturnType<typeof setInterval> | null = null
  private syncing: Promise<void> | null = null
  private db: Database | null = null
  progress: { done: number; total: number } | null = null

  constructor(private opts: GmailOptions) {
    this.stateDir = join(opts.home, 'bridges', 'email-gmail')
    this.file = join(this.stateDir, 'accounts.json')
    this.cachePath = join(this.stateDir, 'cache.sqlite')
    this.ep = { ...gmailEndpoints(), ...(opts.endpoints || {}) }
    this.log = opts.log || (() => {})
    this.fetch = opts.fetch || fetch
  }

  // ── Credentials (never logged, never returned) ──────────────────────────
  private stored(): Stored[] {
    try { const v = JSON.parse(readFileSync(this.file, 'utf8')); return Array.isArray(v?.accounts) ? v.accounts : [] } catch { return [] }
  }
  private store(list: Stored[]) {
    mkdirSync(this.stateDir, { recursive: true, mode: 0o700 })
    writePrivate(this.file, JSON.stringify({ accounts: list }))
  }
  // The accounts, without their secrets.
  list(): { address: string; added: number; problem: string | null }[] {
    return this.stored().map((a) => ({ address: a.address, added: a.added, problem: a.problem ?? null }))
  }

  // ── The cache ───────────────────────────────────────────────────────────
  private cache(): Database {
    if (this.db) return this.db
    mkdirSync(this.stateDir, { recursive: true, mode: 0o700 })
    const fresh = !existsSync(this.cachePath)
    const db = new Database(this.cachePath, { create: true })
    if (fresh) try { chmodSync(this.cachePath, 0o600) } catch {}
    db.exec('PRAGMA journal_mode = WAL')
    db.exec(`
      CREATE TABLE IF NOT EXISTS messages (n INTEGER PRIMARY KEY AUTOINCREMENT, account TEXT NOT NULL, gid TEXT NOT NULL, thread TEXT NOT NULL, ts INTEGER NOT NULL,
        labels TEXT NOT NULL, sender TEXT NOT NULL, sender_name TEXT NOT NULL, subject TEXT NOT NULL, snippet TEXT, message_id TEXT, text TEXT, attachments TEXT,
        bulk TEXT, recipients TEXT, unsub INTEGER NOT NULL DEFAULT 0, list INTEGER NOT NULL DEFAULT 0, deleted INTEGER NOT NULL DEFAULT 0, UNIQUE (account, gid));
      CREATE INDEX IF NOT EXISTS messages_thread ON messages (account, thread);
      CREATE INDEX IF NOT EXISTS messages_ts ON messages (ts);
      CREATE TABLE IF NOT EXISTS sync (account TEXT PRIMARY KEY, history TEXT, at INTEGER);
    `)
    return (this.db = db)
  }

  // ── Reader ──────────────────────────────────────────────────────────────
  available() { return this.stored().length > 0 && !!this.opts.client }
  stamp() {
    try { const a = statSync(this.cachePath), b = existsSync(`${this.cachePath}-wal`) ? statSync(`${this.cachePath}-wal`) : null; return `${a.mtimeMs}:${a.size}|${b ? `${b.mtimeMs}:${b.size}` : '-'}` } catch { return '-' }
  }
  appRunning() { return null }

  open(): MailSession {
    if (!this.opts.client) throw new MailError('gmail_not_configured', "Gmail sign-in isn't set up in this copy of Waffles yet.")
    if (!this.stored().length) throw new MailError('gmail_no_accounts', 'No Gmail account is connected. Add one from the + menu.')
    const db = this.cache()
    const accounts = this.stored()
    const skip = (labels: string) => SKIP_LABELS.some((l) => labels.includes(`"${l}"`))
    type R = { n: number; account: string; gid: string; thread: string; ts: number; labels: string; sender: string; sender_name: string; subject: string; snippet: string | null; message_id: string | null; text: string | null; attachments: string | null; bulk: string | null; recipients: string | null; unsub: number; list: number }
    const row = (r: R): MailRow => {
      const labels: string[] = JSON.parse(r.labels)
      return {
        id: String(r.n), thread: `${r.account}:${r.thread}`, account: `gmail:${r.account}`, ts: r.ts, read: !labels.includes('UNREAD'), sender: r.sender, senderName: r.sender_name, subject: r.subject.replace(/^\s*((re|fwd?)\s*:\s*)+/i, ''),
        ...(r.snippet ? { summary: r.snippet } : {}), unsub: !!r.unsub, list: !!r.list, auto: labels.some((l) => CATEGORY_BULK.includes(l)), ref: r,
      }
    }
    const rows = (rs: R[]) => rs.filter((r) => !skip(r.labels)).map(row)
    const split = (t: string) => { const i = t.lastIndexOf(':'); return [t.slice(0, i), t.slice(i + 1)] as const }
    const sentBy = () => {
      const byAccount = new Map<string, string[]>()
      const all = new Set<string>()
      for (const a of accounts) {
        const counts = db.query(`SELECT sender s, COUNT(*) n FROM messages WHERE account = ? AND labels LIKE '%"SENT"%' AND deleted = 0 GROUP BY 1 ORDER BY 2 DESC`).all(a.address) as { s: string; n: number }[]
        const mine = [a.address, ...counts.filter((c) => c.n >= 2 && c.s !== a.address).map((c) => c.s)]
        byAccount.set(`gmail:${a.address}`, mine)
        for (const x of mine) all.add(x)
      }
      return { all, byAccount }
    }
    let own: ReturnType<typeof sentBy> | null = null
    const cur = (c: unknown) => (typeof c === 'number' && c >= 0 ? c : 0)
    const top = () => (db.query('SELECT MAX(n) n FROM messages').get() as { n: number | null }).n || 0
    return {
      close() {},
      own: () => (own ||= sentBy()),
      accounts: () => accounts.map((a) => ({ id: `gmail:${a.address}`, address: a.address, addresses: [a.address], kind: 'gmail' as const, messages: (db.query('SELECT COUNT(*) n FROM messages WHERE account = ? AND deleted = 0').get(a.address) as { n: number }).n })),
      top,
      behind: (c) => top() < cur(c),
      after(c, limit) {
        const rs = db.query('SELECT * FROM messages WHERE n > ? AND deleted = 0 ORDER BY n LIMIT ?').all(cur(c), limit) as R[]
        const last = (db.query('SELECT MAX(n) n FROM (SELECT n FROM messages WHERE n > ? ORDER BY n LIMIT ?)').get(cur(c), limit) as { n: number | null }).n
        return { rows: rows(rs), next: last ?? cur(c) }
      },
      window: (since, upTo) => rows(db.query('SELECT * FROM messages WHERE n <= ? AND deleted = 0 AND (? IS NULL OR ts >= ?)').all(cur(upTo), since, since) as R[]),
      thread(t, since, limit) {
        const [account, thread] = split(t)
        const rs = db.query('SELECT * FROM messages WHERE account = ? AND thread = ? AND deleted = 0 AND (? IS NULL OR ts >= ?) ORDER BY ts DESC, n DESC LIMIT ?').all(account, thread, since, since, limit || -1) as R[]
        return rows(rs).reverse()
      },
      first(t) {
        const [account, thread] = split(t)
        const r = db.query('SELECT * FROM messages WHERE account = ? AND thread = ? ORDER BY ts ASC, n ASC LIMIT 1').get(account, thread) as R | null
        return r ? row(r) : null
      },
      recentThreads: (since) => (db.query('SELECT DISTINCT account, thread FROM messages WHERE ts >= ? AND deleted = 0').all(since) as { account: string; thread: string }[]).map((r) => `${r.account}:${r.thread}`),
      states(threads) {
        const out = new Map<string, { unread: number; archived: boolean }>()
        const mine = this.own().all
        for (const t of threads) {
          const [account, thread] = split(t)
          const rs = db.query('SELECT labels, sender FROM messages WHERE account = ? AND thread = ? AND deleted = 0').all(account, thread) as { labels: string; sender: string }[]
          const live = rs.filter((r) => !skip(r.labels))
          if (!live.length) continue
          out.set(t, { unread: live.filter((r) => r.labels.includes('"UNREAD"') && !mine.has(r.sender)).length, archived: !live.some((r) => r.labels.includes('"INBOX"')) })
        }
        return out
      },
      recipients: (rs) => new Map(rs.map((r) => [r.id, JSON.parse((r.ref as R).recipients || '[]') as Recipient[]])),
      attachments: (rs) => new Map(rs.map((r) => [r.id, JSON.parse((r.ref as R).attachments || '[]') as string[]])),
      content(r): MailContent | null {
        const x = r.ref as R
        return x.text === null ? null : { messageId: x.message_id, text: x.text, attachments: JSON.parse(x.attachments || '[]'), bulk: x.bulk }
      },
    }
  }

  // ── Talking to Google ───────────────────────────────────────────────────
  private async post(url: string, form: Record<string, string>) {
    const r = await this.fetch(url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form).toString() })
    const body = await r.json().catch(() => ({})) as any
    // Only Google's error code, never the body: it may carry a token.
    if (!r.ok) throw new HttpError(r.status, String(body?.error || `HTTP ${r.status}`))
    return body
  }
  private async token(address: string): Promise<string> {
    const hit = this.tokens.get(address)
    if (hit && hit.until > Date.now() + 60_000) return hit.token
    const a = this.stored().find((x) => x.address === address)
    if (!a || !this.opts.client) throw new MailError('gmail_no_accounts', 'That Gmail account is not connected.')
    try {
      const t = await this.post(this.ep.token, { grant_type: 'refresh_token', refresh_token: a.refresh, client_id: this.opts.client.id, ...(this.opts.client.secret ? { client_secret: this.opts.client.secret } : {}) })
      this.tokens.set(address, { token: t.access_token, until: Date.now() + (Number(t.expires_in) || 3600) * 1000 })
      if (a.problem) this.setProblem(address, null)
      return t.access_token
    } catch (e) {
      if (e instanceof HttpError && (e.message === 'invalid_grant' || e.status === 400 || e.status === 401)) {
        this.setProblem(address, 'Gmail asked to be connected again (access was removed or expired). Connect it again from the + menu.')
        throw new MailError('gmail_reconnect', `${address}: connect Gmail again.`)
      }
      throw e
    }
  }
  private setProblem(address: string, problem: string | null) {
    this.store(this.stored().map((a) => (a.address === address ? { ...a, problem } : a)))
  }
  private async api(address: string, path: string, query: Record<string, string | string[]> = {}): Promise<any> {
    const u = new URL(`${this.ep.api}/gmail/v1/users/me/${path}`)
    for (const [k, v] of Object.entries(query)) for (const x of Array.isArray(v) ? v : [v]) u.searchParams.append(k, x)
    for (let attempt = 0; ; attempt++) {
      const r = await this.fetch(u, { headers: { authorization: `Bearer ${await this.token(address)}` } })
      if (r.ok) return r.json()
      if (r.status === 401 && attempt === 0) { this.tokens.delete(address); continue }
      if ((r.status === 429 || r.status >= 500) && attempt < 3) { await Bun.sleep(500 * 2 ** attempt); continue }
      throw new HttpError(r.status, `Gmail answered ${r.status} for ${path.split('/')[0]}`)
    }
  }

  // ── Adding an account ───────────────────────────────────────────────────
  // Starts a one-off listener and returns the consent page's address for the
  // person's browser; `done` settles when they have said yes (or no).
  async connect(o: { hint?: string; timeoutMs?: number } = {}): Promise<{ url: string; done: Promise<{ address: string }> }> {
    const client = this.opts.client
    if (!client) throw new MailError('gmail_not_configured', "Gmail sign-in isn't set up in this copy of Waffles yet.")
    const verifier = b64url(randomBytes(48))
    const state = b64url(randomBytes(18))
    let settle!: (v: { address: string } | Error) => void
    const result = new Promise<{ address: string } | Error>((res) => { settle = res })
    const page = (msg: string) => new Response(`<!doctype html><meta charset="utf-8"><title>Waffles</title><body style="font:15px -apple-system,system-ui,sans-serif;padding:40px">${msg}</body>`, { headers: { 'content-type': 'text/html; charset=utf-8' } })
    const server = Bun.serve({
      hostname: '127.0.0.1', port: 0,
      fetch: async (req) => {
        const u = new URL(req.url)
        if (u.pathname !== '/') return new Response('', { status: 404 })
        if (u.searchParams.get('state') !== state) return page('This sign-in link is out of date. Start again from Waffles.')
        const code = u.searchParams.get('code')
        if (!code) { settle(new MailError('gmail_declined', 'Gmail was not connected.')); return page('Gmail was not connected. You can close this tab.') }
        try {
          const t = await this.post(this.ep.token, { grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: `http://127.0.0.1:${server.port}`, client_id: client.id, ...(client.secret ? { client_secret: client.secret } : {}) })
          if (!t.refresh_token) throw new MailError('gmail_no_refresh', 'Google did not give Waffles lasting access. Try again.')
          const p = await (await this.fetch(`${this.ep.api}/gmail/v1/users/me/profile`, { headers: { authorization: `Bearer ${t.access_token}` } })).json() as { emailAddress?: string }
          const address = String(p.emailAddress || '').toLowerCase()
          if (!address) throw new MailError('gmail_no_profile', 'Google did not say which account this is. Try again.')
          this.store([...this.stored().filter((a) => a.address !== address), { address, refresh: t.refresh_token, added: Date.now() }])
          this.tokens.set(address, { token: t.access_token, until: Date.now() + (Number(t.expires_in) || 3600) * 1000 })
          settle({ address })
          void this.sync()
          return page(`Gmail (${address}) is connected to Waffles. You can close this tab.`)
        } catch (e) {
          settle(e instanceof MailError ? e : new MailError('gmail_connect_failed', 'Connecting Gmail failed. Try again.'))
          return page('Connecting Gmail failed. Go back to Waffles and try again.')
        }
      },
    })
    const timer = setTimeout(() => settle(new MailError('gmail_timeout', 'Gmail sign-in timed out. Start again.')), o.timeoutMs ?? 10 * 60_000)
    const done = result.then((v) => { clearTimeout(timer); setTimeout(() => server.stop(true), 200); if (v instanceof Error) throw v; return v })
    const url = new URL(this.ep.auth)
    const q = { client_id: client.id, redirect_uri: `http://127.0.0.1:${server.port}`, response_type: 'code', scope: GMAIL_SCOPE, code_challenge: b64url(createHash('sha256').update(verifier).digest()), code_challenge_method: 'S256', state, access_type: 'offline', prompt: 'consent', ...(o.hint ? { login_hint: o.hint } : {}) }
    for (const [k, v] of Object.entries(q)) url.searchParams.set(k, v)
    return { url: url.toString(), done }
  }

  // Forget an account: its token (also revoked at Google, best effort) and its cached mail.
  async disconnect(address: string) {
    const a = this.stored().find((x) => x.address === address.toLowerCase())
    if (!a) return
    this.store(this.stored().filter((x) => x.address !== a.address))
    this.tokens.delete(a.address)
    const db = this.cache()
    db.query('DELETE FROM messages WHERE account = ?').run(a.address)
    db.query('DELETE FROM sync WHERE account = ?').run(a.address)
    try { await this.post(this.ep.revoke, { token: a.refresh }) } catch {}
  }
  // Everything gone (email switched off).
  forgetAll() {
    this.stopSync()
    this.db?.close(); this.db = null
    this.tokens.clear()
    rmSync(this.stateDir, { recursive: true, force: true })
  }

  // ── Sync ────────────────────────────────────────────────────────────────
  start() {
    if (this.timer || !this.opts.client) return
    this.timer = setInterval(() => void this.sync(), this.opts.syncMs ?? 60_000)
    ;(this.timer as { unref?: () => void }).unref?.()
    void this.sync()
  }
  private stopSync() { if (this.timer) clearInterval(this.timer); this.timer = null }
  // Stopped: the cache is closed too (cache() opens it again if needed), so nothing in the folder is held
  // open: on Windows a file left open can't be removed or replaced.
  async stop() { this.stopSync(); await this.syncing?.catch(() => {}); this.db?.close(); this.db = null }

  sync(): Promise<void> {
    if (this.syncing) return this.syncing
    this.syncing = (async () => {
      for (const a of this.stored()) {
        try { await this.syncAccount(a.address) } catch (e) { this.log(`gmail: ${a.address.replace(/^[^@]*/, '…')}: ${(e as Error).message}`) }
      }
    })().finally(() => { this.syncing = null })
    return this.syncing
  }

  private async syncAccount(address: string) {
    const db = this.cache()
    const st = db.query('SELECT history FROM sync WHERE account = ?').get(address) as { history: string | null } | null
    if (st?.history) {
      try { return await this.partial(address, st.history) } catch (e) {
        if (!(e instanceof HttpError && e.status === 404)) throw e
        this.log('gmail: history too old; syncing again in full')
      }
    }
    await this.full(address)
  }

  private async full(address: string) {
    const db = this.cache()
    const profile = await this.api(address, 'profile')
    const days = this.opts.days ?? (process.env.WAFFLES_MAIL_HISTORY_DAYS ? Number(process.env.WAFFLES_MAIL_HISTORY_DAYS) : 365)
    const q = `${days > 0 ? `after:${Math.floor((Date.now() - days * 86400_000) / 1000)} ` : ''}-in:chats`
    const ids: string[] = []
    let page: string | undefined
    do {
      const r = await this.api(address, 'messages', { q, maxResults: '500', ...(page ? { pageToken: page } : {}) })
      for (const m of r.messages || []) ids.push(m.id)
      page = r.nextPageToken
    } while (page)
    const have = new Set((db.query('SELECT gid FROM messages WHERE account = ?').all(address) as { gid: string }[]).map((r) => r.gid))
    const todo = ids.filter((id) => !have.has(id))
    this.progress = { done: 0, total: todo.length }
    await this.fetchAll(address, todo)
    this.progress = null
    db.query('INSERT INTO sync (account, history, at) VALUES (?, ?, ?) ON CONFLICT(account) DO UPDATE SET history = excluded.history, at = excluded.at').run(address, String(profile.historyId), Date.now())
    this.log(`gmail: full sync: ${todo.length} messages`)
  }

  private async partial(address: string, from: string) {
    const db = this.cache()
    const added = new Set<string>(), changed = new Set<string>(), gone = new Set<string>()
    let page: string | undefined, latest = from
    do {
      const r = await this.api(address, 'history', { startHistoryId: from, historyTypes: ['messageAdded', 'messageDeleted', 'labelAdded', 'labelRemoved'], maxResults: '500', ...(page ? { pageToken: page } : {}) })
      for (const h of r.history || []) {
        for (const x of h.messagesAdded || []) added.add(x.message.id)
        for (const x of h.messagesDeleted || []) gone.add(x.message.id)
        for (const x of [...(h.labelsAdded || []), ...(h.labelsRemoved || [])]) changed.add(x.message.id)
      }
      if (r.historyId) latest = String(r.historyId)
      page = r.nextPageToken
    } while (page)
    const have = (id: string) => !!db.query('SELECT 1 FROM messages WHERE account = ? AND gid = ?').get(address, id)
    await this.fetchAll(address, [...added].filter((id) => !gone.has(id) && !have(id)))
    for (const id of changed) {
      if (gone.has(id) || !have(id)) continue
      try {
        const m = await this.api(address, `messages/${id}`, { format: 'minimal' })
        db.query('UPDATE messages SET labels = ? WHERE account = ? AND gid = ?').run(JSON.stringify(m.labelIds || []), address, id)
      } catch (e) { if (e instanceof HttpError && e.status === 404) gone.add(id); else throw e }
    }
    for (const id of gone) db.query('UPDATE messages SET deleted = 1 WHERE account = ? AND gid = ?').run(address, id)
    db.query('UPDATE sync SET history = ?, at = ? WHERE account = ?').run(latest, Date.now(), address)
  }

  // Each message once, raw, cleaned into the cache; a few at a time.
  private async fetchAll(address: string, ids: string[]) {
    const db = this.cache()
    const put = db.query(`INSERT OR IGNORE INTO messages (account, gid, thread, ts, labels, sender, sender_name, subject, snippet, message_id, text, attachments, bulk, recipients, unsub, list)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    let i = 0
    const work = async () => {
      while (i < ids.length) {
        const id = ids[i++]
        let m: any
        try { m = await this.api(address, `messages/${id}`, { format: 'raw' }) } catch (e) { if (e instanceof HttpError && e.status === 404) continue; throw e }
        const labels: string[] = m.labelIds || []
        if (labels.some((l) => SKIP_LABELS.includes(l))) { if (this.progress) this.progress.done++; continue }
        const p = parseMail(new Uint8Array(fromB64url(m.raw || '')), { maxChars: 8000 })
        const rcpts: Recipient[] = [...p.to.map((a) => ({ ...a, type: 'to' as const })), ...p.cc.map((a) => ({ ...a, type: 'cc' as const }))]
        // The cache keeps words, never a token someone mailed (../../redact.ts).
        const r = redactSecrets
        put.run(address, m.id, m.threadId, Number(m.internalDate) || p.date || Date.now(), JSON.stringify(labels), p.from?.address || '', r(p.from?.name || ''), r(p.subject), r(m.snippet || null),
          p.messageId, r(p.text), r(JSON.stringify(p.attachments)), p.bulk, r(JSON.stringify(rcpts)), p.headers.has('list-unsubscribe') ? 1 : 0, p.headers.has('list-id') ? 1 : 0)
        if (this.progress) this.progress.done++
      }
    }
    await Promise.all(Array.from({ length: Math.max(1, this.opts.concurrency ?? 5) }, work))
  }
}
