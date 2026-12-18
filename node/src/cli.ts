#!/usr/bin/env bun
// yap: the Waffles node's command line.
//
//   waffles login                     link this Mac to your Waffles account
//   waffles status                    signed in? node running? connected?
//   waffles open                      open the sidebar in your browser
//   waffles mcp                       stdio MCP server for Claude Code / Codex CLI
//   waffles contacts [whatsapp [name]] who you can message
//   waffles invite                    make an invite link for someone new
//   waffles whatsapp status           what Waffles has of your WhatsApp, and whether it is keeping up
//   waffles whatsapp reimport         read WhatsApp history again (--days N, --all, --per-chat N, --chats N)
//   waffles slack link|status|unlink|reimport|manifest  read Slack: from the Slack app on this computer, or through an app you create
//   waffles teams link|status|reimport|unlink  read your Teams chats and channels (read-only)
//   waffles email status | connect gmail | disconnect <account>   (only with YAP_EMAIL=1: not in releases)
//   waffles logout                    unlink this Mac
//   waffles service install|uninstall|restart  run the node at login (launchd, systemd --user on Linux,
//                                 a Run entry and `waffles supervise` on Windows)
//   waffles daemon                    run the node in the foreground

import { appendFileSync, existsSync, openSync, readSync, closeSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { localClient } from './client'
import { findMacApp, LAUNCH_LABEL } from './mac'
import { collapsing } from './log'
import { login, logout, openInBrowser } from './login'
import { ensureHome, loadConfig, localToken, yapHome, settleServer } from './paths'
import { serverApi } from './server-api'
import { installService, isWindows, label as serviceLabel, lingerHint, serviceInstalled, startWindows, stopWindows, supervisorPid, uninstallService, unitName } from './service'

const THIS = process.platform === 'darwin' ? 'this Mac' : 'this computer'
const HELP = `Waffles: messages beside your agent (the command is waffles; yap works too)

  waffles login                  link ${THIS} to your Waffles account
  waffles status                 check that everything's running
  waffles open                   open your chats in the browser
  waffles contacts               list the people you can message
                                   waffles contacts whatsapp [name]
  waffles invite                 make an invite link for someone new
  waffles mcp                    MCP server for Claude Code and Codex
                                   claude mcp add waffles -- waffles mcp
  waffles whatsapp status        what Waffles has of your WhatsApp
  waffles whatsapp reimport      read WhatsApp history again
                                   --days N (only the last N days), --all,
                                   --per-chat N, --chats N
  waffles slack link             bring in your Slack (read-only)
  waffles slack status|unlink|reimport
  waffles teams link             read your Teams chats here (reply in Teams)
                                   --chats-only, --device (no browser here)
  waffles teams status|reimport|unlink
  waffles teams inspect          what the Teams app keeps on this computer
                                   (counts only, no messages)
${process.env.YAP_EMAIL === '1' ? `  waffles email status           your mail accounts, and which are read
  waffles email connect gmail    add a Gmail account (opens Google's consent page)
` : ''}  waffles agent on|off|status    your always-on agent (off until you turn it on)
  waffles agent log              what it did, turn by turn, and what it cost
  waffles agent tell "<something>"   tell it what you're up to (--share close|team|group|private)
  waffles agent picture          what it thinks you care about now, and who may hear of each
  waffles agent audit <person>   what it shared with them and got from them
  waffles agent share <person> auto|answers|off
  waffles agent set --model sonnet --turns 30 --usd 1.5 --quiet 22-8 --calendar <ics>
  waffles digest                 what your agent picked up for you (seen: mark read)
  waffles logout                 unlink ${THIS}
  waffles service install|uninstall  start Waffles when you log in
  waffles service restart        restart the node
  waffles daemon                 run the node in this terminal
`

// `waffles supervise --home <dir>`: the Windows Run entry can't set YAP_HOME, so it names the home.
const argv = process.argv.slice(2)
const homeArg = argv[0] === 'supervise' && argv.indexOf('--home') > 0 ? argv[argv.indexOf('--home') + 1] : undefined
if (homeArg) process.env.YAP_HOME = resolve(homeArg)
const home = ensureHome(yapHome())
const say = (s = '') => console.log(s)

async function daemon(args: string[] = []) {
  // On a Mac with yapping.app, the app runs the node (and only its node reads
  // WhatsApp: mac.ts). A second node here would hold the port and leave the
  // app with nothing to do. --here runs one anyway (without WhatsApp).
  if (process.platform === 'darwin' && !process.env.YAP_APP && !args.includes('--here')) {
    const app = findMacApp(home)
    // An older login agent (a bare `waffles daemon`) still starting us: run, but
    // without WhatsApp, and say how to hand over (exiting would only make
    // launchd start us again every ten seconds).
    if (app && (process.env.XPC_SERVICE_NAME || '').startsWith(LAUNCH_LABEL)) {
      console.log(`yapping.app is installed at ${app.bundle}: it should run the node. Run \`waffles service install\` once and login starts the app instead. Until then this node runs without WhatsApp.`)
    } else if (app) {
      console.error(`yapping.app runs the node on ${THIS}. Start it with:  open -a "${app.bundle}"\n(To run a node in this terminal anyway, without WhatsApp: waffles daemon --here)`)
      process.exit(1)
    }
  }
  const { startNode } = await import('./node')
  const { claimApi } = await import('./api')
  const stamp = () => new Date().toISOString().slice(0, 19).replace('T', ' ')
  // The same line over and over is written once, with a count (log.ts).
  const log = collapsing((line) => console.log(stamp(), line))
  // Claim the port first: it's the lock that keeps two nodes off one home.
  let node: Awaited<ReturnType<typeof startNode>> | null = null
  const claim = await claimApi({ node: () => node, token: localToken(home), home, log }).catch((e) => {
    console.error(`No free port for the local API (${(e as Error).message}).`)
    process.exit(1)
  })
  if ('running' in claim) {
    console.error(`A Waffles node is already running for ${home} at ${claim.running}.`)
    process.exit(1)
  }
  const { api } = claim
  node = await startNode({ home, log })
  log(`Waffles node ${home} → http://127.0.0.1:${api.port} (server ${node.config.server})`)
  const bye = async () => {
    api.stop()
    await node?.stop()
    process.exit(0)
  }
  process.on('SIGINT', bye)
  process.on('SIGTERM', bye)
}

const num = (n: unknown) => Number(n || 0).toLocaleString('en-GB')
function ago(ts: number) {
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000))
  if (s < 90) return `${s} second${s === 1 ? '' : 's'} ago`
  if (s < 5400) return `${Math.round(s / 60)} minutes ago`
  if (s < 48 * 3600) return `${Math.round(s / 3600)} hours ago`
  return `${Math.round(s / 86400)} days ago`
}
const logFile = () => join(home, 'daemon.log')
// The end of the daemon's log: what a node too busy to answer was last doing.
function lastLogLine(): string {
  try {
    const size = statSync(logFile()).size
    const fd = openSync(logFile(), 'r')
    const buf = Buffer.alloc(Math.min(size, 4096))
    readSync(fd, buf, 0, buf.length, size - buf.length)
    closeSync(fd)
    return buf.toString('utf8').trim().split('\n').pop() || ''
  } catch { return '' }
}

// A node that is running but slow to answer is "busy", never "not running":
// nobody should be told to reinstall something that is working hard.
function nodeLine(h: Awaited<ReturnType<ReturnType<typeof localClient>['health']>>): string {
  if (h.ok) return `Node: running (v${h.version}${h.pid ? `, pid ${h.pid}` : ''}), ${h.connected ? 'connected' : 'not connected to the server yet'}${h.busy ? `; ${h.busy}` : ''}`
  if (h.busy) {
    const last = lastLogLine()
    return `Node: busy (pid ${h.pid} is running, but too busy to answer just now). Give it a moment and ask again.${last ? `\n  Last in its log: ${last}` : ''}${existsSync(logFile()) ? `\n  Log: ${logFile()}` : ''}`
  }
  return serviceInstalled(home)
    ? 'Node: not running, though it is set to start at login. Run `waffles service restart`.'
    : 'Node: not running. Run `waffles service install` to start it now and at every login, or `waffles daemon` to run it in this terminal.'
}

// One network's line(s) for `waffles status` and `waffles whatsapp status`.
function whatsappLines(s: any, full = false): string[] {
  if (!s || s.status === 'unlinked' || !s.status) return full ? [s?.error?.message ? `WhatsApp: not connected. ${s.error.message}` : 'WhatsApp: not connected.'] : []
  if (s.status === 'linking') return ['WhatsApp: waiting to be linked.']
  const out: string[] = []
  const how = s.mode === 'local' ? `reading the WhatsApp app on ${THIS}${s.readOnly ? ' (reply in WhatsApp itself)' : ''}` : 'a linked device'
  out.push(`WhatsApp: connected${s.account ? ` as ${s.account}` : ''}, ${how}`)
  // Windows: who wrote, when and where, but not the words (WhatsApp for Windows encrypts them).
  if (s.activityOnly) out.push(`  ${s.note || 'Activity only: no message text on this computer.'}`)
  if (s.here) out.push(`  Here: ${num(s.here.chats)} chats, ${num(s.here.messages)} messages`)
  // The first import is all of WhatsApp's history: on a big account that is a while, so say what is going on.
  if (s.importing) out.push(`  Importing all your WhatsApp history, newest chats first: ${num(s.importing.done)} of ${num(s.importing.total)} messages`, '  Recent chats are already here. It carries on in the background, and after a restart picks up where it stopped.')
  else if (full && s.imported) out.push(`  Last import: ${num(s.imported.messages)} messages from ${num(s.imported.chats)} chats, ${ago(s.imported.at)}`)
  if (s.waiting) out.push(`  Waiting: ${s.waiting}`)
  if (s.error?.message) out.push(`  Problem: ${s.error.message}`)
  if (s.stalled?.message) out.push(`  Not updating: ${s.stalled.message}`)
  else if (s.lastChangeAt && (full || Date.now() - s.lastChangeAt > 3600_000)) out.push(`  WhatsApp last changed ${ago(s.lastChangeAt)}`)
  return out
}

function slackLines(s: any, full = false): string[] {
  if (!s || s.status !== 'linked') return full ? [s?.error?.message ? `Slack: not connected. ${s.error.message}` : 'Slack: not connected. Run `waffles slack link`.'] : []
  const out = [`Slack: reading ${s.account || 'your workspace'} (read-only: reply in Slack itself)`]
  for (const w of s.workspaces || []) {
    if ((s.workspaces || []).length > 1 || full) out.push(`  ${w.name}: ${num(w.conversations)} conversations, ${w.source === 'desktop' ? `from the Slack app on ${THIS}` : w.realtime ? (w.live ? 'live' : 'live connection reconnecting') : 'checked every so often'}${w.error ? `. Problem: ${w.error.message}` : ''}`)
  }
  if (s.here) out.push(`  Here: ${num(s.here.chats)} chats, ${num(s.here.messages)} messages`)
  if (s.importing) out.push(`  Importing history: ${num(s.importing.done)} of ${num(s.importing.total)} conversations`)
  else if (full && s.imported) out.push(`  Last import: ${num(s.imported.messages)} messages from ${num(s.imported.chats)} conversations, ${ago(s.imported.at)}`)
  if (s.waiting) out.push(`  Waiting: ${s.waiting}`)
  if (s.error?.message && !(s.workspaces || []).some((w: any) => w.error)) out.push(`  Problem: ${s.error.message}`)
  if (s.stalled?.message) out.push(`  ${s.stalled.message}`)
  return out
}

// Lines typed (or piped) in, the typing hidden: tokens never show on screen.
function secretLines() {
  const it = (console as unknown as AsyncIterable<string>)[Symbol.asyncIterator]()
  return async (prompt: string): Promise<string> => {
    const tty = !!process.stdin.isTTY
    if (tty) { process.stdout.write(prompt); Bun.spawnSync(['stty', '-echo'], { stdin: 'inherit' }) }
    try {
      const r = await it.next()
      return r.done ? '' : String(r.value).trim()
    } finally {
      if (tty) { Bun.spawnSync(['stty', 'echo'], { stdin: 'inherit' }); process.stdout.write('\n') }
    }
  }
}

async function slack(sub: string | undefined, args: string[]) {
  if (sub === 'manifest') {
    const { slackCreateAppUrl, slackManifest } = await import('./bridges/slack-manifest')
    // --link: Slack's "create an app" page with this manifest filled in.
    if (args.includes('--link')) return say(slackCreateAppUrl())
    return say(JSON.stringify(slackManifest(), null, 2))
  }
  const local = localClient({ home })
  const h = await local.health()
  if (!h.ok) return say(nodeLine(h))
  const st = () => local.rpc('bridge', { op: 'status', network: 'slack' })
  if (sub === 'status' || sub === undefined) { for (const l of slackLines(await st(), true)) say(l); return }
  if (sub === 'link') {
    const before = await st()
    const app = args.includes('--app') || args.includes('--add')
    // Local first: the Slack app's own cache on this computer, when it's here (no token).
    const r = await local.rpc('bridge', { op: 'link', network: 'slack' }).catch((e) => ({ status: 'error', message: (e as Error).message }))
    if (r.status === 'error') say(`Couldn't read the Slack app on ${THIS}: ${r.message}`)
    const ask = secretLines()
    if (r.status === 'linked' && !app) {
      if (before.status !== 'linked' && r.mode === 'local') {
        say(`Reading ${r.account} from the Slack app on ${THIS}: your recent conversations, as they come in while Slack is open. Nothing to paste.`)
        say('For older history and messages the instant they arrive, add a small Slack app: waffles slack link --app')
      } else say(`Slack is already connected (${r.account}). For full history, or another workspace: waffles slack link --app`)
      return
    }
    const { slackCreateAppUrl, SLACK_STEPS } = await import('./bridges/slack-manifest')
    const url = r.manifestUrl || slackCreateAppUrl()
    if (process.stdin.isTTY) {
      say('Waffles reads Slack through a small app you create in your workspace. It can only read, and messages go')
      say(`from Slack straight to ${THIS}.\n`)
      say(`1. ${SLACK_STEPS[0]}\n   ${url}\n`)
      SLACK_STEPS.slice(1).forEach((s, i) => say(`${i + 2}. ${s}\n`))
      if (args.includes('--open')) openInBrowser(url)
    }
    const token = await ask('User OAuth Token (xoxp-…): ')
    if (!token) return say('Nothing pasted; Slack is not connected.')
    const appToken = await ask('App-level token (xapp-…, optional, press Return to skip): ')
    try {
      const done = await local.rpc('bridge', { op: 'link', network: 'slack', token, ...(appToken ? { appToken } : {}) })
      say(`Connected ${done.account}. ${done.realtime ? 'New messages come in as they arrive.' : 'New messages come in every so often (add an app-level token for real time).'}`)
      say('History is coming in now: `waffles slack status` shows how far it is.')
    } catch (e) {
      say(`Couldn't connect Slack: ${(e as Error).message}`)
      process.exitCode = 1
    }
    return
  }
  if (sub === 'unlink') {
    const s = await st()
    const name = args[0]
    const w = name ? (s.workspaces || []).find((x: any) => x.team === name || x.name.toLowerCase() === name.toLowerCase()) : null
    if (name && !w) return say(`No Slack workspace called "${name}" here. Connected: ${(s.workspaces || []).map((x: any) => x.name).join(', ') || 'none'}.`)
    await local.rpc('bridge', { op: 'unlink', network: 'slack', ...(w ? { team: w.team } : {}) })
    return say(`Stopped reading ${w ? w.name : 'Slack'}. Its key is deleted from ${THIS}; what came in stays. To remove the app itself, open your workspace's app settings in Slack.`)
  }
  if (sub === 'reimport') {
    const all = args.includes('--all')
    const days = flag(args, '--days')
    if (days !== undefined && !/^\d+$/.test(days)) return say('--days takes a number of days, like --days 30. For everything, use --all.')
    const r = await local.rpc('bridge', { op: 'reimport', network: 'slack', ...(all ? { all: true } : {}), ...(days !== undefined ? { days: Number(days) } : {}), ...(flag(args, '--per-chat') ? { perChat: Number(flag(args, '--per-chat')) } : {}) })
    return say(`Reading Slack again: ${num(r.total)} conversations${all ? ' (all history)' : days !== undefined ? ` (the last ${days} days)` : ''}. What is already here is left as it is. \`waffles slack status\` shows how far it is.`)
  }
  say('Usage: waffles slack link [--app] [--open] | waffles slack status | waffles slack unlink [workspace] | waffles slack reimport [--days N | --all] | waffles slack manifest [--link]')
}

// Teams' line(s) for `waffles status` and `waffles teams status`.
function teamsLines(s: any, full = false): string[] {
  if (!s || s.status === 'unlinked' || !s.status) return full || s?.reason === 'signed_out' ? [s?.error?.message ? `Teams: not connected. ${s.error.message}` : 'Teams: not connected. `waffles teams link` to read your Teams chats here.'] : []
  if (s.status === 'linking') return ['Teams: waiting for you to finish signing in.']
  const out = [s.mode === 'local' ? `Teams: reading the Teams app on ${THIS}${s.account ? ` (${s.account})` : ''}, read-only (reply in Teams itself)` : `Teams: connected${s.account ? ` as ${s.account}` : ''} through Microsoft, read-only (reply in Teams itself)`]
  if (s.here) out.push(`  Here: ${num(s.here.chats)} chats and channels, ${num(s.here.messages)} messages`)
  if (s.importing) out.push(`  Importing history: ${num(s.importing.done)} of at most ${num(s.importing.total)} messages`)
  else if (full && s.imported) out.push(`  Last import: ${num(s.imported.messages)} messages from ${num(s.imported.chats)} chats and channels, ${ago(s.imported.at)}`)
  if (s.warning) out.push(`  Note: ${s.warning}`)
  if (s.waiting) out.push(`  Waiting: ${s.waiting}`)
  if (s.error?.message) out.push(`  Problem: ${s.error.message}`)
  if (s.stalled?.message) out.push(`  Not updating: ${s.stalled.message}`)
  if (s.mode === 'local' && full) out.push("  Only what the Teams app has loaded is here. For a work account, this reads your organization's Teams data without your organization approving an app.")
  return out
}

async function status() {
  const cfg = loadConfig(home)
  const local = localClient({ home })
  const h = await local.health()
  say(cfg.user ? `Signed in as ${cfg.user.name}${cfg.user.email ? ` <${cfg.user.email}>` : ''}` : 'Not signed in. Run `waffles login`.')
  say(`Server: ${cfg.server}`)
  say(nodeLine(h))
  if (!h.ok) return
  try {
    const s = await local.rpc('status')
    if (s.outbox) say(`Waiting to send: ${s.outbox}`)
    if (s.agent) say(agentLine(s.agent))
    const wa = s.bridges?.whatsapp
    if (wa && s.signedIn) for (const l of whatsappLines(await local.rpc('bridge', { op: 'status', network: 'whatsapp' }).catch(() => wa))) say(l)
    else if (wa?.available) say(`WhatsApp: found on ${THIS}; it starts coming in once you sign in (\`waffles login\`).`)
    else if (wa?.available === false && isWindows()) say("WhatsApp: WhatsApp for Windows isn't on this computer. Once it is (and signed in), Waffles shows who wrote, when and where; not the words, which WhatsApp encrypts here.")
    const sl = s.bridges?.slack
    if (sl && s.signedIn) for (const l of slackLines(await local.rpc('bridge', { op: 'status', network: 'slack' }).catch(() => sl))) say(l)
    if (s.bridges?.teams && s.signedIn) for (const l of teamsLines(await local.rpc('bridge', { op: 'status', network: 'teams' }).catch(() => s.bridges.teams))) say(l)
  } catch {}
}

const flag = (args: string[], name: string) => {
  const i = args.indexOf(name)
  return i >= 0 ? args[i + 1] : undefined
}

async function whatsapp(sub: string | undefined, args: string[]) {
  const local = localClient({ home })
  const h = await local.health()
  if (!h.ok) return say(nodeLine(h))
  if (sub === 'status' || sub === undefined) {
    const s = await local.rpc('bridge', { op: 'status', network: 'whatsapp' })
    for (const l of whatsappLines(s, true)) say(l)
    return
  }
  if (sub === 'reimport') {
    const all = args.includes('--all')
    const days = flag(args, '--days')
    if (days !== undefined && !/^\d+$/.test(days)) return say('--days takes a number of days, like --days 90. For everything, use --all.')
    const r = await local.rpc('bridge', { op: 'reimport', network: 'whatsapp', ...(all ? { all: true } : {}), ...(days !== undefined ? { days: Number(days) } : {}), ...(flag(args, '--per-chat') ? { perChat: Number(flag(args, '--per-chat')) } : {}), ...(flag(args, '--chats') ? { chats: Number(flag(args, '--chats')) } : {}) })
    say(`Reading WhatsApp again: ${num(r.total)} messages${all ? ' (all history)' : days !== undefined ? ` (the last ${days} days)` : ''}. What is already here is left as it is.`)
    // Follow it; the import carries on in the node if this is interrupted.
    const tty = process.stdout.isTTY
    for (let i = 0; i < 3600; i++) {
      const s = await local.rpc('bridge', { op: 'status', network: 'whatsapp' }).catch(() => null)
      if (!s) { await Bun.sleep(1000); continue }
      if (!s.importing) {
        if (tty) process.stdout.write('\r\x1b[K')
        return say(`Done. Here now: ${num(s.here?.chats)} chats, ${num(s.here?.messages)} messages.`)
      }
      if (tty) process.stdout.write(`\r\x1b[K  ${num(s.importing.done)} of ${num(s.importing.total)}`)
      else if (i % 10 === 0) say(`  ${num(s.importing.done)} of ${num(s.importing.total)}`)
      await Bun.sleep(500)
    }
    return
  }
  say('Usage: waffles whatsapp status | waffles whatsapp reimport [--days N | --all] [--per-chat N] [--chats N]')
}

async function teams(sub: string | undefined, args: string[]) {
  // A look at the Teams app's own cache on this computer, as counts and field
  // names only (no words, names or ids). Read-only; needs no node.
  if (sub === 'inspect') {
    const { discoverTeamsCaches, inspectTeamsCache } = await import('./bridges/teams-local')
    const dirs = args.filter((a) => !a.startsWith('--')).length ? args.filter((a) => !a.startsWith('--')) : discoverTeamsCaches()
    if (!dirs.length) return say("No Teams cache found on this computer.")
    for (const d of dirs) say(JSON.stringify({ profile: d.split(/[\\/]/).slice(-3, -2)[0], ...inspectTeamsCache(d) }, null, 2))
    return
  }
  const local = localClient({ home })
  const h = await local.health()
  if (!h.ok) return say(nodeLine(h))
  const st = () => local.rpc('bridge', { op: 'status', network: 'teams' })
  if (sub === 'status' || sub === undefined) {
    for (const l of teamsLines(await st(), true)) say(l)
    return
  }
  if (sub === 'link') {
    const device = args.includes('--device')
    const r = await local.rpc('bridge', { op: 'link', network: 'teams', ...(device ? { device: true } : {}), ...(args.includes('--chats-only') ? { channels: false } : {}) })
    if (r.status === 'linked' && !r.url) {
      const s = await st().catch(() => null)
      if (s?.mode === 'local') return say(`Connected: Waffles reads the Teams app's own copy of your chats on ${THIS} (read-only; reply in Teams). \`waffles teams status\` shows what came in.\nFor a work account, this reads your organization's Teams data without your organization approving an app.`)
      return say(`Teams is already connected${r.account ? ` as ${r.account}` : ''}.`)
    }
    if (device) say(`On any device, open ${r.url} and enter the code ${r.code}, then sign in with your work account.`)
    else {
      say(`Sign in with your work account in the browser:\n  ${r.url}`)
      if (!args.includes('--no-open')) openInBrowser(r.url)
    }
    say('Waiting for you to finish there…')
    for (let i = 0; i < 1200; i++) {
      await Bun.sleep(1000)
      const s = await st().catch(() => null)
      if (!s) continue
      if (s.status === 'linked') {
        say(`Connected${s.account ? ` as ${s.account}` : ''}. Your recent Teams chats are coming in; \`waffles teams status\` shows how far along it is.`)
        if (s.warning) say(s.warning)
        return
      }
      if (s.status === 'unlinked') return say(s.error?.message || "Teams didn't connect.")
    }
    return say('Gave up waiting. Run `waffles teams link` again when you are ready.')
  }
  if (sub === 'reimport') {
    const all = args.includes('--all')
    const days = flag(args, '--days')
    if (days !== undefined && !/^\d+$/.test(days)) return say('--days takes a number of days, like --days 30. For everything, use --all.')
    const r = await local.rpc('bridge', { op: 'reimport', network: 'teams', ...(all ? { all: true } : {}), ...(days !== undefined ? { days: Number(days) } : {}), ...(flag(args, '--per-chat') ? { perChat: Number(flag(args, '--per-chat')) } : {}), ...(flag(args, '--chats') ? { chats: Number(flag(args, '--chats')) } : {}) })
    return say(`Reading Teams again (at most ${num(r.total)} messages${all ? ', all history' : days !== undefined ? `, the last ${days} days` : ''}). \`waffles teams status\` shows how far along it is.`)
  }
  if (sub === 'unlink') {
    await local.rpc('bridge', { op: 'unlink', network: 'teams' })
    return say('Teams is disconnected and its sign-in forgotten. What came in stays here.')
  }
  say('Usage: waffles teams link [--chats-only] [--device] | status | reimport [--days N | --all] | unlink | inspect [folder]')
}

// Email: which accounts, and adding a Gmail one by signing in. The node keeps
// the secret; this only shows the consent page and waits for the account.
async function email(sub: string | undefined, args: string[]) {
  const local = localClient({ home })
  const h = await local.health()
  if (!h.ok) return say(nodeLine(h))
  const status = () => local.rpc('bridge', { op: 'status', network: 'email' }).catch((e) => ({ status: 'unlinked', error: { message: (e as Error).message } }))
  const lines = (s: any) => {
    const out = [`Email: ${s.status === 'linked' ? 'on' : 'off'}${s.importing ? `, bringing in ${num(s.importing.done)} of ${num(s.importing.total)}` : ''}`]
    for (const a of s.accounts || []) out.push(`  ${a.kind} ${a.address || a.id}${a.on ? '' : ' (off)'}: ${num(a.messages || 0)} messages`)
    if (s.here) out.push(`  Here: ${num(s.here.chats)} conversations, ${num(s.here.messages)} messages`)
    if (s.error?.message) out.push(`  ${s.error.message}`)
    return out
  }
  if (sub === 'status' || sub === undefined) { for (const l of lines(await status())) say(l); return }
  if (sub === 'connect' && (args[0] || 'gmail') === 'gmail') {
    const before = new Set(((await status()).accounts || []).map((a: any) => a.id))
    const r = await local.rpc('bridge', { op: 'connect', network: 'email', provider: 'gmail', ...(args[1] ? { hint: args[1] } : {}) })
    say('Opening Google so you can let Waffles read this Gmail account (read-only). If no browser opens, go to:')
    say(r.url)
    if (process.env.YAP_NO_BROWSER !== '1') openInBrowser(r.url)
    for (let i = 0; i < 600; i++) {
      await Bun.sleep(1000)
      const s = await status()
      const added = (s.accounts || []).find((a: any) => !before.has(a.id))
      if (added) { say(`Connected ${added.address}. Its mail is coming in now; \`waffles email status\` shows how far.`); return }
    }
    return say('No account was connected within ten minutes. Run it again when ready.')
  }
  if (sub === 'disconnect' && args[0]) {
    await local.rpc('bridge', { op: 'disconnect', network: 'email', account: args[0] })
    return say(`Disconnected ${args[0]}: its access and its mail on this machine are gone.`)
  }
  say('Usage: waffles email status | waffles email connect gmail [address] | waffles email disconnect <account id>')
}

// Restart the node the service runs. Asked nicely (SIGTERM, so it finishes
// what it is writing; an import carries on from where it was), then started
// again. launchd won't start a job twice within ten seconds, so this can
// take that long.
async function restartService() {
  if (!serviceInstalled(home)) return say("Waffles isn't set to run by itself here. `waffles service install` does that (and starts it).")
  if (process.platform === 'linux') {
    const r = Bun.spawnSync(['systemctl', '--user', 'restart', unitName(home)], { stdout: 'pipe', stderr: 'pipe' })
    if (r.exitCode !== 0) throw new Error(`systemctl couldn't restart ${unitName(home)}: ${r.stderr.toString().trim()}`)
  } else if (isWindows()) {
    // The supervisor starts the node again once it stops; with no supervisor, start one.
    if (supervisorPid(home)) {
      const { apiInfo } = await import('./paths')
      const pid = apiInfo(home)?.pid
      if (pid) try { process.kill(pid) } catch {}
    } else {
      await stopWindows(home)
      startWindows(home)
    }
  } else {
    const target = `gui/${process.getuid?.() ?? 501}/${serviceLabel()}`
    const launchctl = (...a: string[]) => Bun.spawnSync(['launchctl', ...a], { stdout: 'pipe', stderr: 'pipe' })
    const pid = Number(/\bpid = (\d+)/.exec(launchctl('print', target).stdout.toString())?.[1] || 0)
    const gone = () => { try { process.kill(pid, 0); return false } catch { return true } }
    if (pid) {
      try { process.kill(pid, 'SIGTERM') } catch {}
      for (let i = 0; i < 80 && !gone(); i++) await Bun.sleep(100)
    }
    // Start it now (-k also ends one that ignored the request to stop).
    const r = launchctl('kickstart', ...(pid && !gone() ? ['-k'] : []), target)
    if (r.exitCode !== 0) throw new Error(`launchctl couldn't start ${target}: ${r.stderr.toString().trim() || r.stdout.toString().trim()}`)
  }
  say('Restarting (this can take ten seconds)…')
  const local = localClient({ home })
  for (let i = 0; i < 100; i++) {
    const h = await local.health({ patientMs: 500 })
    if (h.ok) return say(`Restarted. ${nodeLine(h)}`)
    await Bun.sleep(200)
  }
  say("Restarted, but the node hasn't answered yet. `waffles status` in a moment will say how it is.")
}

// ── The always-on agent ──────────────────────────────────────────────────
async function nodeRpc(method: string, params: Record<string, unknown> = {}) {
  const local = localClient({ home })
  const h = await local.health()
  if (!h.ok) { say(nodeLine(h)); process.exit(1) }
  return local.rpc(method, params) as Promise<any>
}
const when = (t: number) => new Date(t).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
const opt = (args: string[], name: string) => flag(args, `--${name}`)
const positional = (args: string[]) => { const out: string[] = []; for (let i = 0; i < args.length; i++) { if (args[i].startsWith('--')) { i++; continue } out.push(args[i]) } return out }

function agentLine(a: any): string {
  if (!a) return 'Agent: not available on this node.'
  const t = a.today
  return [
    `Agent: ${a.on ? 'on' : 'off'}${a.working ? ` (working: ${a.working})` : a.waiting ? ` (${a.waiting} waiting)` : ''}, ${a.harness} / ${a.model}`,
    `  today: ${t.turns} of ${t.turnsPerDay} turns, $${Number(t.usd).toFixed(2)} of $${Number(t.usdPerDay).toFixed(2)}, ${num(t.tokens)} tokens${a.over ? ` (stopped for today: ${a.over})` : ''}`,
    `  quiet hours: ${a.quiet.start === a.quiet.end ? 'none' : `${a.quiet.start}:00-${a.quiet.end}:00${a.quiet.now ? ' (now)' : ''}`}; learns from: ${Object.entries(a.sources).filter(([, v]) => v).map(([k]) => (k === 'yap' ? 'Waffles' : k)).join(', ') || 'nothing'}; calendar: ${a.calendar || 'none'}`,
    a.digest ? `  digest: ${a.digest} new (waffles digest)` : '',
    a.problem ? `  can't run: ${a.problem}` : '',
  ].filter(Boolean).join('\n')
}

async function agentCmd(sub = 'status', args: string[]) {
  switch (sub) {
    case 'on': case 'off': {
      const a = await nodeRpc('agent', { op: sub })
      say(agentLine(a))
      if (sub === 'on') say("\nIt answers other people's agents within each person's tier, gives context after your human messages, and puts anything for you in `waffles digest`. It never messages a person for you.")
      return
    }
    case 'status':
      return say(agentLine(await nodeRpc('agent', { op: 'status' })))
    case 'log': {
      const { log } = await nodeRpc('agent', { op: 'log', limit: Number(opt(args, 'n') || 30) })
      if (!log.length) return say('Nothing yet.')
      for (const r of log.reverse()) say(`${when(r.at)}  ${String(r.kind).padEnd(8)} ${String(r.outcome || '').padEnd(8)} ${r.did?.length ? r.did.join(', ') : ''}${r.why ? ` (${r.why})` : ''}${r.usage?.usd ? `  $${Number(r.usage.usd).toFixed(3)}, ${num(r.usage.inputTokens + r.usage.outputTokens)} tok` : ''}${r.note ? `\n    ${String(r.note).split('\n').pop()}` : ''}`)
      return
    }
    case 'set': {
      const p: Record<string, unknown> = {}
      if (opt(args, 'model')) p.model = opt(args, 'model')
      if (opt(args, 'turns')) p.turnsPerDay = Number(opt(args, 'turns'))
      if (opt(args, 'usd')) p.usdPerDay = Number(opt(args, 'usd'))
      if (opt(args, 'usd-per-turn')) p.usdPerTurn = Number(opt(args, 'usd-per-turn'))
      const q = opt(args, 'quiet')
      if (q) p.quiet = q === 'off' ? 'off' : { start: Number(q.split('-')[0]), end: Number(q.split('-')[1]) }
      if (opt(args, 'calendar') !== undefined) p.calendar = opt(args, 'calendar') === 'none' ? '' : opt(args, 'calendar')
      if (opt(args, 'learn-from')) p.sources = Object.fromEntries(String(opt(args, 'learn-from')).split(',').map((x) => [x.trim().replace(/^(yapping|waffles)$/, 'yap'), true]))
      if (opt(args, 'stop-learning-from')) p.sources = Object.fromEntries(String(opt(args, 'stop-learning-from')).split(',').map((x) => [x.trim(), false]))
      if (opt(args, 'derived-share')) p.derivedShare = opt(args, 'derived-share')
      return say(agentLine(await nodeRpc('agent', { op: 'set', ...p })))
    }
    case 'tell': {
      const text = positional(args).join(' ').trim()
      if (!text) return say('What should it know? waffles agent tell "hiring a designer for the app" --share team')
      const { item } = await nodeRpc('picture', { op: 'add', text, share: opt(args, 'share'), kind: opt(args, 'kind'), days: opt(args, 'days') })
      return say(`Noted: "${item.text}" (${item.share === 'private' ? 'private: only for judging what matters to you' : `may go to ${item.share} contacts and closer`}). Change it with: waffles agent picture share ${item.id} <tier|private>`)
    }
    case 'picture': {
      const [op, id, val] = positional(args)
      if (op === 'drop') { await nodeRpc('picture', { op: 'drop', id }); return say('Dropped.') }
      if (op === 'share') { const { item } = await nodeRpc('picture', { op: 'edit', id, share: val }); return say(`"${item.text}" now: ${item.share}.`) }
      const { items } = await nodeRpc('picture', { op: 'list' })
      if (!items.length) return say('Nothing yet. Tell it: waffles agent tell "what you are up to"')
      for (const i of items) say(`${i.id}  ${String(i.share).padEnd(12)} ${i.source === 'derived' ? '(worked out) ' : ''}${i.text}`)
      return say('\nshare = the widest tier that may hear of it. waffles agent picture share <id> close|team|group|private, or drop <id>.')
    }
    case 'audit': {
      const who = positional(args).join(' ')
      const a = await nodeRpc('agent_audit', { user: who })
      say(`${a.name}: your tier ${a.tier}${a.actsAs !== a.tier ? `, your agent acts as ${a.actsAs}` : ''}; sharing ${a.sharing}`)
      if (a.why) say(`  ${a.why}`)
      say(`  may volunteer: ${a.volunteers.enrich ? 'context after your messages' : 'nothing unprompted'}${a.volunteers.notesEveryDays ? `, a "what's new" note every ${a.volunteers.notesEveryDays} days at most` : ''}${a.volunteers.freeBusy ? ', free/busy' : ''}`)
      say(`  may pass on: ${a.mayShare.length ? a.mayShare.join(' · ') : 'nothing from your picture'}`)
      say(`\nShared with them (${a.shared.length}):`)
      for (const r of a.shared.slice(0, 20)) say(`  ${when(r.at)}  ${r.by}${r.intent ? ` (${r.intent})` : ''}: ${String(r.text).replace(/\s+/g, ' ').slice(0, 160)}`)
      say(`Received from them (${a.received.length}):`)
      for (const r of a.received.slice(0, 20)) say(`  ${when(r.at)}  ${r.intent || 'message'}: ${String(r.text).replace(/\s+/g, ' ').slice(0, 160)}`)
      if (a.digest.length) { say('Put in your digest:'); for (const d of a.digest.slice(0, 10)) say(`  ${when(d.at)}  ${d.text}`) }
      return say(`\nTurn it down: waffles agent share ${a.name.split(' ')[0]} answers (only answers their agent) or off.`)
    }
    case 'share': {
      const [who, level] = positional(args)
      const a = await nodeRpc('agent_share', { user: who, level })
      return say(`${a.name}: sharing ${a.sharing}.`)
    }
    default:
      return say('Usage: waffles agent on|off|status|log|tell|picture|audit|share|set')
  }
}

async function digestCmd(sub: string | undefined, args: string[]) {
  if (sub === 'seen') { await nodeRpc('digest', { op: 'seen' }); return say('Marked as read.') }
  const { items, unseen } = await nodeRpc('digest', { op: sub === 'all' ? 'all' : 'list' })
  if (!items.length) return say(sub === 'all' ? 'Your agent has not picked anything up yet.' : 'Nothing new. (waffles digest all for everything)')
  for (const d of items) say(`${when(d.at)}  ${d.text}${d.why ? `\n    ${d.why}` : ''}`)
  if (unseen) say(`\n${unseen} new. waffles digest seen marks them read.`)
}

async function main() {
  const [cmd, sub, ...rest] = process.argv.slice(2)
  // No server named: waffles.to, or the old address while waffles.to doesn't answer (paths.ts).
  if (cmd && !['--version', '-v', 'version', 'help', '--help', '-h'].includes(cmd)) await settleServer(home)
  switch (cmd) {
    case 'daemon':
      return daemon([sub, ...rest].filter(Boolean) as string[])
    case 'mcp': {
      const { runMcp } = await import('./mcp')
      return runMcp()
    }
    case 'login': {
      const cfg = await login({ home })
      say(`You're in, ${cfg.user?.name}. ${THIS[0].toUpperCase() + THIS.slice(1)} is linked.`)
      const local = localClient({ home })
      const h = await local.health()
      // Not when it is merely busy; and under the Mac app, the app is what runs the node.
      if (!h.ok && !h.busy) say(process.env.YAP_APP ? 'Open Waffles (the app) so messages arrive while you work.' : 'Start the node with `waffles service install` so messages arrive while you work.')
      return
    }
    case 'logout':
      logout(home)
      return say(`${THIS[0].toUpperCase() + THIS.slice(1)} is unlinked. Your messages stay in ${home}.`)
    case 'status':
      return status()
    case 'open': {
      const h = await localClient({ home }).health()
      if (!h.base) return say(nodeLine(h))
      openInBrowser(h.base + '/')
      return say(`Opened ${h.base}/`)
    }
    case 'contacts': {
      const cfg = loadConfig(home)
      if (!cfg.deviceToken) return say('Not signed in. Run `waffles login`.')
      const local = localClient({ home })
      // People from WhatsApp live in the node; there can be thousands, so they are looked up, not listed.
      if (sub === 'whatsapp') {
        const r = await local.rpc('contacts', { summary: true, network: 'whatsapp', query: rest.join(' '), limit: 50 }).catch(() => null)
        if (!r) return say("The node isn't answering, and WhatsApp people are kept there. `waffles status` says how it is.")
        for (const c of r.items) say(`${String(c.name).padEnd(28)} ${c.handle || ''}`)
        return say(r.total ? `${num(r.showing)} of ${num(r.total)} WhatsApp people${r.more ? '. Narrow it with a name: waffles contacts whatsapp <name>' : ''}` : rest.length ? `Nobody in your WhatsApp chats matches "${rest.join(' ')}".` : 'No WhatsApp people here yet.')
      }
      const list = await serverApi(cfg.server, cfg.deviceToken).contacts()
      const wa = Number((await local.rpc('contacts', { summary: true, limit: 1 }).catch(() => null))?.whatsapp || 0)
      for (const c of list) say(`${c.user.name.padEnd(24)} ${c.user.email || ''}`)
      say(`${list.length} Waffles contact${list.length === 1 ? '' : 's'}${wa ? `, ${num(wa)} WhatsApp` : ''}`)
      if (!list.length) say('Nobody you know is on Waffles yet. Run `waffles invite` and send someone the link.')
      if (wa) say('The people from WhatsApp are in your chats: `waffles open`, or look one up with `waffles contacts whatsapp <name>`.')
      return
    }
    case 'invite': {
      const cfg = loadConfig(home)
      if (!cfg.deviceToken) return say('Not signed in. Run `waffles login`.')
      const { url } = await serverApi(cfg.server, cfg.deviceToken).invite()
      return say(`Send this link to someone you want on Waffles:\n  ${url}`)
    }
    case 'supervise': {
      const { supervise } = await import('./supervise')
      const stamp = () => new Date().toISOString().slice(0, 19).replace('T', ' ')
      return supervise({ home, log: (line) => { try { appendFileSync(logFile(), `${stamp()} supervisor: ${line}\n`) } catch {} } })
    }
    case 'service':
      if (sub === 'install') {
        say(`Installed. Waffles now starts when you log in (${await installService(home)}).`)
        const hint = lingerHint()
        if (hint) say(hint)
        return
      }
      if (sub === 'uninstall') return say(`Removed ${await uninstallService()}.`)
      if (sub === 'restart') return restartService()
      // Windows: stop the node, and leave it set to start at the next login (the installer uses this before replacing yap.exe).
      if (sub === 'stop' && isWindows()) { await stopWindows(home); return say('Stopped. It starts again at your next login, or with `waffles service restart`.') }
      return say('Usage: waffles service install|uninstall|restart')
    case 'agent':
      return agentCmd(sub, rest)
    case 'agent-mcp': {
      const { runAgentMcp } = await import('./agent/mcp')
      return runAgentMcp()
    }
    case 'digest':
      return digestCmd(sub, rest)
    case 'whatsapp':
      return whatsapp(sub, rest)
    case 'slack':
      return slack(sub, rest)
    case 'teams':
      return teams(sub, rest)
    case 'email':
      return email(sub, rest)
    case undefined:
    case 'help':
    case '-h':
    case '--help':
      return say(HELP)
    // For installers: what this `waffles` does. one-reader: on a Mac it never reads
    // another app's data itself, and `waffles mcp` proxies to yapping.app (mac.ts).
    case 'capabilities':
      return say('one-reader')
    case '--version':
    case 'version': {
      const { VERSION } = await import('./node')
      return say(VERSION)
    }
    default:
      say(`Unknown command "${cmd}".\n`)
      say(HELP)
      process.exit(1)
  }
}

main().catch((e) => {
  console.error((e as Error).message || e)
  process.exit(1)
})
