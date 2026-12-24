// `waffles whatsapp unlock`: get message text for the WhatsApp app on this
// computer (WhatsApp for Windows; ZapZap on Linux).
//
// The app is restarted once with a debugging port on this computer only, the
// key is read as WhatsApp starts (../lib/wa-capture.ts), and the app is
// restarted again without the port. The key goes to the node in a file only
// this account can read; the node keeps the one that decrypts the store and
// removes the file. Run by the person, in their own session: it opens and
// closes their WhatsApp.
//
//   Windows  the port is asked for through WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS
//            in the person's own environment (no administrator), which every
//            WebView2 app started meanwhile would also see: it is set for the
//            seconds this takes and put back as it was, whatever happens.
//   Linux    ZapZap is started with QTWEBENGINE_REMOTE_DEBUGGING for that one
//            run only.

import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync } from 'node:fs'
import { createServer } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { captureKeys, CaptureError } from '../lib/wa-capture'
import type { Capture } from '../lib/wa-key'
import { writePrivate } from '../paths'
import { WHATSAPP_PACKAGE } from './whatsapp-windows'

const LEVELDB = 'https_web.whatsapp.com_0.indexeddb.leveldb'
export const ZAPZAP_FLATPAK = 'com.rtosta.zapzap'
const WEBVIEW_ARGS = 'WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS'

// ZapZap's IndexedDB folder for WhatsApp (Flatpak first, then a plain install),
// or null. WAFFLES_ZAPZAP_DIR overrides (tests point it nowhere).
export function defaultZapZapStoreDir(env = process.env): string | null {
  if (env.WAFFLES_ZAPZAP_DIR) return existsSync(join(env.WAFFLES_ZAPZAP_DIR, LEVELDB)) ? env.WAFFLES_ZAPZAP_DIR : null
  const home = env.HOME || homedir()
  for (const root of [join(home, '.var', 'app', ZAPZAP_FLATPAK, 'data', 'ZapZap', 'QtWebEngine'), join(env.XDG_DATA_HOME || join(home, '.local', 'share'), 'ZapZap', 'QtWebEngine')]) {
    let profiles: string[]
    try { profiles = readdirSync(root).sort((a, b) => Number(b === 'storage-whats') - Number(a === 'storage-whats')) } catch { continue }
    for (const p of profiles) if (existsSync(join(root, p, 'IndexedDB', LEVELDB))) return join(root, p, 'IndexedDB')
  }
  return null
}
export const zapzapIsFlatpak = (env = process.env) => existsSync(join(env.HOME || homedir(), '.var', 'app', ZAPZAP_FLATPAK))

const freePort = () => new Promise<number>((res, rej) => { const s = createServer(); s.once('error', rej); s.listen(0, '127.0.0.1', () => { const p = (s.address() as { port: number }).port; s.close(() => res(p)) }) })
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
const run = (cmd: string, args: string[]) => spawnSync(cmd, args, { encoding: 'utf8', windowsHide: true })
const detached = (cmd: string, args: string[], env?: NodeJS.ProcessEnv) => { spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true, ...(env ? { env } : {}) }).unref() }

export type UnlockSteps = {
  running: () => boolean
  stop: () => void
  start: (port: number | null) => void | Promise<void> // null: the ordinary way, no port
  before?: (port: number) => void // set what makes the app open the port
  after?: () => void // put it back
}

// ── Windows ─────────────────────────────────────────────────────────────
const ps = (script: string) => run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script])
function windowsPackage(env = process.env): string | null {
  try { return readdirSync(join(env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'Packages')).find((n) => n.startsWith(WHATSAPP_PACKAGE)) || null } catch { return null }
}
// Start the app, wait for its window, and minimise it (7: SW_SHOWMINNOACTIVE); once more a
// moment later, in case it showed itself again when it finished loading.
const QUIETLY = `Start-Process 'shell:AppsFolder\\PKG!App'
Add-Type -Namespace Wf -Name Win -MemberDefinition '[DllImport("user32.dll")] public static extern bool ShowWindowAsync(System.IntPtr h, int c); [DllImport("user32.dll")] public static extern bool IsIconic(System.IntPtr h);'
$n = 0
for ($i = 0; $i -lt 100 -and $n -lt 2; $i++) {
  Start-Sleep -Milliseconds 300
  $p = Get-Process WhatsApp.Root -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
  if ($p -and -not [Wf.Win]::IsIconic($p.MainWindowHandle)) { [Wf.Win]::ShowWindowAsync($p.MainWindowHandle, 7) | Out-Null; $n++; Start-Sleep -Seconds 3 }
  elseif ($p -and $n -gt 0) { $n++ }
}`
export function windowsSteps(env = process.env): UnlockSteps {
  const pkg = windowsPackage(env)
  if (!pkg) throw new CaptureError('wa_not_installed', "WhatsApp for Windows isn't on this computer.")
  let had: string | null = null
  return {
    running: () => /WhatsApp\.Root\.exe/i.test(run('tasklist.exe', ['/FI', 'IMAGENAME eq WhatsApp.Root.exe', '/NH']).stdout || ''),
    stop: () => void run('taskkill.exe', ['/F', '/T', '/IM', 'WhatsApp.Root.exe']),
    // With the port: as the person would open it. Without (the last start): minimised
    // and without taking the keyboard, so it doesn't land on top of what they are doing.
    start: (port) => port ? detached('explorer.exe', [`shell:AppsFolder\\${pkg}!App`]) : void spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(QUIETLY.replace('PKG', pkg), 'utf16le').toString('base64')], { stdio: 'ignore', windowsHide: true }).unref(), // not detached: PowerShell exits at once with no console at all
    before: (port) => {
      had = (ps(`[Environment]::GetEnvironmentVariable('${WEBVIEW_ARGS}','User')`).stdout || '').trim() || null
      const next = [had?.replace(/--remote-debugging-port=\S+/g, '').trim(), `--remote-debugging-port=${port}`].filter(Boolean).join(' ')
      ps(`[Environment]::SetEnvironmentVariable('${WEBVIEW_ARGS}','${next.replace(/'/g, "''")}','User')`)
    },
    after: () => void ps(`[Environment]::SetEnvironmentVariable('${WEBVIEW_ARGS}',${had ? `'${had.replace(/'/g, "''")}'` : '$null'},'User')`),
  }
}

// ── ZapZap (Linux) ──────────────────────────────────────────────────────
export function zapzapSteps(env = process.env): UnlockSteps {
  const flatpak = zapzapIsFlatpak(env)
  if (!flatpak && run('which', ['zapzap']).status !== 0) throw new CaptureError('wa_not_installed', "ZapZap isn't on this computer.")
  return {
    running: () => (flatpak ? (run('flatpak', ['ps', '--columns=application']).stdout || '').split('\n').some((l) => l.trim() === ZAPZAP_FLATPAK) : run('pgrep', ['-x', 'zapzap']).status === 0),
    stop: () => void (flatpak ? run('flatpak', ['kill', ZAPZAP_FLATPAK]) : run('pkill', ['-x', 'zapzap'])),
    start: (port) => flatpak
      ? detached('flatpak', ['run', ...(port ? [`--env=QTWEBENGINE_REMOTE_DEBUGGING=127.0.0.1:${port}`] : []), ZAPZAP_FLATPAK])
      : detached('zapzap', [], port ? { ...env, QTWEBENGINE_REMOTE_DEBUGGING: `127.0.0.1:${port}` } : env),
  }
}

export function stepsFor(platform: string = process.platform, env = process.env): UnlockSteps {
  if (platform === 'win32') return windowsSteps(env)
  if (platform === 'linux') return zapzapSteps(env)
  throw new CaptureError('not_supported', 'On a Mac, Waffles already reads message text from the WhatsApp app.')
}

async function gone(steps: UnlockSteps, ms = 15_000) { for (const t0 = Date.now(); steps.running() && Date.now() - t0 < ms; ) await sleep(300); return !steps.running() }

// Restart the app with the port, read the key, restart it without. Returns the capture.
export async function unlock(o: { steps?: UnlockSteps; port?: number; timeoutMs?: number; say?: (line: string) => void; log?: (...a: unknown[]) => void; capture?: typeof captureKeys } = {}): Promise<Capture> {
  const steps = o.steps || stepsFor()
  const say = o.say || (() => {})
  const port = o.port ?? (await freePort())
  let opened = false
  try {
    steps.before?.(port)
    if (steps.running()) { say('Closing WhatsApp…'); steps.stop(); if (!(await gone(steps))) throw new CaptureError('wa_capture_still_running', "WhatsApp didn't close. Quit it yourself, then try again.") }
    say('Starting WhatsApp to read its key…')
    const reading = (o.capture || captureKeys)({ port, timeoutMs: o.timeoutMs, log: o.log })
    reading.catch(() => {})
    opened = true
    await steps.start(port)
    return await reading
  } finally {
    try { steps.after?.() } catch {}
    // The port stays open for as long as that run of the app does: start it again the ordinary way.
    if (opened) { say('Restarting WhatsApp the ordinary way…'); steps.stop(); await gone(steps); await steps.start(null) }
  }
}

// Where the capture goes for the node to pick up (it removes the file).
export function saveCapture(home: string, capture: Capture): string {
  const dir = join(home, 'bridges', 'whatsapp-windows')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const path = join(dir, 'capture.json')
  writePrivate(path, JSON.stringify(capture))
  return path
}
