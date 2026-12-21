// The local Teams bridge against a pretend Teams cache: an IndexedDB folder
// laid out as the new Teams client's (per public write-ups), written by
// test/fixtures/idb-writer.ts. Never the real Teams folder (test/setup.ts).

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createBridges, teamsMode } from '../src/bridges'
import type { BridgeBatch, BridgedMessage } from '../src/bridges'
import { describeTeamsCache, discoverTeamsCaches, TeamsLocalBridge, teamsAppInstalled } from '../src/bridges/teams-local'
import { teamsClientText } from '../src/bridges/teams-text'
import { login } from '../src/login'
import { startNode, type WafflesNode } from '../src/node'
import { saveConfig } from '../src/paths'
import { fakeServer, type FakeServer } from './fake-server'
import { idbPut, writeIndexedDb, type IdbDbSpec } from './fixtures/idb-writer'

delete process.env.WAFFLES_SERVER
delete process.env.WAFFLES_AGENT

const T = '11111111-2222-3333-4444-555555555555'
const ME = 'me-oid'
const DAY = 86400_000
const DM = `19:${ME}_sam-oid@unq.gbl.spaces`
const GROUP = '19:grp@thread.v2'
const MEETING = '19:meeting_abc@thread.v2'
const CHANNEL = '19:design@thread.tacv2'
const name = (manager: string) => `Teams:${manager}:react-web-client:${T}:${ME}:en-us`
const at = (daysAgo: number, plus = 0) => Date.now() - daysAgo * DAY + plus

async function until<T>(fn: () => T | Promise<T>, what = 'condition', ms = 8000): Promise<NonNullable<T>> {
  const end = Date.now() + ms
  for (;;) {
    let v: T | undefined
    try { v = await fn() } catch {}
    if (v) return v as NonNullable<T>
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await Bun.sleep(15)
  }
}

const msg = (id: string, from: string, content: string, ts: number, extra: Record<string, unknown> = {}) => ({ id, content, messageType: 'RichText/Html', creator: `8:orgid:${from}`, imDisplayName: from === 'sam-oid' ? 'Sam Lee' : from === 'alex-oid' ? 'Alex Kim (Contoso)' : 'Pat Doe', originalArrivalTime: ts, isSentByCurrentUser: from === ME, properties: {}, ...extra })

const t1 = at(3), t2 = at(2), t3 = at(1)
const tMeet = at(6), tGrp = at(5), tGone = at(4), tOld = at(400), tChan = Math.floor(at(8) / 1000) * 1000
const dmChain = (more: Record<string, unknown> = {}) => ({
  conversationId: DM, replyChainId: String(t1),
  messageMap: {
    [String(t1)]: msg(String(t1), 'sam-oid', '<p>Hi <span itemtype="http://schema.skype.com/Mention" itemscope itemid="0">Pat</span>, see <a href="https://x.test/plan">the plan</a> &amp; tell me</p>', t1),
    [String(t2)]: { ...msg(String(t2), ME, 'thanks!', t2), messageType: 'Text' },
    [String(t3)]: msg(String(t3), 'sam-oid', `<blockquote itemscope itemtype="http://schema.skype.com/Reply" itemid="${t1}"><strong>Sam Lee</strong><p>Hi Pat, see the plan</p></blockquote><p>did you read it?</p>`, t3),
    'sys': { id: 'sys', messageType: 'ThreadActivity/AddMember', content: '<addmember>…</addmember>', originalArrivalTime: t1 },
    ...more,
  },
})

function seed(dir: string) {
  const dbs: IdbDbSpec[] = [
    { id: 1, name: name('replychain-manager'), stores: [
      { name: 'replychains', records: [
        { key: `${DM}:${t1}`, value: dmChain() },
        { key: `${MEETING}:1`, value: { conversationId: MEETING, replyChainId: '1', messageMap: { [String(tMeet)]: msg(String(tMeet), 'alex-oid', '<div>notes in the doc</div>', tMeet) } } },
        { key: `${CHANNEL}:${tChan}`, value: { conversationId: CHANNEL, replyChainId: String(tChan), messageMap: Object.fromEntries([0, 1, 2].map((i) => { const id = String(tChan + i); return [id, msg(id, i === 1 ? ME : 'alex-oid', i ? `<p>r${i}</p>` : '<p>Launch plan</p>', Number(id))] })) } },
        { key: `${GROUP}:old`, value: { conversationId: GROUP, replyChainId: 'old', messageMap: { [String(tOld)]: msg(String(tOld), 'alex-oid', '<p>ancient</p>', tOld) } } },
      ] },
      { name: 'replychains-2', records: [
        { key: `${GROUP}:${tGrp}`, value: { conversationId: GROUP, replyChainId: String(tGrp), messageMap: {
          [String(tGrp)]: msg(String(tGrp), 'alex-oid', '<div>Here you go</div>', tGrp, { properties: { files: JSON.stringify([{ fileName: 'plan.pdf', title: 'plan.pdf' }]) } }),
          [String(tGone)]: msg(String(tGone), 'sam-oid', '<p>gone</p>', tGone, { properties: { deletetime: tGone + 5 } }),
        } }, wrap: 'snappy' },
      ] },
    ] },
    { id: 2, name: name('conversation-manager'), stores: [{ name: 'conversations', records: [
      { key: DM, value: { id: DM, type: 'Chat', threadProperties: { threadType: 'chat' }, chatTitle: { shortTitle: 'Sam', longTitle: 'Sam Lee' }, consumptionHorizon: `${t2};${t2};${t2}` } },
      { key: GROUP, value: { id: GROUP, type: 'Chat', threadProperties: { threadType: 'chat' }, chatTitle: { shortTitle: 'Sam, Alex', longTitle: 'Sam Lee, Alex Kim' } } },
      { key: MEETING, value: { id: MEETING, type: 'Chat', threadProperties: { threadType: 'meeting', topic: 'Weekly sync' }, isHidden: true, consumptionHorizon: `${t3};${t3};x` } },
      { key: CHANNEL, value: { id: CHANNEL, type: 'Topic', threadProperties: { threadType: 'topic', topic: 'Design', spaceThreadTopic: 'Contoso' } } },
    ] }] },
    { id: 3, name: name('profiles'), stores: [{ name: 'profiles', records: [
      { key: '8:orgid:sam-oid', value: { mri: '8:orgid:sam-oid', objectId: 'sam-oid', displayName: 'Sam Lee', email: 'sam@contoso.test' } },
      { key: '8:orgid:alex-oid', value: { mri: '8:orgid:alex-oid', objectId: 'alex-oid', displayName: 'Alex Kim', email: 'alex@contoso.test' } },
    ] }] },
    { id: 4, name: 'SomethingElse', stores: [{ name: 'misc', records: [{ key: 'x', value: 'not Teams' }] }] },
  ]
  writeIndexedDb(dir, dbs)
}

const cacheDir = () => join(mkdtempSync(join(tmpdir(), 'waffles-teams-cache-')), 'EBWebView', 'WV2Profile_tfw', 'IndexedDB', 'https_teams.microsoft.com_0.indexeddb.leveldb')

describe('Teams message HTML from the client', () => {
  test('mentions, replies, files', () => {
    expect(teamsClientText('<p>Hi <span itemtype="http://schema.skype.com/Mention" itemid="0">Sam Lee</span>!</p>')).toEqual({ text: 'Hi @Sam Lee!' })
    expect(teamsClientText('<blockquote itemtype="http://schema.skype.com/Reply" itemid="123"><p>old</p></blockquote><p>new</p>')).toEqual({ text: 'new', replyTo: '123' })
    expect(teamsClientText('<p>see</p>', { files: JSON.stringify([{ fileName: 'a.xlsx' }]) }).text).toBe('see\n[File: a.xlsx]')
    expect(teamsClientText('<b>not html</b>', { plain: true }).text).toBe('<b>not html</b>')
  })
})

describe('choosing the Teams bridge', () => {
  test('local where the app is installed, Graph otherwise, or as asked', () => {
    expect(teamsMode({}, { WAFFLES_TEAMS_APP: '' })).toBe('graph')
    expect(teamsMode({}, { WAFFLES_TEAMS_APP: import.meta.dir })).toBe('local')
    expect(teamsMode({}, { WAFFLES_TEAMS_APP: import.meta.dir, WAFFLES_TEAMS_MODE: 'graph' })).toBe('graph')
    expect(teamsMode({ mode: 'local' }, {})).toBe('local')
    expect(teamsAppInstalled({ WAFFLES_TEAMS_APP: '' })).toBe(false)
    const home = mkdtempSync(join(tmpdir(), 'waffles-teams-'))
    expect(createBridges({ home, whatsapp: false, teams: { mode: 'local', local: { dirs: [] } } }).get('teams')).toBeInstanceOf(TeamsLocalBridge)
  })
  test('finds caches under every WebView2 profile, Teams origins only', () => {
    const dir = cacheDir()
    seed(dir)
    expect(discoverTeamsCaches({ WAFFLES_TEAMS_DIR: `${dir},/nowhere` })).toEqual([dir])
    expect(describeTeamsCache(dir).databases.map((d) => d.name)).toEqual(['Teams:replychain-manager:react-web-client:<tenant>:<user>:en-us', 'Teams:conversation-manager:react-web-client:<tenant>:<user>:en-us', 'Teams:profiles:react-web-client:<tenant>:<user>:en-us'])
  })
})

describe('the local bridge', () => {
  let dir: string
  let b: TeamsLocalBridge
  const batches: BridgeBatch[] = []
  const all = () => batches.flatMap((x) => x.messages)
  const byText = (t: string) => all().find((m) => m.text === t)
  const look = async () => { for (let i = 0; i < 100 && (b as any).running; i++) await (b as any).running; return b.poll(true) }

  beforeAll(() => {
    dir = cacheDir()
    seed(dir)
    b = new TeamsLocalBridge({ home: mkdtempSync(join(tmpdir(), 'waffles-teams-')), dirs: [dir], pollMs: 600_000, appRunning: () => true })
    b.onBatch((x) => { batches.push(x); return true })
  })
  afterAll(() => b.stop())

  test('reads nothing until switched on', async () => {
    expect(await b.status()).toMatchObject({ network: 'teams', mode: 'local', status: 'unlinked', readOnly: true })
    b.start()
    await Bun.sleep(30)
    expect(batches).toHaveLength(0)
  })

  test('switching on reads the cache: chats, meeting chats, channels', async () => {
    expect(await b.link()).toMatchObject({ status: 'linked', account: `${T}:${ME}` })
    await until(async () => (await b.status()).imported, 'the first read')
    const hi = all().find((m) => (m.text || '').startsWith('Hi @Pat'))!
    // The same ids as the Graph route.
    expect(hi).toMatchObject({ id: `tm:${T}:${DM}/${t1}`, from: `tm:${T}:sam-oid`, history: true, chat: { id: `tm:${T}:sam-oid`, kind: 'dm', title: 'Sam Lee' } })
    expect(hi.text).toBe('Hi @Pat, see the plan (https://x.test/plan) & tell me')
    expect(hi.chat.members).toEqual([{ id: `tm:${T}:sam-oid`, name: 'Sam Lee', handle: 'sam@contoso.test' }])
    expect(byText('thanks!')).toMatchObject({ fromMe: true, from: '' })
    expect(byText('did you read it?')!.replyTo).toBe(hi.id)
    expect(all().some((m) => /addmember/.test(m.text || ''))).toBe(false)
    // Group (from a numbered replychains store, Snappy-wrapped): a file, and a deleted message left out.
    expect(byText('Here you go\n[File: plan.pdf]')).toMatchObject({ chat: { id: `tm:${T}:${GROUP}`, kind: 'group', title: 'Sam, Alex' } })
    expect(byText('gone')).toBeUndefined()
    expect(byText('ancient')).toBeUndefined() // older than a year
    expect(byText('notes in the doc')!.chat).toMatchObject({ id: `tm:${T}:${MEETING}`, title: 'Weekly sync' })
    // Channel: team › channel, replies point at the root post.
    const root = byText('Launch plan')!
    expect(root.chat).toMatchObject({ id: `tm:${T}:${CHANNEL}`, title: 'Contoso › Design' })
    expect(byText('r1')!.replyTo).toBe(root.id)
    expect(byText('r1')!.fromMe).toBe(true)
    // Unread from Teams' read marker where the cache has one; hidden chats archived.
    const states = batches.flatMap((x) => x.chats || [])
    expect(states.filter((s) => s.id === `tm:${T}:sam-oid`).pop()).toMatchObject({ unread: 1, archived: false })
    expect(states.filter((s) => s.id === `tm:${T}:${MEETING}`).pop()).toMatchObject({ archived: true })
    // Without a read marker (the channel), the node counts.
    expect(batches.find((x) => x.messages.includes(root))!.ownsUnread).toBe(false)
    expect(new Set(all().map((m) => m.id)).size).toBe(all().length)
    expect((await b.status()).importing).toBeNull()
  })

  test('follows the cache: a new message, an edit, a deletion, a read marker', async () => {
    const before = batches.length
    const t4 = Date.now()
    idbPut(dir, 1, 1, `${DM}:${t1}`, dmChain({ [String(t4)]: msg(String(t4), 'sam-oid', '<p>ping</p>', t4), [String(t2)]: { ...msg(String(t2), ME, 'thanks, edited', t2), messageType: 'Text', properties: { edittime: t4 } } }), 10_000)
    idbPut(dir, 1, 2, `${GROUP}:${tGrp}`, { conversationId: GROUP, replyChainId: String(tGrp), messageMap: { [String(tGrp)]: msg(String(tGrp), 'alex-oid', '<div>Here you go</div>', tGrp, { properties: { deletetime: t4 } }) } }, 10_001)
    await look()
    const got = batches.slice(before)
    const ping = got.flatMap((x) => x.messages).find((m) => m.text === 'ping')!
    expect(ping).toMatchObject({ id: `tm:${T}:${DM}/${t4}`, chat: { id: `tm:${T}:sam-oid` } })
    expect(ping.history).toBeUndefined()
    expect(got.flatMap((x) => x.updates || []).map((m) => m.text)).toContain('thanks, edited')
    expect(got.flatMap((x) => x.removed || [])).toContain(`tm:${T}:${GROUP}/${tGrp}`)
    expect(got.flatMap((x) => x.chats || []).filter((s) => s.id === `tm:${T}:sam-oid`).pop()).toMatchObject({ unread: 2 })
    // Read in Teams.
    const mark = batches.length
    idbPut(dir, 2, 1, DM, { id: DM, type: 'Chat', threadProperties: { threadType: 'chat' }, consumptionHorizon: `${t4};${t4};${t4}` }, 10_002)
    await look()
    expect(batches.slice(mark).flatMap((x) => x.chats || []).find((s) => s.id === `tm:${T}:sam-oid`)).toMatchObject({ unread: 0 })
    // Nothing moved: nothing handed over.
    const k = batches.length
    await look()
    expect(batches.slice(k).filter((x) => x.messages.length || x.updates?.length || x.removed?.length || x.chats?.length)).toHaveLength(0)
  })

  test('after a restart it carries on from where it was', async () => {
    const home = (b as any).opts.home
    await b.stop()
    const t5 = Date.now()
    idbPut(dir, 1, 1, `${DM}:${t5}`, { conversationId: DM, replyChainId: String(t5), messageMap: { [String(t5)]: msg(String(t5), 'sam-oid', '<p>while you were away</p>', t5) } }, 10_010)
    const again = new TeamsLocalBridge({ home, dirs: [dir], pollMs: 600_000, appRunning: () => true })
    const got: BridgedMessage[] = []
    again.onBatch((x) => { got.push(...x.messages); return true })
    again.start()
    await until(() => got.some((m) => m.text === 'while you were away'), 'the new message')
    expect(got.find((m) => m.text === 'while you were away')!.history).toBeUndefined()
    expect(got.some((m) => m.text === 'Launch plan')).toBe(false) // not read again
    await again.stop()
  })

  test('says when Teams is closed, and is read-only', async () => {
    const closed = new TeamsLocalBridge({ home: mkdtempSync(join(tmpdir(), 'waffles-teams-')), dirs: [dir], pollMs: 600_000, appRunning: () => false })
    await closed.link()
    await until(async () => (await closed.status()).stalled?.code === 'teams_app_closed', 'stalled')
    expect((closed as any).send).toBeUndefined()
    await closed.stop()
  })

  test('on a Mac, only Waffles.app reads Teams: any other process says so and reads nothing', async () => {
    const blocked = { code: 'teams_needs_app', message: 'On a Mac, Teams comes in through Waffles for Mac.' }
    const br = new TeamsLocalBridge({ home: mkdtempSync(join(tmpdir(), 'waffles-teams-')), dirs: [dir], pollMs: 600_000, blocked })
    expect(await br.status()).toMatchObject({ status: 'unlinked', available: false, error: { code: 'teams_needs_app' } })
    await expect(br.link()).rejects.toMatchObject({ code: 'teams_needs_app' })
    const got: BridgeBatch[] = []
    br.onBatch((x) => { got.push(x); return true })
    br.start()
    await Bun.sleep(30)
    expect(got).toHaveLength(0)
    // createBridges applies the rule by itself (here: not a Mac app, no folder given).
    const { createBridges: cb } = await import('../src/bridges')
    const saved = { dir: process.env.WAFFLES_TEAMS_DIR, wa: process.env.WAFFLES_WA_DIR }
    delete process.env.WAFFLES_TEAMS_DIR
    delete process.env.WAFFLES_WA_DIR
    try {
      const t = cb({ home: mkdtempSync(join(tmpdir(), 'waffles-teams-')), whatsapp: false, teams: { mode: 'local' } }).get('teams')!
      if (process.platform === 'darwin' && !process.env.WAFFLES_APP && process.env.WAFFLES_READ_OTHER_APPS !== '1') expect(t.current!()).toMatchObject({ status: 'unlinked', error: { code: 'teams_needs_app' } })
    } finally {
      process.env.WAFFLES_TEAMS_DIR = saved.dir
      process.env.WAFFLES_WA_DIR = saved.wa
    }
  })

  test('no Teams here: says so', async () => {
    const none = new TeamsLocalBridge({ home: mkdtempSync(join(tmpdir(), 'waffles-teams-')), dirs: [], pollMs: 600_000 })
    await expect(none.link()).rejects.toMatchObject({ code: 'teams_not_found' })
  })
})

describe('local Teams through the node', () => {
  let fake: FakeServer
  let node: WafflesNode
  let dir: string
  const rpc = (m: string, p: Record<string, unknown> = {}) => node.call(m, p) as Promise<any>

  beforeAll(async () => {
    fake = fakeServer()
    dir = cacheDir()
    seed(dir)
    const home = mkdtempSync(join(tmpdir(), 'waffles-teams-node-'))
    saveConfig(home, { server: fake.url, deviceName: 'pat-mac' })
    fake.expectLogin({ id: 'u_pat', name: 'Pat' })
    await login({ home, openUrl: () => {}, say: () => {}, intervalMs: 5 })
    node = await startNode({ home, readingMs: 50, bridges: { whatsapp: false, teams: { mode: 'local', local: { dirs: [dir], pollMs: 20, appRunning: () => true } } } })
    await until(() => node.connected, 'node to connect')
  })
  afterAll(async () => { await node?.stop().catch(() => {}); fake.stop() })

  test('switch on, and the chats are there to read', async () => {
    expect((await rpc('state')).bridges.teams).toMatchObject({ status: 'unlinked', mode: 'local' })
    expect(await rpc('bridge', { op: 'link', network: 'teams' })).toMatchObject({ network: 'teams', status: 'linked' })
    const s = await until(async () => { const x = await rpc('bridge', { op: 'status', network: 'teams' }); return x.imported ? x : null }, 'the first read')
    expect(s.here.chats).toBe(4)
    const st = await rpc('state')
    const dm = st.chats.find((c: any) => c.id === `tm:${T}:sam-oid`)
    expect(dm).toMatchObject({ transport: 'teams', kind: 'dm', title: 'Sam Lee' })
    expect(dm.unread.u_pat).toBe(1)
    expect(st.chats.find((c: any) => c.id === `tm:${T}:${MEETING}`).archived).toBe(true)
    await expect(rpc('send', { chat: `tm:${T}:sam-oid`, text: 'hi' })).rejects.toMatchObject({ code: 'teams_read_only' })
  })
})

describe('inspect (for one supervised look at a real cache)', () => {
  test('counts and field names, never content', async () => {
    const { inspectTeamsCache } = await import('../src/bridges/teams-local')
    const dir = cacheDir()
    seed(dir)
    const r = inspectTeamsCache(dir)
    expect(r.accounts).toBe(1)
    expect(r.messages.total).toBe(11)
    expect(r.messages.deleted).toBe(1)
    expect(r.conversations).toMatchObject({ total: 4, withReadMarker: 2, hidden: 1 })
    expect(r.conversations.byKind).toEqual({ dm: 1, group: 2, channel: 1 })
    expect(r.messages.olderThan['365d']).toBe(1)
    expect(Object.keys(r.messages.fields)).toContain('imDisplayName')
    const text = JSON.stringify(r)
    for (const secret of ['Sam', 'Alex', 'plan', 'Launch', 'sam-oid', 'me-oid', T, 'Weekly', 'contoso']) expect(text).not.toContain(secret)
  })
})
