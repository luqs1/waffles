// A real-sized account: hundreds of chats, thousands of WhatsApp people, tens
// of thousands of messages (test/big-wa.ts). The import has to stay out of
// the node's way, and what the tools hand an agent has to stay a size an
// agent can take: the first outside install got 149,000 characters from
// waffles_inbox and 420,000 from waffles_contacts.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { login } from '../src/login'
import { startNode, type WafflesNode } from '../src/node'
import { saveConfig } from '../src/paths'
import { forModel, ok } from '../src/mcp'
import { bigWhatsApp } from './big-wa'
import { fakeServer, type FakeServer } from './fake-server'

delete process.env.WAFFLES_SERVER
delete process.env.WAFFLES_AGENT
delete process.env.WAFFLES_WA_MODE

const ME = '440000000000@s.whatsapp.net'
const size = (v: unknown) => JSON.stringify(v).length
// What an MCP client will take in one answer, with room to spare.
const AGENT_MAX = 20_000

async function until<T>(fn: () => T | Promise<T>, what = 'condition', ms = 20_000): Promise<NonNullable<T>> {
  const end = Date.now() + ms
  for (;;) {
    let v: T | undefined
    try { v = await fn() } catch {}
    if (v) return v as NonNullable<T>
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await Bun.sleep(10)
  }
}

describe('a big account', () => {
  let fake: FakeServer
  let wa: ReturnType<typeof bigWhatsApp>
  let node: WafflesNode
  let home: string
  const logs: string[] = []
  let maxLag = 0
  let slowestRpc = 0
  let sawBusy = ''
  const rpc = (m: string, p: Record<string, unknown> = {}) => node.call(m, p) as Promise<any>

  beforeAll(async () => {
    fake = fakeServer()
    home = mkdtempSync(join(tmpdir(), 'waffles-big-'))
    wa = bigWhatsApp(join(home, 'wa'), { messages: 30_000, chats: 300, people: 1200 })
    saveConfig(home, { server: fake.url, deviceName: 'big-mac' })
    fake.expectLogin({ id: 'u_me', name: 'Me' })
    await login({ home, openUrl: () => {}, say: () => {}, intervalMs: 5 })
    // Is the node still answering while it imports? The longest the event loop
    // went without a turn, and the slowest `status` call, are measured throughout.
    let last = performance.now()
    const lag = setInterval(() => { const n = performance.now(); maxLag = Math.max(maxLag, n - last - 10); last = n }, 10)
    node = await startNode({ home, log: (...a) => logs.push(a.join(' ')), bridges: { whatsapp: { mode: 'local', local: { dataDir: wa.dir, account: { jid: ME, name: 'Me' }, pollMs: 25, historyDays: 0 } } } })
    const probe = setInterval(async () => {
      const t = performance.now()
      const s = await rpc('status').catch(() => null)
      slowestRpc = Math.max(slowestRpc, performance.now() - t)
      if (s?.busy) sawBusy = s.busy
    }, 15)
    await until(() => node.bridges.get('whatsapp')!.current!().imported, 'the import')
    maxLag = Math.max(maxLag, performance.now() - last - 10)
    clearInterval(lag); clearInterval(probe)
    await Bun.sleep(150) // the unread counts follow the last batch
  }, 60_000)
  afterAll(async () => {
    await node?.stop().catch(() => {})
    fake.stop()
    wa.close()
  })

  test('everything is in, and the node kept answering while it came', async () => {
    const here = node.store.countsFor('wa:')
    // Text and photos; the system lines stay out.
    const expected = (wa.db.query('SELECT COUNT(*) n FROM ZWAMESSAGE WHERE ZMESSAGETYPE IN (0, 7, 1)').get() as { n: number }).n
    expect(here.messages).toBe(expected)
    expect(here.chats).toBe(wa.chats)
    expect(maxLag).toBeLessThan(1500) // it was 8.5 seconds for 100,000 messages before batching
    expect(slowestRpc).toBeLessThan(1500)
    expect(sawBusy).toMatch(/importing WhatsApp history \(\d+\/\d+\)/)
    expect(logs.some((l) => /first import done: \d+ messages from \d+ chats/.test(l))).toBe(true)
    // One "reload" a batch for sidebars, not an event a message.
    expect(node.store.seq()).toBeLessThan(1000)
    expect((await rpc('status')).busy).toBeNull()
  })

  test('imported history is not unread: the counts are WhatsApp\'s own', async () => {
    const theirs = (wa.db.query('SELECT SUM(ZUNREADCOUNT) n, SUM(ZUNREADCOUNT > 0) c FROM ZWACHATSESSION').get() as { n: number; c: number })
    const st = await rpc('state', { lite: true })
    const mine = st.chats.reduce((a: number, c: any) => a + (c.unread.u_me || 0), 0)
    expect(mine).toBe(theirs.n)
    expect((await rpc('inbox')).unread).toEqual({ chats: theirs.c, messages: theirs.n })
  })

  test('the inbox: thirty recent chats, a way to the rest, and filters', async () => {
    const first = await rpc('inbox')
    expect(first.chats.length).toBe(30)
    expect(first.total).toBe(wa.chats)
    expect(first.more).toBe(wa.chats - 30)
    expect(first.note).toContain('cursor')
    expect(size(first)).toBeLessThan(AGENT_MAX)
    // Most recent first.
    const ts = first.chats.map((c: any) => c.last.ts)
    expect([...ts].sort((a, b) => b - a)).toEqual(ts)
    // Page to the end: every chat once.
    const seen = new Set<string>(first.chats.map((c: any) => c.chat))
    let page = first
    let pages = 1
    while (page.next) {
      page = await rpc('inbox', { cursor: page.next, limit: 100 })
      expect(size(page)).toBeLessThan(AGENT_MAX * 3) // a hundred at a time was asked for
      for (const c of page.chats) { expect(seen.has(c.chat)).toBe(false); seen.add(c.chat) }
      pages++
    }
    expect(seen.size).toBe(wa.chats)
    expect(pages).toBeGreaterThan(2)

    const unread = await rpc('inbox', { unread_only: true, limit: 100 })
    expect(unread.chats.length).toBeGreaterThan(0)
    expect(unread.chats.every((c: any) => c.unread > 0)).toBe(true)
    expect(unread.total).toBe(first.unread.chats)

    const named = await rpc('inbox', { query: 'group 1' })
    expect(named.chats.length).toBeGreaterThan(0)
    expect(named.chats.every((c: any) => /group 1/i.test(c.title))).toBe(true)

    expect((await rpc('inbox', { network: 'waffles' })).chats).toEqual([])
    expect((await rpc('inbox', { network: 'whatsapp', limit: 5 })).chats.length).toBe(5)

    const cut = ts[9]
    const since = await rpc('inbox', { since: new Date(cut).toISOString(), limit: 100 })
    expect(since.chats.length).toBe(10)

    // Archived in WhatsApp: out of the way here too, unless asked for or searched.
    const id = first.chats[0].chat as string
    wa.archive(id.slice(3))
    await until(async () => (await rpc('inbox')).archivedHidden === 1, 'the archive flag')
    const after = await rpc('inbox')
    expect(after.chats.some((c: any) => c.chat === id)).toBe(false)
    expect((await rpc('inbox', { archived: true })).chats[0]).toMatchObject({ chat: id, archived: true })
    wa.archive(id.slice(3), false)
    await until(async () => !(await rpc('inbox')).archivedHidden, 'unarchived')
  })

  test('contacts: Waffles people by default; WhatsApp people looked up by name, fifty at a time', async () => {
    const mine = await rpc('contacts', { summary: true })
    expect(mine.items).toEqual([])
    expect(mine.whatsapp).toBeGreaterThan(500)
    expect(mine.note).toContain('whatsapp')
    expect(size(mine)).toBeLessThan(1000)
    // The sidebar's call: a plain list, and only people on Waffles.
    expect(await rpc('contacts')).toEqual([])

    const everyone = await rpc('contacts', { summary: true, network: 'whatsapp' })
    expect(everyone.items.length).toBe(50)
    expect(everyone.total).toBe(mine.whatsapp)
    expect(everyone.more).toBe(mine.whatsapp - 50)
    expect(size(everyone)).toBeLessThan(AGENT_MAX)
    const next = await rpc('contacts', { summary: true, network: 'whatsapp', cursor: everyone.next })
    expect(next.items[0].id).not.toBe(everyone.items[0].id)

    const found = await rpc('contacts', { summary: true, network: 'whatsapp', query: 'person 12' })
    expect(found.items.length).toBeGreaterThan(0)
    expect(found.items.every((c: any) => /person 12/i.test(c.name) && c.network === 'whatsapp')).toBe(true)
    expect(found.items[0]).toHaveProperty('handle')
    expect((await rpc('user', { id: found.items[0].id })).name).toBe(found.items[0].name)
  })

  test('reading a busy group: a page of messages, older ones on request, members as a count and a few names', async () => {
    // The chat with the most messages that is a group.
    const busiest = node.store.db.query("select chat_id id, count(*) n from messages where chat_id like '%@g.us' group by 1 order by 2 desc limit 1").get() as { id: string; n: number }
    const chat = node.store.chat(busiest.id)!
    expect(chat.members.length).toBeGreaterThan(12)
    const r = await rpc('read', { chat: busiest.id })
    expect(r.messages.length).toBe(30)
    expect(r.chat.members.length).toBe(12)
    expect(r.chat.memberCount).toBe(chat.members.length)
    expect(r.more).toBe(true)
    expect(size(r)).toBeLessThan(AGENT_MAX)
    // Whoever spoke in these messages is among the names shown.
    const speakers = new Set(r.messages.map((m: any) => m.from.replace(' (you)', '')))
    for (const name of [...speakers].slice(0, 5)) expect(r.chat.members).toContain(name)
    const older = await rpc('read', { chat: busiest.id, before: r.before })
    expect(older.messages.length).toBe(30)
    expect(older.messages.at(-1).ts).toBeLessThan(r.messages[0].ts)
    const ids = new Set(r.messages.map((m: any) => m.id))
    expect(older.messages.some((m: any) => ids.has(m.id))).toBe(false)
    // Even the most asked for stays a size an agent can take.
    expect(size(await rpc('read', { chat: busiest.id, limit: 200 }))).toBeLessThan(AGENT_MAX * 2)
  })

  test('MCP answers for the model carry the JSON once, not twice (no structuredContent)', async () => {
    const busiest = node.store.db.query("select chat_id id, count(*) n from messages where chat_id like '%@g.us' group by 1 order by 2 desc limit 1").get() as { id: string }
    const rows: Record<string, { before: number; after: number; textOnly: number }> = {}
    for (const [name, r] of [['waffles_inbox', await rpc('inbox')], ['waffles_read', await rpc('read', { chat: busiest.id })]] as const) {
      const both = ok(r), once = forModel(r)
      expect('structuredContent' in once).toBe(false)
      expect(once.content).toEqual(both.content) // the same text either way
      // On the wire, and what claude.ai / ChatGPT showed the model (both halves) before.
      rows[name] = { before: size(both), after: size(once), textOnly: both.content[0].text.length }
      expect(rows[name].after).toBeLessThan(rows[name].before * 0.55)
    }
    console.log('MCP answer sizes on the big fixture (characters):', JSON.stringify(rows))
  })

  test('very long messages are cut to fit, and say so', async () => {
    const id = node.store.chats()[0].id
    const jid = id.slice(3)
    const now = Date.now()
    for (let i = 0; i < 6; i++) wa.message(jid, `${i} ${'long '.repeat(2000)}`, { ts: now + i })
    await until(async () => (await rpc('read', { chat: id, limit: 1 })).messages[0]?.text.startsWith('5 '), 'the long messages')
    const r = await rpc('read', { chat: id, limit: 30 })
    expect(size(r)).toBeLessThan(AGENT_MAX)
    expect(r.messages.length).toBeLessThan(6) // the newest that fit…
    expect(r.messages.at(-1).text).toMatch(/^5 .*\[cut: \d+ characters in all\]$/s)
    expect(r.more).toBe(true) // …and the rest a page away
  })

  test('the sidebar\'s first load is light, and a chat\'s messages come when it is opened', async () => {
    const full = size(await rpc('state'))
    const lite = await rpc('state', { lite: true })
    expect(lite.chats.length).toBe(wa.chats)
    expect(size(lite)).toBeLessThan(full / 5)
    expect(size(lite)).toBeLessThan(700_000)
    // Recent chats come with their messages; the rest with the last one, for the list.
    const counts = lite.chats.map((c: any) => lite.messages[c.id].length)
    expect(Math.max(...counts.slice(0, 20))).toBe(30)
    expect(Math.max(...counts.slice(20))).toBe(1)
    const far = lite.chats[100]
    expect(lite.partial[far.id]).toBe(true)
    // Everyone the list draws is there: the other person of a chat, the last sender.
    for (const c of lite.chats.slice(0, 60)) for (const m of lite.messages[c.id]) expect(lite.users[m.from]).toBeDefined()
    // Big groups carry a few members and a count.
    const big = lite.chats.find((c: any) => c.memberCount)
    expect(big.members.length).toBe(6)
    expect(big.memberCount).toBeGreaterThan(6)

    const opened = await rpc('messages', { chat: far.id })
    expect(opened.messages.length).toBe(Math.min(100, node.store.countMessages(far.id)))
    for (const m of opened.messages) expect(opened.users[m.from]).toBeDefined()
    const busiest = node.store.db.query('select chat_id id from messages group by 1 order by count(*) desc limit 1').get() as { id: string }
    const page = await rpc('messages', { chat: busiest.id })
    expect(page.more).toBe(true)
    const before = await rpc('messages', { chat: busiest.id, before: page.messages[0].id })
    expect(before.messages.at(-1).ts).toBeLessThan(page.messages[0].ts)
  })
})
