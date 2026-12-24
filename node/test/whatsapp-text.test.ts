// Message text from a Chromium WhatsApp store (WhatsApp for Windows, ZapZap):
// the key (src/lib/wa-key.ts), taking it from the app (src/lib/wa-capture.ts,
// src/bridges/whatsapp-unlock.ts), and the bridge filling the words in.
// Everything here is made up: a pretend store, a pretend app, a random key.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createBridges, whatsappMode, type BridgeBatch } from '../src/bridges'
import { defaultZapZapStoreDir, saveCapture, unlock, type UnlockSteps } from '../src/bridges/whatsapp-unlock'
import { NEEDS_KEY, TEXT_NOTE, WhatsAppWindowsBridge } from '../src/bridges/whatsapp-windows'
import { captureKeys, HOOK } from '../src/lib/wa-capture'
import { candidateKeys, opaqueOf, pickKey, textOf, type Capture } from '../src/lib/wa-key'
import { login } from '../src/login'
import { startNode, type WafflesNode } from '../src/node'
import { saveConfig } from '../src/paths'
import { fakeServer, type FakeServer } from './fake-server'
import { capture, fakeWhatsAppWindows, KEY, msg, MUM, sealed } from './fake-wa-windows'

async function until<T>(fn: () => T | Promise<T>, what = 'condition', ms = 8000): Promise<NonNullable<T>> {
  for (const end = Date.now() + ms; ; ) {
    let v: T | undefined
    try { v = await fn() } catch {}
    if (v) return v as NonNullable<T>
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await Bun.sleep(20)
  }
}

const sealedWith = (key: Buffer, words: string) => sealed(words, { key })

describe('the key', () => {
  test('bytes come as Chromium gives them; the right candidate is the one that decrypts', () => {
    const rec = { msgRowOpaqueData: sealedWith(KEY, 'hello there') }
    expect(opaqueOf(rec)).toBeTruthy()
    expect(opaqueOf({ msgRowOpaqueData: { _data: { $view: 'B', bytes: rec.msgRowOpaqueData._data }, iv: rec.msgRowOpaqueData.iv } })).toBeTruthy()
    expect(opaqueOf({ msgRowOpaqueData: { iv: [1, 2, 3] } })).toBeNull()
    expect(textOf(KEY, rec)).toBe('hello there')
    expect(textOf(randomBytes(16), rec)).toBe('')
    expect(textOf(null, rec)).toBe('')
    const cands = candidateKeys({ derivedAesCbc: [{ key: randomBytes(16).toString('base64') }, { key: KEY.toString('base64') }, { key: KEY.toString('base64') }, { key: 'short' }] })
    expect(cands.length).toBe(2)
    const samples = [1, 2, 3].map((i) => opaqueOf({ msgRowOpaqueData: sealedWith(KEY, `m${i}`) })!)
    expect(pickKey(cands, samples)?.equals(KEY)).toBe(true)
    expect(pickKey([randomBytes(16)], samples)).toBeNull()
    expect(pickKey(cands, [])).toBeNull()
  })
})

describe('connecting takes the key', () => {
  let root: string, home: string
  let wa: ReturnType<typeof fakeWhatsAppWindows>
  let bridge: WhatsAppWindowsBridge
  let offered: Buffer[] = []
  const batches: BridgeBatch[] = []
  const keyFile = () => join(home, 'bridges', 'whatsapp-windows', 'key.json')
  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'waffles-wat-'))
    home = join(root, 'home')
    wa = fakeWhatsAppWindows(join(root, 'wa'))
    bridge = new WhatsAppWindowsBridge({ home, dataDir: wa.dir, pollMs: 30, takeKey: async () => capture(...offered) })
    bridge.onBatch((b) => { batches.push(b); return true })
  })
  afterAll(async () => { await bridge.stop(); rmSync(root, { recursive: true, force: true }) })

  test('nothing is read by itself: starting it does not connect it', async () => {
    bridge.start()
    await Bun.sleep(120)
    expect(batches.length).toBe(0)
    expect(bridge.current()).toMatchObject({ status: 'unlinked', available: true })
  })

  test('where the app may not be restarted, connecting says so and nothing is read', async () => {
    const plain = new WhatsAppWindowsBridge({ home: join(root, 'other'), dataDir: wa.dir })
    expect(process.env.WAFFLES_WA_TAKE_KEY).toBe('off') // test/setup.ts: never a real WhatsApp
    await expect(plain.link()).rejects.toMatchObject({ code: NEEDS_KEY })
    expect(plain.current().status).toBe('unlinked')
  })

  test('a key that does not fit: not connected, nothing kept', async () => {
    offered = [randomBytes(16), randomBytes(32)]
    await expect(bridge.link()).rejects.toMatchObject({ code: 'wa_key_not_found' })
    expect(existsSync(keyFile())).toBe(false)
    expect(bridge.current()).toMatchObject({ status: 'unlinked', error: { code: 'wa_key_not_found' } })
    expect(batches.length).toBe(0)
  })

  test('the right key is kept privately, and everything comes in with its words', async () => {
    offered = [randomBytes(16), KEY]
    expect(await bridge.link()).toMatchObject({ status: 'linked', warning: TEXT_NOTE })
    expect(Buffer.from(JSON.parse(readFileSync(keyFile(), 'utf8')).key, 'base64').equals(KEY)).toBe(true)
    if (process.platform !== 'win32') expect(statSync(keyFile()).mode & 0o777).toBe(0o600)
    await until(() => bridge.current().imported, 'the import')
    const by = new Map(batches.flatMap((b) => b.messages).map((m) => [m.id, m.text]))
    expect(by.get('wa:MUM1')).toBe('are you coming on Sunday?')
    expect(by.get('wa:MUM3')).toBe('[Photo] the garden')
    expect(by.get('wa:SAM1')).toBe('[Voice message]')
    expect(batches.some((b) => b.filled)).toBe(false) // a first import, not a fill
    expect(JSON.stringify(batches)).not.toContain(KEY.toString('base64'))
  })

  test('a photo: the preview inside its message, then the whole one once WhatsApp has shown it', async () => {
    const SMALL = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(300, 7)])
    const FULL = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(5000, 9)])
    const hash = (n: number) => Buffer.alloc(32, n).toString('base64')
    const at = (chatId: string, id: string) => bridge.photo({ chatId, id })
    const mum = 'wa:447700900111@s.whatsapp.net'
    const put = (o: Omit<Parameters<typeof msg>[0], 't'>, extra = {}) => { const v = { ...msg({ type: 'image', t: wa.now - 50, words: '', ...o }), ...extra }; wa.put('message', v.id, v); return v }
    put({ chat: MUM, stanza: 'PIC1', thumb: SMALL, filehash: hash(0xfb) }) // '+' and '/' in the hash
    put({ chat: '120363000000000001@g.us', stanza: 'PIC2', participant: '98765432101234@lid', thumb: SMALL, filehash: hash(2) })
    put({ chat: MUM, stanza: 'ONCE', thumb: SMALL }, { isViewOnce: true })
    expect(bridge.current().photos).toBe(true)
    expect(await at(mum, 'wa:PIC1')).toEqual({ data: SMALL, mime: 'image/jpeg', preview: true })
    expect(await at('wa:120363000000000001@g.us', 'wa:PIC2')).toMatchObject({ preview: true })
    wa.cachePicture(hash(9), SMALL) // someone else's
    wa.cachePicture(hash(0xfb), Buffer.from('notes, not a picture'))
    wa.cachePicture(hash(0xfb), FULL)
    expect(await at(mum, 'wa:PIC1')).toEqual({ data: FULL, mime: 'image/jpeg' })
    expect(await at('wa:120363000000000001@g.us', 'wa:PIC2')).toMatchObject({ preview: true })
    // Nothing to show: no picture kept, not a photo, view once, another chat, no such message, deleted since.
    for (const [chat, id] of [[mum, 'MUM3'], [mum, 'MUM1'], [mum, 'ONCE'], ['wa:98765432101234@lid', 'PIC1'], [mum, 'PIC'], [mum, 'NOPE']]) expect(await at(chat, `wa:${id}`)).toBeNull()
    wa.put('message', `false_${MUM}_PIC1`, null, { deleted: true })
    expect(await at(mum, 'wa:PIC1')).toBeNull()
  })

  test('new messages arrive with their words', async () => {
    const seen = batches.length
    const v = msg({ chat: MUM, stanza: 'MUM9', t: wa.now + 9, words: 'see you then' })
    wa.put('message', v.id, v)
    const fresh = await until(() => batches.slice(seen).flatMap((b) => b.messages).find((m) => m.id === 'wa:MUM9'), 'the new message')
    expect(fresh).toMatchObject({ text: 'see you then' })
    expect(fresh.history).toBeUndefined()
  })

  test('the key survives a restart; a capture file takes it again and is removed; unlinking removes the key', async () => {
    const again = new WhatsAppWindowsBridge({ home, dataDir: wa.dir, pollMs: 30 })
    expect(again.current()).toMatchObject({ status: 'linked', activityOnly: false, note: TEXT_NOTE })
    const seen = batches.length
    const path = saveCapture(home, capture(KEY))
    if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600)
    await bridge.link({ capture: path })
    expect(existsSync(path)).toBe(false)
    // Everything again, as words for what was handed over before.
    const fill = await until(() => batches.slice(seen).find((b) => b.updates?.length), 'the fill')
    expect(fill).toMatchObject({ filled: true, history: true, messages: [] })
    await bridge.unlink()
    expect(existsSync(keyFile())).toBe(false)
    expect(bridge.current()).toMatchObject({ status: 'unlinked' })
    expect(new WhatsAppWindowsBridge({ home, dataDir: wa.dir }).current().status).toBe('unlinked')
  })
})

describe('in a node', () => {
  let fake: FakeServer, home: string, node: WafflesNode
  let wa: ReturnType<typeof fakeWhatsAppWindows>
  const rpc = (m: string, p: Record<string, unknown> = {}) => node.call(m, p) as Promise<any>
  const MUM_CHAT = 'wa:447700900111@s.whatsapp.net'
  const texts = async () => (await rpc('read', { chat: MUM_CHAT })).messages as { id: string; text: string; edited?: boolean }[]
  beforeAll(async () => {
    fake = fakeServer()
    home = mkdtempSync(join(tmpdir(), 'waffles-wat-node-'))
    wa = fakeWhatsAppWindows(join(home, 'wa'))
    // WhatsApp was linked again on this computer since the key was taken: the key here no longer fits.
    const dir = join(home, 'bridges', 'whatsapp-windows')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'key.json'), JSON.stringify({ key: randomBytes(16).toString('base64') }))
    writeFileSync(join(dir, 'state.json'), JSON.stringify({ enabled: true }))
    saveConfig(home, { server: fake.url, deviceName: 'friend-pc' })
    fake.expectLogin({ id: 'u_friend', name: 'Friend' })
    await login({ home, openUrl: () => {}, say: () => {}, intervalMs: 5 })
    node = await startNode({ home, readingMs: 50, bridges: { platform: 'win32', whatsapp: { mode: 'local', local: { dataDir: wa.dir, pollMs: 30 } } } })
    await until(() => node.connected, 'node to connect')
  })
  afterAll(async () => { await node?.stop().catch(() => {}); fake.stop(); try { rmSync(home, { recursive: true, force: true }) } catch {} })

  test('taking the key again puts the words on messages that had none, and they are not marked as edits', async () => {
    await until(async () => (await texts()).some((m) => m.id === 'wa:MUM1' && m.text === '[Message]'), 'the message without its words')
    // A capture outside the node's own folder is not taken.
    const outside = join(tmpdir(), `waffles-wat-outside-${process.pid}.json`)
    writeFileSync(outside, JSON.stringify(capture(KEY)))
    try {
      await rpc('bridge', { op: 'link', network: 'whatsapp', capture: outside })
      expect(existsSync(outside)).toBe(true)
      expect((await texts()).find((m) => m.id === 'wa:MUM1')!.text).toBe('[Message]')
    } finally { rmSync(outside, { force: true }) }
    await rpc('bridge', { op: 'link', network: 'whatsapp', capture: saveCapture(home, capture(KEY)) })
    const mum1 = await until(async () => (await texts()).find((m) => m.id === 'wa:MUM1' && m.text !== '[Message]'), 'the words in the node')
    expect(mum1.text).toBe('are you coming on Sunday?')
    expect(mum1.edited).toBeUndefined()
    const st = await rpc('bridge', { op: 'status', network: 'whatsapp' })
    expect(st).toMatchObject({ status: 'linked', activityOnly: false, note: TEXT_NOTE })
    expect(JSON.stringify(st)).not.toContain(KEY.toString('base64'))
  })
})

// The Windows app installs a waiting update by itself only when /health says nothing is under way.
describe('what an update must not cut short', () => {
  test('connecting an app, until it is done or has failed', async () => {
    const fake = fakeServer(), home = mkdtempSync(join(tmpdir(), 'waffles-under-way-'))
    const wa = fakeWhatsAppWindows(join(home, 'wa'))
    let give = (_: Capture) => {}, fail = (_: Error) => {}, asked = 0
    saveConfig(home, { server: fake.url, deviceName: 'friend-pc' })
    fake.expectLogin({ id: 'u_friend', name: 'Friend' })
    await login({ home, openUrl: () => {}, say: () => {}, intervalMs: 5 })
    const takeKey = () => new Promise<Capture>((res, rej) => { give = res; fail = rej; asked++ })
    const node = await startNode({ home, readingMs: 50, bridges: { platform: 'win32', whatsapp: { mode: 'local', local: { dataDir: wa.dir, pollMs: 30, takeKey } as object } } })
    try {
      expect(node.underWay()).toBeNull()
      for (const [i, end] of [() => fail(new Error('nope')), () => give(capture(KEY))].entries()) {
        const linking = (node.call('bridge', { op: 'link', network: 'whatsapp' }) as Promise<unknown>).catch(() => {})
        await until(() => asked > i, 'the key to be asked for')
        expect(node.underWay()).toBe('connecting')
        end()
        await linking
        expect(node.underWay()).toBeNull()
      }
    } finally { await node.stop(); fake.stop(); rmSync(home, { recursive: true, force: true }) }
  })
  test('a sign-in once its page is open in the browser, not merely offered', async () => {
    const fake = fakeServer(), home = mkdtempSync(join(tmpdir(), 'waffles-under-way-'))
    saveConfig(home, { server: fake.url, deviceName: 'friend-pc' })
    fake.expectLogin({ id: 'u_friend', name: 'Friend' })
    const node = await startNode({ home, openUrl: () => {}, loginPollMs: 60_000 })
    try {
      await node.call('sign_in', {})
      expect(node.underWay()).toBeNull()
      await node.call('sign_in', { open: true })
      expect(node.underWay()).toBe('signing in')
    } finally { await node.stop(); fake.stop(); rmSync(home, { recursive: true, force: true }) }
  })
})

describe('ZapZap on Linux', () => {
  test('its store is found, and read by the same bridge', () => {
    const home = mkdtempSync(join(tmpdir(), 'waffles-zz-'))
    try {
      const env = { HOME: home, WAFFLES_FIREFOX_DIR: join(home, 'no-firefox') }
      expect(defaultZapZapStoreDir(env)).toBeNull()
      expect(whatsappMode({}, env, 'linux')).toBeNull()
      const idb = join(home, '.var', 'app', 'com.rtosta.zapzap', 'data', 'ZapZap', 'QtWebEngine', 'storage-whats', 'IndexedDB')
      mkdirSync(join(idb, 'https_web.whatsapp.com_0.indexeddb.leveldb'), { recursive: true })
      expect(defaultZapZapStoreDir(env)).toBe(idb)
      expect(whatsappMode({}, env, 'linux')).toBe('local')
      expect(whatsappMode({}, env, 'win32')).toBe('local')
      const saved = process.env.WAFFLES_ZAPZAP_DIR
      process.env.WAFFLES_ZAPZAP_DIR = idb
      try {
        const b = createBridges({ home: join(home, 'w'), platform: 'linux', whatsapp: {} }).get('whatsapp')
        expect(b).toBeInstanceOf(WhatsAppWindowsBridge)
        expect(b!.current!()).toMatchObject({ mode: 'local', readOnly: true, status: 'unlinked', available: true })
      } finally { process.env.WAFFLES_ZAPZAP_DIR = saved }
    } finally { rmSync(home, { recursive: true, force: true }) }
  })
})

// A pretend app: a debugging port with one WhatsApp page that answers the two
// things the capture asks of it.
function fakeApp(state: { keys: string[]; chats: boolean; signIn: boolean; href?: string }) {
  state.href ??= 'https://web.whatsapp.com/'
  const asked: string[] = []
  const server = Bun.serve({
    port: 0, hostname: '127.0.0.1',
    fetch(req, srv) {
      const u = new URL(req.url)
      if (u.pathname === '/json/list') return Response.json([{ type: 'service_worker', url: 'https://web.whatsapp.com/sw.js' }, { type: 'page', url: 'about:blank', webSocketDebuggerUrl: `ws://127.0.0.1:1/devtools/page/X` }, { type: 'page', url: 'devtools://devtools/x', webSocketDebuggerUrl: `ws://127.0.0.1:1/devtools/page/D` }])
      if (u.pathname.startsWith('/devtools/page/') && srv.upgrade(req)) return
      return new Response('no', { status: 404 })
    },
    websocket: {
      message(ws, raw) {
        const m = JSON.parse(String(raw))
        asked.push(m.method + (m.method === 'Runtime.evaluate' && m.params.expression === HOOK ? ':hook' : ''))
        ws.send(JSON.stringify({ id: m.id, result: m.method === 'Runtime.evaluate' && m.params.expression !== HOOK ? { result: { value: JSON.stringify(state) } } : {} }))
      },
    },
  })
  return { port: server.port as number, asked, stop: () => server.stop(true) }
}
const fast = (ms: number) => Bun.sleep(Math.min(ms, 5))

describe('taking the key from the app', () => {
  test('the script goes in at once, nothing is reloaded, and the keys come back once the chats are up', async () => {
    const state = { keys: [] as string[], chats: false, signIn: false }
    const app = fakeApp(state)
    try {
      const p = captureKeys({ port: app.port, sleep: fast })
      await until(() => app.asked.includes('Runtime.evaluate:hook'), 'the script')
      expect(app.asked.slice(0, 3)).toEqual(['Page.enable', 'Page.addScriptToEvaluateOnNewDocument', 'Runtime.evaluate:hook'])
      state.keys = ['a2V5MQ==', 'a2V5Mg==']
      state.chats = true
      expect(await p).toEqual({ derivedAesCbc: [{ key: 'a2V5MQ==' }, { key: 'a2V5Mg==' }] })
      expect(app.asked.some((m) => /reload|navigate|Debugger|Target/i.test(m))).toBe(false)
    } finally { app.stop() }
  })

  test('signed out, too late, or never on WhatsApp: it says which', async () => {
    const other = fakeApp({ keys: [], chats: false, signIn: false, href: 'about:blank' })
    try { await expect(captureKeys({ port: other.port, timeoutMs: 300, sleep: fast })).rejects.toMatchObject({ code: 'wa_capture_no_app' }) } finally { other.stop() }
    const out = fakeApp({ keys: ['a2V5MQ=='], chats: false, signIn: true })
    try { await expect(captureKeys({ port: out.port, sleep: fast })).rejects.toMatchObject({ code: 'wa_capture_signed_out' }) } finally { out.stop() }
    const late = fakeApp({ keys: [], chats: true, signIn: false })
    try { await expect(captureKeys({ port: late.port, sleep: fast })).rejects.toMatchObject({ code: 'wa_capture_missed' }) } finally { late.stop() }
  })

  test('no app: it gives up', async () => {
    await expect(captureKeys({ port: 9, timeoutMs: 60, sleep: fast })).rejects.toMatchObject({ code: 'wa_capture_no_app' })
  })

  test('the app is started with the port, then again without it, and what was set is put back even when it fails', async () => {
    const did: string[] = []
    let up = true
    const steps: UnlockSteps = {
      running: () => up, stop: () => { did.push('stop'); up = false }, start: (port) => { did.push(port ? 'start:port' : 'start'); up = true },
      before: () => did.push('before'), after: () => did.push('after'),
    }
    const cap = await unlock({ steps, port: 1234, settleMs: 0, capture: async (o) => { did.push(`capture:${o.port}`); return { derivedAesCbc: [{ key: 'x' }] } } })
    expect(cap).toEqual({ derivedAesCbc: [{ key: 'x' }] })
    expect(did).toEqual(['before', 'stop', 'capture:1234', 'start:port', 'after', 'stop', 'start'])
    did.length = 0
    await expect(unlock({ steps, port: 1234, capture: async () => { throw new Error('nope') } })).rejects.toThrow('nope')
    expect(did).toEqual(['before', 'stop', 'start:port', 'after', 'stop', 'start'])
  })

  test('it waits for the app to finish saving before starting it again', async () => {
    const did: string[] = []
    let up = true, saving = 0
    const steps: UnlockSteps = { running: () => up, stop: () => { did.push('stop'); up = false; saving = 3 }, saving: () => saving > 0 && !!did.push(`saving:${saving--}`), start: (port) => { did.push(port ? 'start:port' : 'start'); up = true } }
    await unlock({ steps, port: 1234, settleMs: 0, capture: async () => ({ derivedAesCbc: [{ key: 'x' }] }) })
    const once = ['stop', 'saving:3', 'saving:2', 'saving:1']
    expect(did).toEqual([...once, 'start:port', ...once, 'start'])
  })

  test('an app that will not close is left alone: asked to quit it before, still gives the key after', async () => {
    const did: string[] = [], said: string[] = []
    let up = true, closes = false
    const steps: UnlockSteps = { running: () => up, stop: () => { did.push('stop'); if (closes) up = false }, start: (port) => { did.push(port ? 'start:port' : 'start'); up = true } }
    const o = { steps, port: 1234, settleMs: 0, closeMs: 20, say: (l: string) => said.push(l), capture: async () => ({ derivedAesCbc: [{ key: 'x' }] }) }
    await expect(unlock(o)).rejects.toMatchObject({ code: 'wa_capture_still_running' })
    expect(did).toEqual(['stop'])
    did.length = 0; up = false
    expect(await unlock(o)).toEqual({ derivedAesCbc: [{ key: 'x' }] })
    expect(did).toEqual(['start:port', 'stop'])
    expect(said.at(-1)).toContain('stayed open')
  })

  test('neither WhatsApp for Windows nor ZapZap is force-killed: that can sign the person out', () => {
    const src = readFileSync(join(import.meta.dir, '../src/bridges/whatsapp-unlock.ts'), 'utf8')
    expect(src).not.toMatch(/taskkill[^\n]*'\/F'/)
    expect(src).not.toMatch(/'flatpak', \['kill'|SIGKILL|'-(9|KILL)'/)
  })
})
