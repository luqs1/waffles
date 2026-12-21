// The decision step in the node's agent path (agent/runtime.ts).
//
// Off by default (Settings.contextSharing = 'off'): nothing changes. When on,
// every outward agent-stream message the always-on agent writes (`answer`,
// `share_context`) is decided before it goes out:
//
//   share    it goes, through the tier gate as before (policy-gate.ts still applies)
//   ask      it doesn't go; the turn is told to `propose` it to the owner instead
//   nothing  it doesn't go; the owner's digest says what was held and why
//
// 'rules' judges with keywords; 'model' asks a System One decision model at
// `contextSharingModel` our rules as narrow yes/no questions (model.ts
// GATE_RULES + EXPECTED_RULE), with the tier and pair memory as context: a
// local Laya (http://127.0.0.1:<port>) or Jev (https://api.typesafe.ai, key in
// TYPESAFE_API_KEY). Falls back to keywords when the model is down. The judgement only picks a category: the tier ceiling and
// pair memory are applied here, in code, so a model can't share past the tier.
//
// What leaves this module: the decision, the category and short reasons, for
// the owner's log. Never text, never pair memory: nothing here is sent to the
// server or the other side.

import type { Tier } from '../policy'
import type { Json, openStore } from '../store'
import { topicWords } from '../agent/rules'
import { decide, keywordJudge } from './decide'
import { explain, pairMemoryStore, type Contact, type PairMemory } from './memory'
import { systemOneRulesJudge, withFallback } from './model'
import { isCategory, type Category, type DecisionOut, type Judge, type Outcome } from './types'

type Store = ReturnType<typeof openStore>
export const CONTEXT_SHARING_MODES = ['off', 'rules', 'model'] as const
export type ContextSharingMode = (typeof CONTEXT_SHARING_MODES)[number]
export const isContextSharingMode = (x: unknown): x is ContextSharingMode => typeof x === 'string' && (CONTEXT_SHARING_MODES as readonly string[]).includes(x)

const REBUILD_MS = 60 * 60_000
const dmIdOf = (a: string, b: string) => `dm:${[a, b].sort().join(',')}`
export const JEV_ORIGIN = 'https://api.typesafe.ai'
export const isJev = (url: string) => { try { return new URL(url).origin === JEV_ORIGIN } catch { return false } }

// What the judge reads about the people: the tier and what pair memory knows, in words. No text from other chats.
export function relationshipContext(members: { tier: Tier; memory: PairMemory }[], now: number): Record<string, unknown> {
  const one = (m: { tier: Tier; memory: PairMemory }) => ({
    tier: m.tier,
    weeks_both_wrote: m.memory.twoWayWeeks,
    ...(m.memory.typicalGapDays != null ? { usual_days_between_conversations: m.memory.typicalGapDays } : {}),
    ...(m.memory.lastTwoWay != null ? { days_since_last_conversation: Math.round((now - m.memory.lastTwoWay) / 86_400_000) } : {}),
    status: m.memory.status || (m.memory.stale ? 'gone quiet' : 'active'),
  })
  return members.length === 1 ? { recipient_relationship: one(members[0]) } : { group_members: members.map(one) }
}

export function contextGate(o: {
  store: Store
  me: () => string
  now: () => number
  mode: () => { mode: ContextSharingMode; model?: string }
  nameOf: (id: string) => string
  log: (row: Json) => void
}) {
  const pm = pairMemoryStore(o.store)
  const judges = new Map<string, Judge>()
  const judgeFor = (): Judge => {
    const m = o.mode()
    if (m.mode !== 'model' || !m.model) return keywordJudge
    const jev = isJev(m.model)
    if (!judges.has(m.model)) judges.set(m.model, withFallback(systemOneRulesJudge({ url: m.model, model: jev ? 'jev-latest' : 'english', key: jev ? process.env.TYPESAFE_API_KEY : undefined, expected: true, timeoutMs: jev ? 2000 : 800 }), keywordJudge, (e) => o.log({ kind: 'context_judge_down', why: String((e as Error).message).slice(0, 120) })))
    return judges.get(m.model)!
  }

  // Who wrote when in the Waffles DM, and topic words: from the node's own store, never sent anywhere.
  const contactsWith = (userId: string): Contact[] =>
    o.store.messages(dmIdOf(o.me(), userId), 2000).filter((m: Json) => m.author !== 'agent').map((m: Json) => ({ ts: Number(m.ts), mine: m.from === o.me(), topics: topicWords([String(m.text || '')]) }))
  const memoryFor = (userId: string): PairMemory => {
    const m = pm.get(userId)
    if (m && o.now() - m.builtAt < REBUILD_MS) return m
    return pm.rebuild(userId, contactsWith(userId), o.now())
  }

  async function check(x: { members: { userId: string; tier: Tier }[]; tool: 'answer' | 'share_context'; body: string; request?: string }): Promise<DecisionOut | null> {
    const mode = o.mode()
    if (mode.mode === 'off') return null
    const members = x.members.map((m) => ({ tier: m.tier, memory: memoryFor(m.userId) }))
    const volunteering = x.tool === 'share_context'
    // The item's topic, if it is one the pair talks about (a DM; in a group each member's memory is checked).
    const words = topicWords([x.body])
    const topic = volunteering ? words.find((w) => members.every((m) => m.memory.topics.includes(w))) : undefined
    const from = x.members.length === 1 ? o.nameOf(x.members[0].userId) : 'a group'
    const modelMode = mode.mode === 'model' && !!mode.model
    const context = modelMode ? relationshipContext(members, o.now()) : undefined
    const out = await decide({ members, request: x.request, item: x.body, volunteering, topic, from, context }, judgeFor(), { flowJudge: modelMode })
    o.log({ kind: 'context_decision', tool: x.tool, them: x.members.map((m) => m.userId), decision: out.decision, category: out.category, ceiling: out.ceiling, judge: out.judge, ms: Math.round(out.ms), reasons: out.reasons, ...(out.offer ? { offer: out.offer } : {}) })
    return out
  }

  // A suggestion the agent made about this person: remember its category, so the owner's answer teaches pair memory.
  // `category`: what the decision said it was, when the proposal follows an "ask the owner".
  async function remember(assistId: string, them: string | null, text: string, category?: Category) {
    if (o.mode().mode === 'off' || !them) return
    const c = category || (await judgeFor().judge({ item: text, from: o.nameOf(them), volunteering: true })).category
    o.store.set(`cs:proposal:${assistId}`, JSON.stringify({ them, category: c }))
  }
  function outcome(assistId: string, result: Outcome) {
    const raw = o.store.get(`cs:proposal:${assistId}`)
    if (!raw) return null
    let p: { them?: string; category?: unknown } = {}
    try { p = JSON.parse(raw) } catch {}
    if (!p.them || !isCategory(p.category)) return null
    o.store.set(`cs:proposal:${assistId}`, '')
    const m = pm.record(p.them, p.category as Category, result, o.now())
    o.log({ kind: 'context_feedback', them: p.them, category: p.category, outcome: result })
    return m
  }

  return {
    check, remember, outcome, memoryFor,
    // What the owner sees and corrects (waffles agent learned <name>).
    learned: (userId: string) => ({ user: userId, name: o.nameOf(userId), lines: explain(memoryFor(userId), o.nameOf(userId), o.now()), memory: memoryFor(userId) }),
    correct: pm.correct,
    forget: pm.forgetAll,
  }
}
export type ContextGate = ReturnType<typeof contextGate>
