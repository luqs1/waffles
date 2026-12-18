// The local WhatsApp bridge: the WhatsApp Mac app is the client.
//
// Nothing is linked. WhatsApp for Mac already keeps every message in a
// database on this Mac, and already knows how to send. So:
//
//   reading  we open its database read-only (never written to) and follow new
//            rows: ChatStorage.sqlite in WhatsApp's group container, a Core
//            Data store in WAL mode. A cursor on ZWAMESSAGE.Z_PK is kept in
//            bridges/whatsapp-local/state.json, with the progress of a
//            history import. Nothing is read until someone is there to take
//            it (the node is signed in), and the cursor never passes a row
//            that wasn't taken. Recent rows are watched for edits, deletes
//            and late captions; WhatsApp's own unread counts are mirrored.
//            The database only changes while the WhatsApp app is running:
//            when it isn't, the status says so.
//   sending  the database can't send, so a small helper (yap-wa-ax,
//            node/bridges/whatsapp-local) drives the WhatsApp window through
//            the accessibility API: open the chat, check it is the right one,
//            put the text in, press Send. We then wait for the new row to
//            show up in the database and answer with its id. One send at a
//            time.
//
// Chat ids are `wa:<jid>` and message ids `wa:<stanzaId>`, the same as the
// linked-device bridge (./whatsapp.ts), so chats keep their identity.
//
// What this Mac must allow: reading another app's data (Full Disk Access)
// for the database, and Accessibility for the helper. `link` checks both and
// says which is missing.

import { Database } from 'bun:sqlite'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { writePrivate } from '../paths'
import type { Bridge, BridgeBatch, BridgedChatState, BridgedMessage, BridgedPerson, BridgeStatus } from './types'

export const WHATSAPP_APP_ID = 'net.whatsapp.WhatsApp'
// WhatsApp's group container. YAP_WA_DIR points somewhere else (tests point it nowhere, so they never read real chats).
export const defaultWhatsAppDataDir = (env = process.env) => env.YAP_WA_DIR || join(homedir(), 'Library', 'Group Containers', 'group.net.whatsapp.WhatsApp.shared')

// Core Data counts seconds from 2001-01-01.
const APPLE_EPOCH = 978307200
const WA = 'wa:'
const waId = (s: string) => `${WA}${s}`
const DM = 0
const GROUP = 1
// Plain text, and text with a link preview.
const TEXT_TYPES = '0, 7'
const TEXT = new Set([0, 7])
// Photos, files and the like come through as a word for what they are, with
// the caption when there is one: "[Photo] look at this". The file itself
// stays in WhatsApp. Calls, "X joined" and other system lines are left out,
// and so are chats with WhatsApp's own AI (…@bot), statuses, broadcasts and
// channels.
const MEDIA: Record<number, string> = { 1: 'Photo', 2: 'Video', 3: 'Voice message', 4: 'Contact', 5: 'Location', 8: 'Document', 11: 'GIF', 15: 'Sticker' }
const CAPTIONED = new Set([1, 2, 8, 11])
const DELETED = 14 // "this message was deleted"
// How far back an import goes unless told otherwise (see `bounds`): 0, all
// of it. The owner's call (2026-12-17): every chat, all time, the first time.
// Big accounts (~190,000 messages) come in a batch at a time, resumable.
export const HISTORY_DAYS = 0
// What the first import read before that, when it was left at its default.
const OLD_DEFAULT_DAYS = 365

export type HelperRequest = {
  op: 'check' | 'send' | 'open'
  prompt?: boolean // check: ask macOS to show the Accessibility prompt
  kind?: 'dm' | 'group'
  title?: string // the chat's name as WhatsApp shows it
  self?: boolean // the "message yourself" chat
  phone?: string // digits; DMs only: opened with whatsapp://send?phone=
  uniqueTitle?: boolean // no other chat has this name
  recent?: string[] // the chat's latest texts, newest first: what must be on screen
  draft?: string // what the person had typed there and not sent: put back afterwards
  text?: string
}
export type HelperResult = {
  ok: boolean
  code?: string
  message?: string
  trusted?: boolean
  installed?: boolean
  running?: boolean
  locked?: boolean
  version?: string
  steps?: string[]
  [k: string]: unknown
}

export type WhatsAppLocalOptions = {
  home: string
  log?: (...a: unknown[]) => void
  // WhatsApp's group container. Tests point this at a fixture.
  dataDir?: string
  // Sending through the WhatsApp app. Off unless asked for (YAP_WA_SEND=1,
  // or a helper given here): people answer in WhatsApp itself, and Waffles
  // only reads. Read-only needs no Accessibility and no helper.
  send?: boolean
  // The send helper, as a command. Defaults to findHelper().
  helper?: string[]
  // Or the helper as a function (tests).
  runHelper?: (req: HelperRequest) => Promise<HelperResult>
  // The account, when it can't be read from WhatsApp's preferences (tests).
  account?: { jid: string; name?: string }
  pollMs?: number // how often to look at the database files
  // How much history an import brings in. 0 means no limit. Defaults: all
  // of it, every chat, every message (YAP_WA_HISTORY_DAYS,
  // YAP_WA_HISTORY_PER_CHAT and YAP_WA_HISTORY_CHATS change them, and so does
  // `waffles whatsapp reimport --days N | --all`).
  historyDays?: number // only chats and messages this recent…
  historyPerChat?: number // …at most this many messages per chat…
  historyChats?: number // …from at most this many chats, the most recent first
  batch?: number // an import hands over this many messages at a time (default 1000)
  yieldMs?: number // …and waits this long between batches so the node can answer (default 5)
  refreshDays?: number // rows this recent are watched for edits and deletes (default 3)
  appRunning?: () => boolean | null // is the WhatsApp app running? (tests; default: ask the system)
  quietAfterMs?: number // app open but nothing written for this long (awake): say so (default 6 hours)
  sendTimeoutMs?: number // how long to wait for a sent message to appear in the database
  helperTimeoutMs?: number
  // This process may not read WhatsApp's files (mac.ts: on a Mac only
  // yapping.app's node does). The bridge then never touches them, not even
  // to look whether they exist, and says why in its status.
  blocked?: { code: string; message: string } | null
}

// Where yap-wa-ax lives: $YAP_WA_AX_BIN, or beside the running `waffles` binary
// (~/.yapping/bin/yap-wa-ax once installed, or dist/yap-wa-ax-darwin-<arch>).
export function findHelper(env = process.env): string[] | null {
  if (env.YAP_WA_AX_BIN) return existsSync(env.YAP_WA_AX_BIN) ? [env.YAP_WA_AX_BIN] : null
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64'
  const dirs = [dirname(process.execPath), join(import.meta.dir, '..', '..', 'dist')]
  for (const dir of dirs) {
    for (const name of ['yap-wa-ax', `yap-wa-ax-darwin-${arch}`]) {
      const p = join(dir, name)
      if (existsSync(p)) return [p]
    }
  }
  return null
}

// A name as people should see it: without the invisible direction marks
// WhatsApp wraps names and numbers in.
export function cleanName(v: unknown): string {
  return String(v ?? '').replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '').replace(/\u00a0/g, ' ').trim()
}
const isNumber = (s: string) => /^\+?[\d\s().-]{6,}$/.test(s)

// What to do when macOS won't let us read WhatsApp's files: which program to
// let in, by its exact path (a bare binary never shows up in the list by itself).
export function accessHint(exe = process.execPath, env = process.env): string {
  // Started by yapping.app: the app is what System Settings lists, and it has its own walk-through.
  if (env.YAP_APP) return 'Open System Settings › Privacy & Security › Full Disk Access and switch Waffles on, then try again.'
  // Inside an app bundle, the thing to let in is the app.
  const app = /^(.*?\.app)\/Contents\//.exec(exe)?.[1]
  if (app) return `Open System Settings › Privacy & Security › Full Disk Access and switch on ${app.split('/').pop()!.replace(/\.app$/, '')} (if it isn't listed: click +, press ⌘⇧G, paste ${app}), then try again.`
  return `Open System Settings › Privacy & Security › Full Disk Access, click +, press ⌘⇧G, paste ${exe} and add it (switch it on if it is already listed), then try again.`
}

class BridgeError extends Error {
  constructor(public code: string, message: string) {
    super(message)
  }
}

type Bounds = { days: number; perChat: number; chats: number } // 0: no limit
// A history import under way: which chats are still to do (most recent
// first), how far into the first of them we are, and how much is in.
// `before`/`taken`: how far into the chat at the head of the queue we are
// (rows are read newest-written first, below `before`).
type ImportState = { kind: 'first' | 'reimport'; days?: number; top: number; since: number | null; perChat: number; queue: number[]; before: number; taken: number; done: number; total: number; chats: number; startedAt: number }
type State = {
  enabled?: boolean
  cursor?: number // the newest row handed over (or deliberately left out); anything but a positive whole number means "import first"
  account?: string | null
  accountName?: string | null
  linkedAt?: number
  import?: ImportState | null
  pending?: Bounds | null // a reimport asked for and not yet planned
  bounds?: Bounds // what the last import was asked to cover
  imported?: { at: number; messages: number; chats: number; kind: string; days?: number } // days: what it covered (0: all); absent from builds before the default became everything
}
type Row = {
  pk: number; opt: number | null; type: number; me: number; text: string | null; date: number; sid: string | null; caption: string | null
  jid: string; chat: string | null; stype: number; removed: number | null; memberJid: string | null; memberName: string | null; memberFirst: string | null
}
type Seen = { opt: number; sid: string | null; date: number }

const validCursor = (c: unknown): c is number => typeof c === 'number' && Number.isInteger(c) && c > 0

const MSG_SELECT = `
  SELECT m.Z_PK pk, m.Z_OPT opt, m.ZMESSAGETYPE type, m.ZISFROMME me, m.ZTEXT text, m.ZMESSAGEDATE date, m.ZSTANZAID sid, i.ZTITLE caption,
         s.ZCONTACTJID jid, s.ZPARTNERNAME chat, s.ZSESSIONTYPE stype, s.ZREMOVED removed,
         g.ZMEMBERJID memberJid, g.ZCONTACTNAME memberName, g.ZFIRSTNAME memberFirst
  FROM ZWAMESSAGE m
  JOIN ZWACHATSESSION s ON s.Z_PK = m.ZCHATSESSION
  LEFT JOIN ZWAGROUPMEMBER g ON g.Z_PK = m.ZGROUPMEMBER
  LEFT JOIN ZWAMEDIAITEM i ON i.Z_PK = m.ZMEDIAITEM`
const CHAT_WHERE = `s.ZSESSIONTYPE IN (${DM}, ${GROUP}) AND IFNULL(s.ZREMOVED, 0) = 0 AND s.ZCONTACTJID IS NOT NULL AND s.ZCONTACTJID NOT LIKE '%@bot'`
const MSG_WHERE = `((m.ZMESSAGETYPE IN (${TEXT_TYPES}) AND m.ZTEXT IS NOT NULL AND m.ZTEXT != '') OR m.ZMESSAGETYPE IN (${Object.keys(MEDIA).join(', ')}))
  AND m.ZSTANZAID IS NOT NULL AND ${CHAT_WHERE}`

const phoneOfJid = (jid: string) => (/^\d+@s\.whatsapp\.net$/.test(jid) ? jid.split('@')[0] : '')
// WhatsApp trims what you type; compare what was asked with what was sent that way.
const sameText = (a: string, b: string) => a.trim().replace(/\r\n/g, '\n') === b.trim().replace(/\r\n/g, '\n')

export class WhatsAppLocalBridge implements Bridge {
  readonly network = 'whatsapp' as const
  private dir: string
  private stateFile: string
  private dataDir: string
  private dbPath: string
  private lidPath: string
  private log: (...a: unknown[]) => void
  private st: BridgeStatus
  private state: State
  private msgFns = new Set<(m: BridgedMessage) => void>()
  private batchFns = new Set<(b: BridgeBatch) => boolean | void>()
  private statusFns = new Set<(s: BridgeStatus) => void>()
  private timer: ReturnType<typeof setInterval> | null = null
  private lastStamp = ''
  private lastLook = 0
  private lastTick = 0
  private newest = 0 // the database files' latest change (ms)
  private running: Promise<number> | null = null // a look under way
  private again = false // look once more when this one ends
  private stopped = false
  private retry = false // something wasn't taken last time: offer it again
  private quietMs = 0 // how long, awake, since WhatsApp last wrote anything
  private app: { at: number; running: boolean | null } = { at: 0, running: null }
  private seen: Map<number, Seen> | null = null // recent rows as we last saw them (refresh)
  private known = new Map<string, string>() // chat id → the unread/archived state we last handed over
  private noChatState = false
  private statusAt = 0
  private sending = 0
  private queue: Promise<unknown> = Promise.resolve()
  private lidTable: { at: number; map: Map<string, string> } | null = null // <id>@lid → phone digits
  private ownSent = new Set<string>() // stanza ids we sent and already answered for
  private selfJids: Set<string> | null = null
  private names: { at: number; saved: Map<string, string>; chat: Map<string, string>; push: Map<string, string> } | null = null

  constructor(private opts: WhatsAppLocalOptions) {
    this.dir = join(opts.home, 'bridges', 'whatsapp-local')
    this.stateFile = join(this.dir, 'state.json')
    this.dataDir = opts.dataDir || defaultWhatsAppDataDir()
    this.dbPath = join(this.dataDir, 'ChatStorage.sqlite')
    this.lidPath = join(this.dataDir, 'LID.sqlite')
    this.log = opts.log || (() => {})
    this.state = this.readState()
    const im = this.state.import
    this.st = opts.blocked
      ? { network: 'whatsapp', mode: 'local', readOnly: true, status: 'unlinked', account: null, accountName: null, connected: false, error: { code: opts.blocked.code, message: opts.blocked.message } }
      : this.state.enabled
      ? { network: 'whatsapp', mode: 'local', readOnly: !this.canSend, status: 'linked', account: this.state.account ?? null, accountName: this.state.accountName ?? null, connected: false, importing: im ? { done: Math.min(im.done, im.total), total: im.total } : null }
      : { network: 'whatsapp', mode: 'local', readOnly: !this.canSend, status: 'unlinked', account: null, accountName: null, connected: false }
  }

  // ── State on disk ───────────────────────────────────────────────────────
  // A state file that can't be read (hand-edited, cut short) is not "never
  // set up": WhatsApp stays on if it was, and history is imported afresh.
  private readState(): State {
    let raw = ''
    try { raw = readFileSync(this.stateFile, 'utf8') } catch { return {} }
    try {
      const st = JSON.parse(raw)
      if (st && typeof st === 'object' && !Array.isArray(st)) {
        const im = st.import
        if (im && !(Array.isArray(im.queue) && im.queue.every(Number.isInteger) && validCursor(im.top))) delete st.import
        return st
      }
    } catch {}
    this.log('whatsapp: state.json was unreadable; starting from a fresh import')
    return /"enabled"\s*:\s*false/.test(raw) ? { enabled: false } : { enabled: true }
  }
  // Written to a new file and moved into place, so a crash never leaves half a state.
  private saveState(patch: State) {
    this.state = { ...this.state, ...patch }
    mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    const tmp = `${this.stateFile}.tmp`
    writePrivate(tmp, JSON.stringify(this.state))
    renameSync(tmp, this.stateFile)
  }

  // ── Status ──────────────────────────────────────────────────────────────
  current(): BridgeStatus {
    // `problem` and `import` say the same as `error.code` and `importing`, flat, for the Mac app's menu.
    return { ...this.st, available: this.opts.blocked ? false : existsSync(this.dbPath), problem: this.st.error?.code ?? null, import: this.st.importing ?? null, ...(this.state.imported ? { imported: this.state.imported } : {}) }
  }
  async status(): Promise<BridgeStatus> {
    return this.current()
  }
  private setStatus(patch: Partial<BridgeStatus>, force = false) {
    const prev = this.st
    const next: BridgeStatus = { ...prev, ...patch }
    if (next.status !== 'unlinked') delete next.reason
    this.st = next
    // Import progress is worth a word about twice a second, not a thousand times.
    const progressed = !!next.importing && next.importing.done !== prev.importing?.done && Date.now() - this.statusAt > 500
    const changed = force || progressed || prev.status !== next.status || prev.account !== next.account || prev.accountName !== next.accountName || prev.connected !== next.connected
      || !!prev.importing !== !!next.importing || (prev.stalled?.code || '') !== (next.stalled?.code || '') || (prev.error?.code || '') !== (next.error?.code || '')
    if (!changed) return
    this.statusAt = Date.now()
    const out = this.current()
    for (const fn of this.statusFns) try { fn(out) } catch (e) { this.log('whatsapp status listener:', e) }
  }
  onStatus(fn: (s: BridgeStatus) => void) {
    this.statusFns.add(fn)
    return () => { this.statusFns.delete(fn) }
  }
  onMessage(fn: (m: BridgedMessage) => void) {
    this.msgFns.add(fn)
    return () => { this.msgFns.delete(fn) }
  }
  onBatch(fn: (b: BridgeBatch) => boolean | void) {
    this.batchFns.add(fn)
    return () => { this.batchFns.delete(fn) }
  }
  private emit(m: BridgedMessage) {
    for (const fn of this.msgFns) try { fn(m) } catch (e) { this.log('whatsapp message listener:', e) }
  }

  // ── WhatsApp's files ────────────────────────────────────────────────────
  // Always read-only. Throws a BridgeError that says what to fix.
  private open(path = this.dbPath): Database {
    if (this.opts.blocked) throw new BridgeError(this.opts.blocked.code, this.opts.blocked.message)
    if (!existsSync(this.dataDir) && !existsSync(path)) {
      throw new BridgeError('wa_not_installed', "WhatsApp for Mac isn't set up on this Mac. Install it from the App Store, sign in on it, then try again.")
    }
    try {
      const db = new Database(path, { readonly: true })
      db.exec('PRAGMA busy_timeout = 2000')
      return db
    } catch (e) {
      const msg = (e as Error).message || ''
      if (!existsSync(path) && !/authoriz|permit|denied/i.test(msg)) {
        throw new BridgeError('wa_not_signed_in', "WhatsApp for Mac hasn't got any chats yet. Open it, sign in, then try again.")
      }
      throw new BridgeError('wa_db_unreadable', `Waffles can't read WhatsApp's messages on this Mac (${path}). ${accessHint()}`)
    }
  }

  private readAccount(): { jid: string; name?: string } | null {
    if (this.opts.account) return this.opts.account
    const plist = join(this.dataDir, 'Library', 'Preferences', 'group.net.whatsapp.WhatsApp.shared.plist')
    const get = (key: string) => {
      try {
        const r = Bun.spawnSync(['/usr/bin/plutil', '-extract', key, 'raw', '-o', '-', plist], { stdout: 'pipe', stderr: 'ignore' })
        return r.exitCode === 0 ? r.stdout.toString().trim() : ''
      } catch { return '' }
    }
    const jid = get('OwnJabberID')
    return jid ? { jid, name: get('FullUserName') || undefined } : null
  }

  // <id>@lid → phone digits, from WhatsApp's own table of accounts
  // (LID.sqlite). The whole table is read once and kept for ten minutes: a
  // lookup per message meant opening that database hundreds of thousands of
  // times during an import, and waiting whenever WhatsApp was writing to it.
  private loadLids(): Map<string, string> {
    if (this.lidTable && Date.now() - this.lidTable.at < 10 * 60_000) return this.lidTable.map
    const map = new Map<string, string>()
    if (existsSync(this.lidPath)) {
      try {
        const db = new Database(this.lidPath, { readonly: true })
        try {
          db.exec('PRAGMA busy_timeout = 500')
          for (const r of db.query('SELECT ZIDENTIFIER lid, ZPHONENUMBER p FROM ZWAZACCOUNT').all() as { lid?: string; p?: string }[]) {
            const phone = String(r.p || '').replace(/\D/g, '')
            if (r.lid && phone) map.set(r.lid, phone)
          }
        } finally { db.close() }
      } catch (e) {
        this.log('whatsapp: reading LID.sqlite:', (e as Error).message)
        // Keep what we had, and look again soon.
        if (this.lidTable) { this.lidTable.at = Date.now() - 9 * 60_000; return this.lidTable.map }
        this.lidTable = { at: Date.now() - 9.5 * 60_000, map }
        return map
      }
    }
    this.lidTable = { at: Date.now(), map }
    return map
  }
  private phoneOfLid(lid: string): string {
    return this.loadLids().get(lid) || ''
  }
  private phoneOf(jid: string): string {
    return phoneOfJid(jid) || (jid.endsWith('@lid') ? this.phoneOfLid(jid) : '')
  }
  // The owner's own jids (phone and lid): the "message yourself" chat.
  private ownJids(): Set<string> {
    if (this.selfJids) return this.selfJids
    const out = new Set<string>()
    const jid = this.readAccount()?.jid
    if (jid) {
      out.add(jid)
      const phone = phoneOfJid(jid)
      if (phone) for (const [lid, p] of this.loadLids()) if (p === phone) out.add(lid)
    }
    if (out.size) this.selfJids = out
    return out
  }

  // ── Names ───────────────────────────────────────────────────────────────
  // What to call someone, the way WhatsApp does: the name saved in the
  // address book, else the name on their direct chat, else the name they
  // gave themselves (their push name), else their number. The per-message
  // ZPUSHNAME column is an encoded blob in current versions, never a name.
  private loadNames(db: Database) {
    if (this.names && Date.now() - this.names.at < 10 * 60_000) return this.names
    const saved = new Map<string, string>(), chat = new Map<string, string>(), push = new Map<string, string>()
    const contacts = join(this.dataDir, 'ContactsV2.sqlite')
    if (existsSync(contacts)) {
      try {
        const c = new Database(contacts, { readonly: true })
        try {
          for (const r of c.query('SELECT ZWHATSAPPID jid, ZLID lid, ZFULLNAME name FROM ZWAADDRESSBOOKCONTACT').all() as { jid?: string; lid?: string; name?: string }[]) {
            const name = cleanName(r.name)
            if (!name) continue
            if (r.jid) saved.set(r.jid, name)
            if (r.lid) saved.set(r.lid, name)
          }
        } finally { c.close() }
      } catch (e) { this.log('whatsapp: reading ContactsV2.sqlite:', (e as Error).message) }
    }
    try {
      for (const r of db.query(`SELECT ZCONTACTJID jid, ZPARTNERNAME name FROM ZWACHATSESSION WHERE ZSESSIONTYPE = ${DM}`).all() as { jid?: string; name?: string }[]) {
        const name = cleanName(r.name)
        if (r.jid && name && !isNumber(name)) chat.set(r.jid, name)
      }
    } catch {}
    try {
      for (const r of db.query('SELECT ZJID jid, ZPUSHNAME name FROM ZWAPROFILEPUSHNAME').all() as { jid?: string; name?: string }[]) {
        const name = cleanName(r.name)
        if (r.jid && name) push.set(r.jid, name)
      }
    } catch {}
    return (this.names = { at: Date.now(), saved, chat, push })
  }
  private nameOf(db: Database, jid: string): string {
    const n = this.loadNames(db)
    // The same person under their other id (lid ↔ phone).
    const phone = jid.endsWith('@lid') ? this.phoneOfLid(jid) : ''
    const ids = phone ? [jid, `${phone}@s.whatsapp.net`] : [jid]
    for (const m of [n.saved, n.chat, n.push]) for (const id of ids) { const v = m.get(id); if (v) return v }
    return ''
  }

  // ── Rows → messages ─────────────────────────────────────────────────────
  private person(jid: string, name: string): BridgedPerson {
    const phone = this.phoneOf(jid)
    return { id: waId(jid), name: name || (phone ? `+${phone}` : 'Someone'), handle: phone ? `+${phone}` : undefined }
  }

  // The words of a row: its text, or for a photo, a file and the like, what
  // it is and the caption under it (WhatsApp keeps captions on the media item).
  private textOf(r: Row): string {
    if (TEXT.has(r.type)) return r.text || ''
    const what = MEDIA[r.type]
    if (!what) return ''
    const caption = CAPTIONED.has(r.type) ? cleanName(r.caption) : ''
    return caption ? `[${what}] ${caption}` : `[${what}]`
  }
  // Is this row a message we carry? The same rule as MSG_WHERE, for rows read without it.
  private wanted(r: Row): boolean {
    return !!r.sid && !!r.jid && (r.stype === DM || r.stype === GROUP) && !r.removed && !r.jid.endsWith('@bot') && !!this.textOf(r)
  }

  private toBridged(db: Database, r: Row, history: boolean): BridgedMessage | null {
    const text = this.textOf(r)
    if (!r.jid || !r.sid || !text) return null
    const isGroup = r.stype === GROUP
    const phone = this.phoneOf(r.jid)
    const shown = cleanName(r.chat)
    const title = (!isGroup && (!shown || isNumber(shown)) && this.nameOf(db, r.jid)) || shown || (phone ? `+${phone}` : isGroup ? 'WhatsApp group' : 'WhatsApp')
    let sender: BridgedPerson | undefined
    if (!r.me) {
      if (isGroup) {
        const j = r.memberJid || ''
        const name = (j && this.nameOf(db, j)) || cleanName(r.memberName) || cleanName(r.memberFirst)
        sender = j ? this.person(j, name) : { id: waId(`${r.jid}/unknown`), name: name || 'Someone' }
      } else sender = this.person(r.jid, title)
    }
    return {
      network: 'whatsapp',
      chat: { id: waId(r.jid), kind: isGroup ? 'group' : 'dm', title, members: isGroup ? (sender ? [sender] : []) : [this.person(r.jid, title)] },
      id: waId(r.sid),
      from: sender ? sender.id : '',
      fromMe: !!r.me,
      ...(sender ? { sender } : {}),
      ts: Math.round((r.date + APPLE_EPOCH) * 1000),
      text,
      ...(history ? { history: true } : {}),
    }
  }

  // ── Handing things over ─────────────────────────────────────────────────
  // True when whoever listens took the batch. False ("not now": the node
  // isn't signed in, or it failed) means we keep our place and offer the same
  // things again later.
  private deliver(b: BridgeBatch): boolean {
    b.ownsUnread = !this.noChatState
    for (const fn of this.batchFns) {
      try { if (fn(b) === false) return false } catch (e) { this.log('whatsapp batch listener:', (e as Error).message); return false }
    }
    for (const m of b.messages) this.emit(m)
    return true
  }
  private holdBack() {
    this.retry = true
    if (!this.st.waiting) { this.log("whatsapp: waiting: the node isn't taking messages yet (not signed in?)"); this.setStatus({ waiting: 'The node is not taking messages yet.' }) }
  }

  // ── Following the database ──────────────────────────────────────────────
  private stamp() {
    const parts: string[] = []
    let newest = 0
    for (const p of [this.dbPath, `${this.dbPath}-wal`]) {
      try { const s = statSync(p); parts.push(`${s.mtimeMs}:${s.size}`); newest = Math.max(newest, s.mtimeMs) } catch { parts.push('-') }
    }
    this.newest = newest
    return parts.join('|')
  }

  // Is the WhatsApp app running? Its database only changes while it is.
  // Null when we can't tell (a fixture, or not a Mac). Asked every 15 seconds.
  private appRunning(): boolean | null {
    if (this.opts.appRunning) return this.opts.appRunning()
    if (process.platform !== 'darwin' || this.opts.dataDir || process.env.YAP_WA_DIR) return null
    if (Date.now() - this.app.at < 15_000) return this.app.running
    let running: boolean | null = null
    try { running = Bun.spawnSync(['/usr/bin/pgrep', '-x', 'WhatsApp'], { stdout: 'ignore', stderr: 'ignore' }).exitCode === 0 } catch {}
    this.app = { at: Date.now(), running }
    return running
  }

  // Linked and reading fine, but is anything going to arrive? Not while the
  // app is closed; and a long silence with the app open is worth a mention.
  private watch(changed: boolean, dt: number) {
    if (changed) this.quietMs = 0
    else this.quietMs += Math.min(dt, 5 * (this.opts.pollMs ?? 1000)) // time asleep doesn't count
    const running = this.appRunning()
    const quietAfter = this.opts.quietAfterMs ?? 6 * 3600_000
    let stalled: BridgeStatus['stalled'] = null
    if (running === false) stalled = { code: 'wa_app_closed', message: "WhatsApp isn't open on this Mac, so messages aren't updating. Open WhatsApp and they'll catch up." }
    else if (running === true && this.quietMs >= quietAfter) {
      const h = Math.max(1, Math.round(this.quietMs / 3600_000))
      stalled = { code: 'wa_quiet', message: `WhatsApp is open, but nothing has changed in it for ${h} hour${h === 1 ? '' : 's'}. If you're expecting messages, check that WhatsApp on this Mac is connected.` }
    }
    if ((stalled?.code || '') !== (this.st.stalled?.code || '')) {
      this.log(stalled ? `whatsapp: ${stalled.message}` : 'whatsapp: messages are updating again')
      this.setStatus({ stalled }, true)
    }
  }

  // One look at WhatsApp's database. Cheap when nothing changed: WhatsApp
  // touches the -wal file on every write, so we only query when it moved
  // (and every 30 seconds regardless). Order: rows past the cursor first
  // (what just arrived matters most), then changes to recent rows, then
  // WhatsApp's own unread counts, then the next stretch of a history import.
  // Returns how many new messages were handed over.
  poll(force = false): Promise<number> {
    if (this.running) { if (force) this.again = true; return this.running }
    const run = this.look(force).finally(() => {
      this.running = null
      if (this.again && !this.stopped) { this.again = false; void this.poll(true) }
    })
    this.running = run
    return run
  }

  private get needsImport(): boolean {
    return !!this.state.pending || !validCursor(this.state.cursor)
  }

  private async look(force: boolean): Promise<number> {
    if (this.opts.blocked) return 0
    if (this.st.status !== 'linked' || this.sending || this.stopped) return 0
    const now = Date.now()
    const stamp = this.stamp()
    const changed = stamp !== this.lastStamp
    this.watch(changed && !!this.lastStamp, this.lastTick ? now - this.lastTick : 0)
    this.lastTick = now
    if (!force && !changed && !this.retry && !this.state.import && !this.needsImport && now - this.lastLook < 30_000) return 0
    // Nobody to hand anything to yet: read nothing, move nothing.
    if (!this.deliver({ network: 'whatsapp', messages: [] })) { this.holdBack(); return 0 }
    this.retry = false
    let n = 0
    try {
      const db = this.open()
      try {
        if (this.needsImport) this.planImport(db)
        n = this.readNew(db)
        if (!this.retry) this.refresh(db)
        if (!this.retry) this.syncChats(db)
      } finally { db.close() }
      if (!this.retry) {
        this.lastStamp = stamp
        this.lastLook = Date.now()
      }
      if (changed || !this.st.lastChangeAt) this.st.lastChangeAt = Math.round(this.newest) || null
      if (!this.st.connected || this.st.error || this.st.waiting) this.setStatus({ connected: true, error: null, waiting: null })
      if (this.state.import && !this.retry) await this.runImport()
    } catch (e) {
      const err = e instanceof BridgeError ? e : new BridgeError('wa_read_failed', (e as Error).message)
      if (this.st.error?.code !== err.code) this.log(`whatsapp: ${err.code}: ${err.message}`)
      this.st = { ...this.st, error: { code: err.code, message: err.message } }
      this.setStatus({ connected: false }, true)
    }
    return n
  }

  // ── History ─────────────────────────────────────────────────────────────
  // How much history an import reads. From what was asked for last
  // (`reimport`, kept in state.json), else this bridge's options, else the
  // environment, else: everything, every chat, every message.
  // 0 (or "all") means no limit.
  private bounds(): Bounds {
    const env = (k: string) => { const v = process.env[k]; return v === undefined || v === '' ? undefined : /^all$/i.test(v) ? 0 : Number(v) }
    const pick = (...v: (number | null | undefined)[]) => { for (const x of v) if (x !== undefined && x !== null && Number.isFinite(x) && x >= 0) return Math.floor(x); return undefined }
    const p: Partial<Bounds> = this.state.pending || this.state.bounds || {}
    return {
      days: pick(p.days, this.opts.historyDays, env('YAP_WA_HISTORY_DAYS')) ?? HISTORY_DAYS,
      perChat: pick(p.perChat, this.opts.historyPerChat, env('YAP_WA_HISTORY_PER_CHAT')) ?? 0,
      chats: pick(p.chats, this.opts.historyChats, env('YAP_WA_HISTORY_CHATS')) ?? 0,
    }
  }

  // Decide what an import covers and write it down, so a restart carries on
  // from the same list. Runs when there is no usable cursor (the first time,
  // or state.json was reset or damaged) and when `reimport` asked. The cursor
  // for new rows is set here, before any history is read: it never points
  // past a row that was neither handed over nor deliberately left out.
  private planImport(db: Database) {
    const b = this.bounds()
    const top = (db.query('SELECT MAX(Z_PK) top FROM ZWAMESSAGE').get() as { top: number | null }).top || 0
    const kind = this.state.pending ? 'reimport' : 'first'
    if (!top) {
      // No messages at all yet: nothing to import, and nothing to remember.
      if (this.state.pending) this.saveState({ pending: null, bounds: b })
      this.setStatus({ importing: null })
      return
    }
    const since = b.days ? Date.now() / 1000 - APPLE_EPOCH - b.days * 86400 : null
    const sessions = db.query(
      `SELECT s.Z_PK pk FROM ZWACHATSESSION s WHERE ${CHAT_WHERE} AND (?1 IS NULL OR s.ZLASTMESSAGEDATE >= ?1) ORDER BY s.ZLASTMESSAGEDATE DESC LIMIT ?2`,
    ).all(since, b.chats || -1) as { pk: number }[]
    const want = new Set(sessions.map((s) => s.pk))
    const counts = db.query(
      `SELECT m.ZCHATSESSION s, COUNT(*) n FROM ZWAMESSAGE m JOIN ZWACHATSESSION s ON s.Z_PK = m.ZCHATSESSION
       WHERE m.Z_PK <= ?1 AND (?2 IS NULL OR m.ZMESSAGEDATE >= ?2) AND ${MSG_WHERE} GROUP BY 1`,
    ).all(top, since) as { s: number; n: number }[]
    let total = 0
    const has = new Set<number>()
    for (const c of counts) if (want.has(c.s) && c.n > 0) { has.add(c.s); total += b.perChat ? Math.min(c.n, b.perChat) : c.n }
    // Most recent chat first: what the person looks for first is there first.
    const queue = sessions.map((s) => s.pk).filter((pk) => has.has(pk))
    this.saveState({
      cursor: validCursor(this.state.cursor) ? this.state.cursor : top,
      import: { kind, days: b.days, top, since, perChat: b.perChat, queue, before: 0, taken: 0, done: 0, total, chats: queue.length, startedAt: Date.now() },
      pending: null,
      // Bounds someone asked for are kept for the next time; defaults are not.
      ...(this.state.pending ? { bounds: b } : {}),
    })
    this.log(`whatsapp: ${kind === 'first' ? 'first import' : 'import'}: ${total} messages from ${queue.length} chats (${b.days ? `the last ${b.days} days` : 'all history'}${b.perChat ? `, ${b.perChat} a chat at most` : ''}${b.chats ? `, the ${b.chats} most recent chats` : ''})`)
    this.setStatus({ importing: { done: 0, total } }, true)
  }

  // The next stretch of the import: up to `size` messages, from the chats at
  // the head of the queue, and where the import stands once they are in.
  private nextBatch(db: Database, im: ImportState, size: number): { batch: BridgeBatch; next: ImportState } {
    // By row id within the chat (the chat index gives that order for free; a
    // sort by date, or an OFFSET, reads the whole chat again for every batch,
    // and on a big database can pick a plan that walks every message).
    const q = db.query(
      `${MSG_SELECT} WHERE m.ZCHATSESSION = ?1 AND m.Z_PK < ?2 AND (?3 IS NULL OR +m.ZMESSAGEDATE >= ?3) AND ${MSG_WHERE} ORDER BY m.Z_PK DESC LIMIT ?4`,
    )
    const queue = im.queue.slice()
    let before = im.before || im.top + 1
    let taken = im.taken
    const messages: BridgedMessage[] = []
    let rowsRead = 0
    while (rowsRead < size && queue.length) {
      const room = im.perChat ? Math.min(size - rowsRead, im.perChat - taken) : size - rowsRead
      if (room <= 0) { queue.shift(); before = im.top + 1; taken = 0; continue }
      const rows = q.all(queue[0], before, im.since, room) as Row[]
      rowsRead += rows.length
      taken += rows.length
      if (rows.length) before = rows[rows.length - 1].pk
      for (let i = rows.length - 1; i >= 0; i--) { const m = this.toBridged(db, rows[i], true); if (m) messages.push(m) }
      if (rows.length < room || (im.perChat && taken >= im.perChat)) { queue.shift(); before = im.top + 1; taken = 0 }
    }
    const ids = new Set(messages.map((m) => m.chat.id))
    const chats = [...this.chatStates(db)].filter(([id]) => ids.has(id)).map(([id, s]) => ({ id, ...s }))
    return { batch: { network: 'whatsapp', messages, history: true, chats }, next: { ...im, queue, before, taken, done: im.done + rowsRead } }
  }

  // Work through the import a batch at a time, giving the rest of the node a
  // turn between batches, and writing down where we are after each one that
  // was taken: a crash or a restart carries on from there. New rows are still
  // followed meanwhile.
  private async runImport() {
    const size = Math.max(1, this.opts.batch ?? 1000)
    let logged = Date.now()
    let live = Date.now()
    while (this.state.import && !this.stopped && this.st.status === 'linked' && !this.sending) {
      const im = this.state.import
      if (!im.queue.length) break
      const db = this.open()
      let step: ReturnType<WhatsAppLocalBridge['nextBatch']>
      try {
        step = this.nextBatch(db, im, size)
        if (Date.now() - live > 1000) { live = Date.now(); this.readNew(db) }
      } finally { db.close() }
      if (this.retry || !this.deliver(step.batch)) { this.holdBack(); return }
      // A reimport asked for meanwhile replaces this one.
      if (this.state.import !== im) continue
      this.saveState({ import: step.next })
      this.setStatus({ importing: { done: Math.min(step.next.done, im.total), total: im.total } })
      if (Date.now() - logged > 3000 && step.next.queue.length) { logged = Date.now(); this.log(`whatsapp: importing ${step.next.done}/${im.total}`) }
      await Bun.sleep(this.opts.yieldMs ?? 5)
    }
    const im = this.state.import
    if (!im || im.queue.length) return // stopped part-way: it carries on next time
    const secs = ((Date.now() - im.startedAt) / 1000).toFixed(1)
    this.saveState({ import: null, imported: { at: Date.now(), messages: im.done, chats: im.chats, kind: im.kind, days: im.days ?? OLD_DEFAULT_DAYS } })
    this.log(`whatsapp: ${im.kind === 'first' ? 'first import' : 'import'} done: ${im.done} messages from ${im.chats} chats in ${secs}s`)
    this.setStatus({ importing: null }, true)
    // The chats are all there now: bring every unread count in line.
    this.known.clear()
    this.retry = true
  }

  // Rows written since the cursor. The cursor only moves past rows that were
  // taken (or that aren't messages at all).
  private readNew(db: Database): number {
    if (!validCursor(this.state.cursor)) return 0
    const q = db.query(`${MSG_SELECT} WHERE m.Z_PK > ? AND ${MSG_WHERE} ORDER BY m.Z_PK LIMIT 500`)
    let cursor = this.state.cursor!
    let n = 0
    for (;;) {
      const top = (db.query('SELECT MAX(Z_PK) top FROM ZWAMESSAGE').get() as { top: number | null }).top || 0
      if (top <= cursor) break
      const rows = q.all(cursor) as Row[]
      const messages: BridgedMessage[] = []
      for (const r of rows) {
        if (r.sid && this.ownSent.delete(r.sid)) continue // ours: send() already answered with it
        const m = this.toBridged(db, r, false)
        if (m) messages.push(m)
      }
      // WhatsApp's unread count for these chats rides along, so the two never disagree.
      for (const m of messages) this.known.delete(m.chat.id)
      if (messages.length && !this.deliver({ network: 'whatsapp', messages })) { this.holdBack(); break }
      n += messages.length
      for (const r of rows) this.seen?.set(r.pk, { opt: r.opt ?? 0, sid: r.sid, date: r.date })
      // Rows that aren't messages never match the query: step over them.
      cursor = rows.length < 500 ? Math.max(cursor, top, ...rows.map((r) => r.pk)) : rows[rows.length - 1].pk
      this.saveState({ cursor })
      if (rows.length < 500) break
    }
    return n
  }

  // Rows we have already passed can still change: a message is edited, or
  // deleted for everyone, or a photo's caption lands after the photo. Core
  // Data bumps a row's Z_OPT on every change, so we remember it for the last
  // few days' rows and look again at any row where it moved. The first look
  // after a start checks them all, which also catches what changed while the
  // node was off.
  private refresh(db: Database) {
    if (!validCursor(this.state.cursor)) return
    const days = this.opts.refreshDays ?? 3
    const since = Date.now() / 1000 - APPLE_EPOCH - days * 86400
    const rows = db.query('SELECT Z_PK pk, Z_OPT opt, ZSTANZAID sid, ZMESSAGEDATE date FROM ZWAMESSAGE WHERE ZMESSAGEDATE >= ? AND Z_PK <= ?').all(since, this.state.cursor!) as { pk: number; opt: number | null; sid: string | null; date: number }[]
    const next = new Map<number, Seen>()
    const changed: number[] = []
    for (const r of rows) {
      next.set(r.pk, { opt: r.opt ?? 0, sid: r.sid, date: r.date })
      const prev = this.seen?.get(r.pk)
      if (!prev || prev.opt !== (r.opt ?? 0)) changed.push(r.pk)
    }
    const removed: string[] = []
    // A row that is gone (deleted "for me"), not one that just grew too old to watch.
    if (this.seen) for (const [pk, v] of this.seen) if (!next.has(pk) && v.sid && v.date >= since + 60) removed.push(waId(v.sid))
    const updates: BridgedMessage[] = []
    for (let i = 0; i < changed.length; i += 400) {
      const part = changed.slice(i, i + 400)
      const full = db.query(`${MSG_SELECT} WHERE m.Z_PK IN (${part.map(() => '?').join(',')})`).all(...part) as Row[]
      for (const r of full) {
        const m = this.wanted(r) ? this.toBridged(db, r, true) : null
        if (m) updates.push(m)
        else if (r.sid && (r.stype === DM || r.stype === GROUP) && (r.type === DELETED || TEXT.has(r.type) || MEDIA[r.type])) removed.push(waId(r.sid))
      }
    }
    if ((updates.length || removed.length) && !this.deliver({ network: 'whatsapp', messages: [], history: true, updates, removed })) return this.holdBack()
    this.seen = next
  }

  // WhatsApp's own word on each chat: how many unread, archived or not.
  private chatStates(db: Database): Map<string, { unread: number; archived: boolean }> {
    const out = new Map<string, { unread: number; archived: boolean }>()
    if (this.noChatState) return out
    try {
      for (const r of db.query(`SELECT s.ZCONTACTJID jid, s.ZUNREADCOUNT unread, s.ZARCHIVED archived FROM ZWACHATSESSION s WHERE ${CHAT_WHERE}`).all() as { jid: string; unread: number | null; archived: number | null }[]) {
        // -1 is "marked as unread": count it as one.
        out.set(waId(r.jid), { unread: r.unread ? (r.unread < 0 ? 1 : r.unread) : 0, archived: !!r.archived })
      }
    } catch (e) {
      this.noChatState = true
      this.log('whatsapp: unread counts are not readable here:', (e as Error).message)
    }
    return out
  }

  // Hand over the chats whose state changed since we last said (all of them
  // the first time): read on the phone, read here.
  private syncChats(db: Database) {
    const now = this.chatStates(db)
    const chats: BridgedChatState[] = []
    for (const [id, s] of now) {
      const k = `${s.unread}|${s.archived ? 1 : 0}`
      if (this.known.get(id) !== k) chats.push({ id, ...s })
    }
    if (!chats.length) return
    if (!this.deliver({ network: 'whatsapp', messages: [], chats })) return this.holdBack()
    for (const c of chats) this.known.set(c.id, `${c.unread}|${c.archived ? 1 : 0}`)
  }

  // Read history again, on purpose: `waffles whatsapp reimport`. Without bounds,
  // the same ones as last time. Messages already here are left as they are.
  async reimport(o: { days?: number | null; perChat?: number | null; chats?: number | null } = {}) {
    if (this.opts.blocked) throw new BridgeError(this.opts.blocked.code, this.opts.blocked.message)
    if (this.st.status !== 'linked') throw new BridgeError('not_linked', "WhatsApp isn't connected on this Mac.")
    const cur = this.bounds()
    const num = (v: number | null | undefined, d: number) => (v === undefined ? d : v === null ? 0 : Math.max(0, Math.floor(Number(v) || 0)))
    this.saveState({ pending: { days: num(o.days, cur.days), perChat: num(o.perChat, cur.perChat), chats: num(o.chats, cur.chats) }, import: null })
    // An import under way sees that it has been replaced and winds up; then
    // plan the new one here, so the answer can say how much is coming.
    await this.running?.catch(() => {})
    if (this.state.pending) {
      const db = this.open()
      try { this.planImport(db) } finally { db.close() }
    }
    void this.poll(true)
    return { total: this.state.import?.total ?? 0 }
  }

  // ── Lifecycle ───────────────────────────────────────────────────────────
  start() {
    this.stopped = false
    if (this.opts.blocked) return
    if (this.state.enabled) { this.widenOldDefault(); return this.run() }
    // Never set up here, and WhatsApp's messages are on this Mac: switch on
    // by itself (reading only). Unlinking remembers "off".
    if (this.state.enabled === undefined && !this.opts.runHelper && existsSync(this.dbPath)) {
      this.link().catch((e) => this.log('whatsapp: not switched on:', (e as Error).message))
    }
  }
  // An install whose first import read the old default (the last year) and
  // was never told otherwise: bring in the rest once, as the default is now
  // everything. What is already here stays; only older messages are new.
  // Someone who asked for less (`reimport --days N`) has bounds and is left be.
  private widenOldDefault() {
    const im = this.state.imported
    if (!im || im.days !== undefined || this.state.bounds || this.state.pending || this.state.import) return
    const b = this.bounds()
    if (b.days !== 0) return
    this.log('whatsapp: the first import read the last year (the old default); now reading the rest of the history')
    this.saveState({ pending: { days: 0, perChat: b.perChat, chats: b.chats }, imported: { ...im, days: OLD_DEFAULT_DAYS } })
  }
  private run() {
    if (this.timer) return
    const ms = this.opts.pollMs ?? 1000
    this.timer = setInterval(() => void this.poll(), ms)
    ;(this.timer as { unref?: () => void }).unref?.()
    queueMicrotask(() => void this.poll(true))
  }
  async stop() {
    this.stopped = true
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    await this.running?.catch(() => {})
    await this.queue.catch(() => {})
  }

  // ── The helper ──────────────────────────────────────────────────────────
  private async helper(req: HelperRequest): Promise<HelperResult> {
    if (this.opts.runHelper) return this.opts.runHelper(req)
    const cmd = this.opts.helper || findHelper()
    if (!cmd) return { ok: false, code: 'wa_helper_missing', message: "The part of Waffles that sends through WhatsApp isn't installed. Update Waffles (run the installer again), then try again." }
    const ms = this.opts.helperTimeoutMs ?? 45_000
    let proc: ReturnType<typeof Bun.spawn>
    try {
      proc = Bun.spawn(cmd, { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' })
    } catch (e) {
      return { ok: false, code: 'wa_helper_failed', message: `Couldn't start the WhatsApp helper: ${(e as Error).message}` }
    }
    const stdin = proc.stdin as import('bun').FileSink
    stdin.write(JSON.stringify(req) + '\n')
    stdin.end()
    const killer = setTimeout(() => proc.kill('SIGKILL'), ms)
    try {
      const [out, err] = await Promise.all([new Response(proc.stdout as ReadableStream).text(), new Response(proc.stderr as ReadableStream).text(), proc.exited])
      if (err.trim()) this.log(`whatsapp helper: ${err.trim().slice(0, 400)}`)
      const line = out.trim().split('\n').filter(Boolean).pop() || ''
      try { return JSON.parse(line) as HelperResult } catch {}
      return { ok: false, code: 'wa_helper_failed', message: proc.signalCode ? "WhatsApp didn't respond in time." : 'The WhatsApp helper stopped without an answer.' }
    } finally { clearTimeout(killer) }
  }

  // ── The Bridge contract ─────────────────────────────────────────────────
  private get canSend(): boolean {
    return this.opts.send ?? (!!this.opts.helper || !!this.opts.runHelper || process.env.YAP_WA_SEND === '1')
  }

  // Nothing to scan: check that we can read (and send, if sending is on), then switch on.
  async link(_opts: { phone?: string } = {}) {
    if (this.st.status === 'linked') {
      this.run()
      return { status: 'linked', account: this.st.account ?? null, accountName: this.st.accountName ?? null }
    }
    try {
      // 1. The database (WhatsApp installed and signed in; Full Disk Access).
      const db = this.open()
      try { db.query('SELECT MAX(Z_PK) top FROM ZWAMESSAGE').get() } catch (e) {
        throw new BridgeError('wa_db_unreadable', `Waffles can't read WhatsApp's messages on this Mac (${this.dbPath}: ${(e as Error).message}). ${accessHint()}`)
      } finally { db.close() }
      // 2. Only when sending is on: the helper may drive WhatsApp (Accessibility). Asking shows the system prompt once.
      const c: HelperResult = this.canSend ? await this.helper({ op: 'check', prompt: true }) : { ok: true }
      if (c.code === 'wa_helper_missing' || c.code === 'wa_helper_failed') throw new BridgeError(c.code, c.message || 'The WhatsApp helper is missing.')
      if (c.installed === false) throw new BridgeError('wa_not_installed', "WhatsApp for Mac isn't installed. Get it from the App Store, sign in on it, then try again.")
      if (c.trusted === false) {
        throw new BridgeError('wa_accessibility', 'To send through WhatsApp, Waffles needs Accessibility. Open System Settings › Privacy & Security › Accessibility, switch Waffles (yap) on, then try again.')
      }
    } catch (e) {
      const err = e instanceof BridgeError ? e : new BridgeError('wa_link_failed', (e as Error).message)
      this.st = { ...this.st, error: { code: err.code, message: err.message } }
      throw err
    }
    const acct = this.readAccount()
    const phone = acct ? phoneOfJid(acct.jid) : ''
    const account = phone ? `+${phone}` : null
    this.saveState({ enabled: true, account, accountName: acct?.name ?? null, linkedAt: Date.now() })
    this.setStatus({ status: 'linked', account, accountName: acct?.name ?? null, connected: true, error: null }, true)
    this.run()
    return { status: 'linked', account, accountName: acct?.name ?? null }
  }

  // Stop following WhatsApp. Its own data is not ours to touch.
  async unlink() {
    // Never written down from a process that may not read: "off" here would also switch WhatsApp off in the app's node.
    if (this.opts.blocked) throw new BridgeError(this.opts.blocked.code, this.opts.blocked.message)
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    await this.running?.catch(() => {})
    // Forget the cursor and the account; remember only that it was switched
    // off, so it doesn't switch itself back on at the next start.
    rmSync(this.stateFile, { force: true })
    this.state = {}
    this.saveState({ enabled: false })
    this.lastStamp = ''
    this.seen = null
    this.known.clear()
    this.setStatus({ status: 'unlinked', account: null, accountName: null, connected: false, error: null, importing: null, stalled: null, waiting: null, reason: 'unlinked' }, this.st.status !== 'unlinked')
  }

  // One at a time: the helper is using the one WhatsApp window.
  send(chatId: string, text: string, _opts: { replyTo?: string } = {}): Promise<{ id: string; ts: number }> {
    const run = this.queue.catch(() => {}).then(() => this.sendNow(chatId, text))
    this.queue = run.catch(() => {})
    return run
  }

  private async sendNow(chatId: string, text: string): Promise<{ id: string; ts: number }> {
    if (!chatId.startsWith(WA)) throw new BridgeError('bad_request', 'Not a WhatsApp chat.')
    if (this.st.status !== 'linked') throw new BridgeError('not_linked', "WhatsApp isn't connected on this Mac. Connect it from the + menu.")
    if (!text.trim()) throw new BridgeError('bad_request', 'Nothing to send.')
    if (!this.canSend) throw new BridgeError('wa_read_only', 'Waffles only reads WhatsApp here. Reply in WhatsApp itself.')
    const jid = chatId.slice(WA.length)
    this.sending++
    try {
      const target = this.lookup(jid)
      if (!target.name && !target.phone) throw new BridgeError('wa_cant_find_chat', "Waffles can't tell which WhatsApp chat that is (it has no name or number).")

      const r = await this.helper({ ...target.request, op: 'send', text })
      if (!r.ok) {
        this.log(`whatsapp: send failed: ${r.code}: ${r.message}${r.steps ? ` [${r.steps.join(' > ')}]` : ''}`)
        throw new BridgeError(r.code || 'wa_send_failed', r.message || "WhatsApp didn't send that.")
      }

      // Sent only when WhatsApp's own database says so.
      const sent = await this.awaitSent(target.pk, target.before, text)
      if (!sent) {
        throw new BridgeError('wa_send_unconfirmed', "WhatsApp was told to send that, but the message hasn't shown up as sent. Look at the chat in WhatsApp before sending it again.")
      }
      this.ownSent.add(sent.sid)
      if (this.ownSent.size > 200) this.ownSent.delete(this.ownSent.values().next().value as string)
      return { id: waId(sent.sid), ts: sent.ts }
    } finally {
      this.sending--
      // Anything that arrived while we were busy.
      queueMicrotask(() => void this.poll(true))
    }
  }

  // The row WhatsApp writes when it sends: ours, in that chat, the same words, newer than `before`.
  private async awaitSent(session: number, before: number, text: string): Promise<{ sid: string; ts: number } | null> {
    const end = Date.now() + (this.opts.sendTimeoutMs ?? 15_000)
    for (;;) {
      try {
        const db = this.open()
        try {
          const rows = db.query('SELECT ZSTANZAID sid, ZTEXT text, ZMESSAGEDATE date FROM ZWAMESSAGE WHERE ZCHATSESSION = ? AND ZISFROMME = 1 AND Z_PK > ? ORDER BY Z_PK').all(session, before) as { sid: string | null; text: string | null; date: number }[]
          const hit = rows.find((r) => r.sid && r.text != null && sameText(r.text, text))
          if (hit) return { sid: hit.sid!, ts: Math.round((hit.date + APPLE_EPOCH) * 1000) }
        } finally { db.close() }
      } catch (e) { this.log('whatsapp: checking the sent message:', (e as Error).message) }
      if (Date.now() >= end) return null
      await Bun.sleep(150)
    }
  }

  // Who a chat is, as WhatsApp's database has it, and what the helper needs
  // to find it and be sure of it.
  private lookup(jid: string) {
    const db = this.open()
    try {
      const s = db.query(`SELECT Z_PK pk, ZPARTNERNAME name, ZSESSIONTYPE stype, ZSAVEDINPUT saved FROM ZWACHATSESSION WHERE ZCONTACTJID = ? AND ZSESSIONTYPE IN (${DM}, ${GROUP}) AND IFNULL(ZREMOVED, 0) = 0 ORDER BY ZLASTMESSAGEDATE DESC LIMIT 1`).get(jid) as { pk: number; name: string | null; stype: number; saved: string | null } | null
      if (!s) throw new BridgeError('no_chat', "That chat isn't in WhatsApp on this Mac any more.")
      const name = String(s.name || '').replace(/\u200e/g, '').trim()
      const same = (db.query(`SELECT COUNT(*) n FROM ZWACHATSESSION WHERE ZPARTNERNAME = ? AND IFNULL(ZREMOVED, 0) = 0`).get(s.name) as { n: number }).n
      const recent = (db.query(`SELECT ZTEXT t FROM ZWAMESSAGE WHERE ZCHATSESSION = ? AND ZMESSAGETYPE IN (${TEXT_TYPES}) AND ZTEXT IS NOT NULL AND ZTEXT != '' ORDER BY ZMESSAGEDATE DESC, Z_PK DESC LIMIT 6`).all(s.pk) as { t: string }[]).map((r) => r.t)
      const before = (db.query('SELECT MAX(Z_PK) top FROM ZWAMESSAGE').get() as { top: number | null }).top || 0
      // An unsent draft is kept as JSON: {"text": …}.
      let draft = ''
      try { draft = String(JSON.parse(s.saved || '{}').text || '') } catch {}
      const kind: 'dm' | 'group' = s.stype === GROUP ? 'group' : 'dm'
      const phone = kind === 'dm' ? this.phoneOf(jid) : ''
      const request: Omit<HelperRequest, 'op'> = { kind, title: name, self: this.ownJids().has(jid), ...(phone ? { phone } : {}), uniqueTitle: same <= 1, recent, ...(draft ? { draft } : {}) }
      return { pk: s.pk, name, phone, before, request }
    } finally { db.close() }
  }

  // For checks: open a chat in WhatsApp and verify it, sending nothing.
  async openChat(chatId: string): Promise<HelperResult> {
    return this.helper({ ...this.lookup(chatId.slice(WA.length)).request, op: 'open' })
  }
}

export function whatsappLocalBridge(opts: WhatsAppLocalOptions): WhatsAppLocalBridge {
  return new WhatsAppLocalBridge(opts)
}
