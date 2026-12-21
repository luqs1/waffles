// Relationship signals from the WhatsApp Mac app's own database.
//
// Read-only, local, metadata only: who wrote when, in which chat, replying to
// whom; calls; saved contacts; shared groups. Message text is never selected.
// One row per person, with their phone and @lid identities merged. score.ts
// turns these into a suggested tier (docs/launch/whatsapp-relationships.md).
//
// The files (Core Data SQLite, WAL) live in
//   ~/Library/Group Containers/group.net.whatsapp.WhatsApp.shared/
//     ChatStorage.sqlite   chats, messages, group members
//     ContactsV2.sqlite    saved contacts, with phone and lid for each
//     CallHistory.sqlite   calls made or seen on this Mac
//     Biz/Biz.sqlite       business profiles
// Only ChatStorage is required; the others sharpen the picture when present.

import { Database } from 'bun:sqlite'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const WHATSAPP_DIR = 'Library/Group Containers/group.net.whatsapp.WhatsApp.shared'
// WAFFLES_WA_DIR moves it (tests point it nowhere, so they never read real chats).
export const whatsappDir = (home = homedir(), env = process.env) => env.WAFFLES_WA_DIR || join(home, WHATSAPP_DIR)

const APPLE_EPOCH = 978307200
const ms = (apple: number | null | undefined) => (apple == null ? 0 : Math.round((apple + APPLE_EPOCH) * 1000))
const HOUR = 3600_000
const DAY = 24 * HOUR
const WEEK = 7 * DAY

// ZMESSAGETYPE values that are a person saying something: text, image, video,
// voice note, contact, location, link, document, gif, sticker, poll. The rest
// are system notices, deletions, call notices (59) and kinds we don't know.
const HUMAN = new Set([0, 1, 2, 3, 4, 5, 7, 8, 11, 15, 46])
const VOICE_NOTE = 3
const CALL_NOTICE = 59

// Conversation shape: a new one starts when the same side writes again after
// QUIET, or anyone writes after REPLY_WINDOW. A change of sides inside
// REPLY_WINDOW is a reply.
const QUIET = 6 * HOUR
const REPLY_WINDOW = 48 * HOUR

export const SMALL_GROUP = 12 // a group this small is people who know each other
export const MID_GROUP = 50 // policy.ts BIG_GROUP: above this, co-members are acquaintances

export type DmSignals = {
  sent: number // my messages to them
  received: number
  firstAt: number
  lastAt: number // last message either way
  lastTwoWayAt: number // last message of the last week in which both of us wrote
  activeDays: number // days with a message either way
  twoWayDays: number // days we both wrote
  activeWeeks: number
  twoWayWeeks: number // weeks we both wrote: the "sustained" measure, immune to bursts
  conversations: number
  startedByMe: number
  startedByThem: number
  myReplies: number
  theirReplies: number
  myReplyMedianSec: number | null // how fast I answer them
  theirReplyMedianSec: number | null
  ignoredByMe: number // conversations they started that I never answered
  ignoredByThem: number
  workHoursShare: number // share of messages Mon-Fri 09:00-18:00 local
  weekendShare: number
  voiceNotes: number
  starred: number
  recent90: number // messages in the last 90 days
  prior90: number // and in the 90 before that
  archived: boolean
  muted: boolean
}

export type CallSignals = {
  total: number // calls either way, answered or not
  connected: number // answered on this Mac's record
  talkSec: number
  video: number
  weeks: number // distinct weeks with a call
  lastAt: number
}

export type GroupSignals = {
  shared: number // groups we are both in
  small: number // of those, up to SMALL_GROUP members
  mid: number // SMALL_GROUP+1 .. MID_GROUP
  big: number // over MID_GROUP
  smallest: number // members in the smallest shared group (0: none)
  myRepliesToThem: number // my group messages quoting theirs
  theirRepliesToMe: number
  mentions: number // @-mentions either way
  coActiveSmall: number // small groups where we both post
  theirPostsSmall: number // their messages in small shared groups
}

export type WaPerson = {
  key: string // phone jid when known, else lid: stable per person
  jids: string[]
  phone: string | null // digits, no plus
  name: string
  saved: boolean // in the address book
  business: boolean // has a WhatsApp Business profile
  dm: DmSignals | null
  calls: CallSignals
  groups: GroupSignals
}

export type WaSnapshot = {
  at: number
  window: { from: number; to: number; weeks: number } // what this Mac's history covers
  own: string[]
  people: WaPerson[] // everyone with a DM, a call, a small shared group or a group exchange
  // Everyone else who only shares a bigger group: key → [shared groups, smallest size]
  coMembers: Map<string, [number, number]>
  aliases: Map<string, string> // any jid → person key
  sources: { contacts: boolean; calls: boolean; business: boolean }
}

export type ReadOptions = {
  dir?: string // the WhatsApp shared folder (default: this Mac's)
  now?: number
  ownJids?: string[] // the account's own jids; found from the data when not given
  utcOffsetMin?: number // fixed clock for hour-of-day signals (tests); default: this machine's
}

export class WhatsAppUnavailable extends Error {
  code = 'whatsapp_unavailable'
}

const openRO = (path: string) => {
  const db = new Database(path, { readonly: true })
  db.exec('pragma query_only = 1; pragma busy_timeout = 2000;')
  return db
}
const tryOpen = (path: string) => {
  if (!existsSync(path)) return null
  try { return openRO(path) } catch { return null }
}

const isUser = (jid: unknown): jid is string => typeof jid === 'string' && /^\d+@(s\.whatsapp\.net|lid)$/.test(jid)
const isPhoneJid = (jid: string) => jid.endsWith('@s.whatsapp.net')
const td = new TextDecoder()

// The media item's metadata blob is a protobuf. Field 6 is the jid of the
// person a message quotes (a reply). We read that one field and nothing else.
export function quotedJid(b: Uint8Array | null | undefined): string | null {
  if (!b || b.length < 8) return null
  let i = 0
  const varint = () => {
    let v = 0, s = 0
    while (i < b.length) { const c = b[i++]!; v += (c & 127) * 2 ** s; s += 7; if (!(c & 128)) break }
    return v
  }
  while (i < b.length) {
    const k = varint()
    const f = Math.floor(k / 8), w = k & 7
    if (w === 0) varint()
    else if (w === 1) i += 8
    else if (w === 5) i += 4
    else if (w === 2) {
      const l = varint()
      if (i + l > b.length) return null
      if (f === 6 && l < 64) { const s = td.decode(b.subarray(i, i + l)); return isUser(s) ? s : null }
      i += l
    } else return null
  }
  return null
}

const median = (xs: number[]) => {
  if (!xs.length) return null
  const s = [...xs].sort((a, b) => a - b)
  const m = s.length >> 1
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2
}

type Msg = { ts: number; me: boolean; type: number; starred: boolean }

function dmSignals(msgs: Msg[], now: number, offsetMin: number | undefined, flags: { archived: boolean; muted: boolean }): DmSignals | null {
  const human = msgs.filter((m) => HUMAN.has(m.type)).sort((a, b) => a.ts - b.ts)
  if (!human.length) return null
  const local = (ts: number) => {
    if (offsetMin == null) { const d = new Date(ts); return { dow: d.getDay(), hour: d.getHours(), day: Math.floor((ts - d.getTimezoneOffset() * 60_000) / DAY) } }
    const d = new Date(ts + offsetMin * 60_000)
    return { dow: d.getUTCDay(), hour: d.getUTCHours(), day: Math.floor((ts + offsetMin * 60_000) / DAY) }
  }
  const days = new Map<number, number>() // day → 1 me, 2 them, 3 both
  const weeks = new Map<number, number>()
  const weekLast = new Map<number, number>() // week → its last message
  let sent = 0, received = 0, work = 0, weekend = 0, voiceNotes = 0, starred = 0, recent90 = 0, prior90 = 0
  let conversations = 0, startedByMe = 0, startedByThem = 0, ignoredByMe = 0, ignoredByThem = 0
  const myLat: number[] = [], theirLat: number[] = []
  let prev: Msg | null = null
  let openStart: 'me' | 'them' | null = null // who started the current conversation, until the other side answers
  const closeOpen = () => { if (openStart === 'me') ignoredByThem++; else if (openStart === 'them') ignoredByMe++; openStart = null }
  for (const m of human) {
    if (m.me) sent++; else received++
    const l = local(m.ts)
    const bit = m.me ? 1 : 2
    days.set(l.day, (days.get(l.day) || 0) | bit)
    const wk = Math.floor(l.day / 7)
    weeks.set(wk, (weeks.get(wk) || 0) | bit)
    weekLast.set(wk, m.ts)
    if (l.dow === 0 || l.dow === 6) weekend++
    else if (l.hour >= 9 && l.hour < 18) work++
    if (m.type === VOICE_NOTE) voiceNotes++
    if (m.starred) starred++
    const age = now - m.ts
    if (age <= 90 * DAY) recent90++
    else if (age <= 180 * DAY) prior90++
    const gap = prev ? m.ts - prev.ts : Infinity
    const sameSide = prev ? prev.me === m.me : false
    if (!prev || gap > REPLY_WINDOW || (sameSide && gap > QUIET)) {
      closeOpen()
      conversations++
      if (m.me) startedByMe++; else startedByThem++
      openStart = m.me ? 'me' : 'them'
    } else if (!sameSide) {
      ;(m.me ? myLat : theirLat).push(gap / 1000)
      openStart = null
    }
    prev = m
  }
  // The last conversation only counts as ignored once the reply window has passed.
  if (prev && now - prev.ts > REPLY_WINDOW) closeOpen()
  let twoWayDays = 0, twoWayWeeks = 0, lastTwoWayWeek = -1
  for (const v of days.values()) if (v === 3) twoWayDays++
  for (const [w, v] of weeks) if (v === 3) { twoWayWeeks++; if (w > lastTwoWayWeek) lastTwoWayWeek = w }
  const lastTwoWayAt = lastTwoWayWeek < 0 ? 0 : weekLast.get(lastTwoWayWeek)!
  return {
    sent, received,
    firstAt: human[0]!.ts, lastAt: human[human.length - 1]!.ts, lastTwoWayAt,
    activeDays: days.size, twoWayDays, activeWeeks: weeks.size, twoWayWeeks,
    conversations, startedByMe, startedByThem,
    myReplies: myLat.length, theirReplies: theirLat.length,
    myReplyMedianSec: median(myLat), theirReplyMedianSec: median(theirLat),
    ignoredByMe, ignoredByThem,
    workHoursShare: work / human.length, weekendShare: weekend / human.length,
    voiceNotes, starred, recent90, prior90,
    archived: flags.archived, muted: flags.muted,
  }
}

const emptyCalls = (): CallSignals => ({ total: 0, connected: 0, talkSec: 0, video: 0, weeks: 0, lastAt: 0 })
const emptyGroups = (): GroupSignals => ({ shared: 0, small: 0, mid: 0, big: 0, smallest: 0, myRepliesToThem: 0, theirRepliesToMe: 0, mentions: 0, coActiveSmall: 0, theirPostsSmall: 0 })

export function readWhatsApp(opts: ReadOptions = {}): WaSnapshot {
  const dir = opts.dir ?? whatsappDir()
  const now = opts.now ?? Date.now()
  const chatPath = join(dir, 'ChatStorage.sqlite')
  if (!existsSync(chatPath)) throw new WhatsAppUnavailable('The WhatsApp app has no chat history on this Mac.')
  let db: Database
  try { db = openRO(chatPath) } catch (e) { throw new WhatsAppUnavailable(`Can't read WhatsApp's chat history: ${(e as Error).message}`) }
  const contactsDb = tryOpen(join(dir, 'ContactsV2.sqlite'))
  const callsDb = tryOpen(join(dir, 'CallHistory.sqlite'))
  const bizDb = tryOpen(join(dir, 'Biz', 'Biz.sqlite'))
  try {
    // ── Identities: lid ↔ phone, names, saved, business ──────────────────
    const alias = new Map<string, string>() // lid → phone jid
    const names = new Map<string, string>() // person key → best name
    const nameRank = new Map<string, number>()
    const saved = new Set<string>()
    const pair = (a: unknown, b: unknown) => {
      if (!isUser(a) || !isUser(b) || a === b) return
      const [phone, lid] = isPhoneJid(a) ? [a, b] : [b, a]
      if (isPhoneJid(phone) && !isPhoneJid(lid)) alias.set(lid, phone)
    }
    const key = (jid: string) => alias.get(jid) || jid
    const name = (jid: string, n: unknown, rank: number) => {
      if (typeof n !== 'string' || !n.trim()) return
      const k = key(jid)
      if ((nameRank.get(k) || 0) >= rank) return
      names.set(k, n.trim()); nameRank.set(k, rank)
    }
    type ContactRow = { lid: string | null; wa: string | null; fullname: string | null; biz: string | null }
    const contactRows = contactsDb ? safe(() => contactsDb.query<ContactRow, []>('select ZLID lid, ZWHATSAPPID wa, ZFULLNAME fullname, ZBUSINESSNAME biz from ZWAADDRESSBOOKCONTACT').all(), []) : []
    for (const c of contactRows) pair(c.lid, c.wa)

    type SessionRow = { pk: number; jid: string; other: string | null; partner: string | null; archived: number | null; type: number }
    const sessions = db.query<SessionRow, []>('select Z_PK pk, ZCONTACTJID jid, ZCONTACTIDENTIFIER other, ZPARTNERNAME partner, ZARCHIVED archived, ZSESSIONTYPE type from ZWACHATSESSION where ZSESSIONTYPE in (0, 1) and coalesce(ZREMOVED, 0) = 0 and ZCONTACTJID is not null').all()
    for (const s of sessions) if (s.type === 0) pair(s.jid, s.other)

    for (const c of contactRows) {
      const j = isUser(c.wa) ? c.wa : isUser(c.lid) ? c.lid : null
      if (!j) continue
      saved.add(key(j))
      name(j, c.fullname || c.biz, 4)
    }
    const business = new Set<string>()
    if (bizDb) for (const r of safe(() => bizDb.query<{ jid: string }, []>('select ZJID jid from ZWABIZPROFILEDATA where ZJID is not null').all(), [])) if (isUser(r.jid)) business.add(key(r.jid))
    for (const c of contactRows) if (c.biz && c.biz.trim()) { const j = isUser(c.wa) ? c.wa : c.lid; if (isUser(j)) business.add(key(j)) }

    const muted = new Set<string>()
    for (const r of safe(() => db.query<{ jid: string; until: number | null }, []>('select ZJID jid, ZMUTEDUNTIL until from ZWACHATPUSHCONFIG where ZMUTEDUNTIL is not null').all(), [])) {
      if (isUser(r.jid) && ms(r.until) > now) muted.add(key(r.jid))
    }

    // ── Direct chats ─────────────────────────────────────────────────────
    const dmSessions = new Map<number, SessionRow>()
    for (const s of sessions) if (s.type === 0 && isUser(s.jid)) dmSessions.set(s.pk, s)
    type DmRow = { session: number; me: number; type: number; date: number; starred: number | null; meta: Uint8Array | null }
    const perSession = new Map<number, Msg[]>()
    const ownVotes = new Map<string, Set<number>>() // jid quoted in their replies that isn't them → me
    let minTs = Infinity, maxTs = 0
    const allTs: number[] = []
    for (const r of db.query<DmRow, []>(`select m.ZCHATSESSION session, m.ZISFROMME me, m.ZMESSAGETYPE type, m.ZMESSAGEDATE date, m.ZSTARRED starred, i.ZMETADATA meta
      from ZWAMESSAGE m join ZWACHATSESSION s on s.Z_PK = m.ZCHATSESSION left join ZWAMEDIAITEM i on i.Z_PK = m.ZMEDIAITEM
      where s.ZSESSIONTYPE = 0 and m.ZMESSAGEDATE is not null`).iterate()) {
      const s = dmSessions.get(r.session)
      if (!s) continue
      const ts = ms(r.date)
      let list = perSession.get(r.session)
      if (!list) perSession.set(r.session, (list = []))
      list.push({ ts, me: !!r.me, type: r.type, starred: !!r.starred })
      if (HUMAN.has(r.type)) { allTs.push(ts); if (ts > maxTs) maxTs = ts; if (ts < minTs) minTs = ts }
      if (!r.me && r.meta) {
        const q = quotedJid(r.meta)
        if (q && q !== s.jid && q !== s.other) { let v = ownVotes.get(q); if (!v) ownVotes.set(q, (v = new Set())); v.add(r.session) }
      }
    }

    // Who am I? Given, or: the jid that people in two or more chats quote when replying to me.
    const own = new Set<string>((opts.ownJids || []).filter(isUser))
    for (const [jid, votes] of ownVotes) if (votes.size >= 2) own.add(jid)
    for (const j of [...own]) { const k = key(j); own.add(k) }
    const isOwn = (jid: string) => own.has(jid) || own.has(key(jid))

    // ── People ───────────────────────────────────────────────────────────
    const people = new Map<string, WaPerson>()
    const person = (jid: string): WaPerson => {
      const k = key(jid)
      let p = people.get(k)
      if (!p) {
        p = { key: k, jids: [k], phone: isPhoneJid(k) ? k.split('@')[0]! : null, name: '', saved: saved.has(k), business: business.has(k), dm: null, calls: emptyCalls(), groups: emptyGroups() }
        people.set(k, p)
      }
      if (!p.jids.includes(jid)) p.jids.push(jid)
      return p
    }

    const dmMsgs = new Map<string, Msg[]>()
    const dmFlags = new Map<string, { archived: boolean; muted: boolean }>()
    for (const [pk, list] of perSession) {
      const s = dmSessions.get(pk)!
      if (isOwn(s.jid)) continue // notes to self
      const k = key(s.jid)
      const p = person(s.jid)
      if (isUser(s.other) && !p.jids.includes(s.other)) p.jids.push(s.other)
      // A saved name beats the chat's partner name; a partner name that is just the number is no name.
      if (s.partner && !/^[+\d\s()‪‬-]+$/.test(s.partner)) name(s.jid, s.partner.replace(/[‪‬]/g, ''), 3)
      const have = dmMsgs.get(k)
      if (have) have.push(...list); else dmMsgs.set(k, list)
      const f = dmFlags.get(k) || { archived: false, muted: false }
      dmFlags.set(k, { archived: f.archived || !!s.archived, muted: f.muted || muted.has(k) })
    }
    const callNotices = new Map<string, number[]>()
    for (const [k, list] of dmMsgs) {
      const p = people.get(k)!
      p.dm = dmSignals(list, now, opts.utcOffsetMin, dmFlags.get(k)!)
      const calls = list.filter((m) => m.type === CALL_NOTICE).map((m) => m.ts)
      if (calls.length) callNotices.set(k, calls)
    }

    // ── Calls ────────────────────────────────────────────────────────────
    // CallHistory has outcome and duration; the chat's own call notices go
    // back further. A call seen in both counts once.
    const callWeeks = new Map<string, Set<number>>()
    const addCall = (k: string, ts: number) => {
      const p = people.get(k)!
      p.calls.total++
      if (ts > p.calls.lastAt) p.calls.lastAt = ts
      let w = callWeeks.get(k); if (!w) callWeeks.set(k, (w = new Set())); w.add(Math.floor(ts / WEEK))
    }
    const historyTs = new Map<string, number[]>()
    if (callsDb) {
      type CallRow = { date: number; duration: number | null; outcome: number | null; grp: string | null; video: number | null; jid: string | null; n: number }
      const rows = safe(() => callsDb.query<CallRow, []>(`select e.ZDATE date, e.ZDURATION duration, e.ZOUTCOME outcome, e.ZGROUPJIDSTRING grp, a.ZVIDEO video,
        (select min(p.ZJIDSTRING) from ZWACDCALLEVENTPARTICIPANT p where p.Z1PARTICIPANTS = e.Z1CALLEVENTS) jid,
        (select count(*) from ZWACDCALLEVENTPARTICIPANT p where p.Z1PARTICIPANTS = e.Z1CALLEVENTS) n
        from ZWACDCALLEVENT e left join ZWAAGGREGATECALLEVENT a on a.Z_PK = e.Z1CALLEVENTS where e.ZDATE is not null`).all(), [])
      for (const r of rows) {
        if (r.n !== 1 || r.grp || !isUser(r.jid) || isOwn(r.jid)) continue // one-to-one calls only
        const p = person(r.jid)
        const ts = ms(r.date)
        addCall(p.key, ts)
        let h = historyTs.get(p.key); if (!h) historyTs.set(p.key, (h = [])); h.push(ts)
        if (r.outcome === 0 && (r.duration || 0) > 0) { p.calls.connected++; p.calls.talkSec += Math.round(r.duration || 0) }
        if (r.video) p.calls.video++
      }
    }
    for (const [k, list] of callNotices) {
      const seen = historyTs.get(k) || []
      for (const ts of list) if (!seen.some((h) => Math.abs(h - ts) < 3 * 60_000)) addCall(k, ts)
    }
    for (const [k, w] of callWeeks) people.get(k)!.calls.weeks = w.size

    // ── Groups ───────────────────────────────────────────────────────────
    const groupSessions = new Set<number>()
    for (const s of sessions) if (s.type === 1) groupSessions.add(s.pk)
    type MemberRow = { session: number; jid: string | null; active: number | null; cname: string | null }
    const members = new Map<number, Map<string, boolean>>() // session → key → active
    const memberNames = new Map<string, string>()
    for (const r of db.query<MemberRow, []>('select ZCHATSESSION session, ZMEMBERJID jid, ZISACTIVE active, ZCONTACTNAME cname from ZWAGROUPMEMBER where ZCHATSESSION is not null').iterate()) {
      if (!groupSessions.has(r.session) || !isUser(r.jid)) continue
      let m = members.get(r.session); if (!m) members.set(r.session, (m = new Map()))
      const k = isOwn(r.jid) ? '\0me' : key(r.jid)
      m.set(k, m.get(k) || !!r.active)
      if (r.cname && k !== '\0me' && !memberNames.has(k)) memberNames.set(k, r.cname)
    }
    // Posts and replies per group. From-me rows have no group member; theirs do.
    type GroupRow = { session: number; me: number; type: number; date: number; jid: string | null; meta: Uint8Array | null }
    const posts = new Map<number, Map<string, number>>() // session → key ('\0me' for mine) → posts
    const replyTo = new Map<string, number>() // person key → my group replies to them
    const replyFrom = new Map<string, number>()
    for (const r of db.query<GroupRow, []>(`select m.ZCHATSESSION session, m.ZISFROMME me, m.ZMESSAGETYPE type, m.ZMESSAGEDATE date, g.ZMEMBERJID jid, i.ZMETADATA meta
      from ZWAMESSAGE m join ZWACHATSESSION s on s.Z_PK = m.ZCHATSESSION left join ZWAGROUPMEMBER g on g.Z_PK = m.ZGROUPMEMBER left join ZWAMEDIAITEM i on i.Z_PK = m.ZMEDIAITEM
      where s.ZSESSIONTYPE = 1 and m.ZMESSAGEDATE is not null`).iterate()) {
      if (!HUMAN.has(r.type)) continue
      const ts = ms(r.date)
      allTs.push(ts); if (ts > maxTs) maxTs = ts; if (ts < minTs) minTs = ts
      const mine = !!r.me || (isUser(r.jid) && isOwn(r.jid))
      const author = mine ? '\0me' : isUser(r.jid) ? key(r.jid) : null
      if (!author) continue
      let p = posts.get(r.session); if (!p) posts.set(r.session, (p = new Map()))
      p.set(author, (p.get(author) || 0) + 1)
      const q = r.meta ? quotedJid(r.meta) : null
      if (!q) continue
      if (mine && !isOwn(q)) replyTo.set(key(q), (replyTo.get(key(q)) || 0) + 1)
      else if (!mine && isOwn(q)) replyFrom.set(author, (replyFrom.get(author) || 0) + 1)
    }
    const mentions = new Map<string, number>()
    for (const r of safe(() => db.query<{ me: number | null; sender: string | null; who: string | null }, []>('select ZISFROMME me, ZSENDERJID sender, ZWHATSAPPID who from ZWAVCARDMENTION').all(), [])) {
      const k = r.me && isUser(r.who) && !isOwn(r.who) ? key(r.who) : !r.me && isUser(r.who) && isOwn(r.who) && isUser(r.sender) ? key(r.sender) : null
      if (k) mentions.set(k, (mentions.get(k) || 0) + 1)
    }

    const coMembers = new Map<string, [number, number]>()
    const gs = new Map<string, GroupSignals>()
    for (const [session, m] of members) {
      if (m.has('\0me') && !m.get('\0me')) continue // a group I've left
      let size = 0
      for (const active of m.values()) if (active) size++
      if (size < 2) continue
      const p = posts.get(session)
      const iPost = (p?.get('\0me') || 0) > 0
      for (const [k, active] of m) {
        if (k === '\0me' || !active) continue
        let g = gs.get(k); if (!g) gs.set(k, (g = emptyGroups()))
        g.shared++
        if (size <= SMALL_GROUP) g.small++; else if (size <= MID_GROUP) g.mid++; else g.big++
        if (!g.smallest || size < g.smallest) g.smallest = size
        if (size <= SMALL_GROUP) {
          const theirs = p?.get(k) || 0
          g.theirPostsSmall += theirs
          if (theirs > 0 && iPost) g.coActiveSmall++
        }
      }
    }
    for (const [k, n] of replyTo) { let g = gs.get(k); if (!g) gs.set(k, (g = emptyGroups())); g.myRepliesToThem = n }
    for (const [k, n] of replyFrom) { let g = gs.get(k); if (!g) gs.set(k, (g = emptyGroups())); g.theirRepliesToMe = n }
    for (const [k, n] of mentions) { let g = gs.get(k); if (!g) gs.set(k, (g = emptyGroups())); g.mentions = n }
    for (const [k, g] of gs) {
      if (own.has(k)) continue
      const worth = people.has(k) || g.small > 0 || g.myRepliesToThem + g.theirRepliesToMe + g.mentions > 0
      if (worth) person(k).groups = g
      else coMembers.set(k, [g.shared, g.smallest])
    }

    // ── Names for whoever is left without one ────────────────────────────
    const pushNames = new Map<string, string>()
    for (const r of safe(() => db.query<{ jid: string; n: string | null }, []>('select ZJID jid, ZPUSHNAME n from ZWAPROFILEPUSHNAME').all(), [])) if (r.n && isUser(r.jid)) pushNames.set(key(r.jid), r.n)
    const aliases = new Map<string, string>()
    for (const [lid, phone] of alias) aliases.set(lid, phone)
    for (const p of people.values()) {
      p.name = names.get(p.key) || memberNames.get(p.key) || pushNames.get(p.key) || p.jids.map((j) => pushNames.get(j)).find(Boolean) || (p.phone ? `+${p.phone}` : 'Someone')
      for (const j of p.jids) aliases.set(j, p.key)
    }

    // What the history covers: from the 1st percentile of message dates, so a
    // few old stragglers don't make ten months look like eight years.
    allTs.sort((a, b) => a - b)
    const from = allTs.length ? allTs[Math.floor(allTs.length * 0.01)]! : now
    const to = allTs.length ? Math.max(maxTs, from) : now
    return {
      at: now,
      window: { from, to, weeks: Math.max(1, Math.round((Math.min(now, to) - from) / WEEK)) },
      own: [...own],
      people: [...people.values()],
      coMembers,
      aliases,
      sources: { contacts: !!contactsDb, calls: !!callsDb, business: !!bizDb },
    }
  } finally {
    for (const d of [db, contactsDb, callsDb, bizDb]) try { d?.close() } catch {}
  }
}

function safe<T>(fn: () => T, fallback: T): T {
  try { return fn() } catch { return fallback }
}
