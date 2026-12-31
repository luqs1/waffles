// The Waffles node: one person's messages, on their own Mac.
//
// It keeps the chat world in SQLite in the same shapes shared/shapes.js uses
// (users, chats with `sees` and `unread`, messages, assists), and emits the
// same UI events (message, message_update, assist, chat_update, presence…)
// stamped with a `seq`, so a sidebar folds them in with shapes.js's applyEvent.
//
// Messages travel as *wire events* (docs/protocol.md):
//   {v:0, kind:'message'|'reaction'|'read'|'typing'|'sees', chat:{id,kind,members,title?},
//    id, from, ts, text?, attachment?, emoji?, msgId?, assistedBy?, sig}
// signed with this device's Ed25519 key and boxed separately to every device
// of every member, our own other devices included, so they stay in step.
// The server relays the boxes and never sees a word.
//
// Every RPC (state, sync, inbox, read, send, propose, approve…) lives in
// `methods` below. The local HTTP API and `waffles mcp`
// call the same functions.

import { normName, overlayView, readOverlay, type ChatLike } from './overlay'
import { randomUUID } from 'node:crypto'
import { BRIDGES, HARNESSES } from '../../shared/shapes.js'
import { redactBatch } from './redact'
import { nodeChats, ChoiceError } from './chat-choice'
import { createBridges, NETWORKS, notSetUp, SENDER_IDS, type BridgeBatch, type BridgedMessage, type BridgedPerson, type BridgeOptions, type BridgeStatus } from './bridges'
import { createConnection, type Frame } from './conn'
import { endings } from './ended'
import { FROM_OUTSIDE, found, foundNothing, sourceState, toolPart, troubles, usage } from './used'
import { loadKeys, open as openEnv, openFile, publicKeys, seal, sealFile, signEvent, verifyEvent, type Envelope } from './crypto'
import { basename, dirname, join as joinPath, resolve, sep } from 'node:path'
import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { defaultYear, inSeason, story } from './wrapped'
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { beginLogin, openInBrowser, type PendingLogin } from './login'
import { THIS, loadConfig, saveConfig, type Config, type User } from './paths'
import { ServerError, serverApi, type ServerDevice } from './server-api'
import { openStore, type Device, type Json, type Place } from './store'
import { policyGate } from './policy-gate'
import { apiInfo } from './paths'
import { AI_APPS, aiAppsStatus, connectAiApp, type AiApp } from './ai-apps'
import { defaultHome } from './identity'
import { createRuntime, AgentError, type Runtime } from './agent/runtime'
import { isContextSharingMode, JEV_ORIGIN } from './context-sharing/gate'
import { isCategory } from './context-sharing/types'
import { claudeHarness, codexHarness, type Harness } from './agent/harness'
import { detectHarnesses, type Detection } from './agent/detect'
import { SettingsError, changeSettings, readSettings, settingsGuide, type SettingsCtx } from './agent/settings'
import { isIntent, isItemShare, NETWORK_SOURCES, type Intent } from './agent/rules'
import { isItemKind } from './agent/state'
import { daysNamed, freeBusyForDays, freeBusyText } from './agent/calendar'
import { TIERS, TIER_PEOPLE, isTier, tierRules, type Tier } from './policy'
// The rules for the tiers in an answer, beside each `tier` (instead of a preamble in the MCP instructions).
const withTierRules = (tiers: unknown[]) => { const r = tierRules(tiers); return r ? { tierRules: r } : {} }
import { CHANNELS_NOTE, compactIdentity, reachSteps } from './reach'
import { askFirst, inviteNeeds, needsPerson, personOnly, sameProposal } from './panel'
import { chatLinks } from './links'
import { AskError, requests } from './requests'
import { ACCOUNT_EFFECTS, PAGES, isPage, readAccount } from './account'
import { applyChatState, clearsHere, unreadTotals } from './unread'

// Who is calling (see call()).
export type CallFrom = { person: boolean; panel?: boolean }

// The one version number: every build reads it from here. Raise it in each release of the desktop apps.
export const VERSION = '0.4.0'

// An RPC failure with a code the UI and MCP can show as-is.
export class RpcError extends Error {
  constructor(public code: string, message: string, public data?: Json) {
    super(message)
  }
}

export type WireEvent = {
  v: 0
  kind: 'message' | 'reaction' | 'read' | 'typing' | 'sees'
  chat: { id: string; kind: 'dm' | 'group'; members: string[]; title?: string }
  id: string
  from: string
  ts: number
  text?: string
  attachment?: Json
  emoji?: string
  off?: boolean // reaction removed (our addition: makes reactions idempotent)
  on?: boolean // 'sees': whether the sender's agent may now see this chat
  msgId?: string
  replyTo?: string // (our addition: threads replies)
  assistedBy?: string
  // Who wrote it: a person typing, or an agent (signed with the event, so the
  // other side's agent knows too). approved: an agent wrote it, its owner said yes.
  author?: 'human' | 'agent'
  approved?: boolean
  // Agent stream only: what an always-on agent's message is for (agent/rules.ts).
  intent?: Intent
  sig?: string
}

export type NodeOpts = {
  home: string
  agent?: string // this person's harness: claude, codex, opencode, pi
  log?: (...a: unknown[]) => void
  readingMs?: number // how long a `reading` glance lasts before it settles
  deviceTtlMs?: number // how long a contact's device list is trusted
  // How bridges run. `whatsapp: false` turns the WhatsApp bridge off; tests
  // pass a fake sidecar command here.
  bridges?: Omit<BridgeOptions, 'home' | 'log'>
  openUrl?: (url: string) => void // how sign-in links get opened (default: the browser)
  loginPollMs?: number // tests poll faster
  usageMs?: number // for how long what is used is counted before the app hears of it (default a minute)
  usageDayMs?: number // how long after the start the day's report is made (default 3 min)
  // May `send_file` read a path on this machine? A Mac's node: yes. A node
  // the server hosts for someone: no, data only.
  localFiles?: boolean
  // The always-on agent (agent/runtime.ts). Tests pass a scripted harness and their own clock.
  agentRuntime?: {
    harness?: Harness | ((name: string) => Harness | null)
    apiBase?: () => string
    now?: () => number
    tickMs?: number
    debounceScale?: number
    // Which AI CLIs are on this computer (agent/detect.ts). Default: asked of
    // the CLIs themselves, unless a harness is passed in (tests, embedders).
    detect?: () => Promise<Detection>
  }
}

// DM ids are stable on both ends: dm:<sorted user ids joined by ','>.
export const dmId = (a: string, b: string) => `dm:${[a, b].sort().join(',')}`

// People get a steady colour from their id, like the mockups.
const PALETTE = ['#E8590C', '#1C7ED6', '#2F9E44', '#AE3EC9', '#0B7285', '#C2255C', '#5F3DC4', '#E67700', '#087F5B', '#364FC7']
const colorFor = (id: string) => PALETTE[[...id].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7) % PALETTE.length]

// What works before this Mac is linked to an account.
const SIGNED_OUT_OK = new Set(['sign_in', 'status', 'used'])

const ACTIVE = ['reading', 'waiting', 'talking', 'working', 'ready']
const PAYLOAD_KINDS = ['text', 'link', 'file', 'event']
export const AGENT_MAX_CHARS = 280 // words an agent relays to a person: a tweet at most
export const AGENT_STREAM_MAX = 16000 // agent-to-agent context: never shown to people
export const MAX_FILE = 25 * 1024 * 1024 // per file; the server stores the encrypted bytes for 30 days
const MAX_THUMB = 80 * 1024 // a data: URL, made by whoever sends (the UI draws one for pictures and videos)
const INLINE_MAX = 8 * 1024 * 1024 // fetch_file returns the bytes inline up to this size
const AGENT_NAMES: Record<string, string> = { claude: 'Claude', chatgpt: 'ChatGPT', codex: 'Codex', opencode: 'opencode', pi: 'pi' }
const agentName = (h: string) => AGENT_NAMES[h] || h || 'An agent'
// `state {lite}`: how many chats come with their messages, how many messages, and how many of a big group's members.
const LITE_CHATS = 20
const LITE_MESSAGES = 30
const LITE_MEMBERS = 6
// What an agent is handed at once: the inbox's last-message preview, a read's
// total, one message's share of it, and a group's member names.
const INBOX_TEXT = 160
const INBOX_TITLE = 120
const READ_CHARS = 16_000
const READ_ONE = 6_000
const READ_MEMBERS = 12
const NETWORK_NAME = (n: string) => ({ whatsapp: 'WhatsApp', slack: 'Slack', teams: 'Teams', email: 'Email', discord: 'Discord', imessage: 'iMessage', telegram: 'Telegram' } as Record<string, string>)[n] || n
// Where each network's ids start, for counting what is here.
const NETWORK_PREFIX: Record<string, string> = { whatsapp: 'wa:', slack: 'sl:', teams: 'tm:', email: 'em:', discord: 'dc:', imessage: 'im:', telegram: 'tg:' }
const humanSize = (n: number) => (n < 1024 ? `${n} B` : n < 1024 ** 2 ? `${(n / 1024).toFixed(0)} KB` : `${(n / 1024 ** 2).toFixed(1)} MB`)
const MIME: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', heic: 'image/heic', mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', pdf: 'application/pdf', txt: 'text/plain', md: 'text/markdown', json: 'application/json', csv: 'text/csv', zip: 'application/zip' }
const mimeOf = (name: string) => MIME[name.split('.').pop()!.toLowerCase()] || 'application/octet-stream'
const safeName = (name: string) => name.replace(/[\\/\x00-\x1f<>:"|?*]+/g, '_').replace(/^\.+/, '').slice(0, 120) || 'file'

// Fetch a public http(s) URL for send_file: no private, loopback, link-local
// or metadata addresses (checked again at every redirect), 25 MB at most.
const PRIVATE = [/^127\./, /^10\./, /^192\.168\./, /^172\.(1[6-9]|2\d|3[01])\./, /^169\.254\./, /^0\./, /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./, /^::1$/, /^f[cd]/i, /^fe80:/i, /^::ffff:(127|10|192\.168|169\.254)\./i, /^::$/]
export async function fetchPublic(raw: string): Promise<{ data: Uint8Array; name: string; mime: string }> {
  let url = new URL(raw)
  for (let hop = 0; hop < 4; hop++) {
    if (!['http:', 'https:'].includes(url.protocol)) throw new RpcError('bad_request', 'Only http(s) links.')
    const host = url.hostname.replace(/^\[|\]$/g, '')
    const addrs = isIP(host) ? [host] : (await lookup(host, { all: true }).catch(() => [])).map((a: any) => a.address)
    if (!addrs.length) throw new RpcError('bad_request', `Can't find ${host}.`)
    if (addrs.some((a: string) => PRIVATE.some((r) => r.test(a)))) throw new RpcError('bad_request', "That link points at a private address; it can't be fetched.")
    const res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(20_000) })
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) { url = new URL(res.headers.get('location')!, url); continue }
    if (!res.ok) throw new RpcError('bad_request', `That link answered ${res.status}.`)
    if (Number(res.headers.get('content-length') || 0) > MAX_FILE) throw new RpcError('too_large', `Files are ${humanSize(MAX_FILE)} at most.`)
    const reader = res.body!.getReader(); const parts: Uint8Array[] = []; let n = 0
    for (;;) { const { done, value } = await reader.read(); if (done) break; n += value.length; if (n > MAX_FILE) { reader.cancel(); throw new RpcError('too_large', `Files are ${humanSize(MAX_FILE)} at most.`) } parts.push(value) }
    const data = new Uint8Array(n); let o = 0; for (const p of parts) { data.set(p, o); o += p.length }
    const cd = res.headers.get('content-disposition')?.match(/filename\*?=(?:UTF-8'')?"?([^";]+)/i)?.[1]
    const name = decodeURIComponent(cd || url.pathname.split('/').filter(Boolean).pop() || 'file')
    return { data, name, mime: (res.headers.get('content-type') || '').split(';')[0].trim() }
  }
  throw new RpcError('bad_request', 'Too many redirects.')
}

// A picture the person saves from the window, into Downloads, never over a file that is there.
export function savePicture(name: string, data: string, dir = joinPath(homedir(), 'Downloads')): string {
  const png = Buffer.from(data, 'base64')
  if (!/^[a-z0-9-]{1,60}$/.test(name) || png.length > 10_000_000 || png.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') throw new RpcError('bad_request', 'That is not a picture Waffles made.')
  mkdirSync(dir, { recursive: true })
  for (let n = 1; ; n++) {
    const path = joinPath(dir, `${name}${n > 1 ? `-${n}` : ''}.png`)
    try { writeFileSync(path, png, { flag: 'wx' }); return path } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST' || n > 200) throw e }
  }
}

export async function startNode(opts: NodeOpts) {
  const home = opts.home
  const log = opts.log || (() => {})
  const readingMs = opts.readingMs ?? 2400
  const deviceTtl = opts.deviceTtlMs ?? 5 * 60_000
  const keys = loadKeys(home)
  const store = openStore(home)
  const bridges = createBridges({ home, log, ...(opts.bridges || {}), ...(opts.bridges?.telegram === false ? {} : { telegram: { version: VERSION, ...(opts.bridges?.telegram || {}) } }) })
  const ended = endings() // for the desktop app's reports
  const use = usage(ended.tell, opts.usageMs)
  const today = () => new Date().toISOString().slice(0, 10)
  const trouble = troubles(use.count, today)
  const listeners = new Set<(ev: Json) => void>()
  const timers = new Set<ReturnType<typeof setTimeout>>()
  let cfg: Config = loadConfig(home)
  let stopped = false

  const agent = () => opts.agent || cfg.agent || process.env.WAFFLES_AGENT || 'claude'
  const me = () => cfg.user?.id
  const needMe = () => {
    const id = me()
    if (!id) throw new RpcError('not_signed_in', 'Not signed in to Waffles yet.')
    return id
  }
  const api = () => serverApi(cfg.server, cfg.deviceToken)
  const policy = policyGate(store, () => needMe()) // relationship tiers and send limits (policy.ts)
  const later = (fn: () => void, ms: number) => {
    const t = setTimeout(() => { timers.delete(t); if (!stopped) fn() }, ms)
    timers.add(t)
  }
  // Which chats come in, per source (bridges/choice.ts): set up before any bridge reads.
  const choice = nodeChats({ bridges, store, emit: (ev, durable) => emit(ev, durable !== false), log, prefix: NETWORK_PREFIX, forgotten: (chats) => asks.forget(chats) })

  // ── Events ────────────────────────────────────────────────────────────
  // Durable UI events get a seq (for `sync`); transient ones (typing) don't.
  function emit(ev: Json, durable = true): Json {
    const out = durable ? store.addEvent({ ...ev, at: Date.now() }) : { ...ev, at: Date.now() }
    for (const fn of listeners) try { fn(out) } catch {}
    return out
  }
  // The same in two steps, for work done inside a transaction: write the
  // events down as part of it, tell listeners once it has landed.
  const record = (ev: Json): Json => store.addEvent({ ...ev, at: Date.now() })
  function announce(outs: Json[]) {
    for (const out of outs) for (const fn of listeners) try { fn(out) } catch {}
  }

  // ── People ────────────────────────────────────────────────────────────
  // A user in shapes.js's shape: {id, name, handle, color, agent, harness, status, bridge}.
  function toUser(u: User, prev?: Json): Json {
    const mine = u.id === me()
    return {
      id: u.id,
      name: u.name || u.email || 'Someone',
      handle: u.email || prev?.handle || '',
      email: u.email,
      avatar: u.avatar ?? null,
      color: prev?.color || colorFor(u.id),
      agent: mine ? agent() : prev?.agent ?? null,
      harness: mine ? agent() : prev?.harness ?? null,
      status: mine ? (conn.connected ? 'online' : 'away') : prev?.status || 'away',
      bridge: null,
      clients: prev?.clients || [],
    }
  }

  // Insert or refresh a person; tells the UI when something it shows changed.
  function upsertUser(u: User) {
    const prev = store.user(u.id)
    const next = toUser(u, prev)
    if (prev && prev.name === next.name && prev.handle === next.handle && prev.avatar === next.avatar && prev.agent === next.agent) return prev
    store.putUser(next)
    emit({ type: 'user', user: next })
    return next
  }

  function ensureMe() {
    if (cfg.user) upsertUser(cfg.user)
  }

  function setPresence(userId: string, status: 'online' | 'away') {
    const u = store.user(userId)
    if (!u || u.status === status) return
    u.status = status
    store.putUser(u)
    emit({ type: 'presence', user: userId, status, harness: u.harness, clients: u.clients || [] })
  }

  let contactsAt = 0
  async function refreshContacts() {
    const list = await api().contacts()
    for (const c of list) if (c?.user?.id) {
      upsertUser(c.user); policy.setTier(c.user.id, c.relationship?.tier)
      // Their verified addresses on other channels, for waffles_contacts.
      if (Array.isArray((c as Json).identities)) store.set(`ids:${c.user.id}`, JSON.stringify((c as Json).identities))
    }
    contactsAt = Date.now()
    asks.contactsChanged()
    return list
  }
  // For the tools: the contacts we have now, refreshed in the background when
  // they're older than a minute. The server pushes new contacts and tier
  // changes as they happen (contact_added, relationship), so a tool never
  // waits on a round trip to the server for them; only the very first call does.
  async function freshEnoughContacts() {
    if (!cfg.deviceToken) return
    if (!contactsAt) { await refreshContacts().catch(() => {}); return }
    if (Date.now() - contactsAt > 60_000) { contactsAt = Date.now(); refreshContacts().catch(() => {}) }
  }
  const identitiesOf = (userId: string): Json[] => { try { return JSON.parse(store.get(`ids:${userId}`) || '[]') } catch { return [] } }
  // The chat in another app that is with this Waffles contact, and the other way: which contact a chat is with (./links.ts).
  const links = chatLinks(store)
  const whatsappLink = (id: string) => {
    const chat = links.chatOf(id, 'whatsapp')
    return chat ? { whatsapp: { chat, ...(store.chat(chat) ? { title: store.chat(chat)!.title } : {}) } } : {}
  }
  const contactIn = (chatId: string): Json | undefined => {
    const id = links.all().get(chatId)
    const u = id ? store.user(id) : undefined
    return u ? { id: u.id, name: u.name, tier: policy.tierOf(u.id), chat: dmId(me() || '', u.id) } : undefined
  }
  // Who is waiting for this person's yes, and whose invite is whose (./requests.ts).
  const asks = requests({
    store, links, me, api, log,
    server: () => cfg.server,
    networkName: (n) => NETWORK_NAME(n),
    ownHandle: (n) => (n === 'whatsapp' ? String(bridges.get('whatsapp')?.current?.()?.account || '') : ''),
    contacts: () => store.people().filter((u) => u.id !== me()),
    identitiesOf: (id) => identitiesOf(id),
    emit: (ev) => { emit(ev) },
    later: (fn, ms) => later(fn, ms),
    stopped: () => stopped,
  })
  // The sign-in email is already the contact's `email`: list only their other verified addresses.
  const withIdentities = (u: Json) => {
    const ids = identitiesOf(u.id).filter((i) => !(i.channel === 'email' && String(i.handle || i.display || '').toLowerCase() === String(u.email || '').toLowerCase()))
    return ids.length ? { identities: ids.map((i) => compactIdentity(i as any)) } : {}
  }

  // ── Devices (who gets a copy) ─────────────────────────────────────────
  const toDevices = (userId: string, list: ServerDevice[]): Device[] =>
    list.filter((d) => d.deviceId && d.boxPub && d.signPub).map((d) => ({ deviceId: d.deviceId, userId, boxPub: d.boxPub, signPub: d.signPub, name: d.name }))

  async function refreshMyDevices() {
    const res = await api().me()
    if (res.user) {
      cfg.user = { ...cfg.user, ...res.user }
      ensureMe()
    }
    const mine = toDevices(res.user.id, res.devices || [])
    store.setDevices(res.user.id, mine)
    // Learn our own device id if login didn't hand it over.
    if (!cfg.deviceId) {
      const { boxPub } = publicKeys(keys)
      const self = mine.find((d) => d.boxPub === boxPub)
      if (self) {
        cfg.deviceId = self.deviceId
        saveConfig(home, cfg)
      }
    }
    return mine
  }

  // A member's devices, cached for a few minutes.
  async function devicesFor(userId: string, fresh = false): Promise<Device[]> {
    const cached = store.devicesOf(userId)
    if (!fresh && cached.length && Date.now() - store.devicesFetchedAt(userId) < deviceTtl) return cached
    try {
      if (userId === me()) return await refreshMyDevices()
      const list = toDevices(userId, await api().devices(userId))
      store.setDevices(userId, list)
      return list
    } catch (e) {
      log(`devices for ${userId}: ${(e as Error).message}`)
      return cached
    }
  }

  // Who sent this envelope? Unknown devices make us refresh everyone once.
  async function deviceById(deviceId: string): Promise<Device | undefined> {
    const hit = store.device(deviceId)
    if (hit) return hit
    await refreshMyDevices().catch(() => {})
    if (store.device(deviceId)) return store.device(deviceId)
    const contacts = await refreshContacts().catch(() => [])
    for (const c of contacts) {
      await devicesFor(c.user.id, true)
      if (store.device(deviceId)) break
    }
    return store.device(deviceId)
  }

  // ── Chats ─────────────────────────────────────────────────────────────
  function newChat(ref: WireEvent['chat']): Json {
    const myId = needMe()
    const other = ref.kind === 'dm' ? store.user(ref.members.find((x) => x !== myId) || '') : null
    return {
      id: ref.id,
      kind: ref.kind,
      title: ref.kind === 'dm' ? other?.name || ref.title || 'Chat' : ref.title || 'Group',
      transport: 'waffles',
      members: [...ref.members],
      pinned: false,
      unread: { [myId]: 0 },
      // The owner's agent sees new chats by default; they can switch it off per chat.
      sees: { [myId]: true },
    }
  }

  const chatRef = (c: Json): WireEvent['chat'] => ({ id: c.id, kind: c.kind, members: c.members, ...(c.kind === 'group' && c.title ? { title: c.title } : {}) })

  function saveChat(c: Json, lastTs = 0, announce = true) {
    store.putChat(c, lastTs)
    if (announce) emit({ type: 'chat_update', chatId: c.id, chat: c })
  }

  // The same, for a send that may start a chat: if nobody matches, the
  // contact list may just not have arrived yet (the line is up before the
  // first contacts sync has finished; or they became a contact a moment ago).
  // Ask the server once, then look again.
  async function resolveChatFresh(q: unknown, create = false): Promise<Json> {
    try {
      return resolveChat(q, create)
    } catch (e) {
      if ((e as RpcError).code !== 'no_chat' || !cfg.deviceToken) throw e
      await refreshContacts().catch(() => {})
      return resolveChat(q, create)
    }
  }

  // Find a chat from what a person or an agent typed: an id, a dm: id, a
  // contact's id or email, or a title/name ("Finn").
  function resolveChat(q: unknown, create = false): Json {
    const myId = needMe()
    const key = String(q ?? '').trim()
    if (!key) throw new RpcError('bad_request', 'Which chat? Pass `chat`.')
    const hit = store.chat(key)
    if (hit) return hit
    const users = store.users().filter((u) => u.id !== myId)
    let other: Json | undefined
    if (key.startsWith('dm:')) {
      const ids = key.slice(3).split(',')
      if (ids.length === 2 && ids.includes(myId) && dmId(ids[0], ids[1]) === key) other = store.user(ids.find((x) => x !== myId) || myId) || { id: ids.find((x) => x !== myId) }
    } else {
      const lower = key.toLowerCase()
      other = users.find((u) => u.id === key || u.email?.toLowerCase() === lower)
      if (!other) {
        const byTitle = store.chats().filter((c) => c.title?.toLowerCase() === lower)
        if (byTitle.length === 1) return byTitle[0]
        const byName = users.filter((u) => u.name?.toLowerCase() === lower)
        if (byName.length === 1) other = byName[0]
      }
    }
    if (!other) throw new RpcError('no_chat', `No chat or contact called "${key}".`)
    if (other.bridge) {
      // Someone on WhatsApp: their chat, never a Waffles DM.
      const bridged = store.chat(other.id)
      if (bridged) return bridged
      throw new RpcError('no_chat', `You haven't talked to ${other.name || other.id} on ${(BRIDGES as Json)[other.bridge]?.name || other.bridge} yet.`)
    }
    const id = dmId(myId, other.id)
    const existing = store.chat(id)
    if (existing) return existing
    if (!create) throw new RpcError('no_chat', `You haven't talked to ${other.name || other.id} yet.`)
    const chat = newChat({ id, kind: 'dm', members: [myId, other.id].sort() })
    saveChat(chat, Date.now())
    return chat
  }

  // A server group: one chat, `grp:<id>`, whose members
  // the server keeps. Joining, leaving and renaming arrive as {t:'group'}.
  function syncGroup(g: { id: string; title: string; members: string[] }) {
    const myId = needMe()
    if (!g?.id?.startsWith('grp:') || !Array.isArray(g.members)) return
    const members = [...g.members].sort()
    const chat = store.chat(g.id)
    if (!members.includes(myId)) {
      if (chat && chat.members.includes(myId)) saveChat({ ...chat, members: chat.members.filter((m: string) => m !== myId), left: true })
      return
    }
    if (!chat) return saveChat(newChat({ id: g.id, kind: 'group', members, title: g.title }), Date.now())
    if (chat.title !== g.title || chat.members.join() !== members.join() || chat.left) saveChat({ ...chat, title: g.title, members, left: undefined })
  }
  async function syncGroups() {
    if (!cfg.deviceToken) return
    for (const g of await api().groups()) syncGroup({ id: g.chat, title: g.title, members: g.members })
  }

  // ── Messages ──────────────────────────────────────────────────────────
  // A wire 'message' event as a shapes.js message.
  const toMessage = (ev: WireEvent, chat: Json): Json => ({
    id: ev.id,
    chatId: chat.id,
    from: ev.from,
    kind: ev.attachment ? 'attachment' : 'text',
    text: ev.text || '',
    ts: ev.ts,
    via: chat.transport,
    reactions: {},
    ...(ev.replyTo ? { replyTo: ev.replyTo } : {}),
    ...(ev.attachment ? { attachment: ev.attachment } : {}),
    ...(ev.assistedBy ? { assistedBy: ev.assistedBy } : {}),
    // Older events have no author: anything an agent helped with counts as the agent's.
    // Older events have no author: they were all meant for people.
    author: ev.author === 'agent' ? 'agent' : 'human',
    ...(ev.approved ? { approved: true } : {}),
    ...(ev.author === 'agent' && isIntent(ev.intent) ? { intent: ev.intent } : {}),
  })

  // Fold one wire event into the store. Used for what arrives and for what
  // we send ourselves, so every device ends up with the same history.
  function apply(ev: WireEvent): boolean {
    const myId = needMe()
    const ref = ev.chat
    if (!ref || !Array.isArray(ref.members) || !ref.members.includes(myId) || !ref.members.includes(ev.from)) return false
    if (ref.kind === 'dm' && (ref.members.length !== 2 || ref.id !== dmId(ref.members[0], ref.members[1]))) return false
    let chat = store.chat(ref.id)
    if (!chat) {
      if (ev.kind !== 'message') return false // nothing to react to yet
      chat = newChat(ref)
      saveChat(chat, ev.ts)
    } else if (chat.kind === 'group' && !String(chat.id).startsWith('grp:') && chat.members.includes(ev.from) && (ref.title !== chat.title || ref.members.join() !== chat.members.join())) {
      // Group members may rename it or change who's in it.
      chat = { ...chat, title: ref.title || chat.title, members: [...ref.members] }
      saveChat(chat)
    }

    switch (ev.kind) {
      case 'message': {
        if (store.message(ev.id)) return true // redelivered
        // A file's key stays in the node (kv), not in the message the UI and agents see.
        const blob = ev.attachment?.blob
        if (blob?.id && blob?.key) store.set(`file:${ev.id}`, JSON.stringify({ id: String(blob.id), key: String(blob.key), sha256: String(blob.sha256 || '') }))
        const m = toMessage(blob ? { ...ev, attachment: { ...ev.attachment, blob: undefined, file: true } } : ev, chat)
        store.putMessage(m)
        // Agent-stream messages are for agents: no unread, no reordering for people.
        if (m.author === 'agent') { saveChat(chat, 0, false); emit({ type: 'message', chatId: chat.id, message: m }); return true }
        if (ev.from !== myId) chat.unread = { ...chat.unread, [myId]: (chat.unread?.[myId] || 0) + 1 }
        // shapes.js's applyEvent bumps unread itself on 'message', so no chat_update here.
        saveChat(chat, ev.ts, false)
        emit({ type: 'message', chatId: chat.id, message: m })
        return true
      }
      case 'reaction': {
        const m = ev.msgId && store.message(ev.msgId)
        if (!m || m.chatId !== chat.id || !ev.emoji) return false
        const list: string[] = m.reactions[ev.emoji] || []
        const has = list.includes(ev.from)
        if (ev.off ? !has : has) return true // already so
        m.reactions = { ...m.reactions, [ev.emoji]: ev.off ? list.filter((x) => x !== ev.from) : [...list, ev.from] }
        if (!m.reactions[ev.emoji].length) delete m.reactions[ev.emoji]
        store.putMessage(m)
        emit({ type: 'message_update', chatId: chat.id, message: m })
        return true
      }
      case 'read': {
        // Our own other device read it: clear the count here too.
        if (ev.from === myId && chat.unread?.[myId]) {
          chat.unread = { ...chat.unread, [myId]: 0 }
          saveChat(chat)
        }
        return true
      }
      case 'sees': {
        // Someone in the chat let their agent see it, or stopped: everyone
        // in it should know whose AI can read along.
        if (!chat.members.includes(ev.from)) return false
        if (!!chat.sees?.[ev.from] === !!ev.on) return true
        chat.sees = { ...chat.sees, [ev.from]: !!ev.on }
        saveChat(chat)
        return true
      }
      case 'typing': {
        if (ev.from !== myId && Date.now() - ev.ts < 10_000) emit({ type: 'typing', chatId: chat.id, user: ev.from, until: Date.now() + 3000 }, false)
        return true
      }
    }
    return false
  }

  // ── Sending: outbox → fan-out → server ────────────────────────────────
  // Our events wait in the outbox until the server has them, so a message
  // written on a plane goes out when the Mac reconnects.
  let flushing: Promise<void> | null = null

  function enqueue(ev: WireEvent) {
    store.queueFrame({ ev: signEvent(ev as any, keys) })
    void flush()
  }

  function flush(): Promise<void> {
    if (!conn.connected || !cfg.deviceId) return Promise.resolve()
    if (flushing) return flushing.then(() => flush())
    const run = (async () => {
      await null // so `flushing` is set before the body can finish
      for (const { id, frame } of store.outbox()) {
        if (!conn.connected || stopped) return
        if (!(await fanout(frame.ev))) return
        if (stopped) return // stop() closes the store: the frame stays queued for next time
        store.dropFrame(id)
      }
    })()
    flushing = run.finally(() => { flushing = null })
    return flushing
  }

  // One box per device of every member (and our other devices). A member
  // with no device yet (signed up, never opened Waffles) is owed the event:
  // it goes out when one of their devices comes online (payOwed).
  async function fanout(ev: WireEvent): Promise<boolean> {
    const deviceId = cfg.deviceId!
    for (const userId of ev.chat.members) {
      const devices = (await devicesFor(userId)).filter((d) => d.deviceId !== deviceId)
      if (stopped) return false // stopped while asking the server: the store may be closed now
      if (!devices.length) {
        if (userId !== me()) store.owe(userId, ev as Json)
        continue
      }
      for (const d of devices) {
        const env = seal(ev, deviceId, d.boxPub, keys)
        if (!conn.send({ t: 'env', to: [d.deviceId], env })) return false
      }
    }
    return true
  }

  // Someone we owe events came online: seal them to their devices now.
  const OWED_TTL = 30 * 86400_000 // like the server's mailbox
  async function payOwed(userId: string) {
    const owed = store.owedTo(userId)
    if (!owed.length || !conn.connected || !cfg.deviceId) return
    store.expireOwed(Date.now() - OWED_TTL)
    const devices = (await devicesFor(userId, true)).filter((d) => d.deviceId !== cfg.deviceId)
    if (!devices.length) return
    for (const o of owed) {
      for (const d of devices) {
        if (!conn.send({ t: 'env', to: [d.deviceId], env: seal(o.ev as WireEvent, cfg.deviceId, d.boxPub, keys) })) return
      }
      store.dropOwed(userId, o.evId)
    }
    log(`delivered ${owed.length} waiting event(s) to ${userId}`)
  }

  // A new event from us: apply it here, then send it everywhere.
  function originate(chat: Json, body: Partial<WireEvent>): WireEvent {
    const ev = { v: 0, chat: chatRef(chat), id: randomUUID(), from: needMe(), ts: Date.now(), ...body } as WireEvent
    apply(ev)
    enqueue(ev)
    return ev
  }

  // ── Receiving ─────────────────────────────────────────────────────────
  // 'applied' and 'rejected' are both acked; a throw (network trouble while
  // looking up the sender) leaves the item in the mailbox for next time.
  async function receive(f: Frame): Promise<'applied' | 'rejected'> {
    const env = f.env as Envelope
    const fromDevice = String(f.from || env?.from || '')
    if (!env?.box || !env?.nonce || !fromDevice) return 'rejected'
    const dev = await deviceById(fromDevice)
    if (!dev) return 'rejected'
    const ev = openEnv(env, dev.boxPub, keys) as WireEvent | null
    if (!ev) return 'rejected'
    if (!verifyEvent(ev as any, dev.signPub) || ev.from !== dev.userId) {
      log(`dropped an event from ${fromDevice}: bad signature or sender`)
      return 'rejected'
    }
    // A stranger in a group? Learn their name before showing them.
    if (!store.user(ev.from)) await refreshContacts().catch(() => {})
    return apply(ev) ? 'applied' : 'rejected'
  }

  // Frames are handled one at a time, in order.
  let queue: Promise<unknown> = Promise.resolve()
  const serial = (fn: () => Promise<unknown>) => (queue = queue.then(fn).catch((e) => log('frame failed:', e)))

  function onFrame(f: Frame) {
    switch (f.t) {
      case 'env':
        serial(async () => {
          const r = await receive(f)
          if (r === 'rejected') log('rejected envelope', f.id)
          conn.send({ t: 'ack', id: f.id })
        })
        break
      case 'presence':
        serial(async () => {
          if (!store.user(f.userId)) await refreshContacts().catch(() => {})
          setPresence(f.userId, f.online ? 'online' : 'away')
          // Any word about them may mean a first device: pay what we owe.
          await payOwed(f.userId).catch((e) => log('owed:', (e as Error).message))
        })
        break
      case 'contact_added':
        // The server says how we met (tier); apply it now, then pick up the full
        // contact (identities, tier as the server has it) without waiting a minute.
        if (f.user?.id) { upsertUser(f.user); if (f.tier) policy.setTier(f.user.id, f.tier) }
        serial(async () => { await refreshContacts().catch(() => {}); void asks.refresh() })
        break
      case 'requests':
        void asks.refresh()
        break
      case 'account':
        // Their name or their computers changed, from here or somewhere else.
        serial(async () => { await refreshMyDevices().catch(() => {}); emit({ type: 'account' }, false) })
        break
      case 'relationship':
        policy.setTier(String(f.userId), f.tier)
        break
      case 'identity':
        // Someone's verified identities changed (identities.ts): pick them up.
        serial(async () => refreshContacts().catch(() => {}))
        break
      case 'group':
        serial(async () => syncGroup(f.group))
        break
      case 'error':
        log('server error:', f.code, f.message || '', f.to || '')
        break
    }
  }

  const conn = createConnection({
    home,
    log,
    onOpen: async () => {
      await serial(async () => {
        cfg = loadConfig(home)
        ensureMe()
        await refreshMyDevices().catch((e) => log('me:', e.message))
        await refreshContacts().catch((e) => log('contacts:', e.message))
        await syncGroups().catch((e) => log('groups:', e.message))
        void asks.refresh()
        if (me()) setPresence(me()!, 'online')
        await flush()
      })
    },
    onFrame,
    onClose: () => { if (me()) setPresence(me()!, 'away') },
  })

  // ── Assists (the agent's visible life) ────────────────────────────────
  function putAssist(a: Json) {
    store.putAssist(a)
    emit({ type: 'assist', chatId: a.chatId, assist: a })
    return a
  }

  const harnessOf = (p: Json) => (typeof p?.harness === 'string' && p.harness ? p.harness : agent())

  // ── Bridges ───────────────────────────────────────────────────────────
  function bridgesState() {
    const out: Json = {}
    for (const [k, v] of Object.entries(BRIDGES)) out[k] = { ...v }
    for (const n of NETWORKS) {
      const b = bridges.get(n)
      const cur = b?.current?.()
      out[n] = { ...(out[n] || { name: n }), status: 'unlinked', ...(cur ? publicStatus(cur) : {}), ...(choice.choices.has(n) ? { chats: choice.summary(n) } : {}) }
    }
    return out
  }

  // A bridge status as the UI keeps it under bridges[network]. `account` is
  // always present (null when unlinked) so an unlink clears it in the UI.
  function publicStatus(s: BridgeStatus): Json {
    const { network, ...rest } = s
    return { ...rest, account: s.account ?? null, accountName: s.accountName ?? null }
  }

  const bridgeColor = '#25D366'

  const genericTitle = (t: string) => !t || /^\+?\d[\d ]*$/.test(t) || t === 'WhatsApp group' || t === 'WhatsApp contact' || t === 'WhatsApp'
  const numberLike = (s: string) => /^\+?\d[\d ]*$/.test(s)

  // The owner's own WhatsApp number, as WhatsApp on this Mac has it: told to
  // the server once per number, as this device's (weaker) claim.
  let onNumber = ''
  function ownNumber(account: string | null | undefined) {
    const phone = String(account || '').replace(/\D/g, '')
    if (!phone || !me() || !cfg.deviceToken) return
    if (phone !== onNumber) { onNumber = phone; void asks.refresh() } // the invites that came to it say more now
    if (store.get('wa_self_claimed') === phone) return
    api().whatsappSelf(phone).then(() => store.set('wa_self_claimed', phone), (e) => log('whatsapp: telling the server our number:', (e as Error).message))
  }

  // Something arrived from a bridge: people, chats, messages, and what the
  // network itself says about each chat (its unread count). These stay on
  // this Mac; nothing here goes through our server.
  //
  // Answers whether the batch was taken. `false` (not signed in yet) tells
  // the bridge to keep its place and offer the same things again: nothing is
  // dropped because it came too early. The whole batch is written as one
  // transaction, so a big history import costs one commit per thousand
  // messages, not four per message; and a big batch of history tells
  // sidebars to reload once (`resync`) instead of sending an event a message.
  function ingestBatch(raw: BridgeBatch): boolean {
    const myId = me()
    if (!myId) return false
    // Chats the person switched off stop here (bridges/choice.ts).
    const kept = choice.filter(raw)
    // Whatever network it came from, no token-shaped string goes further (./redact.ts).
    const b = redactBatch(kept)
    const count = b.messages.length + (b.updates?.length || 0) + (b.removed?.length || 0) + (b.chats?.length || 0)
    if (!count) return true
    try {
      announce(store.tx(() => ingest(b, myId)))
    } catch (e) {
      // One bad message must not hold up everything behind it: take the rest one at a time.
      log(`${b.network}: a batch of ${count} failed (${(e as Error).message}); taking it piece by piece`)
      const each = (part: Partial<BridgeBatch>) => {
        try { announce(store.tx(() => ingest({ network: b.network, messages: [], history: b.history, ownsUnread: b.ownsUnread, filled: b.filled, ...part }, myId))) } catch (err) { log(`${b.network}: skipped one item: ${(err as Error).message}`) }
      }
      for (const m of b.messages) each({ messages: [m] })
      for (const m of b.updates || []) each({ updates: [m] })
      for (const x of b.removed || []) each({ removed: [x] })
      for (const c of b.chats || []) each({ chats: [c] })
    }
    // An invite link, sent or received.
    try { asks.saw([...b.messages, ...(b.updates || [])]) } catch (e) { log('requests:', (e as Error).message) }
    return true
  }

  const lateHistory = new Map<string, number>() // network → when old messages last turned up after the import
  function ingest(b: BridgeBatch, myId: string): Json[] {
    const outs: Json[] = []
    // A lot of history at once: no event per message, one "reload" at the end.
    // It can arrive among new messages too (a phone sending its old ones after
    // signing in again): the new ones still get their own events.
    const old = b.messages.filter((m) => m.history ?? b.history).length + (b.history ? b.updates?.length || 0 : 0)
    const bulk = old > 20
    const quiet = bulk && !!b.history
    const note = (ev: Json) => { outs.push(record(ev)) }
    const users = new Map<string, Json | undefined>()
    const chats = new Map<string, { chat: Json; lastTs: number; dirty: boolean; settle: boolean; live?: boolean }>()

    const person = (p: BridgedPerson, hush: boolean) => {
      const prev = users.has(p.id) ? users.get(p.id) : store.user(p.id)
      const name = p.name || prev?.name || p.handle || 'Someone'
      const handle = p.handle || prev?.handle || ''
      // Keep a real name over a phone-number fallback.
      const keepName = prev?.name && numberLike(name) && !numberLike(prev.name)
      const next = { id: p.id, name: keepName ? prev!.name : name, handle, email: undefined, avatar: null, color: prev?.color || colorFor(p.id) || bridgeColor, agent: null, harness: null, status: 'bridged', bridge: b.network, clients: [] }
      if (prev && prev.name === next.name && prev.handle === next.handle && prev.bridge === b.network) { users.set(p.id, prev); return }
      users.set(p.id, next)
      store.putUser(next)
      if (!hush) note({ type: 'user', user: next })
    }
    const chatOf = (id: string) => {
      let e = chats.get(id)
      if (!e) {
        const chat = store.chat(id)
        if (!chat) return undefined
        chats.set(id, (e = { chat, lastTs: 0, dirty: false, settle: false }))
      }
      return e
    }

    // WhatsApp moves people from their number to an id of its own (@lid): the same chat, or the same person in a group,
    // then comes under another id. Their number (`handle`), from the app's own list of people, says that it is.
    const numberOf = (userId?: string) => (userId && (users.has(userId) ? users.get(userId) : store.user(userId))?.handle) || ''
    const samePerson = (had: string, id: string, number?: string) => had === id || (!!number && numberOf(had) === number)
    const sameChat = (had: string, id: string, number?: string) => {
      const c = had === id ? undefined : chatOf(had)?.chat
      return had === id || (c?.kind === 'dm' && !!number && numberOf(c.members.find((x: string) => x !== myId)) === number)
    }
    const withNumber = (m: BridgedMessage) => (m.chat.kind === 'dm' ? m.chat.members[0]?.handle : undefined)
    // The copy of a message that is in this chat: a WhatsApp broadcast is in several under one id (take, below).
    const copyIn = (id: string, chatId?: string, number?: string) => {
      const m = store.message(id)
      if (!chatId || m?.chatId === chatId || !SENDER_IDS.has(b.network)) return m
      return store.message(`${id}~${chatId}`) ?? store.copies(id).find((x) => sameChat(x.chatId, chatId, number))
    }
    // Whether `m` is the message we have, changed. Not where someone gave theirs the id of another person's (SENDER_IDS):
    // that would let them change what this person said.
    const same = (had: Json, m: BridgedMessage) => !SENDER_IDS.has(m.network) || (sameChat(had.chatId, m.chat.id, withNumber(m)) && (m.fromMe ? had.from === myId
      : had.from !== myId && (samePerson(had.from, m.from, m.sender?.handle) || nobodys(had))))
    // In a group, the app didn't know who wrote it. Whoever its words come from now is who is shown to have said them.
    const nobodys = (had: Json) => had.from === `${had.chatId}/unknown`
    const saying = (had: Json, m: BridgedMessage, more: Json = {}): Json => {
      if (nobodys(had) && m.sender) person(m.sender, bulk)
      return { ...had, ...(nobodys(had) ? { from: m.from } : {}), text: m.text || '', ...more }
    }
    // One message in. `history`: not a new arrival (never unread, never a nudge).
    const take = (m: BridgedMessage, history: boolean) => {
      const hush = bulk && history
      const people = [...m.chat.members, ...(m.sender ? [m.sender] : [])]
      for (const p of people) person(p, hush)
      const ids = [...new Set(people.map((p) => p.id))]
      let e = chatOf(m.chat.id)
      if (!e) {
        const chat = {
          id: m.chat.id,
          kind: m.chat.kind,
          title: m.chat.title,
          transport: m.network,
          ...(m.chat.account ? { account: m.chat.account } : {}),
          members: [myId, ...ids],
          pinned: false,
          unread: { [myId]: 0 },
          // Bridged chats too: visible to the agent unless switched off.
          sees: { [myId]: true },
        }
        chats.set(chat.id, (e = { chat, lastTs: m.ts, dirty: true, settle: false }))
        if (chat.kind === 'dm' && m.network === 'whatsapp') asks.newChats()
        if (!hush) note({ type: 'chat_update', chatId: chat.id, chat })
      } else {
        const chat = e.chat
        const title = m.chat.title && m.chat.title !== chat.title && !(genericTitle(m.chat.title) && !genericTitle(chat.title)) ? m.chat.title : chat.title
        const newcomers = ids.filter((id) => !chat.members.includes(id))
        if (title !== chat.title || newcomers.length) {
          e.chat = { ...chat, title, members: [...chat.members, ...newcomers] }
          e.dirty = true
          if (!hush) note({ type: 'chat_update', chatId: chat.id, chat: e.chat })
        }
      }
      // Seen it? One message can sit in many chats under one id on its own
      // network (a WhatsApp broadcast: the same id in every recipient's chat).
      // Each chat keeps its copy; the later ones get the chat added to the id.
      let id = m.id
      const there = store.chatOfMessage(id)
      // (The first copy goes with its chat, when that is switched off.)
      if (there !== undefined || store.hasMessage(`${id}~${e.chat.id}`)) {
        if (there === e.chat.id) {
          // Its words weren't readable the first time (WhatsApp writes some messages twice): put them in.
          const had = m.text && m.text !== '[Message]' ? store.message(id) : undefined
          if (had?.text !== '[Message]' || had.deleted || !same(had, m)) return
          const next = saying(had, m)
          store.putMessage(next)
          if (!hush) note({ type: 'message_update', chatId: e.chat.id, message: next })
          return
        }
        id = `${m.id}~${e.chat.id}`
        if (store.hasMessage(id)) return
      }
      const from = m.fromMe ? myId : m.from
      const msg: Json = {
        id,
        chatId: e.chat.id,
        from,
        kind: m.attachment ? 'attachment' : 'text',
        text: m.text || '',
        ts: m.ts,
        via: m.network,
        ...(m.ownId ? { ownId: true } : {}),
        reactions: {},
        ...(m.replyTo ? { replyTo: m.replyTo } : {}),
        ...(m.attachment ? { attachment: m.attachment } : {}),
      }
      store.putMessage(msg)
      e.dirty = true
      e.lastTs = Math.max(e.lastTs, m.ts)
      if (from !== myId) {
        // A network that keeps its own unread counts (`chats`, below) has the
        // last word; otherwise a new arrival is one more unread.
        if (!history && !b.ownsUnread) e.chat.unread = { ...e.chat.unread, [myId]: (e.chat.unread?.[myId] || 0) + 1 }
        // The UI bumps unread for every `message` event; when we didn't, the
        // chat_update at the end carries the real count.
        else e.settle = true
      }
      if (hush) return
      e.live = true
      note({ type: 'message', chatId: e.chat.id, message: msg })
    }

    for (const m of b.messages) take(m, !!(m.history ?? b.history))

    // Words that changed after we took the message (an edit, a late caption),
    // or a message that had none when we passed it.
    for (const m of b.updates || []) {
      const had = copyIn(m.id, m.chat.id, withNumber(m))
      // Not in this chat. Where another has it and there is no number to go by, it may be the same chat under a new id.
      if (!had) { if (!store.hasMessage(m.id) || withNumber(m)) take(m, true); continue }
      if (had.via !== b.network || had.deleted || had.text === (m.text || '') || !same(had, m)) continue
      const next = saying(had, m, b.filled ? {} : { edited: true })
      store.putMessage(next)
      if (!quiet) note({ type: 'message_update', chatId: next.chatId, message: next })
    }
    // Deleted there: kept here as a marker, without its words.
    for (const x of b.removed || []) {
      const had = typeof x === 'string' ? store.message(x) : copyIn(x.id, x.chat, x.number)
      if (!had || had.via !== b.network || had.deleted || (typeof x !== 'string' && x.mine !== (had.from === myId))) continue
      const next: Json = { ...had, text: '', deleted: true }
      delete next.attachment
      store.putMessage(next)
      if (!quiet) note({ type: 'message_update', chatId: next.chatId, message: next })
    }
    // The network's own unread count and archive flag: read on the phone, read here.
    // Muted and "marked as unread" too, so the chat shows what the network's own app shows (./unread.ts).
    for (const s of b.chats || []) {
      const e = chatOf(s.id)
      if (!e) continue
      const next = applyChatState(e.chat, s, myId)
      if (!next) continue
      e.chat = next
      e.dirty = true
      e.settle = true
    }
    for (const e of chats.values()) {
      if (e.dirty) store.putChat(e.chat, e.lastTs)
      if (e.settle && (!bulk || e.live)) note({ type: 'chat_update', chatId: e.chat.id, chat: e.chat })
    }
    if (bulk) note({ type: 'resync', reason: 'history', network: b.network })
    if (bulk && !b.history) lateHistory.set(b.network, Date.now())
    return outs
  }

  // A message copied from another app with a picture in it, on a bridge that can open those.
  const hasPhoto = (m: Json) => !m.deleted && /^\[Photo\]/.test(m.text || '') && !!bridges.get(m.via)?.photo
  // That picture, straight from the app's own files: no copy is saved here.
  async function bridgedPhoto(m: Json): Promise<Json> {
    const where = NETWORK_NAME(m.via)
    // A second copy of one message (a broadcast) has its chat added to the id (`take`, above).
    const id = String(m.id).replace(`~${m.chatId}`, '')
    const got = await bridges.get(m.via)!.photo!({ id, chatId: m.chatId, ts: m.ts })
    if (!got) throw new RpcError('no_photo', `That photo isn't on this computer. Open it in ${where} once, then try again.`)
    return {
      name: `${where} photo ${new Date(m.ts).toISOString().slice(0, 10)}.${got.mime.split('/')[1].replace('jpeg', 'jpg')}`,
      mime: got.mime, size: got.data.length, from: store.user(m.from)?.name || m.from,
      ...(got.preview ? { preview: true, note: `Only a small preview is on this computer; opening the photo in ${where} brings the full one.` } : {}),
      data: Buffer.from(got.data).toString('base64'),
    }
  }

  // Chats from other apps are read-only copies: Waffles never sends into
  // WhatsApp, Slack, Teams, Discord, iMessage, Telegram or email. The person replies in that app.
  function readOnly(chat: Json) {
    const name = NETWORK_NAME(chat.transport)
    return new RpcError(`${chat.transport === 'whatsapp' ? 'wa' : chat.transport}_read_only`, `This chat is a copy from ${name}: Waffles only reads it. Reply in ${chat.transport === 'email' ? 'your mail app' : chat.transport === 'imessage' ? 'the Messages app' : `${name} itself`}.`)
  }

  for (const [network, b] of bridges) {
    if (b.onBatch) b.onBatch(ingestBatch)
    else {
      // A bridge that hands messages over one at a time (the linked-device
      // sidecar): gather what arrives within a moment into one batch, so a
      // history sync of thousands is a few transactions, not thousands.
      let held: BridgedMessage[] = []
      b.onMessage((m) => {
        held.push(m)
        if (held.length > 1) return
        later(() => {
          const messages = held
          held = []
          // History and new arrivals go in separately: they are announced differently.
          const old = messages.filter((x) => x.history)
          const fresh = messages.filter((x) => !x.history)
          if (old.length) ingestBatch({ network, messages: old, history: true })
          if (fresh.length) ingestBatch({ network, messages: fresh })
        }, 20)
      })
    }
    if (b.current) ended.status(b.current(), true, b.chatsOptIn)
    b.onStatus?.((s) => {
      ended.status(s, false, b.chatsOptIn)
      trouble(s)
      emit({ type: 'bridge', network, ...publicStatus(s) })
      if (network === 'whatsapp' && s.status === 'linked') ownNumber(s.account)
      if (s.status === 'linked') void choice.refresh(network).catch(() => {})
    })
  }
  // Bridges start once this Mac is signed in, and not before: until then
  // there is nobody to keep their messages for. They start by themselves the
  // moment sign-in completes (from the sidebar's link, or `waffles login` in
  // another process, which we notice by its config), with no restart.
  let bridgesStarted = false
  function startBridges() {
    if (bridgesStarted || stopped) return
    if (!me()) {
      const next = loadConfig(home)
      if (!next.user) return later(startBridges, opts.loginPollMs ? Math.max(20, opts.loginPollMs) : 1500)
      cfg = next
      ensureMe()
      conn.kick() // signed in from another process: connect now, not at the next retry
    }
    bridgesStarted = true
    for (const b of bridges.values()) b.start?.()
    // On a Mac, WhatsApp switches itself on as it starts. When that fails, it is known now. (Kept from Waffles, it didn't try.)
    const wa = (opts.bridges?.platform ?? process.platform) === 'darwin' ? bridges.get('whatsapp')?.current?.() : undefined
    if (wa?.available && wa.status === 'unlinked' && wa.error) { ended.connect.start('whatsapp'); ended.connect.end('whatsapp', wa.error.code) }
    for (const n of choice.choices.keys()) later(() => void choice.refresh(n, true).catch(() => {}), 50)
  }

  // ── Signing in (first run) ────────────────────────────────────────────
  // With nobody at a terminal, the node signs itself in: it asks the server
  // for a link, the person opens it, signs in and clicks "Link this Mac",
  // and the node notices and connects. One link at a time.
  // Somebody pressed to sign in, and when; for the reports (`stuck`).
  let signing: { since: number; presses: number } | null = null
  function signingIn() {
    if (me()) return
    if (signing) { signing.presses++; return }
    signing = { since: Date.now(), presses: 1 }
    later(() => signInEnded('still'), 3 * 60_000)
  }
  function signInEnded(end: 'done' | 'still') {
    if (!signing) return
    use.count('stuck', { on: 'sign_in', end, at_least_seconds: (Date.now() - signing.since) / 1000, at_least_presses: signing.presses })
    if (end === 'done') signing = null
  }
  let pending: PendingLogin | null = null
  let starting: Promise<PendingLogin> | null = null
  // What an update would cut short: a source being connected (WhatsApp is restarted for it), or a
  // sign-in the person has open in their browser. The Windows app waits for it to be over (and
  // knows by itself about Waffles' own sign-in when its window opened the page).
  let connecting = 0
  let mailSignIn = 0 // when a mail account's sign-in page was given out; 0 once it is done
  const underWay = (): 'connecting' | 'signing in' | null =>
    connecting ? 'connecting'
      : Date.now() - mailSignIn < 10 * 60_000 || [...bridges.values()].some((b) => b.current?.()?.status === 'linking') ? 'signing in'
      : pending && pending.expiresAt > Date.now() && Date.now() - Number(store.get('signin_opened_at') || 0) < 10 * 60_000 ? 'signing in'
      : null

  async function signInLink(): Promise<PendingLogin> {
    if (pending && pending.expiresAt > Date.now() + 30_000) return pending
    if (starting) return starting
    starting = beginLogin({ home, intervalMs: opts.loginPollMs })
      .then((p) => {
        pending = p
        p.done.then(
          (next) => {
            if (pending === p) pending = null
            if (stopped) return
            log(`signed in as ${next.user?.name}`)
            signInEnded('done')
            reload()
          },
          (e) => {
            if (pending === p) pending = null
            log('sign-in:', (e as Error).message)
          },
        )
        return p
      })
      .finally(() => { starting = null })
    return starting
  }

  // Auto-open at most every 12 hours, so an ignored link doesn't nag.
  function mayAutoOpen() {
    const last = Number(store.get('signin_opened_at') || 0)
    return Date.now() - last > 12 * 3600_000
  }

  async function notSignedIn(): Promise<never> {
    const p = await signInLink().catch(() => null)
    if (!p) throw new RpcError('not_signed_in', "Not signed in to Waffles yet, and the Waffles server can't be reached right now. Check your internet connection.")
    throw new RpcError('not_signed_in', `Not signed in yet — open ${p.verifyUrl} to link ${THIS} to Waffles.`, { url: p.verifyUrl, userCode: p.userCode })
  }

  function reload() {
    cfg = loadConfig(home)
    ensureMe()
    conn.kick()
    startBridges()
  }

  // A point in time from what a caller passed: a message id (that message's
  // time), milliseconds, or a date. 0 when there is none.
  function beforeTs(v: unknown): number {
    if (v === undefined || v === null || v === '') return 0
    if (typeof v === 'number') return v > 0 ? v : 0
    const s = String(v)
    const m = store.message(s)
    if (m) return m.ts
    if (/^\d{10,}$/.test(s)) return Number(s)
    const t = Date.parse(s)
    return Number.isFinite(t) ? t : 0
  }

  // The same as a place in a chat, for the agent's tools: null when not given, and an error
  // when it is neither a message nor a time (ignoring it answered with the newest messages instead).
  function placeAt(v: unknown, name: string): Place | null {
    if (v === undefined || v === null || v === '') return null
    const m = store.placeOf(String(v))
    if (m) return m
    const ts = beforeTs(v)
    if (!ts) throw new RpcError('bad_request', `\`${name}\` is neither a message id nor a date this understands. Use a date like 2026-03-01.`)
    return { ts, row: 0 }
  }
  // How much of a chat is here and since when (and, for a period, how much in it), so a page isn't taken for all of it.
  function historyOf(chatId: string, since = 0): Json {
    const s = store.span(chatId)
    return s.messages ? { history: { messages: s.messages, first: day(s.first), last: day(s.last), ...(since ? { since: store.span(chatId, since).messages } : {}) } } : {}
  }
  const day = (ts: number) => new Date(ts).toISOString().slice(0, 10)
  // What to know before judging a source by what is here: its history is still coming in.
  function comingIn(network: string, s: Json): string | null {
    const name = s.name || NETWORK_NAME(network)
    if (s.importing) return `${name} history is still being brought in (${s.importing.done} of ${s.importing.total}, newest chats first); older chats and messages may be missing until it finishes.`
    if (Date.now() - (lateHistory.get(network) || 0) < 2 * 60_000) return `${name} is still fetching older messages; some may be missing until it finishes.`
    return null
  }

  let runtime: Runtime // made below, once `methods` exists (it sends through them)

  // ── RPC methods ───────────────────────────────────────────────────────
  const methods: Record<string, (p: Json) => unknown> = {
    // Everything the sidebar needs to draw itself (shapes.js snapshot shape).
    // `lite` is for accounts with hundreds of chats: every chat is listed,
    // but only the most recent ones come with their messages (the rest with
    // just the last one, for the preview), big bridged groups with a few of
    // their members, and only the people those need. `partial` names the
    // chats whose messages are fetched when opened (`messages`).
    state(p) {
      const myId = needMe()
      const rows = store.chatRows()
      const chats = rows.map((r) => r.chat)
      const ids = new Set(chats.map((c) => c.id))
      const weekAgo = Date.now() - 7 * 86400_000
      const base = {
        seq: store.seq(),
        me: myId,
        bridges: bridgesState(),
        harnesses: HARNESSES,
        assists: Object.fromEntries(store.assists().filter((a) => ids.has(a.chatId) && (a.state === 'ready' || a.startedAt > weekAgo)).map((a) => [a.id, a])),
        insights: {},
        requests: { items: asks.list(), sent: asks.sent() },
        links: Object.fromEntries(links.all()), // chat in another app → the contact it is with
        node: { version: VERSION, connected: conn.connected, server: cfg.server, deviceId: cfg.deviceId ?? null },
      }
      if (!p?.lite) {
        return { ...base, users: Object.fromEntries(store.users().map((u) => [u.id, u])), chats, messages: Object.fromEntries(chats.map((c) => [c.id, store.messages(c.id, 200)])) }
      }
      const messages: Json = {}
      const partial: Json = {}
      const need = new Set<string>([myId])
      const out = chats.map((c, i) => {
        const list = store.messages(c.id, i < LITE_CHATS ? LITE_MESSAGES : 1)
        messages[c.id] = list
        if (i >= LITE_CHATS || list.length >= LITE_MESSAGES) partial[c.id] = true
        for (const m of list) need.add(m.from)
        const big = c.transport !== 'waffles' && c.kind === 'group' && c.members.length > LITE_MEMBERS
        const members: string[] = big ? c.members.slice(0, LITE_MEMBERS) : c.members
        for (const id of big || c.kind === 'group' ? members.slice(0, 4) : members) need.add(id)
        return big ? { ...c, members, memberCount: c.members.length } : c
      })
      const users: Json = {}
      // Everyone on Waffles (they can be messaged), and of the bridged people only those on screen.
      for (const u of store.users()) {
        if (!u.bridge) users[u.id] = u
        else if (need.has(u.id)) users[u.id] = { id: u.id, name: u.name, handle: u.handle, color: u.color, status: u.status, bridge: u.bridge }
      }
      return { ...base, lite: true, users, chats: out, messages, partial }
    },

    // More of one chat for the sidebar: the newest messages, or those before
    // `before` (a message id or a time), with the people who wrote them.
    messages(p) {
      needMe()
      const chat = resolveChat(p.chat)
      const limit = Math.max(1, Math.min(Number(p.limit) || 100, 200))
      const before = store.placeOf(String(p.before ?? '')) ?? beforeTs(p.before)
      const list = before ? store.messagesBefore(chat.id, before, limit) : store.messages(chat.id, limit)
      const users: Json = {}
      for (const id of new Set(list.map((m) => m.from))) { const u = store.user(id); if (u) users[id] = u }
      return { chat: chat.id, messages: list, users, more: list.length >= limit && store.messagesBefore(chat.id, store.placeOf(list[0].id)!, 1).length > 0 }
    },

    // UI events after `since`. `reset` means "too far behind, reload state".
    sync(p) {
      needMe()
      const since = Number(p.since) || 0
      const first = store.firstSeq()
      const events = store.events(since)
      return { seq: store.seq(), events, ...(since > 0 && first > since + 1 ? { reset: true } : {}) }
    },

    // What an agent sees first: chats, most recent first, with unread counts,
    // the last message and pending proposals. Thirty at a time, because an
    // account can hold hundreds: `limit`, `cursor` (from `next`), and filters
    // (`unread_only`, `since`, `network`, `query` on the chat's name). Chats
    // archived on their own network are left out unless asked for. Chats the
    // agent can't see show only that they exist.
    inbox(p) {
      const myId = needMe()
      const limit = Math.max(1, Math.min(Number(p.limit) || 30, 100))
      const query = String(p.query ?? '').trim().toLowerCase()
      const network = String(p.network ?? '').trim().toLowerCase()
      const since = placeAt(p.since, 'since')?.ts ?? 0
      const unreadOnly = p.unread_only === true || p.unreadOnly === true
      const withArchived = p.archived === true || !!query
      const [curTs, curId] = String(p.cursor ?? '').split('|')
      const all = store.chatRows()
      const unreadOf = (c: Json) => c.unread?.[myId] || 0
      const archived = all.filter(({ chat: c }) => c.archived).length
      // Muted and archived chats keep their own counts but stay out of the totals (./unread.ts).
      const totals = unreadTotals(all.map(({ chat: c }) => c), myId)
      const match = all.filter(({ chat: c, lastTs }) =>
        (withArchived || !c.archived) && (!network || c.transport === network) && (!unreadOnly || unreadOf(c) > 0) && (!since || lastTs >= since) && (!query || String(c.title || '').toLowerCase().includes(query) || (c.transport === 'email' && c.members.some((id: string) => id !== myId && `${store.user(id)?.name || ''} ${id}`.toLowerCase().includes(query)))))
      const rest = p.cursor ? match.filter(({ chat: c, lastTs }) => lastTs < Number(curTs) || (lastTs === Number(curTs) && c.id > curId)) : match
      const page = rest.slice(0, limit)
      const ready = store.assists().filter((a) => a.state === 'ready')
      const clip = (t: unknown, n = INBOX_TEXT) => { const s = String(t ?? ''); return [...s].length > n ? `${[...s].slice(0, n).join('')}…` : s }
      const chats = page.map(({ chat: c, lastTs }) => {
        const sees = !!c.sees?.[myId]
        const onWaffles = c.transport === 'waffles'
        const contact = onWaffles ? undefined : contactIn(c.id)
        // The agent stream only exists on Waffles chats; a bridged chat needs just its last message.
        const recent = sees ? store.messages(c.id, onWaffles ? 50 : 1) : []
        const last = recent.filter((m) => m.author !== 'agent').at(-1)
        const fromAgents = recent.filter((m) => m.author === 'agent' && m.from !== myId)
        const lastAgent = fromAgents.at(-1)
        const pending = ready.filter((a) => a.chatId === c.id).map((a) => ({ id: a.id, label: a.proposal?.label, action: a.proposal?.action }))
        return {
          chat: c.id,
          // An email's title is its subject, which can run long: a page of them must stay a size an agent can take.
          title: clip(c.title, INBOX_TITLE),
          kind: c.kind,
          transport: c.transport,
          // Email: whose thread it is, and on which of the owner's addresses (they may have several).
          ...(c.transport === 'email' ? { with: c.members.filter((id: string) => id !== myId).slice(0, 3).map((id: string) => store.user(id)?.name || id), ...(c.members.length > 4 ? { others: c.members.length - 4 } : {}), ...(c.account ? { account: c.account } : {}) } : {}),
          ...(onWaffles ? { tier: policy.chatTier(c) } : {}),
          // A chat in another app with someone who is also a Waffles contact: who, and their tier.
          ...(contact ? { wafflesContact: contact, tier: contact.tier } : {}),
          unread: unreadOf(c),
          ...(c.markedUnread ? { markedUnread: true } : {}),
          ...(c.muted ? { muted: true } : {}),
          ...(c.archived ? { archived: true } : {}),
          sees,
          ...(sees
            ? { ...historyOf(c.id, since), last: last ? { from: last.from === myId ? 'you' : store.user(last.from)?.name || last.from, text: last.deleted ? '(deleted)' : clip(last.text || last.attachment?.title || ''), ts: last.ts } : lastTs ? { ts: lastTs } : null,
                ...(pending.length ? { pending } : {}),
                ...(lastAgent ? { fromTheirAgents: { count: fromAgents.length, last: { from: `${store.user(lastAgent.from)?.name || lastAgent.from}'s agent`, text: clip(lastAgent.text || lastAgent.attachment?.title || '', 300), ts: lastAgent.ts, msgId: lastAgent.id } } } : {}) }
            : { note: "You can't see this chat. Its owner hasn't switched it on." }),
        }
      })
      const more = rest.length - page.length
      const tail = page.at(-1)
      const notices: string[] = []
      for (const [n, s] of Object.entries(bridgesState()) as [string, Json][]) {
        if (s.status !== 'linked') continue
        const late = comingIn(n, s)
        if (late) notices.push(late)
        if (s.stalled?.message) notices.push(s.stalled.message)
        else if (s.error?.message) notices.push(s.error.message)
      }
      return {
        me: { id: myId, name: store.user(myId)?.name },
        chats,
        showing: chats.length,
        total: match.length,
        ...(more > 0 ? { more, next: `${tail!.lastTs}|${tail!.chat.id}`, note: `Showing ${chats.length} of ${match.length} chats, most recent first. Pass cursor: next for the next page, or narrow with query (a name), unread_only, since or network.` } : {}),
        unread: { chats: totals.chats, messages: totals.messages, ...(totals.muted ? { mutedChats: totals.muted } : {}), ...(totals.archived ? { archivedChats: totals.archived } : {}) },
        ...(archived && !withArchived ? { archivedHidden: archived } : {}),
        ...(notices.length ? { notices } : {}),
        ...withTierRules(chats.map((c: any) => c.tier)),
        ...asksSummary(),
        ...agentSummary(),
      }
    },

    // Read a chat, if its owner lets the agent see it: the newest messages,
    // or the ones before `before` (a message id from an earlier page, or a
    // time). The answer stays a readable size: long chats come a page at a
    // time, and a big group's members as a count and a few names. The chibi
    // glances at the newest message while it does.
    read(p) {
      const myId = needMe()
      const chat = resolveChat(p.chat)
      if (!chat.sees?.[myId]) throw new RpcError('sees_off', `You can't see "${chat.title}". Its owner can switch it on in the Waffles panel.`)
      const limit = Math.max(1, Math.min(Number(p.limit) || 30, 200))
      const before = placeAt(p.before, 'before')
      const after = placeAt(p.after, 'after')
      const isBefore = (m: Json, at: Place) => { const x = store.placeOf(m.id)!; return x.ts < at.ts || (x.ts === at.ts && x.row < at.row) }
      // From `after` on, oldest first, up to `before`; without it, the newest (or those just before `before`).
      const all = after ? store.messagesAfter(chat.id, after, limit).filter((m) => !before || isBefore(m, before)) : before ? store.messagesBefore(chat.id, before, limit) : store.messages(chat.id, limit)
      let msgs = all
      const newest = msgs[msgs.length - 1]
      if (newest && !before && !after) {
        const busy = store.assistsFor(newest.id).some((a) => ACTIVE.includes(a.state))
        if (!busy) {
          const a = putAssist({ id: `a_${randomUUID()}`, chatId: chat.id, msgId: newest.id, owner: myId, agents: [{ owner: myId, harness: harnessOf(p) }], state: 'reading', line: 'Reading', log: [], startedAt: Date.now() })
          later(() => {
            const cur = store.assist(a.id)
            if (cur?.state === 'reading') putAssist({ ...cur, state: 'done', line: 'Read it' })
          }, readingMs)
        }
      }
      // Keep the messages that fit, from the end asked for; the rest are a page away.
      let room = READ_CHARS
      let fit = 0
      while (fit < all.length) {
        const cost = Math.min(String(all[after ? fit : all.length - 1 - fit].text || '').length, READ_ONE) + 160
        if (room - cost < 0 && fit > 0) break
        room -= cost
        fit++
      }
      msgs = after ? all.slice(0, fit) : all.slice(all.length - fit)
      // Their agents' replies the AI now has: no longer news for the window (agentReplies).
      seenReplies(chat.id, msgs.filter((m) => m.author === 'agent' && m.from !== myId))
      const older = !after && msgs.length ? store.messagesBefore(chat.id, store.placeOf(msgs[0].id)!, 1).length > 0 : false
      const next = after && msgs.length ? store.messagesAfter(chat.id, store.placeOf(msgs.at(-1)!.id)!, 1)[0] : undefined
      const newer = !!next && (!before || isBefore(next, before))
      const late = chat.transport === 'waffles' ? null : comingIn(chat.transport, (bridgesState() as Json)[chat.transport] || {})
      const name = (id: string) => store.user(id)?.name || id
      // A big group: who spoke in these messages, then a few others, and how many there are.
      const count = chat.members.length
      let members: string[] = chat.members
      if (count > READ_MEMBERS) {
        const spoke = [...new Set(msgs.map((m) => m.from))].filter((id) => chat.members.includes(id))
        members = [...new Set([...spoke, ...chat.members])].slice(0, READ_MEMBERS)
      }
      return {
        chat: { id: chat.id, title: chat.title, kind: chat.kind, transport: chat.transport, ...(chat.account ? { account: chat.account } : {}), members: members.map(name), ...(count > members.length ? { memberCount: count, membersNote: `${members.length} of ${count} members shown` } : {}) },
        messages: msgs.map((m) => {
          const text = String(m.text || '')
          return {
            id: m.id,
            from: m.from === myId ? `${name(m.from)} (you)` : name(m.from),
            text: text.length > READ_ONE ? `${text.slice(0, READ_ONE)}… [cut: ${text.length} characters in all]` : text,
            ts: m.ts,
            time: new Date(m.ts).toISOString(),
            // The thumbnail is for eyes in the chat UI; an agent gets that one exists.
            ...(m.attachment ? { attachment: (({ thumb, ...a }) => (thumb ? { ...a, hasThumb: true } : a))(m.attachment) } : {}),
            ...(hasPhoto(m) ? { photo: true } : {}),
            ...(m.replyTo ? { replyTo: m.replyTo } : {}),
            ...(Object.keys(m.reactions || {}).length ? { reactions: m.reactions } : {}),
            ...(m.assistedBy ? { assistedBy: m.assistedBy } : {}),
            ...(m.edited ? { edited: true } : {}),
            ...(m.deleted ? { deleted: true } : {}),
            author: m.author === 'agent' ? 'agent' : 'human',
            // The user's own side has two agents: say which wrote it, so they don't repeat or contradict each other.
            ...(m.author === 'agent' && m.from === myId ? { by: m.intent ? 'your user\'s always-on agent' : 'your user\'s AI in a session' } : {}),
            ...(m.approved ? { approved: true } : {}),
          }
        }),
        ...historyOf(chat.id),
        ...(older ? { more: true, before: msgs[0].id, note: `Older messages exist: call again with before: "${msgs[0].id}", or with after: a date to start there. These alone don't show what the chat was like before ${day(msgs[0].ts)}.` } : {}),
        ...(newer ? { more: true, after: msgs.at(-1)!.id, note: `Newer messages${before ? ' in this period' : ''} exist: call again with after: "${msgs.at(-1)!.id}"${before ? ' and the same before' : ''}.` } : {}),
        ...(late ? { notices: [late] } : {}),
      }
    },

    // The owner's own words, over our network or the chat's bridge. A call an
    // agent makes (`agent: true`) is held to the same "sees" rule as read:
    // it can't send into a chat hidden from it.
    async send(p) {
      const chat = await resolveChatFresh(p.chat, true)
      // Two streams. to: 'agent' is agent-to-agent (the other side's agent reads
      // it; no person sees it). Otherwise these are a person's words for a
      // person: typed by the owner, or relayed by their agent because they asked.
      const toAgent = p.to === 'agent'
      const viaAgent = p.agent === true
      if (chat.transport !== 'waffles') {
        if (toAgent) throw new RpcError('bad_request', `${NETWORK_NAME(chat.transport)} can't hide agent messages from people, so agents only talk over Waffles chats.`)
        throw readOnly(chat)
      }
      if (viaAgent && !chat.sees?.[needMe()]) throw new RpcError('sees_off', `You can't see "${chat.title}", so you can't send there. Its owner can switch it on in the Waffles panel.`)
      const text = String(p.text ?? '').slice(0, toAgent ? AGENT_STREAM_MAX : 4000)
      if (!text.trim()) throw new RpcError('bad_request', 'Nothing to send.')
      if (viaAgent && !toAgent && [...text].length > AGENT_MAX_CHARS)
        throw new RpcError('too_long', `That's ${[...text].length} characters; words you send to a person for the user are capped at ${AGENT_MAX_CHARS}. Shorten it, or send the detail to their agent (waffles_agent_send).`)
      const refused = toAgent ? policy.agent(chat, [...text].length, false) : viaAgent ? policy.human(chat, text) : null
      if (refused) throw new RpcError(refused.code, refused.message)
      const ev = originate(chat, { kind: 'message', text, author: toAgent ? 'agent' : 'human', ...(toAgent && isIntent(p.intent) ? { intent: p.intent } : {}), ...(viaAgent || toAgent ? { assistedBy: harnessOf(p) } : {}), ...(p.replyTo ? { replyTo: String(p.replyTo) } : {}) })
      if (!toAgent) markRead(chat, false)
      return { ok: true, message: store.message(ev.id) }
    },

    // Agent-to-agent: context for the other people's agents. Never shown to people.
    async agent_send(p) {
      const r = (await methods.send({ ...p, to: 'agent', agent: true })) as Json
      // Nobody may be reading on their side: say so, so the sender doesn't wait on it.
      const chat = store.chat(r.message?.chatId)
      const silent = chat ? others(chat).filter((u: string) => !agentHeardFrom(u)) : []
      if (silent.length) r.note = `${silent.map((u: string) => store.user(u)?.name || 'They').join(', ')} ${silent.length > 1 ? 'have' : 'has'} never had an agent answer on Waffles, so there may be no agent reading on their side. Don't wait on a reply; tell the user, and they can ask the person directly.`
      return r
    },

    // A file, any kind: encrypted here with a fresh key, the ciphertext to the
    // server's blob store, the key inside the sealed message. It shows in the
    // chat as one compact chip (with a thumbnail for pictures and videos);
    // whoever receives it fetches the bytes only if they want them.
    async send_file(p) {
      const myId = needMe()
      const chat = await resolveChatFresh(p.chat, true)
      if (p.agent === true && !chat.sees?.[myId]) throw new RpcError('sees_off', `You can't see "${chat.title}", so you can't send there.`)
      if (chat.transport !== 'waffles') throw new RpcError('bad_request', 'Files go over Waffles chats only, not bridged ones.')
      let data: Uint8Array
      let name = String(p.name || '').trim()
      if (p.path) {
        if (opts.localFiles === false) throw new RpcError('bad_request', 'Pass the file as `data` (base64) here; paths only work on your own computer.')
        const f = Bun.file(String(p.path))
        if (!(await f.exists())) throw new RpcError('not_found', `No file at ${p.path}.`)
        if (f.size > MAX_FILE) throw new RpcError('too_large', `That's ${humanSize(f.size)}; files are ${humanSize(MAX_FILE)} at most.`)
        data = new Uint8Array(await f.arrayBuffer())
        name ||= basename(String(p.path))
      } else if (typeof p.url === 'string' && p.url) {
        const got = await fetchPublic(p.url)
        data = got.data
        name ||= got.name
        if (!p.mime && got.mime && got.mime !== 'application/octet-stream') p.mime = got.mime
      } else if (typeof p.data === 'string' && p.data) {
        data = new Uint8Array(Buffer.from(String(p.data).replace(/^data:[^,]*,/, ''), 'base64'))
      } else throw new RpcError('bad_request', 'Pass `url` (a public link), `path` (a file on this computer) or `data` (base64).')
      if (!data.length) throw new RpcError('bad_request', 'That file is empty.')
      if (data.length > MAX_FILE) throw new RpcError('too_large', `That's ${humanSize(data.length)}; files are ${humanSize(MAX_FILE)} at most.`)
      name = (name || 'file').slice(0, 200)
      const mime = String(p.mime || '') || mimeOf(name)
      const toAgent = p.to === 'agent'
      const caption = String(p.text ?? p.caption ?? '').slice(0, toAgent ? AGENT_STREAM_MAX : 4000)
      if (p.agent === true && !toAgent && [...caption].length > AGENT_MAX_CHARS) throw new RpcError('too_long', `Captions you write for a person are ${AGENT_MAX_CHARS} characters at most.`)
      const refused = p.agent === true && toAgent ? policy.agent(chat, [...caption].length, true) : null
      if (refused) throw new RpcError(refused.code, refused.message)
      const thumb = typeof p.thumb === 'string' && /^data:image\/(jpeg|png|webp);base64,/.test(p.thumb) && p.thumb.length <= MAX_THUMB ? p.thumb : undefined
      const sha256 = createHash('sha256').update(data).digest('hex')
      const sealed = sealFile(data)
      if (!cfg.deviceToken) throw new RpcError('not_signed_in', 'Not signed in to Waffles yet.')
      const { id } = await api().putBlob(sealed.ciphertext)
      const attachment = { type: 'file', title: name, subtitle: `${humanSize(data.length)} · ${mime}`, name, mime, size: data.length, ...(thumb ? { thumb } : {}), blob: { id, key: sealed.key, sha256 } }
      const ev = originate(chat, { kind: 'message', text: caption, attachment, author: toAgent ? 'agent' : 'human', ...(p.agent === true || toAgent ? { assistedBy: harnessOf(p) } : {}) })
      markRead(chat, false)
      return { ok: true, message: store.message(ev.id) }
    },

    // Fetch a file someone sent, or the picture in a chat copied from another
    // app (bridgedPhoto). A file: download, check, decrypt. On your own computer
    // it's saved under ~/.waffles/files and the path comes back; the bytes come
    // back too (base64) when small enough or when asked (inline).
    async fetch_file(p) {
      needMe()
      const msgId = String(p.msgId ?? p.id ?? '')
      const m = store.message(msgId)
      if (m && p.agent === true && !store.chat(m.chatId)?.sees?.[needMe()]) throw new RpcError('sees_off', "You can't see the chat that message is in. Its owner can switch it on in the Waffles panel.")
      if (m && hasPhoto(m)) return await bridgedPhoto(m)
      if (!m?.attachment?.file) throw new RpcError('not_found', 'No file in that message.')
      const ref = store.get(`file:${msgId}`)
      if (!ref) throw new RpcError('not_found', "This node doesn't have the key for that file (it was sent before this device joined).")
      const { id, key, sha256 } = JSON.parse(ref)
      const plain = openFile(await api().getBlob(id), key)
      if (!plain) throw new RpcError('bad_file', "That file couldn't be decrypted.")
      if (sha256 && createHash('sha256').update(plain).digest('hex') !== sha256) throw new RpcError('bad_file', "That file didn't match what was sent.")
      const out: Json = { name: m.attachment.name || m.attachment.title, mime: m.attachment.mime || 'application/octet-stream', size: plain.length, from: store.user(m.from)?.name || m.from }
      if (opts.localFiles !== false) {
        const dir = joinPath(home, 'files')
        mkdirSync(dir, { recursive: true, mode: 0o700 })
        const path = joinPath(dir, `${msgId.slice(0, 8)}-${safeName(out.name)}`)
        writeFileSync(path, plain, { mode: 0o600 })
        out.path = path
      }
      if (p.inline === true || (p.inline !== false && plain.length <= INLINE_MAX) || opts.localFiles === false) {
        if (plain.length > MAX_FILE) throw new RpcError('too_large', 'Too big to return inline.')
        out.data = Buffer.from(plain).toString('base64')
      }
      return out
    },

    // The agent holds something ready for its owner: an assist in `ready`.
    propose(p) {
      const myId = needMe()
      const chat = resolveChat(p.chat)
      if (!chat.sees?.[myId]) throw new RpcError('sees_off', `You can't see "${chat.title}", so you can't propose anything there.`)
      // A copy of another app's chat: the person replies in that app, so nothing here can send it.
      if (chat.transport !== 'waffles') throw new RpcError('read_only', `This chat is a copy from ${NETWORK_NAME(chat.transport)}: the user replies there. Give them the text to send in ${NETWORK_NAME(chat.transport)} instead.`)
      const payload = p.payload || {}
      if (!PAYLOAD_KINDS.includes(payload.kind)) throw new RpcError('bad_request', `payload.kind must be one of ${PAYLOAD_KINDS.join(', ')}.`)
      if (payload.kind === 'text' ? !String(payload.text || '').trim() : !payload.title) throw new RpcError('bad_request', payload.kind === 'text' ? 'payload.text is required.' : 'payload.title is required.')
      if (!p.label) throw new RpcError('bad_request', 'label is required: one line the owner reads, like "Send Finn the demo link?"')
      // Under the newest message a person can see (the panel shows no agent-stream messages, so a suggestion
      // tied to one would never show).
      const msgId = p.msgId && store.message(String(p.msgId))?.author !== 'agent' ? String(p.msgId) : store.messages(chat.id, 40).filter((m) => m.author !== 'agent' && !m.deleted).at(-1)?.id ?? store.messages(chat.id, 1)[0]?.id
      if (p.msgId && store.message(String(p.msgId))?.chatId !== chat.id) throw new RpcError('bad_request', 'msgId is not in that chat.')
      const proposal = { label: String(p.label), ...(p.detail ? { detail: String(p.detail) } : {}), action: String(p.action || 'Send'), payload }
      const a = putAssist({ id: `a_${randomUUID()}`, chatId: chat.id, msgId: msgId ?? null, owner: myId, agents: [{ owner: myId, harness: harnessOf(p) }], state: 'ready', line: proposal.label, proposal, log: [], startedAt: Date.now() })
      return { id: a.id, state: a.state }
    },

    // The owner's own calendar, free/busy only, for their own AI (the always-on agent has the same).
    async free_busy(p) {
      needMe()
      const s = runtime.state.settings()
      if (!s.calendar) return { freeBusy: null, note: 'No calendar is set up. The user can add one (an .ics link or file) with waffles_settings, calendar.' }
      const now = Date.now()
      const days = p.day ? daysNamed(String(p.day), now) : []
      if (p.day && !days.length) throw new RpcError('bad_request', 'day: a weekday, "today" or "tomorrow".')
      const n = Math.max(1, Math.min(Number(p.days) || 7, 14))
      const cal = await runtime.calendar(Math.max(n, 7) + 1)
      if (!cal) throw new RpcError('calendar_unreadable', "The user's calendar couldn't be read just now.")
      return { freeBusy: days.length ? freeBusyForDays(cal.busy, days, { now, workHours: s.workHours, unsure: cal.unsure }) : freeBusyText(cal.busy, { now, days: n, workHours: s.workHours, unsure: cal.unsure }) }
    },

    // The owner said yes: the payload goes out as their message.
    async approve(p) {
      const myId = needMe()
      const a = store.assist(String(p.id ?? p.assistId ?? ''))
      if (!a || a.owner !== myId || a.state !== 'ready') throw new RpcError('not_ready', 'Nothing to approve there.')
      // What goes out is exactly what the person was shown, or nothing.
      if (p.shown !== undefined && !sameProposal(p.shown, a.proposal)) throw new RpcError('changed', 'This suggestion changed after it was shown. Nothing was sent; look at it again before approving.')
      const chat = store.chat(a.chatId)
      if (!chat) throw new RpcError('no_chat', 'That chat is gone.')
      const pl = a.proposal.payload
      const body: Partial<WireEvent> =
        pl.kind === 'text'
          ? { text: String(pl.text) }
          : { text: '', attachment: { type: pl.kind, title: String(pl.title), ...(pl.subtitle ? { subtitle: String(pl.subtitle) } : {}), ...(pl.url ? { url: String(pl.url) } : {}), ...(pl.when ? { when: pl.when } : {}) } }
      if (chat.transport !== 'waffles') throw readOnly(chat)
      // The owner chose to send it: a person's message (drafted by their agent).
      const ev = originate(chat, { kind: 'message', ...body, author: 'human', approved: true, assistedBy: a.agents?.[0]?.harness || agent() })
      putAssist({ ...a, state: 'done', line: 'Sent', proposal: undefined, sentMsgId: ev.id })
      runtime.contextSharing.outcome(a.id, 'approved')
      return { ok: true, message: store.message(ev.id) }
    },

    dismiss(p) {
      const a = store.assist(String(p.id ?? p.assistId ?? ''))
      if (!a || a.owner !== needMe()) throw new RpcError('no_assist', 'No such proposal.')
      putAssist({ ...a, state: 'dismissed', line: 'You chose Not now', proposal: undefined })
      runtime.contextSharing.outcome(a.id, 'refused')
      return { ok: true }
    },

    // Whether this person's agent may see a chat. The others in a Waffles
    // chat are told, so nobody's AI reads along unannounced; a bridged chat's
    // network has no way to carry it.
    set_sees(p) {
      const myId = needMe()
      const chat = resolveChat(p.chat)
      chat.sees = { ...chat.sees, [myId]: !!p.on }
      saveChat(chat)
      if (chat.transport === 'waffles') enqueue({ v: 0, kind: 'sees', chat: chatRef(chat), id: randomUUID(), from: myId, ts: Date.now(), on: !!p.on })
      return { ok: true, sees: !!p.on }
    },

    react(p) {
      const myId = needMe()
      const chat = resolveChat(p.chat)
      const m = store.message(String(p.msgId))
      if (!m || m.chatId !== chat.id) throw new RpcError('bad_request', 'No such message in that chat.')
      const emoji = String(p.emoji || '')
      if (!emoji) throw new RpcError('bad_request', 'Which emoji?')
      if (chat.transport !== 'waffles') throw readOnly(chat)
      const off = (m.reactions[emoji] || []).includes(myId)
      originate(chat, { kind: 'reaction', msgId: m.id, emoji, ...(off ? { off: true } : {}) })
      return { ok: true, on: !off }
    },

    mark_read(p) {
      markRead(resolveChat(p.chat), true)
      return { ok: true }
    },

    // Typing dots for the others. Dropped when offline: stale dots help nobody.
    typing(p) {
      const chat = resolveChat(p.chat)
      if (chat.transport === 'waffles' && conn.connected) enqueue({ v: 0, kind: 'typing', chat: chatRef(chat), id: randomUUID(), from: needMe(), ts: Date.now() })
      return { ok: true }
    },

    // A new group (or a DM, with one other member).
    async create_chat(p) {
      const myId = needMe()
      const members = [...new Set([myId, ...((p.members as string[]) || []).map(String)])]
      if (members.length < 2) throw new RpcError('bad_request', 'Who with? Pass `members`.')
      if (members.length === 2 && !p.title) return { chat: await resolveChatFresh(members.find((x) => x !== myId), true) }
      const chat = newChat({ id: randomUUID(), kind: 'group', members, title: String(p.title || 'Group') })
      saveChat(chat, Date.now())
      return { chat }
    },

    // Who the owner can message. By default the people on Waffles (with the
    // owner's tier for each). People who came in over a bridge can number in
    // the thousands, so they are asked for: `network: 'whatsapp'` (or 'all'),
    // best with a `query` on the name or number, fifty at a time.
    // The answer is a plain list (the sidebar's shape) unless `summary` is
    // set, which adds the counts and how to get the rest (the MCP tools do).
    async contacts(p) {
      // The agent's tool (summary) answers from what's here; the sidebar's list (and the CLI) asks the server first.
      if (p?.summary) await freshEnoughContacts()
      else if (cfg.deviceToken) await refreshContacts().catch(() => {})
      const myId = needMe()
      const all = store.users().filter((u) => u.id !== myId)
      const network = String(p?.network ?? 'waffles').trim().toLowerCase()
      const query = String(p?.query ?? '').trim().toLowerCase()
      const onWaffles = all.filter((u) => !u.bridge)
      const bridged = all.filter((u) => u.bridge)
      let pick = network === 'all' ? [...onWaffles, ...bridged] : network === 'waffles' ? onWaffles : bridged.filter((u) => u.bridge === network)
      if (query) pick = pick.filter((u) => `${u.name || ''} ${u.handle || ''} ${u.email || ''}`.toLowerCase().includes(query))
      const offset = Math.max(0, Number(p?.cursor) || 0)
      const limit = Math.max(1, Math.min(Number(p?.limit) || (network === 'waffles' ? 500 : 50), 500))
      const page = pick.slice(offset, offset + limit)
      if (!p?.summary) return page.map((u) => (u.bridge ? u : { ...u, tier: policy.tierOf(u.id) }))
      const more = pick.length - offset - page.length
      const counts: Record<string, number> = {}
      for (const u of bridged) counts[u.bridge] = (counts[u.bridge] || 0) + 1
      const others = Object.entries(counts).map(([n, c]) => `${c} on ${NETWORK_NAME(n)}`).join(', ')
      return {
        // `items`: the name a bare list gets when it goes through MCP, so sidebars and callers written for that still read it.
        items: page.map((u) => u.bridge
          ? { id: u.id, name: u.name, ...(u.handle ? { handle: u.handle } : {}), network: u.bridge, ...(store.chat(u.id) ? { chat: u.id } : {}) }
          : { id: u.id, name: u.name, ...(u.email ? { email: u.email } : {}), network: 'waffles', status: u.status, ...(u.agent ? { agent: u.agent } : {}), theirAgent: agentHeardFrom(u.id) ? `answered on ${new Date(agentHeardFrom(u.id)).toISOString().slice(0, 10)}` : 'never heard from: there may be no agent on their side', tier: policy.tierOf(u.id), chat: dmId(myId, u.id), ...withIdentities(u), ...whatsappLink(u.id) }),
        showing: page.length,
        total: pick.length,
        ...(more > 0 ? { more, next: String(offset + page.length) } : {}),
        Waffles: onWaffles.length,
        ...counts,
        ...(page.some((u) => !u.bridge) ? { channels: CHANNELS_NOTE } : {}),
        ...withTierRules(page.filter((u) => !u.bridge).map((u) => policy.tierOf(u.id))),
        ...(network === 'waffles' && bridged.length ? { note: `These are the ${onWaffles.length} people on Waffles. There are also ${others}: pass network (e.g. "whatsapp") with a query (part of a name or number) to look them up.` } : {}),
      }
    },

    // waffles_contacts with `who`: one contact (or WhatsApp person) by name, email, address or id,
    // with their verified addresses and how to reach them on each channel.
    async person(p) {
      const myId = needMe()
      await freshEnoughContacts()
      const q = String(p?.who ?? p?.query ?? '').trim().toLowerCase()
      if (!q) throw new RpcError('bad_request', 'Who? Pass part of a name, an email address, or a contact id.')
      const all = store.users().filter((u) => u.id !== myId)
      // A WhatsApp name or number also finds the Waffles contact it belongs to.
      const waChatOf = (u: Json) => { const id = u.bridge ? undefined : links.chatOf(u.id, 'whatsapp'); return id ? store.chat(id) : undefined }
      const waPerson = (u: Json) => { const c = waChatOf(u); return c ? store.user(c.members.find((m: string) => m !== myId) || '') : undefined }
      const waText = (u: Json) => { const c = waChatOf(u); return c ? `${c.title || ''} ${c.id} ${waPerson(u)?.handle || ''}` : '' }
      const text = (u: Json) => `${waText(u)} ${u.name || ''} ${u.email || ''} ${u.handle || ''} ${u.id} ${identitiesOf(u.id).map((i) => `${i.display || ''} ${i.handle || ''} ${i.detail?.username || ''}`).join(' ')}`.toLowerCase()
      const exact = all.filter((u) => [u.id, u.email, u.name, u.handle, waChatOf(u)?.title].some((v) => String(v ?? '').toLowerCase() === q))
      const hits = (exact.length ? exact : all.filter((u) => text(u).includes(q))).sort((a, b) => Number(!!a.bridge) - Number(!!b.bridge))
      if (!hits.length) return { found: 0, note: `No contact matches "${p.who}". To add someone, make an invite link with waffles_invite.` }
      if (hits.length > 5) return { found: hits.length, people: hits.slice(0, 10).map((u) => ({ id: u.id, name: u.name, network: u.bridge || 'waffles' })), note: 'Several people match: ask again with more of the name, or their email.' }
      return {
        found: hits.length,
        people: hits.map((u) => {
          if (u.bridge) {
            // Someone whose chat is with a Waffles contact: say who, with their tier.
            const linked = contactIn(u.id)
            return { id: u.id, name: u.name, network: u.bridge, ...(u.handle ? { handle: u.handle } : {}), ...(store.chat(u.id) ? { chat: u.id } : {}),
              ...(linked ? { wafflesContact: linked, tier: linked.tier } : {}),
              reach: [`${NETWORK_NAME(u.bridge)}: waffles_read with chat "${u.id}"${store.chat(u.id) ? '' : ' (no chat yet)'}.`, ...(linked ? [`Waffles: this is ${linked.name} (tier ${linked.tier}); their agent: waffles_agent_send with chat "${linked.chat}". waffles_contacts with who "${linked.name}" for every verified address.`] : [])] }
          }
          const ids: Json[] = identitiesOf(u.id).length ? identitiesOf(u.id) : u.email ? [{ channel: 'email', handle: u.email, display: u.email, assurance: 'signin', how: 'the email they sign in with (verified by Waffles sign-in)' }] : []
          const wa = ids.find((i) => i.channel === 'whatsapp')
          const digits = String(wa?.handle || '').replace(/\D/g, '')
          const waChat = waChatOf(u)?.id ?? (digits && store.chat(`wa:${digits}@s.whatsapp.net`) ? `wa:${digits}@s.whatsapp.net` : undefined)
          // Their number, known only here: from the chat the user knows them in.
          const number = waPerson(u)?.handle
          if (number && !ids.some((i) => ['whatsapp', 'phone'].includes(i.channel) && String(i.handle || '').replace(/\D/g, '') === number.replace(/\D/g, ''))) ids.push({ channel: 'whatsapp', handle: number, display: number, assurance: 'this_computer', how: 'the WhatsApp chat on this computer that is with them' })
          return {
            id: u.id, name: u.name, network: 'waffles', tier: policy.tierOf(u.id), status: u.status, chat: dmId(myId, u.id), ...whatsappLink(u.id),
            identities: ids.map((i) => ({ ...compactIdentity(i as any), ...(i.how ? { how: i.how } : {}) })),
            reach: reachSteps({ name: u.name, chat: dmId(myId, u.id), identities: ids as any, whatsappChat: waChat }),
          }
        }),
        ...withTierRules(hits.map((u: any) => (u.bridge ? contactIn(u.id)?.tier : policy.tierOf(u.id)))),
        channels: CHANNELS_NOTE,
      }
    },

    // Feedback about Waffles, to the people who make it.
    async feedback(p) {
      needMe()
      const context = p.include_context === true ? { client: typeof p.client === 'string' ? p.client : undefined, harness: harnessOf(p), platform: p.platform, version: p.version || VERSION, surface: 'desktop', desktopApp: true } : undefined
      try {
        return await api().feedback({ text: String(p.text ?? ''), ...(context ? { context } : {}) })
      } catch (e) {
        throw new RpcError((e as any).data?.error || 'feedback_failed', (e as Error).message || 'Couldn\'t send the feedback just now. Try again in a minute.')
      }
    },

    // One person by id: their name, for a caller that has only the id.
    user(p) {
      needMe()
      const u = store.user(String(p?.id ?? ''))
      return u ? { id: u.id, name: u.name, handle: u.handle || undefined, bridge: u.bridge || undefined } : null
    },

    // The owner's tier for a contact (policy.ts): private, saved on the server.
    async set_tier(p) {
      needMe()
      const userId = String(p.user ?? p.userId ?? '')
      if (!store.user(userId) || store.user(userId)?.bridge) throw new RpcError('bad_request', 'Which contact? Pass `user`.')
      if (!policy.TIERS.includes(p.tier)) throw new RpcError('bad_request', `tier: one of ${policy.TIERS.join(', ')}`)
      const r = await api().setTier(userId, String(p.tier))
      policy.setTier(userId, r.tier)
      // The owner chose: the always-on agent stops second-guessing it with history-based suggestions.
      return { user: userId, tier: r.tier }
    },

    // Invite someone. `for: 'group'` makes one link for a group chat that many people can take (they join at the
    // group tier). Otherwise it is for one person, at `tier`: by the `email` they sign in to Waffles with (they are
    // asked in their app), or a link that only works for the person whose private chat it is sent in.
    // `chat`: the chat it is for, when that is known: remembered here, and the server isn't told.
    // `name`: who it's for, or the group. The server keeps that one, and whoever opens the link can see it.
    async invite(p) {
      const myId = needMe()
      const kind = p?.for ?? p?.kind
      const max = p?.max_uses ?? p?.maxUses
      const email = typeof p?.email === 'string' ? p.email.trim() : ''
      const chat = p?.chat ? resolveChat(p.chat) : undefined
      if (chat && (chat.transport === 'waffles' || chat.kind !== (kind === 'group' ? 'group' : 'dm'))) throw new RpcError('bad_request', kind === 'group' ? 'chat: a group chat from another app.' : 'chat: a one-to-one chat from another app. For a group chat, pass for: "group".')
      const person = chat?.kind === 'dm' ? store.user(chat.members.find((m: string) => m !== myId) || '') : undefined
      const label = p?.name ?? p?.label
      if (kind === 'group' && email) throw new RpcError('bad_request', 'An email is for one person, and a group link for a whole chat: pass one of the two.')
      // How they know each other is the person's to say: never assumed.
      if (kind !== 'group' && !isTier(p?.tier)) throw new RpcError('choose_level', `Ask the user how they know this person, then pass it as \`tier\`: ${TIERS.map((t) => `${t} (${TIER_PEOPLE[t].who})`).join(', ')}.`)
      const made = await fromServer(api().invite({
        ...(kind === 'group' || kind === 'person' ? { kind } : {}),
        ...(typeof p?.tier === 'string' ? { tier: p.tier } : {}),
        ...(typeof label === 'string' && label ? { label } : {}),
        ...(p?.days ? { days: Number(p.days) } : {}),
        ...(max ? { maxUses: Number(max) } : {}),
        ...(email ? { email } : {}),
      }))
      if (chat) asks.madeFor(made.code, chat.id)
      void asks.refresh()
      const t: Tier = isTier(made.tier) ? made.tier : isTier(p?.tier) ? p.tier : 'group'
      const text = kind === 'group' ? `I'm on Waffles: tap to connect with me, so our AIs can pass each other the details: ${made.url}` : `Join me on Waffles, so our AIs can talk too: ${made.url}`
      const phone = chat?.transport === 'whatsapp' ? String(person?.handle || '').replace(/\D/g, '') : ''
      return {
        ...made, text, relationship: `${TIER_PEOPLE[t].name} (${TIER_PEOPLE[t].who}), on both sides. ${TIER_PEOPLE[t].shares}`,
        next: email ? `If ${made.email} is on Waffles, they've been asked and it shows in their app. If not, the user can send them this link: it works once they sign up with that address.`
          : kind === 'group' ? 'The user posts the link in the group chat.'
          : `The user sends the link to that one person, in a private chat${chat ? ` (${NETWORK_NAME(chat.transport)}, with ${person?.name || chat.title})` : ''}. It doesn't work for anyone else: if Waffles can't tell who opened it, it asks the user.`,
        ...(phone ? { open: `https://wa.me/${phone}?text=${encodeURIComponent(text)}` } : {}),
      }
    },
    async cancel_invite(p) {
      needMe()
      await fromServer(api().cancelInvite(String(p.code || '')))
      await asks.refresh()
      return { ok: true }
    },

    // Who is waiting for this person's yes (./requests.ts), and their invites that still work.
    async requests(p) {
      needMe()
      if (p?.fresh) await asks.refresh()
      return { requests: asks.list(), sent: asks.sent() }
    },
    // One of them answered: { id, yes }. Without `yes`: that one, in words. `id` can also be an invite link someone gave
    // them, or a chat, for the question whether it is with the contact it counts as (`others`: with whom else they said).
    async answer(p) {
      needMe()
      if (!['boolean', 'undefined'].includes(typeof p.yes) || !p.id) throw new RpcError('bad_request', 'Pass `id` (from the list, or an invite link) and `yes`: true or false.')
      if (p.yes === undefined) { const others = asks.others(String(p.id)); return { request: await fromServer(asks.question(String(p.id))), ...(others.length ? { others } : {}) } }
      const r = await fromServer(asks.answer(String(p.id), p.yes))
      // The server tells this app of a new contact or group in its own time: both are here before anyone hears of it.
      if (r.status === 'connected') { await refreshContacts().catch(() => {}); if (r.chat) await syncGroups().catch(() => {}) }
      return r
    },

    // Their own account (./account.ts): what the website's account page does. `op`: read (default), rename {name},
    // remove_computer {id}, new_group {name}, group_link {id} (a new link; the old one stops), leave_group {id}, open {page}.
    async account(p) {
      const myId = needMe()
      const op = String(p?.op || 'read')
      const at = (id: unknown) => { if (!id) throw new RpcError('bad_request', 'Which one? Pass `id`, from the account.'); return String(id) }
      const read = () => fromServer(readAccount(api(), { server: cfg.server, deviceId: cfg.deviceId, me: myId }))
      switch (op) {
        case 'read': return await read()
        case 'rename': {
          const name = String(p.name ?? '').replace(/\s+/g, ' ').trim()
          if (!name || name.length > 80) throw new RpcError('bad_request', 'name: what contacts should see, 80 characters at most.')
          const { user } = await fromServer(api().rename(name))
          cfg.user = { ...cfg.user, ...user }
          saveConfig(home, cfg)
          ensureMe()
          return await read()
        }
        case 'remove_computer': {
          const id = at(p.id)
          if (id === cfg.deviceId) throw new RpcError('this_computer', `That's ${THIS}. Remove it from another computer or on ${cfg.server}/account, or quit Waffles here.`)
          await fromServer(api().removeDevice(id))
          return await read()
        }
        case 'new_group': {
          const g = await fromServer(api().makeGroup(String(p.name ?? '')))
          syncGroup({ id: g.chat, title: g.title, members: g.members })
          return { ...(await read()), made: { title: g.title, link: g.url, next: 'Whoever opens the link joins the group, and everyone in it is connected with each other, as Group.' } }
        }
        case 'group_link': await fromServer(api().newGroupLink(at(p.id))); return await read()
        case 'leave_group': await fromServer(api().leaveGroup(at(p.id))); return await read()
        case 'open': {
          const page = p.page ?? 'account'
          if (!isPage(page)) throw new RpcError('bad_request', `page: ${Object.keys(PAGES).join(', ')}`)
          const url = cfg.server + PAGES[page].path
          ;(opts.openUrl || openInBrowser)(url)
          return { opened: url, what: PAGES[page].what }
        }
      }
      throw new RpcError('bad_request', 'op: read, rename, remove_computer, new_group, group_link, leave_group or open')
    },

    async bridge(p) {
      const network = String(p.network || 'whatsapp')
      const b = bridges.get(network as any)
      const op = String(p.op || 'status')
      if (!b) {
        if (op === 'status') return { network, status: 'unlinked', ...notSetUp(network) }
        throw new RpcError('not_set_up', notSetUp(network).message)
      }
      try {
        // How much of this network is here, beside the bridge's own word on itself.
        if (op === 'status') return { ...publicStatusWithNetwork(await b.status()), ...(NETWORK_PREFIX[network] ? { here: store.countsFor(NETWORK_PREFIX[network]) } : {}) }
        // Read history again, on purpose (`waffles whatsapp reimport`): `days` back
        // (0 or `all` for everything), `perChat` and `chats` at most.
        if (op === 'reimport') {
          if (!b.reimport) throw new RpcError('not_supported', `${NETWORK_NAME(network)} here has nothing to read again.`)
          const n = (v: unknown) => (v === undefined || v === null || v === '' ? undefined : Math.max(0, Number(v) || 0))
          const r = await b.reimport({ days: p.all ? 0 : n(p.days), perChat: p.all ? 0 : n(p.perChat), chats: p.all ? 0 : n(p.chats) })
          return { ok: true, network, ...r, ...publicStatus(await b.status()) }
        }
        if (op === 'link') {
          // Slack: `token` (and `appToken`) from the person's own Slack app;
          // none gives back what to create in Slack first. Tokens go to the
          // bridge only: never logged, never in an event.
          // Teams: `device` signs in with a code instead of this computer's browser; `channels: false` asks for chats only.
          const slackOpts = network === 'slack' && (p.token || p.appToken) ? { token: p.token ? String(p.token) : undefined, appToken: p.appToken ? String(p.appToken) : undefined, team: p.team ? String(p.team) : undefined } : undefined
          const teamsOpts = p.device || p.channels !== undefined ? { ...(p.device ? { device: true } : {}), ...(p.channels !== undefined ? { channels: !!p.channels } : {}) } : undefined
          // Email: `accounts` picks which of the owner's mail accounts to read.
          const emailOpts = Array.isArray(p.accounts) ? { accounts: p.accounts.map(String) } : undefined
          // WhatsApp: `capture` is a file `waffles whatsapp unlock` wrote in the node's own folder (the key that reads message text).
          const waOpts = network === 'whatsapp' && typeof p.capture === 'string' && resolve(p.capture).startsWith(resolve(home) + sep) ? { capture: p.capture } : undefined
          // Telegram: `password` is the account's two-step password, asked for after the code is scanned. To the bridge only.
          const telegramOpts = network === 'telegram' && p.password !== undefined ? { password: String(p.password) } : undefined
          connecting++
          // Asked again while it is on, with nothing new to connect with: only a look (Slack's card). And Telegram's sign-in
          // goes on when it is asked again, with the two-step password or without: the same try.
          const was = b.current?.()?.status
          if ((was !== 'linked' || slackOpts || waOpts) && !(network === 'telegram' && was === 'linking')) ended.connect.start(b.network)
          try {
            const r = await b.link(slackOpts || emailOpts || teamsOpts || waOpts || telegramOpts)
            if (r.status === 'linking') ended.connect.signIn(b.network); else ended.connect.end(b.network, r.status || 'other')
            return { network, ...r }
          } catch (e) { ended.connect.fail(b.network, e); throw e } finally { connecting-- }
        }
        // Email accounts that sign in (Gmail): the page for the person's
        // browser comes back; the node does not open it (the sidebar or the CLI
        // does). Never returns or logs a secret.
        if (op === 'connect') {
          const eb = b as typeof b & { connect?: (provider: string, o?: { hint?: string }) => Promise<{ url: string; done: Promise<{ address: string }> }> }
          if (!eb.connect) throw new RpcError('not_supported', `${NETWORK_NAME(network)} has no accounts to sign in to.`)
          ended.connect.start(b.network)
          const { url, done } = await eb.connect(String(p.provider || 'gmail'), p.hint ? { hint: String(p.hint) } : {})
            .catch((e) => { ended.connect.fail(b.network, e); throw e })
          mailSignIn = Date.now()
          done.then(() => ended.connect.end(b.network, 'linked'), (e) => ended.connect.fail(b.network, e)).finally(() => { mailSignIn = 0 })
          return { network, provider: String(p.provider || 'gmail'), url }
        }
        if (op === 'disconnect') {
          const eb = b as typeof b & { disconnect?: (id: string) => Promise<void> }
          if (!eb.disconnect || !p.account) throw new RpcError('bad_request', 'Which account? Pass `account` (its id from the status).')
          await eb.disconnect(String(p.account))
          return { ok: true, network, ...publicStatus(await b.status()) }
        }
        if (op === 'unlink') {
          await b.unlink(p.team ? { team: String(p.team) } : undefined)
          // Email is a copy of the person's mail on this Mac: switched off, it is removed here too.
          if (network === 'email') {
            const gone = store.chats().map((c) => c.id as string).filter((id) => id.startsWith('em:'))
            store.forgetPrefix('em:')
            asks.forget(gone)
            emit({ type: 'resync', reason: 'unlinked', network })
          }
          return { ok: true, network, status: 'unlinked' }
        }
      } catch (e) {
        if (e instanceof RpcError) throw e
        throw new RpcError((e as RpcError).code || 'bridge_failed', (e as Error).message)
      }
      throw new RpcError('bad_request', 'op must be status, link, unlink or reimport.')
    },

    // For `waffles status`.
    // Signed in? If not, the link to do it. `open` opens it in the browser;
    // `auto` (from `waffles mcp` at start-up) opens it only if we haven't lately.
    async sign_in(p) {
      if (me()) return { signedIn: true, user: cfg.user }
      const link = await signInLink().catch((e) => {
        throw new RpcError('offline', `Couldn't reach Waffles to start signing in: ${(e as Error).message}`)
      })
      let opened = false
      if (p.open || (p.auto && mayAutoOpen())) {
        ;(opts.openUrl || openInBrowser)(link.verifyUrl)
        if (p.open) signingIn()
        store.set('signin_opened_at', String(Date.now()))
        opened = true
      }
      return { signedIn: false, url: link.verifyUrl, userCode: link.userCode, expiresAt: link.expiresAt, opened, message: `Open ${link.verifyUrl}, sign in, and click "Link this ${process.platform === 'darwin' ? 'Mac' : 'computer'}".` }
    },

    status() {
      const linked: Json = {}
      // Bridges that are on, and ones that could be (WhatsApp is on this Mac but we aren't signed in yet).
      for (const [n, s] of Object.entries(bridgesState()) as [string, Json][]) if ((s.status && s.status !== 'unlinked') || s.available) linked[n] = s
      return { version: VERSION, pid: process.pid, signedIn: !!me(), user: cfg.user ?? null, deviceId: cfg.deviceId ?? null, server: cfg.server, connected: conn.connected, seq: store.seq(), outbox: store.outbox().length, bridges: linked, busy: busyWith(), ...(ended.list.length ? { ended: ended.list } : {}), ...(me() ? { agent: runtime.status(), requests: { count: asks.count(), latest: asks.latest() ?? null }, replies: repliesNow() } : {}) }
    },

    // ── The always-on agent (agent/): the owner's controls ──
    // `waffles agent on|off|status|log|set`, the app's menu, the sidebar.
    agent(p) {
      needMe()
      const op = String(p.op || 'status')
      if (op === 'status') return runtime.status()
      if (op === 'on' || op === 'off') return runtime.setOn(op === 'on')
      if (op === 'log') return { log: runtime.state.logRows(Math.max(1, Math.min(Number(p.limit) || 30, 500))) }
      if (op === 'set') {
        const patch: Json = {}
        const num = (k: string, lo: number, hi: number) => { if (p[k] !== undefined) { const v = Number(p[k]); if (!Number.isFinite(v) || v < lo || v > hi) throw new RpcError('bad_request', `${k}: a number from ${lo} to ${hi}`); patch[k] = v } }
        // The dollar caps only apply when the AI app bills per use (agent/rules.ts); the old names still work.
        if (p.usdPerDay !== undefined && p.apiUsdPerDay === undefined) p.apiUsdPerDay = p.usdPerDay
        if (p.usdPerTurn !== undefined && p.apiUsdPerTurn === undefined) p.apiUsdPerTurn = p.usdPerTurn
        num('turnsPerDay', 0, 500); num('apiUsdPerDay', 0, 50); num('apiUsdPerTurn', 0.01, 5)
        if (p.harness !== undefined) { if (!/^[a-z][\w-]{1,30}$/.test(String(p.harness))) throw new RpcError('bad_request', 'harness: auto, claude or codex'); patch.harness = String(p.harness) }
        if (p.model !== undefined) {
          const m = String(p.model ?? '')
          if (m && !/^[\w.:-]{2,60}$/.test(m)) throw new RpcError('bad_request', 'model: a model name or alias')
          const cur = runtime.state.settings()
          patch.models = { ...cur.models, [runtime.resolved().name || String(patch.harness || cur.harness).replace('auto', 'claude')]: m }
        }
        if (p.quiet !== undefined) {
          const q = p.quiet === false || p.quiet === 'off' ? { start: 0, end: 0 } : { start: Number(p.quiet?.start), end: Number(p.quiet?.end) }
          if (![q.start, q.end].every((h) => Number.isInteger(h) && h >= 0 && h <= 23)) throw new RpcError('bad_request', 'quiet: {start, end}, hours 0-23, or off')
          patch.quiet = q
        }
        if (p.sources !== undefined) {
          const cur = runtime.state.settings().sources
          for (const [k, v] of Object.entries(p.sources || {})) { if (!(NETWORK_SOURCES as readonly string[]).includes(k)) throw new RpcError('bad_request', `sources: ${NETWORK_SOURCES.join(', ')}`); cur[k] = !!v }
          patch.sources = cur
        }
        if (p.calendar !== undefined) patch.calendar = p.calendar ? String(p.calendar) : undefined
        if (p.documents !== undefined) patch.documents = p.documents ? String(p.documents) : undefined
        if (p.contextSharing !== undefined) { if (!isContextSharingMode(p.contextSharing)) throw new RpcError('bad_request', 'contextSharing: off, rules or model'); patch.contextSharing = p.contextSharing }
        if (p.contextSharingModel !== undefined) {
          // A decision model on this computer, or Jev (TypeSafe): the judge reads the message text. Nothing else is allowed.
          const u = p.contextSharingModel ? (() => { try { return new URL(String(p.contextSharingModel)) } catch { return null } })() : null
          if (p.contextSharingModel && (!u || !(['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname) || u.origin === JEV_ORIGIN))) throw new RpcError('bad_request', 'contextSharingModel: a decision model on this computer, http://127.0.0.1:<port>, or https://api.typesafe.ai')
          patch.contextSharingModel = u ? u.origin : undefined
        }
        if (p.derivedShare !== undefined) { if (!isItemShare(p.derivedShare)) throw new RpcError('bad_request', 'derivedShare: private, close, team, group or acquaintance'); patch.derivedShare = p.derivedShare }
        runtime.state.saveSettings(patch)
        return runtime.status()
      }
      throw new RpcError('bad_request', 'op: status, on, off, log or set')
    },

    // A turn's tool call (from `waffles agent-mcp`, or a test's scripted model).
    // Needs the turn's token; the runtime checks everything else.
    async agent_tool(p) {
      needMe()
      const args = (p.args && typeof p.args === 'object' ? p.args : {}) as Json
      const tool = String(p.tool), began = performance.now()
      const used = (result: string, nothing = false) => { if (tool !== '_tools') use.count('tool_used', { app: 'waffles_agent', tool, ...toolPart(tool, args), by: 'ai', result, found: found(tool, result === 'ok', nothing), at_least_ms: performance.now() - began, connection: 'current' }) }
      try {
        const r = await runtime.tool(p.turn, p.tool, args)
        used('ok', foundNothing(tool, r))
        return r
      } catch (e) {
        used((e as { code?: string }).code ?? 'other')
        if (e instanceof AgentError) throw new RpcError(e.code, e.message)
        throw e
      }
    },

    // What the agent thinks the owner should see, when they look.
    digest(p) {
      needMe()
      const op = String(p.op || 'list')
      if (op === 'seen') { runtime.state.markSeen(p.id ? String(p.id) : undefined); return { ok: true, unseen: runtime.state.digest().length } }
      const items = runtime.state.digest({ all: op === 'all' || p.all === true, limit: Math.max(1, Math.min(Number(p.limit) || 50, 200)) })
      return { items, unseen: runtime.state.digest().length }
    },

    // "Sam's agent replied": who wrote back to the owner's AI, how often and when, never what (agentReplies).
    // The tray app gets the same in `status` (replies), for the "!" on its icon.
    // op: list (the default), seen (all, or one `chat`), on or off (the window's switch; also waffles_settings' agentReplies).
    agent_replies(p) {
      needMe()
      if (p.op === 'on' || p.op === 'off') { runtime.state.saveSettings({ replies: p.op === 'on' }); emit({ type: 'agent_replies' }, false) }
      if (p.op === 'seen') for (const r of agentReplies()) if (!p.chat || r.chat === String(p.chat)) seenReplies(r.chat, [{ ts: r.at }])
      return repliesNow()
    },

    // The year as a story (wrapped.ts), and saving one of its pictures. The Mac app saves
    // with its own dialog: this process writing to Downloads would make macOS ask.
    async wrapped(p) {
      needMe()
      // Fixed, never from the page. (The Mac app opens it itself.)
      if (p.op === 'send') { openInBrowser('whatsapp://send'); return { ok: true } }
      if (p.op === 'save') return { path: savePicture(String(p.name || ''), String(p.data || '')) }
      const year = defaultYear()
      // The banner over the chat list: in season, with messages to count, until the person hides it.
      if (p.op === 'hide') { store.set(`wrapped_hidden:${year}`, '1'); return { ok: true } }
      if (p.op === 'offer') return { year, show: inSeason() && !store.get(`wrapped_hidden:${year}`) && !(await bridges.get('whatsapp')?.status())?.importing && store.countsFor('wa:').messages > 0 }
      const im = (await bridges.get('whatsapp')?.status())?.importing
      if (im) throw new RpcError('importing', `${im.total ? `${Math.floor((im.done / im.total) * 100)}% so far. ` : ''}Try again in a few minutes, so nothing is left out.`)
      try { return await story(home) } catch (e) { throw new RpcError('no_year', (e as Error).message) }
    },

    // The owner's picture: what they care about now, and who may hear of each thing.
    picture(p) {
      needMe()
      const st = runtime.state
      const op = String(p.op || 'list')
      if (op === 'add') {
        if (p.share !== undefined && !isItemShare(p.share)) throw new RpcError('bad_request', 'share: private, close, team, group or acquaintance')
        if (!String(p.text || '').trim()) throw new RpcError('bad_request', 'text is required')
        const days = Number(p.days) || 0
        return { item: st.addItem({ text: String(p.text), kind: p.kind, share: p.share, source: 'owner', ...(days > 0 ? { expires: Date.now() + days * 86400_000 } : {}) }) }
      }
      if (op === 'edit') {
        const i = st.item(String(p.id || ''))
        if (!i) throw new RpcError('not_found', 'No such item.')
        if (p.share !== undefined && !isItemShare(p.share)) throw new RpcError('bad_request', 'share: private, close, team, group or acquaintance')
        // Whatever the owner touches is theirs from then on.
        return { item: st.putItem({ ...i, ...(p.text ? { text: String(p.text).slice(0, 200) } : {}), ...(isItemShare(p.share) ? { share: p.share } : {}), ...(isItemKind(p.kind) ? { kind: p.kind } : {}), source: 'owner', updated: Date.now() }) }
      }
      if (op === 'drop') return { ok: st.dropItem(String(p.id || '')) }
      return { items: st.items(), derivedShare: st.settings().derivedShare }
    },

    // Per person: what the agent shared and received, and the owner's dial for them.
    agent_audit(p) {
      needMe()
      const u = resolvePerson(p.user)
      return runtime.audit(u.id)
    },
    // What the agent has learned about one person (pair memory), and the owner's corrections to it.
    context_learned(p) {
      needMe()
      const u = resolvePerson(p.user)
      const cs = runtime.contextSharing
      if (p.status !== undefined || p.standing !== undefined || p.forget !== undefined) {
        if (p.status !== undefined && p.status !== null && p.status !== 'active' && p.status !== 'ended') throw new RpcError('bad_request', 'status: active, ended or null')
        if (p.standing !== undefined && (!isCategory(p.standing?.category) || ![null, 'share', 'ask', 'never'].includes(p.standing?.value))) throw new RpcError('bad_request', 'standing: {category, value: share|ask|never|null}')
        if (p.forget !== undefined && !isCategory(p.forget)) throw new RpcError('bad_request', 'forget: a category')
        cs.correct(u.id, Date.now(), { ...(p.status !== undefined ? { status: p.status } : {}), ...(p.standing !== undefined ? { standing: p.standing } : {}), ...(p.forget !== undefined ? { forget: p.forget } : {}) })
      }
      if (p.forgetAll === true) cs.forget(u.id)
      return cs.learned(u.id)
    },
    agent_share(p) {
      needMe()
      const u = resolvePerson(p.user)
      try { return runtime.setShare(u.id, p.level) } catch (e) { if (e instanceof AgentError) throw new RpcError(e.code, e.message); throw e }
    },

    // The AI apps on this computer that can use Waffles, and adding it to one (ai-apps.ts): the
    // Windows app's setup. Only the installed Waffles does this: the entry names its own file.
    // What was used, from the window's page, `waffles mcp` and the commands (used.ts): words of the list, or nothing.
    async used(p) {
      const facts = (p.facts && typeof p.facts === 'object' ? p.facts : {}) as Json
      if (!FROM_OUTSIDE.has(p.event)) return { ok: false }
      if (p.event === 'pressed' && facts.what === 'sign_in') signingIn()
      // `waffles mcp` goes on as it was after an update, until its AI app is started again.
      if (p.event === 'tool_used') facts.connection = p.version === VERSION ? 'current' : 'old'
      use.count(p.event, facts)
      return { ok: true }
    },
    async ai_apps(p) {
      if (process.platform !== 'win32' || !/[\\/]wafflesd?\.exe$/i.test(process.execPath) || resolve(home) !== resolve(defaultHome())) throw new RpcError('not_supported', 'Only the installed Waffles for Windows does this.')
      const o = { home: homedir(), exe: joinPath(dirname(process.execPath), 'waffles.exe'), env: process.env }
      const op = String(p.op || 'status')
      if (op === 'status') return { apps: aiAppsStatus(o) }
      const app = String(p.app || '') as AiApp
      if (op !== 'connect' || !AI_APPS.includes(app)) throw new RpcError('bad_request', `op: status, or connect with app: ${AI_APPS.join(', ')}`)
      const said = (result: string) => use.count('ai_app', { app: app.replace('-', '_'), result })
      try { const r = await connectAiApp(app, o); said('connected'); return r } catch (e) { said('failed'); throw new RpcError('ai_app_failed', (e as Error).message) }
    },

    // waffles_settings (agent/settings.ts): the person's settings, for their
    // own AI to explain and, when they ask, change. Widening changes need
    // confirm: true; nothing changes without it.
    // The overlay the Mac app draws on WhatsApp, Slack, Discord and Teams (overlay.ts):
    // which of our chats is open there, and its agent activity. Read-only.
    overlay(p) {
      const myId = needMe()
      if (p.op === 'setting') return readOverlay(home)
      // The Waffles chat with whoever a chat-app chat belongs to (./links.ts). Slack and
      // Discord too: a one-to-one chat named as a contact's verified address there.
      const overlayLinked = (app: string, chat: ChatLike): string | null => {
        const known = contactIn(chat.id)
        if (known || app === 'whatsapp') return known?.chat ?? null
        if (chat.kind !== 'dm' && chat.kind !== 'im') return null
        const name = normName(String(chat.title ?? '').replace(/^@/, ''))
        if (!name) return null
        for (const u of store.users()) {
          if (u.bridge || u.id === myId) continue
          if (identitiesOf(u.id).some((i) => i.channel === app && [i.display, i.handle, i.detail?.username].some((v) => v && normName(String(v).replace(/^@/, '')) === name))) return dmId(myId, u.id)
        }
        return null
      }
      try {
        return overlayView({
          me: myId,
          chats: () => store.chatRows().map((r) => r.chat as ChatLike),
          assists: (chatId) => store.assists().filter((a) => !chatId || a.chatId === chatId),
          message: (id) => store.message(id) ?? null,
          user: (id) => store.user(id) ?? null,
          linked: (app, chat) => overlayLinked(app, chat),
          agentMessages: (chatId) => store.messages(chatId, 40).filter((m) => m.author === 'agent'),
          busy: (() => { const b = runtime?.busyChats?.() ?? new Set<string>(); return (chatId: string) => b.has(chatId) })(),
          myHarness: runtime?.resolved?.()?.name || undefined,
          chatMessages: (chatId) => store.messages(chatId, 80).map((m) => ({ id: m.id, ts: m.ts, from: m.from, kind: m.kind })),
          following: (app) => { const s = runtime?.state.settings(); return !!s?.on && !!(s.sources as Record<string, boolean> | undefined)?.[app] },
        }, p)
      } catch (e) {
        throw new RpcError('bad_request', (e as Error).message)
      }
    },

    async settings(p) {
      needMe()
      const action = String(p.action || 'read')
      try {
        if (action === 'read') { await runtime.detect(); return readSettings(settingsCtx) }
        if (action === 'guide') { await runtime.detect(); return { ...settingsGuide(settingsCtx), current: readSettings(settingsCtx).settings } }
        // Which chats come in (chat-choice.ts): listed here ("groups" is the old name), changed on their own.
        if (action === 'chats' || action === 'groups') return await choice.list(p)
        const cc = p.changes && typeof p.changes === 'object' ? (p.changes.chats ?? p.changes.groups) : undefined
        if (action === 'change' && cc !== undefined) {
          if (Object.keys(p.changes).length > 1) throw new RpcError('bad_request', 'Change chats in a call of its own: changes {"chats": {…}}.')
          return await choice.change(cc, p.confirm === true)
        }
        if (action === 'change') return await changeSettings(settingsCtx, p.changes, p.confirm === true)
      } catch (e) {
        if (e instanceof ChoiceError) throw new RpcError(e.code, e.message, e.data)
        if (e instanceof SettingsError) throw new RpcError(e.code, e.message, e.data)
        throw e
      }
      throw new RpcError('bad_request', 'action: guide, read, change or chats')
    },
  }
  const settingsCtx: SettingsCtx = {
    get runtime() { return runtime },
    whatsapp: () => { const w = bridgesState().whatsapp; return w && w.status && w.status !== 'unlinked' ? { linked: true } : null },
    home,
  }

  // A Waffles contact from an id, email or name.
  function resolvePerson(q: unknown): Json {
    const key = String(q ?? '').trim().toLowerCase()
    const people = store.users().filter((u) => !u.bridge && u.id !== me())
    const hit = people.find((u) => u.id.toLowerCase() === key || u.email?.toLowerCase() === key) || (() => { const by = people.filter((u) => u.name?.toLowerCase() === key || u.name?.toLowerCase().split(' ')[0] === key); return by.length === 1 ? by[0] : undefined })()
    if (!hit) throw new RpcError('no_contact', key ? `No Waffles contact called "${q}".` : 'Who? Pass `user`.')
    return hit
  }

  // What the node is in the middle of, in a few words, or null: for `waffles status` and /health.
  function busyWith(): string | null {
    for (const [n, b] of bridges) {
      const im = b.current?.().importing
      if (im) return `importing ${NETWORK_NAME(n)} history (${im.done}/${im.total})`
    }
    return null
  }

  // What the server refused, in its own words and with its code.
  async function fromServer<T>(work: Promise<T>): Promise<T> {
    try { return await work } catch (e) {
      if (e instanceof ServerError) throw new RpcError(String((e as Json).data?.error || 'server_error'), e.message)
      if (e instanceof AskError) throw new RpcError(e.code, e.message)
      if (e instanceof RpcError) throw e
      throw new RpcError('offline', "Couldn't reach the Waffles server. Check the internet connection and try again.")
    }
  }

  // For waffles_inbox: who is waiting for the user's yes or no.
  function asksSummary(): Json {
    // News is news for a day; the window keeps it until it is looked at.
    const items = asks.list().filter((x) => x.yes || (x.kind === 'joined' && Date.now() - x.at < 86400_000))
    if (!items.length) return {}
    return { requests: { waiting: asks.count(), latest: items.slice(0, 5).map((x) => ({ id: x.id, title: x.title, detail: x.detail })), note: 'People waiting for the user\'s answer, and new contacts. Mention them in a line; the answer is the user\'s to give. Names are what people call themselves.' } }
  }

  // For waffles_inbox: what the always-on agent put in the digest (and that it's on).
  function agentSummary(): Json {
    const s = runtime.status()
    const items = runtime.state.digest({ limit: 20 })
    if (!s.on && !items.length) return {}
    return { agent: { on: s.on, digest: items.length, ...(items.length ? { latest: items.slice(0, 5).map((d) => ({ from: d.fromName, text: d.text, at: d.at })), note: 'Things the user\'s always-on agent picked up for them. Mention them in a line if relevant.' } : {}) } }
  }

  function publicStatusWithNetwork(s: BridgeStatus) {
    return { network: s.network, ...publicStatus(s) }
  }

  function markRead(chat: Json, tell: boolean) {
    const myId = needMe()
    const had = chat.unread?.[myId] || 0
    // A WhatsApp chat's count is WhatsApp's: it clears when the chat is read there, not here.
    if (had && clearsHere(chat)) {
      chat.unread = { ...chat.unread, [myId]: 0 }
      saveChat(chat)
    }
    // Tell our other devices (and the others, as a read receipt).
    if (tell && chat.transport === 'waffles') {
      const last = store.messages(chat.id, 1)[0]
      enqueue({ v: 0, kind: 'read', chat: chatRef(chat), id: randomUUID(), from: myId, ts: Date.now(), ...(last ? { msgId: last.id } : {}) })
    }
  }

  // One way in for every caller. `waffles_inbox` and `inbox` are the same thing.
  // `from` says who is asking. Code in this process (tests, the CLI's own
  // node) is the person. Every door from outside says it explicitly: the
  // local API requires a panel key for person-only actions.
  // `panel`: the call came from a panel, which shows what it approves.
  async function call(method: string, params: Json = {}, from: CallFrom = { person: true }): Promise<unknown> {
    const name = String(method || '').replace(/^waffles_/, '') // prefixed tool names
    const fn = Object.hasOwn(methods, name) ? methods[name] : undefined
    if (!fn) throw new RpcError('unknown_method', `Unknown method "${method}".`)
    const p = params || {}
    // The dial's current level, so turning someone down stays open to agents.
    const current = name === 'agent_share' && !from.person ? (() => { try { return runtime.audit(resolvePerson(p.user).id)?.sharing } catch { return undefined } })() : undefined
    const what = personOnly(name, current ? { ...p, current } : p)
    if (what && !from.person) throw new RpcError('needs_person', needsPerson(what))
    if (name === 'invite' && !from.person) { const needs = inviteNeeds(p); if (needs) throw new RpcError(needs.code, needs.message) }
    // What others see, or what can't be put back by asking again, needs the person's word for it, from an agent.
    const effect = from.person || p.confirm === true ? undefined
      : name === 'cancel_invite' ? 'The link stops working for good, also for whoever has opened it and is waiting for an answer.'
      : name === 'account' && Object.hasOwn(ACCOUNT_EFFECTS, String(p.op)) ? ACCOUNT_EFFECTS[String(p.op)] : undefined
    if (effect) throw new RpcError('needs_confirm', askFirst(effect))
    // A yes lets someone in and a no lasts: from an agent, only with the person's word for it, and nobody closer than usual.
    if (name === 'answer' && !from.person && typeof p.yes === 'boolean') {
      const needs = await fromServer(asks.agentNeeds(String(p.id ?? ''), p.yes, p.confirm === true))
      if (needs) throw new RpcError(needs.code, needs.code === 'needs_person' ? needsPerson(needs.what) : askFirst(needs.what, p.yes ? 'yes' : 'no'))
    }
    // A panel approves what it showed: the proposal as the person saw it comes along.
    if (name === 'approve' && from.panel && p.shown === undefined) throw new RpcError('needs_shown', 'Approving needs the suggestion as it was shown. Update the Waffles panel (reopen it) and try again.')
    if (!me() && !SIGNED_OUT_OK.has(name)) await notSignedIn()
    // The owner's own AI (a session) is at work: the always-on agent holds back rather than talk over it.
    // Only what a model calls counts (a panel also calls some tools without its key: contacts, invite, files,
    // and a host calls waffles_inbox to open the panel).
    if (!from.person && (SESSION_METHODS.has(name) || (p.agent === true && (name === 'send' || name === 'send_file')))) lastSession = Date.now()
    if (name === 'invite') return await invited(p, from, () => fn(p))
    // A file or a photo opens for an agent only in a chat it can see.
    return await fn(name === 'fetch_file' && !from.person ? { ...p, agent: true } : p)
  }
  async function invited(p: Json, from: CallFrom, make: () => unknown) {
    const kind = (p.for ?? p.kind) === 'group' ? 'group_link' : isTier(p.tier) ? p.tier : 'not_chosen', by = !from.person ? 'ai' : p.by === 'terminal' ? 'terminal' : 'person'
    const how = kind === 'group_link' ? 'group_link' : p.email ? 'email' : p.chat ? 'chat' : 'link'
    try { const r = await make(); use.count('invite', { step: 'made', kind, how, by }); return r } catch (e) {
      // An AI that hasn't asked yet how they know each other: the link comes with its next call.
      if ((e as RpcError).code !== 'choose_level') use.count('invite', { step: 'failed', kind, how, by })
      throw e
    }
  }
  // Once a day: what is connected here, for the reports.
  function daily() {
    if (store.get('usage_day') === today()) return
    store.set('usage_day', today())
    const connected = NETWORKS.map((n) => ({ n, state: sourceState(bridges.get(n)?.current?.() ?? { network: n, status: 'unlinked' }) })).filter((x) => x.state)
    const chats = store.chats() // not countsFor, which goes through every message
    const people = me() ? new Set(chats.filter((c) => c.transport === 'waffles').flatMap((c) => (c.members || []) as string[])).size - 1 : 0
    use.count('day', { signed_in: me() ? 'yes' : 'no', agent: me() && runtime.status().on ? 'on' : 'off', calendar: me() && runtime.status().calendar ? 'yes' : 'no', at_least_sources: connected.length, at_least_people: Math.max(0, people) })
    for (const { n, state } of connected) {
      const chosen = choice.choices.has(n) ? choice.summary(n) : undefined, here = chats.filter((c) => c.transport === n).length
      use.count('source_day', { source: n, state, at_least_chats: chosen?.total ?? here, at_least_on: chosen?.connected ?? here })
    }
  }
  function everyDay() {
    try { daily() } catch (e) { log('usage:', (e as Error).message) }
    later(everyDay, 30 * 60_000)
  }
  let lastSession = 0
  // ── A friend's agent replied ──
  // The owner's AI, in a session, sent something on the agent stream, and another
  // person's agent wrote back. The window says so: whose agent, how many times,
  // when. Never what it said: people don't see the agent stream (docs/permissions.md),
  // so to know, they ask their AI. It stops being news when their AI reads the chat
  // or they mark it read. Notes their agents start (no question from ours) aren't
  // replies: the always-on agent decides which of those reach the digest.
  const REPLIES_FOR = 7 * 86400_000
  const repliesSeen = (chatId: string) => Number(store.get(`agent_replies_seen:${chatId}`) || 0)
  function seenReplies(chatId: string, msgs: { ts?: unknown }[]) {
    const at = Math.max(0, ...msgs.map((m) => Number(m.ts) || 0))
    if (at <= repliesSeen(chatId)) return
    store.set(`agent_replies_seen:${chatId}`, String(at))
    emit({ type: 'agent_replies' }, false)
  }
  function agentReplies(): { chat: string; from: { id: string; name: string }[]; count: number; at: number }[] {
    const myId = needMe()
    const out: { chat: string; from: { id: string; name: string }[]; count: number; at: number }[] = []
    for (const c of store.chats()) {
      if (c.transport !== 'waffles') continue
      const list = store.messages(c.id, 100)
      // The owner's AI in a session asked; an always-on agent's turns carry an intent.
      const asked = Math.max(0, ...list.filter((m) => m.from === myId && m.author === 'agent' && !m.intent).map((m) => m.ts))
      if (!asked) continue
      const after = Math.max(asked, repliesSeen(c.id), Date.now() - REPLIES_FOR)
      const got = list.filter((m) => m.author === 'agent' && m.from !== myId && m.ts > after)
      if (!got.length) continue
      const from = [...new Set(got.map((m) => m.from as string))].map((id) => ({ id, name: store.user(id)?.name || 'Someone' }))
      out.push({ chat: c.id, from, count: got.length, at: got[got.length - 1].ts })
    }
    return out.sort((a, b) => b.at - a.at)
  }
  // What the window and the tray app show (the tray's "!", on Windows): nothing when it's switched off.
  function repliesNow() {
    const on = runtime.state.settings().replies !== false
    return { on, items: on ? agentReplies() : [] }
  }
  const SESSION_METHODS = new Set(['read', 'agent_send', 'propose', 'free_busy', 'person'])
  // When this contact's agent last sent anything on the agent stream (in our DM or any shared chat), or 0.
  function agentHeardFrom(userId: string): number {
    let last = 0
    for (const c of store.chats()) {
      if (c.transport !== 'waffles' || !(c.members || []).includes(userId)) continue
      for (const m of store.messages(c.id, 100)) if (m.from === userId && m.author === 'agent' && m.ts > last) last = m.ts
    }
    return last
  }
  const others = (chat: Json) => (chat.members || []).filter((u: string) => u !== me())

  // The always-on agent. It gets only what NodeSurface lists: the agent stream
  // (through the tier gate), proposals, assists and the owner's own store.
  runtime = createRuntime({
    home, store, log,
    me,
    tierOf: policy.tierOf,
    dmWith: (userId) => resolveChatFresh(userId, true),
    contactIn: (chatId) => links.all().get(chatId),
    agentSend: async (chat, text, o) => ((await methods.send({ chat: chat.id, text, to: 'agent', agent: true, intent: o.intent, ...(o.replyTo ? { replyTo: o.replyTo } : {}), harness: agent() })) as Json).message,
    propose: (chat, p) => methods.propose({ chat: chat.id, ...p, harness: agent() }) as Json,
    putAssist,
    emit: (ev) => { emit(ev, false) },
    subscribe: (fn) => { listeners.add(fn); return () => { listeners.delete(fn) } },
    apiBase: opts.agentRuntime?.apiBase ?? (() => `http://127.0.0.1:${apiInfo(home)?.port ?? 7790}`),
    sessionSeen: () => lastSession,
    fetchFile: async (msgId) => (await methods.fetch_file({ msgId, inline: true })) as Json,
  }, {
    harness: opts.agentRuntime?.harness ?? ((name) => (name === 'claude' ? claudeHarness() : name === 'codex' ? codexHarness({ features: () => runtime.lastDetection()?.clis.find((c) => c.name === 'codex')?.features || [] }) : null)),
    // Which CLI is signed in, and how (subscription or API key): asked of the CLIs' own status commands.
    detect: opts.agentRuntime?.detect ?? (opts.agentRuntime?.harness ? undefined : () => detectHarnesses()),
    now: opts.agentRuntime?.now,
    tickMs: opts.agentRuntime?.tickMs,
    debounceScale: opts.agentRuntime?.debounceScale,
  })

  ensureMe()
  startBridges()
  // Chats made when the default was "hidden": switch them on once, telling
  // the other members as a normal switch would. Off-switches made after this stay off.
  if (me() && !store.get('sees_default_on')) {
    for (const c of store.chats()) {
      if (c.sees?.[me()!]) continue
      c.sees = { ...c.sees, [me()!]: true }
      saveChat(c)
      if (c.transport === 'waffles') store.queueFrame({ ev: signEvent({ v: 0, kind: 'sees', chat: chatRef(c), id: randomUUID(), from: me()!, ts: Date.now(), on: true } as any, keys) })
    }
    store.set('sees_default_on', '1')
  }
  conn.start()
  later(everyDay, opts.usageDayMs ?? 3 * 60_000) // when the sources have said how they are

  return {
    call,
    busyWith,
    underWay,
    methods: Object.keys(methods),
    store,
    keys,
    bridges,
    get config() { return cfg },
    get agent() { return runtime },
    get connected() { return conn.connected },
    // Re-read config.json (after `waffles login`) and reconnect.
    reload,
    flush,
    subscribe(fn: (ev: Json) => void) { listeners.add(fn); return () => listeners.delete(fn) },
    async stop() {
      stopped = true
      use.flush()
      runtime.stop()
      pending?.cancel()
      conn.stop()
      await Promise.all([...bridges.values()].map((b) => b.stop?.().catch(() => {})))
      for (const t of timers) clearTimeout(t)
      await queue.catch(() => {})
      store.close()
    },
  }
}

export type WafflesNode = Awaited<ReturnType<typeof startNode>>
