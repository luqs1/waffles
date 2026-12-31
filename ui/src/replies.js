// "Finn's agent replied": the words for when another person's agent wrote back to
// the owner's AI (the node's `agent_replies`). Whose agent and how many times, never
// what it said: people don't see the agent stream, so to know what it said they ask
// their AI. The window puts a dot on the chat with this as its label; the Windows
// tray app (node/win-app, RepliedLine) puts a "!" on the app's icon with the same words.

const firstName = (n) => String(n || 'Someone').trim().split(/\s+/)[0] || 'Someone'
const their = (n) => `${n}’s`

// items: [{ chat, from: [{ id, name }], count, at }]
export function repliesLine(items) {
  const people = [...new Map((items || []).flatMap((i) => i.from || []).map((u) => [u.id, firstName(u.name)])).values()]
  if (!people.length) return ''
  if (people.length === 1) {
    const n = items.reduce((t, i) => t + (i.count || 0), 0)
    return `${their(people[0])} agent replied${n > 1 ? ` ${n} times` : ''}`
  }
  if (people.length === 2) return `${their(people[0])} and ${their(people[1])} agents replied`
  const more = people.length - 2
  return `${their(people[0])}, ${their(people[1])} and ${more} other${more > 1 ? 's’' : '’s'} agents replied`
}
