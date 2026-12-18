// The menu's rows for the sources that came after WhatsApp and Slack (Teams,
// email): what each row says, from the node's word on that bridge. A row
// appears only when the node has the bridge (it reports a `mode`); nothing
// here switches anything on.

export const MORE_SOURCES = ['teams', 'email']

const NAME = { teams: 'Teams', email: 'Email' }
const APP = { teams: 'Teams', email: 'Mail' }
// Where a source that this window can't connect is connected instead.
export const CLI = { teams: 'yap teams link', email: 'yap email connect gmail' }

// { title, note, linked, here } or null for no row. `here`: connecting is one
// click in this window (the app's own copy on this computer); otherwise the
// row points at the terminal command.
export function sourceRow(n, b, { THIS = 'this Mac', note = '' } = {}) {
  if (!b || (!b.mode && (b.status || 'unlinked') === 'unlinked')) return null
  const name = NAME[n] || n
  const st = b.status || 'unlinked'
  if (st === 'linked') {
    const who = b.account || (Array.isArray(b.accounts) ? b.accounts.filter((a) => a.on).map((a) => a.address || a.id).join(', ') : '')
    return { title: name, linked: true, here: true, note: note || (who ? `Reading ${who}` : 'Connected') }
  }
  if (st === 'linking') return { title: `Connect ${name}`, linked: false, here: false, note: 'Waiting for you to finish signing in' }
  // On a Mac, only Waffles for Mac reads other apps: say so rather than offer a click that fails.
  if (/_needs_(app|access)$/.test(String(b.error?.code || b.problem || ''))) return { title: `Connect ${name}`, linked: false, here: false, note: 'Needs Waffles for Mac' }
  if (b.mode === 'local' && b.available) return { title: `Connect ${name}`, linked: false, here: true, note: `Uses ${APP[n] || name} on ${THIS}` }
  return { title: `Connect ${name}`, linked: false, here: false, note: n === 'email' ? 'Gmail: from a terminal' : 'Sign in from a terminal' }
}
