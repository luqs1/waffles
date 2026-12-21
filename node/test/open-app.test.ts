// Opening your chats brings Waffles.app forward: `waffles open`, and
// waffles_panel in an app that draws no panel. Never the real app: a script
// stands in for /usr/bin/open (WAFFLES_MAC_OPEN) and writes down what it got.
import { describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/client'
import { InMemoryTransport } from '@modelcontextprotocol/server'
import { APP_EXECUTABLE } from '../src/identity'
import { createMcpServer } from '../src/mcp'

function world() {
  const dir = mkdtempSync(join(tmpdir(), 'waffles-open-'))
  const bundle = join(dir, 'Waffles.app')
  mkdirSync(join(bundle, 'Contents', 'MacOS'), { recursive: true })
  writeFileSync(join(bundle, 'Contents', 'MacOS', APP_EXECUTABLE), '#!/bin/sh\nexit 1\n')
  const got = join(dir, 'opened')
  const opener = join(dir, 'open')
  writeFileSync(opener, `#!/bin/sh\necho "$@" >> "${got}"\n`)
  chmodSync(opener, 0o755)
  const run = (args: string[], env: Record<string, string> = {}) => Bun.spawnSync([process.execPath, join(import.meta.dir, '..', 'src', 'cli.ts'), 'open', ...args], {
    env: { ...(process.env as Record<string, string>), HOME: dir, WAFFLES_HOME: join(dir, '.waffles'), WAFFLES_PORT: '1', WAFFLES_MAC_APP: bundle, WAFFLES_MAC_OPEN: opener, ...env },
  }).stdout.toString()
  return { dir, bundle, run, opened: () => (existsSync(got) ? readFileSync(got, 'utf8').trim() : '') }
}

describe.skipIf(process.platform !== 'darwin')('waffles open', () => {
  test('brings the app forward', () => {
    const w = world()
    expect(w.run([])).toContain('Opened Waffles.')
    expect(w.opened()).toBe(`-a ${w.bundle}`)
  })
  test('--browser, another home or no app leaves the app alone', () => {
    const w = world()
    w.run(['--browser'])
    w.run([], { WAFFLES_HOME: join(w.dir, 'other') })
    w.run([], { WAFFLES_MAC_APP: 'none' })
    expect(w.opened()).toBe('')
  })
})

describe('waffles_panel', () => {
  async function panel(name: string, found: boolean) {
    let shows = 0
    const server = createMcpServer({ call: (async () => ({})) as any, home: '/nonexistent', origin: 'http://localhost:1', showApp: () => { shows++; return found } })
    const [a, b] = InMemoryTransport.createLinkedPair()
    await server.connect(a)
    const client = new Client({ name, version: 'test' })
    await client.connect(b)
    const r: any = await client.callTool({ name: 'waffles_panel', arguments: {} })
    return { shows, ...JSON.parse(r.content[0].text) }
  }
  test('brings the app forward where no panel is drawn, and says so if it could not', async () => {
    expect(await panel('claude-code', true)).toMatchObject({ shows: 1, shown: true, note: expect.stringContaining('its own window') })
    expect(await panel('claude-code', false)).toMatchObject({ shows: 1, shown: false })
  })
  test('draws the panel where it can, without touching the app', async () => {
    expect(await panel('claude-ai', true)).toMatchObject({ shows: 0, shown: true, note: expect.stringContaining('panel is open') })
  })
})
