// `waffles service install|uninstall`: run the node at login, restarted if it
// ever stops: a launchd agent on a Mac, a systemd user unit on Linux
// (Restart=always). Anything else runs `waffles daemon` itself.
//
// On a Mac there are two shapes:
//
//   yapping.app   When this `waffles` lives inside the app (…/yapping.app/
//                 Contents/MacOS/yap), the agent starts the APP, with
//                 --background, and the app runs the node as its child. So
//                 the program macOS names, in Login Items and in the privacy
//                 settings, is "yapping", with its icon.
//   bare `waffles`    Otherwise (the Claude .mcpb, a build from source) the
//                 agent runs `waffles daemon` itself. A compiled binary is first
//                 copied, with the sidebar, into YAP_HOME (~/.yapping/bin,
//                 /ui), so the agent keeps working if the extension moves,
//                 updates or goes away.
//
// YAP_SERVICE_QUIET=1 only writes (or removes) the agent's file and leaves
// what is running alone: the app uses it for its "Start at Login" switch,
// where loading the agent would start a second copy of the app and unloading
// it would stop the one asking.

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, copyFileSync, chmodSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { sidebarPath } from './api'
import { homeId } from './paths'
import { findMacApp } from './mac'

export const LABEL = 'dev.luqmaan.yapping'
export const APP_BUNDLE_ID = 'dev.luqmaan.yapping'
// dev.luqmaan.yapping for ~/.yapping; another YAP_HOME gets its own agent
// (as on Linux), so a second node, or a test, never replaces the real one.
export const label = (home = process.env.YAP_HOME || DEFAULT_HOME()) =>
  resolve(home) === resolve(DEFAULT_HOME()) ? LABEL : `${LABEL}.${homeId(resolve(home))}`
export const plistPath = (home?: string) => join(homedir(), 'Library', 'LaunchAgents', `${label(home)}.plist`)

// yapping.app's own executable, when this `waffles` is the one inside the app.
export function appExecutable(exe = process.execPath): string | null {
  let real = exe
  try { real = realpathSync(exe) } catch {}
  const m = /^(.*\.app)\/Contents\/MacOS\/yap$/.exec(real)
  if (!m) return null
  const app = join(m[1], 'Contents', 'MacOS', 'yapping')
  return existsSync(app) ? app : null
}

// How to start ourselves: the compiled binary, or `bun cli.ts` from source.
export function selfCommand(): string[] {
  const exe = process.execPath
  if (/^bun(\.exe)?$/i.test(basename(exe))) return [exe, resolve(Bun.main)]
  return [exe]
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

// `app`: the agent starts yapping.app (which runs the node), not the node.
export function plist(o: { args: string[]; home: string; env?: Record<string, string>; label?: string; app?: boolean }): string {
  const env = Object.entries(o.env || {})
  // The app: started again only after a crash (or an update, which exits
  // non-zero on purpose), so Quit means quit. It is a windowed program, so
  // only in a graphical session, and not held back as background work.
  // AssociatedBundleIdentifiers makes Login Items show it as "yapping".
  const how = o.app
    ? `<key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key><false/>
  </dict>
  <key>LimitLoadToSessionType</key><string>Aqua</string>
  <key>AssociatedBundleIdentifiers</key>
  <array>
    <string>${APP_BUNDLE_ID}</string>
  </array>`
    : `<key>KeepAlive</key><true/>
  <key>ProcessType</key><string>Background</string>`
  const logFile = join(o.home, o.app ? 'app.log' : 'daemon.log')
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${esc(o.label || LABEL)}</string>
  <key>ProgramArguments</key>
  <array>
${o.args.map((a) => `    <string>${esc(a)}</string>`).join('\n')}
  </array>
  <key>RunAtLoad</key><true/>
  ${how}
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>${esc(logFile)}</string>
  <key>StandardErrorPath</key><string>${esc(logFile)}</string>${
    env.length
      ? `\n  <key>EnvironmentVariables</key>\n  <dict>\n${env.map(([k, v]) => `    <key>${esc(k)}</key><string>${esc(v)}</string>`).join('\n')}\n  </dict>`
      : ''
  }
</dict>
</plist>
`
}

const uid = () => process.getuid?.() ?? 501
const launchctl = (...args: string[]) => Bun.spawnSync(['launchctl', ...args], { stdout: 'pipe', stderr: 'pipe' })

// Copy a file only if it changed, via a temp file and a rename, so a daemon
// already running the old binary keeps its (now unlinked) copy intact.
function place(src: string, dst: string, mode: number) {
  if (resolve(src) === resolve(dst)) return
  const same = existsSync(dst) && Bun.hash(readFileSync(src)) === Bun.hash(readFileSync(dst))
  if (same) return
  mkdirSync(dirname(dst), { recursive: true })
  const tmp = `${dst}.${process.pid}.tmp`
  copyFileSync(src, tmp)
  chmodSync(tmp, mode)
  replaceFile(tmp, dst)
}

// Put a compiled `waffles` (and friends) in YAP_HOME; returns the command to run.
export function settleBinaries(home: string): string[] {
  const self = selfCommand()
  if (self.length > 1) return self // running from source: nothing to copy
  const exe = self[0]
  const ext = isWindows() ? '.exe' : ''
  const bin = join(home, 'bin', `yap${ext}`)
  place(exe, bin, 0o755)
  const dir = dirname(exe)
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64'
  const wa = [`yap-wa${ext}`, `yap-wa-${process.platform}-${arch}${ext}`].map((n) => join(dir, n)).find((p) => existsSync(p))
  if (wa) place(wa, join(home, 'bin', `yap-wa${ext}`), 0o755)
  const ui = sidebarPath(home)
  if (ui) place(ui, join(home, 'ui', 'sidebar.html'), 0o644)
  return [bin]
}

// ── Linux: a systemd user unit ──────────────────────────────────────────

const isLinux = () => process.platform === 'linux'
const DEFAULT_HOME = () => join(homedir(), '.yapping')

// yapping.service for ~/.yapping; another YAP_HOME gets its own unit, so two
// nodes (or a test) on one machine never fight over one name.
export function unitName(home: string) {
  return resolve(home) === resolve(DEFAULT_HOME()) ? 'yapping.service' : `yapping-${homeId(resolve(home))}.service`
}
export const unitPath = (home: string) =>
  join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'systemd', 'user', unitName(home))

// systemd's quoting: one double-quoted word per argument; % and $ doubled.
const sdQuote = (s: string) => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%').replace(/\$/g, '$$$$')}"`

export function systemdUnit(o: { args: string[]; home: string; env?: Record<string, string> }): string {
  const env = Object.entries(o.env || {})
  return `# Waffles node. Managed by \`waffles service install|uninstall\`.
#   systemctl --user status ${unitName(o.home)}
#   journalctl --user -u ${unitName(o.home)} -f
[Unit]
Description=Waffles node (${o.home.replace(/%/g, '%%')})

[Service]
Type=simple
ExecStart=${o.args.map(sdQuote).join(' ')}
${env.map(([k, v]) => `Environment=${sdQuote(`${k}=${v}`)}`).join('\n')}${env.length ? '\n' : ''}Restart=always
RestartSec=10
# Keys and messages are the owner's alone.
UMask=0077

[Install]
WantedBy=default.target
`
}

const systemctl = (...args: string[]) => Bun.spawnSync(['systemctl', '--user', ...args], { stdout: 'pipe', stderr: 'pipe' })

// Is there a systemd user manager to talk to? (Not in most containers, or WSL without systemd.)
export function hasSystemdUser() {
  try { return systemctl('show-environment').exitCode === 0 } catch { return false }
}

// Linger keeps user services running with nobody logged in (servers, a Pi).
// Returns a hint when it's off, or null.
export function lingerHint(): string | null {
  if (!isLinux()) return null
  const user = process.env.USER || process.env.LOGNAME || ''
  try {
    const r = Bun.spawnSync(['loginctl', 'show-user', user, '-p', 'Linger', '--value'], { stdout: 'pipe', stderr: 'pipe' })
    if (r.exitCode === 0 && r.stdout.toString().trim() === 'yes') return null
  } catch {}
  return `To keep it running after you log out (a server, a Pi): sudo loginctl enable-linger ${user || '$USER'}`
}

function installSystemd(home: string, cmd: string[], env: Record<string, string>) {
  if (!hasSystemdUser())
    throw new Error(`No systemd user session here, so Waffles can't start itself. Run \`${cmd.join(' ')} daemon\` under whatever keeps programs running on this machine (tmux, runit, a container's command).`)
  const path = unitPath(home)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, systemdUnit({ args: [...cmd, 'daemon'], home, env }))
  const name = unitName(home)
  systemctl('daemon-reload')
  const r = systemctl('enable', name)
  if (r.exitCode !== 0) throw new Error(`systemctl couldn't enable ${name}: ${r.stderr.toString().trim()}`)
  // restart, not start: a reinstall picks up a new binary or settings.
  const s = systemctl('restart', name)
  if (s.exitCode !== 0) throw new Error(`systemctl couldn't start ${name}: ${s.stderr.toString().trim()}`)
  return path
}

function uninstallSystemd(home: string) {
  const path = unitPath(home)
  const name = unitName(home)
  systemctl('disable', '--now', name)
  if (existsSync(path)) unlinkSync(path)
  systemctl('daemon-reload')
  return path
}

// ── Windows: a Run entry and a small supervisor ─────────────────────────
//
// Windows has no launchd or systemd for a person's own programs. What starts
// a program at login without asking for an administrator is a value under
// HKCU\…\CurrentVersion\Run (listed in Task Manager › Startup apps, where it
// can be switched off). It names `yapd.exe supervise`: yapd.exe is yap.exe
// with the Windows "GUI" subsystem, so no console window opens at login. The
// supervisor (./supervise.ts) runs `yap.exe daemon` with its window hidden,
// writes what it prints to daemon.log, and starts it again if it stops (as
// launchd's KeepAlive does). The settings a Mac keeps in the plist's
// environment are kept in YAP_HOME\service.json.

export const isWindows = (platform: string = process.platform) => platform === 'win32'
export const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'
// Waffles for ~/.yapping; another YAP_HOME gets its own entry, as on the other systems.
export const runValueName = (home: string) =>
  resolve(home) === resolve(DEFAULT_HOME()) ? 'yapping' : `yapping-${homeId(resolve(home))}`

// One argument as Windows programs read their command line (the C runtime's
// rules): quoted when it has a space, a tab or a quote, with backslashes
// doubled only where they come before a quote.
export function winQuote(arg: string): string {
  if (arg && !/[\s"]/.test(arg)) return arg
  let out = '"'
  let slashes = 0
  for (const ch of arg) {
    if (ch === '\\') { slashes++; continue }
    if (ch === '"') { out += '\\'.repeat(slashes * 2 + 1) + '"'; slashes = 0; continue }
    out += '\\'.repeat(slashes) + ch
    slashes = 0
  }
  return out + '\\'.repeat(slashes * 2) + '"'
}
export const winCommandLine = (args: string[]) => args.map(winQuote).join(' ')

// A copy of a Windows program that opens no console window: the same file
// with the PE header's Subsystem field set to 2 (GUI) instead of 3 (console).
// That one field is all `bun build --windows-hide-console` changes, so one
// download gives both the command (yap.exe) and the background node (yapd.exe).
export function setPeSubsystem(bytes: Uint8Array, subsystem: 2 | 3): Uint8Array {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (bytes.length < 0x40 || v.getUint16(0, true) !== 0x5a4d) throw new Error('not a Windows program (no MZ header)')
  const pe = v.getUint32(0x3c, true)
  if (pe + 24 + 70 > bytes.length || v.getUint32(pe, true) !== 0x00004550) throw new Error('not a Windows program (no PE header)')
  const magic = v.getUint16(pe + 24, true)
  if (magic !== 0x20b && magic !== 0x10b) throw new Error('not a Windows program (unknown optional header)')
  // Subsystem sits 68 bytes into the optional header, in PE32 and PE32+ alike.
  v.setUint16(pe + 24 + 68, subsystem, true)
  return bytes
}
export function peSubsystem(bytes: Uint8Array): number {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  return v.getUint16(v.getUint32(0x3c, true) + 24 + 68, true)
}

// A Windows tool, run with no window; its exit code and what it printed.
function win(cmd: string[]): { exitCode: number; stdout: string; stderr: string } {
  const r = Bun.spawnSync(cmd, { stdout: 'pipe', stderr: 'pipe', windowsHide: true } as Parameters<typeof Bun.spawnSync>[1])
  return { exitCode: r.exitCode ?? 1, stdout: r.stdout?.toString() ?? '', stderr: r.stderr?.toString() ?? '' }
}
const reg = (...args: string[]) => win(['reg', ...args])

// The command the Run entry holds, and the files it needs, put in place.
function windowsCommand(home: string): string[] {
  const self = selfCommand()
  // From source: `bun cli.ts supervise` (a console shows at login; fine for development).
  if (self.length > 1) return [...self, 'supervise', '--home', resolve(home)]
  const [bin] = settleBinaries(home)
  // The tray app beside yap.exe (node/win-app): it runs the node, so it is what starts at login.
  const app = winAppExecutable(bin)
  if (app) return [app, '--background']
  const quietExe = join(dirname(bin), 'yapd.exe')
  const bytes = setPeSubsystem(new Uint8Array(readFileSync(bin)), 2)
  if (!existsSync(quietExe) || Bun.hash(bytes) !== Bun.hash(readFileSync(quietExe))) {
    const tmp = `${quietExe}.${process.pid}.tmp`
    writeFileSync(tmp, bytes)
    replaceFile(tmp, quietExe)
  }
  return [quietExe, 'supervise', '--home', resolve(home)]
}

// WafflesApp.exe (or, before the rename, yapping.exe), the Windows tray app, when it sits beside this yap.exe.
export function winAppExecutable(exe = process.execPath): string | null {
  if (!/\.exe$/i.test(exe)) return null
  // WafflesApp.exe since the rename (not Waffles.exe: Windows names are case-blind, and the
  // command may be waffles.exe in this same folder); yapping.exe before it.
  for (const name of ['WafflesApp.exe', 'yapping.exe']) {
    const app = join(dirname(exe), name)
    if (existsSync(app)) return app
  }
  return null
}

export const supervisorFile = (home: string) => join(home, 'supervisor.json')
export const appFile = (home: string) => join(home, 'app.json') // the tray app writes its pid here
export const serviceEnvFile = (home: string) => join(home, 'service.json')

// Which program a process is running (Windows), to never stop a process
// that merely reuses an old pid. '' when there is no such process, null
// when tasklist couldn't say.
export function winImageName(pid: number): string | null {
  const r = win(['tasklist', '/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'])
  if (r.exitCode !== 0) return null
  const m = /^"([^"]+)","(\d+)"/m.exec(r.stdout)
  return m && Number(m[2]) === pid ? m[1] : ''
}
// A pid from our own files is ours unless Windows names another program for it.
const ours = (image: string | null) => image === null || /^(yap|yapd|bun|yapping|waffles|wafflesapp)(\.exe)?$/i.test(image)

function readPid(path: string): number {
  try { return Number(JSON.parse(readFileSync(path, 'utf8')).pid) || 0 } catch { return 0 }
}
export function alive(pid: number) {
  if (!pid) return false
  try { process.kill(pid, 0); return true } catch { return false }
}
function stopPid(pid: number) {
  if (!alive(pid)) return
  if (isWindows() && !ours(winImageName(pid))) return
  try { process.kill(pid) } catch {}
}

// What keeps this home's node running, if it is: the supervisor, or the tray app.
export function supervisorPid(home: string): number {
  for (const f of [supervisorFile(home), appFile(home)]) {
    const pid = readPid(f)
    if (alive(pid) && (!isWindows() || ours(winImageName(pid)))) return pid
  }
  return 0
}

// Stop this home's node: the supervisor first (so it doesn't start the node
// again), then the node. Windows has no polite "please stop" between
// programs; the node's writes are SQLite transactions and files moved into
// place whole, so being ended mid-way loses nothing that was written.
export async function stopWindows(home: string) {
  // The supervisor and the tray app, gone before the node is stopped, or they would start it again.
  for (let sup = supervisorPid(home), n = 0; sup && n < 2; sup = supervisorPid(home), n++) {
    stopPid(sup)
    for (let i = 0; i < 50 && alive(sup); i++) await Bun.sleep(100)
  }
  const node = readPid(join(home, 'api.json'))
  stopPid(node)
  for (let i = 0; i < 50 && alive(node); i++) await Bun.sleep(100)
}

// Start the supervisor now, on its own (it outlives this command).
export function startWindows(home: string, cmd = readRunCommand(home)) {
  if (!cmd || supervisorPid(home)) return
  const child = spawn(cmd[0], cmd.slice(1), { detached: true, stdio: 'ignore', windowsHide: true })
  child.unref()
}

// The Run entry's command, split back into arguments ([] if there is none).
function readRunCommand(home: string): string[] | null {
  const r = reg('query', RUN_KEY, '/v', runValueName(home))
  if (r.exitCode !== 0) return null
  const line = r.stdout.split(/\r?\n/).find((l) => l.includes('REG_SZ'))
  const value = line ? line.slice(line.indexOf('REG_SZ') + 6).trim() : ''
  return value ? splitWinCommandLine(value) : null
}
// The reverse of winCommandLine, for what we wrote ourselves.
export function splitWinCommandLine(s: string): string[] {
  const out: string[] = []
  let cur = ''
  let quoted = false
  let any = false
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (ch === '\\') {
      let n = 0
      while (s[i] === '\\') { n++; i++ }
      if (s[i] === '"') { cur += '\\'.repeat(Math.floor(n / 2)); if (n % 2) { cur += '"'; } else { quoted = !quoted; any = true } }
      else { cur += '\\'.repeat(n); i-- }
      continue
    }
    if (ch === '"') { quoted = !quoted; any = true; continue }
    if (!quoted && /\s/.test(ch)) { if (cur || any) out.push(cur); cur = ''; any = false; continue }
    cur += ch
  }
  if (cur || any) out.push(cur)
  return out
}

async function installWindows(home: string, env: Record<string, string>) {
  // A program that is running can't be replaced on Windows: stop it first
  // (not when the tray app asks for its "Start at login" switch: it is what runs).
  if (!quiet()) await stopWindows(home)
  const cmd = windowsCommand(home)
  writePrivateFile(serviceEnvFile(home), JSON.stringify({ env }, null, 2))
  const r = reg('add', RUN_KEY, '/v', runValueName(home), '/t', 'REG_SZ', '/d', winCommandLine(cmd), '/f')
  if (r.exitCode !== 0) throw new Error(`Couldn't add Waffles to the programs Windows starts at login: ${r.stderr.trim() || r.stdout.trim()}`)
  if (!quiet()) startWindows(home, cmd)
  return `${RUN_KEY}\\${runValueName(home)}`
}

async function uninstallWindows(home: string) {
  if (!quiet()) await stopWindows(home)
  reg('delete', RUN_KEY, '/v', runValueName(home), '/f')
  try { unlinkSync(serviceEnvFile(home)) } catch {}
  return `${RUN_KEY}\\${runValueName(home)}`
}

// Replace a file that may be in use: Windows won't overwrite a running
// program, but it will rename one, so the old copy is moved aside first
// (and removed next time, once nothing runs it).
export function replaceFile(src: string, dst: string) {
  try { renameSync(src, dst); return } catch (e) {
    if (!isWindows() || !existsSync(dst)) throw e
  }
  const old = `${dst}.old`
  try { unlinkSync(old) } catch {}
  renameSync(dst, existsSync(old) ? `${dst}.${Date.now()}.old` : old)
  renameSync(src, dst)
}

function writePrivateFile(path: string, data: string) {
  writeFileSync(path, data, { mode: 0o600 })
}

// ── Either ──────────────────────────────────────────────────────────────

export const serviceInstalled = (home = process.env.YAP_HOME || DEFAULT_HOME()) =>
  isWindows() ? !!readRunCommand(home) : existsSync(isLinux() ? unitPath(home) : plistPath(home))

const quiet = () => process.env.YAP_SERVICE_QUIET === '1'

export function installService(home: string): string | Promise<string> {
  const env: Record<string, string> = {}
  for (const k of ['YAP_HOME', 'YAP_SERVER', 'YAP_PORT', 'YAP_AGENT', 'YAP_WA_MODE']) if (process.env[k]) env[k] = process.env[k]!
  if (isLinux()) return installSystemd(home, settleBinaries(home), env)
  if (isWindows()) return installWindows(home, env)
  if (process.platform !== 'darwin') throw new Error(`Waffles can't start itself on ${process.platform} yet. Run \`waffles daemon\` yourself.`)
  const path = plistPath(home)
  const name = label(home)
  mkdirSync(join(homedir(), 'Library', 'LaunchAgents'), { recursive: true })
  // A node that isn't the default one must be told which home it serves.
  if (name !== LABEL && !env.YAP_HOME) env.YAP_HOME = resolve(home)
  // This `waffles` inside the app, or (run from somewhere else, say the Claude
  // bundle) yapping.app installed on this Mac: either way the app is what
  // runs this home's node (only it reads WhatsApp, mac.ts), and nothing is
  // copied over it.
  const app = appExecutable() || appExecutable(join(home, 'bin', 'yap')) || findMacApp(home)?.executable || null
  const cmd = app ? [app, '--background'] : [...settleBinaries(home), 'daemon']
  const body = plist({ args: cmd, home, env, label: name, app: !!app })
  if (quiet()) {
    writeFileSync(path, body)
    return path
  }
  // Reload cleanly if it was already there (also stops what an older install left running).
  if (existsSync(path)) launchctl('bootout', `gui/${uid()}/${name}`)
  writeFileSync(path, body)
  let r = launchctl('bootstrap', `gui/${uid()}`, path)
  if (r.exitCode !== 0) {
    // bootout returns before the old job is gone; give it a moment.
    Bun.sleepSync(1500)
    r = launchctl('bootstrap', `gui/${uid()}`, path)
  }
  if (r.exitCode !== 0) r = launchctl('load', '-w', path) // older macOS
  if (r.exitCode !== 0) throw new Error(`launchctl couldn't load ${path}: ${r.stderr.toString().trim()}`)
  return path
}

export function uninstallService(home = process.env.YAP_HOME || DEFAULT_HOME()): string | Promise<string> {
  if (isLinux()) return uninstallSystemd(home)
  if (isWindows()) return uninstallWindows(home)
  const path = plistPath(home)
  if (!quiet()) launchctl('bootout', `gui/${uid()}/${label(home)}`)
  if (existsSync(path)) unlinkSync(path)
  return path
}
