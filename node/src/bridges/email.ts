// Email: the person's mail, from the mail apps already on this machine.
// Read-only, on-device, several accounts at once.
//
// This bridge is about email in general; each app's store is a reader
// (./mail/reader.ts): Apple Mail first (./mail/apple-mail.ts). The bridge
// asks the readers for rows and does the rest:
//
//   which threads come in  only conversations with people (./mail/classify.ts):
//            newsletters, notifications and receipts stay in the mail app
//   threads as chats  on network 'email'. One other person: a 'dm'; more:
//            a 'group'. The title is the subject. People are `em:<address>`,
//            one person across accounts and apps.
//   words    from the reader (./mail/mime.ts for apps that keep raw mail):
//            cleaned, quoted replies and signatures cut, attachments as names
//   ids      stable across restarts, index rebuilds and apps: a message is
//            `em:<hash of its Message-ID>`, a thread `em:t<hash of its first
//            message's>`. So the same mail seen by two apps is one chat.
//   import   bounded and resumable: per reader a cursor and a queue of
//            threads in bridges/email-local/state.json, a batch at a time,
//            nothing read until the node is signed in, nothing skipped
//   state    the app's own unread and archived, mirrored
//
// Never switches itself on: work mail is the person's to bring in.

import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { writePrivate } from '../paths'
import { AppleMailReader } from './mail/apple-mail'
import { classifyThread, type MessageSignals } from './mail/classify'
import { MailError, type Cursor, type MailContent, type MailReader, type MailRow, type MailSession } from './mail/reader'
import type { Bridge, BridgeBatch, BridgedChatState, BridgedMessage, BridgedPerson, BridgeStatus, MailAccount } from './types'

export const HISTORY_DAYS = 365
const EM = 'em:'
const hash = (s: string, n = 20) => createHash('sha1').update(s).digest('hex').slice(0, n)
const msgId = (mid: string | null, reader: string, account: string, row: string) => (mid ? `${EM}${hash(mid.toLowerCase())}` : `${EM}r${hash(`${reader}:${account}:${row}`, 16)}`)
const RE = /^\s*((re|fwd?|aw|wg|tr|sv|vs)\s*(\[\d+\])?\s*:\s*)+/i

type Bounds = { days: number; perThread: number; threads: number }
type ImportState = { kind: 'first' | 'reimport'; since: number | null; perThread: number; queue: string[]; done: number; total: number; threads: number; startedAt: number }
type ReaderState = { cursor?: Cursor; import?: ImportState | null; imported?: { at: number; messages: number; chats: number; kind: string } }
type State = {
  enabled?: boolean
  off?: string[] // accounts switched off
  readers?: Record<string, ReaderState>
  pending?: Bounds | null // a reimport asked for and not yet planned
  bounds?: Bounds
}

export type EmailOptions = {
  home: string
  log?: (...a: unknown[]) => void
  readers?: MailReader[] // default: Apple Mail, with the three options below
  dataDir?: string // Apple Mail's V10 folder (tests: a fixture)
  ownAddresses?: string[] // the owner's addresses, beside those the readers find
  appRunning?: () => boolean | null // tests
  pollMs?: number
  historyDays?: number // 0: no limit (YAP_MAIL_HISTORY_DAYS)
  historyPerThread?: number // most recent messages of each thread (default 50; YAP_MAIL_HISTORY_PER_THREAD)
  historyThreads?: number // the most recent threads only (default: all; YAP_MAIL_HISTORY_THREADS)
  batch?: number // messages per batch handed over (default 200: each can be a file read)
  yieldMs?: number
  refreshDays?: number // threads this recent have their unread/archived state kept in step (default 14)
  maxChars?: number // words kept from one message (default 8000)
  // Why this process may not read other apps' data (mac.ts: on a Mac only
  // yapping.app's node does). Apple Mail is not read while set; readers that
  // fetch from the network (Gmail) are not other apps' data and still work.
  blocked?: { code: string; message: string } | null
}

export class EmailBridge implements Bridge {
  readonly network = 'email' as const
  readonly readers: MailReader[]
  private dir: string
  private stateFile: string
  private log: (...a: unknown[]) => void
  private st: BridgeStatus
  private state: State
  private batchFns = new Set<(b: BridgeBatch) => boolean | void>()
  private msgFns = new Set<(m: BridgedMessage) => void>()
  private statusFns = new Set<(s: BridgeStatus) => void>()
  private timer: ReturnType<typeof setInterval> | null = null
  private running: Promise<number> | null = null
  private again = false
  private stopped = false
  private retry = false
  private lastStamp = ''
  private lastLook = 0
  private statusAt = 0
  // By `<reader>\t<thread>`: its chat id, and what it turned out to be.
  private keys = new Map<string, string>()
  private kinds = new Map<string, 'conversation' | 'bulk'>()
  private known = new Map<string, string>() // chat id → unread|archived last handed over

  constructor(private opts: EmailOptions) {
    this.readers = opts.readers || [new AppleMailReader({ dataDir: opts.dataDir, ownAddresses: opts.ownAddresses, appRunning: opts.appRunning, blocked: opts.blocked })]
    // The folder keeps the first bridge's name: state written there before stays valid.
    this.dir = join(opts.home, 'bridges', 'email-local')
    this.stateFile = join(this.dir, 'state.json')
    this.log = opts.log || (() => {})
    this.state = this.readState()
    this.st = { network: 'email', mode: 'local', readOnly: true, status: this.state.enabled ? 'linked' : 'unlinked', account: null, accountName: null, connected: false, importing: this.progress() }
  }

  // Apple Mail's folder, for the relationships code (it reads that index directly).
  // Only where this process may read it (available() is false on a Mac for a node that isn't yapping.app's).
  get mailDir(): string | undefined { const r = this.readers.find((r) => r.id === 'apple-mail'); return r?.available() ? r.dir : undefined }

  // ── State ───────────────────────────────────────────────────────────────
  private readState(): State {
    let raw = ''
    try { raw = readFileSync(this.stateFile, 'utf8') } catch { return {} }
    try {
      const st = JSON.parse(raw)
      if (st && typeof st === 'object' && !Array.isArray(st)) {
        for (const rs of Object.values((st.readers || {}) as Record<string, ReaderState>)) {
          if (rs?.import && !(Array.isArray(rs.import.queue) && rs.import.queue.every((x) => typeof x === 'string'))) delete rs.import
        }
        return st
      }
    } catch {}
    this.log('email: state.json was unreadable; starting from a fresh import')
    return /"enabled"\s*:\s*true/.test(raw) ? { enabled: true } : {}
  }
  private saveState(patch: State) {
    this.state = { ...this.state, ...patch }
    mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    const tmp = `${this.stateFile}.tmp`
    writePrivate(tmp, JSON.stringify(this.state))
    renameSync(tmp, this.stateFile)
  }
  private rs(r: MailReader): ReaderState { return this.state.readers?.[r.id] || {} }
  private saveReader(r: MailReader, patch: ReaderState) {
    this.saveState({ readers: { ...(this.state.readers || {}), [r.id]: { ...this.rs(r), ...patch } } })
  }
  private progress() {
    const ims = [...Object.values(this.state.readers || {}).map((x) => x.import), ...this.readers.map((r) => r.progress)].filter(Boolean) as { done: number; total: number }[]
    if (!ims.length) return null
    const total = ims.reduce((a, i) => a + i.total, 0)
    return { done: Math.min(total, ims.reduce((a, i) => a + i.done, 0)), total }
  }
  private imported() {
    const all = Object.values(this.state.readers || {}).map((x) => x.imported).filter(Boolean) as NonNullable<ReaderState['imported']>[]
    if (!all.length || this.progress()) return null
    return { at: Math.max(...all.map((x) => x.at)), messages: all.reduce((a, x) => a + x.messages, 0), chats: all.reduce((a, x) => a + x.chats, 0), kind: all[all.length - 1].kind }
  }

  // ── Status ──────────────────────────────────────────────────────────────
  current(): BridgeStatus {
    const imported = this.imported()
    return { ...this.st, available: this.readers.some((r) => r.available()), problem: this.st.error?.code ?? null, import: this.st.importing ?? null, ...(imported ? { imported } : {}) }
  }
  async status() { return this.current() }
  private setStatus(patch: Partial<BridgeStatus>, force = false) {
    const prev = this.st
    const next: BridgeStatus = { ...prev, ...patch }
    if (next.status !== 'unlinked') delete next.reason
    this.st = next
    const progressed = !!next.importing && next.importing.done !== prev.importing?.done && Date.now() - this.statusAt > 500
    const changed = force || progressed || prev.status !== next.status || prev.connected !== next.connected || prev.account !== next.account
      || !!prev.importing !== !!next.importing || (prev.stalled?.code || '') !== (next.stalled?.code || '') || (prev.error?.code || '') !== (next.error?.code || '')
    if (!changed) return
    this.statusAt = Date.now()
    const out = this.current()
    for (const fn of this.statusFns) try { fn(out) } catch (e) { this.log('email status listener:', e) }
  }
  onStatus(fn: (s: BridgeStatus) => void) { this.statusFns.add(fn); return () => { this.statusFns.delete(fn) } }
  onMessage(fn: (m: BridgedMessage) => void) { this.msgFns.add(fn); return () => { this.msgFns.delete(fn) } }
  onBatch(fn: (b: BridgeBatch) => boolean | void) { this.batchFns.add(fn); return () => { this.batchFns.delete(fn) } }

  private deliver(b: BridgeBatch): boolean {
    b.ownsUnread = true
    for (const fn of this.batchFns) {
      try { if (fn(b) === false) return false } catch (e) { this.log('email batch listener:', (e as Error).message); return false }
    }
    for (const m of b.messages) for (const fn of this.msgFns) try { fn(m) } catch {}
    return true
  }
  private holdBack() {
    this.retry = true
    if (!this.st.waiting) this.setStatus({ waiting: 'The node is not taking messages yet.' })
  }

  // ── Readers ─────────────────────────────────────────────────────────────
  // Every reader whose app is on this machine, opened; then closed, whatever happens.
  private withSessions<T>(fn: (open: [MailReader, MailSession][]) => T): T {
    const open: [MailReader, MailSession][] = []
    let err: unknown = null
    for (const r of this.readers) {
      if (!r.available() && this.readers.length > 1) continue
      try { open.push([r, r.open()]) } catch (e) { err ||= e }
    }
    try {
      if (!open.length) {
        // Nothing to read: say why, in the first reader's words (Apple Mail's "needs the app", say).
        for (const r of this.readers) { if (err) break; try { r.open().close() } catch (e) { err = e } }
        throw err || new MailError('mail_not_set_up', 'No mail was found on this machine.')
      }
      return fn(open)
    } finally { for (const [, s] of open) try { s.close() } catch {} }
  }
  private on(row: MailRow) { return !(this.state.off || []).includes(row.account) }
  private tk(r: MailReader, thread: string) { return `${r.id}\t${thread}` }

  accounts(): MailAccount[] {
    return this.withSessions((open) => open.flatMap(([, s]) => s.accounts().map((a) => ({ ...a, on: !(this.state.off || []).includes(a.id) }))))
  }

  // ── Threads ─────────────────────────────────────────────────────────────
  private signals(row: MailRow, own: Set<string>, bulkHeader: string | null = null): MessageSignals {
    return { fromMe: own.has(row.sender), sender: row.sender, unsubscribe: row.unsub, list: row.list, automated: row.auto, bulkHeader }
  }

  // The chat id: from the thread's first message ever, so it survives a restart, a rebuilt index, and a second app.
  private chatKey(r: MailReader, s: MailSession, thread: string, fallback: MailRow): string {
    const k = this.tk(r, thread)
    const hit = this.keys.get(k)
    if (hit) return hit
    const first = s.first(thread) || fallback
    const mid = s.content(first, 1)?.messageId
    const key = `${EM}t${hash(mid ? mid.toLowerCase() : `${r.id}:${first.account}:${first.id}`, 16)}`
    this.keys.set(k, key)
    return key
  }

  // A thread's rows as Waffles messages if it is a conversation; null if it is bulk.
  private toThread(r: MailReader, s: MailSession, thread: string, rows: MailRow[], fresh: Set<string>): BridgedMessage[] | null {
    rows = rows.filter((x) => this.on(x))
    if (!rows.length) return null
    const own = s.own().all
    const max = this.opts.maxChars ?? 8000
    const parsed = new Map<string, MailContent | null>()
    const content = (x: MailRow) => { if (!parsed.has(x.id)) parsed.set(x.id, s.content(x, max)); return parsed.get(x.id)! }
    const k = this.tk(r, thread)
    // A thread known to be a conversation stays one (a new automated reply in
    // it doesn't undo that). Otherwise: the index first, then the headers when
    // they could tip it.
    if (this.kinds.get(k) !== 'conversation') {
      let verdict = classifyThread(rows.map((x) => this.signals(x, own)))
      if (verdict.kind === 'conversation' && !rows.some((x) => own.has(x.sender))) {
        verdict = classifyThread(rows.map((x) => this.signals(x, own, content(x)?.bulk ?? null)))
      }
      this.kinds.set(k, verdict.kind)
      if (verdict.kind === 'bulk') return null
    }

    const rcpts = s.recipients(rows)
    const files = s.attachments(rows)
    const names = new Map<string, string>()
    const nameOf = (addr: string, n?: string | null) => { if (n && n.trim() && !names.has(addr)) names.set(addr, n.trim().replace(/^"|"$/g, '')) }
    const people = new Set<string>()
    for (const x of rows) {
      if (x.sender) { nameOf(x.sender, x.senderName); if (!own.has(x.sender)) people.add(x.sender) }
      for (const p of rcpts.get(x.id) || []) { nameOf(p.address, p.name); if (!own.has(p.address) && p.type !== 'bcc') people.add(p.address) }
    }
    const person = (addr: string): BridgedPerson => ({ id: `${EM}${addr}`, name: names.get(addr) || addr, handle: addr })
    const members = [...people].slice(0, 100).map(person)
    const first = rows[0]
    const accountAddr = s.own().byAccount.get(first.account)?.[0]
    const subject = (rows.map((x) => x.subject).filter((t) => t && t.trim()).pop() || '').replace(RE, '').trim()
    const chat = { id: this.chatKey(r, s, thread, first), kind: (members.length === 1 ? 'dm' : 'group') as 'dm' | 'group', title: subject || (members.length === 1 ? members[0].name : '(no subject)'), members, ...(accountAddr ? { account: accountAddr } : {}) }
    const out: BridgedMessage[] = []
    const seen = new Set<string>()
    const recentEnough = Date.now() - 2 * 86400_000
    for (const x of rows) {
      const c = content(x)
      const fromMe = own.has(x.sender)
      const id = msgId(c?.messageId ?? null, r.id, x.account, x.id)
      if (seen.has(id)) continue // the same message in two of the owner's accounts
      seen.add(id)
      const ts = x.ts || Date.now()
      const attached = [...new Set([...(files.get(x.id) || []), ...(c?.attachments || [])])]
      let text = c ? c.text : (x.summary || '').trim()
      if (!c && !text) text = "(This email hasn't been downloaded to this machine yet.)"
      if (attached.length) text = `${text}${text ? '\n\n' : ''}[Attached: ${attached.join(', ')}]`
      out.push({
        network: 'email',
        chat,
        id,
        from: fromMe ? '' : `${EM}${x.sender}`,
        fromMe,
        ...(fromMe ? {} : { sender: person(x.sender) }),
        ts,
        text,
        // New only if it is new: an app downloading an old folder isn't news.
        ...(fresh.has(x.id) && ts >= recentEnough ? {} : { history: true }),
      })
    }
    return out
  }

  private chatStates(r: MailReader, s: MailSession, threads: string[]): BridgedChatState[] {
    const states = s.states(threads)
    const out: BridgedChatState[] = []
    for (const t of threads) {
      const st = states.get(t)
      const id = this.keys.get(this.tk(r, t))
      if (st && id) out.push({ id, ...st })
    }
    return out
  }
  private remember(chats: BridgedChatState[]) { for (const c of chats) this.known.set(c.id, `${c.unread}|${c.archived ? 1 : 0}`) }

  // ── Following ───────────────────────────────────────────────────────────
  poll(force = false): Promise<number> {
    if (this.running) { if (force) this.again = true; return this.running }
    const run = this.look(force).finally(() => {
      this.running = null
      if (this.again && !this.stopped) { this.again = false; void this.poll(true) }
    })
    this.running = run
    return run
  }
  private get importing() { return Object.values(this.state.readers || {}).some((x) => x.import) }
  private get needsImport() { return !!this.state.pending || this.readers.some((r) => this.rs(r).cursor === undefined) }

  private async look(force: boolean): Promise<number> {
    if (this.st.status !== 'linked' || this.stopped) return 0
    const stamp = this.readers.map((r) => r.stamp()).join('#')
    const changed = stamp !== this.lastStamp
    const closed = this.readers.find((r) => r.available() && r.appRunning() === false)
    const stalled = closed ? { code: 'mail_app_closed', message: closed.closedMessage } : null
    if ((stalled?.code || '') !== (this.st.stalled?.code || '')) this.setStatus({ stalled }, true)
    if (!force && !changed && !this.retry && !this.importing && !this.needsImport && Date.now() - this.lastLook < 60_000) return 0
    if (!this.deliver({ network: 'email', messages: [] })) { this.holdBack(); return 0 }
    this.retry = false
    let n = 0
    try {
      this.withSessions((open) => {
        const replan = !!this.state.pending
        for (const [r, s] of open) {
          const rs = this.rs(r)
          if (rs.cursor !== undefined && s.behind(rs.cursor)) {
            this.log(`email: ${r.name} rebuilt its index; importing again`)
            this.saveReader(r, { cursor: undefined, import: null })
            for (const m of [this.keys, this.kinds]) for (const k of [...m.keys()]) if (k.startsWith(`${r.id}\t`)) m.delete(k)
          }
          if (replan || this.rs(r).cursor === undefined) this.planImport(r, s)
          n += this.readNew(r, s)
          if (!this.retry) this.syncChats(r, s)
        }
        if (replan) this.saveState({ pending: null, bounds: this.bounds() })
      })
      if (!this.retry) { this.lastStamp = stamp; this.lastLook = Date.now() }
      if (!this.st.connected || this.st.error || this.st.waiting) this.setStatus({ connected: true, error: null, waiting: null })
      if (this.importing && !this.retry) await this.runImport()
    } catch (e) {
      const err = e instanceof MailError ? e : new MailError('mail_read_failed', (e as Error).message)
      if (this.st.error?.code !== err.code) this.log(`email: ${err.code}: ${err.message}`)
      this.st = { ...this.st, error: { code: err.code, message: err.message } }
      this.setStatus({ connected: false }, true)
    }
    return n
  }

  // ── History ─────────────────────────────────────────────────────────────
  private bounds(): Bounds {
    const env = (k: string) => { const v = process.env[k]; return v === undefined || v === '' ? undefined : /^all$/i.test(v) ? 0 : Number(v) }
    const pick = (...v: (number | null | undefined)[]) => { for (const x of v) if (x !== undefined && x !== null && Number.isFinite(x) && x >= 0) return Math.floor(x); return undefined }
    const p: Partial<Bounds> = this.state.pending || this.state.bounds || {}
    return {
      days: pick(p.days, this.opts.historyDays, env('YAP_MAIL_HISTORY_DAYS')) ?? HISTORY_DAYS,
      perThread: pick(p.perThread, this.opts.historyPerThread, env('YAP_MAIL_HISTORY_PER_THREAD')) ?? 50,
      threads: pick(p.threads, this.opts.historyThreads, env('YAP_MAIL_HISTORY_THREADS')) ?? 0,
    }
  }

  // Which threads an import covers, most recent first, leaving out the ones
  // the index alone shows are bulk. The cursor for new rows is set first.
  private planImport(r: MailReader, s: MailSession) {
    const b = this.bounds()
    const kind = this.state.pending ? 'reimport' : 'first'
    const top = s.top()
    const since = b.days ? Date.now() - b.days * 86400_000 : null
    const own = s.own().all
    const threads = new Map<string, { last: number; n: number; sig: MessageSignals[] }>()
    for (const x of s.window(since, top)) {
      if (!this.on(x)) continue
      const t = threads.get(x.thread) || { last: 0, n: 0, sig: [] }
      t.last = Math.max(t.last, x.ts)
      t.n++
      t.sig.push(this.signals(x, own))
      threads.set(x.thread, t)
    }
    let list = [...threads.entries()].filter(([thread, t]) => {
      const k = classifyThread(t.sig).kind
      if (k === 'bulk') this.kinds.set(this.tk(r, thread), 'bulk')
      return k === 'conversation'
    }).sort((x, y) => y[1].last - x[1].last)
    if (b.threads) list = list.slice(0, b.threads)
    const total = list.reduce((a, [, t]) => a + (b.perThread ? Math.min(t.n, b.perThread) : t.n), 0)
    const rs = this.rs(r)
    this.saveReader(r, {
      cursor: rs.cursor === undefined ? top : rs.cursor,
      import: { kind, since, perThread: b.perThread, queue: list.map(([t]) => t), done: 0, total, threads: list.length, startedAt: Date.now() },
    })
    this.log(`email: ${r.name}: ${kind === 'first' ? 'first import' : 'import'}: ${total} messages in ${list.length} conversations (${b.days ? `the last ${b.days} days` : 'all mail'}; ${threads.size - list.length} newsletter and notification threads left out)`)
    this.setStatus({ importing: this.progress() }, true)
  }

  private async runImport() {
    const size = Math.max(1, this.opts.batch ?? 200)
    for (const r of this.readers) {
      while (this.rs(r).import && !this.stopped && this.st.status === 'linked') {
        const im = this.rs(r).import!
        if (!im.queue.length) break
        let batch: BridgeBatch, next: ImportState
        if (!r.available()) break
        const s = r.open()
        try {
          const queue = im.queue.slice()
          const messages: BridgedMessage[] = []
          const done: string[] = []
          let read = 0
          while (queue.length && read < size) {
            const thread = queue.shift()!
            const rows = s.thread(thread, im.since, im.perThread)
            read += rows.length
            const t = this.toThread(r, s, thread, rows, new Set())
            if (t) { messages.push(...t); done.push(thread) }
          }
          batch = { network: 'email', messages, history: true, chats: this.chatStates(r, s, done) }
          next = { ...im, queue, done: im.done + read }
        } finally { s.close() }
        if (this.retry || !this.deliver(batch)) { this.holdBack(); return }
        this.remember(batch.chats || [])
        if (this.rs(r).import !== im) continue // replaced by a reimport meanwhile
        this.saveReader(r, { import: next })
        this.setStatus({ importing: this.progress() })
        await Bun.sleep(this.opts.yieldMs ?? 5)
      }
      const im = this.rs(r).import
      if (!im || im.queue.length) continue // stopped part-way: it carries on next time
      const secs = ((Date.now() - im.startedAt) / 1000).toFixed(1)
      this.saveReader(r, { import: null, imported: { at: Date.now(), messages: im.done, chats: im.threads, kind: im.kind } })
      this.log(`email: ${r.name}: ${im.kind === 'first' ? 'first import' : 'import'} done: ${im.done} messages in ${im.threads} conversations in ${secs}s`)
      this.setStatus({ importing: this.progress() }, true)
    }
  }

  // Rows since the cursor, a thread at a time. A thread that just became a
  // conversation (the owner replied to it) comes in whole.
  private readNew(r: MailReader, s: MailSession): number {
    let cursor = this.rs(r).cursor
    if (cursor === undefined) return 0
    let n = 0
    const own = s.own().all
    for (;;) {
      const { rows, next } = s.after(cursor, 500)
      const byThread = new Map<string, MailRow[]>()
      for (const x of rows) if (this.on(x)) byThread.set(x.thread, [...(byThread.get(x.thread) || []), x])
      const messages: BridgedMessage[] = []
      for (const [thread, fresh] of byThread) {
        const k = this.tk(r, thread)
        // A thread known to be bulk stays out unless the owner wrote in it now.
        if (this.kinds.get(k) === 'bulk' && !fresh.some((x) => own.has(x.sender))) continue
        const whole = this.kinds.get(k) === 'conversation' ? fresh : s.thread(thread, null, this.bounds().perThread)
        const t = this.toThread(r, s, thread, whole, new Set(fresh.map((x) => x.id)))
        if (t) messages.push(...t)
      }
      // The app's unread state for these threads rides along.
      const chats = this.chatStates(r, s, [...byThread.keys()].filter((t) => this.kinds.get(this.tk(r, t)) === 'conversation'))
      if ((messages.length || chats.length) && !this.deliver({ network: 'email', messages, chats })) { this.holdBack(); break }
      this.remember(chats)
      n += messages.filter((m) => !m.history).length
      if (JSON.stringify(next) !== JSON.stringify(cursor)) { cursor = next; this.saveReader(r, { cursor }) }
      if (rows.length < 500) break
    }
    return n
  }

  // Read in the app (or on the phone), read here; archived there, archived here.
  private syncChats(r: MailReader, s: MailSession) {
    const since = Date.now() - (this.opts.refreshDays ?? 14) * 86400_000
    const own = s.own().all
    const mine: string[] = []
    for (const t of s.recentThreads(since)) {
      const k = this.tk(r, t)
      if (!this.kinds.has(k)) {
        // What it is by the index alone (no files read).
        const rows = s.thread(t, null, 0).filter((x) => this.on(x))
        this.kinds.set(k, rows.length ? classifyThread(rows.map((x) => this.signals(x, own))).kind : 'bulk')
      }
      if (this.kinds.get(k) !== 'conversation') continue
      if (!this.keys.has(k)) { const row = s.first(t); if (!row) continue; this.chatKey(r, s, t, row) }
      mine.push(t)
    }
    const chats = this.chatStates(r, s, mine).filter((c) => this.known.get(c.id) !== `${c.unread}|${c.archived ? 1 : 0}`)
    if (!chats.length) return
    if (!this.deliver({ network: 'email', messages: [], chats })) return this.holdBack()
    this.remember(chats)
  }

  async reimport(o: { days?: number | null; perChat?: number | null; chats?: number | null } = {}) {
    if (this.st.status !== 'linked') throw new MailError('not_linked', "Email isn't switched on here.")
    const cur = this.bounds()
    const num = (v: number | null | undefined, d: number) => (v === undefined ? d : v === null ? 0 : Math.max(0, Math.floor(Number(v) || 0)))
    const readers = Object.fromEntries(Object.entries(this.state.readers || {}).map(([k, v]) => [k, { ...v, import: null }]))
    this.saveState({ pending: { days: num(o.days, cur.days), perThread: num(o.perChat, cur.perThread), threads: num(o.chats, cur.threads) }, readers })
    // An import under way sees it was replaced and winds up; then plan here, so the answer can say how much is coming.
    await this.running?.catch(() => {})
    if (this.state.pending) {
      this.withSessions((open) => { for (const [r, sess] of open) this.planImport(r, sess) })
      this.saveState({ pending: null, bounds: this.bounds() })
    }
    void this.poll(true)
    return { total: this.progress()?.total ?? 0 }
  }

  // ── Lifecycle ───────────────────────────────────────────────────────────
  start() {
    this.stopped = false
    if (this.state.enabled) this.run()
  }
  private run() {
    for (const r of this.readers) r.start?.()
    if (this.timer) return
    this.timer = setInterval(() => void this.poll(), this.opts.pollMs ?? 2000)
    ;(this.timer as { unref?: () => void }).unref?.()
    queueMicrotask(() => void this.poll(true))
  }
  async stop() {
    this.stopped = true
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    await this.running?.catch(() => {})
    await Promise.all(this.readers.map((r) => r.stop?.().catch(() => {})))
  }

  // ── Accounts that sign in (Gmail) ───────────────────────────────────────
  // The page for the person's browser. When they say yes, email switches on
  // (if it wasn't) and the new account starts syncing. Secrets stay in the reader.
  async connect(provider: string, o: { hint?: string } = {}): Promise<{ url: string; done: Promise<{ address: string }> }> {
    const r = this.readers.find((x) => x.id === provider && x.connect)
    if (!r) throw new MailError('not_supported', `Signing in to ${provider} isn't available here.`)
    const { url, done } = await r.connect!(o)
    const after = done.then(async (v) => {
      if (this.st.status !== 'linked') this.saveState({ enabled: true })
      this.stopped = false
      this.run()
      let accounts: MailAccount[] | undefined
      try { accounts = this.accounts() } catch {}
      this.setStatus({ status: 'linked', connected: true, error: null, ...(accounts ? { accounts, account: accounts.filter((a) => a.on).map((a) => a.address).filter(Boolean).join(', ') || null } : {}) }, true)
      void this.poll(true)
      return v
    })
    after.catch((e) => this.log(`email: ${provider} sign-in: ${(e as Error).message}`))
    return { url, done: after }
  }
  async disconnect(accountId: string) {
    for (const r of this.readers) {
      const address = accountId.replace(/^[a-z-]+:/, '')
      if (r.disconnect && accountId.startsWith(`${r.id}:`)) await r.disconnect(address)
    }
    try { this.setStatus({ accounts: this.accounts() }, true) } catch {}
  }

  // Check the stores are readable, pick the accounts, switch on.
  async link(opts: { phone?: string; accounts?: string[] } = {}) {
    let accounts: MailAccount[]
    try {
      accounts = this.accounts()
    } catch (e) {
      const err = e instanceof MailError ? e : new MailError('mail_link_failed', (e as Error).message)
      this.st = { ...this.st, error: { code: err.code, message: err.message } }
      throw err
    }
    if (opts.accounts) {
      const want = new Set(opts.accounts.map((a) => a.toLowerCase()))
      const off = accounts.filter((a) => !want.has(a.id.toLowerCase()) && !a.addresses.some((x) => want.has(x))).map((a) => a.id)
      const changed = JSON.stringify([...off].sort()) !== JSON.stringify([...(this.state.off || [])].sort())
      this.saveState({ off, ...(changed && this.st.status === 'linked' ? { pending: this.bounds() } : {}) })
      accounts = accounts.map((a) => ({ ...a, on: !off.includes(a.id) }))
    }
    const account = accounts.filter((a) => a.on).map((a) => a.address).filter(Boolean).join(', ') || null
    if (this.st.status !== 'linked') this.saveState({ enabled: true })
    this.setStatus({ status: 'linked', account, accounts, connected: true, error: null }, true)
    this.run()
    if (this.state.pending) void this.poll(true)
    return { status: 'linked', account, accounts }
  }

  async unlink() {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    await this.running?.catch(() => {})
    rmSync(this.stateFile, { force: true })
    for (const r of this.readers) r.forgetAll?.()
    this.state = {}
    this.saveState({ enabled: false })
    this.lastStamp = ''
    this.known.clear(); this.kinds.clear(); this.keys.clear()
    this.setStatus({ status: 'unlinked', account: null, accounts: undefined, connected: false, error: null, importing: null, stalled: null, waiting: null, reason: 'unlinked' }, true)
  }

  async send(): Promise<{ id: string; ts: number }> {
    throw new MailError('email_read_only', 'Waffles only reads email. Reply in your mail app.')
  }
}

export function emailBridge(opts: EmailOptions) {
  return new EmailBridge(opts)
}

