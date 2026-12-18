// What the owner's email says about a person, for tier suggestions.
//
// Read from Apple Mail's index only (who wrote to whom, when; never a
// message's words), the same store the email bridge follows. Per address:
// emails from the owner to them, personal emails from them to the owner
// (bulk and machine mail don't count), the weeks with mail both ways, and
// whether they share the owner's work domain.
//
// Email is evidence for 'team' and 'acquaintance', never 'close': it's where
// work and formal life happen, and the close tier lets an agent share
// freely. WhatsApp and calls say close; email can only say "you really work
// with this person" or "you barely know them".
//
// The match is by address, so a Waffles contact (who signed in with an
// email) is found directly: no guessing from names.

import { Database } from 'bun:sqlite'
import { join } from 'node:path'
import type { Tier } from '../policy'
import { isMachineAddress } from '../bridges/mail/classify'
import { ownAddresses, readMailboxes, SKIPPED_ROLES } from '../bridges/mail/apple-mail'

const DAY = 86400_000
const WEEK = 7 * DAY
// Domains anyone can sign up to: sharing one says nothing about working together.
const FREEMAIL = /^(gmail|googlemail|outlook|hotmail|live|msn|yahoo|ymail|icloud|me|mac|aol|proton|protonmail|pm|gmx|web|mail|zoho|fastmail|hey|yandex|qq|163)\.[a-z.]+$/i

export type EmailPerson = {
  address: string
  name: string
  sent: number // emails from the owner with them in To or Cc
  sentDirect: number // …with them the only one in To
  received: number // personal emails from them to the owner
  twoWayWeeks: number
  firstAt: number
  lastAt: number
  lastTwoWayAt: number
  colleague: boolean // shares a work (non-freemail) domain with one of the owner's addresses
}
export type EmailSnapshot = { at: number; window: { from: number; to: number; weeks: number }; own: string[]; people: Map<string, EmailPerson> }
export type EmailSuggestion = { tier: Tier; confidence: number; reasons: string[] }

export class EmailUnavailable extends Error {}

const domainOf = (a: string) => a.slice(a.lastIndexOf('@') + 1).toLowerCase()

export function readEmail(o: { dir: string; now?: number; days?: number }): EmailSnapshot {
  const now = o.now ?? Date.now()
  let db: Database
  try { db = new Database(join(o.dir, 'MailData', 'Envelope Index'), { readonly: true }) } catch (e) { throw new EmailUnavailable(`Mail's index isn't readable here (${(e as Error).message}).`) }
  try {
    db.exec('PRAGMA busy_timeout = 2000')
    const cols = new Set((db.query('PRAGMA table_info(messages)').all() as { name: string }[]).map((c) => c.name))
    const tables = new Set((db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((t) => t.name))
    const top = (db.query('SELECT MAX(date_received) d FROM messages').get() as { d: number | null }).d || 0
    const shift = top > 0 && top < 1.2e9 ? 978307200 : 0
    const boxes = readMailboxes(db)
    const own = ownAddresses(db, boxes, tables.has('labels')).all
    const workDomains = new Set([...own].map(domainOf).filter((d) => !FREEMAIL.test(d)))
    const since = (now - (o.days ?? 730) * DAY) / 1000 - shift
    const opt = (c: string) => (cols.has(c) ? `IFNULL(m.${c}, 0)` : '0')
    const rows = db.query(`SELECT m.ROWID id, m.date_received d, m.mailbox mbox, a.address sender, a.comment name, ${opt('unsubscribe_type')} unsub, ${opt('list_id_hash')} list, ${opt('automated_conversation')} auto
      FROM messages m LEFT JOIN addresses a ON a.ROWID = m.sender WHERE IFNULL(m.deleted, 0) = 0 AND m.date_received >= ?`).all(since) as { id: number; d: number; mbox: number; sender: string | null; name: string | null; unsub: number; list: number; auto: number }[]
    const people = new Map<string, EmailPerson & { weeksOut: Set<number>; weeksIn: Set<number> }>()
    const get = (address: string, name = '') => {
      let p = people.get(address)
      if (!p) people.set(address, (p = { address, name, sent: 0, sentDirect: 0, received: 0, twoWayWeeks: 0, firstAt: 0, lastAt: 0, lastTwoWayAt: 0, colleague: workDomains.has(domainOf(address)), weeksOut: new Set(), weeksIn: new Set() }))
      if (!p.name && name) p.name = name
      return p
    }
    const seen = (p: EmailPerson, ts: number) => { p.firstAt = p.firstAt ? Math.min(p.firstAt, ts) : ts; p.lastAt = Math.max(p.lastAt, ts) }
    const mine = rows.filter((r) => own.has((r.sender || '').toLowerCase()))
    const rcpt = db.query('SELECT r.message msg, r.type type, a.address address, a.comment name FROM recipients r JOIN addresses a ON a.ROWID = r.address WHERE r.message = ?')
    let from = now
    for (const r of rows) {
      const box = boxes.get(r.mbox)
      if (!box || SKIPPED_ROLES.includes(box.role)) continue
      const ts = (r.d + shift) * 1000
      from = Math.min(from, ts)
      const sender = (r.sender || '').toLowerCase()
      if (!sender || own.has(sender)) continue
      if (r.unsub || r.list || r.auto || isMachineAddress(sender)) continue
      const p = get(sender, r.name || '')
      p.received++
      p.weeksIn.add(Math.floor(ts / WEEK))
      seen(p, ts)
    }
    for (const r of mine) {
      const box = boxes.get(r.mbox)
      if (box && ['drafts', 'outbox'].includes(box.role)) continue
      const ts = (r.d + shift) * 1000
      const to = (rcpt.all(r.id) as { type: number; address: string; name: string }[]).filter((x) => x.type !== 2 && !own.has(x.address.toLowerCase()))
      const direct = to.filter((x) => x.type === 0).length === 1
      for (const x of to) {
        const a = x.address.toLowerCase()
        if (isMachineAddress(a)) continue
        const p = get(a, x.name || '')
        p.sent++
        if (direct && x.type === 0) p.sentDirect++
        p.weeksOut.add(Math.floor(ts / WEEK))
        seen(p, ts)
      }
    }
    const out = new Map<string, EmailPerson>()
    for (const [a, p] of people) {
      const both = [...p.weeksOut].filter((w) => p.weeksIn.has(w))
      const { weeksOut: _o, weeksIn: _i, ...rest } = p
      out.set(a, { ...rest, twoWayWeeks: both.length, lastTwoWayAt: both.length ? (Math.max(...both) + 1) * WEEK : 0 })
    }
    return { at: now, window: { from, to: now, weeks: Math.max(1, Math.round((now - from) / WEEK)) }, own: [...own], people: out }
  } finally { db.close() }
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']

export function suggestFromEmail(p: EmailPerson, snap: EmailSnapshot): EmailSuggestion | null {
  if (!p.sent && !p.received) return null
  const clamp = (c: number) => Math.round(Math.max(0.2, Math.min(0.85, c)) * 100) / 100
  const quietDays = p.lastTwoWayAt ? (snap.at - p.lastTwoWayAt) / DAY : Infinity
  const colleague = p.colleague ? `Same work domain as you (${domainOf(p.address)})` : ''
  if (!p.sent) return { tier: 'acquaintance', confidence: clamp(p.received >= 3 ? 0.75 : 0.6), reasons: [`${plural(p.received, 'email')} from them, none from you`, colleague].filter(Boolean) }
  if (!p.received) return { tier: 'acquaintance', confidence: 0.55, reasons: [`${plural(p.sent, 'email')} from you, no reply`, colleague].filter(Boolean) }
  const both = `You've emailed each other in ${plural(p.twoWayWeeks, 'week')} (${p.sent} from you, ${p.received} from them)`
  const teamShape = (p.twoWayWeeks >= 4 && Math.min(p.sent, p.received) >= 4) || (p.colleague && p.twoWayWeeks >= 2)
  if (teamShape) {
    if (quietDays > 270) return { tier: 'acquaintance', confidence: 0.5, reasons: [both, `Nothing both ways since ${MONTHS[new Date(p.lastTwoWayAt).getMonth()]}`] }
    let c = 0.55 + Math.min(0.2, p.twoWayWeeks / 60) + (p.colleague ? 0.1 : 0) + (p.sentDirect >= 3 ? 0.05 : 0)
    if (quietDays > 90) c -= 0.15
    return { tier: 'team', confidence: clamp(c), reasons: [both, colleague || (p.sentDirect >= 3 ? `${plural(p.sentDirect, 'email')} just to them` : '')].filter(Boolean) }
  }
  return { tier: 'acquaintance', confidence: 0.5, reasons: [`A few emails both ways (${p.sent} from you, ${p.received} from them)`, colleague].filter(Boolean) }
}
