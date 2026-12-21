// Pair memory: what the owner's desktop keeps about how they and one other
// person interact. Lives in node.db on the owner's computer only. Nothing in
// it is message text: counts, dates, topic words, and the owner's own answers
// to suggestions. It is never sent to the server or to the other person's
// agent (docs/context-sharing.md, "what reaches the server").
//
// Built from two things:
//   1. local history: when each side wrote (both directions), and topic words
//      that came up at least twice in the last 90 days;
//   2. the owner's answers to suggestions their agent made about this person:
//      approved, edited, refused, per category.
//
// Staleness is the part tiers can't express. Tiers are never lowered
// automatically (policy.ts), so a partnership that ended keeps its `team`
// tier. The rule here is from Navarro et al., "Temporal patterns behind the
// strength of persistent ties" (EPJ Data Science 2017): a tie whose silence
// runs past ~8.33x its own typical gap between contacts has under a 50%
// chance of persisting. A daily chat silent for three weeks is stale; a
// fortnightly one is not.

import type { openStore } from '../store'
import { CATEGORIES, OUTCOMES, type Category, type Outcome } from './types'

type Store = ReturnType<typeof openStore>
const DAY = 86_400_000

export type Contact = { ts: number; mine: boolean; topics?: string[] }

export type PairMemory = {
  userId: string
  twoWayWeeks: number // weeks in which both sides wrote
  lastTwoWay: number | null // the last day both sides wrote (ms)
  typicalGapDays: number | null // median days between two-way days
  silentDays: number | null
  stale: boolean // inferred (see above), unless the owner set `status`
  status?: 'active' | 'ended' // the owner's word, which beats the inference
  topics: string[] // topic words the two talk about now (never text)
  feedback: Partial<Record<Category, Partial<Record<Outcome, number>>>>
  standing: Partial<Record<Category, 'share' | 'ask' | 'never'>> // the owner's explicit per-person choices
  builtAt: number
}

export const STALE_FACTOR = 8.33
export const STALE_FLOOR_DAYS = 21

const dayOf = (ts: number) => Math.floor(ts / DAY)
const median = (xs: number[]) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2 }

export function isStale(m: Pick<PairMemory, 'lastTwoWay' | 'typicalGapDays' | 'status'>, now: number): boolean {
  if (m.status) return m.status === 'ended'
  if (m.lastTwoWay == null) return true
  const silent = (now - m.lastTwoWay) / DAY
  return silent > Math.max(STALE_FACTOR * (m.typicalGapDays ?? 7), STALE_FLOOR_DAYS)
}

// From local history to the numbers kept. `prev` carries the owner's own
// answers and choices over a rebuild: history never overwrites them.
export function buildPairMemory(userId: string, contacts: Contact[], now: number, prev?: PairMemory): PairMemory {
  const inDays = new Set(contacts.filter((c) => !c.mine).map((c) => dayOf(c.ts)))
  const outDays = new Set(contacts.filter((c) => c.mine).map((c) => dayOf(c.ts)))
  const two = [...inDays].filter((d) => outDays.has(d)).sort((a, b) => a - b)
  const gaps = two.slice(1).map((d, i) => d - two[i])
  const weeks = new Set(two.map((d) => Math.floor((d + 3) / 7))).size
  const lastTwoWay = two.length ? two[two.length - 1] * DAY : null
  const typicalGapDays = median(gaps)
  const recent = contacts.filter((c) => now - c.ts <= 90 * DAY)
  const counts = new Map<string, number>()
  for (const c of recent) for (const t of new Set(c.topics || [])) counts.set(t, (counts.get(t) || 0) + 1)
  const base = { lastTwoWay, typicalGapDays, status: prev?.status }
  const stale = isStale(base, now)
  return {
    userId, twoWayWeeks: weeks, lastTwoWay, typicalGapDays,
    silentDays: lastTwoWay == null ? null : Math.floor((now - lastTwoWay) / DAY),
    stale,
    ...(prev?.status ? { status: prev.status } : {}),
    // A stale pair has no current topics: what they talked about then is not what they talk about now.
    topics: stale ? [] : [...counts].filter(([, n]) => n >= 2).map(([t]) => t).sort().slice(0, 40),
    feedback: prev?.feedback || {},
    standing: prev?.standing || {},
    builtAt: now,
  }
}

export function withFeedback(m: PairMemory, category: Category, outcome: Outcome): PairMemory {
  const f = { ...(m.feedback[category] || {}) }
  f[outcome] = (f[outcome] || 0) + 1
  return { ...m, feedback: { ...m.feedback, [category]: f } }
}

export const emptyMemory = (userId: string, now: number): PairMemory => buildPairMemory(userId, [], now)

// What the owner sees about one person, in words ("what your agent has learned").
export function explain(m: PairMemory, name: string, now: number): string[] {
  const out: string[] = []
  if (m.status === 'ended') out.push(`You marked things with ${name} as ended: your agent asks before sharing anything but public information.`)
  else if (m.stale) out.push(m.lastTwoWay == null ? `You and ${name} haven't both written yet: your agent asks before sharing.` : `Quiet since ${new Date(m.lastTwoWay).toISOString().slice(0, 10)} (${m.silentDays} days; you usually talk every ${m.typicalGapDays ?? '?'} days): your agent asks before sharing.`)
  if (m.topics.length) out.push(`You talk about: ${m.topics.slice(0, 8).join(', ')}.`)
  for (const c of CATEGORIES) {
    const f = m.feedback[c]
    if (!f) continue
    const bits = OUTCOMES.filter((o) => f[o]).map((o) => `${o} ${f[o]}`)
    out.push(`${c}: you ${bits.join(', ')} suggestion${Object.values(f).reduce((a, b) => a + (b || 0), 0) === 1 ? '' : 's'}.`)
  }
  for (const [c, v] of Object.entries(m.standing)) out.push(`${c}: you chose "${v}".`)
  void now
  return out
}

// ── storage: node.db, table pair_memory ─────────────────────────────────
export function pairMemoryStore(store: Store) {
  store.db.exec('create table if not exists pair_memory (user_id text primary key, updated integer not null, json text not null)')
  const get = (userId: string): PairMemory | null => {
    const r = store.db.query<{ json: string }, [string]>('select json from pair_memory where user_id = ?').get(userId)
    return r ? (JSON.parse(r.json) as PairMemory) : null
  }
  const put = (m: PairMemory) => { store.db.query('insert into pair_memory (user_id, updated, json) values (?, ?, ?) on conflict(user_id) do update set updated = excluded.updated, json = excluded.json').run(m.userId, m.builtAt, JSON.stringify(m)); return m }
  const all = (): PairMemory[] => store.db.query<{ json: string }, []>('select json from pair_memory order by updated desc').all().map((r) => JSON.parse(r.json))
  const rebuild = (userId: string, contacts: Contact[], now: number) => put(buildPairMemory(userId, contacts, now, get(userId) || undefined))
  const record = (userId: string, category: Category, outcome: Outcome, now: number) => put({ ...withFeedback(get(userId) || emptyMemory(userId, now), category, outcome), builtAt: now })
  // The owner corrects what was learned: set or clear a status, a standing choice, or forget a category's answers.
  const correct = (userId: string, now: number, c: { status?: 'active' | 'ended' | null; standing?: { category: Category; value: 'share' | 'ask' | 'never' | null }; forget?: Category }) => {
    const m: PairMemory = { ...(get(userId) || emptyMemory(userId, now)) }
    if (c.status !== undefined) { if (c.status) m.status = c.status; else delete m.status; m.stale = isStale(m, now) }
    if (c.standing) { const s = { ...m.standing }; if (c.standing.value) s[c.standing.category] = c.standing.value; else delete s[c.standing.category]; m.standing = s }
    if (c.forget) { const f = { ...m.feedback }; delete f[c.forget]; m.feedback = f }
    return put({ ...m, builtAt: now })
  }
  const forgetAll = (userId: string) => store.db.query('delete from pair_memory where user_id = ?').run(userId).changes > 0
  return { get, put, all, rebuild, record, correct, forgetAll }
}
export type PairMemoryStore = ReturnType<typeof pairMemoryStore>
