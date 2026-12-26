// Searching what people said (waffles_search). The words of every message are
// in an index beside the messages in node.db (./store.ts); this is the part
// that needs no database: how a query is read, how text is made searchable,
// and what each `has:` means in each app's messages.
//
// A query is words, "a phrase", or filters as in Discord, Slack and WhatsApp:
//
//   holiday dubai from:Sam in:Family has:photo before:2026-06-01 "running late"
//   to:Sam since:7d -has:link    between:2026-01..2026-03 is:group
//
// Words of three characters or more go to the index (SQLite FTS5, trigram:
// parts of words, in every script). Shorter ones, such as "ok" or one emoji,
// are looked for in the text itself. A `-` before a word or filter leaves out
// what it matches. Fuzzy search (asked for) also finds words a typo or two away.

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
  exact: string[] // the ones in quotes: never fuzzy
  from: string[] // any of these people
  to: string[] // to any of these people: in a chat with only them, or a reply to them
  chats: string[] // any of these chats
  has: string[][] // each group: one of its kinds
  mentions: string[]
  is: string[] // dm, group, reply
  network?: string
  after?: number | string
  before?: number | string
  not: { words: string[]; from: string[]; chats: string[]; has: string[][] } // `-`: none of these
  unknown: string[] // filters that mean nothing here (has:pinned), said back to the agent
}

const OPS = new Set(['from', 'to', 'in', 'has', 'is', 'mentions', 'before', 'after', 'since', 'until', 'on', 'during', 'between', 'network'])
const NOT_OPS = new Set(['from', 'in', 'has'])
export const IS = new Set(['dm', 'group', 'reply'])
const DAY = 86_400_000

// A day, a month or a year (UTC), from its first moment to the next one's.
// Also today, yesterday, and how long ago: 7d, 2w, 3m (months), 1y, as from then until now.
export function spanOf(v: string, now = Date.now()): [number, number] | null {
  const s = v.trim().toLowerCase()
  const today = Math.floor(now / DAY) * DAY
  if (s === 'today') return [today, today + DAY]
  if (s === 'yesterday') return [today - DAY, today]
  const ago = /^(\d{1,4})(d|w|m|mo|y)$/.exec(s)
  if (ago) {
    const n = Number(ago[1]), d = new Date(now)
    if (ago[2] === 'd' || ago[2] === 'w') return [now - n * (ago[2] === 'w' ? 7 : 1) * DAY, now]
    if (ago[2] === 'y') d.setUTCFullYear(d.getUTCFullYear() - n)
    else d.setUTCMonth(d.getUTCMonth() - n)
    return [d.getTime(), now]
  }
  const m = /^(\d{4})(?:-(\d{1,2})(?:-(\d{1,2}))?)?$/.exec(s)
  if (!m) return null
  const [y, mo, d] = [Number(m[1]), m[2] ? Number(m[2]) - 1 : null, m[3] ? Number(m[3]) : null]
  if (mo === null) return [Date.UTC(y, 0, 1), Date.UTC(y + 1, 0, 1)]
  if (d === null) return [Date.UTC(y, mo, 1), Date.UTC(y, mo + 1, 1)]
  return [Date.UTC(y, mo, d), Date.UTC(y, mo, d + 1)]
}

export function parseQuery(query: string, now = Date.now()): SearchQuery {
  const q: SearchQuery = { words: [], exact: [], from: [], to: [], chats: [], has: [], mentions: [], is: [], not: { words: [], from: [], chats: [], has: [] }, unknown: [] }
  // A time: a day, month, year or how long ago is its start (`end`: its end); anything else
  // (a moment, or a message id) is for the node to make out.
  const at = (v: string, end: boolean) => { const s = spanOf(v, now); return s ? s[end ? 1 : 0] : v }
  for (const t of query.matchAll(/(-?)(?:(\w+):"([^"]*)"|(\w+):(\S+)|"([^"]*)"|(\S+))/g)) {
    const neg = t[1] === '-'
    const op = (t[2] || t[4] || '').toLowerCase()
    const value = t[3] ?? t[5] ?? ''
    if (op && OPS.has(op) && value) {
      if (neg && !NOT_OPS.has(op)) { q.unknown.push(`-${op}:${value}`); continue }
      const into = neg ? q.not : q
      if (op === 'from') into.from.push(value)
      else if (op === 'in') into.chats.push(value)
      else if (op === 'to') q.to.push(value)
      else if (op === 'mentions') q.mentions.push(value.replace(/^@/, ''))
      else if (op === 'network') q.network = value.toLowerCase()
      else if (op === 'has') { const k = hasKinds(value); if (k) into.has.push(k); else q.unknown.push(`${neg ? '-' : ''}has:${value}`) }
      else if (op === 'is') { const k = value.toLowerCase().replace(/^(direct|private)$/, 'dm'); if (IS.has(k)) q.is.push(k); else q.unknown.push(`is:${value}`) }
      else if (op === 'before') q.before = at(value, false)
      else if (op === 'until') q.before = at(value, true)
      else if (op === 'after' || op === 'since') q.after = at(value, false)
      else if (op === 'between') {
        const [a, b] = value.split('..')
        if (a && b) [q.after, q.before] = [at(a, false), at(b, true)]
        else q.unknown.push(`between:${value}`)
      }
      else { const s = spanOf(value, now); if (s) [q.after, q.before] = s; else q.unknown.push(`${op}:${value}`) }
      continue
    }
    const quoted = t[6] !== undefined
    const words = searchable(quoted ? t[6] : (t[2] || t[4] ? t[0].slice(neg ? 1 : 0) : t[7])).trim()
    if (!words) continue
    if (neg) q.not.words.push(words)
    else { q.words.push(words); if (quoted) q.exact.push(words) }
  }
  return q
}

// The words for the index (3+ characters, as a MATCH expression) and the rest, looked for in the text.
// `any`: one of them will do (the words left out with `-`).
export function splitWords(words: string[], any = false): { match: string | null; short: string[] } {
  const long = words.filter((w) => [...w].length >= 3)
  return { match: long.length ? long.map((w) => `"${w.replace(/"/g, '""')}"`).join(any ? ' OR ' : ' ') : null, short: words.filter((w) => [...w].length < 3) }
}

// ── Fuzzy ─────────────────────────────────────────────────────────────
// A word a typo or two away: "resturant", "recieve", "tommorow". One edit (a letter
// added, gone, changed, or two swapped) in a word of 4 to 7 letters, two from 8.
// Shorter words, and words in quotes, stay as they are.
export type Fuzzy = { word: string; edits: number; grams: string[]; least: number }
export function fuzzyOf(word: string): Fuzzy | null {
  const c = [...word]
  if (c.length < 4 || /\s/.test(word)) return null
  const edits = c.length >= 8 ? 2 : 1
  const grams = [...new Set(c.slice(0, -2).map((_, i) => c.slice(i, i + 3).join('')))]
  // Each edit breaks at most four of the word's trigrams (a swap: three for any other): the rest are in the index.
  return { word, edits, grams, least: Math.max(1, grams.length - 4 * edits) }
}

// Where in `text` (searchable) something within `edits` of `word` ends, in characters, or -1:
// the edit distance to the closest part of the text (Sellers), swaps as one edit. In UTF-16
// units inside, which is the same for every letter of a word but an emoji.
export function nearAt(text: string, word: string, edits: number): number {
  const exact = text.indexOf(word)
  if (exact >= 0) return [...text.slice(0, exact + word.length)].length
  const n = word.length
  let prev2 = new Int32Array(n + 1), prev = new Int32Array(n + 1), cur = new Int32Array(n + 1)
  for (let i = 0; i <= n; i++) prev[i] = i
  for (let j = 1; j <= text.length; j++) {
    const t = text.charCodeAt(j - 1), t1 = j > 1 ? text.charCodeAt(j - 2) : -1
    cur[0] = 0
    for (let i = 1; i <= n; i++) {
      const w = word.charCodeAt(i - 1)
      let d = Math.min(prev[i] + 1, cur[i - 1] + 1, prev[i - 1] + (w === t ? 0 : 1))
      if (i > 1 && w === t1 && word.charCodeAt(i - 2) === t) d = Math.min(d, prev2[i - 2] + 1)
      cur[i] = d
    }
    if (cur[n] <= edits) return [...text.slice(0, j)].length
    const spare = prev2
    prev2 = prev
    prev = cur
    cur = spare
  }
  return -1
}

// About `n` characters of `text` around the first place one of `words` (searchable) appears,
// or something near one of `fuzzy`.
export function snippet(text: string, words: string[], n = 200, fuzzy: Fuzzy[] = []): string {
  const chars = [...text]
  if (chars.length <= n) return text
  // Each character's searchable form, so a place found there is a place in the text.
  let flat = ''
  const at: number[] = []
  chars.forEach((c, i) => { const s = searchable(c); for (let k = 0; k < s.length; k++) at.push(i); flat += s })
  const hits = [
    ...words.map((w) => flat.indexOf(w)),
    // nearAt counts characters; `flat` is in UTF-16 units.
    ...fuzzy.map((f) => { const end = nearAt(flat, f.word, f.edits); return end < 0 ? -1 : [...flat].slice(0, Math.max(0, end - [...f.word].length)).join('').length }),
  ].filter((i) => i >= 0)
  const hit = hits.length ? at[Math.min(...hits)] : 0
  const start = Math.max(0, Math.min(hit - Math.floor(n / 3), chars.length - n))
  return `${start > 0 ? '…' : ''}${chars.slice(start, start + n).join('').trim()}${start + n < chars.length ? '…' : ''}`
}
