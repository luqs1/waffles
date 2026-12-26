// Searching what people said (waffles_search). The words of every message are
// in an index beside the messages in node.db (./store.ts); this is the part
// that needs no database: how a query is read, how text is made searchable,
// and what each `has:` means in each app's messages.
//
// A query is words, "a phrase", or filters as in Discord, Slack and WhatsApp:
//
//   holiday dubai from:Sam in:Family has:photo before:2026-06-01 "running late"
//
// Words of three characters or more go to the index (SQLite FTS5, trigram:
// parts of words, in every script). Shorter ones, such as "ok" or one emoji,
// are looked for in the text itself.

// The index and the query are both made with this: lower case, no accents
// (é, Greek tonos, Arabic vowel marks), and Greek's final sigma as any other.
export function searchable(s: string): string {
  return s.normalize('NFD').replace(/\p{Mn}/gu, '').normalize('NFC').toLowerCase().replace(/ς/g, 'σ')
}

// What a message carries, from the labels the bridges write ("[Photo]",
// "[Image: …]", "[File] notes.pdf", "[Voice message]") and its attachment.
// Each is the names people use for it in Discord, Slack and WhatsApp.
export type HasRule = { labels?: string[]; attachment?: string; link?: boolean }
export const HAS: Record<string, HasRule> = {
  photo: { labels: ['Photo', 'Image'] },
  video: { labels: ['Video', 'GIF'] },
  file: { labels: ['File', 'Document'], attachment: 'file' },
  voice: { labels: ['Voice message', 'Audio'] },
  sticker: { labels: ['Sticker'] },
  link: { attachment: 'link', link: true },
  poll: { labels: ['Poll'] },
  location: { labels: ['Location'] },
}
const HAS_ALIASES: Record<string, string[]> = {
  image: ['photo'], picture: ['photo'], gif: ['video'], document: ['file'], audio: ['voice'], sound: ['voice'],
  embed: ['link'], url: ['link'], media: ['photo', 'video', 'sticker'],
}
// One `has:` value as the kinds it stands for (any of them will do), or null when it means nothing here.
export function hasKinds(v: string): string[] | null {
  const k = v.trim().toLowerCase().replace(/s$/, '')
  return HAS[k] ? [k] : HAS_ALIASES[k] ?? null
}

export type SearchQuery = {
  words: string[] // searchable(): each must appear
  from: string[] // any of these people
  chats: string[] // any of these chats
  has: string[][] // each group: one of its kinds
  mentions: string[]
  network?: string
  after?: number | string
  before?: number | string
  unknown: string[] // filters that mean nothing here (has:pinned), said back to the agent
}

const OPS = new Set(['from', 'in', 'has', 'mentions', 'before', 'after', 'on', 'during', 'network'])

// `on:` and `during:` as a stretch of time: a day, a month or a year (UTC).
export function spanOf(v: string): [number, number] | null {
  const m = /^(\d{4})(?:-(\d{1,2})(?:-(\d{1,2}))?)?$/.exec(v.trim())
  if (!m) return null
  const [y, mo, d] = [Number(m[1]), m[2] ? Number(m[2]) - 1 : null, m[3] ? Number(m[3]) : null]
  if (mo === null) return [Date.UTC(y, 0, 1), Date.UTC(y + 1, 0, 1)]
  if (d === null) return [Date.UTC(y, mo, 1), Date.UTC(y, mo + 1, 1)]
  return [Date.UTC(y, mo, d), Date.UTC(y, mo, d + 1)]
}

export function parseQuery(query: string): SearchQuery {
  const q: SearchQuery = { words: [], from: [], chats: [], has: [], mentions: [], unknown: [] }
  for (const t of query.matchAll(/(\w+):"([^"]*)"|(\w+):(\S+)|"([^"]*)"|(\S+)/g)) {
    const op = (t[1] || t[3] || '').toLowerCase()
    const value = t[2] ?? t[4] ?? ''
    if (op && OPS.has(op) && value) {
      if (op === 'from') q.from.push(value)
      else if (op === 'in') q.chats.push(value)
      else if (op === 'mentions') q.mentions.push(value.replace(/^@/, ''))
      else if (op === 'network') q.network = value.toLowerCase()
      else if (op === 'has') { const k = hasKinds(value); if (k) q.has.push(k); else q.unknown.push(`has:${value}`) }
      else if (op === 'before') q.before = value
      else if (op === 'after') q.after = value
      else { const s = spanOf(value); if (s) [q.after, q.before] = s; else q.unknown.push(`${op}:${value}`) }
      continue
    }
    const words = searchable(t[5] ?? t[0]).trim()
    if (words) q.words.push(words)
  }
  return q
}

// The words for the index (3+ characters, as a MATCH expression) and the rest, looked for in the text.
export function splitWords(words: string[]): { match: string | null; short: string[] } {
  const long = words.filter((w) => [...w].length >= 3)
  return { match: long.length ? long.map((w) => `"${w.replace(/"/g, '""')}"`).join(' ') : null, short: words.filter((w) => [...w].length < 3) }
}

// About `n` characters of `text` around the first place one of `words` (searchable) appears.
export function snippet(text: string, words: string[], n = 200): string {
  const chars = [...text]
  if (chars.length <= n) return text
  // Each character's searchable form, so a place found there is a place in the text.
  let flat = ''
  const at: number[] = []
  chars.forEach((c, i) => { const s = searchable(c); for (let k = 0; k < s.length; k++) at.push(i); flat += s })
  const hits = words.map((w) => flat.indexOf(w)).filter((i) => i >= 0)
  const hit = hits.length ? at[Math.min(...hits)] : 0
  const start = Math.max(0, Math.min(hit - Math.floor(n / 3), chars.length - n))
  return `${start > 0 ? '…' : ''}${chars.slice(start, start + n).join('').trim()}${start + n < chars.length ? '…' : ''}`
}
