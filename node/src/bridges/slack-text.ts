// Slack messages as plain words. Two shapes come in: rich_text blocks (what
// people type in the Slack app) and mrkdwn text with <@U…>, <#C…|name>,
// <url|label> and &amp; escapes (bots, older messages, the `text` field).
// Blocks win when there are any, since they keep lists and quotes apart.
// Prior art: ~/labs/ambient/engine/recognizers.py (blocks_text, slack_text).

export type Names = {
  user: (id: string) => string // a member's display name, or '' when unknown
  channel: (id: string) => string // a channel's name, without '#', or ''
}

// Anything shaped like a token (Slack's xoxp-, xoxc-, xapp-…, and the other
// networks' kinds), in whatever words reach Waffles: hidden. A token pasted
// into a message, or one in the desktop app's saved state, must never reach
// the agent. One helper for every source: ../redact.ts.
import { redactSecrets } from '../redact'
export const redactTokens = redactSecrets

const unescape = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')

// mrkdwn → plain text: names for mentions and channels, labels for links.
export function mrkdwnText(text: string, names: Names): string {
  return unescape(
    String(text || '')
      .replace(/<@([UW][A-Z0-9]+)(?:\|([^>]*))?>/g, (_, id, label) => `@${names.user(id) || label || id}`)
      .replace(/<#([CGD][A-Z0-9]+)(?:\|([^>]*))?>/g, (_, id, label) => `#${label || names.channel(id) || id}`)
      .replace(/<!subteam\^[A-Z0-9]+(?:\|([^>]*))?>/g, (_, label) => (label ? (label.startsWith('@') ? label : `@${label}`) : '@group'))
      .replace(/<!(here|channel|everyone)(?:\|[^>]*)?>/g, '@$1')
      .replace(/<!date\^\d+\^[^|>]*\|([^>]*)>/g, '$1')
      .replace(/<((?:https?|mailto|tel):[^|>]+)(?:\|([^>]+))?>/g, (_, url, label) => label || url.replace(/^mailto:/, '')),
  )
}

function emoji(e: any): string {
  const u = String(e?.unicode || '')
  if (/^[0-9a-f]{2,6}(-[0-9a-f]{2,6})*$/i.test(u)) {
    try { return String.fromCodePoint(...u.split('-').map((h) => parseInt(h, 16))) } catch {}
  }
  return `:${e?.name || ''}:`
}

function inline(el: any, names: Names): string {
  switch (el?.type) {
    case 'text': return String(el.text || '')
    case 'link': return String(el.text || el.url || '')
    case 'user': return `@${names.user(el.user_id) || el.user_id}`
    case 'usergroup': return '@group'
    case 'channel': return `#${names.channel(el.channel_id) || el.channel_id}`
    case 'emoji': return emoji(el)
    case 'broadcast': return `@${el.range || 'here'}`
    case 'date': return String(el.fallback || '')
    case 'team': return ''
    case 'color': return String(el.value || '')
    default: return Array.isArray(el?.elements) ? el.elements.map((x: any) => inline(x, names)).join('') : String(el?.text || '')
  }
}

function element(el: any, names: Names): string {
  const inner = () => (el.elements || []).map((x: any) => inline(x, names)).join('')
  switch (el?.type) {
    case 'rich_text_section': return inner()
    case 'rich_text_preformatted': return '```\n' + inner() + '\n```'
    case 'rich_text_quote': return inner().split('\n').map((l: string) => `> ${l}`).join('\n')
    case 'rich_text_list': {
      const pad = '  '.repeat(Number(el.indent) || 0)
      const start = Number(el.offset) || 0
      return (el.elements || []).map((s: any, i: number) => `${pad}${el.style === 'ordered' ? `${start + i + 1}.` : '•'} ${element(s, names)}`).join('\n')
    }
    default: return inline(el, names)
  }
}

// Plain text of rich_text blocks; '' when there are none (use the text field then).
export function blocksText(blocks: unknown, names: Names): string {
  if (!Array.isArray(blocks)) return ''
  const out: string[] = []
  for (const b of blocks as any[]) {
    if (b?.type !== 'rich_text') continue
    const parts: string[] = []
    for (const el of b.elements || []) parts.push(element(el, names))
    // A section usually ends in its own newline; join without doubling them.
    out.push(parts.reduce((acc, p) => (!acc ? p : acc.endsWith('\n') || p.startsWith('\n') ? acc + p : `${acc}\n${p}`), ''))
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim()
}

// The words of a Slack message: its blocks, else its text, then a line per
// shared file ("[File] notes.pdf"), else what a bot's attachment says.
export function messageText(m: any, names: Names): string {
  let text = blocksText(m?.blocks, names) || mrkdwnText(m?.text || '', names).trim()
  const files = Array.isArray(m?.files) ? m.files : []
  const fileLines = files.map((f: any) => `[${/^image\//.test(String(f?.mimetype || '')) ? 'Image' : 'File'}] ${f?.title || f?.name || 'a file'}`)
  if (fileLines.length) text = [text, ...fileLines].filter(Boolean).join('\n')
  if (!text && Array.isArray(m?.attachments) && m.attachments.length) {
    const a = m.attachments[0]
    text = mrkdwnText(String(a?.fallback || a?.text || a?.title || ''), names).trim()
  }
  return redactTokens(text)
}
