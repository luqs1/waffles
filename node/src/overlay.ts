// The overlay: a slim Waffles strip that the Mac app draws against the
// outside edge of a chat app's window (WhatsApp, Slack, Discord), so people
// keep messaging in those apps and see their agents' activity beside them.
// The Mac app (node/mac-app/Sources/Overlay.swift) draws it; this file is
// what it asks the node:
//
//   which chat is open   matchChat(): the app's window title and, where the
//                        app exposes it through Accessibility, the name in
//                        the open chat's header, matched to this node's
//                        chats of that network. Names only, never message
//                        text from the app.
//   what to show         overlayView(): the agent activity for that chat
//                        (who talked to whom, the last steps, whether it is
//                        happening now) and any suggestion waiting on the
//                        person, as text they may copy. The exchange between
//                        agents runs in the Waffles chat with the person that
//                        chat belongs to (WhatsApp: the number they verified;
//                        Slack, Discord: the name they verified there), so
//                        that chat's activity counts too. No chat matched (no
//                        Accessibility, or a name we can't place): the latest
//                        activity across that app's chats.
//   whether it is on     readOverlay()/writeOverlay(): $WAFFLES_HOME/overlay.json,
//                        off unless the person turned it on (the Mac app's
//                        Settings menu, or waffles_settings with their yes).
//
// The strip never sends anything, here or into the chat app: the person
// writes and sends in their own app. A suggestion is words they may copy.

import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Json } from './store'

export type OverlayApp = 'whatsapp' | 'slack' | 'discord' | 'teams'
export const OVERLAY_APPS: OverlayApp[] = ['whatsapp', 'slack', 'discord', 'teams']
// The Mac apps' bundle ids (the Mac app keeps the same list).
export const OVERLAY_BUNDLES: Record<string, OverlayApp> = {
  'net.whatsapp.WhatsApp': 'whatsapp',
  'com.tinyspeck.slackmacgap': 'slack',
  'com.hnc.Discord': 'discord',
  'com.microsoft.teams2': 'teams', // the new Teams (an Edge WebView); classic Teams is gone
}

// ── The setting ─────────────────────────────────────────────────────────
// How the Mac app draws over the chat apps; each is a renderer of its own in Overlay*.swift.
//   thread     a fine line down the conversation's margin that blooms at the message the agents are on
//   halo       a fine outline that draws itself around that message
//   companion  the small mark rests by the text box and moves to the message it is attending to
//   ink        a stroke written under that message, and the words written out beside it
export const OVERLAY_STYLES = ['thread', 'halo', 'companion', 'ink'] as const
export type OverlayStyle = (typeof OVERLAY_STYLES)[number]
// Its colour, for every style (OverlayDraw.swift OverlayTheme):
//   peach      the first look: apricot strokes
//   oxblood    the site's dark red (#731615), a light shade of it on a dark chat
//   midnight   a near-black blue, a pale blue on a dark chat
//   mono       black on a light chat, white on a dark one
export const OVERLAY_TINTS = ['peach', 'oxblood', 'midnight', 'mono'] as const
export type OverlayTint = (typeof OVERLAY_TINTS)[number]
export type OverlaySetting = { on: boolean; apps: Record<OverlayApp, boolean>; style: OverlayStyle; tint: OverlayTint }
export const OVERLAY_DEFAULT: OverlaySetting = { on: false, apps: { whatsapp: true, slack: true, discord: true, teams: true }, style: 'thread', tint: 'peach' }
export function parseOverlayStyle(v: unknown): OverlayStyle {
  const s = String(v ?? '').trim().toLowerCase()
  if ((OVERLAY_STYLES as readonly string[]).includes(s)) return s as OverlayStyle
  throw new Error(`overlayStyle: ${OVERLAY_STYLES.join(', ')}`)
}
export function parseOverlayTint(v: unknown): OverlayTint {
  const s = String(v ?? '').trim().toLowerCase()
  if ((OVERLAY_TINTS as readonly string[]).includes(s)) return s as OverlayTint
  throw new Error(`overlayTint: ${OVERLAY_TINTS.join(', ')}`)
}
export const overlayFile = (home: string) => join(home, 'overlay.json')

export function readOverlay(home: string): OverlaySetting {
  try {
    if (!existsSync(overlayFile(home))) return structuredClone(OVERLAY_DEFAULT)
    const j = JSON.parse(readFileSync(overlayFile(home), 'utf8'))
    const apps = { ...OVERLAY_DEFAULT.apps }
    for (const a of OVERLAY_APPS) if (typeof j?.apps?.[a] === 'boolean') apps[a] = j.apps[a]
    const style = (OVERLAY_STYLES as readonly string[]).includes(j?.style) ? j.style : OVERLAY_DEFAULT.style
    const tint = (OVERLAY_TINTS as readonly string[]).includes(j?.tint) ? j.tint : OVERLAY_DEFAULT.tint
    return { on: j?.on === true, apps, style, tint }
  } catch {
    return structuredClone(OVERLAY_DEFAULT)
  }
}

export function writeOverlay(home: string, s: OverlaySetting) {
  const tmp = overlayFile(home) + '.tmp'
  writeFileSync(tmp, JSON.stringify({ on: s.on, apps: s.apps, style: s.style ?? OVERLAY_DEFAULT.style, tint: s.tint ?? OVERLAY_DEFAULT.tint }, null, 2) + '\n', { mode: 0o600 })
  renameSync(tmp, overlayFile(home))
}

// "on", "off", true, {on, apps: {slack: false}}, {whatsapp: true} → the new setting.
export function parseOverlay(v: unknown, before: OverlaySetting): OverlaySetting {
  const next: OverlaySetting = { on: before.on, apps: { ...before.apps }, style: before.style ?? OVERLAY_DEFAULT.style, tint: before.tint ?? OVERLAY_DEFAULT.tint }
  if (typeof v === 'boolean') { next.on = v; return next }
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase()
    if (['on', 'true', 'yes'].includes(s)) { next.on = true; return next }
    if (['off', 'false', 'no', 'none'].includes(s)) { next.on = false; return next }
    // "whatsapp,slack" or "whatsapp,-discord": which apps (and on).
    const parts = s.split(/[\s,]+/).filter(Boolean)
    if (parts.length && parts.every((x) => OVERLAY_APPS.includes(x.replace(/^[-+]/, '') as OverlayApp))) {
      const named = parts.filter((x) => !x.startsWith('-')).map((x) => x.replace(/^\+/, ''))
      for (const x of parts) next.apps[x.replace(/^[-+]/, '') as OverlayApp] = !x.startsWith('-')
      if (named.length) next.on = true
      return next
    }
  }
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    const o = v as Json
    if ('on' in o) {
      if (typeof o.on !== 'boolean') throw new Error('overlay.on: true or false')
      next.on = o.on
    }
    if ('style' in o) next.style = parseOverlayStyle(o.style)
    if ('tint' in o) next.tint = parseOverlayTint(o.tint)
    const apps = o.apps && typeof o.apps === 'object' ? o.apps : o
    for (const a of OVERLAY_APPS) if (a in apps) {
      if (typeof apps[a] !== 'boolean') throw new Error(`overlay.${a}: true or false`)
      next.apps[a] = apps[a]
    }
    return next
  }
  throw new Error('overlay: "on", "off", or {on: true, apps: {whatsapp: true, slack: false, discord: true}}')
}

// ── Which chat is open ──────────────────────────────────────────────────
// Names as the apps show them carry invisible marks (WhatsApp sprinkles
// left-to-right marks), odd spaces and case; compare without them.
const INVISIBLE = /[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g
export function normName(s: unknown): string {
  return String(s ?? '').normalize('NFKC').replace(INVISIBLE, '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase()
}
// A chat's name without the marks a network puts in front ("#general", "@sam").
const bare = (s: string) => normName(s).replace(/^[#@]\s*/, '')

// What a window title says about the open chat, per app. Titles change with
// app versions, so each shape we know is tried, and anything we don't know
// gives nothing rather than a guess.
//   Slack    "general (Channel) - Acme - Slack", "Sam Lee (DM) - Acme - Slack",
//            older "Slack | general | Acme", "Slack - Acme"; an unread mark
//            ("* ", "! ", "(3) ") may lead.
//   Discord  "#general | Acme - Discord", "@sam - Discord", "Discord | #general | Acme",
//            "(3) Discord | Friends", "Discord".
//   WhatsApp "WhatsApp": the title never names the chat (the header does).
//   Teams    "Chat | Sam Lee | Microsoft Teams" (the main window names its view first), often
//            just "Chat | Microsoft Teams"; a channel "Teams | General | Acme | Microsoft Teams"
//            is a guess. Published by others (raycast microsoft-teams-keys, meeting-focus), not
//            yet read on this Mac's Teams: WAFFLES_OVERLAY_SHAPES confirms it.
export type TitleHint = { name: string; place?: string }
export function namesFromTitle(app: OverlayApp, title: unknown): TitleHint[] {
  let t = String(title ?? '').normalize('NFKC').replace(INVISIBLE, '').replace(/\u00a0/g, ' ').trim()
  t = t.replace(/^(\(\d+\+?\)|[*!•])\s*/, '')
  // Slack adds the unread count before its name: "general (Channel) - Acme - 2 new items - Slack".
  t = t.replace(/\s+-\s+\d+\+?\s+new\s+items?(?=\s+-\s+slack$|$)/i, '')
  if (!t) return []
  if (app === 'whatsapp') return []
  if (app === 'teams') {
    const parts = t.replace(/\s*\|\s*microsoft teams\s*$/i, '').split(/\s+\|\s+/).map((x) => x.trim()).filter(Boolean)
    if (parts.length && TEAMS_VIEWS.has(normName(parts[0]))) parts.shift()
    // An address (the account) or the app's own name is never the chat.
    const rest = parts.filter((x) => !/^[^\s@]+@[^\s@]+$/.test(x) && normName(x) !== 'microsoft teams')
    if (!rest.length) return []
    return [{ name: rest[0], place: rest[1] }]
  }
  const appName = app === 'slack' ? 'slack' : 'discord'
  const isApp = (s: string) => normName(s) === appName
  if (app === 'slack') {
    // New style: "<name> (<kind>) - <workspace> - Slack"
    const m = t.match(/^(.*?)\s+\((channel|private channel|dm|group dm|direct message|huddle|canvas|thread|channel thread)\)\s+-\s+(.*?)(?:\s+-\s+slack)?$/i)
    if (m) return [{ name: m[1].trim(), place: m[3].trim() || undefined }]
    // Old style: "Slack | <name> | <workspace>"
    const bars = t.split(/\s+\|\s+/).filter((x) => !isApp(x))
    if (bars.length >= 2 && /^slack\s*\|/i.test(t)) return [{ name: bars[0], place: bars[1] }]
    return [] // "Slack", "Slack - Acme": no chat in the title
  }
  // Discord
  const segs = t.split(/\s+\|\s+|\s+-\s+/).map((x) => x.trim()).filter((x) => x && !isApp(x))
  if (!segs.length) return []
  const ch = segs.findIndex((x) => /^[#@]/.test(x))
  if (ch < 0) return segs.length === 1 && !/^(friends|nitro|shop|message requests|discover)$/i.test(segs[0]) ? [{ name: segs[0] }] : []
  const other = segs.filter((_, i) => i !== ch)
  return [{ name: segs[ch], place: other[0] }]
}

export type ChatLike = { id: string; title?: string; transport?: string; kind?: string }
export type Match = { chat: ChatLike; by: 'header' | 'title'; ambiguous?: boolean }

// The views Teams names first in its main window's title (English and German, as published).
const TEAMS_VIEWS = new Set(['activity', 'chat', 'teams', 'calendar', 'calls', 'files', 'onedrive', 'apps', 'communities', 'copilot', 'assignments', 'people', 'aktivität', 'kalender', 'anrufe', 'dateien', 'communitys', 'personen', 'aufgaben'])

// The keys a node chat answers to: its title, and for the forms each bridge
// writes, the parts ("Acme › #general" answers to "general" in Acme).
function chatKeys(app: OverlayApp, c: ChatLike): { name: string; place?: string }[] {
  const t = String(c.title ?? '')
  const out: { name: string; place?: string }[] = [{ name: bare(t) }]
  if (app === 'slack') {
    const m = t.match(/^#(.+?)(?: · (.+))?$/) // "#general" or "#general · Acme"
    if (m) out.push({ name: bare(m[1]), place: m[2] ? normName(m[2]) : undefined })
  }
  if (app === 'discord' || app === 'teams') {
    const parts = t.split(' › ')
    if (parts.length >= 2) out.push({ name: bare(parts[parts.length - 1]), place: normName(parts[0]) })
  }
  return out
}

// Which of the node's chats is open in the app. `header`: the name the app's
// open chat shows (Accessibility); `title`: its window title. Only chats of
// that app's network. Several chats with one name (two people called Sam):
// the most recent, marked ambiguous. `chats` come most recent first.
export function matchChat(app: OverlayApp, hint: { header?: unknown; title?: unknown }, chats: ChatLike[]): Match | null {
  const mine = chats.filter((c) => c.transport === app)
  const pick = (cands: ChatLike[], by: Match['by']): Match | null => (cands.length ? { chat: cands[0], by, ...(cands.length > 1 ? { ambiguous: true } : {}) } : null)
  const rawHeader = String(hint.header ?? '')
  // The chat with yourself: WhatsApp heads it "My notes (You)" or "<your name> (You)"; its own
  // database calls it "You". Either way the header ends with the "(You)" mark.
  const selfMark = /\((you|du|vous|tú|tu|jij|voi|você)\)\s*$/i.test(normName(rawHeader))
  const header = bare(rawHeader.replace(/\s*\((you|du|vous|tú|tu|jij|voi|você)\)\s*$/i, ''))
  if (header) {
    const hit = mine.filter((c) => chatKeys(app, c).some((k) => k.name === header))
    if (hit.length) return pick(hit, 'header')
  }
  if (selfMark && app === 'whatsapp') {
    const self = mine.filter((c) => c.kind === 'dm' && ['you', 'me', 'message yourself', 'my notes'].includes(normName(c.title)))
    if (self.length) return pick(self, 'header')
  }
  for (const h of namesFromTitle(app, hint.title)) {
    const name = bare(h.name)
    const place = h.place ? normName(h.place) : undefined
    if (!name) continue
    const keyed = mine.map((c) => ({ c, keys: chatKeys(app, c) })).filter(({ keys }) => keys.some((k) => k.name === name))
    // A place (workspace, server) that the chat names too narrows it down; one that it doesn't name is no objection.
    const placed = place ? keyed.filter(({ keys }) => keys.some((k) => k.name === name && k.place === place)) : []
    const hit = (placed.length ? placed : keyed).map((x) => x.c)
    if (hit.length) return pick(hit, 'title')
  }
  return null
}

// ── What the strip shows ────────────────────────────────────────────────
export type OverlaySource = {
  me: string
  chats: () => ChatLike[] // most recent first
  assists: (chatId?: string) => Json[]
  message: (id: string) => Json | null
  user: (id: string) => Json | null
  // The Waffles chat with the person a chat-app chat belongs to, when they verified it (see node.ts).
  linked?: (app: OverlayApp, chat: ChatLike) => string | null
  // That Waffles chat's agent-to-agent messages (author "agent"), oldest first.
  agentMessages?: (chatId: string) => Json[]
  // Whether a turn of the person's agent is running or about to run in a chat.
  busy?: (chatId: string) => boolean
  myHarness?: string
  // The chat's newest messages, oldest first (ids, times and authors are all this reads), to say
  // which bubble an item is about by its place from the end: the Mac app anchors by order, never by text.
  chatMessages?: (chatId: string) => Json[]
  // Whether the person's agent reads this chat-app chat (always-on agent on, and it learns from that app).
  following?: (app: OverlayApp, chat: ChatLike) => boolean
}

// How long after the person's agent asked the other agent something the exchange still counts
// as happening now with nothing queued on this side (the other agent is answering).
export const LIVE_MS = 20_000

// The one state the Mac app draws (OverlayScene.from in OverlayDraw.swift reads the same way):
//   off         nothing placed, or nothing to say and nobody following
//   following   the person's agent reads this chat, nothing going on
//   live        agents are at it now (a turn running or queued, or an answer on its way)
//   suggestion  it settled and words wait for the person to copy
//   settled     it settled
export type OverlayState = 'off' | 'following' | 'live' | 'settled' | 'suggestion'
export function overlayState(v: { chat?: unknown; following?: boolean; items?: Json[] }): OverlayState {
  if (!v.chat) return 'off'
  const it = v.items?.[0]
  if (!it) return v.following ? 'following' : 'off'
  if (it.active) return 'live'
  return it.suggestion?.text ? 'suggestion' : 'settled'
}

const ACTIVE = ['reading', 'talking', 'working', 'waiting']
const HARNESS_NAMES: Record<string, string> = { claude: 'Claude', chatgpt: 'ChatGPT', codex: 'Codex', opencode: 'opencode', pi: 'pi', mobile: 'Waffles' }
const harnessName = (h: unknown, fallback = 'Claude') => HARNESS_NAMES[String(h ?? '')] || (h ? String(h) : fallback)

function item(src: OverlaySource, a: Json, chat: ChatLike | undefined) {
  const mine = a.agents?.[0]
  const theirs = a.agents?.[1]
  const peerName = theirs ? `${src.user(theirs.owner)?.name || 'Their'}’s ${HARNESS_NAMES[theirs.harness] || 'agent'}` : null
  const m = a.msgId ? src.message(a.msgId) : null
  const who = harnessName(mine?.harness)
  const steps = (Array.isArray(a.log) ? a.log : []).slice(-3).map((l: Json) => ({ who: l.who === 'them' ? 'them' : 'me', name: l.who === 'them' ? peerName || 'Their agent' : who, text: String(l.text ?? ''), at: Number(l.at) || null }))
  const p = a.state === 'ready' && a.proposal ? a.proposal : null
  const words = p ? (p.payload?.kind === 'text' || typeof p.payload?.text === 'string' ? String(p.payload.text ?? '') : [p.payload?.title, p.payload?.subtitle, p.payload?.url].filter((x) => typeof x === 'string').join('\n')) : ''
  return {
    id: a.id,
    chatId: a.chatId,
    chatTitle: chat?.title ?? null,
    msgId: a.msgId ?? null,
    state: a.state,
    // Happening now: an exchange between agents (or a turn) is running.
    active: ACTIVE.includes(a.state),
    who: a.by === 'always-on' ? `${who} (always-on)` : who,
    harness: mine?.harness ?? null,
    peer: peerName,
    peerHarness: theirs?.harness ?? null,
    line: a.state === 'dismissed' ? 'You chose Not now' : a.state === 'reading' ? `${who} is reading` : String(a.line ?? ''),
    steps,
    about: m ? { from: m.from === src.me ? 'you' : src.user(m.from)?.name ?? null, ts: m.ts } : null,
    // Words the person may copy and send themselves, in their own app. Nothing sends them.
    suggestion: p && words ? { label: String(p.label ?? ''), text: words } : null,
    startedAt: a.startedAt ?? 0,
    at: Math.max(a.startedAt ?? 0, ...steps.map((x: Json) => x.at ?? 0)),
  }
}

// The exchange between the person's agent and the other person's agent, in
// the Waffles chat with them: who talked to whom, the last steps (their agent
// messages), whether it is happening now, and what it came to: the newest
// "sorted" line, and a suggestion if one waits. Those can sit in either chat
// (a sorted line goes under the chat-app message it was about), so both count.
// Returns the item and the assists it stands for.
function exchange(src: OverlaySource, dm: string, chat: ChatLike, weekAgo: number, liveMs = LIVE_MS): { item: Json; covers: Set<string> } | null {
  const msgs = (src.agentMessages?.(dm) ?? []).filter((m) => (m.ts ?? 0) > weekAgo)
  const isReady = (a: Json) => a.state === 'ready' && a.proposal
  const pool = [...src.assists(dm), ...(chat.id !== dm ? src.assists(chat.id) : [])]
    .filter((a) => a.owner === src.me && (a.chatId === dm || a.sorted || (a.agents?.length ?? 0) > 1) && (isReady(a) || (a.startedAt ?? 0) > weekAgo))
    .sort((x, y) => (y.startedAt ?? 0) - (x.startedAt ?? 0))
  // A turn running or queued in either chat: happening now, before any message has crossed.
  const busy = !!src.busy?.(dm) || (chat.id !== dm && !!src.busy?.(chat.id))
  if (!msgs.length && !pool.length && !busy) return null
  const ready = pool.find(isReady)
  const sorted = pool.find((a) => a.sorted || (a.state === 'done' && a.line))
  const last = msgs.at(-1)
  // Happening now: the person's agent has a turn running or queued in either chat, or it asked the
  // other agent something a moment ago and the answer is on its way. Context given or an answer
  // sent wakes no reply (agent/runtime.ts), so those settle at once; a message from their agent
  // wakes a turn here, which `busy` covers.
  const asked = !!last && last.from === src.me && (!last.intent || last.intent === 'ask') && Date.now() - (last.ts ?? 0) < liveMs
  const live = busy || asked
  const them = msgs.find((m) => m.from !== src.me)?.from ?? pool.find((a) => a.agents?.[1])?.agents[1].owner ?? dmOther(dm, src.me)
  const theirHarness = msgs.filter((m) => m.from !== src.me).at(-1)?.assistedBy ?? pool.find((a) => a.agents?.[1])?.agents[1].harness ?? (them ? src.user(them)?.agent : undefined)
  const peer = them ? `${src.user(them)?.name || 'Their'}’s ${HARNESS_NAMES[theirHarness] || 'agent'}` : null
  const who = harnessName(pool.find((a) => a.agents?.[0])?.agents[0].harness ?? src.myHarness)
  // The newest steps are the agent messages when there are any (an assist's log is a copy of them).
  const logOf = pool.find((a) => Array.isArray(a.log) && a.log.length)?.log ?? []
  const steps = msgs.length
    ? msgs.slice(-3).map((m) => ({ who: m.from === src.me ? 'me' : 'them', name: m.from === src.me ? who : peer || 'Their agent', text: String(m.text ?? ''), at: Number(m.ts) || null }))
    : logOf.slice(-3).map((l: Json) => ({ who: l.who === 'them' ? 'them' : 'me', name: l.who === 'them' ? peer || 'Their agent' : who, text: String(l.text ?? ''), at: Number(l.at) || null }))
  const base = ready ? item(src, ready, chat) : null
  return {
    covers: new Set(pool.map((a) => a.id)),
    item: {
      id: ready?.id ?? sorted?.id ?? `x:${dm}`,
      chatId: dm,
      msgId: [sorted, ready].find((a) => a && a.chatId === chat.id && a.msgId)?.msgId ?? null,
      chatTitle: chat.title ?? null,
      exchange: true,
      state: live ? 'talking' : ready ? 'ready' : 'done',
      active: live,
      who,
      harness: null,
      peer,
      peerHarness: theirHarness ?? null,
      // What it came to; nothing yet while they are at it.
      line: live ? '' : String(sorted?.line ?? ''),
      steps,
      about: null,
      suggestion: base?.suggestion ?? null,
      startedAt: msgs[0]?.ts ?? pool.at(-1)?.startedAt ?? 0,
      at: Math.max(last?.ts ?? 0, pool[0]?.startedAt ?? 0),
    },
  }
}
const dmOther = (dm: string, me: string) => { const ids = dm.replace(/^dm:/, '').split(','); return ids.find((x) => x && x !== me) ?? null }

// Which message an item is about, as its place from the end of the chat (0: the newest) and whose
// it is. An assist names its message; an exchange is about the person's last message before it began
// (what they sent that set the agents off), else the newest message before it.
export function anchorOf(msgs: Json[], me: string, it: Json, msgId?: string | null): { fromEnd: number; mine: boolean } | null {
  if (!msgs.length) return null
  let i = msgId ? msgs.findIndex((m) => m.id === msgId) : -1
  if (i < 0) {
    const start = Number(it.startedAt) || 0
    const before = (m: Json) => !start || (Number(m.ts) || 0) <= start
    for (let k = msgs.length - 1; k >= 0 && i < 0; k--) if (before(msgs[k]) && msgs[k].from === me) i = k
    if (i < 0) for (let k = msgs.length - 1; k >= 0 && i < 0; k--) if (before(msgs[k])) i = k
  }
  if (i < 0) return null
  return { fromEnd: msgs.length - 1 - i, mine: msgs[i].from === me }
}

// `app`, `header`, `title` (see matchChat). At most `limit` items: every
// suggestion waiting on the person first, then the latest activity.
export function overlayView(src: OverlaySource, p: Json) {
  const app = String(p.app || '') as OverlayApp
  if (!OVERLAY_APPS.includes(app)) throw new Error(`app: ${OVERLAY_APPS.join(', ')}`)
  const limit = Math.max(1, Math.min(Number(p.limit) || 4, 10))
  const chats = src.chats()
  const match = matchChat(app, { header: p.header, title: p.title }, chats)
  const weekAgo = Date.now() - 7 * 86400_000
  const isReady = (a: Json) => a.state === 'ready' && a.proposal
  const relevant = (a: Json) => a.owner === src.me && (isReady(a) || ACTIVE.includes(a.state) || (a.startedAt ?? 0) > weekAgo)
  // What is happening now first, then what waits on the person, then the latest.
  const rank = (i: Json) => (i.active ? 0 : i.suggestion ? 1 : 2)
  const order = (list: Json[]) => [...list].sort((x, y) => rank(x) - rank(y) || (y.at ?? 0) - (x.at ?? 0)).slice(0, limit)
  const sum = (items: Json[]) => ({ live: items.some((i) => i.active), waiting: items.some((i) => i.suggestion) })
  const itemsFor = (cs: ChatLike[]) => {
    const out: Json[] = []
    for (const c of cs) {
      const dm = src.linked?.(app, c) ?? null
      const x = dm ? exchange(src, dm, c, weekAgo, p.liveMs === undefined ? LIVE_MS : Number(p.liveMs)) : null
      if (x) out.push(x.item)
      for (const a of src.assists(c.id).filter(relevant)) if (!x?.covers.has(a.id)) out.push(item(src, a, c))
    }
    return out
  }
  if (match) {
    const dm = src.linked?.(app, match.chat) ?? null
    const msgs = (src.chatMessages?.(match.chat.id) ?? []).filter((m) => m.kind !== 'system' && m.from !== 'system')
    const items = order(itemsFor([match.chat])).map((i) => ({ ...i, anchor: anchorOf(msgs, src.me, i, i.msgId) }))
    const following = !!src.following?.(app, match.chat) || !!dm
    const chat = { id: match.chat.id, title: match.chat.title ?? null, kind: match.chat.kind ?? null }
    return { app, chat, matchedBy: match.by, ...(match.ambiguous ? { ambiguous: true } : {}), linked: dm, across: false, following, state: overlayState({ chat, following, items }), ...sum(items), items }
  }
  // Not placed: never another chat's words beside this one. Only how many exchanges are
  // going on or waiting elsewhere in this app, as counts.
  const all = itemsFor(chats.filter((c) => c.transport === app))
  const elsewhere = { live: all.filter((i) => i.active).length, waiting: all.filter((i) => i.suggestion).length, recent: all.length }
  return { app, chat: null, matchedBy: null, across: true, following: false, state: 'off' as OverlayState, live: false, waiting: false, items: [], elsewhere }
}
