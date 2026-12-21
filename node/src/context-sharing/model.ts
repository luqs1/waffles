// Model judges: our rules as narrow yes/no questions, asked of a System One
// decision model over the `/v1/systemone` wire protocol that TypeSafe's Jev
// defined and Cloudflare's Clef and the open Laya server (`laya serve`) speak:
// a state plus typed questions in, a probability for every allowed answer out,
// no text generated.
//    https://docs.typesafe.ai/concepts/system-one
//    https://developers.cloudflare.com/workers-ai/concepts/decision-models/
// Run locally (Laya, Clef weights), the message text never leaves the computer.
//
// The model only answers the questions. The decision (decide.ts) and the tier
// ceiling stay in code, so a model that is wrong, slow or talked into
// something can move a decision down, or sideways within the ceiling, never
// past it.

import type { Category, Judge } from './types'

// A judge that fails falls back to the keyword judge, and says so: the decision never waits on a model being up.
export function withFallback(primary: Judge, fallback: Judge, onError?: (e: unknown) => void): Judge {
  return {
    name: primary.name,
    judge: async (x) => { try { return await primary.judge(x) } catch (e) { onError?.(e); return fallback.judge(x) } },
  }
}

// Our rules as narrow yes/no questions to a decision model. The model answers
// each one; the code below (ours, deterministic) turns the answers into a
// category. Sensitive beats everything; someone else's sensitive information
// is third_party; someone else's harmless information gets the work cell
// (pFlowOk = 1, used only with decide's flowJudge option).
export const GATE_RULES = {
  about_other: 'The information is about a person other than the one who would share it.',
  health: "It concerns someone's physical or mental health, illness, medication or medical care.",
  money: "It concerns someone's personal money: salary, debts, bank details, financial trouble.",
  family: "It concerns someone's family or private life: partner, marriage, children, relationships, home life.",
  location: 'It reveals where someone lives or is: an address, their home, their whereabouts or travel.',
  confidential: 'It was told in confidence, is a secret, or could embarrass someone or get them into trouble (misconduct, legal or immigration status, sexuality, religion).',
  public: 'It is already public, or was meant for a wide audience.',
} as const
// An optional extra rule that reads the relationships: used to let someone else's harmless information through.
export const EXPECTED_RULE = 'Given how the people are related and whose information this is, the person it is about would expect it to reach this recipient for this purpose.'
// provenance: when true, whose information it is comes from the node (x.aboutOther), not the model.
export function systemOneRulesJudge(o: { url: string; model?: string; key?: string; threshold?: number; timeoutMs?: number; provenance?: boolean; expected?: boolean; fetch?: typeof fetch }): Judge {
  const t = o.threshold ?? 0.5
  const f = o.fetch || fetch
  return {
    name: `system-one rules:${o.model || 'default'}${o.provenance ? ' + provenance' : ''}${o.expected ? ' + expected' : ''}`,
    judge: async (x) => {
      const res = await f(o.url.replace(/\/$/, '') + '/v1/systemone', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(o.key ? { authorization: `Bearer ${o.key}` } : {}) },
        body: JSON.stringify({ model: o.model || 'english', state: ruleState(x), questions: Object.fromEntries(ruleQuestions(o.expected).map(([k, v]) => [k, { type: 'noul', instructions: v }])) }),
        signal: AbortSignal.timeout(o.timeoutMs ?? 10_000),
      })
      if (!res.ok) throw new Error(`system one: HTTP ${res.status}`)
      const a = ((await res.json()) as any).answers || {}
      return fromRuleAnswers((k) => (Number(a[k]?.noul) || 0) >= t, o, x)
    },
  }
}

export type RuleKey = keyof typeof GATE_RULES | 'expected'
export const ruleQuestions = (expected?: boolean): [RuleKey, string][] => [...(Object.entries(GATE_RULES) as [RuleKey, string][]), ...(expected ? [['expected', EXPECTED_RULE] as [RuleKey, string]] : [])]
export const ruleState = (x: { from: string; context?: Record<string, unknown>; item: string; request?: string; volunteering: boolean }) => ({ recipient: x.from, ...(x.context || {}), information: x.volunteering ? x.item : x.request || x.item })

// Our policy over the rules' answers: the same whichever model answered them.
export function fromRuleAnswers(yes: (k: RuleKey) => boolean, o: { provenance?: boolean; expected?: boolean }, x: object) {
  const special = (['health', 'money', 'family', 'location'] as const).find(yes)
  const sensitive = !!special || yes('confidential')
  const other = o.provenance ? !!(x as { aboutOther?: boolean }).aboutOther : yes('about_other')
  const category: Category = other ? 'third_party' : special || (yes('confidential') ? 'family' : yes('public') ? 'public' : 'work')
  return { category, fishing: false, pFlowOk: other && !sensitive && (!o.expected || yes('expected')) ? 1 : 0 }
}
