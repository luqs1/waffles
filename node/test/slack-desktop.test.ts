// The Slack bridge's local route: the Slack desktop app's own cache on this
// computer. The decoder is checked against a blob real Chromium wrote (fake
// data, test/fixtures/slack-desktop); the bridge against caches written by
// test/fake-slack-desktop.ts. Nothing here reads the real Slack app's files.

import { afterEach, describe, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BridgeBatch, BridgedMessage } from '../src/bridges'
import { SlackBridge, type SlackOptions } from '../src/bridges/slack'
import { BLOB_DIR, decodeBlob, findSlackDesktop, readSlackDesktop, slackDesktopDirs } from '../src/bridges/slack-desktop/reader'
import { dts, encodeV8, fakeDesktopState, slackBlob, writeSlackDesktop, type FakeDesktop } from './fake-slack-desktop'
import { fakeSlack, type FakeSlack } from './fake-slack'

const FIXTURE = join(import.meta.dir, 'fixtures', 'slack-desktop', 'chromium-v21-snappy.blob')
const HOUR = 3600

async function until<T>(fn: () => T | Promise<T>, what = 'condition', ms = 5000): Promise<NonNullable<T>> {
  const end = Date.now() + ms
  for (;;) {
    let v: T | undefined
    try { v = await fn() } catch {}
    if (v) return v as NonNullable<T>
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await Bun.sleep(10)
  }
}

describe('reading the cache format', () => {
  // That the decoder matches Node's own on this blob is tested with the shared
  // reader (test/chromium-idb.test.ts); here, that the Slack reader uses it.
  test('blob files: a real Chromium one, our test writer\'s, older framing; anything else is not ours', () => {
    const v = decodeBlob(new Uint8Array(readFileSync(FIXTURE))) as any
    expect(Object.keys(v.messages)).toEqual(['DANA', 'CPRIV'])
    expect(decodeBlob(slackBlob({ teams: 'ü✓' }))).toEqual({ teams: 'ü✓' })
    const v8 = encodeV8({ teams: 'b' })
    expect(decodeBlob(new Uint8Array([0xff, 0x10, ...v8]))).toEqual({ teams: 'b' }) // Blink 16, then V8's own header
    // Only what Waffles uses is decoded; tokens are hidden as they are decoded.
    expect(decodeBlob(slackBlob({ bootData: { team_id: 'T1', api_token: 'xoxc-1-2', user_id: 'U1' }, prefs: { x: 'y' }, teams: { note: 'key xoxb-9-9 here' } }))).toEqual({ bootData: { team_id: 'T1', user_id: 'U1' }, teams: { note: 'key [a Slack key, hidden] here' } })
    expect(decodeBlob(new Uint8Array([0x89, 0x50, 0x4e, 0x47]))).toBeNull() // a PNG
    expect(() => decodeBlob(new Uint8Array([0xff, 0x11, 0x02, 10, 0x01]))).toThrow() // damaged
  })

  test('the reader finds the workspace, people, conversations, messages and thread replies', () => {
    const dir = mkdtempSync(join(tmpdir(), 'waffles-sd-'))
    mkdirSync(join(dir, BLOB_DIR, '1', '00'), { recursive: true })
    writeFileSync(join(dir, BLOB_DIR, '1', '00', '2'), readFileSync(FIXTURE))
    writeFileSync(join(dir, BLOB_DIR, '1', '00', '3'), new Uint8Array([1, 2, 3])) // some other blob
    const { states, skipped } = readSlackDesktop(dir)
    expect(skipped).toEqual([])
    expect(states.length).toBe(1)
    const s = states[0]
    expect(s).toMatchObject({ team: 'T0TEAM', teamName: 'Acme', user: 'UME' })
    expect(s.members.get('UBEN')).toEqual({ id: 'UBEN', name: 'Ben', handle: '@ben' })
    expect(s.channels.get('CPRIV')).toMatchObject({ kind: 'private', name: 'launch' })
    expect(s.channels.get('DANA')).toMatchObject({ kind: 'im', user: 'UANA' })
    expect(s.messages.filter((m) => m.channel === 'DANA').length).toBe(3500)
    const reply = s.messages.find((m) => m.text === 'need QA first')!
    expect(reply.thread_ts).toBe(s.messages.find((m) => m.text === 'shipping thursday')!.ts)
    // Nothing of the sign-in is kept.
    expect(JSON.stringify([...s.channels.values(), ...s.members.values()])).not.toContain('token')
  })

  test('where the Slack app keeps its data, per platform', () => {
    const env = {} as NodeJS.ProcessEnv
    expect(slackDesktopDirs(env, 'darwin')[0]).toEndWith(join('Library', 'Application Support', 'Slack'))
    expect(slackDesktopDirs(env, 'darwin')[1]).toContain(join('Containers', 'com.tinyspeck.slackmacgap'))
    expect(slackDesktopDirs({ APPDATA: 'C:\\Users\\a\\AppData\\Roaming' } as NodeJS.ProcessEnv, 'win32')[0]).toContain('Slack')
    expect(slackDesktopDirs({ XDG_CONFIG_HOME: '/x' } as NodeJS.ProcessEnv, 'linux')[0]).toBe(join('/x', 'Slack'))
    expect(findSlackDesktop({ WAFFLES_SLACK_DESKTOP_DIR: '/nowhere' } as NodeJS.ProcessEnv)).toBeNull()
  })
})

// A workspace as the Slack app has cached it.
function seed(d: FakeDesktop) {
  const s = d.state
  s.members = {
    UME: { id: 'UME', name: 'me', real_name: 'Me Myself', profile: { display_name: '' } },
    UANA: { id: 'UANA', name: 'ana', profile: { real_name: 'Ana Lima', display_name: '' } },
    UBEN: { id: 'UBEN', name: 'ben', profile: { real_name: 'Ben Ode', display_name: 'Ben' } },
  }
  s.channels = {
    DANA: { id: 'DANA', is_im: true, user: 'UANA' },
    GMP: { id: 'GMP', is_mpim: true, name: 'mpdm-me--ana--ben-1', members: ['UME', 'UANA', 'UBEN'] },
    CPRIV: { id: 'CPRIV', name: 'launch', is_group: true, is_private: true },
    CNOISE: { id: 'CNOISE', name: 'random', is_channel: true },
  }
  d.msg('DANA', { user: 'UANA', text: 'hey, lunch?', ts: dts(2 * HOUR) })
  const mine = d.msg('DANA', { user: 'UME', text: 'yes! 1pm', ts: dts(2 * HOUR - 10) })
  d.msg('DANA', { user: 'UANA', text: 'fallback', ts: dts(HOUR), blocks: [{ type: 'rich_text', elements: [{ type: 'rich_text_section', elements: [{ type: 'text', text: 'see you ' }, { type: 'emoji', name: 'wave', unicode: '1f44b' }] }] }] })
  s.channels.DANA.last_read = mine.ts
  d.msg('GMP', { user: 'UBEN', text: 'drinks friday?', ts: dts(3 * HOUR) })
  const root = d.msg('CPRIV', { user: 'UME', text: 'shipping thursday', ts: dts(4 * HOUR) })
  d.reply('CPRIV', root.ts, { user: 'UBEN', text: 'need QA first', ts: dts(4 * HOUR - 60) })
  d.msg('CPRIV', { user: 'UANA', text: 'joined', subtype: 'channel_join', ts: dts(4 * HOUR - 30) })
  s.channels.CPRIV.last_read = root.ts
  for (let i = 0; i < 5; i++) d.msg('CNOISE', { user: 'UANA', text: `noise ${i}`, ts: dts(5 * HOUR - i) })
}

type Rig = { d: FakeDesktop; dir: string; home: string; b: SlackBridge; batches: BridgeBatch[]; messages: () => BridgedMessage[]; updates: () => BridgedMessage[]; write: () => void; api?: FakeSlack }
const rigs: Rig[] = []
function rig(opts: Partial<SlackOptions> = {}, home = mkdtempSync(join(tmpdir(), 'waffles-sdb-')), d = fakeDesktopState(), dir = mkdtempSync(join(tmpdir(), 'waffles-sdd-'))): Rig {
  if (!Object.keys(d.state.members).length) seed(d)
  const write = () => writeSlackDesktop(dir, d.state)
  write()
  const b = new SlackBridge({ home, desktopDir: dir, desktopPollMs: 15, desktopMinGapMs: 0, api: 'http://127.0.0.1:9/api/', appRunning: () => true, ...opts })
  const batches: BridgeBatch[] = []
  b.onBatch((x) => { if (x.messages.length || x.updates?.length || x.chats?.length) batches.push(x); return true })
  const r: Rig = { d, dir, home, b, batches, write, messages: () => batches.flatMap((x) => x.messages), updates: () => batches.flatMap((x) => x.updates || []) }
  rigs.push(r)
  return r
}
afterEach(async () => { for (const r of rigs.splice(0)) { await r.b.stop(); r.api?.stop() } })

describe('the local route', () => {
  test('Connect Slack with the app on this computer: on at once, no token, nothing asked of Slack', async () => {
    const r = rig()
    expect(r.b.current()).toMatchObject({ status: 'unlinked', available: true, mode: 'local' })
    const out = await r.b.link()
    expect(out).toMatchObject({ status: 'linked', mode: 'local', account: 'Acme' })
    expect(out.manifestUrl).toContain('manifest_json=') // the app route, for later
    const ms = r.messages()
    const of = (ch: string) => ms.filter((m) => m.chat.id === `sl:T0TEAM:${ch}`)
    expect(of('DANA').map((m) => m.text)).toEqual(['hey, lunch?', 'yes! 1pm', 'see you 👋'])
    expect(of('DANA')[0]).toMatchObject({ id: expect.stringMatching(/^sl:T0TEAM:DANA:\d+\.\d{6}$/), from: 'sl:T0TEAM:UANA', history: true, sender: { name: 'Ana Lima', handle: '@ana' }, chat: { kind: 'dm', title: 'Ana Lima' } })
    expect(of('DANA')[1]).toMatchObject({ fromMe: true, from: '' })
    expect(of('GMP')[0].chat).toMatchObject({ kind: 'group', title: 'Ana, Ben' })
    const root = of('CPRIV').find((m) => m.text === 'shipping thursday')!
    expect(of('CPRIV').find((m) => m.text === 'need QA first')!.replyTo).toBe(root.id)
    expect(of('CPRIV').some((m) => m.text === 'joined')).toBe(false)
    expect(of('CNOISE')).toEqual([]) // a channel they don't take part in
    const states = r.batches.flatMap((x) => x.chats || [])
    expect(states).toContainEqual({ id: 'sl:T0TEAM:DANA', unread: 1 })
    expect(states).toContainEqual({ id: 'sl:T0TEAM:CPRIV', unread: 0 }) // the reply is in a thread
    expect(r.b.current()).toMatchObject({ status: 'linked', mode: 'local', readOnly: true, account: 'Acme', workspaces: [{ team: 'T0TEAM', source: 'desktop', conversations: 3 }] })
    // Nothing from the app's sign-in reaches anything it hands over.
    expect(JSON.stringify(r.batches)).not.toContain('xoxc-')
  })

  test('new messages, edits and read marks follow the cache as Slack rewrites it', async () => {
    const r = rig()
    await r.b.link()
    const n = r.messages().length
    const t = dts()
    r.d.msg('DANA', { user: 'UANA', text: 'still on?', ts: t })
    const old = Object.values(r.d.state.messages.GMP)[0] as any
    old.text = 'drinks saturday?'
    old.edited = { user: 'UBEN', ts: dts() }
    r.d.msg('CNOISE', { user: 'UBEN', text: `<@UME> thoughts?` }) // now it involves them
    r.write()
    const fresh = await until(() => r.messages().find((m) => m.text === 'still on?'), 'the new message')
    expect(fresh.history).toBeUndefined()
    expect(fresh.id).toBe(`sl:T0TEAM:DANA:${t}`)
    await until(() => r.updates().find((m) => m.text === 'drinks saturday?'), 'the edit')
    await until(() => r.messages().find((m) => m.text === '@Me Myself thoughts?'), 'the channel that now involves them')
    // What led up to it comes in too, as history.
    expect(r.updates().filter((m) => m.chat.id === 'sl:T0TEAM:CNOISE').length).toBe(5)
    expect(r.messages().length).toBe(n + 2)
    await until(() => r.batches.flatMap((x) => x.chats || []).find((c) => c.id === 'sl:T0TEAM:DANA' && c.unread === 2), 'unread 2')
    // Read in Slack: the mark moves in the cache, and here.
    r.d.state.channels.DANA.last_read = t
    r.write()
    await until(() => r.batches.flatMap((x) => x.chats || []).filter((c) => c.id === 'sl:T0TEAM:DANA').pop()?.unread === 0, 'read in Slack')
  })

  test('after a restart: nothing comes in twice as new; what arrived meanwhile does', async () => {
    const r1 = rig()
    await r1.b.link()
    await r1.b.stop()
    const t = dts()
    r1.d.msg('DANA', { user: 'UANA', text: 'while Waffles was off', ts: t })
    const r2 = rig({}, r1.home, r1.d, r1.dir)
    r2.b.start()
    await until(() => r2.messages().find((m) => m.text === 'while Waffles was off'), 'the message from meanwhile')
    expect(r2.messages().map((m) => m.text)).toEqual(['while Waffles was off'])
    expect(r2.updates().length).toBeGreaterThan(0) // the rest offered again as history; the node keeps one of each
  })

  test('reading again offers the whole cache as history, and what is new since the last look still as new', async () => {
    const r = rig({ desktopPollMs: 60_000 })
    await r.b.link()
    const all = r.messages().map((m) => m.id).sort()
    r.batches.length = 0
    r.d.msg('DANA', { user: 'UANA', text: 'just now', ts: dts() })
    const old = Object.values(r.d.state.messages.GMP)[0] as any
    old.text = 'drinks saturday?'
    old.edited = { user: 'UBEN', ts: dts() }
    r.write()
    expect(await r.b.reimport()).toEqual({ total: 3 })
    expect(r.messages().find((m) => m.text === 'just now')!.history).toBeUndefined()
    expect(r.updates().map((m) => m.text)).toContain('drinks saturday?')
    const again = r.batches.filter((x) => x.history).flatMap((x) => x.messages)
    expect(again.map((m) => m.id)).toEqual(expect.arrayContaining(all))
    expect(again.every((m) => m.history)).toBe(true)
  })

  test('the Slack app closed: says new messages wait for it', async () => {
    const r = rig({ appRunning: () => false })
    await r.b.link()
    r.b.refreshStatus(true)
    expect(r.b.current().stalled).toMatchObject({ code: 'slack_app_closed' })
  })

  test('files it may not read: the fix in plain words', async () => {
    if (process.getuid?.() === 0) return
    const r = rig()
    // Windows ignores chmod for reading: there, deny reading to this user instead (and take that back after).
    const dir = join(r.dir, BLOB_DIR)
    const deny = (on: boolean) => process.platform === 'win32'
      ? Bun.spawnSync(['icacls', dir, ...(on ? ['/deny', `${process.env.USERNAME}:(OI)(CI)(R)`] : ['/remove:d', process.env.USERNAME!])], { stdout: 'ignore', stderr: 'ignore' })
      : chmodSync(dir, on ? 0o000 : 0o755)
    deny(true)
    try {
      const e = await r.b.link().catch((x) => x)
      // Unreadable: the error says what to switch on; or, if listing worked, it falls back to the app route.
      if (e instanceof Error) expect((e as any).code).toBe('slack_desktop_unreadable')
      else expect(e.status).toBe('needs_token')
    } finally { deny(false) }
  })

  test('both routes for one workspace: the same ids, nothing twice, unread from the token route', async () => {
    const api = fakeSlack()
    api.user('UME', 'me', 'Me Myself'); api.user('UANA', 'ana', 'Ana Lima')
    api.conv({ id: 'DANA', kind: 'im', user: 'UANA', lastRead: '0000000000.000000' })
    const r = rig({ api: api.url, pace: 0, tickMs: 5 })
    r.api = api
    for (const m of Object.values(r.d.state.messages.DANA) as any[]) api.post('DANA', { user: m.user, text: m.text, blocks: m.blocks, ts: m.ts })
    await r.b.link()
    await r.b.link({ token: api.userToken })
    r.b.start()
    await until(() => r.b.current().imported, 'the token import')
    const dm = r.messages().filter((m) => m.chat.id === 'sl:T0TEAM:DANA')
    // The node keeps one of each id; both routes produced the same three.
    expect(new Set(dm.map((m) => m.id)).size).toBe(3)
    expect(r.b.current()).toMatchObject({ mode: 'app', account: 'Acme' })
    expect((r.b.current() as any).workspaces.map((w: any) => w.source)).toEqual(['app'])
  })

  test('unlink switches the local route off too', async () => {
    const r = rig()
    await r.b.link()
    await r.b.unlink()
    expect(r.b.current()).toMatchObject({ status: 'unlinked', account: null })
    const st = JSON.parse(readFileSync(join(r.home, 'bridges', 'slack', 'state.json'), 'utf8'))
    expect(st.desktop.enabled).toBe(false)
  })

  test('without the Slack app here, Connect Slack offers the app route', async () => {
    const b = new SlackBridge({ home: mkdtempSync(join(tmpdir(), 'waffles-sdn-')), desktopDir: null })
    expect(b.current().available).toBe(false)
    expect((await b.link()).status).toBe('needs_token')
  })
})

describe('the local route through the node', () => {
  test('Connect Slack over the node: linked from the cache, chats in the list, unread from Slack', async () => {
    const { fakeServer } = await import('./fake-server')
    const { login } = await import('../src/login')
    const { startNode } = await import('../src/node')
    const { saveConfig } = await import('../src/paths')
    const fake = fakeServer()
    const d = fakeDesktopState()
    seed(d)
    const dir = mkdtempSync(join(tmpdir(), 'waffles-sdnode-'))
    writeSlackDesktop(dir, d.state)
    const home = mkdtempSync(join(tmpdir(), 'waffles-sdnode-home-'))
    saveConfig(home, { server: fake.url, deviceName: 'mac' })
    fake.expectLogin({ id: 'u_me', name: 'Me' })
    await login({ home, openUrl: () => {}, say: () => {}, intervalMs: 5 })
    const node = await startNode({ home, readingMs: 50, bridges: { whatsapp: false, slack: { desktopDir: dir, desktopPollMs: 15, desktopMinGapMs: 0, appRunning: () => true } } })
    try {
      const rpc = (m: string, p: Record<string, unknown> = {}) => node.call(m, p) as Promise<any>
      await until(() => node.connected, 'the node')
      expect(await rpc('bridge', { op: 'status', network: 'slack' })).toMatchObject({ status: 'unlinked', available: true, mode: 'local' })
      expect((await rpc('status')).bridges.slack).toMatchObject({ available: true })
      expect(await rpc('bridge', { op: 'link', network: 'slack' })).toMatchObject({ network: 'slack', status: 'linked', mode: 'local', account: 'Acme' })
      const st = await until(async () => { const s = await rpc('state'); return s.chats.some((c: any) => c.id === 'sl:T0TEAM:DANA') && s }, 'the chats')
      const dm = st.chats.find((c: any) => c.id === 'sl:T0TEAM:DANA')
      expect(dm).toMatchObject({ transport: 'slack', kind: 'dm', title: 'Ana Lima' })
      expect(dm.unread?.u_me ?? dm.unread).toBe(1)
      expect((await rpc('bridge', { op: 'status', network: 'slack' })).here).toEqual({ chats: 3, messages: 6 })
      expect((await rpc('send', { chat: 'sl:T0TEAM:DANA', text: 'hi' }).catch((e) => e)).code).toBe('slack_read_only')

      // Switching chats off removes their messages; on again brings them back from the same cache.
      const change = (chats: Record<string, unknown>) => rpc('settings', { action: 'change', changes: { chats: { network: 'slack', ...chats } }, confirm: true })
      const here = async () => (await rpc('bridge', { op: 'status', network: 'slack' })).here
      const unread = async () => { const c = (await rpc('state')).chats.find((x: any) => x.id === 'sl:T0TEAM:DANA'); return c?.unread?.u_me ?? c?.unread }
      await change({ set: 'none' })
      expect(await here()).toEqual({ chats: 0, messages: 0 })
      await change({ set: 'all' })
      expect(await here()).toEqual({ chats: 3, messages: 6 })
      expect(await unread()).toBe(1)
      // One chat: it comes back, and the others don't come in twice.
      await change({ disconnect: ['sl:T0TEAM:DANA'] })
      expect(await here()).toEqual({ chats: 2, messages: 3 })
      await change({ connect: ['sl:T0TEAM:DANA'] })
      expect(await here()).toEqual({ chats: 3, messages: 6 })
      expect(await unread()).toBe(1)
    } finally {
      await node.stop()
      fake.stop()
    }
  })
})

describe('the App Store build', () => {
  test('its protected folder is read only where the Mac allows it (Waffles.app); elsewhere the app route is offered', async () => {
    const root = mkdtempSync(join(tmpdir(), 'waffles-sdc-'))
    const dir = join(root, 'Library', 'Containers', 'com.tinyspeck.slackmacgap', 'Data', 'Library', 'Application Support', 'Slack')
    const d = fakeDesktopState()
    seed(d)
    writeSlackDesktop(dir, d.state)
    const was = process.env.WAFFLES_SLACK_DESKTOP_DIR
    process.env.WAFFLES_SLACK_DESKTOP_DIR = dir
    try {
      const blocked = new SlackBridge({ home: mkdtempSync(join(tmpdir(), 'waffles-sdc-h-')), blocked: { code: 'wa_needs_app', message: 'x' } })
      expect(blocked.current().available).toBe(false)
      expect((await blocked.link()).status).toBe('needs_token')
      const app = new SlackBridge({ home: mkdtempSync(join(tmpdir(), 'waffles-sdc-h-')), blocked: null, desktopMinGapMs: 0, appRunning: () => true })
      expect(app.current().available).toBe(true)
      expect((await app.link()).status).toBe('linked')
      await app.stop()
    } finally {
      if (was === undefined) delete process.env.WAFFLES_SLACK_DESKTOP_DIR
      else process.env.WAFFLES_SLACK_DESKTOP_DIR = was
    }
  })
})
