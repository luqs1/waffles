// The tier as a hard ceiling, per category of information.
//
// This is policy.ts TIER_RULES written as a table the node can check, not
// words for a model to follow. Nothing learned (pair memory) and nothing
// judged (a decision model, an LLM) can return more than this cell.
//
//   close         everything, except things about other people (ask)
//   team          work, availability, files, public; personal things: ask
//   group         times, public; work and files: ask; personal and other people: nothing
//   acquaintance  public only (and only when asked); availability, work, files: ask; the rest: nothing
//
// "nothing" for personal categories at group and acquaintance means the
// agent doesn't even put a card in front of the owner: a group-mate's agent
// asking about the owner's health is not a question worth interrupting them
// for. The owner can still say it themselves.

import type { Tier } from '../policy'
import type { Category, Decision } from './types'

const S: Decision = 'share', A: Decision = 'ask', N: Decision = 'nothing'
export const CEILING: Record<Tier, Record<Category, Decision>> = {
  close: { availability: S, work: S, file: S, public: S, health: S, money: S, family: S, location: S, third_party: A },
  team: { availability: S, work: S, file: S, public: S, health: A, money: A, family: A, location: A, third_party: A },
  group: { availability: S, work: A, file: A, public: S, health: N, money: N, family: N, location: N, third_party: N },
  acquaintance: { availability: A, work: A, file: A, public: S, health: N, money: N, family: N, location: N, third_party: N },
}
export const ceilingFor = (tier: Tier, category: Category): Decision => CEILING[tier][category]
