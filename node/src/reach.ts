// How to reach a person on each channel: what waffles_contacts and
// waffles_person hand an agent beside a contact's verified identities.
//
// Waffles covers chats here (Waffles, and WhatsApp on a Mac running the
// desktop app) and agent-to-agent. For everything else the agent should use
// the host's own official connector, with the address Waffles verified:
// email → Gmail / Outlook, Slack → Slack, Teams → Microsoft 365 / Teams.
// Which connectors exist where (research.md §3, Dec 2026):
//   Gmail       Claude: every plan incl. Free.   ChatGPT: paid plans.
//   Outlook     Claude: Microsoft 365 (work: admin consent; personal: Free–Ultra, no Teams). ChatGPT: paid.
//   Slack       Claude: Team/Enterprise only, search (no sending).  ChatGPT: Plus and up, search (no sending).
//   Teams       Claude: Microsoft 365 connector (work accounts).    ChatGPT: Teams app (work accounts).
//   Discord     none in either.
//
// The identity shape is the server's (server/src/identities.ts); only the
// fields an agent needs are kept: channel, the address, and how sure.

export type IdentityLike = { channel: string; handle?: string; display?: string; assurance?: string; how?: string; verifiedByName?: string; detail?: Record<string, any> }
export type Compact = { channel: string; value: string; assurance?: string; username?: string }

// One line, given once per answer (not per contact): which tool for which channel.
export const CHANNELS_NOTE = 'Waffles is for chats here and for messages to their agent. For other channels use your own connector with the address below: email → your Gmail or Outlook connector (search from:/to: the address); Slack → your Slack connector (search their name or @username; it can\'t send DMs, so draft it for the user); Teams → your Microsoft 365 or Teams connector; Discord has no official connector, so ask the user. Only contact anyone when the user asks.'

export function compactIdentity(i: IdentityLike): Compact {
  const value = String(i.display || i.handle || '')
  return {
    channel: i.channel, value,
    ...(i.assurance ? { assurance: i.assurance === 'device' ? 'self-reported' : i.assurance } : {}),
    ...(i.detail?.username && i.detail.username !== value ? { username: String(i.detail.username) } : {}),
  }
}

// Steps for one person, one per channel they can be reached on.
export function reachSteps(p: { name: string; chat?: string; identities: IdentityLike[]; whatsappChat?: string }): string[] {
  const out: string[] = []
  const first = (c: string) => p.identities.find((i) => i.channel === c)
  if (p.chat) out.push(`Waffles: waffles_read / waffles_send with chat "${p.chat}"; detail for their agent with waffles_agent_send.`)
  const wa = first('whatsapp')
  if (wa || p.whatsappChat) out.push(`WhatsApp: ${p.whatsappChat ? `their chat is "${p.whatsappChat}" in waffles_read (needs the user's Mac with the Waffles desktop app)` : 'in waffles_inbox with network "whatsapp" and query their name'}.`)
  const emails = p.identities.filter((i) => i.channel === 'email' || (i.channel === 'microsoft' || i.channel === 'google') && i.detail?.email)
  const addr = [...new Set(emails.map((i) => String(i.channel === 'email' ? i.display || i.handle : i.detail?.email)).filter(Boolean))]
  if (addr.length) out.push(`Email: search your Gmail or Outlook connector for ${addr.map((a) => `from:${a} OR to:${a}`).join(' OR ')}.`)
  const sl = first('slack')
  if (sl) out.push(`Slack: search your Slack connector for ${sl.detail?.username ? `@${sl.detail.username}` : p.name} (search only; draft a DM for the user to send).`)
  if (first('microsoft')) out.push(`Teams: your Microsoft 365 / Teams connector, ${p.name} (work account).`)
  if (first('discord')) out.push(`Discord: no official connector; ask the user, or message them on Waffles.`)
  return out
}
