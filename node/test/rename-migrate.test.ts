// The one-time move from the old name to Waffles on a person's machine
// (src/rename-migrate.ts). Every case runs in a throwaway HOME: the real
// home folder is never named, read or moved here.
import { describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, rmSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, renameSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { migrateHome, LAUNCH_LABEL, OLD_LAUNCH_LABEL } from '../src/rename-migrate'

const OLD = '.yapping'
const NEW = '.waffles'
const tmpHome = () => realpathSync(mkdtempSync(join(tmpdir(), 'waffles-rename-')))
const recorder = (answers: Record<string, { code: number; out: string }> = {}) => {
  const calls: string[] = []
  const run = (cmd: string[]) => {
    const c = cmd.join(' ')
    calls.push(c)
    const k = Object.keys(answers).find((a) => c.startsWith(a))
    return k ? answers[k] : { code: 0, out: '' }
  }
  return { calls, run }
}
// A home from before the rename: keys, sign-in, messages, a file, the command link.
function oldInstall(h: string, app?: string) {
  const d = join(h, OLD)
  mkdirSync(join(d, 'files'), { recursive: true, mode: 0o700 })
  writeFileSync(join(d, 'keys.json'), '{"k":1}', { mode: 0o600 })
  writeFileSync(join(d, 'config.json'), '{"server":"https://waffles.to","deviceToken":"t"}', { mode: 0o600 })
  writeFileSync(join(d, 'node.db'), 'messages')
  writeFileSync(join(d, 'files', 'a.txt'), 'a file')
  mkdirSync(join(d, 'bin'))
  if (app) symlinkSync(join(app, 'Contents', 'MacOS', 'yap'), join(d, 'bin', 'waffles'))
  return d
}
function fakeApp(h: string) {
  const app = join(h, 'Applications', 'Waffles.app')
  mkdirSync(join(app, 'Contents', 'MacOS'), { recursive: true })
  for (const f of ['yapping', 'waffles']) writeFileSync(join(app, 'Contents', 'MacOS', f), '#!/bin/sh\n')
  return app
}
function oldAgent(h: string, app: string) {
  const dir = join(h, 'Library', 'LaunchAgents')
  mkdirSync(dir, { recursive: true })
  const p = join(dir, `${OLD_LAUNCH_LABEL}.plist`)
  writeFileSync(p, `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
  <key>Label</key><string>${OLD_LAUNCH_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${app}/Contents/MacOS/yapping</string>
    <string>--background</string>
  </array>
  <key>AssociatedBundleIdentifiers</key>
  <array>
    <string>dev.luqmaan.yapping</string>
  </array>
  <key>StandardOutPath</key><string>${h}/${OLD}/app.log</string>
</dict>
</plist>
`)
  return p
}

describe('the home folder moves once from its old name', () => {
  test('fresh install: nothing to move, ~/.waffles is the home, nothing is run', () => {
    const h = tmpHome()
    const { calls, run } = recorder()
    const r = migrateHome({ homedir: h, platform: 'darwin', env: {}, run })
    expect(r).toMatchObject({ home: join(h, NEW), moved: false, steps: [] })
    expect(r.warning).toBeUndefined()
    expect(existsSync(join(h, OLD))).toBe(false)
    expect(calls).toEqual([])
  })

  test('old only (Mac): moved whole, old path left as a link, login agent renamed and swapped, command relinked', () => {
    const h = tmpHome()
    const app = fakeApp(h)
    oldInstall(h, app)
    const plist = oldAgent(h, app)
    const { calls, run } = recorder()
    const r = migrateHome({ homedir: h, platform: 'darwin', env: {}, run })
    expect(r.home).toBe(join(h, NEW))
    expect(r.moved).toBe(true)
    expect(r.warning).toBeUndefined()
    // Everything is in the new folder, byte for byte, with its modes.
    expect(readFileSync(join(h, NEW, 'keys.json'), 'utf8')).toBe('{"k":1}')
    expect(readFileSync(join(h, NEW, 'files', 'a.txt'), 'utf8')).toBe('a file')
    expect(lstatSync(join(h, NEW)).mode & 0o777).toBe(0o700)
    expect(lstatSync(join(h, NEW, 'keys.json')).mode & 0o777).toBe(0o600)
    // The old path is a link to it, not a second copy.
    expect(lstatSync(join(h, OLD)).isSymbolicLink()).toBe(true)
    expect(readlinkSync(join(h, OLD))).toBe(NEW)
    expect(readFileSync(join(h, OLD, 'node.db'), 'utf8')).toBe('messages')
    // The login agent: new label and log path; the program and bundle id stay.
    expect(existsSync(plist)).toBe(false)
    const xml = readFileSync(join(h, 'Library', 'LaunchAgents', `${LAUNCH_LABEL}.plist`), 'utf8')
    expect(xml).toContain(`<key>Label</key><string>${LAUNCH_LABEL}</string>`)
    expect(xml).toContain(`<string>${app}/Contents/MacOS/yapping</string>`)
    expect(xml).toContain('<string>dev.luqmaan.yapping</string>') // AssociatedBundleIdentifiers
    expect(xml).toContain(`${h}/${NEW}/app.log`)
    expect(xml).not.toContain(`/${OLD}/`)
    const uid = process.getuid!()
    expect(calls).toEqual([`launchctl bootout gui/${uid}/${OLD_LAUNCH_LABEL}`, `launchctl bootstrap gui/${uid} ${join(h, 'Library', 'LaunchAgents', `${LAUNCH_LABEL}.plist`)}`])
    // bin/waffles pointed at the node's old name inside the app.
    expect(readlinkSync(join(h, NEW, 'bin', 'waffles'))).toBe(join(app, 'Contents', 'MacOS', 'waffles'))
    // What happened is written down.
    expect(readFileSync(join(h, NEW, 'rename.log'), 'utf8')).toContain(`moved ${join(h, OLD)} to ${join(h, NEW)}`)
  })

  test('started by the old login agent: its file is replaced, but the running job is left until the next login', () => {
    const h = tmpHome()
    const app = fakeApp(h)
    oldInstall(h, app)
    oldAgent(h, app)
    const { calls, run } = recorder()
    const r = migrateHome({ homedir: h, platform: 'darwin', env: { XPC_SERVICE_NAME: OLD_LAUNCH_LABEL }, run })
    expect(r.moved).toBe(true)
    expect(calls).toEqual([]) // never unloads the job it runs in
    expect(existsSync(join(h, 'Library', 'LaunchAgents', `${LAUNCH_LABEL}.plist`))).toBe(true)
    expect(r.steps.join('\n')).toContain('takes over at the next login')
  })

  test('the old agent not loaded: files swapped, nothing loaded in its place', () => {
    const h = tmpHome()
    const app = fakeApp(h)
    oldInstall(h, app)
    oldAgent(h, app)
    const { calls, run } = recorder({ 'launchctl bootout': { code: 3, out: 'No such process' } })
    migrateHome({ homedir: h, platform: 'darwin', env: {}, run })
    expect(calls).toEqual([`launchctl bootout gui/${process.getuid!()}/${OLD_LAUNCH_LABEL}`])
  })

  test('both present: neither is touched; the new one is used', () => {
    const h = tmpHome()
    oldInstall(h)
    mkdirSync(join(h, NEW))
    writeFileSync(join(h, NEW, 'config.json'), '{"deviceToken":"new"}')
    const { calls, run } = recorder()
    const r = migrateHome({ homedir: h, platform: 'darwin', env: {}, run })
    expect(r).toMatchObject({ home: join(h, NEW), moved: false })
    expect(r.warning).toContain('both')
    expect(lstatSync(join(h, OLD)).isDirectory()).toBe(true)
    expect(readFileSync(join(h, OLD, 'keys.json'), 'utf8')).toBe('{"k":1}')
    expect(readFileSync(join(h, NEW, 'config.json'), 'utf8')).toBe('{"deviceToken":"new"}')
    expect(calls).toEqual([])
  })

  test('both present, only the old one signed in: the old one is used, neither touched', () => {
    const h = tmpHome()
    oldInstall(h)
    mkdirSync(join(h, NEW))
    const r = migrateHome({ homedir: h, platform: 'darwin', env: {}, run: recorder().run })
    expect(r.home).toBe(join(h, OLD))
    expect(existsSync(join(h, NEW))).toBe(true)
    expect(readFileSync(join(h, OLD, 'config.json'), 'utf8')).toContain('deviceToken')
  })

  test('move fails (the folder above is read-only): the old folder is used as it is, nothing lost, reason logged', () => {
    const h = tmpHome()
    oldInstall(h)
    const lines: string[] = []
    chmodSync(h, 0o555)
    let r
    try {
      r = migrateHome({ homedir: h, platform: 'darwin', env: {}, run: recorder().run, log: (l) => lines.push(l) })
    } finally {
      chmodSync(h, 0o755)
    }
    expect(r.home).toBe(join(h, OLD))
    expect(r.moved).toBe(false)
    expect(r.warning).toContain("couldn't move")
    expect(lines.join('\n')).toContain('EACCES')
    expect(existsSync(join(h, NEW))).toBe(false)
    expect(readFileSync(join(h, OLD, 'keys.json'), 'utf8')).toBe('{"k":1}')
    expect(readFileSync(join(h, OLD, 'node.db'), 'utf8')).toBe('messages')
    // …and the next start tries again, and succeeds.
    const again = migrateHome({ homedir: h, platform: 'darwin', env: {}, run: recorder().run })
    expect(again).toMatchObject({ home: join(h, NEW), moved: true })
  })

  test('move fails for any other reason (a Windows file lock, say): same fallback', () => {
    const h = tmpHome()
    oldInstall(h)
    const r = migrateHome({ homedir: h, platform: 'win32', env: {}, run: recorder().run, rename: () => { throw Object.assign(new Error('busy'), { code: 'EBUSY' }) } })
    expect(r.home).toBe(join(h, OLD))
    expect(r.warning).toContain('EBUSY')
    expect(lstatSync(join(h, OLD)).isDirectory()).toBe(true)
  })

  test('another process moved it a moment earlier: the new folder is used', () => {
    const h = tmpHome()
    oldInstall(h)
    const r = migrateHome({ homedir: h, platform: 'darwin', env: {}, run: recorder().run, rename: (a, b) => { renameSync(a, b); throw Object.assign(new Error('gone'), { code: 'ENOENT' }) } })
    expect(r.home).toBe(join(h, NEW))
    expect(r.warning).toBeUndefined()
  })

  test('runs once: a second start changes nothing', () => {
    const h = tmpHome()
    const app = fakeApp(h)
    oldInstall(h, app)
    oldAgent(h, app)
    migrateHome({ homedir: h, platform: 'darwin', env: {}, run: recorder().run })
    const { calls, run } = recorder()
    const r = migrateHome({ homedir: h, platform: 'darwin', env: {}, run })
    expect(r).toMatchObject({ home: join(h, NEW), moved: false, steps: [] })
    expect(calls).toEqual([])
  })

  test('Linux: the systemd user unit is renamed and swapped', () => {
    const h = tmpHome()
    oldInstall(h)
    const dir = join(h, '.config', 'systemd', 'user')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'yapping.service'), `# journalctl --user -u yapping.service\n[Service]\nExecStart="${h}/${OLD}/bin/waffles" "daemon"\nDescription=Waffles node (${h}/${OLD})\n`)
    const { calls, run } = recorder()
    const r = migrateHome({ homedir: h, platform: 'linux', env: {}, run })
    expect(r.moved).toBe(true)
    expect(existsSync(join(dir, 'yapping.service'))).toBe(false)
    const unit = readFileSync(join(dir, 'waffles.service'), 'utf8')
    expect(unit).toContain(`ExecStart="${h}/${NEW}/bin/waffles" "daemon"`)
    expect(unit).toContain('-u waffles.service')
    expect(unit).not.toContain(OLD)
    expect(calls).toContain('systemctl --user enable --now waffles.service')
    expect(calls).toContain('systemctl --user disable yapping.service')
  })

  test('Windows: the login entry is renamed and points at the new folder and program names', () => {
    const h = tmpHome()
    oldInstall(h)
    const oldDir = join(h, OLD)
    const { calls, run } = recorder({
      'reg query': { code: 0, out: `\r\nHKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Run\r\n    yapping    REG_SZ    ${oldDir}\\bin\\yapd.exe supervise --home ${oldDir}\r\n` },
    })
    const r = migrateHome({ homedir: h, platform: 'win32', env: {}, run })
    expect(r.moved).toBe(true)
    const add = calls.find((c) => c.startsWith('reg add'))!
    expect(add).toContain(' /v waffles ')
    expect(add).toContain(`${join(h, NEW)}\\bin\\wafflesd.exe supervise --home ${join(h, NEW)}`)
    expect(calls).toContain('reg delete HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run /v yapping /f')
  })

  test('reinstalled as the renamed app: the login agent follows its new executable and bundle id', () => {
    const h = tmpHome()
    const app = fakeApp(h)
    oldInstall(h, app)
    oldAgent(h, app)
    migrateHome({ homedir: h, platform: 'darwin', env: {}, run: recorder().run }) // a `waffles` command ran first
    // The new app put over the old one: new executable and bundle id, the old executable gone.
    rmSync(join(app, 'Contents', 'MacOS', 'yapping'))
    writeFileSync(join(app, 'Contents', 'MacOS', 'WafflesApp'), '#!/bin/sh\n')
    writeFileSync(join(app, 'Contents', 'Info.plist'), '<plist><dict>\n  <key>CFBundleIdentifier</key><string>dev.luqmaan.waffles</string>\n  <key>CFBundleExecutable</key><string>WafflesApp</string>\n</dict></plist>\n')
    const fromApp = recorder()
    const r = migrateHome({ homedir: h, platform: 'darwin', env: {}, run: fromApp.run, load: false })
    const xml = readFileSync(join(h, 'Library', 'LaunchAgents', `${LAUNCH_LABEL}.plist`), 'utf8')
    expect(xml).toContain(`<string>${app}/Contents/MacOS/WafflesApp</string>`)
    expect(xml).toMatch(/<key>AssociatedBundleIdentifiers<\/key>\s*<array>\s*<string>dev\.luqmaan\.waffles<\/string>/)
    expect(xml).toContain(`<key>Label</key><string>${LAUNCH_LABEL}</string>`)
    expect(fromApp.calls).toEqual([]) // the app never reloads its own job
    expect(r.steps.join('\n')).toContain('takes over at the next login')
    // Once is enough.
    const again = recorder()
    expect(migrateHome({ homedir: h, platform: 'darwin', env: {}, run: again.run }).steps).toEqual([])
    expect(again.calls).toEqual([])
  })

  test('the identity change seen from the command line reloads the job now', () => {
    const h = tmpHome()
    const app = fakeApp(h)
    oldInstall(h, app)
    oldAgent(h, app)
    migrateHome({ homedir: h, platform: 'darwin', env: {}, run: recorder().run })
    rmSync(join(app, 'Contents', 'MacOS', 'yapping'))
    writeFileSync(join(app, 'Contents', 'MacOS', 'WafflesApp'), '#!/bin/sh\n')
    const { calls, run } = recorder()
    migrateHome({ homedir: h, platform: 'darwin', env: {}, run })
    const uid = process.getuid!()
    expect(calls).toEqual([`launchctl bootout gui/${uid}/${LAUNCH_LABEL}`, `launchctl bootstrap gui/${uid} ${join(h, 'Library', 'LaunchAgents', `${LAUNCH_LABEL}.plist`)}`])
  })

  test('the app itself, over an old install: moves everything, unloads the old job, loads nothing', () => {
    const h = tmpHome()
    const app = fakeApp(h)
    oldInstall(h, app)
    oldAgent(h, app)
    rmSync(join(app, 'Contents', 'MacOS', 'yapping'))
    writeFileSync(join(app, 'Contents', 'MacOS', 'WafflesApp'), '#!/bin/sh\n')
    const { calls, run } = recorder()
    const r = migrateHome({ homedir: h, platform: 'darwin', env: { XPC_SERVICE_NAME: 'application.dev.luqmaan.waffles.1234' }, run, load: false })
    expect(r).toMatchObject({ home: join(h, NEW), moved: true })
    expect(calls).toEqual([`launchctl bootout gui/${process.getuid!()}/${OLD_LAUNCH_LABEL}`])
    const xml = readFileSync(join(h, 'Library', 'LaunchAgents', `${LAUNCH_LABEL}.plist`), 'utf8')
    expect(xml).toContain(`<string>${app}/Contents/MacOS/WafflesApp</string>`)
    expect(readlinkSync(join(h, NEW, 'bin', 'waffles'))).toBe(join(app, 'Contents', 'MacOS', 'waffles'))
  })

  test('`waffles --version` (what build scripts run on a developer\'s Mac) never moves anything', () => {
    const h = tmpHome()
    oldInstall(h)
    const env = { ...process.env, HOME: h }
    delete (env as Record<string, string | undefined>).WAFFLES_HOME
    const r = Bun.spawnSync(['bun', join(import.meta.dir, '..', 'src', 'cli.ts'), '--version'], { env, stdout: 'pipe', stderr: 'pipe' })
    expect(r.exitCode).toBe(0)
    expect(lstatSync(join(h, OLD)).isDirectory()).toBe(true)
    expect(existsSync(join(h, NEW))).toBe(false)
  })
})
