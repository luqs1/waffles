// The one-time move from the product's old name to Waffles, on a person's
// own machine. Runs at the start of every `waffles` (the Mac app runs it
// through `waffles migrate-home` before it reads anything), and does nothing
// once it has been done.
//
//   ~/.yapping                                   → ~/.waffles   (then ~/.yapping is left as a link to it)
//   ~/Library/LaunchAgents/dev.luqmaan.yapping.plist → dev.luqmaan.waffles.plist (Mac)
//   ~/.config/systemd/user/yapping.service       → waffles.service (Linux)
//   HKCU\…\Run value "yapping"                   → "waffles" (Windows)
//   bin/waffles → …/Contents/MacOS/yap            → …/Contents/MacOS/waffles (the node inside the app was renamed)
//
// Rules:
//   - Move, never copy: one folder holds the keys and messages at any time.
//   - Never delete. If the move fails the old folder is used as it is and the
//     reason is logged; the next start tries again.
//   - If both folders exist, neither is touched. The one with a sign-in
//     (config.json) is used, the new one if both have it, and that is logged.
//   - ~/.yapping is left as a link to ~/.waffles, so whatever still names the
//     old path (an agent's MCP config, an older Claude extension, a SQLite
//     journal opened by a node that was already running) lands in the same
//     folder. Nothing of ours reads that link.
//   - Only the default home moves. WAFFLES_HOME is used exactly as given.
//
// What stays on purpose (the signing identity, see docs/launch/rename-waffles.md):
// the bundle id dev.luqmaan.yapping and the app's executable Contents/MacOS/yapping.

import { existsSync, lstatSync, readFileSync, readlinkSync, renameSync, symlinkSync, unlinkSync, writeFileSync, appendFileSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'

// The app's identity (docs/ops/mac-identity.md): signed as Waffles since the
// rename; the old one is what a Mac may still have installed. A node reads
// which one a bundle has from its Info.plist (appIdentity); these are the
// defaults when it can't.
export const APP_BUNDLE_ID = 'dev.luqmaan.waffles'
export const APP_EXECUTABLE = 'WafflesApp'
export const OLD_APP_BUNDLE_ID = 'dev.luqmaan.yapping'
export const OLD_APP_EXECUTABLE = 'yapping'
export const APP_EXECUTABLES = [APP_EXECUTABLE, OLD_APP_EXECUTABLE]

// A bundle's id and executable, from its Info.plist.
export function appIdentity(bundle: string): { id: string; exe: string } {
  let xml = ''
  try { xml = readFileSync(join(bundle, 'Contents', 'Info.plist'), 'utf8') } catch {}
  const key = (k: string) => new RegExp(`<key>${k}</key>\\s*<string>([^<]+)</string>`).exec(xml)?.[1]
  const exe = key('CFBundleExecutable') || APP_EXECUTABLES.find((e) => existsSync(join(bundle, 'Contents', 'MacOS', e))) || APP_EXECUTABLES[0]
  return { id: key('CFBundleIdentifier') || APP_BUNDLE_ID, exe }
}

export const HOME_DIR = '.waffles'
export const OLD_HOME_DIR = '.yapping'
export const LAUNCH_LABEL = 'dev.luqmaan.waffles'
export const OLD_LAUNCH_LABEL = 'dev.luqmaan.yapping'
export const UNIT = 'waffles.service'
export const OLD_UNIT = 'yapping.service'
export const RUN_VALUE = 'waffles'
export const OLD_RUN_VALUE = 'yapping'
const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'

type Run = (cmd: string[]) => { code: number; out: string }
export type MigrateOpts = {
  homedir?: string
  platform?: string
  env?: Record<string, string | undefined>
  // Runs launchctl / systemctl / reg. Tests pass a recorder.
  run?: Run
  // The folder move itself (tests make it fail).
  rename?: (from: string, to: string) => void
  // Swap loaded login jobs now (false: only their files; the app passes false).
  load?: boolean
  log?: (line: string) => void
}
export type MigrateResult = {
  home: string // the folder to use
  moved: boolean // this call moved it
  steps: string[] // what was done, in words
  warning?: string // why the old folder is still in use, or why both exist
}

const defaultRun: Run = (cmd) => {
  try {
    const r = Bun.spawnSync(cmd, { stdout: 'pipe', stderr: 'pipe', windowsHide: true } as Parameters<typeof Bun.spawnSync>[1])
    return { code: r.exitCode ?? 1, out: `${r.stdout?.toString() ?? ''}${r.stderr?.toString() ?? ''}` }
  } catch (e) {
    return { code: 1, out: String(e) }
  }
}

const isLink = (p: string) => { try { return lstatSync(p).isSymbolicLink() } catch { return false } }
const isDir = (p: string) => { try { return lstatSync(p).isDirectory() } catch { return false } }
const signedIn = (dir: string) => existsSync(join(dir, 'config.json'))

// Where the default home is, after moving it if it still has the old name.
export function migrateHome(o: MigrateOpts = {}): MigrateResult {
  const h = o.homedir ?? homedir()
  const platform = o.platform ?? process.platform
  const env = o.env ?? process.env
  const run = o.run ?? defaultRun
  const rename = o.rename ?? renameSync
  const neu = join(h, HOME_DIR)
  const old = join(h, OLD_HOME_DIR)
  const steps: string[] = []
  const out = (r: Omit<MigrateResult, 'steps'>): MigrateResult => {
    const res = { ...r, steps }
    for (const s of steps) o.log?.(s)
    if (r.warning) o.log?.(r.warning)
    if (steps.length || r.warning) note(res.home, [...steps, ...(r.warning ? [r.warning] : [])])
    return res
  }

  let home = neu
  let moved = false
  let warning: string | undefined
  if (isDir(old) && !isLink(old)) {
    if (isDir(neu)) {
      // Both: touch neither. Use the one someone is signed in to.
      home = signedIn(old) && !signedIn(neu) ? old : neu
      warning = `rename: both ${old} and ${neu} exist; using ${home} and leaving both as they are`
    } else {
      try {
        rename(old, neu)
        moved = true
        steps.push(`rename: moved ${old} to ${neu}`)
      } catch (e: any) {
        if (isDir(neu) && !isDir(old)) {
          // Another `waffles` moved it a moment ago.
        } else {
          home = old
          warning = `rename: couldn't move ${old} to ${neu} (${e?.code || e?.message || e}); using ${old} for now`
        }
      }
    }
  }
  if (home !== neu) return out({ home, moved, warning })

  // The old path, as a link to the new folder, for whatever still names it.
  if (!existsSync(old) && !isLink(old) && isDir(neu)) {
    try { symlinkSync(platform === 'win32' ? neu : HOME_DIR, old, platform === 'win32' ? 'junction' : 'dir'); steps.push(`rename: ${old} now points to ${neu}`) } catch {}
  }
  if (isDir(neu)) relinkCommand(neu, steps)
  if (platform === 'darwin') moveLaunchAgent(h, env, run, steps, o.load ?? true)
  else if (platform === 'linux') moveSystemdUnit(h, env, run, steps)
  else if (platform === 'win32' && moved) moveRunEntry(old, neu, run, steps)
  return out({ home, moved, warning })
}

// One line per step in the home's rename.log, for whoever looks later.
function note(home: string, lines: string[]) {
  try {
    if (!isDir(home)) return
    appendFileSync(join(home, 'rename.log'), lines.map((l) => `${new Date().toISOString()} ${l}\n`).join(''), { mode: 0o600 })
  } catch {}
}

// bin/waffles links to the node inside Waffles.app, which used to be
// Contents/MacOS/yap and is now Contents/MacOS/waffles.
function relinkCommand(home: string, steps: string[]) {
  const p = join(home, 'bin', 'waffles')
  if (!isLink(p)) return
  try {
    const to = readlinkSync(p)
    if (basename(to) !== 'yap' || basename(dirname(to)) !== 'MacOS') return
    const next = join(dirname(to), 'waffles')
    if (!existsSync(next)) return
    unlinkSync(p)
    symlinkSync(next, p)
    steps.push(`rename: ${p} now links to ${next}`)
  } catch {}
}

// The login agent. Its file is rewritten under the new label and the old file
// removed. Its program and bundle id follow the app: after a reinstall of the
// renamed app (docs/ops/mac-identity.md) the executable it names is gone, and
// the one the bundle's Info.plist names now is put in its place. A process the
// old job started can't unload that job without being stopped by it, so then
// the new file just takes over at the next login. The app (load: false)
// unloads the old job but never loads a second copy of itself; anything else
// swaps the loaded job now.
export function moveLaunchAgent(h: string, env: Record<string, string | undefined>, run: Run, steps: string[], load = true) {
  const dir = join(h, 'Library', 'LaunchAgents')
  const oldPlist = join(dir, `${OLD_LAUNCH_LABEL}.plist`)
  const newPlist = join(dir, `${LAUNCH_LABEL}.plist`)
  let moved = false
  if (existsSync(oldPlist)) {
    try {
      const next = readFileSync(oldPlist, 'utf8')
        .replace(/(<key>Label<\/key>\s*<string>)dev\.luqmaan\.yapping(<\/string>)/, `$1${LAUNCH_LABEL}$2`)
        .replace(/\/\.yapping(?=[/<])/g, `/${HOME_DIR}`)
        .replace(/\/Contents\/MacOS\/yap(?=<)/g, '/Contents/MacOS/waffles')
      if (!existsSync(newPlist)) writeFileSync(newPlist, next, { mode: 0o644 })
      unlinkSync(oldPlist)
      moved = true
      steps.push(`rename: login agent ${OLD_LAUNCH_LABEL} is now ${LAUNCH_LABEL}`)
    } catch {}
  }
  let repaired = false
  try {
    const xml = readFileSync(newPlist, 'utf8')
    const program = /<key>ProgramArguments<\/key>\s*<array>\s*<string>([^<]*)<\/string>/.exec(xml)?.[1] || ''
    const m = /^(.*\.app)\/Contents\/MacOS\/([^/]+)$/.exec(program)
    if (m && m[2] !== 'waffles' && !existsSync(program) && existsSync(m[1])) {
      const id = appIdentity(m[1])
      const exe = join(m[1], 'Contents', 'MacOS', id.exe)
      if (exe !== program && existsSync(exe)) {
        writeFileSync(newPlist, xml
          .replace(`<string>${program}</string>`, `<string>${exe}</string>`)
          .replace(/(<key>AssociatedBundleIdentifiers<\/key>\s*<array>\s*<string>)[^<]*(<\/string>)/, `$1${id.id}$2`), { mode: 0o644 })
        repaired = true
        steps.push(`rename: login agent now starts ${exe} (${id.id})`)
      }
    }
  } catch {}
  if (!moved && !repaired) return
  const uid = process.getuid?.() ?? 501
  if (env.XPC_SERVICE_NAME === OLD_LAUNCH_LABEL || env.XPC_SERVICE_NAME === LAUNCH_LABEL) {
    steps.push(`rename: ${LAUNCH_LABEL} takes over at the next login`)
    return
  }
  if (!load) {
    // The app: the old job (an old copy of the app, whose program is gone
    // after a reinstall) is unloaded; its own new job loads at the next login.
    if (moved && run(['launchctl', 'bootout', `gui/${uid}/${OLD_LAUNCH_LABEL}`]).code === 0) steps.push(`rename: unloaded ${OLD_LAUNCH_LABEL}`)
    steps.push(`rename: ${LAUNCH_LABEL} takes over at the next login`)
    return
  }
  const was = run(['launchctl', 'bootout', `gui/${uid}/${moved ? OLD_LAUNCH_LABEL : LAUNCH_LABEL}`])
  if (was.code === 0) {
    const r = run(['launchctl', 'bootstrap', `gui/${uid}`, newPlist])
    steps.push(r.code === 0 ? `rename: unloaded ${moved ? OLD_LAUNCH_LABEL : 'the old job'} and loaded ${LAUNCH_LABEL}` : `rename: loading ${LAUNCH_LABEL} failed (${r.out.trim()}); it starts at the next login`)
  }
}

// Linux: the systemd user unit, the same way.
export function moveSystemdUnit(h: string, env: Record<string, string | undefined>, run: Run, steps: string[]) {
  const dir = join(env.XDG_CONFIG_HOME || join(h, '.config'), 'systemd', 'user')
  const oldUnit = join(dir, OLD_UNIT)
  const newUnit = join(dir, UNIT)
  if (!existsSync(oldUnit)) return
  try {
    const text = readFileSync(oldUnit, 'utf8').replace(/\/\.yapping(?=[/")\s]|$)/gm, `/${HOME_DIR}`).replace(/\byapping\.service\b/g, UNIT)
    if (!existsSync(newUnit)) { mkdirSync(dir, { recursive: true }); writeFileSync(newUnit, text) }
    unlinkSync(oldUnit)
    steps.push(`rename: systemd unit ${OLD_UNIT} is now ${UNIT}`)
  } catch {
    return
  }
  let inside = false
  try { inside = readFileSync('/proc/self/cgroup', 'utf8').includes(`/${OLD_UNIT}`) } catch {}
  run(['systemctl', '--user', 'daemon-reload'])
  run(['systemctl', '--user', 'disable', OLD_UNIT])
  if (inside) {
    run(['systemctl', '--user', 'enable', UNIT])
    steps.push(`rename: running as ${OLD_UNIT}; ${UNIT} takes over at the next start`)
  } else {
    run(['systemctl', '--user', 'stop', OLD_UNIT])
    run(['systemctl', '--user', 'enable', '--now', UNIT])
  }
}

// Windows: the Run value that starts the tray app (or the supervisor) at login.
export function moveRunEntry(old: string, neu: string, run: Run, steps: string[]) {
  const q = run(['reg', 'query', RUN_KEY, '/v', OLD_RUN_VALUE])
  if (q.code !== 0) return
  const line = q.out.split(/\r?\n/).find((l) => l.includes('REG_SZ'))
  if (!line) return
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const value = line.slice(line.indexOf('REG_SZ') + 6).trim()
    .replace(new RegExp(esc(old), 'gi'), neu)
    .replace(/\\yapd\.exe/gi, '\\wafflesd.exe')
    .replace(/\\yap\.exe/gi, '\\waffles.exe')
  if (run(['reg', 'add', RUN_KEY, '/v', RUN_VALUE, '/t', 'REG_SZ', '/d', value, '/f']).code !== 0) return
  run(['reg', 'delete', RUN_KEY, '/v', OLD_RUN_VALUE, '/f'])
  steps.push(`rename: login entry ${OLD_RUN_VALUE} is now ${RUN_VALUE}`)
}

// Once per process: the default home, moved if need be.
let done: { key: string; home: string } | null = null
export function defaultHome(o: MigrateOpts = {}): string {
  const key = o.homedir ?? homedir()
  if (done?.key === key) return done.home
  const log = o.log ?? ((l: string) => { try { process.stderr.write(`[Waffles] ${l}\n`) } catch {} })
  const r = migrateHome({ ...o, log })
  done = { key, home: r.home }
  return r.home
}
export const resetMigrationMemo = () => { done = null }

// Is this the default home, by either name? (Another WAFFLES_HOME gets its own
// login agent, unit and Run entry; the default one, moved or not, doesn't.)
export function isDefaultHome(home: string, h = homedir()): boolean {
  const r = resolve(home)
  return r === join(h, HOME_DIR) || r === join(h, OLD_HOME_DIR)
}
