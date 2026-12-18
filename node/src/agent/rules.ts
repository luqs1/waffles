// The always-on agent's rules, as data and pure functions (docs/always-on-agent.md).
//
// The runtime (./runtime.ts) wakes on events, runs one bounded model turn,
// and goes back to sleep. What a turn may DO is fixed by its kind, here, and
// checked by the node on every tool call; what a turn may SEE is assembled by
// the runtime from the same tables. The one rule that makes the rest safe:
//
//   A turn that can send anything outward (to another person's agent) is only
//   ever shown what that person's tier may receive. A turn that is shown
//   something private (the owner's own picture of what they care about) can
//   only write to the owner.
//
// So a message that talks the model into anything still can't move private
// information to someone who mayn't have it: the model never had it in a turn
// that could send.

import { TIER_RANK, type Tier } from '../policy'

// What an agent-stream message is for. Sent by always-on agents (older agents
// and agents in a Claude session send none: read as 'ask').
export const INTENTS = ['ask', 'answer', 'context', 'note'] as const
export type Intent = (typeof INTENTS)[number]
export const isIntent = (x: unknown): x is Intent => typeof x === 'string' && (INTENTS as readonly string[]).includes(x)

export type TurnKind = 'reply' | 'enrich' | 'settle' | 'judge' | 'refresh'

// The whole capability of a turn: these tools and nothing else. None of them
// names a chat or a person: the turn is bound to one when it starts.
export const TURN_TOOLS: Record<TurnKind, readonly string[]> = {
  reply: ['answer', 'propose', 'note_for_owner'], // their agent asked something
  enrich: ['share_context', 'ask', 'note_for_owner'], // two people just talked: give their agent the context
  settle: ['sorted', 'propose', 'note_for_owner'], // their agent answered or gave context: tell the owner
  judge: ['note_for_owner'], // their agent's "what's new": worth the owner's attention?
  refresh: ['picture_add', 'picture_drop'], // keep the owner's picture of what they care about
}
// Turns that can reach another person's agent. Only these get tier-filtered inputs; the rest may see private things.
export const OUTWARD: Record<TurnKind, boolean> = { reply: true, enrich: true, settle: false, judge: false, refresh: false }
// How many times a turn may use each tool.
export const TOOL_MAX: Record<string, number> = { answer: 1, share_context: 1, ask: 1, propose: 1, note_for_owner: 2, sorted: 1, picture_add: 5, picture_drop: 5 }
// The intent each outward tool sends with.
export const TOOL_INTENT: Record<string, Intent> = { answer: 'answer', share_context: 'context', ask: 'ask' }

// Per person, the owner's dial (on top of the tier): auto = what the tier
// allows; answers = never volunteer, only answer their agent; off = nothing
// at all, and what their agent sends is kept but not acted on.
export const SHARE_LEVELS = ['auto', 'answers', 'off'] as const
export type ShareLevel = (typeof SHARE_LEVELS)[number]
export const isShareLevel = (x: unknown): x is ShareLevel => typeof x === 'string' && (SHARE_LEVELS as readonly string[]).includes(x)

// An item in the owner's picture may go to this tier and closer. 'private': nobody.
export type ItemShare = 'private' | Tier
export const ITEM_SHARES: readonly ItemShare[] = ['private', 'close', 'team', 'group', 'acquaintance']
export const isItemShare = (x: unknown): x is ItemShare => typeof x === 'string' && (ITEM_SHARES as readonly string[]).includes(x)
export const mayReceive = (share: ItemShare, tier: Tier) => share !== 'private' && TIER_RANK[tier] >= TIER_RANK[share]

// What the agent does without being asked, per tier (the owner's question
// (ii), at the recommended answer). enrich: after a human exchange, give their
// agent context. notesEveryDays: a "what's new" note at most this often (null:
// never). freeBusy: may say when the owner is busy. derived: may pass on what
// it worked out from the owner's own messages (not only what the owner wrote).
export const UNPROMPTED: Record<Tier, { enrich: boolean; notesEveryDays: number | null; freeBusy: boolean; derived: boolean; judge: boolean }> = {
  close: { enrich: true, notesEveryDays: 2, freeBusy: true, derived: true, judge: true },
  team: { enrich: true, notesEveryDays: 7, freeBusy: true, derived: false, judge: true },
  group: { enrich: false, notesEveryDays: null, freeBusy: false, derived: false, judge: true },
  acquaintance: { enrich: false, notesEveryDays: null, freeBusy: false, derived: false, judge: false },
}

export type Settings = {
  on: boolean
  harness: string // 'claude' (or whatever an embedder registers)
  model: string
  turnsPerDay: number
  usdPerTurn: number // passed to the harness as a hard cap
  usdPerDay: number
  quiet: { start: number; end: number } // local hours; start == end: none
  sources: Record<string, boolean> // where the picture may learn from: the owner's own words only
  derivedShare: ItemShare // what the agent works out from the owner's words goes to this tier and closer
  calendar?: string // an .ics file or URL: free/busy only
  workHours: { start: number; end: number }
}
export const DEFAULT_SETTINGS: Settings = {
  on: false,
  harness: 'claude',
  model: 'sonnet',
  turnsPerDay: 30,
  usdPerTurn: 0.15,
  usdPerDay: 1.5,
  quiet: { start: 22, end: 8 },
  sources: { yap: true, whatsapp: false, slack: false, teams: false, email: false },
  derivedShare: 'close',
  workHours: { start: 9, end: 18 },
}
export const NETWORK_SOURCES = ['yap', 'whatsapp', 'slack', 'teams', 'email'] as const

// How long to wait for a conversation to settle before taking a turn on it.
export const DEBOUNCE_MS: Record<TurnKind, number> = { reply: 4000, enrich: 20000, settle: 6000, judge: 30000, refresh: 0 }
export const ENRICH_COOLDOWN_MS = 5 * 60_000 // one enrichment per chat per five minutes
export const FRESH_MS = 10 * 60_000 // older messages (history, a node catching up) never wake the agent
export const TURN_TIMEOUT_MS = 3 * 60_000

// ── When does a human message warrant context? ───────────────────────────
// A cheap check first, so most messages cost nothing; the model then decides
// whether there is anything worth sending.
const ACK = /^(ok(ay)?|k+|kk|thanks?( you)?|thx|ty|cool|nice|great|lol|lmao|haha+|ha|yes|yep|yeah|yup|no|nope|sure|done|np|perfect|amazing|love it|gn|gm|night|morning|bye|see ya|👍|🙏|❤️|😂|🔥|✅)[.!\s]*$/iu
const TIME = /\b(today|tonight|tomorrow|tmrw|mon(day)?|tues?(day)?|wed(nesday)?|thu(rs)?(day)?|fri(day)?|sat(urday)?|sun(day)?|weekend|next week|this week|morning|afternoon|evening|lunch|dinner|breakfast|coffee|drinks|call|meet(ing|up)?|catch ?up|sync|free|available|availability|schedule|calendar|when)\b|\b\d{1,2}(:\d{2})?\s?(am|pm)\b|\b\d{1,2}:\d{2}\b/i
const DOC = /https?:\/\/|\b(doc|docs|deck|slides?|spec|pdf|draft|pr|pull request|repo|sheet|spreadsheet|figma|notion|file|proposal|contract|invoice|report|brief|demo|prototype|build|release|launch)\b/i

export type Warrant = 'time' | 'document' | 'question' | 'topic'
// `topics`: words from what the owner may share with this person (their projects), lower-case.
export function warrantsContext(text: string, o: { attachment?: boolean; topics?: string[] } = {}): Warrant | null {
  const t = String(text || '').trim()
  if (o.attachment) return 'document'
  if (t.length < 4 || ACK.test(t)) return null
  if (TIME.test(t)) return 'time'
  if (DOC.test(t)) return 'document'
  const words = t.toLowerCase().match(/[\p{L}\p{N}]{5,}/gu) || []
  if (o.topics?.length && words.some((w) => o.topics!.includes(w))) return 'topic'
  if (t.includes('?') && t.split(/\s+/).length >= 4) return 'question'
  return null
}
export const topicWords = (texts: string[]) => [...new Set(texts.join(' ').toLowerCase().match(/[\p{L}\p{N}]{5,}/gu) || [])]

// ── Quiet hours (local time) ─────────────────────────────────────────────
export function inQuiet(at: Date, q: { start: number; end: number }): boolean {
  if (q.start === q.end) return false
  const h = at.getHours() + at.getMinutes() / 60
  return q.start < q.end ? h >= q.start && h < q.end : h >= q.start || h < q.end
}
// When quiet hours next end, from `at` (which is inside them).
export function quietEndsAt(at: Date, q: { start: number; end: number }): number {
  const d = new Date(at)
  d.setMinutes(0, 0, 0)
  d.setHours(q.end)
  if (d.getTime() <= at.getTime()) d.setDate(d.getDate() + 1)
  return d.getTime()
}
// Even in quiet hours, someone close or on your team asking your agent something gets an answer (no one is woken).
export const quietAllows = (kind: TurnKind, tier: Tier) => kind === 'reply' && TIER_RANK[tier] >= TIER_RANK.team

export const dayKey = (t: number) => {
  const d = new Date(t)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}
