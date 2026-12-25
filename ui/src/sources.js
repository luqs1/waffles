// The menu's rows for the sources that came after WhatsApp and Slack (Teams,
// email, Discord, iMessage): what each row says, from the node's word on that bridge. A row
// appears only when the node has the bridge (it reports a `mode`); nothing
// here switches anything on.

export const MORE_SOURCES = ['teams', 'email', 'discord', 'imessage']

// Which computer this is, in one word: 'Mac' in the Mac app's web view (and when there is
// no browser to ask, as in tests); 'computer' on Windows, Linux and anything else.
export function machineWord(ua = globalThis.navigator?.userAgent || '') {
  return !ua || /Macintosh|Mac OS X/.test(ua) ? 'Mac' : 'computer'
}
// A Linux desktop (not Android): WhatsApp and Teams have no app there to read.
export function onLinux(ua = globalThis.navigator?.userAgent || '') {
  return /Linux|X11/.test(ua) && !/Android|CrOS/.test(ua)
}

const NAME = { teams: 'Teams', email: 'Email', discord: 'Discord', imessage: 'iMessage' }
const APP = { teams: 'Teams', email: 'Mail', discord: 'Discord', imessage: 'Messages' }

// { title, note, linked, here, browser } or null for no row. Every row connects from
// this window. `here`: a click asks the node to connect (it answers with what is
// missing if the app isn't on this computer). `browser`: connecting is a sign-in
// page the window opens (Teams through Microsoft, Gmail). Neither: only the
// desktop app can connect it, and the card says so.
export function sourceRow(n, b, { THIS = 'this Mac', note = '' } = {}) {
  if (!b || (!b.mode && (b.status || 'unlinked') === 'unlinked')) return null
  const name = NAME[n] || n
  const st = b.status || 'unlinked'
  if (st === 'linked') {
    // Discord's account is a number; its name reads better.
    const who = (n === 'discord' ? b.accountName : b.account) || (Array.isArray(b.accounts) ? b.accounts.filter((a) => a.on).map((a) => a.address || a.id).join(', ') : '')
    return { title: name, linked: true, here: true, note: note || (who ? `Getting messages · ${who}` : 'Connected') }
  }
  const browser = b.mode !== 'local' || (n === 'email' && !b.available)
  if (st === 'linking') return { title: `Connect ${name}`, linked: false, here: true, browser, note: 'Waiting for you to finish signing in' }
  // On a Mac, only Waffles for Mac reads other apps: say so rather than offer a click that fails.
  if (/_needs_(app|access)$/.test(String(b.error?.code || b.problem || ''))) return { title: `Connect ${name}`, linked: false, here: false, note: THIS === 'this Mac' ? 'Needs Waffles for Mac' : 'Needs the Waffles app' }
  if (browser) return { title: `Connect ${name}`, linked: false, here: true, browser: true, note: n === 'email' ? 'Sign in with Google' : 'Sign in with Microsoft' }
  if (b.available) return { title: `Connect ${name}`, linked: false, here: true, note: `Uses ${APP[n] || name} on ${THIS}` }
  return { title: `Connect ${name}`, linked: false, here: true, note: `Needs ${APP[n] || name} on ${THIS}` }
}
