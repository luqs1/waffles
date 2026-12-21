// The email bridge, reading Apple Mail, against a pretend Mail store (test/fake-mail.ts):
// two accounts (a personal Gmail, a work Exchange), conversations, bulk mail,
// junk, a message not downloaded yet. Nothing here reads the real ~/Library/Mail.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createBridges } from '../src/bridges'
import type { BridgeBatch, BridgedMessage } from '../src/bridges'
import { EmailBridge } from '../src/bridges/email'
import { AppleMailReader, mailboxRole, parseMailboxUrl, shard } from '../src/bridges/mail/apple-mail'
import type { MailReader, MailRow, MailSession } from '../src/bridges/mail/reader'
import { login } from '../src/login'
import { startNode, type WafflesNode } from '../src/node'
import { saveConfig } from '../src/paths'
import { fakeMail, type FakeMail } from './fake-mail'
import { fakeServer, type FakeServer } from './fake-server'

delete process.env.WAFFLES_SERVER
delete process.env.WAFFLES_AGENT

const GMAIL = 'AAAA1111-0000-4000-8000-000000000001'
const WORK = 'BBBB2222-0000-4000-8000-000000000002'
const ME = { address: 'me@gmail.com', name: 'Me Myself' }
const ME_WORK = { address: 'me@work.example', name: 'Me Myself' }
const ANA = { address: 'ana@friends.example', name: 'Ana Diaz' }
const SAM = { address: 'sam@work.example', name: 'Sam Lee' }
const PRIYA = { address: 'priya@work.example', name: 'Priya N' }
const DAY = 86400_000

async function until<T>(fn: () => T | Promise<T>, what = 'condition', ms = 5000): Promise<NonNullable<T>> {
  const end = Date.now() + ms
  for (;;) {
    let v: T | undefined
    try { v = await fn() } catch {}
    if (v) return v as NonNullable<T>
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await Bun.sleep(15)
  }
}

// What a mailbox holds, by thread. Returns the ROWIDs worth poking at later.
function seed(m: FakeMail) {
  m.account(GMAIL, 'gmail')
  m.account(WORK, 'ews')
  const now = Date.now()
  const ids: Record<string, number> = {}
  // Older sent mail, so each account's own address is known from what it sends.
  for (let i = 0; i < 3; i++) m.message({ account: GMAIL, mailbox: '[Gmail]/Sent Mail', from: ME, to: [{ address: `friend${i}@x.example` }], subject: `hello ${i}`, text: 'hi', date: now - (300 + i) * DAY, read: true, conv: `old${i}` })
  for (let i = 0; i < 3; i++) m.message({ account: WORK, mailbox: 'Sent Items', from: ME_WORK, to: [SAM], subject: `status ${i}`, text: 'status', date: now - (200 + i) * DAY, read: true, conv: `ws${i}` })

  // A personal conversation: Ana asks, the owner answers (the reply quotes her).
  ids.ana1 = m.message({ account: GMAIL, from: ANA, to: [ME], subject: 'Dinner Thursday?', text: 'Are you free Thursday for dinner?\n\n-- \nAna Diaz\nSent with love', date: now - 3 * DAY, read: true, conv: 'dinner', messageId: 'ana-1@friends.example' })
  ids.me1 = m.message({ account: GMAIL, mailbox: '[Gmail]/Sent Mail', from: ME, to: [ANA], subject: 'Re: Dinner Thursday?', text: 'Yes! 8pm?\n\nOn Mon, 14 Dec 2026 at 10:00, Ana Diaz <ana@friends.example> wrote:\n> Are you free Thursday for dinner?', date: now - 2 * DAY, read: true, conv: 'dinner' })
  ids.ana2 = m.message({ account: GMAIL, from: ANA, to: [ME], subject: 'Re: Dinner Thursday?', text: 'Perfect. See you there.\n\nSent from my iPhone', date: now - 1 * DAY, read: false, conv: 'dinner' })

  // Bulk: a newsletter, a receipt from a no-reply address, junk from a "person".
  m.message({ account: GMAIL, from: { address: 'writer@substack.com', name: 'A Newsletter' }, to: [ME], subject: 'Issue #12', html: '<p>Big news</p>', unsub: true, date: now - 2 * DAY, conv: 'news' })
  m.message({ account: GMAIL, from: { address: 'receipts@shop.example', name: 'Shop' }, to: [ME], subject: 'Your receipt', text: 'Total £12', date: now - 4 * DAY, conv: 'receipt' })
  m.message({ account: GMAIL, mailbox: '[Gmail]/Spam', from: { address: 'prince@scam.example', name: 'A Prince' }, to: [ME], subject: 'Urgent', text: 'money', date: now - 1 * DAY, conv: 'spam' })

  // Work: a three-way thread with an attachment, written in HTML with Gmail's quote mark.
  ids.sam1 = m.message({ account: WORK, mailbox: 'Inbox', from: SAM, to: [ME_WORK], cc: [PRIYA], subject: 'Q3 plan', html: '<div>Draft attached, thoughts?</div>', attachments: ['q3-plan.pdf'], date: now - 5 * DAY, read: true, conv: 'q3' })
  ids.me2 = m.message({ account: WORK, mailbox: 'Sent Items', from: ME_WORK, to: [SAM], cc: [PRIYA], subject: 'RE: Q3 plan', html: '<div>Looks good. One question on hiring.</div><div class="gmail_quote">On Tue Sam wrote:<blockquote>Draft attached, thoughts?</blockquote></div>', date: now - 4 * DAY, read: true, conv: 'q3' })
  // A cold email from a person, never answered, and archived.
  ids.cold = m.message({ account: WORK, mailbox: 'Inbox', from: { address: 'jo@agency.example', name: 'Jo Recruiter' }, to: [ME_WORK], subject: 'A role you might like', text: 'Hi, are you open to a chat?', date: now - 6 * DAY, read: true, conv: 'cold' })
  m.archive(ids.cold)
  // Not downloaded to this Mac: Mail's one-line summary stands in.
  m.message({ account: WORK, mailbox: 'Inbox', from: PRIYA, to: [ME_WORK], subject: 'Offsite dates', noFile: true, summary: 'How about the week of the 12th?', date: now - 7 * DAY, read: true, conv: 'offsite' })
  // Too old for the default year.
  m.message({ account: WORK, mailbox: 'Inbox', from: SAM, to: [ME_WORK], subject: 'Ancient', text: 'long ago', date: now - 500 * DAY, read: true, conv: 'ancient' })
  return ids
}

type Got = { batches: BridgeBatch[]; messages: BridgedMessage[]; chats: Map<string, { unread: number; archived?: boolean }> }
function collect(b: EmailBridge, take = () => true): Got {
  const got: Got = { batches: [], messages: [], chats: new Map() }
  b.onBatch((x) => {
    if (!take()) return false
    got.batches.push(x)
    got.messages.push(...x.messages)
    for (const c of x.chats || []) got.chats.set(c.id, c)
    return true
  })
  return got
}
const byChat = (ms: BridgedMessage[]) => {
  const out = new Map<string, BridgedMessage[]>()
  for (const m of ms) out.set(m.chat.title, [...(out.get(m.chat.title) || []), m])
  return out
}

describe('pieces', () => {
  test('mailbox urls: account, path, role', () => {
    expect(parseMailboxUrl(1, `imap://${GMAIL}/%5BGmail%5D/All%20Mail`)).toMatchObject({ account: GMAIL, path: ['[Gmail]', 'All Mail'], role: 'all' })
    expect(parseMailboxUrl(2, `ews://${WORK}/Sent%20Items`)).toMatchObject({ account: WORK, scheme: 'ews', role: 'sent' })
    expect(parseMailboxUrl(3, 'imap://someone@imap.example.com/INBOX')).toMatchObject({ account: 'imap.example.com', role: 'inbox' })
    expect(['Junk Email', 'Deleted Items', 'Drafts', 'Archive'].map(mailboxRole)).toEqual(['junk', 'trash', 'drafts', 'archive'])
  })
  test('where a message file lives', () => {
    expect(shard(512)).toBe('')
    expect(shard(5515)).toBe('5')
    expect(shard(92800)).toBe('2/9')
    expect(shard(258226)).toBe('8/5/2')
  })
})

describe('the bridge', () => {
  let home: string
  let mail: FakeMail
  let ids: Record<string, number>
  let b: EmailBridge
  let got: Got

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'waffles-mail-'))
    mail = fakeMail(join(home, 'V10'))
    ids = seed(mail)
    b = new EmailBridge({ home, dataDir: mail.dir, pollMs: 20, batch: 3, appRunning: () => true })
    got = collect(b)
  })
  afterAll(async () => { await b.stop(); mail.close(); rmSync(home, { recursive: true, force: true }) })

  test('never switches itself on', async () => {
    b.start()
    await Bun.sleep(80)
    expect(b.current()).toMatchObject({ network: 'email', status: 'unlinked', available: true, readOnly: true })
    expect(got.batches).toEqual([])
  })

  test('link: both accounts, each with its own address', async () => {
    const r = await b.link()
    expect(r.status).toBe('linked')
    const accts = r.accounts.map((a) => ({ id: a.id, kind: a.kind, address: a.address, on: a.on }))
    expect(accts).toContainEqual({ id: GMAIL, kind: 'gmail', address: 'me@gmail.com', on: true })
    expect(accts).toContainEqual({ id: WORK, kind: 'exchange', address: 'me@work.example', on: true })
    await until(() => !b.current().importing && b.current().imported, 'import to finish')
  })

  test('only conversations come in: newsletters, receipts, spam and the too-old stay out', () => {
    const titles = [...byChat(got.messages).keys()].sort()
    expect(titles).toContain('Dinner Thursday?')
    expect(titles).toContain('Q3 plan')
    expect(titles).toContain('A role you might like')
    expect(titles).toContain('Offsite dates')
    for (const t of ['Issue #12', 'Your receipt', 'Urgent', 'Ancient']) expect(titles).not.toContain(t)
    expect(got.messages.every((m) => m.history)).toBe(true)
  })

  test('a thread is a chat: a dm with one person, a group with more; the owner is fromMe', () => {
    const t = byChat(got.messages)
    const dinner = t.get('Dinner Thursday?')!
    expect(dinner.map((m) => [m.fromMe, m.text])).toEqual([
      [false, 'Are you free Thursday for dinner?'],
      [true, 'Yes! 8pm?'],
      [false, 'Perfect. See you there.'],
    ])
    expect(dinner[0].chat).toMatchObject({ kind: 'dm', account: 'me@gmail.com', members: [{ id: 'em:ana@friends.example', name: 'Ana Diaz', handle: 'ana@friends.example' }] })
    expect(dinner[0].sender).toEqual({ id: 'em:ana@friends.example', name: 'Ana Diaz', handle: 'ana@friends.example' })
    expect(new Set(dinner.map((m) => m.chat.id)).size).toBe(1)

    const q3 = t.get('Q3 plan')!
    expect(q3[0].chat).toMatchObject({ kind: 'group', account: 'me@work.example' })
    expect(q3[0].chat.members.map((p) => p.id).sort()).toEqual(['em:priya@work.example', 'em:sam@work.example'])
    expect(q3.map((m) => m.text)).toEqual(['Draft attached, thoughts?\n\n[Attached: q3-plan.pdf]', 'Looks good. One question on hiring.'])
    expect(t.get('Offsite dates')![0].text).toBe('How about the week of the 12th?')
  })

  test("Mail's unread and archived state rides along", () => {
    const chatId = (title: string) => got.messages.find((m) => m.chat.title === title)!.chat.id
    expect(got.chats.get(chatId('Dinner Thursday?'))).toMatchObject({ unread: 1, archived: false })
    expect(got.chats.get(chatId('A role you might like'))).toMatchObject({ unread: 0, archived: true })
    expect(got.chats.get(chatId('Q3 plan'))).toMatchObject({ unread: 0, archived: false })
  })

  test('new mail arrives as new; read in Mail is read here', async () => {
    got.messages.length = 0
    const dinner = byChat([...got.batches.flatMap((x) => x.messages)]).get('Dinner Thursday?')![0].chat.id
    mail.message({ account: GMAIL, from: ANA, to: [ME], subject: 'Re: Dinner Thursday?', text: 'Running 10 min late!', conv: 'dinner', read: false })
    const m = await until(() => got.messages.find((x) => x.text === 'Running 10 min late!'), 'new message')
    expect(m.history).toBeUndefined()
    expect(m.chat.id).toBe(dinner)
    expect(got.chats.get(dinner)?.unread).toBe(2)
    mail.read(ids.ana2)
    await until(() => got.chats.get(dinner)?.unread === 1, 'read state')
  })

  test('a new thread from a new person comes in; one more newsletter does not', async () => {
    got.messages.length = 0
    mail.message({ account: WORK, mailbox: 'Inbox', from: { address: 'lee@client.example', name: 'Lee' }, to: [ME_WORK], subject: 'Intro', text: 'Hello from Lee', conv: 'intro' })
    mail.message({ account: GMAIL, from: { address: 'writer@substack.com', name: 'A Newsletter' }, to: [ME], subject: 'Issue #13', text: 'more news', unsub: true, conv: 'news2' })
    await until(() => got.messages.find((x) => x.text === 'Hello from Lee'), 'intro')
    await Bun.sleep(100)
    expect(got.messages.find((x) => x.chat.title.startsWith('Issue'))).toBeUndefined()
  })

  test('answering a newsletter makes it a conversation: the whole thread comes in', async () => {
    got.messages.length = 0
    mail.message({ account: GMAIL, mailbox: '[Gmail]/Sent Mail', from: ME, to: [{ address: 'writer@substack.com' }], subject: 'Re: Issue #12', text: 'Loved this one.', conv: 'news' })
    const t = await until(() => { const x = byChat(got.messages).get('Issue #12'); return x && x.length === 2 ? x : null }, 'newsletter thread')
    expect(t.map((m) => [m.fromMe, m.history ?? false])).toEqual([[false, true], [true, false]])
  })

  test('an automated message in a conversation still comes in', async () => {
    got.messages.length = 0
    mail.message({ account: GMAIL, from: { address: 'noreply@calendar.example', name: 'Calendar' }, to: [ME], subject: 'Re: Dinner Thursday?', text: 'Ana accepted.', unsub: true, conv: 'dinner' })
    await until(() => got.messages.find((x) => x.text === 'Ana accepted.'), 'automated reply in a known thread')
  })

  test('archiving in Gmail archives here', async () => {
    const dinner = got.batches.flatMap((x) => x.messages).find((m) => m.chat.title === 'Dinner Thursday?')!.chat.id
    for (const id of [ids.ana1, ids.ana2]) mail.archive(id)
    // The new message from this test run is in the inbox too.
    for (const r of mail.db.query("SELECT m.ROWID id FROM messages m JOIN subjects s ON s.ROWID = m.subject WHERE s.subject = 'Dinner Thursday?'").all() as { id: number }[]) mail.archive(r.id)
    await until(() => got.chats.get(dinner)?.archived === true, 'archived')
  })

  test('read-only: the bridge has no way to send', async () => {
    expect((b as any).send).toBeUndefined()
  })
})

describe('accounts, restarts and ids', () => {
  test('only the work account when asked', async () => {
    const home = mkdtempSync(join(tmpdir(), 'waffles-mail-'))
    const mail = fakeMail(join(home, 'V10'))
    seed(mail)
    const b = new EmailBridge({ home, dataDir: mail.dir, pollMs: 20, appRunning: () => true })
    const got = collect(b)
    const r = await b.link({ accounts: ['me@work.example'] })
    expect(r.accounts.find((a) => a.id === GMAIL)?.on).toBe(false)
    await until(() => b.current().imported, 'import')
    const titles = new Set(got.messages.map((m) => m.chat.title))
    expect(titles.has('Q3 plan')).toBe(true)
    expect(titles.has('Dinner Thursday?')).toBe(false)
    await b.stop(); mail.close(); rmSync(home, { recursive: true, force: true })
  })

  test('an import stopped part-way carries on after a restart, with nothing twice; ids are the same in any home', async () => {
    const home = mkdtempSync(join(tmpdir(), 'waffles-mail-'))
    const mail = fakeMail(join(home, 'V10'))
    seed(mail)
    const seen: string[] = []
    let calls = 0
    const b1 = new EmailBridge({ home, dataDir: mail.dir, pollMs: 20, batch: 1, yieldMs: 30, appRunning: () => true })
    b1.onBatch((x) => { if (x.messages.length) calls++; seen.push(...x.messages.map((m) => m.id)); return true })
    await b1.link()
    await until(() => calls >= 2, 'two batches')
    await b1.stop()
    expect(b1.current().importing).toBeTruthy()
    const b2 = new EmailBridge({ home, dataDir: mail.dir, pollMs: 20, batch: 1, yieldMs: 1, appRunning: () => true })
    b2.onBatch((x) => { seen.push(...x.messages.map((m) => m.id)); return true })
    b2.start()
    await until(() => b2.current().imported, 'import to finish after restart')
    expect(new Set(seen).size).toBe(seen.length)
    await b2.stop()

    // Another home, same mail: the same ids.
    const other = mkdtempSync(join(tmpdir(), 'waffles-mail-'))
    const b3 = new EmailBridge({ home: other, dataDir: mail.dir, pollMs: 20, appRunning: () => true })
    const again: string[] = []
    b3.onBatch((x) => { again.push(...x.messages.map((m) => m.id)); return true })
    await b3.link()
    await until(() => b3.current().imported, 'second import')
    expect(new Set(again)).toEqual(new Set(seen))
    expect(again).toContain(`em:${new Bun.CryptoHasher('sha1').update('ana-1@friends.example').digest('hex').slice(0, 20)}`)
    await b3.stop(); mail.close()
    for (const d of [home, other]) rmSync(d, { recursive: true, force: true })
  })

  test('nobody to take it yet: nothing is read and nothing is skipped', async () => {
    const home = mkdtempSync(join(tmpdir(), 'waffles-mail-'))
    const mail = fakeMail(join(home, 'V10'))
    seed(mail)
    let open = false
    const b = new EmailBridge({ home, dataDir: mail.dir, pollMs: 20, appRunning: () => true })
    const got = collect(b, () => open)
    await b.link()
    await Bun.sleep(150)
    expect(got.messages).toEqual([])
    expect(b.current().waiting).toBeTruthy()
    open = true
    await until(() => b.current().imported, 'import once taken')
    expect(new Set(got.messages.map((m) => m.chat.title)).has('Dinner Thursday?')).toBe(true)
    await b.stop(); mail.close(); rmSync(home, { recursive: true, force: true })
  })

  test('older stores that count from 2001 read the same', async () => {
    const home = mkdtempSync(join(tmpdir(), 'waffles-mail-'))
    const mail = fakeMail(join(home, 'V10'), { cocoa: true })
    seed(mail)
    const b = new EmailBridge({ home, dataDir: mail.dir, pollMs: 20, appRunning: () => true })
    const got = collect(b)
    await b.link()
    await until(() => b.current().imported, 'import')
    const m = got.messages.find((x) => x.text === 'Perfect. See you there.')!
    expect(Math.abs(m.ts - (Date.now() - DAY))).toBeLessThan(5 * 60_000)
    await b.stop(); mail.close(); rmSync(home, { recursive: true, force: true })
  })

  test('no Mail here: a plain reason; closed Mail: a stall notice', async () => {
    const home = mkdtempSync(join(tmpdir(), 'waffles-mail-'))
    const none = new EmailBridge({ home, dataDir: join(home, 'nope') })
    await expect(none.link()).rejects.toMatchObject({ code: 'mail_not_set_up' })
    const mail = fakeMail(join(home, 'V10'))
    seed(mail)
    const b = new EmailBridge({ home: join(home, 'h2'), dataDir: mail.dir, pollMs: 20, appRunning: () => false })
    collect(b)
    await b.link()
    await until(() => b.current().stalled?.code === 'mail_app_closed', 'stall')
    await b.stop(); mail.close(); rmSync(home, { recursive: true, force: true })
  })

  test('on a Mac, a node that is not the app reads nothing and says why', async () => {
    const home = mkdtempSync(join(tmpdir(), 'waffles-mail-'))
    const mail = fakeMail(join(home, 'V10'))
    seed(mail)
    const b = createBridges({ home, whatsapp: false, email: { dataDir: mail.dir, blocked: { code: 'wa_needs_app', message: 'x' } } }).get('email')!
    expect(b.current?.()).toMatchObject({ available: false })
    await expect(b.link()).rejects.toMatchObject({ code: 'mail_needs_app' })
    mail.close(); rmSync(home, { recursive: true, force: true })
  })

  test('createBridges: email only when asked for', () => {
    const home = mkdtempSync(join(tmpdir(), 'waffles-mail-'))
    expect(createBridges({ home, whatsapp: false }).has('email')).toBe(false)
    expect(createBridges({ home, whatsapp: false, email: { dataDir: join(home, 'x') } }).get('email')?.network).toBe('email')
    rmSync(home, { recursive: true, force: true })
  })
})

describe('through the node', () => {
  let fake: FakeServer
  let mail: FakeMail
  let home: string
  let node: WafflesNode
  const rpc = (m: string, p: Record<string, unknown> = {}) => node.call(m, p) as Promise<any>

  beforeAll(async () => {
    fake = fakeServer()
    home = mkdtempSync(join(tmpdir(), 'waffles-mail-node-'))
    mail = fakeMail(join(home, 'V10'))
    seed(mail)
    saveConfig(home, { server: fake.url, deviceName: 'alice-mac' })
    fake.expectLogin({ id: 'u_alice', name: 'Alice' })
    await login({ home, openUrl: () => {}, say: () => {}, intervalMs: 5 })
    node = await startNode({ home, readingMs: 50, bridges: { whatsapp: false, email: { dataDir: mail.dir, pollMs: 20, appRunning: () => true } } })
    await until(() => node.connected, 'node to connect')
  })
  afterAll(async () => {
    await node?.stop().catch(() => {})
    fake.stop()
    mail.close()
  })

  test('link, then the inbox has email threads: subject, who, which address', async () => {
    expect((await rpc('state')).bridges.email).toMatchObject({ name: 'Email', status: 'unlinked' })
    const r = await rpc('bridge', { op: 'link', network: 'email' })
    expect(r).toMatchObject({ network: 'email', status: 'linked' })
    await until(async () => (await rpc('bridge', { op: 'status', network: 'email' })).imported, 'import')
    const inbox = await rpc('inbox', { network: 'email' })
    const dinner = inbox.chats.find((c: any) => c.title === 'Dinner Thursday?')
    expect(dinner).toMatchObject({ transport: 'email', kind: 'dm', with: ['Ana Diaz'], account: 'me@gmail.com', unread: 1, sees: true })
    expect(dinner.last).toMatchObject({ from: 'Ana Diaz', text: 'Perfect. See you there.' })
    // Archived in Mail: out of the inbox unless asked for.
    expect(inbox.chats.find((c: any) => c.title === 'A role you might like')).toBeUndefined()
    expect(inbox.archivedHidden).toBeGreaterThan(0)
    // Find a thread by the person in it.
    const byPerson = await rpc('inbox', { query: 'priya' })
    expect(byPerson.chats.map((c: any) => c.title).sort()).toEqual(['Offsite dates', 'Q3 plan'])
    const status = await rpc('bridge', { op: 'status', network: 'email' })
    expect(status.here.chats).toBeGreaterThanOrEqual(4)
  })

  test('read: clean words, the account, and no way to send', async () => {
    const inbox = await rpc('inbox', { network: 'email' })
    const q3 = inbox.chats.find((c: any) => c.title === 'Q3 plan')
    const r = await rpc('read', { chat: q3.chat })
    expect(r.chat).toMatchObject({ transport: 'email', account: 'me@work.example' })
    expect(r.messages.map((m: any) => m.text)).toEqual(['Draft attached, thoughts?\n\n[Attached: q3-plan.pdf]', 'Looks good. One question on hiring.'])
    expect(r.messages[1].from).toContain('(you)')
    const err = await rpc('send', { chat: q3.chat, text: 'hi' }).catch((e) => e)
    expect(err).toMatchObject({ code: 'email_read_only' })
  })

  test('switching email off removes it from this Mac', async () => {
    await rpc('bridge', { op: 'unlink', network: 'email' })
    expect((await rpc('inbox', { network: 'email', archived: true })).chats).toEqual([])
    expect((await rpc('bridge', { op: 'status', network: 'email' })).here).toEqual({ chats: 0, messages: 0 })
    expect(await rpc('user', { id: 'em:ana@friends.example' })).toBeNull()
  })
})

// A second app, kept in memory: the reader contract is all the bridge needs.
type Mem = { id: string; thread: string; account: string; ts: number; from: { address: string; name: string }; to: string[]; subject: string; text: string; messageId: string; read?: boolean }
function memoryReader(items: Mem[], own: string): MailReader & { items: Mem[] } {
  const row = (m: Mem): MailRow => ({ id: m.id, thread: m.thread, account: m.account, ts: m.ts, read: !!m.read, sender: m.from.address, senderName: m.from.name, subject: m.subject, unsub: false, list: false, auto: false })
  const byId = (id: string) => items.find((m) => m.id === id)!
  const session = (): MailSession => ({
    close() {},
    accounts: () => [{ id: 'mem:acct', address: own, addresses: [own], kind: 'gmail', messages: items.length }],
    own: () => ({ all: new Set([own]), byAccount: new Map([['mem:acct', [own]]]) }),
    top: () => items.length,
    behind: (c) => items.length < Number(c),
    after: (c, limit) => { const rows = items.slice(Number(c), Number(c) + limit).map(row); return { rows, next: Number(c) + rows.length } },
    window: (since, upTo) => items.slice(0, Number(upTo)).filter((m) => since === null || m.ts >= since).map(row),
    thread: (t, since, limit) => { const rs = items.filter((m) => m.thread === t && (since === null || m.ts >= since)).sort((a, b) => a.ts - b.ts).map(row); return limit ? rs.slice(-limit) : rs },
    first: (t) => { const m = items.filter((x) => x.thread === t).sort((a, b) => a.ts - b.ts)[0]; return m ? row(m) : null },
    recentThreads: (since) => [...new Set(items.filter((m) => m.ts >= since).map((m) => m.thread))],
    states: (ts) => new Map(ts.map((t) => [t, { unread: items.filter((m) => m.thread === t && !m.read && m.from.address !== own).length, archived: false }])),
    recipients: (rs) => new Map(rs.map((r) => [r.id, byId(r.id).to.map((address) => ({ address, name: '', type: 'to' as const }))])),
    attachments: () => new Map(),
    content: (r) => ({ messageId: byId(r.id).messageId, text: byId(r.id).text, attachments: [], bulk: null }),
  })
  return { id: 'memory', name: 'Memory Mail', closedMessage: 'closed', items, available: () => true, stamp: () => String(items.length), appRunning: () => true, open: session }
}

describe('readers', () => {
  test('two apps: one bridge, accounts from both, the same mail is one chat', async () => {
    const home = mkdtempSync(join(tmpdir(), 'waffles-mail-'))
    const mail = fakeMail(join(home, 'V10'))
    seed(mail)
    const now = Date.now()
    const mem = memoryReader([
      // The same Ana email as in Apple Mail (same Message-ID), seen by another app.
      { id: 'm1', thread: 'x1', account: 'mem:acct', ts: now - 3 * DAY, from: ANA, to: ['me@gmail.com'], subject: 'Dinner Thursday?', text: 'Are you free Thursday for dinner?', messageId: 'ana-1@friends.example', read: true },
      { id: 'm2', thread: 'x2', account: 'mem:acct', ts: now - DAY, from: { address: 'kim@studio.example', name: 'Kim' }, to: ['me@gmail.com'], subject: 'Mockups', text: 'New mockups are up.', messageId: 'kim-1@studio.example' },
    ], 'me@gmail.com')
    const b = new EmailBridge({ home, pollMs: 20, readers: [new AppleMailReader({ dataDir: mail.dir, appRunning: () => true }), mem] })
    const got = collect(b)
    const r = await b.link()
    expect(r.accounts.map((a) => a.id)).toContain('mem:acct')
    expect(r.accounts.map((a) => a.id)).toContain(GMAIL)
    await until(() => b.current().imported, 'both imports')
    const dinner = new Set(got.messages.filter((m) => m.chat.title === 'Dinner Thursday?').map((m) => m.chat.id))
    expect(dinner.size).toBe(1)
    expect(got.messages.filter((m) => m.text === 'Are you free Thursday for dinner?').map((m) => m.id).length).toBeGreaterThanOrEqual(1)
    expect(new Set(got.messages.filter((m) => m.text === 'Are you free Thursday for dinner?').map((m) => m.id)).size).toBe(1)
    expect(got.messages.find((m) => m.chat.title === 'Mockups')?.sender?.name).toBe('Kim')
    // New mail in the second app follows too.
    mem.items.push({ id: 'm3', thread: 'x2', account: 'mem:acct', ts: Date.now(), from: { address: 'kim@studio.example', name: 'Kim' }, to: ['me@gmail.com'], subject: 'Re: Mockups', text: 'One more.', messageId: 'kim-2@studio.example' })
    const m = await until(() => got.messages.find((x) => x.text === 'One more.'), 'new mail from the second app')
    expect(m.history).toBeUndefined()
    await b.stop(); mail.close(); rmSync(home, { recursive: true, force: true })
  })
})
