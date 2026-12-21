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
// case today.
//
// Email (./email.ts, from Apple Mail's index when the email bridge is on)
// matches by address, so a Waffles contact is found for certain. It is
// shown beside a WhatsApp suggestion as more evidence, and stands alone when
// WhatsApp has nothing; on its own it never suggests 'close'.
//
// Reading and matching happen here, on the owner's computer. The scoring is
// the server's (POST /api/relationships/suggest): it gets the matched
// person's counts and times, never who they are (wire.ts). With no server to
// ask, there is no suggestion.

import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { Tier } from '../policy'
import { readWhatsApp, whatsappDir, WhatsAppUnavailable, type WaPerson, type WaSnapshot } from './whatsapp'
import { readEmail, type EmailPerson, type EmailSnapshot } from './email'
import { emailSignals, historyRow, MAX_HISTORY, MAX_PEOPLE, waSignals, type HistoryRow, type Scored, type SuggestRequest, type SuggestResponse } from './wire'

export { readWhatsApp, whatsappDir, type WaPerson, type WaSnapshot } from './whatsapp'
export type { SuggestRequest, SuggestResponse } from './wire'
export type Level = 'high' | 'medium' | 'low'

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
export type EmailEvidence = Scored & { address: string }
export type SuggestionResult =
  | { suggestion: TierSuggestion; email?: EmailEvidence }
  | { suggestion: null; why: 'unavailable' | 'no_match' | 'ambiguous'; candidates?: Candidate[]; detail?: string; email?: EmailEvidence }

export type RelationshipsOptions = {
  whatsappDir?: string | false // false: off
  // Apple Mail's V10 folder, or false (off). A function: asked each time (the node says only while email is on).
  mailDir?: string | false | (() => string | false)
  unavailable?: string // why it is off, for the person (with whatsappDir: false)
  ttlMs?: number // how long one read of the database, and a suggestion, is reused
  // Asks the server to score (server-api.ts suggestRelationships). Without it there are no suggestions.
  suggest?: (req: SuggestRequest) => Promise<SuggestResponse>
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

const level = (c: number): Level => (c >= 0.75 ? 'high' : c >= 0.5 ? 'medium' : 'low')

// What this computer knows about one contact, before scoring.
type Local =
  | { done: SuggestionResult }
  | { wa?: { person?: WaPerson; coMember?: [number, number]; who: Candidate; by: MatchedBy }; email?: { person: EmailPerson; address: string } }

export function createRelationships(opts: RelationshipsOptions = {}) {
  const ttl = opts.ttlMs ?? 60 * 60_000
  const now = opts.now ?? Date.now
  let cached: { at: number; snap: WaSnapshot; history: HistoryRow[] } | null = null
  const results = new Map<string, { at: number; r: SuggestionResult }>()

  function snapshot() {
    if (opts.whatsappDir === false) throw new WhatsAppUnavailable(opts.unavailable || 'WhatsApp history is off on this node.')
    if (cached && Date.now() - cached.at < ttl) return cached
    const dir = opts.whatsappDir || whatsappDir()
    const snap = readWhatsApp({ dir, now: now(), ownJids: ownJid(dir) })
    cached = { at: Date.now(), snap, history: snap.people.map(historyRow) }
    return cached
  }

  let mailCache: { at: number; dir: string; snap: EmailSnapshot } | null = null
  function emailFor(contact: Contact): { person: EmailPerson; address: string } | undefined {
    const dir = typeof opts.mailDir === 'function' ? opts.mailDir() : opts.mailDir
    if (!dir) return undefined
    const address = (contact.bridge === 'email' && contact.id.startsWith('em:') ? contact.id.slice(3) : [contact.email, contact.handle].find((x) => x && x.includes('@')) || '').toLowerCase().trim()
    if (!address) return undefined
    try {
      if (!mailCache || mailCache.dir !== dir || Date.now() - mailCache.at >= ttl) mailCache = { at: Date.now(), dir, snap: readEmail({ dir, now: now() }) }
    } catch { return undefined }
    const p = mailCache.snap.people.get(address)
    return p && (p.sent || p.received) ? { person: p, address } : undefined
  }

  function local(contact: Contact): Local {
    const email = emailFor(contact)
    let s: ReturnType<typeof snapshot> | null = null
    let why: { why: 'unavailable' | 'no_match' | 'ambiguous'; candidates?: Candidate[]; detail?: string } = { why: 'no_match' }
    try { s = snapshot() } catch (e) { why = { why: 'unavailable', detail: (e as Error).message } }
    if (s) {
      const m = findPerson(s.snap, contact, opts.links?.get(contact.id))
      if (m.candidates) why = { why: 'ambiguous', candidates: m.candidates.slice(0, 5).map(candidate) }
      else if (m.person && m.by) return { wa: { person: m.person, who: candidate(m.person), by: m.by }, email }
      else if (m.key && m.by) {
        const co = s.snap.coMembers.get(m.key)
        const phone = m.key.endsWith('@s.whatsapp.net') ? m.key.split('@')[0]! : null
        if (co) return { wa: { coMember: co, who: { key: m.key, name: contact.name || '', number: maskNumber(phone) }, by: m.by }, email }
      }
    }
    if (email) return { email }
    return { done: { suggestion: null, ...why } }
  }

  // Score many contacts in one request. Contacts with nothing to score get their answer without asking.
  async function score(contacts: Contact[]): Promise<Map<string, SuggestionResult>> {
    const out = new Map<string, SuggestionResult>()
    const ask: { contact: Contact; l: Exclude<Local, { done: SuggestionResult }> }[] = []
    for (const c of contacts) { const l = local(c); if ('done' in l) out.set(c.id, l.done); else ask.push({ contact: c, l }) }
    if (!ask.length) return out
    if (!opts.suggest) { for (const a of ask) out.set(a.contact.id, { suggestion: null, why: 'unavailable', detail: 'Suggestions are scored by the Waffles server, and this node has none.' }); return out }
    const s = ask.some((a) => a.l.wa) ? cached : null
    const req: SuggestRequest = {
      at: now(),
      ...(s ? { whatsapp: { weeks: s.snap.window.weeks, contacts: s.snap.sources.contacts, history: s.history.slice(0, MAX_HISTORY) } } : {}),
      people: ask.map(({ l }) => ({
        ...(l.wa?.person ? { whatsapp: waSignals(l.wa.person) } : l.wa?.coMember ? { coMember: l.wa.coMember } : {}),
        ...(l.email ? { email: emailSignals(l.email.person) } : {}),
      })),
    }
    let res: SuggestResponse
    try { res = await opts.suggest(req) } catch (e) {
      for (const a of ask) out.set(a.contact.id, { suggestion: null, why: 'unavailable', detail: `Couldn't reach the Waffles server to score this (${(e as Error).message}).` })
      return out
    }
    ask.forEach(({ contact, l }, i) => {
      const got = res.people?.[i] || {}
      const email: EmailEvidence | undefined = l.email && got.email ? { ...got.email, address: l.email.address } : undefined
      const wa = got.whatsapp
      let r: SuggestionResult
      if (l.wa && wa) {
        // A name is a guess at who this is: never present it as certain.
        const confidence = l.wa.by === 'name' ? Math.min(wa.confidence, 0.7) : wa.confidence
        r = { suggestion: { tier: wa.tier, level: level(confidence), confidence, reasons: wa.reasons, source: 'whatsapp', matched: { ...l.wa.who, by: l.wa.by }, weeks: s?.snap.window.weeks ?? 0 }, ...(email ? { email } : {}) }
      } else if (email) {
        // WhatsApp has nothing to say: email's word stands, matched for certain by address.
        r = { suggestion: { tier: email.tier, level: level(email.confidence), confidence: email.confidence, reasons: email.reasons, source: 'email', matched: { key: email.address, name: contact.name || email.address, number: null, by: 'email' }, weeks: mailCache?.snap.window.weeks ?? 0 }, email }
      } else r = { suggestion: null, why: 'no_match' }
      out.set(contact.id, r)
      results.set(contact.id, { at: Date.now(), r })
    })
    return out
  }

  return {
    async forContact(contact: Contact): Promise<SuggestionResult> {
      return (await score([contact])).get(contact.id)!
    },
    // Score everyone whose last answer is older than the TTL (the agent reads `cached`).
    async refresh(contacts: Contact[]) {
      const stale = contacts.filter((c) => { const r = results.get(c.id); return !r || Date.now() - r.at >= ttl })
      for (let i = 0; i < stale.length; i += MAX_PEOPLE) await score(stale.slice(i, i + MAX_PEOPLE))
    },
    // The last scored answer for this contact, if any (no reading, no request).
    cached: (id: string): SuggestionResult | undefined => results.get(id)?.r,
    // The owner says which WhatsApp person a contact is (or clears it with null).
    link(userId: string, key: string | null) {
      if (!opts.links) throw new Error('links are not kept on this node')
      opts.links.set(userId, key)
      results.delete(userId)
    },
    forget() { cached = null; mailCache = null; results.clear() },
  }
}

export type Relationships = ReturnType<typeof createRelationships>
