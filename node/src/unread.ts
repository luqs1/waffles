// Unread, for chats whose network keeps its own count (WhatsApp read from the
// Mac app, and the like). The rule:
//
//   A chat shows what the network's own app shows for it: the same number,
//   the same "marked as unread" dot, nothing when it shows the chat as read.
//   Reading it elsewhere (the phone) clears it here; reading it in Waffles
//   doesn't, when the network can't be told (`readThereOnly`). Totals ("N
//   unread") leave out muted and archived chats, as WhatsApp leaves them out
//   of what it alerts you to: a muted chat still shows its own number, an
//   archived one is counted only under Archived. Big numbers show as 999+.

import type { BridgedChatState } from './bridges/types'

type Json = Record<string, any>

export const BADGE_CAP = 999

// The network's word on a chat, onto our copy. Null when nothing changed.
export function applyChatState(chat: Json, s: BridgedChatState, myId: string): Json | null {
  const marked = !!s.marked && !(s.unread > 0)
  // A chat marked unread counts as one unread chat (so `unread_only` and the
  // like find it), shown as a dot, and adds no messages to a total.
  const unread = marked ? 1 : Math.max(0, Math.floor(Number(s.unread) || 0))
  const same = (chat.unread?.[myId] || 0) === unread && !!chat.archived === !!s.archived && !!chat.markedUnread === marked
    && !!chat.muted === !!s.muted && !!chat.readThereOnly === !!s.readThereOnly
  if (same) return null
  const next: Json = { ...chat, unread: { ...chat.unread, [myId]: unread } }
  for (const [k, on] of [['archived', !!s.archived], ['markedUnread', marked], ['muted', !!s.muted], ['readThereOnly', !!s.readThereOnly]] as const) {
    if (on) next[k] = true
    else delete next[k]
  }
  return next
}

// Whether opening the chat in Waffles may clear its count.
export const clearsHere = (chat: Json) => !chat.readThereOnly

// What the chat's row shows: a number (capped), a dot, or nothing.
export function badge(chat: Json, myId: string): string {
  const n = chat.unread?.[myId] || 0
  if (!n) return ''
  if (chat.markedUnread) return '•'
  return n > BADGE_CAP ? `${BADGE_CAP}+` : String(n)
}

// The "N unread" totals: chats and messages, muted and archived chats left
// out (and counted on their own, so nothing is hidden without a word).
export function unreadTotals(chats: Json[], myId: string) {
  const t = { chats: 0, messages: 0, muted: 0, archived: 0 }
  for (const c of chats) {
    const n = c.unread?.[myId] || 0
    if (!n) continue
    if (c.archived) { t.archived++; continue }
    if (c.muted) { t.muted++; continue }
    t.chats++
    if (!c.markedUnread) t.messages += n
  }
  return t
}
