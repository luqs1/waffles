// The launchd agent `waffles service install` writes on a Mac, in its two
// shapes: the app (when `waffles` lives inside Waffles.app) and the bare node.
import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { LABEL, appExecutable, label, plist, plistPath } from '../src/service'
import { APP_BUNDLE_ID, APP_EXECUTABLE } from '../src/rename-migrate'

// The plist is a Mac file with Mac paths in it; on Windows `join` writes them with backslashes.
describe.skipIf(process.platform === 'win32')('launchd agent', () => {
  test('~/.waffles is dev.luqmaan.waffles; any other home gets its own agent, so a second node never replaces the first', () => {
    expect(label(join(homedir(), '.waffles'))).toBe(LABEL)
    expect(label(join(homedir(), '.waffles') + '/')).toBe(LABEL)
    const other = label('/tmp/other/.waffles')
    expect(other).toMatch(/^dev\.luqmaan\.waffles\.[0-9a-f]{12}$/)
    expect(label('/tmp/another/.waffles')).not.toBe(other)
    expect(plistPath('/tmp/other/.waffles')).toBe(join(homedir(), 'Library', 'LaunchAgents', `${other}.plist`))
    expect(plistPath(join(homedir(), '.waffles'))).toBe(join(homedir(), 'Library', 'LaunchAgents', 'dev.luqmaan.waffles.plist'))
  })

  test('a `waffles` inside Waffles.app means the agent starts the app; anywhere else it does not', () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'waffles-app-')))
    try {
      const macos = join(dir, 'Waffles.app', 'Contents', 'MacOS')
      mkdirSync(macos, { recursive: true })
      writeFileSync(join(macos, 'waffles'), '')
      // The node without the app beside it is not an app install.
      expect(appExecutable(join(macos, 'waffles'))).toBeNull()
      writeFileSync(join(macos, APP_EXECUTABLE), '')
      expect(appExecutable(join(macos, 'waffles'))).toBe(join(macos, APP_EXECUTABLE))
      expect(appExecutable(join(dir, 'bin', 'waffles'))).toBeNull()
      expect(appExecutable('/Users/x/.waffles/bin/waffles')).toBeNull()
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  test('the app agent: starts Waffles.app in the background, restarts it only after a crash, and shows as Waffles in Login Items', () => {
    const xml = plist({ args: [`/Applications/Waffles.app/Contents/MacOS/${APP_EXECUTABLE}`, '--background'], home: '/Users/x/.waffles', app: true })
    expect(xml).toContain('<key>Label</key><string>dev.luqmaan.waffles</string>')
    expect(xml).toContain(`<string>/Applications/Waffles.app/Contents/MacOS/${APP_EXECUTABLE}</string>`)
    expect(xml).toContain('<string>--background</string>')
    expect(xml).toMatch(/<key>KeepAlive<\/key>\s*<dict>\s*<key>SuccessfulExit<\/key><false\/>\s*<\/dict>/)
    expect(xml).toMatch(new RegExp(`<key>AssociatedBundleIdentifiers</key>\\s*<array>\\s*<string>${APP_BUNDLE_ID.replace(/\./g, '\\.')}</string>`))
    expect(xml).toContain('<key>LimitLoadToSessionType</key><string>Aqua</string>')
    expect(xml).toContain('/Users/x/.waffles/app.log')
    // The app is a windowed program: not throttled as background work, and it is not `waffles daemon`.
    expect(xml).not.toContain('<string>Background</string>')
    expect(xml).not.toContain('<string>daemon</string>')
  })

  test('the bare agent is as before, and takes a label and an environment', () => {
    const xml = plist({ args: ['/Users/x/.waffles/bin/waffles', 'daemon'], home: '/tmp/other', label: 'dev.luqmaan.waffles.0123456789ab', env: { WAFFLES_HOME: '/tmp/other', WAFFLES_WA_MODE: 'local' } })
    expect(xml).toContain('<key>Label</key><string>dev.luqmaan.waffles.0123456789ab</string>')
    expect(xml).toContain('<key>KeepAlive</key><true/>')
    expect(xml).toContain('<key>ProcessType</key><string>Background</string>')
    expect(xml).toContain('<key>WAFFLES_HOME</key><string>/tmp/other</string>')
    expect(xml).toContain('<key>WAFFLES_WA_MODE</key><string>local</string>')
    expect(xml).toContain('/tmp/other/daemon.log')
    expect(xml).not.toContain('AssociatedBundleIdentifiers')
  })
})
