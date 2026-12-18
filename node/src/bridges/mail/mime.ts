// Email as text a person (or an agent) can read: one message file in, its
// headers, its words and the names of its attachments out.
//
//   .emlx   Apple Mail's file: a line with the message's length in bytes,
//           the raw RFC 5322 message, then a property list we ignore.
//   MIME    multipart trees, quoted-printable and base64, charsets, and
//           RFC 2047 words in headers ("=?UTF-8?B?…?=").
//   words   the text/plain part when there is one, else the HTML made into
//           text. Then what the sender didn't write this time is cut: the
//           quoted conversation below a reply ("On … wrote:", Outlook's
//           "From: … Sent: …", "> " lines) and the signature ("-- ", "Sent
//           from my iPhone"). If cutting would leave nothing, nothing is cut.
//   files   names only. Attachments stay in Mail; we never copy them.
//
// No network, no dependencies: everything here is a pure function of bytes.

export type Address = { address: string; name: string }
export type ParsedMail = {
  headers: Map<string, string[]> // lower-case name → raw values, in order
  messageId: string | null // without the angle brackets
  subject: string
  from: Address | null
  to: Address[]
  cc: Address[]
  date: number | null // ms
  text: string // what this message says, cleaned and trimmed
  attachments: string[] // file names
  bulk: string | null // why this looks like bulk mail (a header said so), or null
}

const latin1 = (b: Uint8Array) => Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString('latin1')
const bytesOf = (s: string) => Uint8Array.from(Buffer.from(s, 'latin1'))

// ── Charsets ──────────────────────────────────────────────────────────────
const ALIAS: Record<string, string> = {
  'us-ascii': 'utf-8', ascii: 'utf-8', 'iso-8859-15': 'windows-1252', latin1: 'iso-8859-1', 'iso8859-1': 'iso-8859-1',
  utf8: 'utf-8', 'x-unknown': 'utf-8', unknown: 'utf-8', 'ks_c_5601-1987': 'euc-kr', 'cp1252': 'windows-1252',
}
export function decodeBytes(b: Uint8Array, charset = 'utf-8'): string {
  const cs = (charset || 'utf-8').toLowerCase().trim().replace(/^"|"$/g, '')
  const label = ALIAS[cs] || cs
  // Mail that says it's ASCII or Latin-1 is often UTF-8 in fact: try that first.
  if (label === 'utf-8' || label === 'iso-8859-1' || label === 'windows-1252') {
    try { return new TextDecoder('utf-8', { fatal: true }).decode(b) } catch {}
    if (label !== 'utf-8') return new TextDecoder('windows-1252').decode(b)
    return new TextDecoder('utf-8').decode(b)
  }
  try { return new TextDecoder(label).decode(b) } catch {}
  return new TextDecoder('utf-8').decode(b)
}

export function decodeQP(s: string, header = false): Uint8Array {
  if (header) s = s.replace(/_/g, ' ')
  const out: number[] = []
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (c === '=') {
      if (s[i + 1] === '\r' && s[i + 2] === '\n') { i += 2; continue } // soft line break
      if (s[i + 1] === '\n') { i += 1; continue }
      const hex = s.slice(i + 1, i + 3)
      if (/^[0-9A-Fa-f]{2}$/.test(hex)) { out.push(parseInt(hex, 16)); i += 2; continue }
    }
    out.push(s.charCodeAt(i) & 0xff)
  }
  return Uint8Array.from(out)
}

// "=?UTF-8?B?…?=" and friends; raw 8-bit bytes in a header are read as UTF-8 when they are.
export function decodeWords(raw: string): string {
  const s = raw.replace(/\?=\s+=\?/g, '?==?') // whitespace between encoded words is not text
  const out = s.replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g, (_m, cs: string, enc: string, txt: string) => {
    const b = enc.toUpperCase() === 'B' ? Uint8Array.from(Buffer.from(txt, 'base64')) : decodeQP(txt, true)
    return '\u0000' + decodeBytes(b, cs.split('*')[0]) + '\u0001'
  })
  // The parts that weren't encoded words are latin1-carried bytes: give them their real charset.
  return out.split(/(\u0000[^\u0001]*\u0001)/).map((p) => (p.startsWith('\u0000') ? p.slice(1, -1) : /[\x80-\xff]/.test(p) ? decodeBytes(bytesOf(p)) : p)).join('')
}

// ── Headers ───────────────────────────────────────────────────────────────
function splitHead(s: string): [string, string] {
  const m = /\r?\n\r?\n/.exec(s)
  return m ? [s.slice(0, m.index), s.slice(m.index + m[0].length)] : [s, '']
}
export function parseHeaders(head: string): Map<string, string[]> {
  const h = new Map<string, string[]>()
  for (const line of head.replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/)) {
    const i = line.indexOf(':')
    if (i <= 0) continue
    const k = line.slice(0, i).trim().toLowerCase()
    const v = line.slice(i + 1).trim()
    const arr = h.get(k)
    if (arr) arr.push(v)
    else h.set(k, [v])
  }
  return h
}
const first = (h: Map<string, string[]>, k: string) => h.get(k)?.[0] ?? ''

// `text/html; charset="utf-8"; name*=UTF-8''r%C3%A9sum%C3%A9.pdf` → value and params (RFC 2231 included).
export function params(v: string): { value: string; p: Record<string, string> } {
  const parts: string[] = []
  let cur = '', q = false
  for (const ch of v) {
    if (ch === '"') q = !q
    if (ch === ';' && !q) { parts.push(cur); cur = '' } else cur += ch
  }
  parts.push(cur)
  const p: Record<string, string> = {}
  const continued: Record<string, string[]> = {}
  for (const part of parts.slice(1)) {
    const i = part.indexOf('=')
    if (i < 0) continue
    let k = part.slice(0, i).trim().toLowerCase()
    let val = part.slice(i + 1).trim().replace(/^"|"$/g, '')
    const ext = /^(.+?)(?:\*(\d+))?(\*)?$/.exec(k)!
    k = ext[1]
    if (ext[3]) {
      // charset'lang'percent-encoded
      const m = /^([^']*)'[^']*'(.*)$/.exec(val)
      const cs = m ? m[1] : 'utf-8'
      const enc = m ? m[2] : val
      try { val = decodeBytes(Uint8Array.from(Buffer.from(enc.replace(/%([0-9A-Fa-f]{2})/g, (_x, h) => String.fromCharCode(parseInt(h, 16))), 'latin1')), cs || 'utf-8') } catch {}
    }
    if (ext[2] !== undefined) (continued[k] ||= [])[Number(ext[2])] = val
    else p[k] = val
  }
  for (const [k, arr] of Object.entries(continued)) p[k] = arr.join('')
  return { value: parts[0].trim().toLowerCase(), p }
}

// "Ana Diaz" <ana@example.com>, bob@example.com, =?UTF-8?Q?Zo=C3=AB?= <zoe@x.io>
export function parseAddresses(v: string): Address[] {
  const s = decodeWords(v)
  const out: Address[] = []
  let cur = '', q = false, angle = 0
  const push = () => {
    const t = cur.trim()
    cur = ''
    if (!t) return
    const m = /^(.*?)<([^>]+)>\s*$/.exec(t)
    const address = (m ? m[2] : t).trim().replace(/^mailto:/i, '').toLowerCase()
    if (!address.includes('@')) return
    const name = (m ? m[1] : '').trim().replace(/^"|"$/g, '').replace(/\\"/g, '"').trim()
    out.push({ address, name: name && name.toLowerCase() !== address ? name : '' })
  }
  for (const ch of s) {
    if (ch === '"') q = !q
    else if (ch === '<' && !q) angle++
    else if (ch === '>' && !q) angle = Math.max(0, angle - 1)
    if ((ch === ',' || ch === ';') && !q && !angle) push()
    else cur += ch
  }
  push()
  return out
}

// ── The body ──────────────────────────────────────────────────────────────
type Leaf = { type: string; charset: string; disposition: string; filename: string; body: Uint8Array }

function transfer(body: string, enc: string): Uint8Array {
  const e = enc.toLowerCase().trim()
  if (e === 'base64') return Uint8Array.from(Buffer.from(body.replace(/[^A-Za-z0-9+/=]/g, ''), 'base64'))
  if (e === 'quoted-printable') return decodeQP(body)
  return bytesOf(body)
}

function walk(raw: string, out: Leaf[], depth = 0) {
  const [head, body] = splitHead(raw)
  const h = parseHeaders(head)
  const ct = params(first(h, 'content-type') || 'text/plain')
  const cd = params(first(h, 'content-disposition'))
  if (ct.value.startsWith('multipart/') && ct.p.boundary && depth < 12) {
    const b = ct.p.boundary
    const parts = body.split(new RegExp(`(?:^|\\r?\\n)--${b.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:--)?[ \\t]*(?=\\r?\\n|$)`))
    // parts[0] is the preamble, the last one after the closing boundary the epilogue.
    for (const p of parts.slice(1)) {
      const part = p.replace(/^\r?\n/, '')
      if (part.trim()) walk(part, out, depth + 1)
    }
    return
  }
  const filename = decodeWords(cd.p.filename || ct.p.name || '')
  if (ct.value === 'message/rfc822' && cd.value !== 'attachment') {
    // A forwarded message, attached inline: its words are part of this one.
    walk(body, out, depth + 1)
    return
  }
  out.push({ type: ct.value, charset: ct.p.charset || 'utf-8', disposition: cd.value, filename, body: transfer(body, first(h, 'content-transfer-encoding')) })
}

// ── HTML to text ──────────────────────────────────────────────────────────
const ENT: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', bull: '•', middot: '·', copy: '©', reg: '®', trade: '™', euro: '€', pound: '£', zwnj: '', zwj: '', shy: '' }
export function entities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);?/gi, (m, e: string) => {
    if (e[0] === '#') {
      const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : ''
    }
    const v = ENT[e.toLowerCase()]
    return v !== undefined ? v : m
  })
}

// Where the quoted conversation starts in a reply written in HTML, by the marks mail apps leave.
const HTML_QUOTE = [
  /<div[^>]+class=["']?[^"'>]*\bgmail_quote\b/i, // Gmail
  /<blockquote[^>]+type=["']?cite/i, // Apple Mail, Thunderbird
  /<div[^>]+id=["']?(?:divRplyFwdMsg|appendonsend)\b/i, // Outlook
  /<div[^>]+class=["']?[^"'>]*\b(?:moz-cite-prefix|yahoo_quoted|protonmail_quote|zmail_extra)\b/i,
  /<hr[^>]*id=["']?stopSpelling/i, // older Outlook
]
export function htmlToText(html: string, cutQuote = true): string {
  let s = html
  s = s.replace(/<!--[\s\S]*?-->/g, '').replace(/<(head|style|script|title|xml)\b[\s\S]*?<\/\1\s*>/gi, '')
  if (cutQuote) {
    let at = -1
    for (const re of HTML_QUOTE) { const m = re.exec(s); if (m && (at < 0 || m.index < at)) at = m.index }
    // Only when something was written above it (a forward or an inline reply keeps everything).
    if (at > 0 && htmlToText(s.slice(0, at), false).trim()) s = s.slice(0, at)
  }
  s = s.replace(/<br\s*\/?>/gi, '\n')
    .replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(/<\/?(p|div|tr|table|h[1-6]|ul|ol|blockquote|section|article|header|footer|pre|hr)\b[^>]*>/gi, '\n')
    .replace(/<\/t[dh]\s*>/gi, ' ')
    .replace(/<img\b[^>]*>/gi, '')
    .replace(/<[^>]+>/g, '')
  return tidy(entities(s))
}

function tidy(s: string): string {
  return s.replace(/\r\n?/g, '\n').replace(/[\u00a0\u2007\u202f]/g, ' ').replace(/[\u200b\u200c\u200d\u2060\ufeff\u034f]/g, '')
    .split('\n').map((l) => l.replace(/[ \t]+/g, ' ').trimEnd()).join('\n')
    .replace(/\n[ \t]*\n(?:[ \t]*\n)+/g, '\n\n').trim()
}

// ── What this message adds ────────────────────────────────────────────────
const WROTE = [
  /^on\b.{0,300}\bwrote:?$/i, // On Tue, 3 Dec 2026 at 10:00, Ana <ana@x.com> wrote:
  /^le\b.{0,300}\ba écrit ?:?$/i, /^am\b.{0,300}\bschrieb .{0,80}:?$/i, /^el\b.{0,300}\bescribió:?$/i, /^il\b.{0,300}\bha scritto:?$/i, /^op\b.{0,300}\bschreef .{0,80}:?$/i,
]
const ORIGINAL = /^-{2,}\s*(original message|ursprüngliche nachricht|message d'origine|mensaje original)\s*-{2,}$/i
const SENT_FROM = /^(sent from my (iphone|ipad|android|phone|mobile|samsung.*|galaxy.*|pixel.*)|sent from (mail|outlook) for (windows|ios|android|mac)|get outlook for (ios|android)|sent via superhuman.*|sent with proton mail.*|envoyé de mon iphone|von meinem iphone gesendet)\.?$/i

export function trimReply(text: string): string {
  const lines = tidy(text).split('\n')
  let end = lines.length
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i].trim()
    const two = `${l} ${(lines[i + 1] || '').trim()}`.trim()
    if (WROTE.some((re) => re.test(l)) || (/^(on|le|am|el)\b/i.test(l) && WROTE.some((re) => re.test(two)))) { end = i; break }
    if (ORIGINAL.test(l)) { end = i; break }
    // Outlook: "From: …" with "Sent:" or "Date:" just below, maybe after a rule of underscores.
    if (/^\*?(from|von|de):\*?\s/i.test(l) && lines.slice(i + 1, i + 5).some((x) => /^\*?(sent|date|gesendet|envoyé|enviado):\*?\s/i.test(x.trim()))) {
      end = i > 0 && /^_{8,}$/.test(lines[i - 1].trim()) ? i - 1 : i
      break
    }
  }
  let out = lines.slice(0, end)
  // Quoted lines ("> …") left at the end, and inline ones when there's text of our own too.
  const own = out.filter((l) => l.trim() && !/^\s*>/.test(l))
  if (own.length) out = out.filter((l) => !/^\s*>/.test(l))
  // The signature: "-- " on its own line, or a "Sent from my …" line near the end.
  for (let i = out.length - 1; i >= Math.max(0, out.length - 25); i--) {
    const l = out[i].trim()
    if ((out[i] === '-- ' || l === '--') && i > 0) { out = out.slice(0, i); break }
    if (SENT_FROM.test(l)) { out = out.slice(0, i); break }
  }
  const cut = tidy(out.join('\n'))
  return cut || tidy(text)
}

// ── Putting it together ───────────────────────────────────────────────────
// The raw message inside an .emlx file.
export function emlxMessage(buf: Uint8Array): Uint8Array {
  let i = 0
  while (i < buf.length && i < 24 && buf[i] !== 0x0a) i++
  const len = Number(latin1(buf.subarray(0, i)).trim())
  if (!Number.isFinite(len) || len <= 0 || i >= buf.length) return buf // not an emlx after all: a plain message
  return buf.subarray(i + 1, Math.min(buf.length, i + 1 + len))
}

// Why the headers say this is bulk mail (a list, a newsletter, an automated
// notice), or null. Kept to headers mail software sets on purpose.
export function bulkReason(h: Map<string, string[]>): string | null {
  if (h.has('list-unsubscribe')) return 'list-unsubscribe'
  if (h.has('list-id')) return 'list-id'
  const prec = first(h, 'precedence').toLowerCase()
  if (/^(bulk|list|junk|auto_reply)$/.test(prec)) return `precedence:${prec}`
  const auto = first(h, 'auto-submitted').toLowerCase()
  if (auto && auto !== 'no') return `auto-submitted:${auto}`
  if (h.has('x-auto-response-suppress') && /\b(all|oof|autoreply)\b/i.test(first(h, 'x-auto-response-suppress')) && h.has('feedback-id')) return 'automated'
  if (h.has('x-campaign') || h.has('x-mailchimp-id') || h.has('x-mc-user') || h.has('x-sfmc-stack') || h.has('x-marketo-id')) return 'campaign'
  return null
}

export function parseMail(input: Uint8Array, o: { maxChars?: number } = {}): ParsedMail {
  const raw = latin1(emlxMessage(input))
  const [head] = splitHead(raw)
  const h = parseHeaders(head)
  const leaves: Leaf[] = []
  walk(raw, leaves)
  const attachments: string[] = []
  let plain = '', html = ''
  for (const l of leaves) {
    const isText = l.type === 'text/plain' || l.type === 'text/html'
    if (l.disposition === 'attachment' || (!isText && l.filename) || (isText && l.filename && l.disposition !== 'inline')) {
      if (l.filename) attachments.push(l.filename)
      else if (l.type !== 'application/pgp-signature' && l.type !== 'application/pkcs7-signature') attachments.push(l.type)
      continue
    }
    if (l.type === 'text/plain' && !plain) plain = decodeBytes(l.body, l.charset)
    else if (l.type === 'text/html' && !html) html = decodeBytes(l.body, l.charset)
    else if (l.filename) attachments.push(l.filename)
  }
  // Plain text unless it's empty or only says "view this in HTML".
  const usePlain = plain.trim() && !(html && plain.trim().length < 200 && /\b(html|web ?browser|view (it|this|the) (email|message) online)\b/i.test(plain))
  let text = usePlain ? trimReply(plain) : html ? trimReply(htmlToText(html)) : ''
  const max = o.maxChars ?? 8000
  if (text.length > max) text = `${text.slice(0, max).trimEnd()}… [cut: ${text.length} characters in all]`
  const from = parseAddresses(first(h, 'from'))[0] || null
  const dateMs = Date.parse(first(h, 'date').replace(/\s*\([^)]*\)\s*$/, ''))
  const mid = /<([^>]+)>/.exec(first(h, 'message-id'))?.[1] || first(h, 'message-id').trim() || null
  return {
    headers: h,
    messageId: mid,
    subject: decodeWords(first(h, 'subject')).trim(),
    from,
    to: (h.get('to') || []).flatMap(parseAddresses),
    cc: (h.get('cc') || []).flatMap(parseAddresses),
    date: Number.isFinite(dateMs) ? dateMs : null,
    text,
    attachments: [...new Set(attachments)],
    bulk: bulkReason(h),
  }
}
