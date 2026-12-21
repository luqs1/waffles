// What the always-on agent keeps, in the node's own SQLite file (node.db),
// on this computer only:
//
//   agent_items   the owner's picture: what they care about right now, and
//                 how widely each item may be shared (rules.ts ItemShare)
//   agent_digest  things the agent thinks the owner should see, when they look
//   agent_log     one row per turn (and per thing done without a model)
//   kv            settings, today's spend, per-person dials, last note times

import { randomUUID } from 'node:crypto'
import type { Json, openStore } from '../store'
import { redactSecrets } from '../redact'
import { DEFAULT_SETTINGS, dayKey, isItemShare, type ItemShare, type Settings } from './rules'

type Store = ReturnType<typeof openStore>

export type PictureItem = {
  id: string
  text: string
  kind: 'working_on' | 'looking_for' | 'news' | 'interest' | 'availability'
  share: ItemShare
  source: 'owner' | 'derived' // the owner wrote it, or the agent worked it out from the owner's own words
  created: number
  updated: number
  expires?: number
}
export type DigestItem = {
  id: string
  at: number
  kind: 'interesting' | 'sorted' | 'note' | 'held'
  from?: string // their user id
  fromName?: string
  chatId?: string
  msgId?: string
  text: string
  why?: string
  seen: boolean
}
export type Usage = { turns: number; usd: number; inputTokens: number; outputTokens: number }

const KINDS = ['working_on', 'looking_for', 'news', 'interest', 'availability'] as const
export const isItemKind = (x: unknown): x is PictureItem['kind'] => typeof x === 'string' && (KINDS as readonly string[]).includes(x)

export function agentState(store: Store) {
  store.db.exec(`
create table if not exists agent_items (id text primary key, updated integer not null, json text not null);
create table if not exists agent_digest (id text primary key, at integer not null, json text not null);
create index if not exists agent_digest_at on agent_digest (at);
create table if not exists agent_log (id integer primary key autoincrement, at integer not null, json text not null);
`)
  const parse = <T>(rows: { json: string }[]) => rows.map((r) => JSON.parse(r.json) as T)

  // Only what the owner chose is stored (v2), so a better default reaches
  // everyone who never picked. Settings saved before v2 held every field,
  // defaults and all: those old defaults (quiet 22-8, sonnet, harness
  // "claude", the dollar caps) are read as "never picked".
  const saved = (): Partial<Settings> & { v?: number } => {
    let raw: any = {}
    try { raw = JSON.parse(store.get('agent:settings') || '{}') || {} } catch {}
    if (raw.v === 2) return raw
    return migrateSettings(raw)
  }
  const settings = (): Settings => {
    const s = saved()
    return {
      ...DEFAULT_SETTINGS, ...s,
      models: { ...DEFAULT_SETTINGS.models, ...(s.models || {}) },
      quiet: { ...DEFAULT_SETTINGS.quiet, ...(s.quiet || {}) },
      sources: { ...DEFAULT_SETTINGS.sources, ...(s.sources || {}) },
      workHours: { ...DEFAULT_SETTINGS.workHours, ...(s.workHours || {}) },
    }
  }
  const saveSettings = (patch: Partial<Settings>) => {
    const next: any = { ...saved(), ...patch, v: 2 }
    for (const k of Object.keys(next)) if (next[k] === undefined) delete next[k]
    store.set('agent:settings', JSON.stringify(next))
    return settings()
  }
  // What the owner chose themselves (for "you changed this" in waffles_settings).
  const chosen = () => { const { v: _v, ...s } = saved(); return s }

  // ── the picture ──
  const items = (now = Date.now()): PictureItem[] =>
    parse<PictureItem>(store.db.query<{ json: string }, []>('select json from agent_items order by updated desc').all()).filter((i) => !i.expires || i.expires > now)
  const item = (id: string): PictureItem | undefined => parse<PictureItem>(store.db.query<{ json: string }, [string]>('select json from agent_items where id = ?').all(id))[0]
  const putItem = (i: PictureItem) => { store.db.query('insert into agent_items (id, updated, json) values (?, ?, ?) on conflict(id) do update set updated = excluded.updated, json = excluded.json').run(i.id, i.updated, JSON.stringify(i)); return i }
  const addItem = (p: { text: string; kind?: unknown; share?: unknown; source: PictureItem['source']; expires?: number }, now = Date.now()) => {
    const text = redactSecrets(String(p.text || '').trim().slice(0, 200))
    if (!text) throw new Error('empty')
    const same = items(now).find((i) => i.text.toLowerCase() === text.toLowerCase())
    if (same) return same
    return putItem({ id: `p_${randomUUID().slice(0, 8)}`, text, kind: isItemKind(p.kind) ? p.kind : 'working_on', share: isItemShare(p.share) ? p.share : p.source === 'owner' ? 'team' : settings().derivedShare, source: p.source, created: now, updated: now, ...(p.expires ? { expires: p.expires } : {}) })
  }
  const dropItem = (id: string) => store.db.query('delete from agent_items where id = ?').run(id).changes > 0

  // ── the digest ──
  // Unseen ones are picked in the query, so a run of newer, already seen lines can't hide them.
  const digest = (o: { all?: boolean; limit?: number } = {}): DigestItem[] =>
    parse<DigestItem>(store.db.query<{ json: string }, [number]>(`select json from agent_digest ${o.all ? '' : "where json_extract(json, '$.seen') = 0 "}order by at desc limit ?`).all(o.limit ?? 200))
  const addDigest = (d: Omit<DigestItem, 'id' | 'seen'>) => {
    // The same words from the same person twice is once.
    const dup = digest({ limit: 50 }).find((x) => x.from === d.from && x.text === d.text)
    if (dup) return dup
    // No token-shaped string is kept, whoever wrote it (../redact.ts).
    const row: DigestItem = { ...d, text: redactSecrets(d.text), ...(d.why !== undefined ? { why: redactSecrets(d.why) } : {}), ...(d.fromName !== undefined ? { fromName: redactSecrets(d.fromName) } : {}), id: `d_${randomUUID().slice(0, 8)}`, seen: false }
    store.db.query('insert into agent_digest (id, at, json) values (?, ?, ?)').run(row.id, row.at, JSON.stringify(row))
    return row
  }
  const markSeen = (id?: string) => {
    for (const d of digest()) if (!id || d.id === id) store.db.query('update agent_digest set json = ? where id = ?').run(JSON.stringify({ ...d, seen: true }), d.id)
  }
  const digestFrom = (userId: string) => digest({ all: true }).filter((d) => d.from === userId)
  const dropDigest = (match: (d: DigestItem) => boolean) => { for (const d of digest({ all: true })) if (match(d)) store.db.query('delete from agent_digest where id = ?').run(d.id) }

  // ── the log ──
  const log = (row: Json, at = Date.now()) => { store.db.query('insert into agent_log (at, json) values (?, ?)').run(at, redactSecrets(JSON.stringify({ at, ...row }))) }
  const logRows = (limit = 50): Json[] => parse<Json>(store.db.query<{ json: string }, [number]>('select json from agent_log order by id desc limit ?').all(limit))

  // ── spend, per local day ──
  const usage = (now = Date.now()): Usage => {
    try { return { turns: 0, usd: 0, inputTokens: 0, outputTokens: 0, ...JSON.parse(store.get(`agent:day:${dayKey(now)}`) || '{}') } } catch { return { turns: 0, usd: 0, inputTokens: 0, outputTokens: 0 } }
  }
  const spend = (u: { usd: number; inputTokens: number; outputTokens: number }, now = Date.now()) => {
    const d = usage(now)
    const next = { turns: d.turns + 1, usd: +(d.usd + u.usd).toFixed(6), inputTokens: d.inputTokens + u.inputTokens, outputTokens: d.outputTokens + u.outputTokens }
    store.set(`agent:day:${dayKey(now)}`, JSON.stringify(next))
    return next
  }

  return { settings, saveSettings, chosen, items, item, putItem, addItem, dropItem, digest, addDigest, markSeen, digestFrom, dropDigest, log, logRows, usage, spend }
}
export type AgentState = ReturnType<typeof agentState>

// Settings saved before v2: every field was written, defaults included.
export function migrateSettings(raw: any): Partial<Settings> & { v: 2 } {
  const out: any = { v: 2 }
  if (typeof raw.on === 'boolean') out.on = raw.on
  if (typeof raw.harness === 'string' && raw.harness !== 'claude') out.harness = raw.harness // 'claude' was the only choice: now 'auto'
  if (typeof raw.model === 'string' && raw.model && raw.model !== 'sonnet') out.models = { claude: raw.model }
  if (typeof raw.turnsPerDay === 'number' && raw.turnsPerDay !== 30) out.turnsPerDay = raw.turnsPerDay
  if (typeof raw.usdPerDay === 'number' && raw.usdPerDay !== 1.5) out.apiUsdPerDay = raw.usdPerDay
  if (typeof raw.usdPerTurn === 'number' && raw.usdPerTurn !== 0.15) out.apiUsdPerTurn = raw.usdPerTurn
  if (raw.quiet && !(raw.quiet.start === 22 && raw.quiet.end === 8)) out.quiet = raw.quiet
  for (const k of ['sources', 'derivedShare', 'calendar', 'workHours'] as const) if (raw[k] !== undefined) out[k] = raw[k]
  return out
}
