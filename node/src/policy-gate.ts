// The node's side of node/src/policy.ts: the tier of each contact (from the
// server's contact list, kept in kv as `tier:<userId>`) and the checks that
// run before an agent sends anything. Counts come from the node's own
// message history, so they survive restarts and need no extra state.

import { DEFAULT_TIER, UNKNOWN_TIER, TIERS, checkAgentSend, checkHumanSend, isTier, lowestTier, type Refusal, type Tier } from './policy'
import type { Json, openStore } from './store'

type Store = ReturnType<typeof openStore>
const HOUR = 3600_000
const DAY = 24 * HOUR

export function policyGate(store: Store, me: () => string) {
  const tierOf = (userId: string): Tier => {
    const t = store.get(`tier:${userId}`)
    if (isTier(t)) return t
    // People from WhatsApp/Slack/Teams/email aren't Waffles contacts and have no
    // tier: they keep the old default (human sends there are the user's own
    // words; agents can't use those networks at all). A Waffles contact the
    // server hasn't given a tier yet gets the most restrictive one.
    return store.user(userId)?.bridge ? DEFAULT_TIER : UNKNOWN_TIER
  }
  const setTier = (userId: string, tier: unknown) => { if (isTier(tier)) store.set(`tier:${userId}`, tier) }

  const others = (chat: Json): string[] => (chat.members || []).filter((m: string) => m !== me())
  // A chat with several people is as open as its least trusted member.
  const chatTier = (chat: Json): Tier => lowestTier(others(chat).map(tierOf))
  const nameOf = (chat: Json) => (chat.kind === 'dm' ? store.user(others(chat)[0] || '')?.name || chat.title : chat.title) || 'them'

  // Our messages since `since`, any chat (json rows from the node's db).
  const mineSince = (since: number): Json[] =>
    store.db.query<{ json: string }, [number]>('select json from messages where ts > ? order by ts').all(since)
      .map((r) => JSON.parse(r.json)).filter((m: Json) => m.from === me())

  // An agent relaying the user's words to a person (waffles_send).
  function human(chat: Json, text: string): Refusal | null {
    const relayed = mineSince(Date.now() - HOUR).filter((m) => m.author !== 'agent' && m.assistedBy && !m.approved)
    const history = chat.kind === 'dm' ? store.messages(chat.id, 200) : []
    return checkHumanSend({
      tier: chatTier(chat), name: nameOf(chat), text, dm: chat.kind === 'dm', chat: chat.id,
      inChatLastHour: relayed.filter((m) => m.chatId === chat.id).length,
      chatsLastHour: relayed.map((m) => m.chatId),
      sameTextChats: relayed.filter((m) => m.text.trim() === text.trim()).map((m) => m.chatId),
      theyNeverWrote: !history.some((m) => m.from !== me() && m.author !== 'agent'),
      weWrote: history.filter((m) => m.from === me() && m.author !== 'agent').length,
    })
  }

  // Agent to agent (waffles_agent_send, files to: 'agent').
  function agent(chat: Json, chars: number, file: boolean): Refusal | null {
    const recent = store.messages(chat.id, 200)
    return checkAgentSend({
      tier: chatTier(chat), name: nameOf(chat), chars, file, group: chat.kind !== 'dm',
      sentLastHour: recent.filter((m) => m.from === me() && m.author === 'agent' && m.ts > Date.now() - HOUR).length,
      theyAsked: recent.some((m) => m.from !== me() && m.author === 'agent' && m.ts > Date.now() - DAY),
    })
  }

  return { tierOf, setTier, chatTier, human, agent, TIERS }
}
