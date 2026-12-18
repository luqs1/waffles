// Signals → a suggested tier, a confidence, and reasons a person can read.
//
// Deterministic, no model. The tiers are policy.ts's, with their meanings
// unchanged:
//   close         a handful of people: sustained for months, heavy both ways,
//                 calls or shared small circles, and still alive
//   team          a real two-way direct relationship that is alive now
//   group         you know them through a group of up to 50, not directly
//   acquaintance  everyone else: big groups only, one-offs, one-way, businesses
// Close is deliberately hard to reach: it lets an agent share freely, so a
// wrong "close" costs more than a wrong "team".
//
// Cut-offs are set against this person's own history where that is sturdier
// than a fixed number (see `cuts`). Every one has a floor, so a quiet account
// doesn't promote its least-quiet contact.

import type { Tier } from '../policy'
import { MID_GROUP, type WaPerson, type WaSnapshot } from './whatsapp'

const DAY = 24 * 3600_000

export type Level = 'high' | 'medium' | 'low'
export type Suggestion = {
  key: string
  name: string
  phone: string | null
  tier: Tier
  confidence: number // 0..1
  level: Level
  reasons: string[] // two or three, most telling first
  flags: string[] // machine-readable: 'faded', 'business', 'one_way', 'work_hours', 'archived', 'new', ...
}

export type Cuts = {
  weeks: number // weeks of history
  sustained: number // two-way weeks that count as "all year" (close)
  young: number // fewer weeks are fine if nearly every week since you met, with heavy volume and calls
  heavy: number // messages each way that put someone in your top few
  calls: number // calls that put someone among the people you actually call
  teamWeeks: number // two-way weeks for a real direct relationship
  teamMutual: number // and messages each way
}

const quantile = (xs: number[], q: number) => {
  if (!xs.length) return 0
  const s = [...xs].sort((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.floor(q * (s.length - 1)))]!
}
const mutual = (p: WaPerson) => (p.dm ? Math.min(p.dm.sent, p.dm.received) : 0)
const twoWay = (p: WaPerson) => !!p.dm && p.dm.sent > 0 && p.dm.received > 0

export function cuts(snap: WaSnapshot): Cuts {
  const real = snap.people.filter((p) => twoWay(p) && !p.business)
  const callers = snap.people.filter((p) => p.calls.total > 0).map((p) => p.calls.total)
  const weeks = snap.window.weeks
  return {
    weeks,
    sustained: Math.max(12, Math.ceil(weeks * 0.4)),
    young: 12,
    heavy: Math.max(40, quantile(real.map(mutual), 0.95)),
    calls: Math.max(3, quantile(callers, 0.75)),
    teamWeeks: Math.max(4, quantile(real.map((p) => p.dm!.twoWayWeeks), 0.8)),
    teamMutual: Math.max(10, quantile(real.map(mutual), 0.5)),
  }
}

const n = (x: number) => x.toLocaleString('en-GB')
const plural = (x: number, one: string, many = one + 's') => `${n(x)} ${x === 1 ? one : many}`
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']
const month = (ts: number) => MONTHS[new Date(ts).getMonth()]!
const level = (c: number): Level => (c >= 0.75 ? 'high' : c >= 0.5 ? 'medium' : 'low')
const clamp = (c: number) => Math.round(Math.max(0.2, Math.min(0.95, c)) * 100) / 100

// "36 of the last 43 weeks", or "most days" when that is truer.
function rhythm(p: WaPerson, c: Cuts, now: number): string {
  const d = p.dm!
  const spanDays = Math.max(1, (Math.min(now, d.lastAt) - d.firstAt) / DAY)
  if (d.twoWayDays >= 20 && d.twoWayDays / spanDays >= 0.5) return 'You message most days, both ways'
  const total = d.sent + d.received
  return `You've messaged each other in ${d.twoWayWeeks} of the last ${c.weeks} weeks (${n(total)} messages)`
}

export function suggest(p: WaPerson, snap: WaSnapshot, c: Cuts = cuts(snap)): Suggestion {
  const now = snap.at
  const d = p.dm
  const g = p.groups
  const flags: string[] = []
  const out = (tier: Tier, confidence: number, reasons: string[]): Suggestion => {
    // Things that make any high tier less certain.
    if (tier === 'close' || tier === 'team') {
      if (snap.sources.contacts && !p.saved) { confidence -= 0.1; flags.push('unsaved') }
      if (d?.archived || d?.muted) confidence -= 0.1
    }
    if (c.weeks < 12) { confidence = Math.min(confidence, 0.5); flags.push('short_history') }
    const conf = clamp(confidence)
    return { key: p.key, name: p.name, phone: p.phone, tier, confidence: conf, level: level(conf), reasons: reasons.filter(Boolean).slice(0, 3), flags }
  }

  // ── What the groups say (used when the direct chat says little) ────────
  const smallOrMid = g.small + g.mid
  const exchange = Math.min(g.myRepliesToThem, g.theirRepliesToMe)
  const groupReason = () => {
    if (smallOrMid > 0) return `You share ${plural(smallOrMid, 'group')} of up to ${MID_GROUP} people${g.smallest && g.smallest <= MID_GROUP ? ` (the smallest has ${g.smallest})` : ''}`
    return `You only share large groups (the smallest has ${n(g.smallest)} people)`
  }
  const exchangeReason = () => (exchange > 0 ? `You reply to each other there (${g.myRepliesToThem} from you, ${g.theirRepliesToMe} from them)` : g.coActiveSmall > 0 ? `You both post in ${plural(g.coActiveSmall, 'small group')}` : '')
  const fromGroups = (dmNote: string, penalty = 0): Suggestion => {
    if (smallOrMid > 0 || exchange >= 2) {
      let conf = 0.6 - penalty
      if (exchange >= 2) conf += 0.15
      if (g.small > 0) conf += 0.1
      return out('group', conf, [groupReason(), exchangeReason(), dmNote])
    }
    if (g.shared > 0) return out('acquaintance', 0.75 - penalty, [groupReason(), dmNote || 'No direct chat with them'])
    return out('acquaintance', 0.7 - penalty, [dmNote || 'No direct chat and no shared groups'])
  }

  // ── No direct chat ─────────────────────────────────────────────────────
  if (!d) {
    if (p.calls.total >= c.calls && p.calls.weeks >= 3) {
      flags.push('calls_only')
      return out('team', 0.5, [`${plural(p.calls.total, 'call')} across ${p.calls.weeks} weeks, though you don't message here`, smallOrMid ? groupReason() : ''])
    }
    return fromGroups(p.calls.total ? `${plural(p.calls.total, 'call')}, no messages` : 'No direct chat with them')
  }

  const total = d.sent + d.received
  const sinceTwoWay = d.lastTwoWayAt ? (now - d.lastTwoWayAt) / DAY : Infinity

  // ── One-way and businesses ─────────────────────────────────────────────
  if (!twoWay(p)) {
    flags.push('one_way')
    if (p.business) flags.push('business')
    const note = d.sent === 0
      ? `${p.business ? 'A business account: ' : ''}${plural(d.received, 'message')} from them, none from you`
      : `${plural(d.sent, 'message')} from you, no reply`
    if (p.business) return out('acquaintance', 0.9, [note])
    return fromGroups(note)
  }
  const reciprocity = mutual(p) / Math.max(d.sent, d.received)
  if (p.business) {
    flags.push('business')
    return out('acquaintance', 0.7, ['A business account', `${n(total)} messages, last in ${month(d.lastAt)}`])
  }

  // ── The direct relationship ────────────────────────────────────────────
  const sustainedWeeks = Math.max(d.twoWayWeeks, p.calls.weeks)
  const weeksKnown = Math.max(1, Math.ceil((now - d.firstAt) / (7 * DAY)))
  const coverage = d.twoWayWeeks / Math.min(weeksKnown, c.weeks)
  const heavy = mutual(p) >= c.heavy
  const calls = p.calls.total >= c.calls
  const circles = g.coActiveSmall >= 2
  const fadedTrend = d.prior90 >= 20 && d.recent90 < d.prior90 * 0.25
  const workHours = d.workHoursShare >= 0.6 && d.weekendShare <= 0.12 && total >= 30

  const callReason = p.calls.total ? `${plural(p.calls.total, 'call')}${p.calls.talkSec >= 600 ? `, ${Math.round(p.calls.talkSec / 60)} minutes of them from this Mac` : ''}` : ''
  const circleReason = g.coActiveSmall > 0 ? `You both post in ${plural(g.coActiveSmall, 'small group')}` : exchange > 0 ? `You reply to each other in groups (${g.myRepliesToThem} from you, ${g.theirRepliesToMe} from them)` : ''

  const longRun = sustainedWeeks >= c.sustained
  const youngButIntense = d.twoWayWeeks >= c.young && coverage >= 0.8 && heavy && calls
  const evidence = [heavy, calls, circles].filter(Boolean).length
  const closeShape = (longRun || youngButIntense) && reciprocity >= 0.25 && (evidence >= 2 || (heavy && d.twoWayWeeks >= c.weeks * 0.6))
  // Just over the line on weeks alone isn't enough: want one more sign that
  // you know each other (a call, a group you both use, or real volume).
  const backed = d.twoWayWeeks >= c.teamWeeks * 1.5 || p.calls.total > 0 || g.coActiveSmall > 0 || exchange > 0 || mutual(p) >= c.teamMutual * 2
  const teamShape = (d.twoWayWeeks >= c.teamWeeks && mutual(p) >= c.teamMutual && reciprocity >= 0.2 && backed) || (calls && p.calls.weeks >= 3)

  if (closeShape) {
    if (sinceTwoWay > 45 || fadedTrend) {
      flags.push('faded')
      return out('team', 0.6, [rhythm(p, c, now), `It has gone quiet: ${sinceTwoWay > 45 ? `nothing both ways since ${month(d.lastTwoWayAt)}` : `${n(d.recent90)} messages in the last three months, ${n(d.prior90)} in the three before`}`, callReason])
    }
    if (workHours && !calls) {
      flags.push('work_hours')
      return out('team', 0.7, [rhythm(p, c, now), `${Math.round(d.workHoursShare * 100)}% of it is in weekday working hours, which looks like work`, circleReason])
    }
    let conf = 0.65 + 0.08 * (evidence - 1) + (d.twoWayWeeks >= c.weeks * 0.7 ? 0.1 : 0) + (youngButIntense && !longRun ? -0.1 : 0)
    if (!longRun) flags.push('new')
    if (workHours) { flags.push('work_hours'); conf -= 0.05 }
    return out('close', conf, [rhythm(p, c, now), callReason, circleReason || (heavy ? `One of the people you message most (${n(d.sent)} from you, ${n(d.received)} from them)` : '')])
  }

  if (teamShape) {
    // How long a relationship may stay quiet before it stops counting depends
    // on how much of one there was: two weeks of grace per week you talked,
    // between two months and a year. A burst fades fast; a year of talk doesn't.
    const grace = Math.min(365, Math.max(60, d.twoWayWeeks * 14))
    const quiet = `Quiet since ${month(d.lastTwoWayAt || d.lastAt)}`
    if (sinceTwoWay > grace) {
      flags.push('faded')
      const s = fromGroups('', 0.1)
      return { ...s, reasons: [`${quiet}: ${n(total)} direct messages before that, over ${plural(d.twoWayWeeks, 'week')}`, ...s.reasons.filter((r) => !r.startsWith('No direct chat')).slice(0, 2)] }
    }
    const margin = Math.min(1, d.twoWayWeeks / (c.teamWeeks * 2))
    let conf = 0.55 + 0.25 * margin + (calls ? 0.05 : 0)
    if (sinceTwoWay > 45) {
      flags.push('quiet')
      return out('team', conf - 0.15, [rhythm(p, c, now), quiet, callReason || circleReason])
    }
    if (workHours) flags.push('work_hours')
    // Nearly close: say so, so the user knows which way to lean.
    const near = longRun || (heavy && evidence >= 2)
    if (near) flags.push('near_close')
    return out('team', conf, [
      rhythm(p, c, now),
      callReason || circleReason,
      workHours ? `Mostly weekday working hours (${Math.round(d.workHoursShare * 100)}%)` : callReason ? circleReason : d.myReplyMedianSec != null && d.myReplyMedianSec <= 600 ? 'You usually reply within minutes' : '',
    ])
  }

  // ── A light direct chat: fall back on how you know them ────────────────
  const light = `${plural(total, 'direct message')} over ${plural(d.activeWeeks, 'week')}, last in ${month(d.lastAt)}`
  if (g.shared > 0 && (d.twoWayWeeks >= 2 || mutual(p) >= 5) && smallOrMid === 0 && exchange < 2) {
    // You met in a big group but have talked directly: more than a face in the crowd.
    return out('group', 0.5, [light, groupReason()])
  }
  const near = d.twoWayWeeks >= c.teamWeeks - 1 && mutual(p) >= c.teamMutual
  return fromGroups(light, near ? 0.1 : 0)
}

// Someone who appears only as a member of bigger groups (snapshot.coMembers).
export function suggestCoMember(key: string, shared: number, smallest: number): Suggestion {
  const mid = smallest > 0 && smallest <= MID_GROUP
  return {
    key, name: '', phone: key.endsWith('@s.whatsapp.net') ? key.split('@')[0]! : null,
    tier: mid ? 'group' : 'acquaintance',
    confidence: mid ? 0.6 : 0.8,
    level: mid ? 'medium' : 'high',
    reasons: [mid ? `You share ${plural(shared, 'group')}; the smallest has ${smallest} people` : `You only share large groups (the smallest has ${n(smallest)} people)`, 'No direct chat, and you have not replied to each other'],
    flags: ['co_member'],
  }
}

export function scoreAll(snap: WaSnapshot): Suggestion[] {
  const c = cuts(snap)
  return snap.people.map((p) => suggest(p, snap, c))
}
