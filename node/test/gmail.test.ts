// Gmail by signing in (for people who read Gmail in a browser), against a
// pretend Google (test/fake-gmail.ts): the consent flow, two accounts, the
// first sync and Gmail's history after it, and that no secret ever shows.
// Nothing here reaches Google.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BridgeBatch, BridgedMessage } from '../src/bridges'
import { EmailBridge } from '../src/bridges/email'
import { GMAIL_SCOPE, GmailReader } from '../src/bridges/mail/gmail'
import { login } from '../src/login'
import { startNode, type WafflesNode } from '../src/node'
import { saveConfig } from '../src/paths'
import { fakeGmail, type FakeGmail } from './fake-gmail'
import { fakeServer, type FakeServer } from './fake-server'

delete process.env.WAFFLES_SERVER
delete process.env.WAFFLES_AGENT
delete process.env.WAFFLES_GMAIL_CLIENT_ID

const ME = { address: 'me@gmail.com', name: 'Me' }
const WORK = { address: 'me@work.example', name: 'Me' }
const ANA = { address: 'ana@friends.example', name: 'Ana Diaz' }
const SAM = { address: 'sam@work.example', name: 'Sam Lee' }
const DAY = 86400_000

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

function seed(g: FakeGmail) {
  const now = Date.now()
  g.account(ME.address)
  g.account(WORK.address)
  // Personal: Ana writes, the owner answers (Gmail labels the answer SENT).
  g.message(ME.address, { from: ANA, to: [ME], subject: 'Dinner Thursday?', text: 'Are you free Thursday?', thread: 't-dinner', date: now - 3 * DAY, labels: ['INBOX', 'CATEGORY_PERSONAL'], messageId: 'ana-1@friends.example' })
  g.message(ME.address, { from: ME, to: [ANA], subject: 'Re: Dinner Thursday?', text: 'Yes! 8pm?\n\nOn Mon, Ana Diaz wrote:\n> Are you free Thursday?', thread: 't-dinner', date: now - 2 * DAY, labels: ['SENT'] })
  // Gmail's own sorting: Promotions and Updates are bulk even from a plain address; spam never comes.
  g.message(ME.address, { from: { address: 'deals@shop.example', name: 'Shop' }, to: [ME], subject: 'Sale', html: '<p>50% off</p>', date: now - 1 * DAY, labels: ['INBOX', 'UNREAD', 'CATEGORY_PROMOTIONS'] })
  g.message(ME.address, { from: { address: 'alerts@bank.example', name: 'Bank' }, to: [ME], subject: 'Statement ready', text: 'Your statement', date: now - 1 * DAY, labels: ['INBOX', 'CATEGORY_UPDATES'] })
  g.message(ME.address, { from: { address: 'writer@news.example', name: 'News' }, to: [ME], subject: 'Issue 9', text: 'news', date: now - 1 * DAY, labels: ['INBOX', 'CATEGORY_PERSONAL'], headers: { 'List-Unsubscribe': '<mailto:u@news.example>' } })
  g.message(ME.address, { from: { address: 'prince@scam.example' }, to: [ME], subject: 'Urgent', text: 'money', date: now - 1 * DAY, labels: ['SPAM'] })
  g.message(ME.address, { from: ANA, to: [ME], subject: 'Old', text: 'long ago', date: now - 500 * DAY })
  // Work Gmail: a three-way thread.
  g.message(WORK.address, { from: SAM, to: [WORK], cc: [{ address: 'priya@work.example', name: 'Priya' }], subject: 'Q3 plan', html: '<div>Draft, thoughts?</div>', thread: 't-q3', date: now - 4 * DAY, labels: ['INBOX', 'UNREAD', 'CATEGORY_PERSONAL'] })
}

type Got = { messages: BridgedMessage[]; chats: Map<string, { unread: number; archived?: boolean }> }
function collect(b: EmailBridge): Got {
  const got: Got = { messages: [], chats: new Map() }
  b.onBatch((x: BridgeBatch) => { got.messages.push(...x.messages); for (const c of x.chats || []) got.chats.set(c.id, c); return true })
  return got
}
const byTitle = (ms: BridgedMessage[]) => {
  const out = new Map<string, BridgedMessage[]>()
  for (const m of ms) out.set(m.chat.title, [...(out.get(m.chat.title) || []), m])
  return out
}
// The person's browser: open the consent page, say yes as `address`, follow Google's redirect back.
async function signIn(g: FakeGmail, url: string, address: string, yes = true) {
  const back = g.consent(url, address, yes)
  return (await fetch(back)).text()
}

describe('signing in', () => {
  let g: FakeGmail
  let home: string
  const logs: string[] = []
  beforeAll(() => { g = fakeGmail(); seed(g); home = mkdtempSync(join(tmpdir(), 'waffles-gmail-')) })
  afterAll(() => { g.stop(); rmSync(home, { recursive: true, force: true }) })

  test('the consent page asks for read-only Gmail, offline, with PKCE, back to this machine only', async () => {
    const r = new GmailReader({ home, client: g.client, endpoints: g.endpoints, log: (...a) => logs.push(a.join(' ')) })
    const { url, done } = await r.connect({ hint: ME.address })
    const u = new URL(url)
    expect(u.origin + u.pathname).toBe(g.endpoints.auth)
    expect(u.searchParams.get('scope')).toBe(GMAIL_SCOPE)
    expect(u.searchParams.get('access_type')).toBe('offline')
    expect(u.searchParams.get('code_challenge_method')).toBe('S256')
    expect(u.searchParams.get('redirect_uri')).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    expect(u.searchParams.get('login_hint')).toBe(ME.address)
    expect(await signIn(g, url, ME.address)).toContain('is connected')
    expect(await done).toEqual({ address: ME.address })
    await r.stop()
    // Stopped, it holds nothing open: on Windows an open file can't be moved or removed.
    const cache = join(home, 'bridges', 'email-gmail', 'cache.sqlite')
    if (existsSync(cache)) { renameSync(cache, `${cache}.moved`); renameSync(`${cache}.moved`, cache) }
  })

  test('the secret is kept in a private file, and never handed out', async () => {
    const file = join(home, 'bridges', 'email-gmail', 'accounts.json')
    expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(readFileSync(file, 'utf8')).toMatch(/"refresh":"rt-/)
    const r = new GmailReader({ home, client: g.client, endpoints: g.endpoints })
    expect(JSON.stringify(r.list())).not.toContain('rt-')
    expect(r.list()).toEqual([{ address: ME.address, added: expect.any(Number), problem: null }])
  })

  test('a "no" on the consent page, or a stale page, connects nothing', async () => {
    const r = new GmailReader({ home, client: g.client, endpoints: g.endpoints })
    const a = await r.connect()
    const no = a.done.catch((e) => e)
    await signIn(g, a.url, WORK.address, false)
    expect(await no).toMatchObject({ code: 'gmail_declined' })
    const b = await r.connect()
    const back = new URL(g.consent(b.url, WORK.address))
    back.searchParams.set('state', 'forged')
    expect(await (await fetch(back)).text()).toContain('out of date')
    expect(r.list().map((x) => x.address)).toEqual([ME.address])
    const late = b.done.catch(() => {})
    void late
  })

  test('no client configured: a plain reason, no listener', async () => {
    const r = new GmailReader({ home, client: null, endpoints: g.endpoints })
    await expect(r.connect()).rejects.toMatchObject({ code: 'gmail_not_configured' })
    expect(r.available()).toBe(false)
  })
})

describe('the bridge with two Gmail accounts', () => {
  let g: FakeGmail
  let home: string
  let b: EmailBridge
  let reader: GmailReader
  let got: Got
  const logs: string[] = []

  beforeAll(async () => {
    g = fakeGmail(); seed(g)
    home = mkdtempSync(join(tmpdir(), 'waffles-gmail-'))
    reader = new GmailReader({ home, client: g.client, endpoints: g.endpoints, syncMs: 50, log: (...a) => logs.push(a.join(' ')) })
    b = new EmailBridge({ home, pollMs: 20, readers: [reader], log: (...a) => logs.push(a.join(' ')) })
    got = collect(b)
    b.start()
    for (const who of [ME.address, WORK.address]) {
      const { url, done } = await b.connect('gmail')
      await signIn(g, url, who)
      await done
    }
    await until(() => byTitle(got.messages).get('Q3 plan') && byTitle(got.messages).get('Dinner Thursday?')?.length === 2, 'both accounts synced')
  })
  afterAll(async () => { await b.stop(); g.stop(); rmSync(home, { recursive: true, force: true }) })

  test('signing in switched email on, with both accounts', () => {
    const s = b.current()
    expect(s.status).toBe('linked')
    expect(s.accounts?.map((a) => [a.id, a.kind]).sort()).toEqual([[`gmail:${ME.address}`, 'gmail'], [`gmail:${WORK.address}`, 'gmail']])
  })

  test("only conversations: Gmail's Promotions and Updates, a newsletter, spam and the too-old stay out", () => {
    const titles = [...byTitle(got.messages).keys()].sort()
    expect(titles).toEqual(['Dinner Thursday?', 'Q3 plan'])
  })

  test('threads are chats on the right address; the owner is fromMe; words are cleaned', () => {
    const t = byTitle(got.messages)
    const dinner = t.get('Dinner Thursday?')!
    expect(dinner.map((m) => [m.fromMe, m.text])).toEqual([[false, 'Are you free Thursday?'], [true, 'Yes! 8pm?']])
    expect(dinner[0].chat).toMatchObject({ kind: 'dm', account: ME.address })
    const q3 = t.get('Q3 plan')!
    expect(q3[0].chat).toMatchObject({ kind: 'group', account: WORK.address })
    expect(q3[0].text).toBe('Draft, thoughts?')
    // The same Message-ID gives the same id as any other app would.
    expect(dinner[0].id).toBe(`em:${new Bun.CryptoHasher('sha1').update('ana-1@friends.example').digest('hex').slice(0, 20)}`)
  })

  test("Gmail's unread and inbox labels are the chat's unread and archived", async () => {
    const q3 = byTitle(got.messages).get('Q3 plan')![0].chat.id
    expect(got.chats.get(q3)).toMatchObject({ unread: 1, archived: false })
    const id = g.message(WORK.address, { from: SAM, to: [WORK], subject: 'Re: Q3 plan', text: 'Any thoughts?', thread: 't-q3' })
    const m = await until(() => got.messages.find((x) => x.text === 'Any thoughts?'), 'new mail through history')
    expect(m.history).toBeUndefined()
    await until(() => got.chats.get(q3)?.unread === 2, 'two unread')
    g.labels(WORK.address, id, [], ['UNREAD'])
    await until(() => got.chats.get(q3)?.unread === 1, 'read in Gmail')
  })

  test('history too old: a full sync again, nothing twice', async () => {
    g.forgetHistory(ME.address)
    g.message(ME.address, { from: ANA, to: [ME], subject: 'Re: Dinner Thursday?', text: 'See you there', thread: 't-dinner' })
    await until(() => got.messages.find((x) => x.text === 'See you there'), 'mail after a resync')
    const ids = got.messages.map((m) => m.id)
    expect(new Set(ids).size).toBe(ids.length)
    expect(logs.some((l) => /history too old/.test(l))).toBe(true)
  })

  test('access removed at Google: the account says so; no token in any log line', async () => {
    g.revokeAll(WORK.address)
    ;(reader as any).tokens.clear()
    // A timed sync may already be running (it began before the revoke, and
    // sync() hands back that one): wait for it, then run one that sees it.
    await reader.sync()
    await reader.sync()
    expect(reader.list().find((a) => a.address === WORK.address)?.problem).toContain('connected again')
    const secrets = g.tokens()
    for (const line of logs) for (const t of secrets) expect(line).not.toContain(t)
    for (const line of logs) expect(line).not.toMatch(/\b(rt|at)-[0-9a-f]{16}\b/)
  })

  test('disconnecting one account forgets its token (revoked at Google) and its cached mail', async () => {
    await b.disconnect(`gmail:${ME.address}`)
    expect(g.revoked.length).toBe(1)
    expect(reader.list().map((a) => a.address)).toEqual([WORK.address])
    expect(b.current().accounts?.map((a) => a.id)).toEqual([`gmail:${WORK.address}`])
  })

  test('switching email off removes the credentials and the cache', async () => {
    await b.unlink()
    expect(existsSync(join(home, 'bridges', 'email-gmail'))).toBe(false)
  })
})

describe('the supervised check script', () => {
  test('signs in, syncs, prints counts only, then revokes and deletes', async () => {
    const g = fakeGmail(); seed(g)
    const p = Bun.spawn(['bun', join(import.meta.dir, '..', 'src', 'bridges', 'mail', 'gmail-check.ts'), '--days', '30'], {
      env: { ...(process.env as Record<string, string>), WAFFLES_GMAIL_CLIENT_ID: g.client.id, WAFFLES_GMAIL_CLIENT_SECRET: g.client.secret, WAFFLES_GMAIL_BASE: g.endpoints.api, WAFFLES_NO_BROWSER: '1' },
      stdout: 'pipe', stderr: 'pipe',
    })
    const reader = (p.stdout as ReadableStream<Uint8Array>).getReader()
    let out = ''
    while (!/http:\/\/\S+\/auth\?\S+/.test(out)) { const { value, done } = await reader.read(); if (done) break; out += new TextDecoder().decode(value) }
    await signIn(g, /http:\/\/\S+\/auth\?\S+/.exec(out)![0], ME.address)
    for (;;) { const { value, done } = await reader.read(); if (done) break; out += new TextDecoder().decode(value) }
    expect(await p.exited).toBe(0)
    const report = JSON.parse(out.slice(out.indexOf('{'), out.lastIndexOf('}') + 1))
    expect(report).toMatchObject({ account: '…@gmail.com', cameIn: { conversations: 1, dm: 1 }, byGmailCategory: { CATEGORY_PROMOTIONS: 1, CATEGORY_UPDATES: 1 } })
    expect(report.leftOutThreads).toBe(3)
    // Counts only: no names, subjects or words of anyone's mail.
    for (const s of ['Ana', 'Dinner', 'Thursday', 'Sale', 'ana@']) expect(out).not.toContain(s)
    expect(out).toContain('Access revoked')
    expect(g.revoked.length).toBe(1)
    g.stop()
  }, 20_000)
})

describe('through the node', () => {
  let fake: FakeServer
  let g: FakeGmail
  let home: string
  let node: WafflesNode
  const rpc = (m: string, p: Record<string, unknown> = {}) => node.call(m, p) as Promise<any>

  beforeAll(async () => {
    fake = fakeServer()
    g = fakeGmail(); seed(g)
    home = mkdtempSync(join(tmpdir(), 'waffles-gmail-node-'))
    saveConfig(home, { server: fake.url, deviceName: 'alice-mac' })
    fake.expectLogin({ id: 'u_alice', name: 'Alice' })
    await login({ home, openUrl: () => {}, say: () => {}, intervalMs: 5 })
    node = await startNode({ home, readingMs: 50, bridges: { whatsapp: false, email: { dataDir: join(home, 'no-mail-app'), pollMs: 20, appRunning: () => null, gmail: { client: g.client, endpoints: g.endpoints, syncMs: 50 } } } })
    await until(() => node.connected, 'node to connect')
  })
  afterAll(async () => { await node?.stop().catch(() => {}); fake.stop(); g.stop() })

  test('connect returns only the consent page; after a yes, Gmail threads are in the inbox', async () => {
    const r = await rpc('bridge', { op: 'connect', network: 'email', provider: 'gmail' })
    expect(Object.keys(r).sort()).toEqual(['network', 'provider', 'url'])
    await signIn(g, r.url, ME.address)
    const inbox = await until(async () => { const x = await rpc('inbox', { network: 'email' }); return x.chats.find((c: any) => c.title === 'Dinner Thursday?') ? x : null }, 'gmail in the inbox')
    expect(inbox.chats.find((c: any) => c.title === 'Dinner Thursday?')).toMatchObject({ transport: 'email', with: ['Ana Diaz'], account: ME.address })
    const s = await rpc('bridge', { op: 'status', network: 'email' })
    expect(JSON.stringify(s)).not.toMatch(/rt-|at-[0-9a-f]/)
  })
})
