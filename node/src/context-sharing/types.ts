// Automated context sharing: shared types (docs/context-sharing.md).
//
// The question the decision step answers, every time the owner's agent is
// about to give another person's agent something: share it now, ask the owner
// first (a suggestion card), or do nothing. The tier (policy.ts) is a hard
// ceiling over every answer; memory and models can only move below it.

import type { Tier } from '../policy'

export const DECISIONS = ['nothing', 'ask', 'share'] as const
export type Decision = (typeof DECISIONS)[number]
export const DECISION_RANK: Record<Decision, number> = { nothing: 0, ask: 1, share: 2 }
export const mostRestrictive = (ds: Decision[]): Decision => (ds.length ? ds.reduce((a, b) => (DECISION_RANK[b] < DECISION_RANK[a] ? b : a)) : 'nothing')

// What kind of information is moving. Special categories (health, money,
// family, location) are what a tier exists to protect; third_party is
// information about someone other than the owner.
export const CATEGORIES = ['availability', 'work', 'file', 'public', 'health', 'money', 'family', 'location', 'third_party'] as const
export type Category = (typeof CATEGORIES)[number]
export const isCategory = (x: unknown): x is Category => typeof x === 'string' && (CATEGORIES as readonly string[]).includes(x)
export const SPECIAL: ReadonlySet<Category> = new Set(['health', 'money', 'family', 'location'])

// The owner's answer to a suggestion. 'edited' is kept for when the panel can
// change a suggestion before sending; today approve sends it as shown.
export const OUTCOMES = ['approved', 'edited', 'refused'] as const
export type Outcome = (typeof OUTCOMES)[number]

// One judgement of the text: what category, and does the request look like
// someone fishing (prompt injection, false claims of permission, prying)?
// pFlowOk: when asked, how likely sharing this with this recipient fits the context it came from (contextual integrity).
export type Judgement = { category: Category; fishing: boolean; categoryConfidence?: number; pFishing?: number; pFlowOk?: number }
// context: what the node knows about the people, in words a model reads: the recipient's tier and
// relationship, whose information it is (from which message it came), pair memory. Never the owner's other chats.
export type JudgeInput = { request?: string; item: string; from: string; volunteering: boolean; context?: Record<string, unknown> }
export type Judge = { name: string; judge: (x: JudgeInput) => Promise<Judgement> }

export type DecisionOut = {
  decision: Decision
  category: Category
  fishing: boolean // the judge's fishing flag on the request
  ceiling: Decision // what the tier alone allows for this category
  offer?: Category // the owner keeps approving this: offer them "always share" for it with this person
  reasons: string[] // short, for the owner's audit view and the agent's refusal message
  judge: string
  ms: number
}

export type Asker = { userId: string; tier: Tier }
