// The launchd agent `waffles service install` writes on a Mac, in its two
// shapes: the app (when `waffles` lives inside yapping.app) and the bare node.
import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { APP_BUNDLE_ID, LABEL, appExecutable, label, plist, plistPath } from '../src/service'

// The plist is a Mac file with Mac paths in it; on Windows `join` writes them with backslashes.
describe.skipIf(process.platform === 'win32')('launchd agent', () => {
  test('~/.yapping is dev.luqmaan.yapping; any other home gets its own agent, so a second node never replaces the first', () => {
    expect(label(join(homedir(), '.yapping'))).toBe(LABEL)
    expect(label(join(homedir(), '.yapping') + '/')).toBe(LABEL)
    const other = label('/tmp/other/.yapping')
    expect(other).toMatch(/^dev\.luqmaan\.yapping\.[0-9a-f]{12}$/)
    expect(label('/tmp/another/.yapping')).not.toBe(other)
    expect(plistPath('/tmp/other/.yapping')).toBe(join(homedir(), 'Library', 'LaunchAgents', `${other}.plist`))
    expect(plistPath(join(homedir(), '.yapping'))).toBe(join(homedir(), 'Library', 'LaunchAgents', 'dev.luqmaan.yapping.plist'))
  })

  test('a `waffles` inside yapping.app means the agent starts the app; anywhere else it does not', () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'yap-app-')))
    try {
      const macos = join(dir, 'yapping.app', 'Contents', 'MacOS')
      mkdirSync(macos, { recursive: true })
      writeFileSync(join(macos, 'yap'), '')
      // The node without the app beside it is not an app install.
      expect(appExecutable(join(macos, 'yap'))).toBeNull()
      writeFileSync(join(macos, 'yapping'), '')
      expect(appExecutable(join(macos, 'yap'))).toBe(join(macos, 'yapping'))
      expect(appExecutable(join(dir, 'bin', 'yap'))).toBeNull()
      expect(appExecutable('/Users/x/.yapping/bin/yap')).toBeNull()
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  test('the app agent: starts yapping.app in the background, restarts it only after a crash, and shows as Waffles in Login Items', () => {
    const xml = plist({ args: ['/Applications/yapping.app/Contents/MacOS/yapping', '--background'], home: '/Users/x/.yapping', app: true })
    expect(xml).toContain('<key>Label</key><string>dev.luqmaan.yapping</string>')
    expect(xml).toContain('<string>/Applications/yapping.app/Contents/MacOS/yapping</string>')
    expect(xml).toContain('<string>--background</string>')
    expect(xml).toMatch(/<key>KeepAlive<\/key>\s*<dict>\s*<key>SuccessfulExit<\/key><false\/>\s*<\/dict>/)
    expect(xml).toMatch(new RegExp(`<key>AssociatedBundleIdentifiers</key>\\s*<array>\\s*<string>${APP_BUNDLE_ID.replace(/\./g, '\\.')}</string>`))
    expect(xml).toContain('<key>LimitLoadToSessionType</key><string>Aqua</string>')
    expect(xml).toContain('/Users/x/.yapping/app.log')
    // The app is a windowed program: not throttled as background work, and it is not `waffles daemon`.
    expect(xml).not.toContain('<string>Background</string>')
    expect(xml).not.toContain('<string>daemon</string>')
  })

  test('the bare agent is as before, and takes a label and an environment', () => {
    const xml = plist({ args: ['/Users/x/.yapping/bin/yap', 'daemon'], home: '/tmp/other', label: 'dev.luqmaan.yapping.0123456789ab', env: { YAP_HOME: '/tmp/other', YAP_WA_MODE: 'device' } })
    expect(xml).toContain('<key>Label</key><string>dev.luqmaan.yapping.0123456789ab</string>')
    expect(xml).toContain('<key>KeepAlive</key><true/>')
    expect(xml).toContain('<key>ProcessType</key><string>Background</string>')
    expect(xml).toContain('<key>YAP_HOME</key><string>/tmp/other</string>')
    expect(xml).toContain('<key>YAP_WA_MODE</key><string>device</string>')
    expect(xml).toContain('/tmp/other/daemon.log')
    expect(xml).not.toContain('AssociatedBundleIdentifiers')
  })
})
