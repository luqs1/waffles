// The Teams bridge: Microsoft Teams chats and channels, read-only, through
// Microsoft Graph with the person's own sign-in.
//
// Nothing is installed in Teams and no Waffles server is in the path: the
// node signs in as a public client (./teams-auth.ts), keeps the person's
// tokens in its own folder, and asks Graph directly. Replies stay in Teams;
// `send` says so.
//
// What comes in:
//   chats     1:1, group and meeting chats (`GET /me/chats`, newest first,
//             with each chat's last message and the person's read marker).
//             A look at the chat list each minute shows which chats moved;
//             only those are asked for their messages, by lastModifiedDateTime
//             since the last look, which also brings edits and deletions.
//   channels  the channels of the teams the person is in, the recently
//             active ones only (`channelDays`, at most `maxChannels`), looked
//             at every few minutes. Root posts and their replies; a reply's
//             `replyTo` is its root post.
//   history   a bounded import (the last 90 days, 500 messages a chat, the
//             200 most recent chats unless told otherwise), most recent chat
//             first, a page at a time, resumable: where it stands is written
//             to bridges/teams/state.json after every page that was taken.
//   unread    for chats, Teams' own: messages from others after the person's
//             read marker (chat.viewpoint.lastMessageReadDateTime). Hidden
//             chats are archived here. Graph has no read marker for
//             channels, so there new arrivals count as unread.
//
// Ids: chats `tm:<tenant>:<chat id>` (a 1:1 chat takes the other person's id,
// `tm:<tenant>:<user id>`, as WhatsApp DMs do, so a person and their chat are
// found by one id); channels `tm:<tenant>:<channel id>`; messages
// `tm:<tenant>:<chat or channel id>/<message id>`.
//
// What it needs from Microsoft: an app registration (TEAMS_CLIENT_ID), and
// the person's consent to Chat.Read (and, for channels, Team.ReadBasic.All,
// Channel.ReadBasic.All and ChannelMessage.Read.All). Most organizations
// need an admin to approve those once; `link` says so in plain words.

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { writePrivate } from '../paths'
import { redactSecrets } from '../redact'
import { AuthError, browserSignIn, deviceSignIn, refreshTokens, type AuthConfig, type TokenSet } from './teams-auth'
import { teamsText, type GraphIdentity, type GraphMessage } from './teams-text'
import type { Bridge, BridgeBatch, BridgedChatState, BridgedMessage, BridgedPerson, BridgeStatus } from './types'

// Waffles's Entra app registration (multi-tenant, public client). Empty until
// it is registered; YAP_TEAMS_CLIENT_ID overrides it.
export const TEAMS_CLIENT_ID = ''
export const TEAMS_LOGIN = 'https://login.microsoftonline.com'
export const TEAMS_GRAPH = 'https://graph.microsoft.com/v1.0'
export const TEAMS_CHAT_SCOPES = ['User.Read', 'Chat.Read']
export const TEAMS_CHANNEL_SCOPES = ['Team.ReadBasic.All', 'Channel.ReadBasic.All', 'ChannelMessage.Read.All']
export const TEAMS_HISTORY_DAYS = 90
export const TEAMS_HISTORY_PER_CHAT = 500
export const TEAMS_HISTORY_CHATS = 200

export type TeamsOptions = {
  home: string
  log?: (...a: unknown[]) => void
  clientId?: string // YAP_TEAMS_CLIENT_ID
  login?: string // YAP_TEAMS_LOGIN (tests: the fake)
  graph?: string // YAP_TEAMS_GRAPH (tests: the fake)
  tenant?: string // 'organizations' (default): any work or school account
  channels?: boolean // also read channels (default on; YAP_TEAMS_CHANNELS=0 turns it off)
  fetch?: typeof fetch
  pollMs?: number // how often to look at the chat list (default 60 s)
  idlePollMs?: number // …once nothing has moved for a while (default 3 min)
  channelPollMs?: number // how often to look at channels (default 5 min)
  channelDays?: number // a channel counts as active if something happened in it this recently (default 30)
  maxChannels?: number // at most this many channels are followed (default 25)
  historyDays?: number // YAP_TEAMS_HISTORY_DAYS; 0: no limit
  historyPerChat?: number // YAP_TEAMS_HISTORY_PER_CHAT; 0: no limit
  historyChats?: number // YAP_TEAMS_HISTORY_CHATS; 0: no limit
  gapMs?: number // at least this long between any two Graph requests (default 100 ms)
  laneGapMs?: number // …and between two to the same chat or channel (Graph allows 1 a second; default 1.1 s)
  yieldMs?: number // between import pages (default 5 ms)
  signInTimeoutMs?: number
}

class GraphError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message)
  }
}
class TeamsError extends Error {
  constructor(public code: string, message: string) {
    super(message)
  }
}

type Bounds = { days: number; perChat: number; chats: number } // 0: no limit
type ChatSt = {
  gid: string // Graph's chat id
  key: string // ours
  type: string // oneOnOne | group | meeting
  title: string
  members: BridgedPerson[]
  membersAt: number
  cursor: string | null // ISO: everything modified up to here has been handed over (or is the import's)
  seen: string | null // the chat list's word on it when we last looked (lastUpdated|preview id)
  lastRead: string | null
  hidden: boolean
  incoming: number[] // when others' recent messages were written (ms, newest last, at most 60): for unread
}
type ChanSt = { team: string; teamName: string; cid: string; name: string; key: string; cursor: string | null; activeAt: number | null }
type Step = { t: 'chat' | 'chan'; id: string }
type ImportState = { kind: 'first' | 'reimport'; since: number | null; perChat: number; queue: Step[]; before: string | null; next: string | null; taken: number; done: number; chats: number; startedAt: number }
type State = {
  enabled?: boolean
  tenant?: string | null
  userId?: string | null
  account?: string | null
  accountName?: string | null
  linkedAt?: number
  channels?: boolean // channel scopes granted
  channelsNote?: string | null // why channels aren't read, when they aren't
  chats?: Record<string, ChatSt>
  chans?: Record<string, ChanSt>
  chansAt?: number
  top?: string | null // the newest last-message time in the chat list at our last look (Graph's clock)
  skipped?: Record<string, string | null> // chats the import left out, and their last message time then
  import?: ImportState | null
  pending?: Bounds | null
  bounds?: Bounds
  imported?: { at: number; messages: number; chats: number; kind: string }
}
type Token = TokenSet & { savedAt: number }

const TM = 'tm:'
const iso = (ms: number) => new Date(ms).toISOString()
const ms = (s: string | null | undefined) => (s ? Date.parse(s) || 0 : 0)
const later = (a: string | null | undefined, b: string | null | undefined) => (ms(a) >= ms(b) ? a || b || null : b || null)
const q = (params: Record<string, string | number>) => '?' + Object.entries(params).map(([k, v]) => `${k}=${encodeURIComponent(String(v)).replace(/%2F/g, '/')}`).join('&')
const enc = encodeURIComponent

export class TeamsBridge implements Bridge {
  readonly network = 'teams' as const
  private dir: string
  private stateFile: string
  private tokenFile: string
  private log: (...a: unknown[]) => void
  private st: BridgeStatus
  private state: State
  private token: Token | null = null
  private refreshing: Promise<string> | null = null
  private msgFns = new Set<(m: BridgedMessage) => void>()
  private batchFns = new Set<(b: BridgeBatch) => boolean | void>()
  private statusFns = new Set<(s: BridgeStatus) => void>()
  private timer: ReturnType<typeof setTimeout> | null = null
  private running: Promise<number> | null = null
  private again = false
  private stopped = false
  private retry = false
  private idle = 0 // looks in a row where nothing moved
  private chansLookedAt = 0
  private known = new Map<string, string>() // chat key → unread|archived last handed over
  private signIn: { cancel: () => void } | null = null
  private statusAt = 0
  private lanes = new Map<string, number>()
  private lastRequest = 0
  private throttledAt = 0

  constructor(private opts: TeamsOptions) {
    this.dir = join(opts.home, 'bridges', 'teams')
    this.stateFile = join(this.dir, 'state.json')
    this.tokenFile = join(this.dir, 'token.json')
    this.log = opts.log || (() => {})
    this.state = this.readState()
    this.token = this.readToken()
    const im = this.state.import
    const linked = !!(this.state.enabled && this.token)
    this.st = {
      network: 'teams',
      readOnly: true,
      status: linked ? 'linked' : 'unlinked',
      account: linked ? this.state.account ?? null : null,
      accountName: linked ? this.state.accountName ?? null : null,
      connected: false,
      importing: linked && im ? this.progress(im) : null,
      ...(this.state.enabled && !this.token ? { reason: 'signed_out', error: { code: 'teams_signed_out', message: 'Your Teams sign-in has expired or was revoked. Connect Teams again.' } } : {}),
    }
  }

  // ── Settings ────────────────────────────────────────────────────────────
  private get clientId() { return this.opts.clientId ?? process.env.YAP_TEAMS_CLIENT_ID ?? TEAMS_CLIENT_ID }
  private get graphBase() { return (this.opts.graph || process.env.YAP_TEAMS_GRAPH || TEAMS_GRAPH).replace(/\/$/, '') }
  private get wantChannels() { return this.opts.channels ?? process.env.YAP_TEAMS_CHANNELS !== '0' }
  private auth(channels = this.state.channels ?? this.wantChannels): AuthConfig {
    return {
      clientId: this.clientId,
      login: this.opts.login || process.env.YAP_TEAMS_LOGIN || TEAMS_LOGIN,
      tenant: this.opts.tenant || process.env.YAP_TEAMS_TENANT || 'organizations',
      scopes: [...TEAMS_CHAT_SCOPES, ...(channels ? TEAMS_CHANNEL_SCOPES : [])],
      fetch: this.opts.fetch || fetch,
    }
  }
  private get tenant() { return this.state.tenant || 'unknown' }

  // ── State on disk ───────────────────────────────────────────────────────
  private readState(): State {
    try {
      const st = JSON.parse(readFileSync(this.stateFile, 'utf8'))
      if (st && typeof st === 'object' && !Array.isArray(st)) {
        if (st.import && !(Array.isArray(st.import.queue) && st.import.queue.every((s: Step) => s && (s.t === 'chat' || s.t === 'chan') && typeof s.id === 'string'))) delete st.import
        return st
      }
    } catch (e) {
      if (existsSync(this.stateFile)) this.log('teams: state.json was unreadable; starting from a fresh import')
    }
    return {}
  }
  private saveState(patch: State) {
    this.state = { ...this.state, ...patch }
    mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    const tmp = `${this.stateFile}.tmp`
    writePrivate(tmp, JSON.stringify(this.state))
    renameSync(tmp, this.stateFile)
  }
  private readToken(): Token | null {
    try {
      const t = JSON.parse(readFileSync(this.tokenFile, 'utf8'))
      return t && typeof t.refresh === 'string' && t.refresh ? t : null
    } catch { return null }
  }
  private saveToken(t: TokenSet) {
    this.token = { ...t, savedAt: Date.now() }
    mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    const tmp = `${this.tokenFile}.tmp`
    writePrivate(tmp, JSON.stringify(this.token))
    renameSync(tmp, this.tokenFile)
  }
  private forgetToken() {
    this.token = null
    rmSync(this.tokenFile, { force: true })
  }

  // ── Status ──────────────────────────────────────────────────────────────
  current(): BridgeStatus {
    return { ...this.st, problem: this.st.error?.code ?? null, import: this.st.importing ?? null, ...(this.state.imported ? { imported: this.state.imported } : {}) }
  }
  async status(): Promise<BridgeStatus> {
    return this.current()
  }
  private setStatus(patch: Partial<BridgeStatus>, force = false) {
    const prev = this.st
    const next: BridgeStatus = { ...prev, ...patch }
    if (next.status !== 'unlinked') delete next.reason
    this.st = next
    const progressed = !!next.importing && next.importing.done !== prev.importing?.done && Date.now() - this.statusAt > 500
    const changed = force || progressed || prev.status !== next.status || prev.account !== next.account || prev.accountName !== next.accountName || prev.connected !== next.connected
      || !!prev.importing !== !!next.importing || (prev.stalled?.code || '') !== (next.stalled?.code || '') || (prev.error?.code || '') !== (next.error?.code || '') || prev.warning !== next.warning
    if (!changed) return
    this.statusAt = Date.now()
    const out = this.current()
    for (const fn of this.statusFns) try { fn(out) } catch (e) { this.log('teams status listener:', e) }
  }
  onStatus(fn: (s: BridgeStatus) => void) { this.statusFns.add(fn); return () => { this.statusFns.delete(fn) } }
  onMessage(fn: (m: BridgedMessage) => void) { this.msgFns.add(fn); return () => { this.msgFns.delete(fn) } }
  onBatch(fn: (b: BridgeBatch) => boolean | void) { this.batchFns.add(fn); return () => { this.batchFns.delete(fn) } }

  // ── Handing things over ─────────────────────────────────────────────────
  private deliver(b: BridgeBatch): boolean {
    for (const fn of this.batchFns) {
      try { if (fn(b) === false) return false } catch (e) { this.log('teams batch listener:', (e as Error).message); return false }
    }
    for (const m of b.messages) for (const fn of this.msgFns) try { fn(m) } catch (e) { this.log('teams message listener:', e) }
    return true
  }
  private holdBack() {
    this.retry = true
    if (!this.st.waiting) { this.log("teams: waiting: the node isn't taking messages yet (not signed in?)"); this.setStatus({ waiting: 'The node is not taking messages yet.' }) }
  }

  // ── Tokens and Graph ────────────────────────────────────────────────────
  private async accessToken(force = false): Promise<string> {
    const t = this.token
    if (!t) throw new AuthError('teams_signed_out', 'Your Teams sign-in has expired or was revoked. Connect Teams again.')
    if (!force && t.access && t.expiresAt - 120_000 > Date.now()) return t.access
    if (this.refreshing) return this.refreshing
    this.refreshing = (async () => {
      try {
        const next = await refreshTokens(this.auth(), t.refresh)
        this.saveToken({ ...t, ...next, scopes: next.scopes.length ? next.scopes : t.scopes })
        return next.access
      } finally { this.refreshing = null }
    })()
    return this.refreshing
  }

  // One GET. Spaced out (Graph allows one request a second per chat or
  // channel), retried when Microsoft says to slow down, refreshed once on 401.
  private async get(path: string, lane = 'graph'): Promise<any> {
    const url = path.startsWith('http') ? path : this.graphBase + path
    // Graph's next-page links only ever point back at Graph; never send the token anywhere else.
    if (new URL(url).origin !== new URL(this.graphBase).origin) throw new GraphError(0, 'bad_link', 'Graph answered with a link to somewhere else.')
    const f = this.opts.fetch || fetch
    let forced = false
    for (let attempt = 0; ; attempt++) {
      const gap = this.opts.gapMs ?? 100
      const laneGap = this.opts.laneGapMs ?? 1100
      const wait = Math.max(this.lastRequest + gap, (this.lanes.get(lane) || 0) + laneGap) - Date.now()
      if (wait > 0) await Bun.sleep(wait)
      this.lastRequest = Date.now()
      this.lanes.set(lane, this.lastRequest)
      if (this.lanes.size > 2000) this.lanes.clear()
      const tok = await this.accessToken(forced)
      let res: Response
      try {
        res = await f(url, { headers: { authorization: `Bearer ${tok}`, accept: 'application/json' }, signal: AbortSignal.timeout(60_000) })
      } catch (e) {
        if (attempt < 2 && !this.stopped) { await Bun.sleep(1000 * (attempt + 1)); continue }
        throw new GraphError(0, 'offline', `Couldn't reach Microsoft Teams (${(e as Error).message}).`)
      }
      if (res.ok) {
        if (this.st.stalled?.code === 'teams_throttled' && Date.now() - this.throttledAt > 60_000) this.setStatus({ stalled: null }, true)
        return res.json()
      }
      const body = (await res.json().catch(() => ({}))) as { error?: { code?: string; message?: string } }
      if (res.status === 401 && !forced) { forced = true; continue }
      if ((res.status === 429 || res.status === 503 || res.status === 504) && attempt < 5 && !this.stopped) {
        const ra = res.headers.get('retry-after')
        const wait = ra !== null && Number.isFinite(Number(ra)) && Number(ra) >= 0 ? Number(ra) * 1000 : Math.min(60_000, 2000 * 2 ** attempt)
        this.throttledAt = Date.now()
        if (wait >= 10_000) this.setStatus({ stalled: { code: 'teams_throttled', message: 'Microsoft asked Waffles to slow down. Teams messages will catch up by themselves.' } })
        this.log(`teams: Graph said ${res.status}; waiting ${Math.round(wait / 1000)}s`)
        await Bun.sleep(wait)
        continue
      }
      throw new GraphError(res.status, body.error?.code || '', body.error?.message || `Microsoft Graph answered ${res.status}.`)
    }
  }

  // Every page of a list, up to `max` items.
  private async all<T>(path: string, lane: string, max = 5000): Promise<T[]> {
    const out: T[] = []
    let next: string | undefined = path
    while (next && out.length < max) {
      const page = await this.get(next, lane)
      out.push(...((page.value || []) as T[]))
      next = page['@odata.nextLink']
    }
    return out.slice(0, max)
  }

  // ── People, chats, messages ─────────────────────────────────────────────
  private personId(u: GraphIdentity | null | undefined, app = false): string {
    const tenant = u?.tenantId || this.tenant
    return `${TM}${tenant}:${app ? 'app:' : ''}${u?.id || 'unknown'}`
  }
  private isMe(u: GraphIdentity | null | undefined) {
    return !!u?.id && !!this.state.userId && u.id === this.state.userId
  }
  private senderOf(m: GraphMessage, known: BridgedPerson[]): BridgedPerson | null {
    const u = m.from?.user
    if (u?.id) {
      const id = this.personId(u)
      const k = known.find((p) => p.id === id)
      return { id, name: redactSecrets(u.displayName || k?.name || 'Someone'), ...(k?.handle ? { handle: k.handle } : {}) }
    }
    const a = m.from?.application
    if (a?.id) return { id: this.personId(a, true), name: redactSecrets(a.displayName || 'An app') }
    return null
  }

  private async loadMembers(gid: string): Promise<BridgedPerson[]> {
    type Member = { userId?: string; displayName?: string; email?: string; tenantId?: string }
    const members = await this.all<Member>(`/chats/${enc(gid)}/members`, `chat:${gid}`, 2000)
    return members.filter((m) => m.userId).map((m) => ({ id: this.personId({ id: m.userId, tenantId: m.tenantId }), name: redactSecrets(m.displayName || m.email || 'Someone'), ...(m.email ? { handle: redactSecrets(m.email) } : {}) }))
  }

  private titleOf(type: string, topic: string | null | undefined, others: BridgedPerson[]): string {
    if (topic?.trim()) return topic.trim()
    if (type === 'meeting') return 'Meeting chat'
    if (!others.length) return type === 'oneOnOne' ? 'Notes to self' : 'Teams chat'
    if (type === 'oneOnOne') return others[0].name
    const names = others.map((p) => p.name.split(/\s+/)[0])
    return names.length <= 3 ? names.join(', ') : `${names.slice(0, 3).join(', ')} +${names.length - 3}`
  }

  // Our record of a chat from the chat list, made or brought up to date.
  // Members are asked for the first time and once a day after.
  private async chatSt(c: GraphChat): Promise<ChatSt> {
    const chats = this.state.chats || (this.state.chats = {})
    let st = chats[c.id]
    if (!st || Date.now() - st.membersAt > 86400_000) {
      let members = st?.members || []
      try { members = await this.loadMembers(c.id) } catch (e) { if (!st) this.log('teams: chat members:', (e as Error).message) }
      const others = members.filter((p) => !p.id.endsWith(`:${this.state.userId}`))
      const type = c.chatType || st?.type || 'group'
      const key = type === 'oneOnOne' && others.length === 1 ? others[0].id : `${TM}${this.tenant}:${c.id}`
      st = { ...(st || { cursor: null, seen: null, incoming: [] }), gid: c.id, key: st?.key || key, type, title: this.titleOf(type, c.topic, others), members: others, membersAt: Date.now(), lastRead: c.viewpoint?.lastMessageReadDateTime ?? null, hidden: !!c.viewpoint?.isHidden } as ChatSt
      chats[c.id] = st
    } else {
      st.title = redactSecrets(this.titleOf(st.type, c.topic, st.members))
      st.lastRead = c.viewpoint?.lastMessageReadDateTime ?? st.lastRead
      st.hidden = !!c.viewpoint?.isHidden
    }
    return st
  }

  private chatShape(st: ChatSt): BridgedMessage['chat'] {
    return { id: st.key, kind: st.type === 'oneOnOne' ? 'dm' : 'group', title: st.title, members: st.members }
  }
  private chanShape(ch: ChanSt): BridgedMessage['chat'] {
    return { id: ch.key, kind: 'group', title: `${ch.teamName} › ${ch.name}`, members: [] }
  }

  // A Graph message as ours, or null for what isn't a message people wrote
  // (system events, empty bodies).
  private toBridged(m: GraphMessage, where: { chat: BridgedMessage['chat']; scope: string; members: BridgedPerson[] }, history: boolean): BridgedMessage | null {
    if ((m.messageType || 'message') !== 'message' || m.deletedDateTime) return null
    const { text, replyTo } = teamsText(m)
    if (!text) return null
    const me = this.isMe(m.from?.user)
    const sender = me ? null : this.senderOf(m, where.members)
    const reply = m.replyToId || replyTo
    return {
      network: 'teams',
      chat: where.chat,
      id: `${where.scope}/${m.id}`,
      from: sender ? sender.id : '',
      fromMe: me,
      ...(sender ? { sender } : {}),
      ts: ms(m.createdDateTime) || Date.now(),
      text,
      ...(reply ? { replyTo: `${where.scope}/${reply}` } : {}),
      ...(history ? { history: true } : {}),
    }
  }

  // Others' messages since the read marker.
  private noteIncoming(st: ChatSt, msgs: BridgedMessage[]) {
    for (const m of msgs) if (!m.fromMe) st.incoming.push(m.ts)
    st.incoming = [...new Set(st.incoming)].sort((a, b) => a - b).slice(-60)
  }
  private chatState(st: ChatSt): BridgedChatState {
    const read = ms(st.lastRead)
    return { id: st.key, unread: st.lastRead ? st.incoming.filter((t) => t > read).length : 0, archived: st.hidden }
  }
  private stateKey(s: BridgedChatState) { return `${s.unread}|${s.archived ? 1 : 0}` }

  // ── Following chats ─────────────────────────────────────────────────────
  // The chat list, most recently active first: one request a look.
  private listChats(top = 50): Promise<{ value: GraphChat[]; '@odata.nextLink'?: string }> {
    return this.get(`/me/chats${q({ $expand: 'lastMessagePreview', $orderby: 'lastMessagePreview/createdDateTime desc', $top: top })}`, 'chats')
  }

  private async syncChats(): Promise<number> {
    const page = await this.listChats()
    let n = 0
    const states: BridgedChatState[] = []
    let top = this.state.top || null
    for (const c of page.value || []) {
      const preview = c.lastMessagePreview
      top = later(top, preview?.createdDateTime)
      const seen = `${c.lastUpdatedDateTime || ''}|${preview?.id || ''}`
      const known = this.state.chats?.[c.id]
      // A chat we have never seen, with nothing in it: nothing to do yet.
      if (!known && !preview) continue
      // One the import left out (older than its bounds): left alone until
      // something new happens in it, and then only what's new comes in.
      let from: string | null = null
      if (!known) {
        const skipped = (this.state.skipped ||= {})
        const created = preview!.createdDateTime || null
        if (!skipped[c.id] && this.state.top && ms(created) <= ms(this.state.top)) skipped[c.id] = created || this.state.top
        if (skipped[c.id]) {
          if (ms(created) <= ms(skipped[c.id])) continue
          from = skipped[c.id]
          delete skipped[c.id]
        }
      }
      const st = await this.chatSt(c)
      if (from && !st.cursor) st.cursor = from
      if (st.seen === seen && st.cursor) { states.push(this.chatState(st)); continue }
      // In an import that hasn't reached it: the import brings its past, and
      // its cursor (set when the import was planned) where the present starts.
      const fresh = await this.fetchChatChanges(st)
      if (fresh === null) return n // not taken: try again next time
      n += fresh
      st.seen = seen
      states.push(this.chatState(st))
      this.saveState({ chats: this.state.chats })
    }
    this.saveState({ top, skipped: this.state.skipped })
    // Read markers that moved (read on the phone, read here).
    const changed = states.filter((s) => this.known.get(s.id) !== this.stateKey(s))
    if (changed.length) {
      if (!this.deliver({ network: 'teams', messages: [], ownsUnread: true, chats: changed })) { this.holdBack(); return n }
      for (const s of changed) this.known.set(s.id, this.stateKey(s))
    }
    return n
  }

  // What changed in one chat since its cursor: new messages, edits,
  // deletions. A chat seen for the first time outside an import gets its
  // latest page, the part older than our last look as history. Returns how
  // many new messages were handed over, or null if the node didn't take them.
  private async fetchChatChanges(st: ChatSt): Promise<number | null> {
    const lane = `chat:${st.gid}`
    const msgs: GraphMessage[] = []
    if (st.cursor) {
      let next: string | undefined = `/chats/${enc(st.gid)}/messages${q({ $top: 50, $orderby: 'lastModifiedDateTime desc', $filter: `lastModifiedDateTime gt ${st.cursor}` })}`
      for (let pages = 0; next && pages < 40; pages++) {
        const page = await this.get(next, lane)
        msgs.push(...(page.value || []))
        next = page['@odata.nextLink']
      }
    } else {
      const page = await this.get(`/chats/${enc(st.gid)}/messages${q({ $top: 50, $orderby: 'lastModifiedDateTime desc' })}`, lane)
      msgs.push(...(page.value || []))
    }
    const where = { chat: this.chatShape(st), scope: `${TM}${this.tenant}:${st.gid}`, members: st.members }
    const fresh: BridgedMessage[] = [], updates: BridgedMessage[] = [], removed: string[] = []
    const boundary = st.cursor || this.state.top || null
    let cursor = st.cursor
    for (const m of msgs.slice().reverse()) {
      cursor = later(cursor, m.lastModifiedDateTime || m.createdDateTime)
      if (m.deletedDateTime) { if (st.cursor) removed.push(`${where.scope}/${m.id}`); continue }
      const isNew = !boundary || ms(m.createdDateTime) > ms(boundary)
      const b = this.toBridged(m, where, !isNew)
      if (!b) continue
      if (isNew || !st.cursor) fresh.push(b)
      else updates.push(b)
    }
    fresh.sort((a, b) => a.ts - b.ts)
    this.noteIncoming(st, [...fresh, ...updates])
    const state = this.chatState(st)
    if (fresh.length || updates.length || removed.length) {
      if (!this.deliver({ network: 'teams', messages: fresh, updates, removed, ownsUnread: true, chats: [state] })) { this.holdBack(); return null }
      this.known.set(state.id, this.stateKey(state))
      if (fresh.some((m) => !m.history)) this.st.lastChangeAt = Date.now()
    }
    st.cursor = cursor || iso(Date.now())
    return fresh.filter((m) => !m.history).length
  }

  // ── Following channels ──────────────────────────────────────────────────
  // The newest thing in a reply chain: Graph sorts channel posts by it.
  private chainTs(root: GraphMessage): string | null {
    let t: string | null = later(root.lastModifiedDateTime, root.createdDateTime)
    for (const r of root.replies || []) t = later(t, later(r.lastModifiedDateTime, r.createdDateTime))
    return t
  }

  // A root post with all its replies: Graph inlines only so many, and the
  // rest (which may be the newest) are behind replies@odata.nextLink.
  private async withReplies(root: GraphMessage, lane: string): Promise<GraphMessage> {
    const link = root['replies@odata.nextLink']
    if (!link) return root
    const rest = await this.all<GraphMessage>(link, lane, 5000)
    const seen = new Set((root.replies || []).map((r) => r.id))
    return { ...root, replies: [...(root.replies || []), ...rest.filter((r) => !seen.has(r.id))], 'replies@odata.nextLink': undefined }
  }

  // Which channels to follow: those of the person's teams where something
  // happened in the last `channelDays`, the most recently active first.
  private async discoverChannels(): Promise<void> {
    type Team = { id: string; displayName?: string }
    type Channel = { id: string; displayName?: string }
    const teams = await this.all<Team>('/me/joinedTeams', 'teams', 500)
    const days = this.opts.channelDays ?? 30
    const max = this.opts.maxChannels ?? 25
    const found: ChanSt[] = []
    for (const t of teams) {
      const channels = await this.all<Channel>(`/teams/${enc(t.id)}/channels`, `team:${t.id}`, 500)
      for (const c of channels) {
        const prev = this.state.chans?.[c.id]
        let activeAt: number | null = null
        try {
          const page = await this.get(`/teams/${enc(t.id)}/channels/${enc(c.id)}/messages${q({ $top: 1, $expand: 'replies' })}`, `chan:${c.id}`)
          const first = (page.value || [])[0] as GraphMessage | undefined
          activeAt = first ? ms(this.chainTs(await this.withReplies(first, `chan:${c.id}`))) : null
        } catch (e) {
          if (!(e instanceof GraphError) || (e.status !== 403 && e.status !== 404)) throw e
        }
        // A channel that just became active (after the first look): what happened since that look is new.
        const cursor = prev?.cursor ?? (this.state.chansAt && this.state.imported ? iso(this.state.chansAt) : null)
        found.push({ team: t.id, teamName: redactSecrets(t.displayName || 'Team'), cid: c.id, name: redactSecrets(c.displayName || 'Channel'), key: prev?.key || `${TM}${this.tenant}:${c.id}`, cursor, activeAt })
      }
    }
    const since = days ? Date.now() - days * 86400_000 : 0
    const follow = found.filter((c) => c.activeAt && c.activeAt >= since).sort((a, b) => (b.activeAt || 0) - (a.activeAt || 0)).slice(0, max || undefined)
    const chans: Record<string, ChanSt> = {}
    for (const c of follow) chans[c.cid] = c
    this.log(`teams: following ${follow.length} of ${found.length} channels (active in the last ${days || '∞'} days)`)
    this.saveState({ chans, chansAt: Date.now() })
  }

  // New and changed posts and replies in one channel since its cursor.
  private async syncChannel(ch: ChanSt): Promise<number | null> {
    const lane = `chan:${ch.cid}`
    const where = { chat: this.chanShape(ch), scope: `${TM}${this.tenant}:${ch.cid}`, members: [] as BridgedPerson[] }
    const fresh: BridgedMessage[] = [], updates: BridgedMessage[] = [], removed: string[] = []
    let cursor = ch.cursor
    let next: string | undefined = `/teams/${enc(ch.team)}/channels/${enc(ch.cid)}/messages${q({ $top: 50, $expand: 'replies' })}`
    const first = !ch.cursor
    outer: for (let pages = 0; next && pages < 20; pages++) {
      const page = await this.get(next, lane)
      next = page['@odata.nextLink']
      for (const listed of (page.value || []) as GraphMessage[]) {
        const root = await this.withReplies(listed, lane)
        const chain = this.chainTs(root)
        if (ch.cursor && ms(chain) <= ms(ch.cursor)) break outer
        cursor = later(cursor, chain)
        for (const m of [root, ...(root.replies || [])]) {
          if (ch.cursor && ms(later(m.lastModifiedDateTime, m.createdDateTime)) <= ms(ch.cursor)) continue
          if (m.deletedDateTime) { if (ch.cursor) removed.push(`${where.scope}/${m.id}`); continue }
          // The first look at a channel only marks where the present starts.
          const isNew = !first && ms(m.createdDateTime) > ms(ch.cursor)
          const b = this.toBridged({ ...m, replyToId: m.id === root.id ? null : root.id }, where, !isNew)
          if (!b) continue
          if (isNew) fresh.push(b)
          else if (!first) updates.push(b)
        }
      }
      if (first) break
    }
    fresh.sort((a, b) => a.ts - b.ts)
    if (fresh.length || updates.length || removed.length) {
      // Graph keeps no read marker for channels: new posts count as unread here.
      if (!this.deliver({ network: 'teams', messages: fresh, updates, removed, ownsUnread: false })) { this.holdBack(); return null }
      if (fresh.length) this.st.lastChangeAt = Date.now()
    }
    ch.cursor = cursor || iso(Date.now())
    return fresh.length
  }

  private async syncChannels(force: boolean): Promise<number> {
    if (!this.state.channels) return 0
    const every = this.opts.channelPollMs ?? 300_000
    if (!force && Date.now() - this.chansLookedAt < every) return 0
    this.chansLookedAt = Date.now()
    try {
      if (!this.state.chansAt || Date.now() - this.state.chansAt > 6 * 3600_000) await this.discoverChannels()
      let n = 0
      for (const ch of Object.values(this.state.chans || {})) {
        if (this.stopped || this.retry) break
        const got = await this.syncChannel(ch)
        if (got === null) break
        n += got
        this.saveState({ chans: this.state.chans })
      }
      return n
    } catch (e) {
      if (e instanceof GraphError && e.status === 403) {
        const note = "Channels aren't readable with this sign-in (your organization hasn't approved it). Chats still come in."
        this.log(`teams: ${note} (${e.message})`)
        this.saveState({ channels: false, channelsNote: note })
        this.setStatus({ warning: note })
        return 0
      }
      throw e
    }
  }

  // ── Looking ─────────────────────────────────────────────────────────────
  poll(force = false): Promise<number> {
    if (this.running) { if (force) this.again = true; return this.running }
    const run = this.look(force).finally(() => {
      this.running = null
      if (this.again && !this.stopped) { this.again = false; void this.poll(true) }
    })
    this.running = run
    return run
  }

  private get needsImport() {
    return !!this.state.pending || !this.state.imported && !this.state.import
  }

  private async look(force: boolean): Promise<number> {
    if (this.st.status !== 'linked' || this.stopped) return 0
    if (!this.deliver({ network: 'teams', messages: [] })) { this.holdBack(); return 0 }
    this.retry = false
    let n = 0
    try {
      if (this.needsImport) await this.planImport()
      n += await this.syncChats()
      if (!this.retry) n += await this.syncChannels(force)
      this.idle = n ? 0 : this.idle + 1
      if (!this.st.connected || this.st.error || this.st.waiting) this.setStatus({ connected: true, error: null, waiting: null })
      if (this.state.import && !this.retry) await this.runImport()
    } catch (e) {
      if (e instanceof AuthError && (e.code === 'teams_signed_out' || e.code === 'teams_needs_admin' || e.code === 'teams_blocked')) { this.signedOut(e); return n }
      const err = e instanceof GraphError
        ? e.status === 401 ? new TeamsError('teams_signed_out', 'Microsoft no longer accepts this Teams sign-in. Connect Teams again.')
          : e.status === 403 ? new TeamsError('teams_forbidden', `Microsoft won't let Waffles read this (${e.message}). Your organization may not have approved Waffles for Teams.`)
          : new TeamsError(e.code === 'offline' ? 'teams_offline' : 'teams_read_failed', e.message)
        : e instanceof AuthError || e instanceof TeamsError ? e : new TeamsError('teams_read_failed', (e as Error).message)
      if (err.code === 'teams_signed_out') { this.signedOut(err); return n }
      if (this.st.error?.code !== err.code) this.log(`teams: ${err.code}: ${err.message}`)
      this.st = { ...this.st, error: { code: err.code, message: err.message } }
      this.setStatus({ connected: false }, true)
    }
    return n
  }

  // The sign-in stopped working (revoked, expired, password changed). What
  // we have stays, and so do our places: connecting again carries on.
  private signedOut(e: { code: string; message: string }) {
    this.log(`teams: signed out: ${e.message}`)
    this.forgetToken()
    this.stopTimer()
    this.st = { ...this.st, error: { code: e.code, message: e.message } }
    this.setStatus({ status: 'unlinked', reason: 'signed_out', connected: false, importing: null, waiting: null }, true)
  }

  // ── History ─────────────────────────────────────────────────────────────
  private bounds(): Bounds {
    const env = (k: string) => { const v = process.env[k]; return v === undefined || v === '' ? undefined : /^all$/i.test(v) ? 0 : Number(v) }
    const pick = (...v: (number | null | undefined)[]) => { for (const x of v) if (x !== undefined && x !== null && Number.isFinite(x) && x >= 0) return Math.floor(x); return undefined }
    const p: Partial<Bounds> = this.state.pending || this.state.bounds || {}
    return {
      days: pick(p.days, this.opts.historyDays, env('YAP_TEAMS_HISTORY_DAYS')) ?? TEAMS_HISTORY_DAYS,
      perChat: pick(p.perChat, this.opts.historyPerChat, env('YAP_TEAMS_HISTORY_PER_CHAT')) ?? TEAMS_HISTORY_PER_CHAT,
      chats: pick(p.chats, this.opts.historyChats, env('YAP_TEAMS_HISTORY_CHATS')) ?? TEAMS_HISTORY_CHATS,
    }
  }

  private progress(im: ImportState) {
    const per = im.perChat || 200
    const left = im.queue.length ? Math.max(0, per - im.taken) + (im.queue.length - 1) * per : 0
    return { done: im.done, total: im.done + left }
  }

  // What the import covers, written down before anything is read, so a
  // restart carries on with the same list. Each chat's cursor is set here:
  // from it on, the live look brings what's new; below it, the import.
  private async planImport() {
    const b = this.bounds()
    const kind = this.state.pending ? 'reimport' : 'first'
    const since = b.days ? Date.now() - b.days * 86400_000 : null
    const queue: Step[] = []
    let next: string | undefined
    let page = await this.listChats()
    let top = this.state.top || null
    for (;;) {
      next = page['@odata.nextLink']
      for (const c of page.value || []) {
        const p = c.lastMessagePreview
        top = later(top, p?.createdDateTime)
        if (!p) continue
        if (since && ms(p.createdDateTime) < since) { next = undefined; break }
        if (b.chats && queue.length >= b.chats) { next = undefined; break }
        const st = await this.chatSt(c)
        st.cursor ||= later(p.createdDateTime, c.lastUpdatedDateTime)
        st.seen = `${c.lastUpdatedDateTime || ''}|${p.id || ''}`
        queue.push({ t: 'chat', id: c.id })
      }
      if (!next) break
      page = await this.get(next, 'chats')
    }
    if (this.state.channels) {
      try {
        await this.discoverChannels()
        this.chansLookedAt = Date.now()
        for (const ch of Object.values(this.state.chans || {})) {
          // From here on the live look takes over; the import reads what came before.
          ch.cursor ||= ch.activeAt ? iso(ch.activeAt) : iso(Date.now())
          if (!since || (ch.activeAt || 0) >= since) queue.push({ t: 'chan', id: ch.cid })
        }
      } catch (e) {
        if (!(e instanceof GraphError && e.status === 403)) throw e
        this.saveState({ channels: false, channelsNote: "Channels aren't readable with this sign-in (your organization hasn't approved it). Chats still come in." })
        this.setStatus({ warning: this.state.channelsNote! })
      }
    }
    const im: ImportState = { kind, since, perChat: b.perChat, queue, before: null, next: null, taken: 0, done: 0, chats: queue.length, startedAt: Date.now() }
    this.saveState({ import: im, pending: null, top, chats: this.state.chats, chans: this.state.chans, ...(this.state.pending ? { bounds: b } : {}) })
    this.log(`teams: ${kind === 'first' ? 'first import' : 'import'}: ${queue.length} chats and channels (${b.days ? `the last ${b.days} days` : 'all history'}${b.perChat ? `, ${b.perChat} a chat at most` : ''}${b.chats ? `, the ${b.chats} most recent chats` : ''})`)
    this.setStatus({ importing: this.progress(im) }, true)
  }

  // One page of the chat or channel at the head of the queue.
  private async importStep(im: ImportState): Promise<{ batch: BridgeBatch; next: ImportState }> {
    const head = im.queue[0]
    const room = im.perChat ? im.perChat - im.taken : Infinity
    const done = (n: number, extra: Partial<ImportState> = {}): ImportState => ({ ...im, queue: im.queue.slice(1), before: null, next: null, taken: 0, done: im.done + n, ...extra })
    if (head.t === 'chat') {
      const st = this.state.chats?.[head.id]
      if (!st || room <= 0) return { batch: { network: 'teams', messages: [], history: true }, next: done(0) }
      // Up to and including the cursor; anything after it is the live look's.
      const before = im.before || iso(ms(st.cursor) + 1)
      const page = await this.get(`/chats/${enc(st.gid)}/messages${q({ $top: Math.min(50, room), $orderby: 'createdDateTime desc', $filter: `createdDateTime lt ${before}` })}`, `chat:${st.gid}`)
      const rows = (page.value || []) as GraphMessage[]
      const where = { chat: this.chatShape(st), scope: `${TM}${this.tenant}:${st.gid}`, members: st.members }
      const inRange = rows.filter((m) => !im.since || ms(m.createdDateTime) >= im.since)
      const messages = inRange.map((m) => this.toBridged(m, where, true)).filter(Boolean).reverse() as BridgedMessage[]
      this.noteIncoming(st, messages)
      // Graph may send fewer than asked for and still have more: only a missing next link means the end.
      const finished = !rows.length || inRange.length < rows.length || !page['@odata.nextLink'] || im.taken + rows.length >= (im.perChat || Infinity)
      const oldest = rows.length ? rows[rows.length - 1].createdDateTime || before : before
      const batch: BridgeBatch = { network: 'teams', messages, history: true, ownsUnread: true, chats: [this.chatState(st)] }
      return { batch, next: finished ? done(inRange.length) : { ...im, before: oldest, taken: im.taken + rows.length, done: im.done + rows.length } }
    }
    const ch = this.state.chans?.[head.id]
    if (!ch || room <= 0) return { batch: { network: 'teams', messages: [], history: true }, next: done(0) }
    const where = { chat: this.chanShape(ch), scope: `${TM}${this.tenant}:${ch.cid}`, members: [] as BridgedPerson[] }
    let page: any
    try {
      page = await this.get(im.next || `/teams/${enc(ch.team)}/channels/${enc(ch.cid)}/messages${q({ $top: 50, $expand: 'replies' })}`, `chan:${ch.cid}`)
    } catch (e) {
      // A next-page link that went stale: start the channel again (what's already here is skipped).
      if (im.next && e instanceof GraphError && (e.status === 400 || e.status === 404 || e.status === 410)) return { batch: { network: 'teams', messages: [], history: true }, next: { ...im, next: null } }
      throw e
    }
    const messages: BridgedMessage[] = []
    let n = 0
    let old = false
    for (const listed of (page.value || []) as GraphMessage[]) {
      const root = await this.withReplies(listed, `chan:${ch.cid}`)
      if (im.since && ms(this.chainTs(root)) < im.since) { old = true; break }
      for (const m of [root, ...(root.replies || [])]) {
        // After the cursor is the live look's; before `since` is out of bounds.
        if (ms(m.createdDateTime) > ms(ch.cursor) || (im.since && ms(m.createdDateTime) < im.since)) continue
        const b = this.toBridged({ ...m, replyToId: m.id === root.id ? null : root.id }, where, true)
        if (b) { messages.push(b); n++ }
      }
      if (im.perChat && im.taken + n >= im.perChat) { old = true; break }
    }
    messages.sort((a, b) => a.ts - b.ts)
    const link = page['@odata.nextLink'] as string | undefined
    const batch: BridgeBatch = { network: 'teams', messages, history: true, ownsUnread: false }
    return { batch, next: old || !link ? done(n) : { ...im, next: link, taken: im.taken + n, done: im.done + n } }
  }

  private async runImport() {
    while (this.state.import && !this.stopped && this.st.status === 'linked') {
      const im = this.state.import
      if (!im.queue.length) break
      const step = await this.importStep(im)
      if (this.retry || !this.deliver(step.batch)) { this.holdBack(); return }
      if (this.state.import !== im) continue // a reimport asked for meanwhile replaces this one
      for (const c of step.batch.chats || []) this.known.set(c.id, this.stateKey(c))
      this.saveState({ import: step.next, chats: this.state.chats })
      this.setStatus({ importing: this.progress(step.next) })
      await Bun.sleep(this.opts.yieldMs ?? 5)
    }
    const im = this.state.import
    if (!im || im.queue.length) return
    const secs = ((Date.now() - im.startedAt) / 1000).toFixed(1)
    this.saveState({ import: null, imported: { at: Date.now(), messages: im.done, chats: im.chats, kind: im.kind } })
    this.log(`teams: ${im.kind === 'first' ? 'first import' : 'import'} done: ${im.done} messages from ${im.chats} chats and channels in ${secs}s`)
    this.setStatus({ importing: null }, true)
  }

  async reimport(o: { days?: number | null; perChat?: number | null; chats?: number | null } = {}) {
    if (this.st.status !== 'linked') throw new TeamsError('not_linked', "Teams isn't connected here.")
    const cur = this.bounds()
    const num = (v: number | null | undefined, d: number) => (v === undefined ? d : v === null ? 0 : Math.max(0, Math.floor(Number(v) || 0)))
    this.saveState({ pending: { days: num(o.days, cur.days), perChat: num(o.perChat, cur.perChat), chats: num(o.chats, cur.chats) }, import: null })
    await this.running?.catch(() => {})
    if (this.state.pending) await this.planImport()
    void this.poll(true)
    return { total: this.state.import ? this.progress(this.state.import).total : 0 }
  }

  // ── Lifecycle ───────────────────────────────────────────────────────────
  start() {
    this.stopped = false
    if (this.st.status === 'linked') this.run()
  }
  private run() {
    if (this.timer || this.stopped) return
    const tick = () => {
      this.timer = setTimeout(async () => {
        await this.poll().catch(() => {})
        if (this.timer) tick()
      }, this.idle >= 10 ? this.opts.idlePollMs ?? 180_000 : this.opts.pollMs ?? 60_000)
      ;(this.timer as { unref?: () => void }).unref?.()
    }
    tick()
    queueMicrotask(() => void this.poll(true))
  }
  private stopTimer() {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
  }
  async stop() {
    this.stopped = true
    this.stopTimer()
    this.signIn?.cancel()
    await this.running?.catch(() => {})
  }

  // ── The Bridge contract ─────────────────────────────────────────────────
  // Start signing in. Answers at once with the page to open (or, with
  // `device`, a code to type at Microsoft's device page); the bridge links
  // itself when the person finishes there. `channels: false` asks for chats
  // only (fewer permissions; some organizations let people approve that
  // themselves).
  async link(opts: { phone?: string; device?: boolean; channels?: boolean } = {}): Promise<{ status: string; url?: string; code?: string; expiresAt?: number; account?: string | null }> {
    if (this.st.status === 'linked') {
      this.run()
      return { status: 'linked', account: this.st.account ?? null }
    }
    if (!this.clientId) {
      const err = new TeamsError('teams_not_configured', "Teams isn't available in this build of Waffles yet (it has no Microsoft app registration).")
      this.st = { ...this.st, error: { code: err.code, message: err.message } }
      throw err
    }
    this.signIn?.cancel()
    const channels = opts.channels ?? this.wantChannels
    const auth = this.auth(channels)
    let started: { url: string; code?: string; expiresAt: number; done: Promise<TokenSet>; cancel: () => void }
    try {
      started = opts.device ? await deviceSignIn(auth) : browserSignIn(auth, { timeoutMs: this.opts.signInTimeoutMs, loginHint: this.state.account || undefined })
    } catch (e) {
      const err = e instanceof AuthError ? e : new TeamsError('teams_signin_failed', (e as Error).message)
      this.st = { ...this.st, error: { code: err.code, message: err.message } }
      throw err
    }
    this.signIn = started
    this.setStatus({ status: 'linking', error: null }, true)
    started.done.then((t) => this.linked(t, channels), (e: Error) => {
      if (this.signIn !== started) return
      this.signIn = null
      const err = e instanceof AuthError ? e : new TeamsError('teams_signin_failed', e.message)
      this.log(`teams: sign-in: ${err.code}: ${err.message}`)
      this.st = { ...this.st, error: { code: err.code, message: err.message } }
      this.setStatus({ status: 'unlinked' }, true)
    })
    return { status: 'linking', url: started.url, ...(started.code ? { code: started.code } : {}), expiresAt: started.expiresAt }
  }

  private async linked(t: TokenSet, channels: boolean) {
    this.signIn = null
    if (!t.refresh) {
      this.st = { ...this.st, error: { code: 'teams_signin_failed', message: "Microsoft didn't allow Waffles to stay signed in (no refresh token)." } }
      return this.setStatus({ status: 'unlinked' }, true)
    }
    const grantedChannels = channels && TEAMS_CHANNEL_SCOPES.every((s) => t.scopes.some((g) => g.toLowerCase() === s.toLowerCase()))
    // Someone else than last time: their chats aren't the last person's places.
    if (this.state.userId && t.oid && this.state.userId !== t.oid) this.state = {}
    this.saveToken(t)
    let me: { id?: string; displayName?: string; mail?: string; userPrincipalName?: string } = {}
    try { me = await this.get('/me?$select=id,displayName,mail,userPrincipalName', 'me') } catch (e) { this.log('teams: /me:', (e as Error).message) }
    const account = me.mail || me.userPrincipalName || t.upn || null
    const accountName = me.displayName || t.name || null
    const note = channels && !grantedChannels ? "Channels weren't approved with this sign-in, so only chats come in." : null
    this.saveState({ enabled: true, tenant: t.tenant || this.state.tenant || null, userId: me.id || t.oid || null, account, accountName, linkedAt: Date.now(), channels: grantedChannels, channelsNote: note })
    this.log(`teams: connected as ${account || 'someone'}${grantedChannels ? ' (chats and channels)' : ' (chats)'}`)
    this.setStatus({ status: 'linked', account, accountName, connected: true, error: null, ...(note ? { warning: note } : { warning: undefined }) }, true)
    this.stopped = false
    this.run()
  }

  // Stop reading Teams and forget the sign-in. What came in stays.
  async unlink() {
    this.signIn?.cancel()
    this.signIn = null
    this.stopTimer()
    await this.running?.catch(() => {})
    this.forgetToken()
    rmSync(this.stateFile, { force: true })
    this.state = {}
    this.saveState({ enabled: false })
    this.known.clear()
    this.setStatus({ status: 'unlinked', account: null, accountName: null, connected: false, error: null, importing: null, stalled: null, waiting: null, warning: undefined, reason: 'unlinked' }, true)
  }

  // Read-only: replies stay in Teams.
  async send(_chatId: string, _text: string): Promise<{ id: string; ts: number }> {
    throw new TeamsError('teams_read_only', 'Waffles only reads Teams. Reply in Teams itself.')
  }
}

type GraphChat = {
  id: string
  topic?: string | null
  chatType?: string
  createdDateTime?: string | null
  lastUpdatedDateTime?: string | null
  viewpoint?: { isHidden?: boolean; lastMessageReadDateTime?: string | null } | null
  lastMessagePreview?: { id?: string; createdDateTime?: string | null } | null
}

export function teamsBridge(opts: TeamsOptions): TeamsBridge {
  return new TeamsBridge(opts)
}
