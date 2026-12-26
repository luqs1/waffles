// Slack's leak check (slack-leaks.test.ts), for the other sign-ins: no Teams
// or Gmail credential reaches anything outside its own bridge. Not an MCP
// tool result, not a node event, not an RPC answer, not a log line, not a
// stored file (the exceptions are the keys files themselves:
// bridges/teams/token.json and bridges/email-gmail/accounts.json, 0600).
//
// Three routes on one node: Teams through Microsoft Graph, Gmail by signing
// in (both against fakes), and a second node reading a pretend Teams cache
// with a token planted where the client keeps one and beside a message.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { startApi } from '../src/api'
import { login } from '../src/login'
import { startNode, type WafflesNode } from '../src/node'
import { localToken, saveConfig } from '../src/paths'
import type { BridgeOptions } from '../src/bridges'
import { fakeServer, type FakeServer } from './fake-server'
import { fakeGraph, type FakeGraph, type FUser } from './fake-graph'
import { fakeGmail, type FakeGmail } from './fake-gmail'
import { writeIndexedDb } from './fixtures/idb-writer'
import { SECRET_SHAPE } from '../src/redact'

delete process.env.WAFFLES_SERVER
delete process.env.WAFFLES_AGENT

const CLI = join(import.meta.dir, '..', 'src', 'cli.ts')
const DAY = 86400_000
// What the fakes issue (at-…, rt-…), and the shape of a real Microsoft or Google token.
const SHAPE = /\b(?:at|rt)-\d+-[0-9a-z]{6,}|\b(?:at|rt)-[0-9a-f]{16}\b|\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}|\bya29\.[A-Za-z0-9_-]{8,}|\b1\/\/0[A-Za-z0-9_-]{8,}/

// Token-shaped strings other people put in their messages and names (made up,
// and built in pieces so no scanner takes them for real keys).
const PLANT = {
  jwt: 'eyJhbGciOiJSUzI1NiJ9' + '.eyJwbGFudGVkIjoibXNnIn0.' + 'S1gnatureP1anted',
  msRefresh: '0.A' + 'XoAP1anted'.repeat(6),
  ya29: 'ya' + '29.a0P1anted' + 'x'.repeat(24),
  googleRefresh: '1/' + '/0gP1anted' + 'y'.repeat(24),
  github: 'gh' + 'p_' + 'P1anted'.repeat(6),
  apiKey: 'sk-' + 'ant-api03-' + 'P1anted'.repeat(6),
}
const PLANTS = Object.values(PLANT)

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

// A signed-in node with the local API and a real `waffles mcp` in front of it.
async function harness(fake: FakeServer, bridges: Partial<BridgeOptions>) {
  const home = mkdtempSync(join(tmpdir(), 'waffles-oauth-leak-'))
  const logs: string[] = []
  const events: unknown[] = []
  saveConfig(home, { server: fake.url, deviceName: 'mac' })
  fake.expectLogin({ id: 'u_me', name: 'Me' })
  await login({ home, openUrl: () => {}, say: () => {}, intervalMs: 5 })
  const node = await startNode({ home, readingMs: 50, log: (...a) => logs.push(a.map(String).join(' ')), bridges: { whatsapp: false, slack: false, ...bridges } as BridgeOptions })
  node.subscribe((ev) => events.push(ev))
  const port = freePort()
  const a = startApi({ node, token: localToken(home), port, home })
  await until(() => node.connected, 'the node')
  const uiFile = join(mkdtempSync(join(tmpdir(), 'waffles-oauth-leak-ui-')), 'sidebar.html')
  writeFileSync(uiFile, '<!doctype html><title>Waffles</title>')
  const transport = new StdioClientTransport({ command: process.execPath, args: [CLI, 'mcp'], env: { ...(process.env as Record<string, string>), WAFFLES_HOME: home, WAFFLES_PORT: String(port), WAFFLES_UI: uiFile, WAFFLES_NO_BROWSER: '1', WAFFLES_AGENT: 'claude' }, stderr: 'pipe' })
  const client = new Client({ name: 'claude-ai', version: 'test' })
  return {
    home, node, logs, events, client,
    connect: () => client.connect(transport),
    tool: async (name: string, args: Record<string, unknown> = {}) => JSON.stringify(await client.callTool({ name, arguments: args })),
    stop: async () => { await client.close().catch(() => {}); a.stop(); await node.stop().catch(() => {}) },
  }
}
type Harness = Awaited<ReturnType<typeof harness>>

// Every file under the home, except the keys files, byte for byte.
function storedLeaks(home: string, secrets: string[], keysFiles: string[]) {
  const files: string[] = []
  const walk = (d: string) => { for (const e of readdirSync(d, { withFileTypes: true })) { const p = join(d, e.name); if (e.isDirectory()) walk(p); else if (e.isFile()) files.push(p) } }
  walk(home)
  const out: { file: string; leak: string }[] = []
  for (const f of files) {
    if (keysFiles.includes(f)) continue
    const text = readFileSync(f).toString('latin1')
    const hit = secrets.find((s) => text.includes(s)) || text.match(SHAPE)?.[0] || text.match(SECRET_SHAPE)?.[0]
    if (hit) out.push({ file: relative(home, f), leak: hit })
  }
  return { files, leaks: out }
}

function expectClean(h: Harness, results: string[], secrets: string[]) {
  const all = [...results, JSON.stringify(h.events), ...h.logs]
  for (const s of all) {
    for (const t of secrets) expect(s.includes(t)).toBe(false)
    expect(s).not.toMatch(SHAPE)
    expect(s).not.toMatch(SECRET_SHAPE)
  }
}

describe('Teams (Microsoft Graph) and Gmail on one node', () => {
  let fake: FakeServer
  let graph: FakeGraph
  let gmail: FakeGmail
  let h: Harness
  let secrets: string[] = []
  const SAM: FUser = { id: 'sam-oid', displayName: 'Sam Lee', email: 'sam@contoso.test' }

  beforeAll(async () => {
    fake = fakeServer()
    graph = fakeGraph()
    const dm = '19:me-oid_sam-oid@unq.gbl.spaces'
    graph.chat({ id: dm, chatType: 'oneOnOne', members: [SAM] })
    graph.say(dm, SAM, '<p>see you at ten</p>', { at: Date.now() - DAY })
    // Other people's words with token shapes in them, and a name with one.
    graph.say(dm, SAM, `<p>try Bearer ${PLANT.jwt} or ${PLANT.msRefresh}</p>`, { at: Date.now() - DAY + 500 })
    const CARL: FUser = { id: 'carl-oid', displayName: `Carl ${PLANT.github}`, email: 'carl@contoso.test' }
    graph.chat({ id: '19:me-oid_carl-oid@unq.gbl.spaces', chatType: 'oneOnOne', members: [CARL] })
    graph.say('19:me-oid_carl-oid@unq.gbl.spaces', CARL, `<p>my key ${PLANT.apiKey}</p>`, { at: Date.now() - DAY + 600 })
    // Volume, so the bounds below mean something: many chats on both, long words.
    const long = 'word '.repeat(400)
    for (let i = 0; i < 45; i++) {
      const p: FUser = { id: `p${i}-oid`, displayName: `Person ${i}`, email: `p${i}@contoso.test` }
      graph.chat({ id: `19:me-oid_p${i}-oid@unq.gbl.spaces`, chatType: 'oneOnOne', members: [p] })
      graph.say(`19:me-oid_p${i}-oid@unq.gbl.spaces`, p, `<p>${long}${i}</p>`, { at: Date.now() - 2 * DAY + i * 1000 })
    }
    gmail = fakeGmail()
    gmail.account('me@gmail.com')
    for (let i = 0; i < 45; i++) gmail.message('me@gmail.com', { from: { address: `f${i}@friends.example`, name: `Friend ${i}` }, to: [{ address: 'me@gmail.com', name: 'Me' }], cc: Array.from({ length: 8 }, (_, k) => ({ address: `cc${k}@x.example`, name: `Cc ${k}` })), subject: `Thread ${i} ${long.slice(0, 300)}`, text: long, thread: `t-v${i}`, date: Date.now() - 2 * DAY + i * 1000, labels: ['INBOX', 'CATEGORY_PERSONAL'] })
    gmail.message('me@gmail.com', { from: { address: 'ana@friends.example', name: 'Ana Diaz' }, to: [{ address: 'me@gmail.com', name: 'Me' }], subject: 'Dinner?', text: 'Free Thursday?', thread: 't-1', date: Date.now() - DAY, labels: ['INBOX', 'CATEGORY_PERSONAL'] })
    gmail.message('me@gmail.com', { from: { address: 'dev@friends.example', name: `Dev ${PLANT.github}` }, to: [{ address: 'me@gmail.com', name: 'Me' }], subject: `Keys ${PLANT.ya29}`, text: `refresh ${PLANT.googleRefresh} and ${PLANT.jwt}, also ${PLANT.apiKey}`, thread: 't-keys', date: Date.now() - DAY + 700, labels: ['INBOX', 'CATEGORY_PERSONAL'] })
    h = await harness(fake, {
      teams: { mode: 'graph', clientId: 'test-client', login: graph.url, graph: `${graph.url}/v1.0`, gapMs: 0, laneGapMs: 0, yieldMs: 0, pollMs: 600_000 },
      email: { dataDir: join(tmpdir(), 'waffles-oauth-leak-no-mail'), pollMs: 20, appRunning: () => null, gmail: { client: gmail.client, endpoints: gmail.endpoints, syncMs: 50 } },
    })
    // Teams: sign in the way the CLI does (the node hands back the page; a browser finishes it).
    const t = await h.node.call('bridge', { op: 'link', network: 'teams' }) as { url: string }
    await (await fetch(t.url, { redirect: 'follow' })).text()
    await until(async () => (await h.node.call('bridge', { op: 'status', network: 'teams' }) as any).imported, 'the Teams import')
    // Gmail: the consent page, a yes, and its mail in the inbox.
    const g = await h.node.call('bridge', { op: 'connect', network: 'email', provider: 'gmail' }) as { url: string }
    await (await fetch(gmail.consent(g.url, 'me@gmail.com', true))).text()
    await until(async () => JSON.stringify(await h.node.call('inbox', { network: 'email' })).includes('Dinner?'), 'Gmail in the inbox')
    await until(async () => JSON.stringify(await h.node.call('inbox', { network: 'teams' })).includes('try Bearer'), 'Teams in the inbox')
    const tok = JSON.parse(readFileSync(join(h.home, 'bridges', 'teams', 'token.json'), 'utf8'))
    secrets = [tok.access, tok.refresh, ...gmail.tokens()].filter((s) => typeof s === 'string' && s.length > 6)
    await h.connect()
  }, 30_000)
  afterAll(async () => { await h?.stop(); graph?.stop(); gmail?.stop(); fake?.stop() })

  test('both signed in, so the checks below mean something', () => {
    expect(secrets.length).toBeGreaterThanOrEqual(4)
    expect(secrets.every((s) => SHAPE.test(s))).toBe(true)
    for (const p of PLANTS) expect({ p, shaped: SECRET_SHAPE.test(p) }).toEqual({ p, shaped: true })
  })

  test('token shapes in other people\'s Teams and Gmail words and names came in hidden', async () => {
    const teams = JSON.stringify(await h.node.call('read', { chat: `tm:${graph.tenant}:sam-oid` })) + JSON.stringify(await h.node.call('read', { chat: `tm:${graph.tenant}:carl-oid` }))
    expect(teams).toContain('try Bearer [a key, hidden] or [a key, hidden]')
    expect(teams).toContain('my key [a key, hidden]')
    expect(teams).toContain('Carl [a key, hidden]')
    const inbox = JSON.stringify(await h.node.call('inbox', { network: 'email', query: 'Keys' }))
    expect(inbox).toContain('Keys [a key, hidden]')
    const chat = JSON.parse(inbox).chats[0].chat
    const mail = JSON.stringify(await h.node.call('read', { chat }))
    expect(mail).toContain('refresh [a key, hidden] and [a key, hidden], also [a key, hidden]')
    expect(mail).toContain('Dev [a key, hidden]')
    for (const p of PLANTS) expect(teams + inbox + mail).not.toContain(p)
  })

  test('MCP tool results, events, RPC answers and log lines: no Teams or Gmail token', async () => {
    const results = [
      await h.tool('waffles_inbox'),
      await h.tool('waffles_inbox', { network: 'teams' }),
      await h.tool('waffles_inbox', { network: 'email' }),
      await h.tool('waffles_contacts', { network: 'teams' }),
      await h.tool('waffles_contacts', { network: 'email' }),
      await h.tool('waffles_sync'),
      await h.tool('waffles_bridge', { op: 'status', network: 'teams' }),
      await h.tool('waffles_bridge', { op: 'status', network: 'email' }),
      JSON.stringify(await h.node.call('state')),
      JSON.stringify(await h.node.call('status')),
    ]
    expect(results.join('\n')).toContain('try Bearer [a key, hidden]')
    expect(results.join('\n')).toContain('Dinner?')
    expect(h.events.length).toBeGreaterThan(0)
    expect(h.logs.length).toBeGreaterThan(0)
    expectClean(h, results, secrets)
  })

  test('waffles_inbox stays a size an agent can take with several networks, and filters by each', async () => {
    const r0 = JSON.parse(await h.tool('waffles_inbox')) as any
    const all = JSON.parse(r0.content[0].text)
    expect(r0.structuredContent).toBeUndefined() // the model's answer comes once
    expect(all.total).toBeGreaterThan(90)
    expect(all.showing).toBeLessThanOrEqual(30)
    expect(all.next).toBeTruthy()
    // The same measure as big.test.ts: the answer's text, what the model reads.
    const text = (r: any) => r.content.map((c: any) => c.text || '').join('').length
    expect(text(r0)).toBeLessThan(20_000)
    for (const network of ['waffles', 'whatsapp', 'slack', 'teams', 'email']) {
      const r = JSON.parse(await h.tool('waffles_inbox', { network }))
      expect({ network, error: !!r.isError }).toEqual({ network, error: false })
      expect(text(r)).toBeLessThan(20_000)
    }
  })

  test('stored files: none has a token, except the two keys files (0600)', async () => {
    const keys = [join(h.home, 'bridges', 'teams', 'token.json'), join(h.home, 'bridges', 'email-gmail', 'accounts.json')]
    const { files, leaks } = storedLeaks(h.home, [...secrets, ...PLANTS], keys)
    expect(files.some((f) => f.endsWith('cache.sqlite'))).toBe(true)
    expect(leaks).toEqual([])
    // Windows has no Unix modes: files under the user's folder are private by Windows' own permissions.
    if (process.platform !== 'win32') for (const k of keys) expect(statSync(k).mode & 0o777).toBe(0o600)
  })
})

describe('Teams from the app’s own cache, with a token planted in it', () => {
  const T = '11111111-2222-3333-4444-555555555555'
  const ME = 'me-oid'
  const DM = `19:${ME}_sam-oid@unq.gbl.spaces`
  const JWT = 'eyJ0eXAiOiJKV1QiLCJhbGciOiJSUzI1NiJ9.eyJMRUFLIjoidGVhbXMtbG9jYWwifQ.c2lnbmF0dXJlLWxlYWs'
  const name = (manager: string) => `Teams:${manager}:react-web-client:${T}:${ME}:en-us`
  let fake: FakeServer
  let h: Harness

  beforeAll(async () => {
    fake = fakeServer()
    const dir = join(mkdtempSync(join(tmpdir(), 'waffles-oauth-leak-teams-')), 'EBWebView', 'WV2Profile_tfw', 'IndexedDB', 'https_teams.microsoft.com_0.indexeddb.leveldb')
    const t1 = Date.now() - DAY
    writeIndexedDb(dir, [
      { id: 1, name: name('replychain-manager'), stores: [{ name: 'replychains', records: [{ key: `${DM}:${t1}`, value: { conversationId: DM, replyChainId: String(t1), messageMap: {
        [String(t1)]: { id: String(t1), content: `<p>lunch? ${PLANT.github} ${PLANT.googleRefresh}</p>`, messageType: 'RichText/Html', creator: '8:orgid:sam-oid', imDisplayName: 'Sam Lee', originalArrivalTime: t1, isSentByCurrentUser: false, properties: { skypeToken: JWT }, authorization: `Bearer ${JWT}` },
      } } }] }] },
      { id: 2, name: name('conversation-manager'), stores: [{ name: 'conversations', records: [
        { key: DM, value: { id: DM, type: 'Chat', threadProperties: { threadType: 'chat' }, chatTitle: { shortTitle: 'Sam', longTitle: 'Sam Lee' }, token: JWT } },
      ] }] },
      { id: 3, name: name('profiles'), stores: [{ name: 'profiles', records: [{ key: '8:orgid:sam-oid', value: { mri: '8:orgid:sam-oid', objectId: 'sam-oid', displayName: 'Sam Lee', email: 'sam@contoso.test', accessToken: JWT } }] }] },
      { id: 4, name: name('auth-manager'), stores: [{ name: 'tokens', records: [{ key: 'skype', value: { token: JWT, refresh: `1//0${'x'.repeat(20)}` } }] }] },
    ])
    h = await harness(fake, { teams: { mode: 'local', local: { dirs: [dir], pollMs: 20, appRunning: () => true } } })
    await h.node.call('bridge', { op: 'link', network: 'teams' })
    await until(async () => JSON.stringify(await h.node.call('inbox', { network: 'teams' })).includes('lunch?'), 'the cached chat in the inbox')
    await h.connect()
  }, 30_000)
  afterAll(async () => { await h?.stop(); fake?.stop() })

  test('the chat came in; the token beside it did not, anywhere', async () => {
    const results = [
      await h.tool('waffles_inbox'),
      await h.tool('waffles_read', { chat: `tm:${T}:sam-oid` }),
      await h.tool('waffles_contacts', { network: 'teams' }),
      await h.tool('waffles_bridge', { op: 'status', network: 'teams' }),
      JSON.stringify(await h.node.call('state')),
      JSON.stringify(await h.node.call('status')),
    ]
    expect(results.join('\n')).toContain('lunch? [a key, hidden] [a key, hidden]')
    expectClean(h, results, [JWT, ...PLANTS])
    expect(storedLeaks(h.home, [JWT, ...PLANTS], []).leaks).toEqual([])
  })
})
