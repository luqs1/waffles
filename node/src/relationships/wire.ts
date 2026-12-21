// What the node sends the server to have a tier suggested, and what comes back
// (POST /api/relationships/suggest, docs/protocol.md).
//
// Counts and times only. No names, phone numbers, WhatsApp ids, email
// addresses, Waffles user ids or message text: the node matches a contact to a
// WhatsApp person or an email address here (index.ts), and sends only the
// matched person's numbers, in a list whose order means nothing to the server.

import type { Tier } from '../policy'
import type { EmailPerson } from './email'
import type { WaPerson } from './whatsapp'

// One WhatsApp person's signals (whatsapp.ts), without who they are.
export type WaSignals = Pick<WaPerson, 'saved' | 'business' | 'dm' | 'calls' | 'groups'>
// Everyone in the owner's WhatsApp history, one anonymous row each: the cut-offs
// ("heavy", "sustained") are set against the owner's own history.
export type HistoryRow = { sent: number; received: number; twoWayWeeks: number; business: boolean; calls: number }
// One email correspondent (email.ts), without the address. `domain` only for a
// colleague (a shared work domain), to say so.
export type EmailSignals = Omit<EmailPerson, 'address' | 'name'> & { domain?: string }

export type SuggestRequest = {
  at: number // when the history was read
  whatsapp?: { weeks: number; contacts: boolean; history: HistoryRow[] }
  people: { whatsapp?: WaSignals; coMember?: [shared: number, smallest: number]; email?: EmailSignals }[]
}
export type Scored = { tier: Tier; confidence: number; reasons: string[]; flags?: string[] }
// One entry per person asked about, in the same order.
export type SuggestResponse = { people: { whatsapp?: Scored; email?: Scored }[] }

export const MAX_PEOPLE = 500
export const MAX_HISTORY = 20_000

// Everyone's row for the history.
export const historyRow = (p: WaPerson): HistoryRow =>
  ({ sent: p.dm?.sent ?? 0, received: p.dm?.received ?? 0, twoWayWeeks: p.dm?.twoWayWeeks ?? 0, business: p.business, calls: p.calls.total })
export const waSignals = (p: WaPerson): WaSignals => ({ saved: p.saved, business: p.business, dm: p.dm, calls: p.calls, groups: p.groups })
export function emailSignals(p: EmailPerson): EmailSignals {
  const { address, name: _name, ...rest } = p
  return p.colleague ? { ...rest, domain: address.slice(address.lastIndexOf('@') + 1).toLowerCase() } : rest
}
