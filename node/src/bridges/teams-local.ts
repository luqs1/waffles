// The local Teams bridge: the new Teams desktop client is the source.
//
// Nothing is signed in and no token is used: the Teams client (v2, an Edge
// WebView2 app) already keeps the conversations it has loaded in a Chromium
// IndexedDB on this computer. We read that folder read-only, with our own
// reader (../lib/indexeddb.ts), and follow it as it changes.
//
// Where it is:
//   Mac      ~/Library/Containers/com.microsoft.teams2/Data/Library/Application Support/
//            Microsoft/MSTeams/EBWebView/<profile>/IndexedDB/https_teams.microsoft.com_0.indexeddb.leveldb
//   Windows  %LOCALAPPDATA%\Packages\MSTeams_8wekyb3d8bbwe\LocalCache\Microsoft\MSTeams\
//            EBWebView\<profile>\IndexedDB\https_teams.microsoft.com_0.indexeddb.leveldb
//   <profile> is WV2Profile_tfw for work or school accounts and WV2Profile_tfl
//   for Teams for personal use (origin teams.live.com); every one found is read.
//
// What is in it (from public forensic write-ups and open-source readers:
// teamscache, msteams-local-mcp, ccl_chromium_reader; not yet checked on a
// real cache of ours): per account, databases named
// "Teams:<manager>:react-web-client:<tenant id>:<user id>:<locale>", with
//   replychain-manager / replychains (and replychains-N): one record per reply
//     chain: conversationId, replyChainId, messageMap {id → message}, each
//     message with content (HTML or text), messageType, imDisplayName,
//     creator/from ("8:orgid:<user id>"), originalArrivalTime/composetime,
//     isSentByCurrentUser, properties (deletetime, edittime, files…)
//   conversation-manager / conversations: chats and channels: id, type,
//     threadProperties (topic, threadType, spaceId…), chatTitle, lastMessage
//   profiles / profiles: people: objectId, mri, displayName, email
// Only what the client has fetched is there: the chats and channels it has
// synced or the person has opened, not an archive.
//
// Ids are the same as the Graph route's (./teams.ts): chats
// `tm:<tenant>:<chat id>`, a 1:1 chat the other person's `tm:<tenant>:<user
// id>`, channels `tm:<tenant>:<channel id>`, messages `…/<message id>`.
//
// For a work account this reads the organization's Teams data without the
// organization's approval of an app; the Graph route is the sanctioned one.
//
// On a Mac, reading another app's container needs Full Disk Access for
// Waffles (the same as the WhatsApp bridge). Nothing is read until the person
// switches Teams on (`link`), so the node never touches the folder by itself.

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { IndexedDb } from '../lib/indexeddb'
import { writePrivate } from '../paths'
import { teamsClientText } from './teams-text'
import type { Bridge, BridgeBatch, BridgedChatState, BridgedMessage, BridgedPerson, BridgeStatus } from './types'
import { accessHint } from './whatsapp-local'

const TM = 'tm:'
const TEAMS_HOSTS = new Set(['teams.microsoft.com', 'teams.cloud.microsoft', 'teams.live.com', 'teams.microsoft.us', 'dod.teams.microsoft.us', 'gov.teams.microsoft.us'])
export const TEAMS_LOCAL_HISTORY_DAYS = 365

// The EBWebView folders where the new Teams client keeps its profiles.
export function teamsWebViewRoots(env = process.env, platform: string = process.platform): string[] {
  if (env.YAP_TEAMS_DIR) return []
  if (platform === 'darwin') return [join(homedir(), 'Library', 'Containers', 'com.microsoft.teams2', 'Data', 'Library', 'Application Support', 'Microsoft', 'MSTeams', 'EBWebView')]
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local')
    const packages = join(local, 'Packages')
    let names: string[] = []
    try { names = readdirSync(packages).filter((n) => /^MSTeams_/i.test(n)) } catch {}
    return names.map((n) => join(packages, n, 'LocalCache', 'Microsoft', 'MSTeams', 'EBWebView'))
  }
  return []
}

// Every Teams IndexedDB folder on this computer. On a Mac this looks inside
// Teams' container: only call it when the person asked for Teams.
export function discoverTeamsCaches(env = process.env, platform: string = process.platform): string[] {
  if (env.YAP_TEAMS_DIR) return env.YAP_TEAMS_DIR.split(/[,;]/).filter((d) => existsSync(d))
  const out: string[] = []
  for (const root of teamsWebViewRoots(env, platform)) {
    let profiles: string[] = []
    try { profiles = readdirSync(root) } catch (e) { if ((e as NodeJS.ErrnoException).code === 'EPERM' || (e as NodeJS.ErrnoException).code === 'EACCES') throw e; continue }
    for (const p of profiles) {
      const idb = join(root, p, 'IndexedDB')
      let names: string[] = []
      try { names = readdirSync(idb) } catch { continue }
      for (const n of names) {
        const m = /^https_(.+)_0\.indexeddb\.leveldb$/i.exec(n)
        if (m && TEAMS_HOSTS.has(m[1].toLowerCase())) out.push(join(idb, n))
      }
    }
  }
  return out
}

// Is the new Teams app installed? Looks only at the app itself (no prompt).
export function teamsAppInstalled(env = process.env, platform: string = process.platform): boolean {
  if (env.YAP_TEAMS_APP !== undefined) return !!env.YAP_TEAMS_APP && existsSync(env.YAP_TEAMS_APP)
  if (platform === 'darwin') return existsSync('/Applications/Microsoft Teams.app') || existsSync(join(homedir(), 'Applications', 'Microsoft Teams.app'))
  if (platform === 'win32') return teamsWebViewRoots(env, platform).length > 0
  return false
}

export type TeamsLocalOptions = {
  home: string
  log?: (...a: unknown[]) => void
  dirs?: string[] // the IndexedDB folders (tests); default: discovered when linking
  pollMs?: number // how often to look whether the folders changed (default 2 s)
  historyDays?: number // what the first read brings in (default 365; 0: everything in the cache)
  batch?: number // messages per hand-over (default 500)
  yieldMs?: number
  appRunning?: () => boolean | null // is Teams running? (tests; default: ask the system)
  // Why this process may not read other apps' protected folders (../mac.ts), or
  // null. On a Mac only yapping.app's node reads Teams' container.
  blocked?: { code: string; message: string } | null
}

type ChatSt = { incoming: number[] }
type State = {
  enabled?: boolean
  dirs?: string[]
  seqs?: Record<string, number> // per folder: the newest LevelDB write handed over
  newest?: number // the newest message time handed over
  account?: string | null
  accountName?: string | null
  linkedAt?: number
  imported?: { at: number; messages: number; chats: number; kind: string }
  chats?: Record<string, ChatSt>
  pending?: { days: number } | null
}
type Conv = { id: string; tenant: string; kind: 'dm' | 'group' | 'channel'; title: string; teamName?: string; spaceId?: string; horizon: number | null; hidden: boolean; raw: Record<string, unknown> }
type Person = { name: string; email?: string }
type Account = { tenant: string; user: string }
type Source = { dir: string; idb: IndexedDb | null; failed?: string }

class LocalError extends Error {
  constructor(public code: string, message: string) { super(message) }
}

const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Map) ? (v as Record<string, unknown>) : null)
const str = (v: unknown) => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '')
// A time as Teams keeps it: ms since 1970 as a number or a string of digits, or an ISO date.
function when(v: unknown): number {
  if (v instanceof Date) return v.getTime()
  if (typeof v === 'number' && Number.isFinite(v)) return v
  if (typeof v === 'string' && v) {
    if (/^\d{10,}$/.test(v)) return Number(v)
    const t = Date.parse(v)
    return Number.isFinite(t) ? t : 0
  }
  return 0
}
// "8:orgid:<id>", or a URL ending in it → "<id>". Personal accounts: "8:live:<id>".
function userOf(mri: unknown): string {
  const s = str(mri)
  const m = /(?:^|\/)8:(?:orgid:|live:|teamsvisitor:)?([^/?#]+)$/i.exec(s)
  return m ? m[1] : ''
}
// Where Teams keeps a chat's read marker, in the forms it has been seen in:
// "<ms>;<ms>;<message id>" or an object with a time.
function horizonOf(c: Record<string, unknown>): number | null {
  const props = obj(c.properties)
  for (const v of [c.consumptionHorizon, c.consumptionhorizon, props?.consumptionhorizon, props?.consumptionHorizon]) {
    if (typeof v === 'string' && v.includes(';')) { const t = Number(v.split(';')[0]); if (t > 0) return t }
    const o = obj(v)
    if (o) { const t = when(o.originalArrivalTime ?? o.timeStamp ?? o.time); if (t > 0) return t }
  }
  return null
}

export class TeamsLocalBridge implements Bridge {
  readonly network = 'teams' as const
  private dir: string
  private stateFile: string
  private log: (...a: unknown[]) => void
  private st: BridgeStatus
  private state: State
  private sources: Source[] = []
  private convs = new Map<string, Conv>()
  private people = new Map<string, Person>() // `${tenant}:${user}` → who
  private accounts: Account[] = []
  private msgFns = new Set<(m: BridgedMessage) => void>()
  private batchFns = new Set<(b: BridgeBatch) => boolean | void>()
  private statusFns = new Set<(s: BridgeStatus) => void>()
  private timer: ReturnType<typeof setInterval> | null = null
  private running: Promise<number> | null = null
  private again = false
  private stopped = false
  private retry = false
  private known = new Map<string, string>()
  private statusAt = 0
  private app: { at: number; running: boolean | null } = { at: 0, running: null }
  private lastLook = 0

  constructor(private opts: TeamsLocalOptions) {
    this.dir = join(opts.home, 'bridges', 'teams-local')
    this.stateFile = join(this.dir, 'state.json')
    this.log = opts.log || (() => {})
    this.state = this.readState()
    this.st = opts.blocked
      ? { network: 'teams', mode: 'local', readOnly: true, status: 'unlinked', account: null, accountName: null, connected: false, error: { code: opts.blocked.code, message: opts.blocked.message } }
      : { network: 'teams', mode: 'local', readOnly: true, status: this.state.enabled ? 'linked' : 'unlinked', account: this.state.enabled ? this.state.account ?? null : null, accountName: this.state.enabled ? this.state.accountName ?? null : null, connected: false, importing: null }
  }

  // ── State ───────────────────────────────────────────────────────────────
  private readState(): State {
    try { const s = JSON.parse(readFileSync(this.stateFile, 'utf8')); if (s && typeof s === 'object') return s } catch {}
    return {}
  }
  private saveState(patch: State) {
    this.state = { ...this.state, ...patch }
    mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    writePrivate(`${this.stateFile}.tmp`, JSON.stringify(this.state))
    renameSync(`${this.stateFile}.tmp`, this.stateFile)
  }

  // ── Status ──────────────────────────────────────────────────────────────
  current(): BridgeStatus {
    return { ...this.st, available: this.opts.blocked ? false : !!this.opts.dirs?.length || teamsAppInstalled(), problem: this.st.error?.code ?? null, import: this.st.importing ?? null, ...(this.state.imported ? { imported: this.state.imported } : {}) }
  }
  async status() { return this.current() }
  private setStatus(patch: Partial<BridgeStatus>, force = false) {
    const prev = this.st
    const next: BridgeStatus = { ...prev, ...patch }
    if (next.status !== 'unlinked') delete next.reason
    this.st = next
    const progressed = !!next.importing && next.importing.done !== prev.importing?.done && Date.now() - this.statusAt > 500
    const changed = force || progressed || prev.status !== next.status || prev.account !== next.account || prev.connected !== next.connected || !!prev.importing !== !!next.importing
      || (prev.stalled?.code || '') !== (next.stalled?.code || '') || (prev.error?.code || '') !== (next.error?.code || '')
    if (!changed) return
    this.statusAt = Date.now()
    const out = this.current()
    for (const fn of this.statusFns) try { fn(out) } catch (e) { this.log('teams status listener:', e) }
  }
  onStatus(fn: (s: BridgeStatus) => void) { this.statusFns.add(fn); return () => { this.statusFns.delete(fn) } }
  onMessage(fn: (m: BridgedMessage) => void) { this.msgFns.add(fn); return () => { this.msgFns.delete(fn) } }
  onBatch(fn: (b: BridgeBatch) => boolean | void) { this.batchFns.add(fn); return () => { this.batchFns.delete(fn) } }
  private deliver(b: BridgeBatch): boolean {
    for (const fn of this.batchFns) {
      try { if (fn(b) === false) return false } catch (e) { this.log('teams batch listener:', (e as Error).message); return false }
    }
    for (const m of b.messages) for (const fn of this.msgFns) try { fn(m) } catch {}
    return true
  }
  private holdBack() {
    this.retry = true
    if (!this.st.waiting) this.setStatus({ waiting: 'The node is not taking messages yet.' })
  }

  // ── Opening the folders ─────────────────────────────────────────────────
  private open(): void {
    let dirs = this.opts.dirs || this.state.dirs || []
    if (!this.opts.dirs) {
      try { dirs = discoverTeamsCaches() } catch (e) {
        throw new LocalError('teams_unreadable', `Waffles can't read Teams' data on this ${process.platform === 'darwin' ? 'Mac' : 'computer'} (${(e as Error).message}). ${accessHint()}`)
      }
    }
    if (!dirs.length) throw new LocalError('teams_not_found', "Microsoft Teams' messages aren't on this computer. Install the new Teams app, sign in and open a chat, then try again.")
    const had = new Map(this.sources.map((s) => [s.dir, s]))
    this.sources = dirs.map((dir) => {
      const prev = had.get(dir)
      if (prev?.idb) return prev
      try { return { dir, idb: new IndexedDb(dir) } } catch (e) {
        const code = (e as NodeJS.ErrnoException).code
        if (code === 'EPERM' || code === 'EACCES') throw new LocalError('teams_unreadable', `Waffles can't read Teams' data (${dir}). ${accessHint()}`)
        return { dir, idb: null, failed: (e as Error).message }
      }
    })
    if (!this.sources.some((s) => s.idb)) throw new LocalError('teams_unreadable', `Teams' data is there but couldn't be read: ${this.sources.map((s) => s.failed).join('; ')}`)
  }

  // The Teams databases of one folder, by manager and store.
  private teamsStores(idb: IndexedDb) {
    const out: { db: number; store: number; manager: string; storeName: string; account: Account }[] = []
    for (const d of idb.databases()) {
      const parts = d.name.split(':')
      if (parts[0] !== 'Teams' || parts.length < 6) continue
      const manager = parts[1]
      const account = { tenant: parts[parts.length - 3], user: parts[parts.length - 2] }
      for (const s of idb.stores(d.id)) {
        const base = s.name.replace(/-\d+$/, '')
        if ((manager === 'replychain-manager' && base === 'replychains') || (manager === 'conversation-manager' && s.name === 'conversations') || (manager === 'profiles' && s.name === 'profiles')) out.push({ db: d.id, store: s.id, manager, storeName: s.name, account })
      }
    }
    return out
  }

  // ── Reading ─────────────────────────────────────────────────────────────
  poll(force = false): Promise<number> {
    if (this.running) { if (force) this.again = true; return this.running }
    const run = this.look(force).finally(() => {
      this.running = null
      if (this.again && !this.stopped) { this.again = false; void this.poll(true) }
    })
    this.running = run
    return run
  }

  private appRunning(): boolean | null {
    if (this.opts.appRunning) return this.opts.appRunning()
    if (this.opts.dirs || process.env.YAP_TEAMS_DIR || (process.platform !== 'darwin' && process.platform !== 'win32')) return null
    if (Date.now() - this.app.at < 15_000) return this.app.running
    let running: boolean | null = null
    try {
      running = process.platform === 'darwin'
        ? Bun.spawnSync(['/usr/bin/pgrep', '-x', 'MSTeams'], { stdout: 'ignore', stderr: 'ignore' }).exitCode === 0
        : /ms-teams\.exe/i.test(Bun.spawnSync(['tasklist', '/FI', 'IMAGENAME eq ms-teams.exe'], { stdout: 'pipe', stderr: 'ignore' }).stdout.toString())
    } catch {}
    this.app = { at: Date.now(), running }
    return running
  }

  private async look(force: boolean): Promise<number> {
    if (this.st.status !== 'linked' || this.stopped || this.opts.blocked) return 0
    const running = this.appRunning()
    const stalled = running === false ? { code: 'teams_app_closed', message: "Teams isn't open on this computer, so Teams messages aren't updating. Open Teams and they'll catch up." } : null
    if ((stalled?.code || '') !== (this.st.stalled?.code || '')) this.setStatus({ stalled }, true)
    if (!this.deliver({ network: 'teams', messages: [] })) { this.holdBack(); return 0 }
    const wasRetry = this.retry
    this.retry = false
    let n = 0
    try {
      if (!this.sources.length) this.open()
      const pending = this.state.pending
      if (pending) this.saveState({ seqs: {}, pending: null, newest: 0, imported: undefined })
      for (const src of this.sources) {
        if (!src.idb) continue
        const moved = src.idb.refresh()
        const first = !this.state.seqs?.[src.dir]
        if (!moved && !first && !force && !wasRetry && Date.now() - this.lastLook < 60_000) continue
        n += await this.readSource(src, first, pending?.days)
        if (this.retry) break
      }
      this.lastLook = Date.now()
      if (!this.st.connected || this.st.error || this.st.waiting) this.setStatus({ connected: true, error: null, waiting: null })
    } catch (e) {
      const err = e instanceof LocalError ? e : new LocalError('teams_read_failed', (e as Error).message)
      if (this.st.error?.code !== err.code) this.log(`teams: ${err.code}: ${err.message}`)
      this.st = { ...this.st, error: { code: err.code, message: err.message } }
      this.setStatus({ connected: false }, true)
    }
    return n
  }

  // One folder: what changed since its cursor (everything, the first time).
  private async readSource(src: Source, first: boolean, days?: number): Promise<number> {
    const idb = src.idb!
    const stores = this.teamsStores(idb)
    idb.load((db, store) => stores.some((s) => s.db === db && s.store === store))
    const since = first ? 0 : this.state.seqs?.[src.dir] || 0
    let top = since
    // People and conversations: all of them, every time something moved (they're small, and titles need them).
    for (const s of stores.filter((x) => x.manager === 'profiles')) {
      for (const r of idb.records(s.db, s.store)) {
        top = Math.max(top, r.seq)
        let v: Record<string, unknown> | null = null
        try { v = obj(r.value()) } catch { continue }
        if (!v) continue
        const user = str(v.objectId) || userOf(v.mri)
        const name = str(v.displayName)
        if (user && name) this.people.set(`${s.account.tenant}:${user}`, { name, email: str(v.email || v.mail || v.userPrincipalName) || undefined })
      }
    }
    for (const s of stores.filter((x) => x.manager === 'conversation-manager')) {
      for (const r of idb.records(s.db, s.store)) {
        top = Math.max(top, r.seq)
        let v: Record<string, unknown> | null = null
        try { v = obj(r.value()) } catch { continue }
        if (v && str(v.id)) this.convs.set(str(v.id), this.conv(v, s.account.tenant))
      }
    }
    this.accounts = [...new Map(stores.map((s) => [`${s.account.tenant}:${s.account.user}`, s.account])).values()]
    this.byKey = new Map([...this.convs.values()].map((c) => [this.chatKey(c), c]))

    // Messages: reply chains written since the cursor.
    const all: { m: BridgedMessage; chat: string; others: boolean }[] = []
    const removed: string[] = []
    const cutoff = (days ?? this.opts.historyDays ?? TEAMS_LOCAL_HISTORY_DAYS) ? Date.now() - (days ?? this.opts.historyDays ?? TEAMS_LOCAL_HISTORY_DAYS) * 86400_000 : 0
    const seen = new Set<string>()
    const newest = this.state.newest || 0
    for (const s of stores.filter((x) => x.manager === 'replychain-manager')) {
      for (const r of idb.records(s.db, s.store)) {
        top = Math.max(top, r.seq)
        if (r.seq <= since) continue
        let v: Record<string, unknown> | null = null
        try { v = obj(r.value()) } catch { continue }
        const map = v && (obj(v.messageMap) || (v.messageMap instanceof Map ? Object.fromEntries(v.messageMap) : null))
        if (!v || !map) continue
        const convId = str(v.conversationId)
        const chain = str(v.replyChainId)
        for (const [mid, raw] of Object.entries(map)) {
          const msg = obj(raw)
          if (!msg) continue
          const id = str(msg.id) || mid
          const key = `${convId}/${id}`
          if (seen.has(key)) continue
          seen.add(key)
          const props = obj(msg.properties)
          const conv = this.convs.get(convId) || this.conv({ id: convId }, s.account.tenant)
          const scope = `${TM}${conv.tenant}:${convId}`
          if (when(props?.deletetime) > 0 || msg.isDeleted === true) { if (!first) removed.push(`${scope}/${id}`); continue }
          const b = this.toBridged(msg, id, conv, chain, s.account, first)
          if (!b) continue
          if (first && cutoff && b.ts < cutoff) continue
          if (!first && b.ts <= newest) b.history = true
          all.push({ m: b, chat: b.chat.id, others: !b.fromMe })
        }
      }
    }
    for (const s of stores.filter((x) => x.manager === 'replychain-manager')) for (const r of idb.deleted(s.db, s.store)) top = Math.max(top, r.seq)
    all.sort((a, b) => a.m.ts - b.m.ts)

    // Hand over: by chat, in batches; new arrivals as messages, the rest
    // also as updates (an edit to something already here).
    const total = all.length
    if (first) this.setStatus({ importing: { done: 0, total } }, true)
    const chatState = (this.state.chats ||= {})
    let done = 0
    let fresh = 0
    const size = Math.max(1, this.opts.batch ?? 500)
    for (let i = 0; i < all.length || (i === 0 && removed.length); i += size) {
      const part = all.slice(i, i + size)
      const chats = new Set(part.map((x) => x.chat))
      for (const x of part) if (x.others) { const c = (chatState[x.chat] ||= { incoming: [] }); c.incoming.push(x.m.ts) }
      for (const id of chats) { const c = chatState[id]; if (c) c.incoming = [...new Set(c.incoming)].sort((a, b) => a - b).slice(-60) }
      // Teams' read marker, where the cache has one: the node takes these counts as they are.
      const states = [...chats].map((id) => this.chatStateOf(id)).filter(Boolean) as BridgedChatState[]
      const owned = new Set(states.map((s) => s.id))
      const groups: [boolean, BridgedMessage[]][] = [[true, part.filter((x) => owned.has(x.chat)).map((x) => x.m)], [false, part.filter((x) => !owned.has(x.chat)).map((x) => x.m)]]
      for (const [owns, messages] of groups) {
        if (!messages.length && !(owns && (states.length || (i === 0 && removed.length)))) continue
        const batch: BridgeBatch = { network: 'teams', messages, history: first, ownsUnread: owns, ...(owns ? { chats: states } : {}), ...(!first ? { updates: messages.filter((m) => m.history) } : {}), ...(i === 0 && owns && removed.length ? { removed } : {}) }
        if (!this.deliver(batch)) { this.holdBack(); return fresh }
      }
      for (const s of states) this.known.set(s.id, `${s.unread}|${s.archived ? 1 : 0}`)
      done += part.length
      fresh += part.filter((x) => !x.m.history).length
      if (first) this.setStatus({ importing: { done, total } })
      if (all.length > size) await Bun.sleep(this.opts.yieldMs ?? 5)
      if (!all.length) break
    }
    // Read markers that moved without new messages.
    const moved = [...this.byKey.keys()].map((k) => this.chatStateOf(k)).filter((s): s is BridgedChatState => !!s && this.known.get(s.id) !== `${s.unread}|${s.archived ? 1 : 0}`)
    if (moved.length) {
      if (!this.deliver({ network: 'teams', messages: [], ownsUnread: true, chats: moved })) { this.holdBack(); return fresh }
      for (const s of moved) this.known.set(s.id, `${s.unread}|${s.archived ? 1 : 0}`)
    }
    const newestTs = Math.max(newest, ...all.map((x) => x.m.ts))
    this.saveState({ seqs: { ...(this.state.seqs || {}), [src.dir]: top }, newest: newestTs, chats: chatState, ...(first ? { imported: { at: Date.now(), messages: total, chats: new Set(all.map((x) => x.chat)).size, kind: 'first' } } : {}) })
    if (first) this.setStatus({ importing: null }, true)
    if (fresh) this.st.lastChangeAt = Date.now()
    return fresh
  }

  // ── Shapes ──────────────────────────────────────────────────────────────
  private conv(v: Record<string, unknown>, tenant: string): Conv {
    const id = str(v.id)
    const tp = obj(v.threadProperties) || {}
    const threadType = str(tp.threadType).toLowerCase()
    const type = str(v.type).toLowerCase()
    const kind: Conv['kind'] = id.endsWith('@unq.gbl.spaces') ? 'dm'
      : threadType === 'topic' || threadType === 'space' || type === 'topic' || type === 'space' || /@thread\.(tacv2|skype)$/.test(id) ? 'channel'
      : 'group'
    const chatTitle = obj(v.chatTitle)
    const topic = teamsClientText(str(tp.topic)).text
    const title = topic || (chatTitle && !chatTitle.hasUnknownUserInShortTitle ? str(chatTitle.shortTitle) : '') || str(chatTitle?.longTitle)
    return {
      id, tenant, kind, title,
      teamName: str(tp.spaceThreadTopic) || str(tp.teamName) || undefined,
      spaceId: str(tp.spaceId) || undefined,
      horizon: horizonOf(v),
      hidden: v.isHidden === true || v.hidden === true || obj(v.properties)?.ishidden === 'true',
      raw: v,
    }
  }

  // A 1:1 chat is "19:<user a>_<user b>@unq.gbl.spaces": the other person is in its id.
  private otherInDm(c: Conv): string {
    const m = /^19:([^_@]+)_([^_@]+)@unq\.gbl\.spaces$/.exec(c.id)
    if (!m) return ''
    const me = this.accounts.find((a) => a.tenant === c.tenant)?.user
    return m[1] === me ? m[2] : m[1]
  }
  private chatKey(c: Conv): string {
    const other = c.kind === 'dm' ? this.otherInDm(c) : ''
    return other ? `${TM}${c.tenant}:${other}` : `${TM}${c.tenant}:${c.id}`
  }
  private byKey = new Map<string, Conv>()
  private chatStateOf(key: string): BridgedChatState | null {
    const c = this.byKey.get(key)
    if (!c || c.horizon === null) return null
    const incoming = this.state.chats?.[key]?.incoming || []
    return { id: key, unread: incoming.filter((t) => t > c.horizon!).length, archived: c.hidden }
  }
  private person(tenant: string, user: string, fallback: string): BridgedPerson {
    const p = this.people.get(`${tenant}:${user}`)
    return { id: `${TM}${tenant}:${user}`, name: p?.name || fallback || 'Someone', ...(p?.email ? { handle: p.email } : {}) }
  }

  private toBridged(msg: Record<string, unknown>, id: string, c: Conv, chain: string, account: Account, history: boolean): BridgedMessage | null {
    const type = str(msg.messageType)
    if (/^(ThreadActivity|Event|Control|RichText\/Media_Call)/i.test(type)) return null
    const plain = /^text$/i.test(type)
    const { text, replyTo } = teamsClientText(str(msg.content), { plain, files: obj(msg.properties)?.files })
    if (!text) return null
    const user = userOf(msg.creator) || userOf(msg.from)
    const fromMe = msg.isSentByCurrentUser === true || (!!user && user === account.user)
    const sender = fromMe ? null : this.person(c.tenant, user || 'unknown', teamsClientText(str(msg.imDisplayName)).text)
    const scope = `${TM}${c.tenant}:${c.id}`
    let title = c.title
    let members: BridgedPerson[] = sender ? [sender] : []
    if (c.kind === 'dm') {
      const other = this.otherInDm(c)
      if (other) { const p = this.person(c.tenant, other, sender?.name || c.title); members = [p]; title = p.name || title }
    } else if (c.kind === 'channel') {
      const team = c.teamName || (c.spaceId && this.convs.get(c.spaceId)?.title) || ''
      title = team ? `${team} › ${c.title || 'General'}` : c.title || 'Teams channel'
    }
    const reply = c.kind === 'channel' && chain && chain !== id ? chain : replyTo
    return {
      network: 'teams',
      chat: { id: this.chatKey(c), kind: c.kind === 'dm' ? 'dm' : 'group', title: title || (c.kind === 'dm' ? sender?.name || 'Teams chat' : 'Teams chat'), members },
      id: `${scope}/${id}`,
      from: sender ? sender.id : '',
      fromMe,
      ...(sender ? { sender } : {}),
      ts: when(msg.originalArrivalTime) || when(msg.composetime) || when(msg.composeTime) || when(msg.clientArrivalTime) || Number(id) || Date.now(),
      text,
      ...(reply ? { replyTo: `${scope}/${reply}` } : {}),
      ...(history ? { history: true } : {}),
    }
  }

  // ── Lifecycle and the contract ──────────────────────────────────────────
  start() {
    this.stopped = false
    // Only once switched on, and only by the process allowed to: the folder is never looked at by itself.
    if (this.state.enabled && !this.opts.blocked) this.run()
  }
  private run() {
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
  }

  // Nothing to sign in to: find Teams' data, check it can be read, switch on.
  async link(_opts: { phone?: string; device?: boolean; channels?: boolean } = {}): Promise<{ status: string; account?: string | null }> {
    if (this.opts.blocked) throw new LocalError(this.opts.blocked.code, this.opts.blocked.message)
    if (this.st.status === 'linked') { this.run(); return { status: 'linked', account: this.st.account ?? null } }
    try {
      this.open()
    } catch (e) {
      const err = e instanceof LocalError ? e : new LocalError('teams_unreadable', (e as Error).message)
      this.st = { ...this.st, error: { code: err.code, message: err.message } }
      throw err
    }
    const accounts = this.sources.flatMap((s) => (s.idb ? this.teamsStores(s.idb).map((x) => x.account) : []))
    const first = accounts[0]
    if (!first) {
      const err = new LocalError('teams_no_account', "Teams is on this computer but hasn't kept any chats yet. Open Teams, sign in and open a chat, then try again.")
      this.st = { ...this.st, error: { code: err.code, message: err.message } }
      throw err
    }
    this.accounts = [...new Map(accounts.map((a) => [`${a.tenant}:${a.user}`, a])).values()]
    const account = this.accounts.length > 1 ? `${this.accounts.length} Teams accounts` : `${first.tenant}:${first.user}`
    this.saveState({ enabled: true, dirs: this.opts.dirs ? undefined : this.sources.map((s) => s.dir), account, linkedAt: Date.now() })
    this.setStatus({ status: 'linked', account, connected: true, error: null }, true)
    this.run()
    return { status: 'linked', account }
  }

  async unlink() {
    await this.stop()
    this.stopped = false
    rmSync(this.stateFile, { force: true })
    this.state = {}
    this.saveState({ enabled: false })
    this.sources = []
    this.known.clear()
    this.setStatus({ status: 'unlinked', account: null, accountName: null, connected: false, error: null, importing: null, stalled: null, waiting: null, reason: 'unlinked' }, true)
  }

  async reimport(o: { days?: number | null } = {}) {
    if (this.st.status !== 'linked') throw new LocalError('not_linked', "Teams isn't connected here.")
    this.saveState({ pending: { days: o.days === null ? 0 : o.days ?? this.opts.historyDays ?? TEAMS_LOCAL_HISTORY_DAYS } })
    void this.poll(true)
    return { total: 0 }
  }

  async send(): Promise<{ id: string; ts: number }> {
    throw new LocalError('teams_read_only', 'Waffles only reads Teams. Reply in Teams itself.')
  }
}

export function teamsLocalBridge(opts: TeamsLocalOptions) {
  return new TeamsLocalBridge(opts)
}

// For checks: is this folder a Teams cache, and what's in it (counts only, no content).
export function describeTeamsCache(dir: string) {
  const idb = new IndexedDb(dir)
  const dbs = idb.databases().filter((d) => d.name.startsWith('Teams:'))
  return { databases: dbs.map((d) => ({ name: d.name.replace(/(react-web-client):[^:]+:[^:]+:/, '$1:<tenant>:<user>:'), stores: idb.stores(d.id).map((s) => s.name) })), files: readdirSync(dir).length, bytes: readdirSync(dir).reduce((n, f) => { try { return n + statSync(join(dir, f)).size } catch { return n } }, 0) }
}

// What one read-only look at a real Teams cache settles, as counts and field
// names only: no message words, no names, no ids. `waffles teams inspect`.
export function inspectTeamsCache(dir: string) {
  const idb = new IndexedDb(dir)
  const out = {
    folder: { files: 0, bytes: 0, newestWrite: null as string | null, damage: 0 },
    accounts: 0,
    stores: {} as Record<string, { records: number; undecodable: number }>,
    conversations: { total: 0, byKind: {} as Record<string, number>, byType: {} as Record<string, number>, withReadMarker: 0, hidden: 0, fields: {} as Record<string, number> },
    messages: { total: 0, deleted: 0, edited: 0, byType: {} as Record<string, number>, byKind: {} as Record<string, number>, oldest: null as string | null, newest: null as string | null, perChat: { chats: 0, median: 0, max: 0 }, olderThan: { '7d': 0, '30d': 0, '90d': 0, '365d': 0 }, fields: {} as Record<string, number>, propertyFields: {} as Record<string, number>, timeFields: {} as Record<string, number> },
    profiles: { total: 0, fields: {} as Record<string, number> },
  }
  for (const f of readdirSync(dir)) {
    try { const st = statSync(join(dir, f)); out.folder.files++; out.folder.bytes += st.size; if (!out.folder.newestWrite || st.mtime.toISOString() > out.folder.newestWrite) out.folder.newestWrite = st.mtime.toISOString() } catch {}
  }
  const count = (m: Record<string, number>, k: string) => { m[k] = (m[k] || 0) + 1 }
  const bridge = new TeamsLocalBridge({ home: join(tmpdir(), 'yap-teams-inspect'), dirs: [dir] }) as unknown as { teamsStores: (i: IndexedDb) => { db: number; store: number; manager: string; storeName: string; account: Account }[]; conv: (v: Record<string, unknown>, t: string) => Conv }
  const stores = bridge.teamsStores(idb)
  out.accounts = new Set(stores.map((s) => `${s.account.tenant}:${s.account.user}`)).size
  idb.load((db, store) => stores.some((s) => s.db === db && s.store === store))
  out.folder.damage = idb.damage.length
  const convKind = new Map<string, string>()
  const perChat = new Map<string, number>()
  let oldest = Infinity, newest = 0
  const now = Date.now()
  for (const s of [...stores].sort((a, b) => (a.manager === 'conversation-manager' ? -1 : b.manager === 'conversation-manager' ? 1 : 0))) {
    const st = (out.stores[`${s.manager}/${s.storeName}`] ||= { records: 0, undecodable: 0 })
    for (const r of idb.records(s.db, s.store)) {
      st.records++
      let v: Record<string, unknown> | null = null
      try { v = obj(r.value()) } catch { st.undecodable++; continue }
      if (!v) continue
      if (s.manager === 'profiles') { out.profiles.total++; for (const k of Object.keys(v)) count(out.profiles.fields, k); continue }
      if (s.manager === 'conversation-manager') {
        const c = bridge.conv(v, s.account.tenant)
        convKind.set(c.id, c.kind)
        out.conversations.total++
        count(out.conversations.byKind, c.kind)
        count(out.conversations.byType, `${str(v.type) || '?'}/${str(obj(v.threadProperties)?.threadType) || '?'}`)
        if (c.horizon !== null) out.conversations.withReadMarker++
        if (c.hidden) out.conversations.hidden++
        for (const k of Object.keys(v)) count(out.conversations.fields, k)
        continue
      }
      const map = obj(v.messageMap)
      if (!map) continue
      const conv = str(v.conversationId)
      for (const raw of Object.values(map)) {
        const m = obj(raw)
        if (!m) continue
        out.messages.total++
        for (const k of Object.keys(m)) count(out.messages.fields, k)
        const props = obj(m.properties)
        for (const k of Object.keys(props || {})) count(out.messages.propertyFields, k)
        for (const k of ['originalArrivalTime', 'composetime', 'composeTime', 'clientArrivalTime']) if (m[k] !== undefined) count(out.messages.timeFields, `${k}:${typeof m[k]}`)
        if (when(props?.deletetime) > 0) out.messages.deleted++
        if (when(props?.edittime) > 0) out.messages.edited++
        count(out.messages.byType, str(m.messageType) || '?')
        count(out.messages.byKind, convKind.get(conv) || 'unknown conversation')
        const t = when(m.originalArrivalTime) || when(m.composetime) || when(m.composeTime)
        if (t) {
          oldest = Math.min(oldest, t); newest = Math.max(newest, t)
          for (const [k, d] of [['7d', 7], ['30d', 30], ['90d', 90], ['365d', 365]] as const) if (t < now - d * 86400_000) out.messages.olderThan[k]++
        }
        perChat.set(conv, (perChat.get(conv) || 0) + 1)
      }
    }
  }
  const counts = [...perChat.values()].sort((a, b) => a - b)
  out.messages.perChat = { chats: counts.length, median: counts[Math.floor(counts.length / 2)] || 0, max: counts[counts.length - 1] || 0 }
  if (newest) { out.messages.oldest = new Date(oldest).toISOString(); out.messages.newest = new Date(newest).toISOString() }
  return out
}
