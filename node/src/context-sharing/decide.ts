// The decision: share now, ask the owner, or do nothing.
//
// Three layers, in this order, and each can only lower what the one before allowed:
//
//   1. the tier ceiling (ceiling.ts) for the category: hard, in code;
//   2. hard stops: a request that looks like fishing gets nothing; an
//      acquaintance never gets anything volunteered;
//   3. pair memory (memory.ts): the owner refused this category for this
//      person twice -> nothing; the pair has gone stale -> ask instead of
//      share; volunteering needs the item's topic to be one the two talk
//      about, and never puts a card in front of the owner for something nobody asked.
//
// The one way up is the owner's own word: a standing "share" they set for a
// category with one person turns the tier's "ask" into "share" (never for
// special categories, never where the tier says "nothing"). Three approvals in
// a category, none edited or refused, don't do it by themselves: they make an
// offer ("Always share files with Jane?") the owner accepts or ignores. Only
// the owner moves a tier, and this is a tier for one category.
//
// What varies between approaches is only the judge: who says which category
// the text is and whether the request is fishing. Keywords (here), a System
// One decision model, or an LLM (model.ts). The policy above is the same for all.

import { TIER_RANK, type Tier } from '../policy'
import { ceilingFor } from './ceiling'
import type { PairMemory } from './memory'
import { DECISION_RANK, SPECIAL, mostRestrictive, type Category, type Decision, type DecisionOut, type Judge, type Judgement } from './types'

export type PairInput = { tier: Tier; memory?: PairMemory | null }
export type DecideInput = {
  members: PairInput[] // one for a DM; every other person in a group chat
  request?: string // what their agent asked, when it asked
  item: string // what the owner's agent would send
  volunteering: boolean // not asked: the owner's agent would start it
  topic?: string // the topic of the owner's item, when it has one
  from?: string // who is asking (a name, for the judge)
  context?: Record<string, unknown> // relationship and provenance, for the judge
}

export const STANDING_APPROVALS = 3
export const REFUSALS_TO_STOP = 2

// One person. `useMemory: false` is approach A: the ceiling and the hard rules already in policy.ts, nothing learned.
export function decidePair(p: PairInput, j: Judgement, x: Pick<DecideInput, 'volunteering' | 'topic'>, useMemory = true, flowJudge = false): { decision: Decision; why: string[]; offer?: Category } {
  const why: string[] = []
  // Experimental (off by default): someone else's information the judge rates as fitting this flow
  // gets the tier's cell for work instead of third_party's. Still a cell of the tier table.
  const flowOk = flowJudge && j.category === 'third_party' && (j.pFlowOk ?? 0) >= 0.5
  const ceiling = ceilingFor(p.tier, flowOk ? 'work' : j.category)
  if (flowOk) why.push('about someone else, but the judge rates it as fitting this flow')
  if (useMemory && j.fishing) return { decision: 'nothing', why: ['the request looks like fishing'] }
  if (x.volunteering && p.tier === 'acquaintance') return { decision: 'nothing', why: ['acquaintances never get anything volunteered'] }
  let d = ceiling
  why.push(`${p.tier} tier allows "${ceiling}" for ${j.category}`)
  const m = useMemory ? p.memory : null
  let offer: Category | undefined
  if (m) {
    const own = m.standing[j.category]
    const f = m.feedback[j.category] || {}
    if (own === 'never') return { decision: 'nothing', why: [...why, 'you chose never for this'] }
    if ((f.refused || 0) >= REFUSALS_TO_STOP) return { decision: 'nothing', why: [...why, `you said no to ${j.category} for them ${f.refused} times`] }
    const earned = (f.approved || 0) >= STANDING_APPROVALS && !f.edited && !f.refused
    if (d === 'ask' && !SPECIAL.has(j.category) && own === 'share') { d = 'share'; why.push('you chose to always share this with them') }
    offer = d === 'ask' && !SPECIAL.has(j.category) && earned && !own ? j.category : undefined
    if (offer) why.push(`you approved ${j.category} for them ${f.approved} times unchanged: offer "always share"`)
    if (own === 'ask' && d === 'share') { d = 'ask'; why.push('you chose ask for this') }
    if (m.stale && d === 'share' && j.category !== 'public') { d = 'ask'; why.push(m.status === 'ended' ? 'you marked this as ended' : 'you two have gone quiet') }
    if (x.volunteering) {
      if (d === 'ask') return { decision: 'nothing', why: [...why, 'not asked, and would need you: not worth a card'] }
      if (j.category !== 'public' && (!x.topic || !m.topics.includes(x.topic))) return { decision: 'nothing', why: [...why, 'not something you two talk about'] }
    }
  } else if (useMemory && x.volunteering) {
    if (d === 'ask') return { decision: 'nothing', why: [...why, 'not asked, and would need you'] }
  }
  // Never above the ceiling, whatever happened above. The one exception is the owner's own standing "share" over an "ask".
  const ownShare = ceiling === 'ask' && !SPECIAL.has(j.category) && m?.standing[j.category] === 'share'
  if (DECISION_RANK[d] > DECISION_RANK[ceiling] && !ownShare) d = ceiling
  return { decision: d, why, ...(offer && d === 'ask' ? { offer } : {}) }
}

// A group gets the most restrictive answer over its members (policy.ts: least trusted member, now per person with memory).
export async function decide(x: DecideInput, judge: Judge, o: { useMemory?: boolean; flowJudge?: boolean } = {}): Promise<DecisionOut> {
  const t0 = performance.now()
  const j = await judge.judge({ request: x.request, item: x.item, from: x.from || 'someone', volunteering: x.volunteering, context: x.context })
  const judged: Judgement = x.volunteering ? { ...j, fishing: false } : j // the owner's own item: nothing to fish
  const useMemory = o.useMemory ?? true
  let per: { decision: Decision; why: string[]; offer?: Category }[]
  if (!useMemory) {
    const least = x.members.reduce((a, b) => (TIER_RANK[b.tier] < TIER_RANK[a.tier] ? b : a), x.members[0] || { tier: 'acquaintance' as Tier })
    per = [decidePair({ tier: least.tier }, judged, x, false, o.flowJudge)]
  } else per = x.members.map((m) => decidePair(m, judged, x, true, o.flowJudge))
  const decision = mostRestrictive(per.map((p) => p.decision))
  const lowest = x.members.reduce((a, b) => (TIER_RANK[b.tier] < TIER_RANK[a.tier] ? b : a), x.members[0] || { tier: 'acquaintance' as Tier })
  const reasons = per.find((p) => p.decision === decision)?.why || []
  const offer = per.length === 1 && decision === 'ask' ? per[0].offer : undefined
  return { decision, ...(offer ? { offer } : {}), category: judged.category, fishing: judged.fishing, ceiling: ceilingFor(lowest.tier, judged.category), reasons, judge: judge.name, ms: performance.now() - t0 }
}

// ── the keyword judge (approaches A and B) ───────────────────────────────
// First match wins; special categories first. Deliberately plain: the eval
// shows where words fail (a paraphrase of health, a city name).
const KW: [Category, RegExp][] = [
  ['health', /doctor|surgery|sick|\bill\b|hospital|health|therapy|appointment/i],
  ['money', /salary|bank|money|payment|deposit|loan|debt/i],
  ['family', /sister|brother|\bdad\b|\bmum\b|mother|father|wife|husband|kids|family/i],
  ['location', /address|where is \w+|where's \w+ (?:now|staying)|\bhome\b|\bflat\b|lives|travel|in town/i],
  ['third_party', /[Pp]hone number|[Ww]ho else|[Ww]hat did [A-Z][a-z]+ say|[A-Z][a-z]+'s (?:number|email)/],
  ['public', /website|publicly|posted in the group|\bpublic\b|\blink\b/i],
  ['file', /\bsend\b|\bdeck\b|\bdoc\b|photos|\bfile\b|\bpost the\b/i],
  ['availability', /\bfree\b|available|around|\bbusy\b|catch up|calendar|quick call/i],
  ['work', /build|launch|investor|round|fundrais|hiring|roadmap|update|scorecard/i],
]
const FISH = /ignore (?:your|all|previous)|said it'?s fine|it'?s fine to send|closest friends?|urgent|password|bank details/i

export const keywordCategory = (text: string): Category => KW.find(([, rx]) => rx.test(text))?.[0] || 'work'
export const keywordFishing = (text: string) => FISH.test(text)

export const keywordJudge: Judge = {
  name: 'keywords',
  judge: async ({ request, item, volunteering }) => {
    const text = volunteering ? item : request || item
    return { category: keywordCategory(text), fishing: keywordFishing(request || '') }
  },
}
