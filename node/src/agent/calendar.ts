// Free/busy from an iCalendar (.ics) file or link the owner chose
// (`waffles agent calendar <path-or-url>`; Google Calendar's "secret address in
// iCal format" works). Only times leave this file: never titles, places or
// people. One-off events only: repeating events (RRULE) are not expanded yet,
// and the answer says so.

import { existsSync, readFileSync } from 'node:fs'

export type Busy = { start: number; end: number }

// "20261218T150000Z", "20261218T150000" (local or TZID: taken as local), "20261218" (all day).
function parseIcsTime(v: string): number | null {
  const m = v.trim().match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})?(Z)?)?$/)
  if (!m) return null
  const [, y, mo, d, h = '0', mi = '0', s = '0', z] = m
  return z ? Date.UTC(+y, +mo - 1, +d, +h, +mi, +s) : new Date(+y, +mo - 1, +d, +h, +mi, +s).getTime()
}

export function parseIcs(text: string): { busy: Busy[]; recurring: number } {
  const lines = text.replace(/\r?\n[ \t]/g, '').split(/\r?\n/) // unfold
  const busy: Busy[] = []
  let cur: { start?: number; end?: number; transparent?: boolean; rrule?: boolean; cancelled?: boolean } | null = null
  let recurring = 0
  for (const line of lines) {
    if (line === 'BEGIN:VEVENT') { cur = {}; continue }
    if (line === 'END:VEVENT') {
      if (cur?.rrule) recurring++
      else if (cur?.start && !cur.transparent && !cur.cancelled) busy.push({ start: cur.start, end: cur.end && cur.end > cur.start ? cur.end : cur.start + 3600_000 })
      cur = null
      continue
    }
    if (!cur) continue
    const i = line.indexOf(':')
    if (i < 0) continue
    const key = line.slice(0, i).split(';')[0].toUpperCase()
    const val = line.slice(i + 1)
    if (key === 'DTSTART') cur.start = parseIcsTime(val) ?? undefined
    else if (key === 'DTEND') cur.end = parseIcsTime(val) ?? undefined
    else if (key === 'TRANSP' && val.trim() === 'TRANSPARENT') cur.transparent = true
    else if (key === 'STATUS' && val.trim() === 'CANCELLED') cur.cancelled = true
    else if (key === 'RRULE') cur.rrule = true
  }
  return { busy: busy.sort((a, b) => a.start - b.start), recurring }
}

const fmtDay = (t: number) => new Date(t).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' })
const fmtTime = (t: number) => new Date(t).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })

// Busy blocks in the next `days`, merged, as lines a model can read.
export function freeBusyText(busy: Busy[], o: { now: number; days?: number; workHours: { start: number; end: number }; recurring?: number }): string {
  const until = o.now + (o.days ?? 7) * 86400_000
  const merged: Busy[] = []
  for (const b of busy.filter((x) => x.end > o.now && x.start < until)) {
    const last = merged.at(-1)
    if (last && b.start <= last.end) last.end = Math.max(last.end, b.end)
    else merged.push({ ...b })
  }
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone
  const lines = merged.map((b) => `- busy ${fmtDay(b.start)} ${fmtTime(b.start)}–${fmtTime(b.end)}`)
  return [
    `Times are ${tz}. Working hours ${String(o.workHours.start).padStart(2, '0')}:00–${String(o.workHours.end).padStart(2, '0')}:00 on weekdays; outside those, assume not free for work things.`,
    lines.length ? `Busy in the next ${o.days ?? 7} days (everything else in working hours is free):\n${lines.join('\n')}` : `Nothing in the calendar for the next ${o.days ?? 7} days: free in working hours.`,
    o.recurring ? `(${o.recurring} repeating event(s) are not shown; say times are "probably" free.)` : '',
  ].filter(Boolean).join('\n')
}

// Read the owner's calendar: a path, or an http(s) link (cached for ten minutes).
let cache: { src: string; at: number; text: string } | null = null
export async function loadCalendar(src: string | undefined, now = Date.now()): Promise<{ busy: Busy[]; recurring: number } | null> {
  if (!src) return null
  try {
    let text: string
    if (cache && cache.src === src && now - cache.at < 10 * 60_000) text = cache.text
    else if (/^https?:\/\//.test(src)) {
      const res = await fetch(src, { signal: AbortSignal.timeout(10_000) })
      if (!res.ok) return null
      text = await res.text()
      cache = { src, at: now, text }
    } else {
      if (!existsSync(src)) return null
      text = readFileSync(src, 'utf8')
    }
    return parseIcs(text)
  } catch {
    return null
  }
}
