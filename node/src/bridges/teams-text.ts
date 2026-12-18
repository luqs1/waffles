// Teams messages as plain words.
//
// Graph hands a chatMessage's body as HTML (or, now and then, plain text).
// People are named in it as <at id="0">Sam Lee</at>, with the person behind
// each id in `mentions`; a quoted reply in a chat is an <attachment id="…">
// whose attachment is a "messageReference"; files, cards and pictures are
// attachments or tags of their own. This turns all of that into the words a
// person would read: "@Sam Lee have a look", "[File: plan.pdf]", and says
// which message a chat message quotes (`replyTo`, the quoted message's id).

export type GraphIdentity = { id?: string | null; displayName?: string | null; userIdentityType?: string | null; tenantId?: string | null }
export type GraphMention = { id: number; mentionText?: string | null; mentioned?: { user?: GraphIdentity | null; application?: GraphIdentity | null; conversation?: { displayName?: string | null } | null; tag?: { displayName?: string | null } | null } | null }
export type GraphAttachment = { id?: string | null; contentType?: string | null; contentUrl?: string | null; content?: string | null; name?: string | null }
export type GraphMessage = {
  id: string
  replyToId?: string | null
  messageType?: string | null
  createdDateTime?: string | null
  lastModifiedDateTime?: string | null
  lastEditedDateTime?: string | null
  deletedDateTime?: string | null
  subject?: string | null
  chatId?: string | null
  channelIdentity?: { teamId?: string | null; channelId?: string | null } | null
  from?: { user?: GraphIdentity | null; application?: GraphIdentity | null; device?: unknown } | null
  body?: { contentType?: string | null; content?: string | null } | null
  attachments?: GraphAttachment[] | null
  mentions?: GraphMention[] | null
  eventDetail?: unknown
  replies?: GraphMessage[]
  'replies@odata.nextLink'?: string
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'", hellip: '…', mdash: '—', ndash: '–', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', bull: '•', zwj: '\u200d', zwnj: '' }
export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+\d*);/gi, (all, e: string) => {
    if (e[0] === '#') {
      const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)
      return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : all
    }
    const v = ENTITIES[e.toLowerCase()]
    return v === undefined ? all : v
  })
}

const attr = (tag: string, name: string) => {
  const m = new RegExp(`\\b${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag)
  return m ? decodeEntities(m[2] ?? m[3] ?? m[4] ?? '') : ''
}

// What an attachment says, as words. Null: nothing worth a word (a reply's
// quote, which becomes `replyTo` instead).
function attachmentWords(a: GraphAttachment): string | null {
  const type = String(a.contentType || '')
  if (type === 'messageReference') return null
  if (type === 'reference') return `[File: ${a.name || 'a file'}]`
  if (type.startsWith('image/')) return '[Image]'
  if (type.startsWith('application/vnd.microsoft.card.')) {
    let title = ''
    try {
      const c = JSON.parse(a.content || '{}')
      title = String(c.title || c.subtitle || c.text || c.body?.find?.((b: { type?: string; text?: string }) => b?.type === 'TextBlock' && b.text)?.text || '')
    } catch {}
    title = toPlain(title).split('\n')[0].slice(0, 120)
    return title ? `[Card: ${title}]` : '[Card]'
  }
  if (type === 'meetingReference' || type === 'application/vnd.microsoft.teams.card.meeting') return '[Meeting]'
  if (a.name) return `[File: ${a.name}]`
  return null
}

// HTML to text: line breaks where the eye sees them, links as their words
// (and the address when the words aren't the address), tags gone.
function toPlain(html: string, at?: (id: string, inner: string) => string, att?: (id: string) => string): string {
  let s = html.replace(/\r\n?/g, '\n')
  // Teams' own markup first.
  s = s.replace(/<at\b([^>]*)>([\s\S]*?)<\/at>/gi, (_all, a: string, inner: string) => (at ? at(attr(`<at ${a}>`, 'id'), toPlain(inner)) : `@${toPlain(inner)}`))
  s = s.replace(/<attachment\b([^>]*)>\s*<\/attachment>|<attachment\b([^>]*)\/>/gi, (_all, a1: string, a2: string) => (att ? att(attr(`<x ${a1 || a2 || ''}>`, 'id')) : ''))
  s = s.replace(/<emoji\b[^>]*>/gi, (tag) => attr(tag, 'alt'))
  s = s.replace(/<img\b[^>]*>/gi, (tag) => {
    const alt = attr(tag, 'alt')
    // Teams' emoji arrive as images whose alt is the emoji itself.
    if (alt && /itemtype\s*=\s*["']?http:\/\/schema\.skype\.com\/Emoji/i.test(tag)) return alt
    return alt && !/^image$/i.test(alt) ? `[Image: ${alt}]` : '[Image]'
  })
  s = s.replace(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi, (_all, a: string, inner: string) => {
    const href = attr(`<a ${a}>`, 'href')
    const words = toPlain(inner).trim()
    if (!href || /^mailto:/i.test(href) && words && href.slice(7) === words) return words || href
    if (!words || words === href || href.replace(/\/$/, '') === words.replace(/\/$/, '')) return href
    return `${words} (${href})`
  })
  s = s.replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, '')
  s = s.replace(/<\s*br\s*\/?>/gi, '\n')
  s = s.replace(/<li\b[^>]*>/gi, '\n• ')
  s = s.replace(/<\/(p|div|ul|ol|h[1-6]|blockquote|pre|tr|table)>/gi, "\n").replace(/<\/li>/gi, "")
  s = s.replace(/<(p|div|ul|ol|h[1-6]|blockquote|pre|tr|table)\b[^>]*>/gi, '\n')
  s = s.replace(/<\/t[dh]>/gi, '\t')
  s = s.replace(/<[^>]+>/g, '')
  s = decodeEntities(s)
  // Tidy: no spaces at line ends, at most one blank line, none at the ends.
  return s.replace(/[ \t\u00a0]+\n/g, '\n').replace(/\n[ \t\u00a0]+/g, (m) => (m.includes('•') ? m : '\n')).replace(/\n{3,}/g, '\n\n').trim()
}

export type TeamsText = { text: string; replyTo?: string; quote?: string }

// The words of a message, with mentions resolved, and the id of the message
// it quotes, if any.
export function teamsText(m: GraphMessage): TeamsText {
  const mentions = new Map<string, GraphMention>()
  for (const x of m.mentions || []) mentions.set(String(x.id), x)
  const atts = new Map<string, GraphAttachment>()
  for (const a of m.attachments || []) if (a?.id) atts.set(String(a.id), a)
  const used = new Set<string>()
  let replyTo: string | undefined
  let quote: string | undefined
  for (const a of m.attachments || []) {
    if (a?.contentType !== 'messageReference') continue
    try {
      const c = JSON.parse(a.content || '{}')
      if (c.messageId) { replyTo = String(c.messageId); quote = toPlain(String(c.messagePreview || '')).slice(0, 200) || undefined }
    } catch {}
    if (!replyTo && a.id) replyTo = String(a.id)
    if (a.id) used.add(String(a.id))
  }
  const at = (id: string, inner: string) => {
    const x = mentions.get(id)
    const name = (x?.mentionText || '').trim() || inner.trim() || x?.mentioned?.user?.displayName || x?.mentioned?.application?.displayName || x?.mentioned?.conversation?.displayName || x?.mentioned?.tag?.displayName || ''
    return name ? `@${name}` : ''
  }
  const att = (id: string) => {
    used.add(id)
    const a = atts.get(id)
    const w = a ? attachmentWords(a) : null
    return w ? ` ${w} ` : ''
  }
  const content = String(m.body?.content || '')
  let text = m.body?.contentType === 'text' ? content.trim() : toPlain(content, at, att)
  // Attachments the body didn't place (files, often) go at the end.
  const rest = (m.attachments || []).filter((a) => !(a?.id && used.has(String(a.id)))).map(attachmentWords).filter(Boolean) as string[]
  if (rest.length) text = [text, ...rest].filter(Boolean).join(text ? '\n' : ' ')
  text = text.replace(/[ \t]{2,}/g, ' ').replace(/ +\n/g, '\n').replace(/\n +/g, '\n').trim()
  const subject = (m.subject || '').trim()
  if (subject) text = text ? `${subject}\n${text}` : subject
  return { text, ...(replyTo ? { replyTo } : {}), ...(quote ? { quote } : {}) }
}

// The Teams client's own message HTML (what its local cache holds, the
// Skype-era chat format): people named as <span itemtype=".../Mention">,
// a quoted message as <blockquote itemtype=".../Reply" itemid="<message id>">
// (the quote is left out of the words; `replyTo` says which message it was),
// emoji as <img itemtype=".../Emoji" alt="…">, files listed in
// `properties.files` (JSON) rather than in the body.
export function teamsClientText(html: string, opts: { plain?: boolean; files?: unknown } = {}): TeamsText {
  let replyTo: string | undefined
  let s = String(html || '')
  if (!opts.plain) {
    s = s.replace(/<blockquote\b([^>]*)>([\s\S]*?)<\/blockquote>/gi, (all, a: string) => {
      if (!/schema\.skype\.com\/Reply/i.test(a)) return all
      const id = attr(`<b ${a}>`, 'itemid')
      if (id && !replyTo) replyTo = id
      return ''
    })
    s = s.replace(/<span\b([^>]*)>([\s\S]*?)<\/span>/gi, (all, a: string, inner: string) => (/schema\.skype\.com\/Mention/i.test(a) ? `@${toPlain(inner)}` : all))
  }
  let text = opts.plain ? s.trim() : toPlain(s)
  // Files: a JSON list in properties.files, each with a fileName / title.
  let files: unknown = opts.files
  if (typeof files === 'string') { try { files = JSON.parse(files) } catch { files = null } }
  if (Array.isArray(files)) {
    const names = files.map((f) => (f && typeof f === 'object' ? String((f as Record<string, unknown>).fileName || (f as Record<string, unknown>).title || '') : '')).filter(Boolean)
    if (names.length) text = [text, ...names.map((n) => `[File: ${n}]`)].filter(Boolean).join('\n')
  }
  text = text.replace(/[ \t]{2,}/g, ' ').replace(/ +\n/g, '\n').replace(/\n +/g, '\n').trim()
  return { text, ...(replyTo ? { replyTo } : {}) }
}
