// One reader of other apps' data on a Mac: Waffles.app's node.
//
// WhatsApp for Mac keeps its messages in its group container. macOS 15 and
// later protect group containers: every new program that reads one makes
// macOS ask "… would like to access data from other apps", and the answer
// lasts only as long as that program runs. Full Disk Access is the only
// lasting answer there. (macOS 27 asks nothing and denies by default; the
// person allows it once, per app, under Privacy & Security › Files & Folders.)
// Either way macOS judges the program, so the fewer programs that read, the
// fewer questions, and the only program worth granting anything is the app,
// which has a name and an icon in System Settings and is the same program at
// every login and update.
//
// So on a Mac:
//   - only the node that Waffles.app runs (its child, `Contents/MacOS/waffles`)
//     reads WhatsApp's files or any other app's data;
//   - every other `waffles` (`waffles mcp` from Claude Code or Claude Desktop's
//     .mcpb, a bare `waffles daemon`, the CLI) talks to that node over the local
//     API, and starts the app when it isn't running;
//   - a node that is not the app's (the .mcpb on a Mac without the app)
//     still runs Waffles's own chats, and says that WhatsApp needs the app.
//
// Escape hatches: WAFFLES_WA_DIR (a folder given on purpose: tests and fixtures)
// and WAFFLES_READ_OTHER_APPS=1 (a developer running from source, who accepts
// the questions). WAFFLES_MAC_APP names the app to use, or `none` (tests);
// WAFFLES_MAC_OPEN stands in for /usr/bin/open (tests).

import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { homedir, release } from 'node:os'
import { join, resolve } from 'node:path'
import { DEFAULT_SERVER, homeId } from './paths'
import { appIdentity, HOME_DIR, LAUNCH_LABEL as LABEL, isDefaultHome } from './identity'

// The app. Its executable and bundle id are whatever its Info.plist says
// (they change with the signing identity); the node
// beside it is Contents/MacOS/waffles.
export const APP_NAME = 'Waffles.app'
const APP_EXE = /^(.*\.app)\/Contents\/MacOS\/([^/]+)$/
export { appIdentity }

// Darwin 24 is macOS 15, 25 is 26, 26 is 27 (Apple skipped 16–25).
export function macosMajor(rel = release(), platform: string = process.platform): number | null {
  if (platform !== 'darwin') return null
  const d = Number(rel.split('.')[0])
  if (!d) return null
  return d >= 25 ? d + 1 : d - 9
}

// Does macOS ask (or refuse) before a program reads another app's group container?
export const groupContainersProtected = (major = macosMajor()) => major !== null && major >= 15

export type ReaderBlock = { code: 'wa_needs_app' | 'wa_needs_access'; message: string }

type Who = { platform?: string; env?: Record<string, string | undefined>; explicitDir?: boolean; server?: string }

// Is this the `waffles` inside Waffles.app (the app's own node)?
export function insideApp(execPath = process.execPath): string | null {
  let real = execPath
  try { real = realpathSync(execPath) } catch {}
  const m = APP_EXE.exec(real)
  return m && m[2] === 'waffles' ? m[1] : null
}

// May this process read other apps' data (WhatsApp's group container)?
// null: yes. Otherwise why not, in words for the person.
export function otherAppsBlock(o: Who = {}): ReaderBlock | null {
  const platform = o.platform ?? process.platform
  const env = o.env ?? process.env
  if (platform !== 'darwin') return null
  if (o.explicitDir || env.WAFFLES_WA_DIR) return null
  // The app holds the node back until the person has chosen how macOS may let it read (Permissions.swift).
  if (env.WAFFLES_WA_HOLD === '1') {
    return { code: 'wa_needs_access', message: 'Waffles is waiting for you to say how it may read WhatsApp. Open Waffles from the menu bar.' }
  }
  // The app's own node: Waffles.app starts it with WAFFLES_APP set. (Not merely
  // "the `waffles` inside the bundle": ~/.waffles/bin/waffles links to that same
  // file, and a terminal or Claude running it is a different program to macOS.)
  if (env.WAFFLES_APP) return null
  if (env.WAFFLES_READ_OTHER_APPS === '1') return null
  const server = (o.server || env.WAFFLES_SERVER || DEFAULT_SERVER).replace(/\/+$/, '')
  return {
    code: 'wa_needs_app',
    message: `On a Mac, WhatsApp comes in through Waffles for Mac, so macOS asks about it once instead of every time Claude starts. Install it from ${server}/add (one line in Terminal) and your WhatsApp chats appear here.`,
  }
}

// ── Finding and starting Waffles.app ─────────────────────────────────────

export type MacApp = {
  bundle: string // …/Waffles.app
  executable: string // …/Waffles.app/Contents/MacOS/<its CFBundleExecutable>
  agent: string | null // the launchd label that starts it at login, if its agent is installed
}

const exeOf = (bundle: string) => join(bundle, 'Contents', 'MacOS', appIdentity(bundle).exe)
export const LAUNCH_LABEL = LABEL
export const launchLabel = (home: string) => (isDefaultHome(home) ? LAUNCH_LABEL : `${LAUNCH_LABEL}.${homeId(resolve(home))}`)
export const agentPlist = (home: string) => join(homedir(), 'Library', 'LaunchAgents', `${launchLabel(home)}.plist`)

// The launchd agent's program, if the agent exists (service.ts writes it).
export function agentProgram(home: string): string | null {
  try {
    const xml = readFileSync(agentPlist(home), 'utf8')
    const m = /<key>ProgramArguments<\/key>\s*<array>\s*<string>([^<]*)<\/string>/.exec(xml)
    return m ? m[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&') : null
  } catch { return null }
}

// Is the launchd agent for this home the one that starts Waffles.app (not a bare `waffles daemon`)?
export const agentStartsApp = (home: string) => {
  const m = APP_EXE.exec(agentProgram(home) || '')
  return !!m && m[2] !== 'waffles'
}

// Where Waffles.app is on this Mac, most certain first: the app this `waffles`
// lives in; the app the login agent starts; the app ~/.waffles/bin/waffles links
// into; /Applications; ~/Applications. Never asks LaunchServices or Spotlight
// (nothing to wait for, nothing that could raise anything).
export function findMacApp(home: string, o: { env?: Record<string, string | undefined>; platform?: string; execPath?: string } = {}): MacApp | null {
  const env = o.env ?? process.env
  if ((o.platform ?? process.platform) !== 'darwin') return null
  const forced = env.WAFFLES_MAC_APP
  if (forced === 'none' || forced === '0') return null
  const label = existsSync(agentPlist(home)) && agentStartsApp(home) ? launchLabel(home) : null
  const app = (bundle: string | null | undefined): MacApp | null =>
    bundle && existsSync(exeOf(bundle)) ? { bundle, executable: exeOf(bundle), agent: label && agentProgram(home) === exeOf(bundle) ? label : null } : null
  if (forced) return app(forced.replace(/\/+$/, ''))
  const fromAgent = (() => { const p = agentProgram(home); const m = p && APP_EXE.exec(p); return m ? m[1] : null })()
  const fromLink = (() => { try { return insideApp(realpathSync(join(home, 'bin', 'waffles'))) } catch { return null } })()
  return app(insideApp(o.execPath)) || app(fromAgent) || app(fromLink)
    || app(join('/Applications', APP_NAME)) || app(join(homedir(), 'Applications', APP_NAME))
}

// Start Waffles.app in the menu bar (no window, no focus taken). Through its
// login agent when it has one, so it runs exactly as it does after a login;
// otherwise through LaunchServices. Starting it when it already runs does
// nothing (the app keeps one copy per home).
export function launchMacApp(app: MacApp, home: string, log: (...a: unknown[]) => void = () => {}): boolean {
  const run = (cmd: string[]) => {
    try {
      const r = Bun.spawnSync(cmd, { stdout: 'pipe', stderr: 'pipe' })
      if (r.exitCode !== 0) log(`${cmd[0]} ${cmd[1]}: ${r.stderr.toString().trim() || r.exitCode}`)
      return r.exitCode === 0
    } catch (e) {
      log(`${cmd[0]}: ${(e as Error).message}`)
      return false
    }
  }
  // Tests stand in for the app with a command of their own (never the real app).
  if (process.env.WAFFLES_MAC_APP_START) {
    try {
      Bun.spawn(['/bin/sh', '-c', process.env.WAFFLES_MAC_APP_START], { env: { ...process.env, WAFFLES_HOME: home }, stdio: ['ignore', 'ignore', 'ignore'] }).unref()
      return true
    } catch { return false }
  }
  if (app.agent && run(['launchctl', 'kickstart', `gui/${process.getuid?.() ?? 501}/${app.agent}`])) return true
  const envArgs = isDefaultHome(home) ? [] : ['--env', `WAFFLES_HOME=${resolve(home)}`]
  return run(['/usr/bin/open', '-g', '-j', ...envArgs, '-a', app.bundle, '--args', '--background'])
}

// Bring Waffles.app's window to the front, starting the app if need be: opening
// an app that already runs makes it show its window. False when there is no app
// here, or it belongs to another home (it would show that home's chats).
export function showMacApp(home: string, app: MacApp | null = findMacApp(home)): boolean {
  if (!app || !isDefaultHome(home)) return false
  try { return Bun.spawnSync([process.env.WAFFLES_MAC_OPEN || '/usr/bin/open', '-a', app.bundle], { stdout: 'ignore', stderr: 'ignore' }).exitCode === 0 } catch { return false }
}
