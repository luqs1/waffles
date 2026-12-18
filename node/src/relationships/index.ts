// Tier suggestions for the node: which WhatsApp person is this contact, and
// what does the history with them suggest?
//
// A suggestion is advice. Nothing here sets a tier: the person accepts it in
// the tier picker, which calls `set_tier` like any other choice.
//
// Finding the WhatsApp person behind a Waffles contact, most certain first:
//   link    the owner said so (kept in the node's own store)
//   bridge  the contact *is* a WhatsApp person (id `wa:<jid>`)
//   phone   the contact's handle is a phone number we have a chat with
//   name    exactly one WhatsApp person has the same name (shown to the owner
//           with the number's last digits, so a wrong guess is visible)
// Waffles accounts are usually an email and a name, so `name` is the common
// case today (docs/launch/whatsapp-relationships.md says what would fix that).
//
// Email (./email.ts, from Apple Mail's index when the email bridge is on)
// matches by address, so a Waffles contact is found for certain. It is
// shown beside a WhatsApp suggestion as more evidence, and stands alone when
// WhatsApp has nothing; on its own it never suggests 'close'.

import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { Tier } from '../policy'
import { cuts, suggest, suggestCoMember, type Cuts, type Level, type Suggestion } from './score'
import { readWhatsApp, whatsappDir, WhatsAppUnavailable, type WaPerson, type WaSnapshot } from './whatsapp'
import { readEmail, suggestFromEmail, type EmailSnapshot, type EmailSuggestion } from './email'

export { cuts, scoreAll, suggest, type Suggestion } from './score'
export { readWhatsApp, whatsappDir, type WaPerson, type WaSnapshot } from './whatsapp'

export type Contact = { id: string; name?: string | null; handle?: string | null; email?: string | null; bridge?: string | null }
export type MatchedBy = 'link' | 'bridge' | 'phone' | 'name' | 'email'
export type Candidate = { key: string; name: string; number: string | null }
export type TierSuggestion = {
  tier: Tier
  level: Level
  confidence: number
  reasons: string[]
  source: 'whatsapp' | 'email'
  matched: Candidate & { by: MatchedBy }
  weeks: number // how much history the suggestion rests on
}
// What email says too, when it knows this person (address, and its own verdict).
export type EmailEvidence = EmailSuggestion & { address: string }
export type SuggestionResult =
  | { suggestion: TierSuggestion; email?: EmailEvidence }
  | { suggestion: null; why: 'unavailable' | 'no_match' | 'ambiguous'; candidates?: Candidate[]; detail?: string; email?: EmailEvidence }

export type RelationshipsOptions = {
  whatsappDir?: string | false // false: off
  // Apple Mail's V10 folder, or false (off). A function: asked each time (the node says only while email is on).
  mailDir?: string | false | (() => string | false)
  unavailable?: string // why it is off, for the person (with whatsappDir: false)
  ttlMs?: number // how long one read of the database is reused
  now?: () => number
  links?: { get: (userId: string) => string | undefined; set: (userId: string, key: string | null) => void }
}

// Normalise a name for matching: case, accents, emoji and punctuation gone.
export const normName = (s: string | null | undefined) =>
  (s || '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9؀-ۿ一-鿿 ]+/g, ' ').replace(/\s+/g, ' ').trim()
const digits = (s: string | null | undefined) => (s || '').replace(/\D/g, '')
const looksLikePhone = (s: string | null | undefined) => !!s && !s.includes('@') && digits(s).length >= 8 && /^[+\d\s().-]+$/.test(s)
// "+44 ···· 2205": enough to recognise, not enough to leak.
export const maskNumber = (phone: string | null) => (phone ? `+${phone.slice(0, 2)} ···· ${phone.slice(-4)}` : null)
const candidate = (p: WaPerson): Candidate => ({ key: p.key, name: p.name, number: maskNumber(p.phone) })

// The account's own number, from the app's preferences (best effort: the
// reader also works it out from the data).
function ownJid(dir: string): string[] {
  const plist = join(dir, 'Library', 'Preferences', 'group.net.whatsapp.WhatsApp.shared.plist')
  if (process.platform !== 'darwin' || !existsSync(plist)) return []
  try {
    const r = spawnSync('/usr/bin/plutil', ['-extract', 'OwnJabberID', 'raw', '-o', '-', plist], { encoding: 'utf8', timeout: 2000 })
    const jid = (r.stdout || '').trim()
    return /^\d+@s\.whatsapp\.net$/.test(jid) ? [jid] : []
  } catch { return [] }
}

export function findPerson(snap: WaSnapshot, contact: Contact, linked?: string): { person?: WaPerson; key?: string; by?: MatchedBy; candidates?: WaPerson[] } {
  const byKey = (k: string | undefined) => (k ? snap.people.find((p) => p.key === (snap.aliases.get(k) || k)) : undefined)
  if (linked) { const p = byKey(linked); return p ? { person: p, by: 'link' } : { key: snap.aliases.get(linked) || linked, by: 'link' } }
  if (contact.bridge === 'whatsapp' && contact.id.startsWith('wa:')) {
    const jid = contact.id.slice(3)
    const p = byKey(jid)
    return p ? { person: p, by: 'bridge' } : { key: snap.aliases.get(jid) || jid, by: 'bridge' }
  }
  for (const h of [contact.handle, contact.email]) {
    if (!looksLikePhone(h)) continue
    const jid = `${digits(h)}@s.whatsapp.net`
    const p = byKey(jid)
    return p ? { person: p, by: 'phone' } : { key: jid, by: 'phone' }
  }
  const want = normName(contact.name)
  if (!want || want === 'someone') return {}
  const same = snap.people.filter((p) => normName(p.name) === want)
  if (same.length === 1) return { person: same[0], by: 'name' }
  if (same.length > 1) {
    // Several people with this name: only one of them someone you actually talk to?
    const talked = same.filter((p) => p.dm && p.dm.sent > 0 && p.dm.received > 0)
    if (talked.length === 1) return { person: talked[0], by: 'name' }
    return { candidates: same }
  }
  return {}
}

export function createRelationships(opts: RelationshipsOptions = {}) {
  const ttl = opts.ttlMs ?? 60 * 60_000
  const now = opts.now ?? Date.now
  let cached: { at: number; snap: WaSnapshot; cuts: Cuts } | null = null

  function snapshot() {
    if (opts.whatsappDir === false) throw new WhatsAppUnavailable(opts.unavailable || 'WhatsApp history is off on this node.')
    if (cached && Date.now() - cached.at < ttl) return cached
    const dir = opts.whatsappDir || whatsappDir()
    const snap = readWhatsApp({ dir, now: now(), ownJids: ownJid(dir) })
    cached = { at: Date.now(), snap, cuts: cuts(snap) }
    return cached
  }

  let mailCache: { at: number; dir: string; snap: EmailSnapshot } | null = null
  function emailFor(contact: Contact): EmailEvidence | undefined {
    const dir = typeof opts.mailDir === 'function' ? opts.mailDir() : opts.mailDir
    if (!dir) return undefined
    const address = (contact.bridge === 'email' && contact.id.startsWith('em:') ? contact.id.slice(3) : [contact.email, contact.handle].find((x) => x && x.includes('@')) || '').toLowerCase().trim()
    if (!address) return undefined
    try {
      if (!mailCache || mailCache.dir !== dir || Date.now() - mailCache.at >= ttl) mailCache = { at: Date.now(), dir, snap: readEmail({ dir, now: now() }) }
    } catch { return undefined }
    const p = mailCache.snap.people.get(address)
    const sug = p ? suggestFromEmail(p, mailCache.snap) : null
    return sug ? { ...sug, address } : undefined
  }

  function forContact(contact: Contact): SuggestionResult {
    const email = emailFor(contact)
    const r = fromWhatsApp(contact)
    if (r.suggestion) return email ? { ...r, email } : r
    if (!email) return r
    // WhatsApp has nothing to say: email's word stands, matched for certain by address.
    const level: Level = email.confidence >= 0.75 ? 'high' : email.confidence >= 0.5 ? 'medium' : 'low'
    return { suggestion: { tier: email.tier, level, confidence: email.confidence, reasons: email.reasons, source: 'email', matched: { key: email.address, name: contact.name || email.address, number: null, by: 'email' }, weeks: mailCache?.snap.window.weeks ?? 0 }, email }
  }

  function fromWhatsApp(contact: Contact): SuggestionResult {
    let s: ReturnType<typeof snapshot>
    try { s = snapshot() } catch (e) { return { suggestion: null, why: 'unavailable', detail: (e as Error).message } }
    const m = findPerson(s.snap, contact, opts.links?.get(contact.id))
    if (m.candidates) return { suggestion: null, why: 'ambiguous', candidates: m.candidates.slice(0, 5).map(candidate) }
    let sug: Suggestion | null = null
    let who: Candidate | null = null
    if (m.person) { sug = suggest(m.person, s.snap, s.cuts); who = candidate(m.person) }
    else if (m.key) {
      const co = s.snap.coMembers.get(m.key)
      if (co) { sug = suggestCoMember(m.key, co[0], co[1]); who = { key: m.key, name: contact.name || '', number: maskNumber(sug.phone) } }
    }
    if (!sug || !who || !m.by) return { suggestion: null, why: 'no_match' }
    // A name is a guess at who this is: never present it as certain.
    const confidence = m.by === 'name' ? Math.min(sug.confidence, 0.7) : sug.confidence
    const level: Level = confidence >= 0.75 ? 'high' : confidence >= 0.5 ? 'medium' : 'low'
    return { suggestion: { tier: sug.tier, level, confidence, reasons: sug.reasons, source: 'whatsapp', matched: { ...who, by: m.by }, weeks: s.cuts.weeks } }
  }

  return {
    forContact,
    // The owner says which WhatsApp person a contact is (or clears it with null).
    link(userId: string, key: string | null) {
      if (!opts.links) throw new Error('links are not kept on this node')
      opts.links.set(userId, key)
    },
    forget() { cached = null; mailCache = null },
  }
}

export type Relationships = ReturnType<typeof createRelationships>
