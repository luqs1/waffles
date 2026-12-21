// Small inline glyphs. Network marks are simplified so they read at 10–14px.
const svg = (size, body, extra = '') => `<svg width="${size}" height="${size}" viewBox="0 0 16 16" aria-hidden="true" ${extra}>${body}</svg>`

export const NETWORKS = {
  waffles: { name: 'Waffles', color: 'var(--accent)' },
  whatsapp: { name: 'WhatsApp', color: '#25D366', ink: '#0B7A3B', inkDark: '#4BDB83', tint: 'rgba(37,211,102,.13)' },
  slack: { name: 'Slack', color: '#4A154B', ink: '#611f69', inkDark: '#E3A6E5', tint: 'rgba(97,31,105,.10)' },
  imessage: { name: 'iMessage', color: '#0A84FF', ink: '#0062CC', inkDark: '#5AB0FF', tint: 'rgba(10,132,255,.11)' },
  telegram: { name: 'Telegram', color: '#2AABEE', ink: '#1A7FB5', inkDark: '#6CC6F5', tint: 'rgba(42,171,238,.12)' },
  teams: { name: 'Teams', color: '#5B5FC7', ink: '#4B53BC', inkDark: '#A8ACF0', tint: 'rgba(91,95,199,.11)' },
  email: { name: 'Email', color: '#5F6B7A', ink: '#47505C', inkDark: '#B4BEC9', tint: 'rgba(95,107,122,.12)' },
  discord: { name: 'Discord', color: '#5865F2', ink: '#4752C4', inkDark: '#A5ADF8', tint: 'rgba(88,101,242,.11)' },
}

export function netGlyph(net, size = 12) {
  if (net === 'whatsapp')
    return svg(size, `<path fill="currentColor" d="M8 1.2a6.7 6.7 0 0 0-5.8 10.1L1.3 14.7l3.5-.9A6.7 6.7 0 1 0 8 1.2Zm0 1.3a5.4 5.4 0 1 1-2.8 10l-.2-.1-2 .5.5-2-.1-.2A5.4 5.4 0 0 1 8 2.5Z"/><path fill="currentColor" d="M5.9 4.8c-.1-.3-.3-.3-.4-.3h-.4a.8.8 0 0 0-.6.3c-.2.2-.8.7-.8 1.8s.8 2.1.9 2.2c.1.2 1.6 2.5 3.9 3.4 1.9.8 2.3.6 2.7.6.4 0 1.3-.5 1.5-1.1.2-.5.2-1 .1-1.1l-.4-.2-1.4-.7c-.2-.1-.3-.1-.5.1l-.6.8c-.1.1-.2.2-.4.1a4.5 4.5 0 0 1-2.3-2c-.2-.3.2-.3.5-1 .1-.1 0-.2 0-.3l-.7-1.6Z"/>`)
  if (net === 'slack')
    return svg(size, `<g fill="currentColor"><rect x="6.2" y="1" width="2.3" height="6" rx="1.15"/><rect x="9" y="6.2" width="6" height="2.3" rx="1.15"/><rect x="7.5" y="9" width="2.3" height="6" rx="1.15"/><rect x="1" y="7.5" width="6" height="2.3" rx="1.15"/><circle cx="11.9" cy="3.3" r="1.15"/><circle cx="12.7" cy="11.9" r="1.15"/><circle cx="4.1" cy="12.7" r="1.15"/><circle cx="3.3" cy="4.1" r="1.15"/></g>`)
  if (net === 'imessage')
    return svg(size, `<path fill="currentColor" d="M8 2C4.4 2 1.5 4.3 1.5 7.2c0 1.7 1 3.2 2.5 4.1-.1.9-.6 1.8-1.2 2.4 1.4 0 2.6-.6 3.4-1.3.6.1 1.2.2 1.8.2 3.6 0 6.5-2.3 6.5-5.4S11.6 2 8 2Z"/>`)
  if (net === 'telegram')
    return svg(size, `<path fill="currentColor" d="M14.5 2.3 1.9 7.2c-.8.3-.8.8 0 1l3.2 1 1.2 3.8c.2.4.3.5.6.5s.4-.1.6-.3l1.6-1.5 3.2 2.4c.6.3 1 .2 1.2-.5l2.1-10c.2-.9-.3-1.3-1.1-1Zm-2 2.4-6 5.4-.3 2.6-1-3.3 7.1-4.5c.3-.2.5 0 .2.2Z"/>`)
  if (net === 'teams')
    return svg(size, `<circle fill="currentColor" cx="12.2" cy="4.2" r="1.7"/><path fill="currentColor" d="M10.6 6.6h3.6c.5 0 .8.4.8.8v3.2a2.2 2.2 0 0 1-3.6 1.7Z"/><path fill="currentColor" fill-rule="evenodd" d="M2.4 3.2h6.8a1.4 1.4 0 0 1 1.4 1.4v6.8a1.4 1.4 0 0 1-1.4 1.4H2.4A1.4 1.4 0 0 1 1 11.4V4.6a1.4 1.4 0 0 1 1.4-1.4ZM3.4 5.6v1.2h1.8V11h1.2V6.8h1.8V5.6Z"/>`)
  if (net === 'email')
    return svg(size, `<path fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" d="M2 4h12v8H2z"/><path fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" d="m2.3 4.3 5.7 4.4 5.7-4.4"/>`)
  if (net === 'discord')
    return svg(size, `<path fill="currentColor" fill-rule="evenodd" d="M13.4 3.4a12.6 12.6 0 0 0-3.1-1l-.4.8a11.6 11.6 0 0 0-3.8 0l-.4-.8a12.6 12.6 0 0 0-3.1 1C.6 6.3.1 9.1.3 11.9a12.7 12.7 0 0 0 3.8 1.9l.8-1.3a8.2 8.2 0 0 1-1.3-.6l.3-.2a9 9 0 0 0 7.8 0l.3.2-1.3.6.8 1.3a12.7 12.7 0 0 0 3.8-1.9c.3-3.2-.5-6-2-8.5ZM5.6 10.2c-.8 0-1.4-.7-1.4-1.6S4.8 7 5.6 7 7 7.7 7 8.6s-.6 1.6-1.4 1.6Zm4.8 0c-.8 0-1.4-.7-1.4-1.6S9.6 7 10.4 7s1.4.7 1.4 1.6-.6 1.6-1.4 1.6Z"/>`)
  return ''
}

export const I = {
  clip: svg(16, '<path d="M13 7.5 8.2 12.3a3.2 3.2 0 0 1-4.5-4.5l5-5a2.1 2.1 0 0 1 3 3l-5 5a1 1 0 0 1-1.5-1.5L9.7 4.8" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>'),
  back: svg(16, '<path d="M10 3 5 8l5 5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>'),
  plus: svg(15, '<path d="M8 3v10M3 8h10" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>'),
  search: svg(15, '<circle cx="7" cy="7" r="4.6" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="m10.5 10.5 3 3" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>'),
  expand: svg(14, '<path d="M9.5 2.5h4v4M13.5 2.5 9 7M6.5 13.5h-4v-4M2.5 13.5 7 9" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>'),
  close: svg(14, '<path d="m4 4 8 8M12 4l-8 8" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>'),
  send: svg(13, '<path d="M8 13V3M3.5 7.5 8 3l4.5 4.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>'),
  reply: svg(13, '<path d="M6.5 4 2.5 8l4 4M3 8h6.5a4 4 0 0 1 4 4v.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>'),
  pin: svg(9, '<path fill="currentColor" d="M10 1.5 14.5 6l-2 .6-2.8 2.8.3 3.1-1.5 1.5L5.6 11 2 14.6 1.4 14 5 10.4 2 7.5 3.5 6l3.1.3L9.4 3.5Z"/>'),
  link: svg(16, '<path d="M6.8 9.2a2.6 2.6 0 0 0 3.7 0l2.2-2.2a2.6 2.6 0 0 0-3.7-3.7l-.9.9M9.2 6.8a2.6 2.6 0 0 0-3.7 0L3.3 9a2.6 2.6 0 0 0 3.7 3.7l.9-.9" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>'),
  chev: svg(12, '<path d="m6 3.5 4.5 4.5L6 12.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>'),
  warn: svg(13, '<path d="M8 1.8 15 14H1Z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/><path d="M8 6.2v3.6" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/><circle cx="8" cy="11.8" r=".9" fill="currentColor"/>'),
  smile: svg(15, '<circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" stroke-width="1.4"/><circle cx="6" cy="6.8" r=".9" fill="currentColor"/><circle cx="10" cy="6.8" r=".9" fill="currentColor"/><path d="M5.6 9.6a2.8 2.8 0 0 0 4.8 0" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>'),
  cal: svg(16, '<rect x="2.5" y="3.5" width="11" height="10" rx="2" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M2.5 6.8h11M5.5 2v3M10.5 2v3" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>'),
  check: svg(13, '<path d="m3 8.5 3 3 7-7" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>'),
}
