// The Teams bridge against a pretend Microsoft (test/fake-graph.ts): sign-in,
// the history import, following chats and channels, unread, and what goes
// wrong (admin consent, a revoked sign-in, throttling). Nothing here reaches
// Microsoft; test/setup.ts points the defaults at a closed port too.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createBridges } from '../src/bridges'
import type { BridgeBatch, BridgedMessage } from '../src/bridges'
import { TeamsBridge, type TeamsOptions } from '../src/bridges/teams'
import { explain } from '../src/bridges/teams-auth'
import { teamsText } from '../src/bridges/teams-text'
import { login } from '../src/login'
import { startNode, type WafflesNode } from '../src/node'
import { saveConfig } from '../src/paths'
import { fakeServer, type FakeServer } from './fake-server'
import { fakeGraph, type FakeGraph, type FUser } from './fake-graph'

delete process.env.WAFFLES_SERVER
delete process.env.WAFFLES_AGENT

const DAY = 86400_000
const SAM: FUser = { id: 'sam-oid', displayName: 'Sam Lee', email: 'sam@contoso.test' }
const ALEX: FUser = { id: 'alex-oid', displayName: 'Alex Kim', email: 'alex@contoso.test' }
const GUS: FUser = { id: 'gus-oid', displayName: 'Gus Ext', email: 'gus@fabrikam.test', tenantId: 'fabrikam-tenant' }
const DM = '19:me-oid_sam-oid@unq.gbl.spaces'
const GROUP = '19:group1@thread.v2'
const MEETING = '19:meeting_abc@thread.v2'
const OLD = '19:old@thread.v2'
const EXT = '19:me-oid_gus-oid@unq.gbl.spaces'
const GENERAL = '19:general@thread.tacv2'
const QUIET = '19:quiet@thread.tacv2'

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

// What a person's Teams looks like: a 1:1 chat, a group chat, a meeting
// chat, an old chat, a chat with someone from another organization, and a
// team with an active and a quiet channel.
function seed(g: FakeGraph) {
  const ago = (d: number) => Date.now() - d * DAY
  g.chat({ id: DM, chatType: 'oneOnOne', members: [SAM] })
  const hello = g.say(DM, SAM, '<p>Hi <at id="0">Pat</at>, see <a href="https://x.test/plan">the plan</a> &amp; tell me</p>', { at: ago(3), mentions: [{ id: 0, mentionText: 'Pat Doe', mentioned: { user: { id: 'me-oid', displayName: 'Pat Doe' } } }] })
  const mine = g.say(DM, g.me, '<p>thanks!</p>', { at: ago(2) })
  g.say(DM, SAM, '<attachment id="ref1"></attachment><p>did you read it?</p>', { at: ago(1), attachments: [{ id: 'ref1', contentType: 'messageReference', content: JSON.stringify({ messageId: hello.id, messagePreview: 'Hi Pat, see the plan' }) }] })
  g.chats.find((c) => c.id === DM)!.lastRead = mine.createdDateTime

  g.chat({ id: GROUP, chatType: 'group', members: [SAM, ALEX] })
  g.say(GROUP, ALEX, '<div>Here you go</div><attachment id="f1"></attachment>', { at: ago(5), attachments: [{ id: 'f1', contentType: 'reference', name: 'plan.pdf', contentUrl: 'https://contoso.sharepoint.test/plan.pdf' }] })
  g.say(GROUP, null, '<systemEventMessage/>', { at: ago(5) + 1000, messageType: 'systemEventMessage' })
  g.say(GROUP, SAM, 'plain words', { at: ago(4), body: { contentType: 'text', content: 'plain words' } })

  g.chat({ id: MEETING, chatType: 'meeting', topic: 'Weekly sync', members: [SAM, ALEX], hidden: true })
  g.say(MEETING, ALEX, '<p>notes in the doc</p>', { at: ago(6) })

  g.chat({ id: OLD, chatType: 'group', topic: 'Long ago', members: [ALEX] })
  g.say(OLD, ALEX, '<p>ancient</p>', { at: ago(200) })

  g.chat({ id: EXT, chatType: 'oneOnOne', members: [GUS] })
  g.say(EXT, GUS, '<p>from another org</p>', { at: ago(7) })

  const team = g.team({ id: 'team-1', displayName: 'Contoso', channels: [{ id: GENERAL, displayName: 'General', posts: [] }, { id: QUIET, displayName: 'Quiet', posts: [] }] })
  const root = g.post(GENERAL, ALEX, '<p>Launch plan</p>', { at: ago(8), subject: 'Launch' })
  g.reply(GENERAL, root, SAM, '<p>r1</p>', { at: ago(8) + 1000 })
  g.reply(GENERAL, root, g.me, '<p>r2</p>', { at: ago(8) + 2000 })
  g.reply(GENERAL, root, ALEX, '<p>r3</p>', { at: ago(8) + 3000 })
  g.post(QUIET, SAM, '<p>anyone?</p>', { at: ago(100) })
  return { hello, root, team }
}

const opts = (home: string, g: FakeGraph, extra: Partial<TeamsOptions> = {}): TeamsOptions => ({ home, clientId: 'test-client', login: g.url, graph: `${g.url}/v1.0`, gapMs: 0, laneGapMs: 0, yieldMs: 0, pollMs: 600_000, ...extra })

// The person's browser: follow Microsoft's redirect back to the node.
async function browse(url: string) {
  const res = await fetch(url, { redirect: 'follow' })
  return res.text()
}

// Wait for whatever look is running, then look once more.
async function look(b: TeamsBridge) {
  for (let i = 0; i < 100 && (b as any).running; i++) await (b as any).running.catch(() => {})
  return b.poll(true)
}

describe('teamsText', () => {
  test('mentions, links, entities, quotes and files', () => {
    expect(teamsText({ id: '1', body: { contentType: 'html', content: '<p>Hi <at id="0">Sam</at>&nbsp;and <at id="1">Ops</at>: <a href="https://a.test/x">doc</a>, <a href="https://a.test/y">https://a.test/y</a></p>' }, mentions: [{ id: 0, mentionText: 'Sam Lee', mentioned: { user: { id: 'u1', displayName: 'Sam Lee' } } }, { id: 1, mentionText: 'Ops', mentioned: { tag: { displayName: 'Ops' } } }] }).text)
      .toBe('Hi @Sam Lee and @Ops: doc (https://a.test/x), https://a.test/y')
    expect(teamsText({ id: '1', body: { contentType: 'html', content: '<div>line one<br>line two</div><ul><li>a</li><li>b</li></ul><p>5 &lt; 6 &#x1F600;</p>' } }).text).toBe('line one\nline two\n\n• a\n• b\n\n5 < 6 😀')
    const quoted = teamsText({ id: '2', body: { contentType: 'html', content: '<attachment id="q"></attachment><p>yes</p>' }, attachments: [{ id: 'q', contentType: 'messageReference', content: JSON.stringify({ messageId: '99', messagePreview: 'earlier' }) }] })
    expect(quoted).toMatchObject({ text: 'yes', replyTo: '99' })
    expect(teamsText({ id: '3', body: { contentType: 'html', content: '<p>see</p>' }, attachments: [{ id: 'f', contentType: 'reference', name: 'a.xlsx' }] }).text).toBe('see\n[File: a.xlsx]')
    expect(teamsText({ id: '4', body: { contentType: 'html', content: '<attachment id="c"></attachment>' }, attachments: [{ id: 'c', contentType: 'application/vnd.microsoft.card.adaptive', content: JSON.stringify({ body: [{ type: 'TextBlock', text: 'Build failed' }] }) }] }).text).toBe('[Card: Build failed]')
    expect(teamsText({ id: '5', subject: 'Launch', body: { contentType: 'html', content: '<p>go <img alt="🎉" itemtype="http://schema.skype.com/Emoji" src="x"> <img src="y"></p>' } }).text).toBe('Launch\ngo 🎉 [Image]')
  })
})

describe('sign-in errors in plain words', () => {
  const c = { clientId: 'cid', login: 'https://login.example' }
  test('admin consent', () => {
    const e = explain(c, 'invalid_client', 'AADSTS65001: The user or administrator has not consented to use the application')
    expect(e.code).toBe('teams_needs_admin')
    expect(e.message).toContain('https://login.example/organizations/adminconsent?client_id=cid')
    expect(explain(c, 'access_denied', 'AADSTS90094: The grant requires admin permission.').code).toBe('teams_needs_admin')
  })
  test('the rest', () => {
    expect(explain(c, 'access_denied', 'AADSTS53003: Access has been blocked by Conditional Access policies.').code).toBe('teams_blocked')
    expect(explain(c, 'invalid_request', 'AADSTS50020: User account from identity provider live.com does not exist in tenant').code).toBe('teams_personal_account')
    expect(explain(c, 'invalid_grant', 'AADSTS700082: expired').code).toBe('teams_signed_out')
    expect(explain(c, 'access_denied', 'the user cancelled').code).toBe('teams_cancelled')
  })
})

describe('the bridge against a pretend Microsoft', () => {
  let g: FakeGraph
  let home: string
  let b: TeamsBridge
  const batches: BridgeBatch[] = []
  let seeded: ReturnType<typeof seed>
  const all = () => batches.flatMap((x) => x.messages)
  const byText = (t: string) => all().find((m) => m.text === t)
  const T = () => g.tenant

  beforeAll(() => {
    g = fakeGraph()
    seeded = seed(g)
    home = mkdtempSync(join(tmpdir(), 'waffles-teams-'))
    b = new TeamsBridge(opts(home, g))
    b.onBatch((x) => { batches.push(x); return true })
  })
  afterAll(async () => { await b.stop(); g.stop() })

  test('before signing in: unlinked, read-only, nothing asked of Microsoft', async () => {
    expect(await b.status()).toMatchObject({ network: 'teams', status: 'unlinked', readOnly: true, account: null })
    b.start()
    await Bun.sleep(30)
    expect(g.requests.length).toBe(0)
  })

  test('without an app registration it says so', async () => {
    const other = new TeamsBridge({ ...opts(mkdtempSync(join(tmpdir(), 'waffles-teams-')), g), clientId: '' })
    await expect(other.link()).rejects.toMatchObject({ code: 'teams_not_configured' })
  })

  test('signs in in the browser (PKCE, loopback) and keeps the token to itself', async () => {
    const r = await b.link()
    expect(r.status).toBe('linking')
    const u = new URL(r.url!)
    expect(u.origin).toBe(g.url)
    expect(u.pathname).toBe('/organizations/oauth2/v2.0/authorize')
    expect(u.searchParams.get('code_challenge_method')).toBe('S256')
    expect(u.searchParams.get('redirect_uri')).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    expect(u.searchParams.get('scope')).toContain('https://graph.microsoft.com/Chat.Read')
    expect(u.searchParams.get('scope')).toContain('https://graph.microsoft.com/ChannelMessage.Read.All')
    expect(u.searchParams.get('scope')).toContain('offline_access')
    expect(u.searchParams.has('client_secret')).toBe(false)
    expect(await browse(r.url!)).toContain('Teams is connected')
    await until(async () => (await b.status()).status === 'linked', 'linked')
    expect(await b.status()).toMatchObject({ status: 'linked', account: 'pat@contoso.test', accountName: 'Pat Doe', readOnly: true })
    const tokenFile = join(home, 'bridges', 'teams', 'token.json')
    // Windows has no Unix modes: files under the user's folder are private by Windows' own permissions.
    if (process.platform !== 'win32') expect(statSync(tokenFile).mode & 0o777).toBe(0o600)
    // The state file has places, never tokens.
    expect(readFileSync(join(home, 'bridges', 'teams', 'state.json'), 'utf8')).not.toContain('rt-')
  })

  test('imports recent history: chats, meeting chats, active channels', async () => {
    await until(async () => (await b.status()).imported, 'the import to finish')
    const T = g.tenant
    // A 1:1 chat is the other person's id, as WhatsApp DMs are.
    const hi = all().find((m) => (m.text || '').startsWith('Hi @Pat Doe'))!
    expect(hi).toMatchObject({ network: 'teams', history: true, from: `tm:${T}:sam-oid`, chat: { id: `tm:${T}:sam-oid`, kind: 'dm', title: 'Sam Lee' } })
    expect(hi.text).toBe('Hi @Pat Doe, see the plan (https://x.test/plan) & tell me')
    expect(hi.id).toBe(`tm:${T}:${DM}/${seeded.hello.id}`)
    expect(hi.chat.members).toEqual([{ id: `tm:${T}:sam-oid`, name: 'Sam Lee', handle: 'sam@contoso.test' }])
    expect(byText('thanks!')).toMatchObject({ fromMe: true, from: '' })
    expect(byText('did you read it?')!.replyTo).toBe(hi.id)
    // Group: named after its people; the file as words; system events left out.
    expect(byText('Here you go\n[File: plan.pdf]')).toMatchObject({ chat: { id: `tm:${T}:${GROUP}`, kind: 'group', title: 'Sam, Alex' } })
    expect(byText('plain words')).toBeTruthy()
    expect(all().some((m) => /systemEvent/.test(m.text || ''))).toBe(false)
    // Meeting chat, hidden in Teams: archived here.
    expect(byText('notes in the doc')!.chat).toMatchObject({ id: `tm:${T}:${MEETING}`, title: 'Weekly sync' })
    const states = batches.flatMap((x) => x.chats || [])
    expect(states.filter((s) => s.id === `tm:${T}:${MEETING}`).pop()).toMatchObject({ archived: true })
    // Unread is Teams' own: after the read marker, from others.
    expect(states.filter((s) => s.id === `tm:${T}:sam-oid`).pop()).toMatchObject({ unread: 1, archived: false })
    // Someone from another organization keeps their own tenant in their id.
    expect(byText('from another org')).toMatchObject({ from: 'tm:fabrikam-tenant:gus-oid', chat: { id: 'tm:fabrikam-tenant:gus-oid' } })
    // Outside the 90 days: not imported.
    expect(byText('ancient')).toBeUndefined()
    // Channels: the active one, root post and every reply (past Graph's inline page), replies pointing at the root.
    const root = byText('Launch\nLaunch plan')!
    expect(root.chat).toMatchObject({ id: `tm:${T}:${GENERAL}`, kind: 'group', title: 'Contoso › General' })
    for (const t of ['r1', 'r2', 'r3']) expect(byText(t)!.replyTo).toBe(root.id)
    expect(byText('r2')!.fromMe).toBe(true)
    expect(byText('anyone?')).toBeUndefined() // the quiet channel isn't followed
    expect(all().every((m) => m.history)).toBe(true)
    // Nothing twice.
    expect(new Set(all().map((m) => m.id)).size).toBe(all().length)
    const s = await b.status()
    expect(s.imported).toMatchObject({ chats: 5 }) // four chats and a channel
    expect(s.importing).toBeNull()
  })

  test('follows chats: new, edited and deleted messages, and the read marker', async () => {
    const before = batches.length
    const fresh = g.say(DM, SAM, '<p>ping</p>')
    const edited = g.chats.find((c) => c.id === GROUP)!.messages.find((m) => m.body.content === 'plain words')!
    g.edit(edited, '<p>plain words, edited</p>')
    const gone = g.chats.find((c) => c.id === MEETING)!.messages[0]
    g.remove(gone)
    await look(b)
    const got = batches.slice(before)
    const ping = got.flatMap((x) => x.messages).find((m) => m.text === 'ping')!
    expect(ping).toMatchObject({ id: `tm:${T()}:${DM}/${fresh.id}`, chat: { id: `tm:${T()}:sam-oid` } })
    expect(ping.history).toBeUndefined()
    expect(got.flatMap((x) => x.updates || []).map((m) => m.text)).toContain('plain words, edited')
    expect(got.flatMap((x) => x.removed || [])).toContain(`tm:${T()}:${MEETING}/${gone.id}`)
    expect(got.filter((x) => x.messages.length).every((x) => x.ownsUnread)).toBe(true)
    expect(got.flatMap((x) => x.chats || []).filter((s) => s.id === `tm:${T()}:sam-oid`).pop()).toMatchObject({ unread: 2 })
    // Read in Teams: read here.
    g.chats.find((c) => c.id === DM)!.lastRead = new Date().toISOString()
    const mark = batches.length
    await look(b)
    expect(batches.slice(mark).flatMap((x) => x.chats || []).find((s) => s.id === `tm:${T()}:sam-oid`)).toMatchObject({ unread: 0 })
    // Nothing moved: one request (the chat list), nothing handed over.
    const n = g.requests.length, k = batches.length
    await look(b)
    expect(g.requests.slice(n).filter((r) => !r.includes('/channels/'))).toHaveLength(1)
    // (The empty batch is the bridge asking whether the node is ready.)
    expect(batches.slice(k).filter((x) => x.messages.length || x.updates?.length || x.removed?.length || x.chats?.length)).toHaveLength(0)
  })

  test('follows channels: a new reply to an old post', async () => {
    const before = batches.length
    g.reply(GENERAL, seeded.root, SAM, '<p>late reply</p>')
    await look(b)
    const m = batches.slice(before).flatMap((x) => x.messages).find((x) => x.text === 'late reply')!
    expect(m.replyTo).toBe(`tm:${T()}:${GENERAL}/${seeded.root.id}`)
    expect(m.history).toBeUndefined()
    // No read marker for channels in Graph: the node counts it.
    expect(batches.slice(before).find((x) => x.messages.includes(m))!.ownsUnread).toBe(false)
  })

  test('a quiet channel that wakes up is followed from then on, the waking post included', async () => {
    ;(b as any).state.chansAt = Date.now() - 7 * 3600_000 // the channel list is looked at again after 6 hours
    g.post(QUIET, SAM, '<p>back again</p>')
    const before = batches.length
    await look(b)
    const m = batches.slice(before).flatMap((x) => x.messages).find((x) => x.text === 'back again')!
    expect(m).toMatchObject({ chat: { id: `tm:${T()}:${QUIET}`, title: 'Contoso › Quiet' } })
    expect(m.history).toBeUndefined()
    expect(batches.flatMap((x) => x.messages).some((x) => x.text === 'anyone?')).toBe(false) // its old post stays out
  })

  test('waits when Microsoft says to slow down, and refreshes an expired token', async () => {
    g.throttleNext = 1
    g.say(GROUP, ALEX, '<p>after a 429</p>')
    await look(b)
    expect(byText('after a 429')).toBeTruthy()
    const issued = g.tokensIssued
    g.revokeAccess()
    g.say(GROUP, ALEX, '<p>after a refresh</p>')
    await look(b)
    expect(byText('after a refresh')).toBeTruthy()
    expect(g.tokensIssued).toBe(issued + 1)
    expect((await b.status()).status).toBe('linked')
  })

  test('is read-only', async () => {
    expect((b as any).send).toBeUndefined()
  })

  test('a revoked sign-in: signed out, places kept', async () => {
    g.revokeAll()
    await look(b)
    const s = await b.status()
    expect(s).toMatchObject({ status: 'unlinked', reason: 'signed_out', error: { code: 'teams_signed_out' } })
    const st = JSON.parse(readFileSync(join(home, 'bridges', 'teams', 'state.json'), 'utf8'))
    expect(st.enabled).toBe(true)
    expect(st.chats[DM].cursor).toBeTruthy()
  })
})

describe('import is bounded and resumable', () => {
  test('a node that stops taking things mid-import loses nothing and gets nothing twice', async () => {
    const g = fakeGraph()
    seed(g)
    for (let i = 0; i < 9; i++) g.say(GROUP, ALEX, `<p>extra ${i}</p>`, { at: Date.now() - 4 * DAY + i * 1000 })
    g.pageSize = 2
    const home = mkdtempSync(join(tmpdir(), 'waffles-teams-'))
    const taken: BridgedMessage[] = []
    let budget = 3
    const one = new TeamsBridge(opts(home, g))
    one.onBatch((x) => {
      if (x.history && x.messages.length && budget-- <= 0) return false
      taken.push(...x.messages)
      return true
    })
    const r = await one.link()
    await browse(r.url!)
    await until(async () => (await one.status()).waiting, 'the node to stop taking')
    const mid = await one.status()
    expect(mid.importing!.done).toBeLessThan(mid.importing!.total)
    await one.stop()
    // A restart: carries on from where it was.
    const two = new TeamsBridge(opts(home, g))
    two.onBatch((x) => { taken.push(...x.messages); return true })
    expect((await two.status()).status).toBe('linked')
    two.start()
    await until(async () => (await two.status()).imported, 'the import to finish', 15000)
    await two.stop()
    const ids = taken.map((m) => m.id)
    expect(new Set(ids).size).toBe(ids.length)
    for (let i = 0; i < 9; i++) expect(taken.some((m) => m.text === `extra ${i}`)).toBe(true)
    expect(taken.some((m) => m.text === 'r3')).toBe(true)
    g.stop()
  })

  test('history bounds: days, per chat, chats', async () => {
    const g = fakeGraph()
    seed(g)
    const home = mkdtempSync(join(tmpdir(), 'waffles-teams-'))
    const taken: BridgedMessage[] = []
    const br = new TeamsBridge(opts(home, g, { historyPerChat: 1, historyChats: 2, channels: false }))
    br.onBatch((x) => { taken.push(...x.messages); return true })
    await browse((await br.link()).url!)
    await until(async () => (await br.status()).imported, 'import')
    const chats = new Set(taken.map((m) => m.chat.id))
    expect(chats.size).toBe(2)
    for (const c of chats) expect(taken.filter((m) => m.chat.id === c).length).toBe(1)
    await br.stop()
    g.stop()
  })
})

describe('when the organization says no', () => {
  test('admin approval needed: says who decides and gives the link', async () => {
    const g = fakeGraph()
    g.authError = { error: 'access_denied', error_description: 'AADSTS90094: The grant requires admin permission.' }
    const br = new TeamsBridge(opts(mkdtempSync(join(tmpdir(), 'waffles-teams-')), g))
    const r = await br.link()
    expect(await browse(r.url!)).toContain("Teams didn't connect")
    const s = await until(async () => { const x = await br.status(); return x.status === 'unlinked' && x.error ? x : null }, 'the error')
    expect(s.error!.code).toBe('teams_needs_admin')
    expect(s.error!.message).toContain(`${g.url}/organizations/adminconsent?client_id=test-client`)
    g.stop()
  })

  test('channels not approved: chats still come in, and it says why', async () => {
    const g = fakeGraph()
    seed(g)
    g.grantChannels = false
    const br = new TeamsBridge(opts(mkdtempSync(join(tmpdir(), 'waffles-teams-')), g))
    const taken: BridgedMessage[] = []
    br.onBatch((x) => { taken.push(...x.messages); return true })
    await browse((await br.link()).url!)
    await until(async () => (await br.status()).imported, 'import')
    expect((await br.status()).warning).toContain("Channels weren't approved")
    expect(taken.some((m) => (m.text || '').startsWith('Hi @Pat'))).toBe(true)
    expect(taken.some((m) => m.chat.id.endsWith(GENERAL))).toBe(false)
    expect(g.requests.some((r) => r.includes('/teams/'))).toBe(false)
    await br.stop()
    g.stop()
  })

  test('channels forbidden by Graph: turned off, chats unaffected', async () => {
    const g = fakeGraph()
    seed(g)
    g.channelsForbidden = true
    const br = new TeamsBridge(opts(mkdtempSync(join(tmpdir(), 'waffles-teams-')), g))
    const taken: BridgedMessage[] = []
    br.onBatch((x) => { taken.push(...x.messages); return true })
    await browse((await br.link()).url!)
    await until(async () => (await br.status()).imported, 'import')
    expect((await br.status()).warning).toContain("Channels aren't readable")
    expect(taken.some((m) => m.text === 'plain words')).toBe(true)
    await br.stop()
    g.stop()
  })

  test('device code, for a node with no browser', async () => {
    const g = fakeGraph()
    seed(g)
    const br = new TeamsBridge(opts(mkdtempSync(join(tmpdir(), 'waffles-teams-')), g, { channels: false }))
    const r = await br.link({ device: true })
    expect(r).toMatchObject({ status: 'linking', url: 'https://microsoft.com/devicelogin', code: 'ABCD-EFGH' })
    await until(async () => (await br.status()).status === 'linked', 'linked', 10000)
    await br.stop()
    g.stop()
  })
})

describe('through the node', () => {
  let fake: FakeServer
  let g: FakeGraph
  let home: string
  let node: WafflesNode
  const rpc = (m: string, p: Record<string, unknown> = {}) => node.call(m, p) as Promise<any>

  beforeAll(async () => {
    fake = fakeServer()
    g = fakeGraph()
    seed(g)
    home = mkdtempSync(join(tmpdir(), 'waffles-teams-node-'))
    saveConfig(home, { server: fake.url, deviceName: 'pat-mac' })
    fake.expectLogin({ id: 'u_pat', name: 'Pat' })
    await login({ home, openUrl: () => {}, say: () => {}, intervalMs: 5 })
    node = await startNode({ home, readingMs: 50, bridges: { whatsapp: false, teams: { clientId: 'test-client', login: g.url, graph: `${g.url}/v1.0`, gapMs: 0, laneGapMs: 0, yieldMs: 0, pollMs: 600_000 } } })
    await until(() => node.connected, 'node to connect')
  })
  afterAll(async () => {
    await node?.stop().catch(() => {})
    fake.stop()
    g.stop()
  })

  test('Teams is a network the node knows, unlinked to start with', async () => {
    expect((await rpc('state')).bridges.teams).toMatchObject({ name: 'Teams', status: 'unlinked', readOnly: true })
    expect(createBridges({ home: mkdtempSync(join(tmpdir(), 'waffles-teams-')), whatsapp: false, teams: false }).has('teams')).toBe(false)
  })

  test('link, import, and the chats are there to read but not to answer', async () => {
    const r = await rpc('bridge', { op: 'link', network: 'teams' })
    expect(r).toMatchObject({ network: 'teams', status: 'linking' })
    await browse(r.url)
    const s = await until(async () => { const x = await rpc('bridge', { op: 'status', network: 'teams' }); return x.imported ? x : null }, 'import through the node')
    expect(s.here.chats).toBeGreaterThanOrEqual(5)
    const st = await rpc('state')
    const dm = st.chats.find((c: any) => c.id === `tm:${g.tenant}:sam-oid`)
    expect(dm).toMatchObject({ transport: 'teams', kind: 'dm', title: 'Sam Lee' })
    expect(dm.unread.u_pat).toBe(1)
    const meeting = st.chats.find((c: any) => c.id === `tm:${g.tenant}:${MEETING}`)
    expect(meeting.archived).toBe(true)
    const msgs = st.messages[`tm:${g.tenant}:sam-oid`] as any[]
    expect(msgs.find((m) => m.text === 'did you read it?').replyTo).toBe(msgs.find((m) => m.text.startsWith('Hi @Pat Doe')).id)
    const contacts = await rpc('contacts', { network: 'teams', summary: true, limit: 50 })
    expect(contacts.items.some((u: any) => u.name === 'Sam Lee' && u.network === 'teams' && u.chat === `tm:${g.tenant}:sam-oid`)).toBe(true)
    await expect(rpc('send', { chat: `tm:${g.tenant}:sam-oid`, text: 'hi' })).rejects.toMatchObject({ code: 'teams_read_only' })
  })

  test('unlink forgets the sign-in, keeps what came in', async () => {
    expect(await rpc('bridge', { op: 'unlink', network: 'teams' })).toMatchObject({ ok: true, status: 'unlinked' })
    expect((await rpc('state')).bridges.teams).toMatchObject({ status: 'unlinked', account: null })
    expect((await rpc('state')).chats.some((c: any) => c.transport === 'teams')).toBe(true)
  })
})
