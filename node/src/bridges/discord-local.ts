// The local Discord bridge: the Discord desktop app's own HTTP cache is the
// source (./discord-cache.ts says what that is and what of it is read).
//
// Nothing is signed in, no token is used and nothing is sent to Discord:
// Discord's terms forbid automating a person's own account ("self-bots"), so
// Waffles never calls Discord with the app's sign-in. Instead it reads the
// responses the app already fetched, read-only, and follows the folder as it
// changes. Discord has no sanctioned way for a person's own DMs to reach
// another app: no OAuth scope reads messages (dm_channels.read is for
// approved partners only), a bot sees only servers it is added to and never
// a person's DMs, and the data package holds only the messages the person
// sent. See docs/discord.md.
//
// What comes in: each DM, group DM and server channel the app has opened,
// with its most recent page or pages of messages as of the last time the app
// fetched them; names of people from the messages themselves; names of
// servers and channels where the cache has them (invites, threads, server
// profiles and lists, channel objects, a reply's or a server search's ids),
// otherwise the chat is titled by its server, or "Discord channel". A page of
// messages names neither its channel nor its server: Discord sends those over
// its websocket, which isn't cached.
// Unread counts are not there (Discord sends them over its websocket), so
// a new message here counts as unread the usual way.
//
// Ids: chats `dc:<channel id>`, messages `dc:<channel id>/<message id>`,
// people `dc:<user id>`.
//
// Read-only: replying happens in Discord itself. Nothing is read until the
// person switches Discord on (`waffles discord link`).

import { mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { writePrivate } from '../paths'
import { DiscordCache, discordInstalled, findDiscordCaches, type CacheEntry, type CacheKind } from './discord-cache'
import type { Bridge, BridgeBatch, BridgedMessage, BridgedPerson, BridgeStatus } from './types'

const DC = 'dc:'

export type DiscordLocalOptions = {
  home: string
  log?: (...a: unknown[]) => void
  dirs?: string[] // Discord data folders (tests); default: found when linking
  pollMs?: number // how often to look at the cache folder (default 5 s)
  historyDays?: number // what the first read brings in (default 0: everything in the cache)
  batch?: number // messages per hand-over (default 500)
  appRunning?: () => boolean | null // is Discord running? (tests; default: ask the system)
  // Why this process may not read other apps' folders (../mac.ts), or null.
  blocked?: { code: string; message: string } | null
}

type State = {
  enabled?: boolean
  dirs?: string[]
  newest?: number // the newest message time handed over
  account?: string | null
  accountName?: string | null
  linkedAt?: number
  imported?: { at: number; messages: number; chats: number }
  pending?: { days: number } | null
}

type Json = Record<string, any>
type Msg = Json & { id: string; channel_id: string; timestamp: string }
type ChannelInfo = { name?: string; guild?: string; parent?: string; type?: number; thread?: boolean }
export type DiscordChat = { id: string; kind: 'dm' | 'group' | 'channel'; title: string; members: BridgedPerson[]; messages: Msg[]; fetchedAt: number | null }
export type DiscordModel = { me: string | null; meName: string | null; chats: DiscordChat[]; people: Map<string, string>; guilds: Map<string, string>; fetchedAt: number | null }

class DiscordError extends Error {
  constructor(public code: string, message: string) { super(message) }
}

const str = (v: unknown) => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '')
const nameOf = (u: Json | null | undefined): string => (u ? str(u.global_name) || str(u.username) : '')
const isId = (s: string) => /^\d{5,25}$/.test(s)

// Message types that are people talking (0 default, 19 reply, 20 a command's
// answer, 21 a thread's starter, 46 a poll's result); the rest are the app's own notices.
const SPOKEN = new Set([0, 19, 20, 21, 23, 46])

// Discord's markup, as plain text: mentions by name, custom emoji by name.
export function discordText(m: Json, names: { person: (id: string) => string | null; channel: (id: string) => string | null }): string {
  let t = str(m.content)
  t = t.replace(/<@!?(\d+)>/g, (_s, id) => `@${names.person(id) || 'someone'}`)
  t = t.replace(/<@&(\d+)>/g, '@role')
  t = t.replace(/<#(\d+)>/g, (_s, id) => `#${names.channel(id) || 'channel'}`)
  t = t.replace(/<a?:(\w+):\d+>/g, ':$1:')
  t = t.replace(/<t:(\d+)(?::[tTdDfFR])?>/g, (_s, sec) => new Date(Number(sec) * 1000).toISOString().replace('T', ' ').slice(0, 16))
  const extra: string[] = []
  for (const a of Array.isArray(m.attachments) ? m.attachments : []) extra.push(`[${/^image\//.test(str(a.content_type)) ? 'Photo' : /^video\//.test(str(a.content_type)) ? 'Video' : 'File'}: ${str(a.filename) || 'file'}]`)
  for (const s of Array.isArray(m.sticker_items) ? m.sticker_items : []) extra.push(`[Sticker: ${str(s.name)}]`)
  if (!t.trim()) for (const e of Array.isArray(m.embeds) ? m.embeds : []) { const x = [str(e.title), str(e.description)].filter(Boolean).join(': '); if (x) extra.push(x) }
  if (!t.trim() && m.poll?.question) extra.push(`[Poll: ${str(m.poll.question.text)}]`)
  if (!t.trim() && Array.isArray(m.message_snapshots) && m.message_snapshots[0]?.message) extra.push(`[Forwarded] ${str(m.message_snapshots[0].message.content)}`)
  return [t.trim(), ...extra].filter(Boolean).join('\n')
}

// Everything in a set of cache entries, put together: who is who, which
// server and channel is which, and every message by chat. Pure: tests feed it.
export function buildModel(items: { kind: CacheKind; value: unknown; date: number | null; url?: string | null }[]): DiscordModel {
  let me: string | null = null
  let meName: string | null = null
  const people = new Map<string, string>()
  const nick = new Map<string, string>()
  const guilds = new Map<string, string>()
  const channels = new Map<string, ChannelInfo>()
  const msgs = new Map<string, { m: Msg; date: number }>()
  const fetched = new Map<string, number>()
  let fetchedAt: number | null = null

  const chan = (id: string) => { let c = channels.get(id); if (!c) channels.set(id, (c = {})); return c }
  const user = (u: Json | null | undefined) => { const id = str(u?.id); const n = nameOf(u); if (isId(id) && n) people.set(id, n) }
  const thread = (t: Json | null | undefined) => {
    if (!t || !isId(str(t.id))) return
    const c = chan(str(t.id))
    if (t.name) c.name = str(t.name)
    if (isId(str(t.guild_id))) c.guild = str(t.guild_id)
    if (isId(str(t.parent_id))) c.parent = str(t.parent_id)
    c.thread = true
    // A thread's server is its parent channel's server.
    if (c.parent && c.guild) chan(c.parent).guild ||= c.guild
  }
  // A channel object (GET channels/<id>, a server's channel list, the DM list): its name,
  // its kind, its server. Threads (types 10–12) go through thread().
  const channel = (c: Json | null | undefined, guild?: string) => {
    if (!c || !isId(str(c.id))) return
    if ([10, 11, 12].includes(Number(c.type))) return thread({ ...c, guild_id: c.guild_id || guild })
    const x = chan(str(c.id))
    if (c.name) x.name = str(c.name)
    if (typeof c.type === 'number') x.type = c.type
    const g = isId(str(c.guild_id)) ? str(c.guild_id) : guild
    if (g && c.type !== 1 && c.type !== 3) x.guild = g
    for (const r of Array.isArray(c.recipients) ? c.recipients : []) user(r)
  }
  // The ids in a cached request's URL: a search under guilds/<id> is that server's.
  const urlGuild = (url: string | null | undefined) => /\/guilds\/(\d+)\//.exec(String(url ?? ''))?.[1]
  const message = (m: Json | null | undefined, date: number, from: CacheKind) => {
    if (!m || !isId(str(m.id)) || !isId(str(m.channel_id))) return
    user(m.author)
    for (const u of Array.isArray(m.mentions) ? m.mentions : []) user(u)
    if (m.referenced_message) message(m.referenced_message, date, from)
    if (isId(str(m.guild_id))) chan(str(m.channel_id)).guild = str(m.guild_id)
    // A reply, forward or crosspost names the server of the channel it points at
    // (that channel may be this one, or another the cache has messages from).
    const ref = m.message_reference
    if (ref && isId(str(ref.channel_id)) && isId(str(ref.guild_id))) chan(str(ref.channel_id)).guild = str(ref.guild_id)
    if (m.thread) thread(m.thread)
    const had = msgs.get(str(m.id))
    if (!had || date >= had.date) msgs.set(str(m.id), { m: m as Msg, date })
    if (from === 'messages') fetched.set(str(m.channel_id), Math.max(fetched.get(str(m.channel_id)) || 0, date))
  }

  for (const it of items) {
    const v = it.value as any
    const date = it.date || 0
    if (date) fetchedAt = Math.max(fetchedAt || 0, date)
    if (!v || typeof v !== 'object') continue
    switch (it.kind) {
      case 'me': if (isId(str(v.id))) { me = str(v.id); meName = nameOf(v) || null; user(v) } break
      case 'relationships': for (const r of Array.isArray(v) ? v : []) { user(r.user); if (r.nickname && isId(str(r.user?.id))) nick.set(str(r.user.id), str(r.nickname)) } break
      case 'user': user(v.user); break
      case 'guild': if (isId(str(v.id)) && v.name) guilds.set(str(v.id), str(v.name)); break
      case 'guilds': for (const g of Array.isArray(v) ? v : []) if (isId(str(g?.id)) && g.name) guilds.set(str(g.id), str(g.name)); break
      case 'channel': channel(v); break
      case 'channels': for (const c of Array.isArray(v) ? v : []) channel(c, urlGuild(it.url)); break
      case 'invite': {
        if (v.guild && isId(str(v.guild.id)) && v.guild.name) guilds.set(str(v.guild.id), str(v.guild.name))
        if (v.channel && isId(str(v.channel.id))) { const c = chan(str(v.channel.id)); if (v.channel.name) c.name = str(v.channel.name); if (typeof v.channel.type === 'number') c.type = v.channel.type; if (isId(str(v.guild?.id || v.guild_id))) c.guild = str(v.guild?.id || v.guild_id) }
        if (v.inviter) user(v.inviter)
        break
      }
      case 'threads': for (const t of Array.isArray(v.threads) ? v.threads : []) thread(t); for (const m of Array.isArray(v.first_messages) ? v.first_messages : []) message(m, date, 'threads'); break
      case 'messages': for (const m of Array.isArray(v) ? v : []) message(m, date, 'messages'); break
      case 'pins': for (const x of Array.isArray(v.items) ? v.items : Array.isArray(v) ? v : []) message(x?.message || x, date, 'pins'); break
      case 'mentions': for (const m of Array.isArray(v) ? v : []) message(m, date, 'mentions'); break
      case 'search': {
        const g = urlGuild(it.url)
        for (const t of Array.isArray(v.threads) ? v.threads : []) thread(g ? { guild_id: g, ...t } : t)
        for (const group of Array.isArray(v.messages) ? v.messages : []) for (const m of Array.isArray(group) ? group : [group]) {
          message(m, date, 'search')
          if (g && m && isId(str(m.channel_id))) chan(str(m.channel_id)).guild ||= g
        }
        break
      }
    }
  }
  for (const [id, n] of nick) people.set(id, n)

  // By channel.
  const byChan = new Map<string, Msg[]>()
  for (const { m } of msgs.values()) { const a = byChan.get(m.channel_id) || []; a.push(m); byChan.set(m.channel_id, a) }
  const person = (id: string): BridgedPerson => ({ id: `${DC}${id}`, name: people.get(id) || 'Discord user' })
  const chats: DiscordChat[] = []
  for (const [cid, list] of byChan) {
    list.sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp))
    const info = channels.get(cid) || {}
    const authors = new Set(list.map((m) => str(m.author?.id)).filter(isId))
    const others = [...authors].filter((a) => a !== me)
    const guildish = !!info.guild || info.thread || (info.type !== undefined && info.type !== 1 && info.type !== 3)
      || list.some((m) => m.webhook_id || (Array.isArray(m.mention_roles) && m.mention_roles.length) || m.member || [7, 8, 9, 10, 11, 12, 18, 24, 25, 36, 37, 38, 39].includes(Number(m.type)))
    const groupish = info.type === 3 || list.some((m) => [1, 2, 4, 5].includes(Number(m.type)))
    let kind: DiscordChat['kind']
    if (guildish) kind = 'channel'
    else if (groupish || others.length >= 2) kind = 'group'
    else kind = 'dm'
    // A 1:1 chat with only my words in it: the other person is whoever I mentioned, or was in a call with.
    if (kind === 'dm' && !others.length) {
      const seen = new Set<string>()
      for (const m of list) {
        for (const u of Array.isArray(m.mentions) ? m.mentions : []) if (isId(str(u.id)) && str(u.id) !== me) seen.add(str(u.id))
        for (const p of Array.isArray(m.call?.participants) ? m.call.participants : []) if (isId(str(p)) && str(p) !== me) seen.add(str(p))
      }
      if (seen.size === 1) others.push(...seen)
    }
    let title = ''
    let members: BridgedPerson[] = others.map(person)
    if (kind === 'dm') {
      title = others[0] ? person(others[0]).name : 'Discord chat'
    } else if (kind === 'group') {
      const renamed = [...list].reverse().find((m) => Number(m.type) === 4 && str(m.content))
      title = info.name || (renamed ? str(renamed.content) : '') || others.slice(0, 3).map((o) => person(o).name).join(', ') + (others.length > 3 ? ` and ${others.length - 3} more` : '') || 'Discord group'
    } else {
      const g = info.guild || (info.parent ? channels.get(info.parent)?.guild : undefined)
      const gname = g ? guilds.get(g) : undefined
      const parent = info.thread && info.parent ? channels.get(info.parent)?.name : undefined
      const cname = info.name ? (info.thread ? `${parent ? `#${parent} › ` : ''}${info.name}` : `#${info.name}`) : ''
      title = gname && cname ? `${gname} › ${cname}` : cname || (gname ? `${gname} › Discord channel` : 'Discord channel')
      members = [] // a server channel's members come with its messages, as senders
    }
    chats.push({ id: cid, kind, title, members, messages: list, fetchedAt: fetched.get(cid) || null })
  }
  return { me, meName, chats, people, guilds, fetchedAt }
}

export class DiscordLocalBridge implements Bridge {
  readonly network = 'discord' as const
  readonly source = 'personal' as const // how connecting it looks (./choice.ts)
  private dir: string
  private stateFile: string
  private log: (...a: unknown[]) => void
  private st: BridgeStatus
  private state: State
  private caches: DiscordCache[] = []
  private parsed = new Map<string, { mtimeMs: number; size: number; kind: CacheKind; value: unknown; date: number | null; url: string | null }>()
  private handed = new Map<string, string>() // message id → what its words were when handed over
  private batchFns = new Set<(b: BridgeBatch) => boolean | void>()
  private msgFns = new Set<(m: BridgedMessage) => void>()
  private statusFns = new Set<(s: BridgeStatus) => void>()
  private timer: ReturnType<typeof setInterval> | null = null
  private running: Promise<number> | null = null
  private again = false
  private stopped = false
  private retry = false
  private app: { at: number; running: boolean | null } = { at: 0, running: null }
  private counts: { chats: number; messages: number; dms: number; groups: number; channels: number; named: number; fetchedAt: number | null } | null = null

  constructor(private opts: DiscordLocalOptions) {
    this.dir = join(opts.home, 'bridges', 'discord-local')
    this.stateFile = join(this.dir, 'state.json')
    this.log = opts.log || (() => {})
    this.state = this.readState()
    const on = !!this.state.enabled
    this.st = opts.blocked
      ? { network: 'discord', mode: 'local', readOnly: true, status: 'unlinked', account: null, accountName: null, connected: false, error: { code: opts.blocked.code, message: opts.blocked.message } }
      : { network: 'discord', mode: 'local', readOnly: true, status: on ? 'linked' : 'unlinked', account: on ? this.state.account ?? null : null, accountName: on ? this.state.accountName ?? null : null, connected: false, importing: null }
  }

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
    const c = this.counts
    const note = this.st.status === 'linked'
      ? `Only what the Discord app has loaded is here: each chat as it was when the app last fetched it${c?.fetchedAt ? ` (newest fetch ${new Date(c.fetchedAt).toISOString().slice(0, 16).replace('T', ' ')} UTC)` : ''}. Read-only.`
      : null
    return { ...this.st, available: this.opts.blocked ? false : !!this.opts.dirs?.length || discordInstalled(), problem: this.st.error?.code ?? null, import: this.st.importing ?? null, note, ...(this.state.imported ? { imported: this.state.imported } : {}), ...(c ? { cache: c } : {}) }
  }
  async status() { return this.current() }
  private setStatus(patch: Partial<BridgeStatus>, force = false) {
    const prev = this.st
    const next: BridgeStatus = { ...prev, ...patch }
    if (next.status !== 'unlinked') delete next.reason
    this.st = next
    const changed = force || prev.status !== next.status || prev.account !== next.account || prev.connected !== next.connected || !!prev.importing !== !!next.importing
      || (prev.stalled?.code || '') !== (next.stalled?.code || '') || (prev.error?.code || '') !== (next.error?.code || '')
    if (!changed) return
    const out = this.current()
    for (const fn of this.statusFns) try { fn(out) } catch (e) { this.log('discord status listener:', e) }
  }
  onStatus(fn: (s: BridgeStatus) => void) { this.statusFns.add(fn); return () => { this.statusFns.delete(fn) } }
  onMessage(fn: (m: BridgedMessage) => void) { this.msgFns.add(fn); return () => { this.msgFns.delete(fn) } }
  onBatch(fn: (b: BridgeBatch) => boolean | void) { this.batchFns.add(fn); return () => { this.batchFns.delete(fn) } }
  private deliver(b: BridgeBatch): boolean {
    for (const fn of this.batchFns) {
      try { if (fn(b) === false) return false } catch (e) { this.log('discord batch listener:', (e as Error).message); return false }
    }
    for (const m of b.messages) for (const fn of this.msgFns) try { fn(m) } catch {}
    return true
  }

  // ── Reading ─────────────────────────────────────────────────────────────
  private open() {
    const dirs = this.opts.dirs || findDiscordCaches()
    if (!dirs.length) throw new DiscordError('discord_not_found', "Discord's messages aren't on this computer. Install the Discord app, sign in and open a chat, then try again.")
    const had = new Map(this.caches.map((c) => [c.dir, c]))
    this.caches = dirs.map((d) => had.get(new DiscordCache(d).dir) || new DiscordCache(d))
  }

  private appRunning(): boolean | null {
    if (this.opts.appRunning) return this.opts.appRunning()
    if (this.opts.dirs || process.env.WAFFLES_DISCORD_DIR) return null
    if (Date.now() - this.app.at < 15_000) return this.app.running
    let running: boolean | null = null
    try {
      running = process.platform === 'darwin'
        ? Bun.spawnSync(['/usr/bin/pgrep', '-x', 'Discord'], { stdout: 'ignore', stderr: 'ignore' }).exitCode === 0
        : process.platform === 'win32' ? /discord\.exe/i.test(Bun.spawnSync(['tasklist', '/FI', 'IMAGENAME eq Discord.exe'], { stdout: 'pipe', stderr: 'ignore' }).stdout.toString())
        : null
    } catch {}
    this.app = { at: Date.now(), running }
    return running
  }

  // Everything the cache holds that we read, parsed (only files that changed are read again).
  private gather(): { changed: number; items: { kind: CacheKind; value: unknown; date: number | null; url: string | null }[] } {
    let changed = 0
    const live = new Set<string>()
    for (const c of this.caches) {
      let r: { entries: CacheEntry[]; changed: CacheEntry[]; gone: number }
      try { r = c.scan() } catch (e) {
        const code = (e as NodeJS.ErrnoException).code
        if (code === 'ENOENT') continue
        throw new DiscordError('discord_unreadable', `Waffles can't read Discord's cache (${(e as Error).message}).`)
      }
      changed += r.gone
      for (const e of r.entries) {
        live.add(e.file)
        const had = this.parsed.get(e.file)
        if (had && had.mtimeMs === e.mtimeMs && had.size === e.size) continue
        changed++
        const j = c.json(e)
        if (j) this.parsed.set(e.file, { mtimeMs: e.mtimeMs, size: e.size, kind: e.kind!, value: j.value, date: j.date, url: e.url })
        else this.parsed.delete(e.file)
      }
    }
    for (const f of [...this.parsed.keys()]) if (!live.has(f)) this.parsed.delete(f)
    return { changed, items: [...this.parsed.values()] }
  }

  poll(force = false): Promise<number> {
    if (this.running) { if (force) this.again = true; return this.running }
    const run = this.look(force).finally(() => {
      this.running = null
      if (this.again && !this.stopped) { this.again = false; void this.poll(true) }
    })
    this.running = run
    return run
  }

  private async look(force: boolean): Promise<number> {
    if (this.st.status !== 'linked' || this.stopped || this.opts.blocked) return 0
    const running = this.appRunning()
    const stalled = running === false ? { code: 'discord_app_closed', message: "Discord isn't open on this computer, so nothing new comes in from it. Open Discord and the chats you open there will catch up." } : null
    if ((stalled?.code || '') !== (this.st.stalled?.code || '')) this.setStatus({ stalled }, true)
    if (!this.deliver({ network: 'discord', messages: [] })) { this.retry = true; if (!this.st.waiting) this.setStatus({ waiting: 'The node is not taking messages yet.' }); return 0 }
    const wasRetry = this.retry
    this.retry = false
    try {
      if (!this.caches.length) this.open()
      const pending = this.state.pending
      if (pending) { this.handed.clear(); this.saveState({ pending: null, newest: 0, imported: undefined }) }
      const { changed, items } = this.gather()
      const first = !this.handed.size
      if (!changed && !first && !force && !wasRetry) return 0
      const n = await this.handOver(buildModel(items), first, pending?.days)
      if (!this.st.connected || this.st.error || this.st.waiting) this.setStatus({ connected: true, error: null, waiting: null })
      return n
    } catch (e) {
      const err = e instanceof DiscordError ? e : new DiscordError('discord_read_failed', (e as Error).message)
      if (this.st.error?.code !== err.code) this.log(`discord: ${err.code}: ${err.message}`)
      this.st = { ...this.st, error: { code: err.code, message: err.message } }
      this.setStatus({ connected: false }, true)
      return 0
    }
  }

  private toBridged(c: DiscordChat, m: Msg, model: DiscordModel, history: boolean): BridgedMessage | null {
    if (!SPOKEN.has(Number(m.type ?? 0))) return null
    const names = { person: (id: string) => model.people.get(id) || null, channel: (id: string) => model.chats.find((x) => x.id === id)?.title.replace(/^.*#/, '') || null }
    const text = discordText(m, names)
    if (!text) return null
    const author = str(m.author?.id)
    const fromMe = !!model.me && author === model.me
    const sender: BridgedPerson | null = fromMe ? null : { id: `${DC}${author || 'unknown'}`, name: model.people.get(author) || nameOf(m.author) || 'Discord user' }
    const reply = m.message_reference && str(m.message_reference.channel_id) === c.id && Number(m.type) === 19 ? str(m.message_reference.message_id) : ''
    return {
      network: 'discord',
      chat: { id: `${DC}${c.id}`, kind: c.kind === 'dm' ? 'dm' : 'group', title: c.title, members: c.members },
      id: `${DC}${c.id}/${m.id}`,
      from: sender ? sender.id : '',
      fromMe,
      ...(sender ? { sender } : {}),
      ts: Date.parse(m.timestamp) || Date.now(),
      text,
      ...(reply ? { replyTo: `${DC}${c.id}/${reply}` } : {}),
      ...(m.edited_timestamp ? { edited: true } : {}),
      ...(history ? { history: true } : {}),
    }
  }

  private async handOver(model: DiscordModel, first: boolean, days?: number): Promise<number> {
    if (model.me && (this.state.account !== model.me)) {
      this.saveState({ account: model.me, accountName: model.meName })
      this.setStatus({ account: model.me, accountName: model.meName }, true)
    }
    const span = days ?? this.opts.historyDays ?? 0
    const cutoff = span ? Date.now() - span * 86400_000 : 0
    const newest = this.state.newest || 0
    const fresh: BridgedMessage[] = []
    const updates: BridgedMessage[] = []
    let top = newest
    for (const c of model.chats) {
      for (const m of c.messages) {
        const ts = Date.parse(m.timestamp) || 0
        if (first && cutoff && ts < cutoff) continue
        const b = this.toBridged(c, m, model, first || ts <= newest)
        if (!b) continue
        top = Math.max(top, ts)
        const sig = `${b.text}|${str(m.edited_timestamp)}|${b.chat.title}`
        const had = this.handed.get(b.id)
        if (had === sig) continue
        if (had !== undefined) updates.push({ ...b, history: true })
        else fresh.push(b)
        this.handed.set(b.id, sig)
      }
    }
    fresh.sort((a, b) => a.ts - b.ts)
    const total = fresh.length
    if (first) this.setStatus({ importing: { done: 0, total } }, true)
    const size = Math.max(1, this.opts.batch ?? 500)
    let done = 0
    let arrived = 0
    for (let i = 0; i < fresh.length || (i === 0 && updates.length); i += size) {
      const part = fresh.slice(i, i + size)
      const history = part.filter((m) => m.history)
      const now = part.filter((m) => !m.history)
      for (const [msgs, h] of [[history, true], [now, false]] as const) {
        if (!msgs.length && !(h && i === 0 && updates.length)) continue
        const batch: BridgeBatch = { network: 'discord', messages: msgs, history: h, ...(h && i === 0 && updates.length ? { updates } : {}) }
        if (!this.deliver(batch)) {
          // Not now: offer the same again next time.
          for (const m of [...part, ...updates]) this.handed.delete(m.id)
          this.retry = true
          return arrived
        }
      }
      done += part.length
      arrived += now.length
      if (first) this.setStatus({ importing: { done, total } })
      if (!fresh.length) break
      if (fresh.length > size) await Bun.sleep(5)
    }
    const kinds = { dms: 0, groups: 0, channels: 0 }
    for (const c of model.chats) kinds[c.kind === 'dm' ? 'dms' : c.kind === 'group' ? 'groups' : 'channels']++
    this.counts = { chats: model.chats.length, messages: this.handed.size, ...kinds, named: model.chats.filter((c) => !/^(Discord (channel|chat|group))$/.test(c.title) && !/› Discord channel$/.test(c.title)).length, fetchedAt: model.fetchedAt }
    this.saveState({ newest: top, ...(first ? { imported: { at: Date.now(), messages: total, chats: new Set(fresh.map((m) => m.chat.id)).size } } : {}) })
    if (first) this.setStatus({ importing: null }, true)
    if (arrived) this.st.lastChangeAt = Date.now()
    return arrived
  }

  // ── Lifecycle and the contract ──────────────────────────────────────────
  start() {
    this.stopped = false
    if (this.state.enabled && !this.opts.blocked) this.run()
  }
  private run() {
    if (this.timer) return
    this.timer = setInterval(() => void this.poll(), this.opts.pollMs ?? 5000)
    ;(this.timer as { unref?: () => void }).unref?.()
    queueMicrotask(() => void this.poll(true))
  }
  async stop() {
    this.stopped = true
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    await this.running?.catch(() => {})
  }

  // Nothing to sign in to: find Discord's cache, check it can be read, switch on.
  async link(): Promise<{ status: string; account?: string | null; accountName?: string | null }> {
    if (this.opts.blocked) throw new DiscordError(this.opts.blocked.code, this.opts.blocked.message)
    if (this.st.status === 'linked') { this.run(); return { status: 'linked', account: this.st.account ?? null } }
    try {
      this.open()
      const { items } = this.gather()
      if (!items.some((i) => i.kind === 'messages' || i.kind === 'search' || i.kind === 'mentions')) throw new DiscordError('discord_no_messages', "Discord is on this computer but hasn't kept any messages yet. Open Discord, open a few chats, then try again.")
      const model = buildModel(items)
      this.saveState({ enabled: true, account: model.me, accountName: model.meName, linkedAt: Date.now() })
      this.setStatus({ status: 'linked', account: model.me, accountName: model.meName, connected: true, error: null }, true)
    } catch (e) {
      const err = e instanceof DiscordError ? e : new DiscordError('discord_unreadable', (e as Error).message)
      this.st = { ...this.st, error: { code: err.code, message: err.message } }
      throw err
    }
    this.run()
    return { status: 'linked', account: this.st.account ?? null, accountName: this.st.accountName ?? null }
  }

  async unlink() {
    await this.stop()
    this.stopped = false
    rmSync(this.stateFile, { force: true })
    this.state = {}
    this.saveState({ enabled: false })
    this.caches = []
    this.parsed.clear()
    this.handed.clear()
    this.counts = null
    this.setStatus({ status: 'unlinked', account: null, accountName: null, connected: false, error: null, importing: null, stalled: null, waiting: null, reason: 'unlinked' }, true)
  }

  async reimport(o: { days?: number | null } = {}) {
    if (this.st.status !== 'linked') throw new DiscordError('not_linked', "Discord isn't connected here.")
    this.saveState({ pending: { days: o.days === null ? 0 : o.days ?? this.opts.historyDays ?? 0 } })
    const n = this.handed.size
    void this.poll(true)
    return { total: n }
  }
}

export function discordLocalBridge(opts: DiscordLocalOptions) {
  return new DiscordLocalBridge(opts)
}

// What one read-only look at a real Discord cache settles, as counts only:
// no words, no names, no ids. `waffles discord inspect`.
export function inspectDiscordCache(dataDir: string) {
  const c = new DiscordCache(dataDir)
  const { entries } = c.scan()
  const byKind: Record<string, number> = {}
  const items: { kind: CacheKind; value: unknown; date: number | null; url: string | null }[] = []
  for (const e of entries) {
    byKind[e.kind!] = (byKind[e.kind!] || 0) + 1
    const j = c.json(e)
    if (j) items.push({ kind: e.kind!, value: j.value, date: j.date, url: e.url })
  }
  const m = buildModel(items)
  const now = Date.now()
  const all = m.chats.flatMap((x) => x.messages)
  const ts = all.map((x) => Date.parse(x.timestamp)).filter(Boolean)
  const fetches = m.chats.map((x) => x.fetchedAt).filter((x): x is number => !!x)
  const per = m.chats.map((x) => x.messages.length).sort((a, b) => a - b)
  const generic = (t: string) => /^Discord (channel|chat|group)$/.test(t) || /› Discord channel$/.test(t)
  return {
    responses: byKind,
    signedInAccountKnown: !!m.me,
    chats: {
      total: m.chats.length,
      dm: m.chats.filter((x) => x.kind === 'dm').length,
      group: m.chats.filter((x) => x.kind === 'group').length,
      channel: m.chats.filter((x) => x.kind === 'channel').length,
      titled: m.chats.filter((x) => !generic(x.title)).length,
      channelsWithServerName: m.chats.filter((x) => x.kind === 'channel' && !/^#|^Discord channel$/.test(x.title)).length,
      channelsWithChannelName: m.chats.filter((x) => x.kind === 'channel' && /#/.test(x.title)).length,
      withMyMessages: m.chats.filter((x) => x.messages.some((y) => y.author?.id === m.me)).length,
      messagesPerChat: { median: per[Math.floor(per.length / 2)] || 0, max: per[per.length - 1] || 0 },
    },
    messages: {
      total: all.length,
      spoken: all.filter((x) => SPOKEN.has(Number(x.type ?? 0))).length,
      mine: all.filter((x) => x.author?.id === m.me).length,
      oldest: ts.length ? new Date(Math.min(...ts)).toISOString() : null,
      newest: ts.length ? new Date(Math.max(...ts)).toISOString() : null,
      inLast: { '7d': ts.filter((t) => t > now - 7 * 86400_000).length, '30d': ts.filter((t) => t > now - 30 * 86400_000).length, '90d': ts.filter((t) => t > now - 90 * 86400_000).length },
    },
    people: m.people.size,
    servers: m.guilds.size,
    fetches: { oldest: fetches.length ? new Date(Math.min(...fetches)).toISOString() : null, newest: fetches.length ? new Date(Math.max(...fetches)).toISOString() : null, inLast7d: fetches.filter((t) => t > now - 7 * 86400_000).length },
  }
}
