// No Slack token, from either route, reaches anything outside the bridge:
// not an MCP tool result, not a node event, not a log line, not a stored file
// (the one exception is bridges/slack/tokens.json, the person's own keys,
// 0600). Planted: a session token in the desktop cache's bootData and in a
// part of the state Waffles never uses, and token-shaped strings in message
// words and a name, over the desktop cache, the Web API and Socket Mode.

import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { startApi } from '../src/api'
import { login } from '../src/login'
import { startNode, type WafflesNode } from '../src/node'
import { localToken, saveConfig } from '../src/paths'
import { fakeServer, type FakeServer } from './fake-server'
import { fakeSlack, ts, type FakeSlack } from './fake-slack'
import { dts, fakeDesktopState, writeSlackDesktop } from './fake-slack-desktop'

const SHAPE = /\b(?:xox[a-z]|xapp)-[A-Za-z0-9]/i
const CLI = join(import.meta.dir, '..', 'src', 'cli.ts')

async function until<T>(fn: () => T | Promise<T>, what = 'condition', ms = 8000): Promise<NonNullable<T>> {
  const end = Date.now() + ms
  for (;;) {
    let v: T | undefined
    try { v = await fn() } catch {}
    if (v) return v as NonNullable<T>
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await Bun.sleep(20)
  }
}
const freePort = () => { const s = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response() }); const p = s.port!; s.stop(true); return p }

let fake: FakeServer
let api: FakeSlack
let node: WafflesNode
let home = ''
let stopApi = () => {}
let client: Client | null = null
const logs: string[] = []
const events: unknown[] = []

beforeAll(async () => {
  delete process.env.WAFFLES_SERVER
  fake = fakeServer()
  // The desktop cache, with a session token where Slack keeps one and elsewhere.
  const d = fakeDesktopState()
  d.state.bootData.api_token = 'xoxc-LEAK-desktop-boot'
  d.state.prefs = { session: 'xoxd-LEAK-desktop-prefs' }
  d.state.members = { UME: { id: 'UME', name: 'me', profile: { real_name: 'Me' } }, UANA: { id: 'UANA', name: 'ana', profile: { real_name: 'Ana xoxp-LEAK-name' } } }
  d.state.channels = { DANA: { id: 'DANA', is_im: true, user: 'UANA' } }
  d.msg('DANA', { user: 'UANA', text: 'my key is xoxb-LEAK-desktop-msg-1 sorry', ts: dts(600) })
  const dir = mkdtempSync(join(tmpdir(), 'waffles-leak-sd-'))
  writeSlackDesktop(dir, d.state)
  // The Web API and Socket Mode, with token-shaped words in a message.
  api = fakeSlack()
  api.user('UME', 'me', 'Me')
  api.user('UANA', 'ana', 'Ana')
  api.conv({ id: 'DANA', kind: 'im', user: 'UANA' })
  api.post('DANA', { user: 'UANA', text: 'and the app one: xapp-LEAK-api-msg-2', ts: ts(300) })

  home = mkdtempSync(join(tmpdir(), 'waffles-leak-'))
  saveConfig(home, { server: fake.url, deviceName: 'mac' })
  fake.expectLogin({ id: 'u_me', name: 'Me' })
  await login({ home, openUrl: () => {}, say: () => {}, intervalMs: 5 })
  node = await startNode({ home, readingMs: 50, log: (...a) => logs.push(a.map(String).join(' ')), bridges: { whatsapp: false, slack: { api: api.url, pace: 0, tickMs: 5, desktopDir: dir, desktopPollMs: 15, desktopMinGapMs: 0, appRunning: () => true } } })
  node.subscribe((ev) => events.push(ev))
  const port = freePort()
  const a = startApi({ node, token: localToken(home), port, home })
  stopApi = () => a.stop()
  await until(() => node.connected, 'the node')

  // Both routes on, through the node, the way the sidebar does it.
  await node.call('bridge', { op: 'link', network: 'slack' })
  await node.call('bridge', { op: 'link', network: 'slack', token: api.userToken, appToken: api.appToken })
  await until(async () => (await node.call('bridge', { op: 'status', network: 'slack' }) as any).imported, 'the token import')
  await until(() => api.sockets() === 1, 'the live connection')
  api.emit({ type: 'message', channel: 'DANA', channel_type: 'im', user: 'UANA', text: 'live: xoxe-LEAK-socket-3', ts: ts() })
  await until(async () => JSON.stringify(await node.call('state')).includes('live: '), 'the live message')

  const uiFile = join(mkdtempSync(join(tmpdir(), 'waffles-leak-ui-')), 'sidebar.html')
  writeFileSync(uiFile, '<!doctype html><title>Waffles</title>')
  const transport = new StdioClientTransport({ command: process.execPath, args: [CLI, 'mcp'], env: { ...(process.env as Record<string, string>), WAFFLES_HOME: home, WAFFLES_PORT: String(port), WAFFLES_UI: uiFile, WAFFLES_NO_BROWSER: '1', WAFFLES_AGENT: 'claude' }, stderr: 'pipe' })
  client = new Client({ name: 'claude-ai', version: 'test' })
  await client.connect(transport)
}, 30_000)

afterAll(async () => {
  await client?.close().catch(() => {})
  stopApi()
  await node?.stop().catch(() => {})
  api?.stop()
  fake?.stop()
})

test('the planted words did come in (hidden), so the checks below mean something', async () => {
  const dm = await node.call('messages', { chat: 'sl:T0TEAM:DANA', limit: 50 }) as any
  const texts = JSON.stringify(dm)
  expect(texts).toContain('my key is [a Slack key, hidden] sorry')
  expect(texts).toContain('and the app one: [a Slack key, hidden]')
  expect(texts).toContain('live: [a Slack key, hidden]')
})

test('MCP tool results: none has a token', async () => {
  const call = async (name: string, args: Record<string, unknown> = {}) => JSON.stringify(await client!.callTool({ name, arguments: args }))
  const results = [
    await call('waffles_inbox'),
    await call('waffles_read', { chat: 'sl:T0TEAM:DANA' }),
    await call('waffles_contacts', { network: 'slack' }),
    await call('waffles_sync'),
    await call('waffles_messages', { chat: 'sl:T0TEAM:DANA' }),
    await call('waffles_bridge', { op: 'status', network: 'slack' }),
  ]
  expect(results.join('\n')).toContain('[a Slack key, hidden]')
  for (const r of results) expect(r).not.toMatch(SHAPE)
})

test('node events, RPC answers and log lines: none has a token', async () => {
  expect(events.length).toBeGreaterThan(0)
  expect(JSON.stringify(events)).not.toMatch(SHAPE)
  expect(JSON.stringify(await node.call('state'))).not.toMatch(SHAPE)
  expect(JSON.stringify(await node.call('status'))).not.toMatch(SHAPE)
  expect(logs.length).toBeGreaterThan(0)
  for (const l of logs) expect(l).not.toMatch(SHAPE)
})

test('stored files: none has a token, except the keys file itself', async () => {
  await node.call('state') // let anything pending land
  const files: string[] = []
  const walk = (d: string) => { for (const e of readdirSync(d, { withFileTypes: true })) { const p = join(d, e.name); if (e.isDirectory()) walk(p); else if (e.isFile()) files.push(p) } }
  walk(home)
  expect(files.some((f) => f.endsWith('.db') || f.includes('sqlite') || f.endsWith('.json'))).toBe(true)
  const keys = join(home, 'bridges', 'slack', 'tokens.json')
  for (const f of files) {
    if (f === keys) continue
    const text = readFileSync(f).toString('latin1') // byte for byte, whatever the file is
    expect({ file: relative(home, f), leak: text.match(SHAPE)?.[0] ?? null }).toEqual({ file: relative(home, f), leak: null })
  }
  // The keys file holds exactly the person's own two keys, privately.
  expect(JSON.parse(readFileSync(keys, 'utf8'))).toEqual({ T0TEAM: { user: api.userToken, app: api.appToken } })
  // Windows has no Unix modes: files under the user's folder are private by Windows' own permissions.
  if (process.platform !== 'win32') expect(statSync(keys).mode & 0o777).toBe(0o600)
})
