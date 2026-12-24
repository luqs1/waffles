// The local WhatsApp bridge on Windows: activity only, no message text.
//
// WhatsApp for Windows (since December 2025) is WhatsApp Web inside Edge
// WebView2. It keeps every message in IndexedDB, in its package folder:
//
//   %LOCALAPPDATA%\Packages\5319275A.WhatsAppDesktop_<id>\LocalCache\EBWebView\
//     Default\IndexedDB\https_web.whatsapp.com_0.indexeddb.leveldb
//
// The `model-storage` database there has a `message` store whose records
// keep, in plain fields, who wrote what kind of message, when, and in which
// chat. The words themselves (and captions) are in `msgRowOpaqueData`,
// encrypted with a key WhatsApp keeps for itself. Waffles does not recover
// that key (docs/windows.md says what doing so would take). So on Windows
// this bridge carries activity: a message from Sam in "Family" at 09:14, a
// photo from Ana, unread counts and archive state as WhatsApp has them. Each
// message's text is what kind it is ("[Message]", "[Photo]"), and the
// status says so (`activityOnly`, `note`).
//
// Reading only. The LevelDB files are read with ../lib (never locked, never
// written); a cursor on LevelDB's sequence number, kept in
// bridges/whatsapp-windows/state.json, says what has been handed over.
// Messages are not kept in memory: a real store is hundreds of megabytes.
// The first import reads every file once; after that only the files that
// changed (the log, new tables) are read, for records past the cursor.
// Contacts, chats and group names (small) are kept, through ../lib's IndexedDb.
// Message ids are `wa:<stanza id>` and chat ids `wa:<jid>` with WhatsApp
// Web's @c.us written @s.whatsapp.net, as the other WhatsApp bridges do.

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { blobPath, decodeEnvelope, decodeKey, IdbError, makePrefix, parseBlobList, openIndexedDb, readPrefix, type IndexedDb } from '../lib/indexeddb'
import { dataFiles, hexKey, LevelDbFolder, newest, parseLog, parseTable, readVarint, type LevelRecord } from '../lib/leveldb'
import { writePrivate } from '../paths'
import type { Bridge, BridgeBatch, BridgedChatState, BridgedMessage, BridgedPerson, BridgeStatus } from './types'

export const WHATSAPP_PACKAGE = '5319275A.WhatsAppDesktop_'
export const ACTIVITY_NOTE = "Activity only on Windows: who wrote, when, and in which chat. WhatsApp for Windows encrypts message text, so Waffles can't read it."
// The first import reads all of it, as on the Mac (whatsapp-local.ts HISTORY_DAYS).
export const HISTORY_DAYS = 0
const LEVELDB = 'https_web.whatsapp.com_0.indexeddb.leveldb'

// The IndexedDB folder of WhatsApp for Windows, or of a fixture (WAFFLES_WA_DIR,
// which tests point nowhere so they never read real chats).
export function defaultWindowsStoreDir(env = process.env): string {
  if (env.WAFFLES_WA_DIR) return env.WAFFLES_WA_DIR
  const packages = join(env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'Packages')
  let pkg = ''
  try { pkg = readdirSync(packages).find((n) => n.startsWith(WHATSAPP_PACKAGE)) || '' } catch {}
  return join(packages, pkg || `${WHATSAPP_PACKAGE}cv1g1gvanyjgm`, 'LocalCache', 'EBWebView', 'Default', 'IndexedDB')
}

// Is this folder WhatsApp for Windows' (the IndexedDB folder, or its LevelDB folder)?
export const isWindowsStore = (dir: string) => /\.leveldb[\\/]*$/i.test(dir) || /IndexedDB[\\/]*$/i.test(dir) || existsSync(join(dir, LEVELDB))

// Is WhatsApp for Windows' data really on this computer? isWindowsStore goes by the
// folder's name, and defaultWindowsStoreDir names one even when the app isn't installed.
export const hasWindowsStore = (env = process.env) => existsSync(join(defaultWindowsStoreDir(env), LEVELDB))

// What each kind of message is called. Kinds not here (group notices, call
// logs, security notices, protocol messages) are left out, as on the Mac.
const KINDS: Record<string, string> = {
  chat: 'Message', image: 'Photo', video: 'Video', ptt: 'Voice message', audio: 'Audio', document: 'Document',
  sticker: 'Sticker', vcard: 'Contact', multi_vcard: 'Contacts', location: 'Location', poll_creation: 'Poll', event_creation: 'Event',
}

// A WhatsApp Web message key: `<fromMe>_<chat jid>_<stanza id>[_<participant>]`.
export function parseMsgKey(id: string): { fromMe: boolean; chat: string; stanza: string; participant: string | null } | null {
  const m = /^(true|false)_([^_]+)_([^_]+)(?:_(.+))?$/.exec(id)
  return m ? { fromMe: m[1] === 'true', chat: m[2], stanza: m[3], participant: m[4] || null } : null
}
// @c.us is WhatsApp Web's spelling of @s.whatsapp.net; a device suffix (:12) is dropped.
export const normJid = (jid: string) => jid.replace(/:\d+(?=@)/, '').replace(/@c\.us$/, '@s.whatsapp.net')
const phoneOfJid = (jid: string) => (/^\d+@s\.whatsapp\.net$/.test(jid) ? jid.split('@')[0] : '')
const isDm = (jid: string) => /@(s\.whatsapp\.net|lid)$/.test(jid)
const isGroup = (jid: string) => /@g\.us$/.test(jid)
const str = (v: unknown) => (typeof v === 'string' ? v.replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '').trim() : '')
const jidOf = (v: unknown): string => (typeof v === 'string' ? v : v && typeof v === 'object' && typeof (v as any)._serialized === 'string' ? (v as any)._serialized : '')

const STORES = ['message', 'chat', 'contact', 'group-metadata']
const BLOBS = 'message-blobs'
type Named = { seq: number; gone?: boolean; name?: string; shortName?: string; pushname?: string; verifiedName?: string; displayNameLID?: string; phoneNumber?: string; subject?: string; unread?: number; archive?: boolean }
type Slim = { id: string; type: string; t: number; author?: string; quotedStanzaID?: string }

class BridgeError extends Error {
  constructor(public code: string, message: string) { super(message) }
}

type State = {
  enabled?: boolean
  cursor?: number // the newest LevelDB sequence number of a message handed over (or passed)
  cursorTs?: number // the newest message time (s) handed over: older ones turning up later are history
  pending?: { days: number } | null // a reimport asked for
  bounds?: { days: number }
  imported?: { at: number; messages: number; chats: number; kind: string }
  account?: string | null
}

export type WhatsAppWindowsOptions = {
  home: string
  log?: (...a: unknown[]) => void
  dataDir?: string // the IndexedDB folder (tests: a fixture)
  pollMs?: number // how often to look at the files (default 2 s)
  historyDays?: number // how far back the first import goes (default 0: everything)
  batch?: number // messages per batch handed over (default 1000)
}

export class WhatsAppWindowsBridge implements Bridge {
  readonly network = 'whatsapp' as const
  // How connecting it looks (./choice.ts).
  readonly source = 'personal' as const
  private dir: string
  private stateFile: string
  private dataDir: string
  private log: (...a: unknown[]) => void
  private st: BridgeStatus
  private state: State
  private model = 0 // model-storage's database id (0: not looked up yet)
  private storeOf = new Map<string, string>() // a record key's prefix (hex) → which of WhatsApp's stores
  private batchFns = new Set<(b: BridgeBatch) => boolean | void>()
  private msgFns = new Set<(m: BridgedMessage) => void>()
  private statusFns = new Set<(s: BridgeStatus) => void>()
  private timer: ReturnType<typeof setInterval> | null = null
  private running: Promise<number> | null = null
  private retry = false
  private stopped = false

  constructor(private opts: WhatsAppWindowsOptions) {
    this.dir = join(opts.home, 'bridges', 'whatsapp-windows')
    this.stateFile = join(this.dir, 'state.json')
    this.dataDir = opts.dataDir || defaultWindowsStoreDir()
    this.log = opts.log || (() => {})
    this.state = this.readState()
    this.st = {
      network: 'whatsapp', mode: 'local', readOnly: true, activityOnly: true, note: ACTIVITY_NOTE,
      status: this.state.enabled ? 'linked' : 'unlinked', account: this.state.account ?? null, accountName: null, connected: false,
    }
  }

  private get levelDir() {
    return this.dataDir.endsWith('.leveldb') ? this.dataDir : join(this.dataDir, LEVELDB)
  }

  // ── State ──────────────────────────────────────────────────────────────
  private readState(): State {
    try { const s = JSON.parse(readFileSync(this.stateFile, 'utf8')); return s && typeof s === 'object' ? s : {} } catch { return {} }
  }
  private saveState(patch: State) {
    this.state = { ...this.state, ...patch }
    mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    const tmp = `${this.stateFile}.tmp`
    writePrivate(tmp, JSON.stringify(this.state))
    renameSync(tmp, this.stateFile)
  }

  // ── Status ─────────────────────────────────────────────────────────────
  current(): BridgeStatus {
    return { ...this.st, available: existsSync(this.levelDir), problem: this.st.error?.code ?? null, import: this.st.importing ?? null, ...(this.state.imported ? { imported: this.state.imported } : {}) }
  }
  async status() { return this.current() }
  private setStatus(patch: Partial<BridgeStatus>) {
    const prev = this.st
    this.st = { ...prev, ...patch }
    if (prev.status !== this.st.status || prev.connected !== this.st.connected || (prev.error?.code || '') !== (this.st.error?.code || '') || !!prev.importing !== !!this.st.importing || prev.account !== this.st.account) {
      const out = this.current()
      for (const fn of this.statusFns) try { fn(out) } catch (e) { this.log('whatsapp status listener:', e) }
    }
  }
  onStatus(fn: (s: BridgeStatus) => void) { this.statusFns.add(fn); return () => { this.statusFns.delete(fn) } }
  onMessage(fn: (m: BridgedMessage) => void) { this.msgFns.add(fn); return () => { this.msgFns.delete(fn) } }
  onBatch(fn: (b: BridgeBatch) => boolean | void) { this.batchFns.add(fn); return () => { this.batchFns.delete(fn) } }

  private deliver(b: BridgeBatch): boolean {
    b.ownsUnread = true
    for (const fn of this.batchFns) {
      try { if (fn(b) === false) return false } catch (e) { this.log('whatsapp batch listener:', (e as Error).message); return false }
    }
    for (const m of b.messages) for (const fn of this.msgFns) try { fn(m) } catch {}
    return true
  }

  // ── WhatsApp's files ───────────────────────────────────────────────────
  // Which database and stores are WhatsApp's (ids that never change once made).
  private open() {
    if (this.model) return
    if (!existsSync(this.levelDir)) {
      throw new BridgeError('wa_not_installed', "WhatsApp for Windows isn't set up on this computer. Install it from the Microsoft Store, sign in on it, then try again.")
    }
    let idb: IndexedDb
    try { idb = openIndexedDb(this.levelDir) } catch (e) {
      throw new BridgeError('wa_db_unreadable', `Waffles can't read WhatsApp's files on this computer (${(e as Error).message}).`)
    }
    const model = idb.databases().find((d) => d.name === 'model-storage')
    if (!model) throw new BridgeError('wa_not_signed_in', "WhatsApp for Windows hasn't got any chats yet. Open it, sign in, then try again.")
    const ids = new Map(idb.stores(model.id).map((s) => [s.name, s.id]))
    if (!ids.get('message')) throw new BridgeError('wa_not_signed_in', "WhatsApp for Windows hasn't got any chats yet. Open it, sign in, then try again.")
    this.storeOf = new Map()
    for (const name of STORES) { const id = ids.get(name); if (id) this.storeOf.set(hexKey(makePrefix(model.id, id, 1)), name) }
    // A large value lives in a blob file; its list of blob numbers is an index-3 entry with the same key.
    this.storeOf.set(hexKey(makePrefix(model.id, ids.get('message')!, 3)), BLOBS)
    this.model = model.id
  }

  // Each record of WhatsApp's four stores in the files (or only in the files
  // that changed since the last look), one file at a time: nothing is kept
  // but what `each` keeps.
  private files = new Map<string, string>() // data file → its size and time when last read
  private filesStamp() {
    const parts: string[] = []
    for (const name of dataFiles(this.levelDir)) { try { const st = statSync(join(this.levelDir, name)); parts.push(`${name}:${st.size}:${st.mtimeMs}`) } catch {} }
    return parts.join('|')
  }
  private scan(each: (store: string, r: LevelRecord) => void, onlyChanged: boolean) {
    const storeOf = this.storeOf
    const keep = (k: Uint8Array) => { const p = readPrefix(k); return !!p && storeOf.has(hexKey(k.subarray(0, p.length))) }
    const seen = new Map<string, string>()
    for (const name of dataFiles(this.levelDir)) {
      const path = join(this.levelDir, name)
      let stamp = ''
      try { const st = statSync(path); stamp = `${st.size}:${st.mtimeMs}` } catch { continue }
      seen.set(name, stamp)
      if (onlyChanged && this.files.get(name) === stamp) continue
      let data: Uint8Array
      try { data = readFileSync(path) } catch { continue } // compacted away while we looked
      const { records } = name.endsWith('.log') ? parseLog(data, name, keep) : parseTable(data, name, keep)
      for (const r of records) {
        const store = storeOf.get(hexKey(r.key.subarray(0, readPrefix(r.key)!.length)))!
        if (store === BLOBS) { this.noteBlobs(r); continue }
        each(store, r)
      }
    }
    this.files = seen
  }
  private blobLists = new Map<string, { seq: number; numbers: number[] }>() // message key (hex) → its blob files
  private noteBlobs(r: LevelRecord) {
    const k = hexKey(r.key.subarray(readPrefix(r.key)!.length))
    if ((this.blobLists.get(k)?.seq ?? -1) >= r.seq) return
    if (!r.live) { this.blobLists.delete(k); return }
    try { this.blobLists.set(k, { seq: r.seq, numbers: parseBlobList(r.value) }) } catch {}
  }
  private decode(r: LevelRecord): any {
    const [, p] = readVarint(r.value, 0)
    const blobDir = this.levelDir.replace(/\.leveldb$/, '.blob')
    return decodeEnvelope(r.value.subarray(p), (index) => {
      const n = this.blobLists.get(hexKey(r.key.subarray(readPrefix(r.key)!.length)))?.numbers[index]
      if (n === undefined || n < 0) throw new Error('no blob list for this value (yet)')
      return readFileSync(blobPath(blobDir, this.model, n))
    })
  }
  private keyOf(r: LevelRecord): string {
    try { return String(decodeKey(r.key.subarray(readPrefix(r.key)!.length))[0]) } catch { return '' }
  }

  // The owner's own number, from WhatsApp Web's Local Storage (`last-wid-md`: "<digits>:<device>@c.us").
  private readAccount(): string | null {
    const dir = join(this.dataDir.replace(/[\\/][^\\/]*\.leveldb$/, ''), '..', 'Local Storage', 'leveldb')
    if (!existsSync(dir)) return null
    try {
      for (const r of newest(new LevelDbFolder(dir).read().records).values()) {
        if (!r.live || !Buffer.from(r.key).toString('latin1').endsWith('last-wid-md')) continue
        const m = /(\d{6,})(?::\d+)?@c\.us/.exec(Buffer.from(r.value).toString('latin1').replace(/\0/g, ''))
        if (m) return `+${m[1]}`
      }
    } catch {}
    return null
  }

  // ── Names ──────────────────────────────────────────────────────────────
  // Contacts, group names and chats, kept small (only what is used) and up
  // to date from the records that pass by: newest version wins.
  private names = { contact: new Map<string, Named>(), 'group-metadata': new Map<string, Named>(), chat: new Map<string, Named>() }
  private noteName(store: string, r: LevelRecord): boolean {
    const map = this.names[store as keyof typeof this.names]
    if (!map) return false
    const key = normJid(this.keyOf(r))
    if (!key || (map.get(key)?.seq ?? -1) >= r.seq) return false
    if (!r.live) { map.set(key, { seq: r.seq, gone: true }); return true }
    let v: any
    try { v = this.decode(r) } catch { return false }
    const pick = (k: string) => (typeof v?.[k] === 'string' ? v[k] : undefined)
    map.set(key, {
      seq: r.seq,
      name: pick('name'), shortName: pick('shortName'), pushname: pick('pushname'), verifiedName: pick('verifiedName'), displayNameLID: pick('displayNameLID'),
      phoneNumber: pick('phoneNumber') || jidOf(v?.phoneNumber) || undefined, subject: pick('subject'),
      unread: typeof v?.unreadCount === 'number' ? v.unreadCount : 0, archive: !!v?.archive,
    })
    return true
  }
  private named(store: keyof typeof this.names, jid: string): Named | undefined {
    const n = this.names[store].get(jid)
    return n && !n.gone ? n : undefined
  }
  private phoneOf(jid: string): string {
    const direct = phoneOfJid(jid)
    if (direct) return direct
    const pn = this.named('contact', jid)?.phoneNumber
    return pn ? (/^(\d{6,})/.exec(pn.replace(/^\+/, ''))?.[1] || '') : ''
  }
  // The name WhatsApp shows: saved in the address book, else their own (push) name, else their number.
  private nameOf(jid: string): string {
    const c = this.named('contact', jid)
    return str(c?.name) || str(c?.shortName) || str(c?.pushname) || str(c?.verifiedName) || str(c?.displayNameLID) || ''
  }
  private person(jid: string): BridgedPerson {
    const phone = this.phoneOf(jid)
    return { id: `wa:${jid}`, name: this.nameOf(jid) || (phone ? `+${phone}` : 'Someone'), handle: phone ? `+${phone}` : undefined }
  }
  private titleOf(jid: string): string {
    if (isGroup(jid)) return str(this.named('group-metadata', jid)?.subject) || str(this.named('chat', jid)?.name) || 'WhatsApp group'
    const p = this.person(jid)
    return p.name === 'Someone' ? 'WhatsApp' : p.name
  }

  // ── Records → messages ─────────────────────────────────────────────────
  toBridged(v: any, history: boolean): BridgedMessage | null {
    const key = parseMsgKey(String(v?.id || ''))
    const kind = KINDS[String(v?.type)]
    if (!key || !kind || typeof v.t !== 'number') return null
    const chat = normJid(key.chat)
    if (!isDm(chat) && !isGroup(chat)) return null // channels, broadcasts, status, bots
    const group = isGroup(chat)
    const title = this.titleOf(chat)
    let sender: BridgedPerson | undefined
    if (!key.fromMe) {
      const who = normJid(group ? (key.participant || jidOf(v.author) || '') : chat)
      sender = who ? this.person(who) : { id: `wa:${chat}/unknown`, name: 'Someone' }
    }
    return {
      network: 'whatsapp',
      chat: { id: `wa:${chat}`, kind: group ? 'group' : 'dm', title, members: group ? (sender ? [sender] : []) : [this.person(chat)] },
      id: `wa:${key.stanza}`,
      from: sender ? sender.id : '',
      fromMe: key.fromMe,
      ...(sender ? { sender } : {}),
      ts: Math.round(v.t * 1000),
      text: `[${kind}]`,
      ...(typeof v.quotedStanzaID === 'string' && v.quotedStanzaID ? { replyTo: `wa:${v.quotedStanzaID}` } : {}),
      ...(history ? { history: true } : {}),
    }
  }
  // What toBridged needs of a message record, and no more.
  private slim(v: any): Slim | null {
    if (!v || typeof v.id !== 'string' || typeof v.t !== 'number') return null
    return { id: v.id, type: String(v.type), t: v.t, ...(v.author ? { author: jidOf(v.author) } : {}), ...(typeof v.quotedStanzaID === 'string' ? { quotedStanzaID: v.quotedStanzaID } : {}) }
  }

  // ── Following the files ────────────────────────────────────────────────
  poll(force = false): Promise<number> {
    if (this.running) return this.running
    const run = this.look(force).finally(() => { this.running = null })
    this.running = run
    return run
  }

  private lastStamp = ''
  private async look(force: boolean): Promise<number> {
    if (this.st.status !== 'linked' || this.stopped) return 0
    if (!this.deliver({ network: 'whatsapp', messages: [] })) { this.retry = true; this.setStatus({ waiting: 'The node is not taking messages yet.' }); return 0 }
    let n = 0
    try {
      this.open()
      const stamp = this.filesStamp()
      const needsImport = !!this.state.pending || typeof this.state.cursor !== 'number'
      if (stamp === this.lastStamp && !force && !this.retry && !needsImport) return 0
      this.retry = false
      const changedChats = new Set<string>()
      if (needsImport) n = await this.importHistory(changedChats)
      else n = this.readNew(changedChats)
      if (!this.retry) this.syncChats(needsImport ? null : changedChats)
      if (!this.retry) this.lastStamp = stamp
      if (!this.st.connected || this.st.error || this.st.waiting) this.setStatus({ connected: true, error: null, waiting: null })
    } catch (e) {
      const err = e instanceof BridgeError ? e : new BridgeError(e instanceof IdbError ? 'wa_db_unreadable' : 'wa_read_failed', (e as Error).message)
      if (this.st.error?.code !== err.code) this.log(`whatsapp: ${err.code}: ${err.message}`)
      this.model = 0
      this.files.clear()
      this.setStatus({ connected: false, error: { code: err.code, message: err.message } })
    }
    return n
  }

  private bounds() {
    const env = process.env.WAFFLES_WA_HISTORY_DAYS
    const days = this.state.pending?.days ?? this.state.bounds?.days ?? this.opts.historyDays ?? (env === undefined || env === '' ? undefined : /^all$/i.test(env) ? 0 : Number(env))
    return { days: Number.isFinite(days) && (days as number) >= 0 ? Math.floor(days as number) : HISTORY_DAYS }
  }

  // Every file once: names first-hand, and the newest version of each
  // message, made small at once. Then everything in the bounds, oldest
  // first, as history (messages already in the node are left as they are).
  private async importHistory(changedChats: Set<string>): Promise<number> {
    const b = this.bounds()
    const since = b.days ? Date.now() / 1000 - b.days * 86400 : 0
    let top = 0
    let topTs = 0
    const latest = new Map<string, { seq: number; v: Slim | null }>()
    const later: LevelRecord[] = []
    this.scan((store, r) => {
      if (store !== 'message') { if (this.noteName(store, r) && store === 'chat') changedChats.add(normJid(this.keyOf(r))); return }
      top = Math.max(top, r.seq)
      const k = hexKey(r.key)
      if ((latest.get(k)?.seq ?? -1) >= r.seq) return
      let v: Slim | null = null
      if (r.live) try { v = this.slim(this.decode(r)) } catch { later.push(r) }
      latest.set(k, { seq: r.seq, v })
    }, false)
    // Values in blob files whose list came later in the scan.
    for (const r of later) { const k = hexKey(r.key); if (latest.get(k)?.seq === r.seq) try { latest.set(k, { seq: r.seq, v: this.slim(this.decode(r)) }) } catch {} }
    const messages: BridgedMessage[] = []
    for (const x of latest.values()) {
      if (!x.v) continue
      topTs = Math.max(topTs, x.v.t)
      if (x.v.t < since) continue
      const m = this.toBridged(x.v, true)
      if (m) messages.push(m)
    }
    latest.clear()
    messages.sort((a, b) => a.ts - b.ts)
    const kind = this.state.pending ? 'reimport' : 'first'
    const chats = new Set(messages.map((m) => m.chat.id)).size
    this.log(`whatsapp: ${kind === 'first' ? 'first import' : 'import'}: ${messages.length} messages from ${chats} chats (${b.days ? `the last ${b.days} days` : 'all history'}; activity only)`)
    const size = Math.max(1, this.opts.batch ?? 1000)
    this.setStatus({ importing: { done: 0, total: messages.length } })
    for (let i = 0; i < messages.length; i += size) {
      if (this.stopped) return i
      if (!this.deliver({ network: 'whatsapp', messages: messages.slice(i, i + size), history: true })) { this.retry = true; this.files.clear(); this.setStatus({ importing: null }); return i }
      this.st.importing = { done: Math.min(i + size, messages.length), total: messages.length }
      await Bun.sleep(5)
    }
    this.saveState({ cursor: top, cursorTs: topTs, pending: null, ...(this.state.pending ? { bounds: b } : {}), imported: { at: Date.now(), messages: messages.length, chats, kind }, account: this.state.account ?? null })
    this.setStatus({ importing: null })
    return messages.length
  }

  // Records written since the cursor, from the files that changed: new
  // messages, and messages deleted (for everyone: rewritten as `revoked`;
  // for me: the record goes). A message re-written for another reason (a
  // tick, a reaction) is already in the node, which knows it by id; one older
  // than what we had seen (history arriving from the phone) comes in as
  // history, never as a new arrival. After a start every file is read once.
  private readNew(changedChats: Set<string>): number {
    const cursor = this.state.cursor || 0
    const after = new Map<string, LevelRecord>()
    this.scan((store, r) => {
      if (store !== 'message') { if (this.noteName(store, r) && store === 'chat') changedChats.add(normJid(this.keyOf(r))); return }
      if (r.seq <= cursor) return
      const k = hexKey(r.key)
      const had = after.get(k)
      if (!had || r.seq > had.seq) after.set(k, r)
    }, true)
    if (!after.size) return 0
    let top = cursor
    let topTs = this.state.cursorTs || 0
    const fresh: Slim[] = []
    const removed: string[] = []
    for (const r of after.values()) {
      top = Math.max(top, r.seq)
      if (!r.live) { const k = parseMsgKey(this.keyOf(r)); if (k) removed.push(`wa:${k.stanza}`); continue }
      let v: Slim | null = null
      try { v = this.slim(this.decode(r)) } catch {}
      if (!v) continue
      if (v.type === 'revoked') { const k = parseMsgKey(v.id); if (k) removed.push(`wa:${k.stanza}`); continue }
      fresh.push(v)
    }
    fresh.sort((a, b) => a.t - b.t)
    const messages: BridgedMessage[] = []
    for (const v of fresh) {
      const m = this.toBridged(v, v.t < (this.state.cursorTs || 0) - 600)
      if (m) messages.push(m)
      topTs = Math.max(topTs, v.t)
    }
    if ((messages.length || removed.length) && !this.deliver({ network: 'whatsapp', messages, ...(removed.length ? { removed } : {}) })) { this.retry = true; this.files.clear(); return 0 }
    this.saveState({ cursor: top, cursorTs: topTs })
    return messages.filter((m) => !m.history).length
  }

  // WhatsApp's own unread counts and archive flags: all of them after an
  // import or a start, then those of chats whose record changed.
  private chatsSent = false
  private syncChats(changed: Set<string> | null) {
    const all = !changed || !this.chatsSent
    const chats: BridgedChatState[] = []
    for (const [jid, c] of this.names.chat) {
      if (c.gone || !(isDm(jid) || isGroup(jid)) || (!all && !changed!.has(jid))) continue
      const n = c.unread || 0
      chats.push({ id: `wa:${jid}`, unread: n < 0 ? 1 : n, archived: !!c.archive })
    }
    if (chats.length && !this.deliver({ network: 'whatsapp', messages: [], chats })) { this.retry = true; return }
    this.chatsSent = true
  }

  // ── Lifecycle and the Bridge contract ──────────────────────────────────
  start() {
    this.stopped = false
    if (this.state.enabled) return this.run()
    // Never set up here, and WhatsApp's files are on this computer: switch on by itself (reading only).
    if (this.state.enabled === undefined && existsSync(this.levelDir)) this.link().catch((e) => this.log('whatsapp: not switched on:', (e as Error).message))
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

  async link() {
    if (this.st.status === 'linked') { this.run(); return { status: 'linked', account: this.st.account ?? null } }
    try { this.open() } catch (e) {
      const err = e instanceof BridgeError ? e : new BridgeError('wa_link_failed', (e as Error).message)
      this.st = { ...this.st, error: { code: err.code, message: err.message } }
      throw err
    }
    const account = this.readAccount()
    this.saveState({ enabled: true, account })
    this.setStatus({ status: 'linked', account, connected: true, error: null })
    this.run()
    return { status: 'linked', account, warning: ACTIVITY_NOTE }
  }

  async unlink() {
    await this.stop()
    this.stopped = false
    rmSync(this.stateFile, { force: true })
    this.state = {}
    this.saveState({ enabled: false })
    this.model = 0
    this.files.clear()
    this.lastStamp = ''
    this.chatsSent = false
    this.setStatus({ status: 'unlinked', account: null, connected: false, error: null, importing: null, reason: 'unlinked' })
  }

  async reimport(o: { days?: number | null } = {}) {
    if (this.st.status !== 'linked') throw new BridgeError('not_linked', "WhatsApp isn't connected on this computer.")
    const days = o.days === undefined ? this.bounds().days : o.days === null ? 0 : Math.max(0, Math.floor(Number(o.days) || 0))
    await this.running?.catch(() => {})
    this.saveState({ pending: { days } })
    // How many: what the import will hand over, counted the same way (it reads every file).
    let total = 0
    try {
      this.open()
      const since = days ? Date.now() / 1000 - days * 86400 : 0
      const latest = new Map<string, { seq: number; v: Slim | null }>()
      this.scan((store, r) => {
        if (store !== 'message') return void this.noteName(store, r)
        const k = hexKey(r.key)
        if ((latest.get(k)?.seq ?? -1) >= r.seq) return
        let v: Slim | null = null
        if (r.live) try { v = this.slim(this.decode(r)) } catch {}
        latest.set(k, { seq: r.seq, v })
      }, false)
      for (const x of latest.values()) if (x.v && x.v.t >= since && this.toBridged(x.v, true)) total++
    } catch {}
    void this.poll(true)
    return { total }
  }
}

export function whatsappWindowsBridge(opts: WhatsAppWindowsOptions): WhatsAppWindowsBridge {
  return new WhatsAppWindowsBridge(opts)
}
