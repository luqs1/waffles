// Searching what people said (waffles_search): the query, the index in node.db,
// and a node, where only the chats the agent may see are searched.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { login } from '../src/login'
import { startNode, type WafflesNode } from '../src/node'
import { saveConfig } from '../src/paths'
import { parseQuery, searchable, snippet, spanOf, splitWords } from '../src/search'
import { openStore, type Store } from '../src/store'
import { fakeServer, type FakeServer } from './fake-server'
import { fakeWhatsApp, type FakeWhatsApp } from './fake-wa-local'

describe('reading a query', () => {
  test('words, phrases and filters, as in Discord and WhatsApp', () => {
    const q = parseQuery('Holiday "running late" from:Sam in:"Family chat" has:photos mentions:@Mum network:WhatsApp 10:30 https://x.example')
    expect(q).toMatchObject({ words: ['holiday', 'running late', '10:30', 'https://x.example'], from: ['Sam'], chats: ['Family chat'], has: [['photo']], mentions: ['Mum'], network: 'whatsapp', unknown: [] })
    expect(parseQuery('has:media has:embed has:pinned').has).toEqual([['photo', 'video', 'sticker'], ['link']])
    expect(parseQuery('has:pinned').unknown).toEqual(['has:pinned'])
  })

  test('on: and during: are a day, a month or a year', () => {
    expect(spanOf('2026-05-01')).toEqual([Date.UTC(2026, 4, 1), Date.UTC(2026, 4, 2)])
    expect(spanOf('2026-12')).toEqual([Date.UTC(2026, 11, 1), Date.UTC(2027, 0, 1)])
    expect(spanOf('2026')).toEqual([Date.UTC(2026, 0, 1), Date.UTC(2027, 0, 1)])
    expect(spanOf('soon')).toBeNull()
    expect(parseQuery('during:2026-05')).toMatchObject({ after: Date.UTC(2026, 4, 1), before: Date.UTC(2026, 5, 1) })
  })

  test('text is searchable without accents or case, in every script', () => {
    expect(searchable('Καλημέρα, τι κάνεις;')).toBe('καλημερα, τι κανεισ;')
    expect(searchable('مَرْحَبًا')).toBe('مرحبا')
    expect(searchable('Café NOËL')).toBe('cafe noel')
    expect(searchable('北京')).toBe('北京')
  })

  test('three characters or more go to the index; shorter ones to the text', () => {
    expect(splitWords(['holiday', 'ok', '👍', 'say "hi"'])).toEqual({ match: '"holiday" "say ""hi"""', short: ['ok', '👍'] })
    expect(splitWords(['ok']).match).toBeNull()
  })

  test('a snippet is around the match, found without accents', () => {
    const long = `${'blah '.repeat(100)}we land in Αθήνα at noon ${'blah '.repeat(100)}`
    const s = snippet(long, ['αθηνα'], 60)
    expect(s).toContain('Αθήνα')
    expect(s.startsWith('…') && s.endsWith('…')).toBe(true)
    expect(snippet('short', ['x'])).toBe('short')
  })
})

describe('the index in node.db', () => {
  let home: string
  let store: Store
  const day = (d: number) => Date.UTC(2026, 4, d)
  const put = (id: string, chatId: string, text: string, o: Record<string, unknown> = {}) => store.putMessage({ id, chatId, from: 'wa:sam', text, ts: day(1), ...o })
  const find = (o: Partial<Parameters<Store['searchMessages']>[0]> & { words?: string[] }) => {
    const { match, short } = splitWords(o.words || [])
    return store.searchMessages({ chats: ['wa:a', 'wa:b'], match, contains: short, limit: 50, ...o }).map((r) => r.message.id)
  }
  beforeAll(() => {
    home = mkdtempSync(join(tmpdir(), 'waffles-search-'))
    store = openStore(home)
    put('en', 'wa:a', 'Booked the HOLIDAY to Dubai', { ts: day(3) })
    put('el', 'wa:a', 'Καλημέρα! Πάμε Αθήνα;', { ts: day(4) })
    put('ar', 'wa:a', 'عطلة سعيدة في دبي', { ts: day(5) })
    put('zh', 'wa:b', '我们下次去北京度假', { ts: day(6) })
    put('emoji', 'wa:b', 'see you 👍', { ts: day(7), from: 'wa:mum' })
    put('photo', 'wa:b', '[Photo] the beach', { ts: day(8) })
    put('file', 'wa:b', 'notes', { ts: day(9), attachment: { type: 'file', title: 'itinerary.pdf' } })
    put('link', 'wa:b', 'look https://example.com/flights', { ts: day(10) })
    put('mention', 'wa:b', '@Mum are you coming?', { ts: day(11) })
    put('agent', 'wa:a', 'holiday notes for the agent', { ts: day(12), author: 'agent' })
    put('other', 'wa:c', 'holiday elsewhere', { ts: day(13) })
  })
  afterAll(() => { store.close(); rmSync(home, { recursive: true, force: true }) })

  test('English, Greek without accents, Arabic, part of a Chinese word, and an emoji', () => {
    expect(find({ words: ['holiday'] })).toEqual(['en'])
    expect(find({ words: [searchable('καλημερα')] })).toEqual(['el'])
    expect(find({ words: [searchable('ΑΘΗΝΑ')] })).toEqual(['el'])
    expect(find({ words: ['عطلة'] })).toEqual(['ar'])
    expect(find({ words: ['北京度'] })).toEqual(['zh'])
    expect(find({ words: ['👍'] })).toEqual(['emoji'])
    expect(find({ words: ['holiday', 'dubai'] })).toEqual(['en'])
    expect(find({ words: ['holiday', 'paris'] })).toEqual([])
  })

  test('has:, from:, mentions: and time', () => {
    expect(find({ has: [['photo']] })).toEqual(['photo'])
    expect(find({ has: [['file']] })).toEqual(['file'])
    expect(find({ words: ['itinerary'] })).toEqual(['file']) // a file's name is searchable
    expect(find({ has: [['link']] })).toEqual(['link'])
    expect(find({ has: [['photo', 'video']], words: ['beach'] })).toEqual(['photo'])
    expect(find({ from: ['wa:mum'] })).toEqual(['emoji'])
    expect(find({ mentions: ['mum'] })).toEqual(['mention'])
    expect(find({ words: ['you'], after: day(7), before: { ts: day(12), row: 0 } })).toEqual(['mention', 'emoji'])
  })

  test('never the agent stream, nor a chat not asked for', () => {
    expect(find({ words: ['notes'] })).toEqual(['file'])
    expect(find({ words: ['elsewhere'] })).toEqual([])
  })

  test('newest first, a page at a time', () => {
    const all = store.searchMessages({ chats: ['wa:a', 'wa:b'], contains: [' '], limit: 3 }) // every message with a space: not the Chinese one
    expect(all.map((r) => r.message.id)).toEqual(['mention', 'link', 'photo'])
    const next = store.searchMessages({ chats: ['wa:a', 'wa:b'], contains: [' '], limit: 3, before: { ts: all[2].message.ts, row: all[2].row } })
    expect(next.map((r) => r.message.id)).toEqual(['emoji', 'ar', 'el'])
  })

  test('oldest first, and honest counts: in all, by month and by chat', () => {
    const first = store.searchMessages({ chats: ['wa:a', 'wa:b'], contains: [' '], limit: 2, oldest: true })
    expect(first.map((r) => r.message.id)).toEqual(['en', 'el'])
    const then = store.searchMessages({ chats: ['wa:a', 'wa:b'], contains: [' '], limit: 2, oldest: true, before: { ts: first[1].message.ts, row: first[1].row } })
    expect(then.map((r) => r.message.id)).toEqual(['ar', 'emoji'])
    expect(store.searchMessages({ chats: ['wa:a', 'wa:b'], contains: [' '], limit: 9, until: day(5) }).map((r) => r.message.id)).toEqual(['el', 'en'])
    expect(store.searchCounts({ chats: ['wa:a', 'wa:b'], contains: [' '] })).toEqual({ total: 7, capped: false, months: [['2026-05', 7]], chats: [['wa:b', 4], ['wa:a', 3]] }) // 'notes' has no space
    expect(store.searchCounts({ chats: ['wa:a', 'wa:b'], contains: [' '] }, 3)).toMatchObject({ total: 3, capped: true })
  })

  test('an edit is searched as it is now; deleted and forgotten messages leave the index', () => {
    put('edit', 'wa:a', 'meet at the station')
    expect(find({ words: ['station'] })).toEqual(['edit'])
    put('edit', 'wa:a', 'meet at the airport')
    expect(find({ words: ['station'] })).toEqual([])
    expect(find({ words: ['airport'] })).toEqual(['edit'])
    put('edit', 'wa:a', '', { deleted: true })
    expect(find({ words: ['airport'] })).toEqual([])
    store.forgetChat('wa:b')
    expect(find({ words: ['北京度'] })).toEqual([])
    expect(store.db.query('select count(*) n from message_words').get()).toEqual({ n: 4 }) // en, el, ar, and wa:c's
  })

  test('words written a few at a time: never missed by a search, never left for a message that went', () => {
    put('soon', 'wa:a', 'written just now')
    expect(find({ words: ['just now'] })).toEqual(['soon']) // a search puts in what is waiting first
    put('brief', 'wa:d', 'here and gone')
    store.forgetChat('wa:d') // before its words went in
    expect(store.searchMessages({ chats: ['wa:d'], match: '"gone"', limit: 5 })).toEqual([])
    expect(store.db.query("select count(*) n from message_words where message_words match '\"gone\"'").get()).toEqual({ n: 0 })
  })

  test('messages a crash left without words get them when the store opens', () => {
    const h = mkdtempSync(join(tmpdir(), 'waffles-search-crash-'))
    try {
      const s = openStore(h)
      s.db.run("insert into messages (id, chat_id, ts, json) values ('lost', 'wa:a', 1, ?)", [JSON.stringify({ id: 'lost', chatId: 'wa:a', from: 'wa:sam', text: 'written as it crashed', ts: 1 })])
      s.db.close()
      const again = openStore(h)
      expect(again.searchMessages({ chats: ['wa:a'], match: '"crashed"', limit: 5 }).map((r) => r.message.id)).toEqual(['lost'])
      again.close()
    } finally { rmSync(h, { recursive: true, force: true }) }
  })

  test('a store from before search is indexed once when it opens', () => {
    const h = mkdtempSync(join(tmpdir(), 'waffles-search-old-'))
    try {
      const s = openStore(h)
      s.putMessage({ id: 'old', chatId: 'wa:a', from: 'wa:sam', text: 'from before search', ts: day(1) })
      s.db.run("insert into message_words (message_words) values ('delete-all')") // as if it had no index
      s.db.run("delete from kv where key = 'search_words'")
      s.close()
      const again = openStore(h)
      expect(again.searchMessages({ chats: ['wa:a'], match: '"before"', limit: 5 }).map((r) => r.message.id)).toEqual(['old'])
      again.close()
    } finally { rmSync(h, { recursive: true, force: true }) }
  })
})

describe('waffles_search in a node', () => {
  const ME = '447700900000@s.whatsapp.net'
  const MUM = '447700900111@s.whatsapp.net'
  const SAM = '447700900222@s.whatsapp.net'
  const WORK = '447700900333@s.whatsapp.net'
  let fake: FakeServer, home: string, node: WafflesNode, wa: FakeWhatsApp
  const ask = (p: Record<string, unknown>) => node.call('search', p, { person: false }) as Promise<any>
  beforeAll(async () => {
    fake = fakeServer()
    home = mkdtempSync(join(tmpdir(), 'waffles-search-node-'))
    wa = fakeWhatsApp(join(home, 'wa'))
    wa.chat(MUM, 'Mum')
    wa.chat(SAM, 'Sam')
    wa.chat(WORK, 'Work')
    const t = Date.UTC(2026, 4, 1)
    wa.message(MUM, 'Are we still going on holiday to Crete?', { ts: t })
    wa.message(MUM, 'Yes, flights are booked', { ts: t + 60_000, fromMe: true })
    wa.message(SAM, 'Holiday photos!', { ts: t + 120_000 })
    wa.message(SAM, null, { ts: t + 180_000, type: 1, caption: 'the beach' })
    wa.message(WORK, 'The holiday rota is out', { ts: t + 240_000 })
    saveConfig(home, { server: fake.url, deviceName: 'test' })
    fake.expectLogin({ id: 'u_me', name: 'Me' })
    await login({ home, openUrl: () => {}, say: () => {}, intervalMs: 5 })
    node = await startNode({ home, readingMs: 5, bridges: { whatsapp: { mode: 'local', local: { dataDir: wa.dir, account: { jid: ME, name: 'Me' }, pollMs: 20, historyDays: 0 } } } })
    for (const end = Date.now() + 8000; Date.now() < end;) { if ((await ask({ query: 'holiday' }).catch(() => null))?.results?.length === 4) break; await Bun.sleep(20) }
    await node.call('set_sees', { chat: `wa:${WORK}`, on: false }, { person: true })
  }, 30_000)
  afterAll(async () => { await node?.stop().catch(() => {}); fake?.stop(); try { rmSync(home, { recursive: true, force: true }) } catch {} })

  test('words find messages in every chat it may see, newest first, ready to open with waffles_read', async () => {
    const r = await ask({ query: 'holiday' })
    expect(r.results.map((m: any) => m.text)).toEqual(['Holiday photos!', 'Are we still going on holiday to Crete?'])
    expect(r.results[0]).toMatchObject({ chat: `wa:${SAM}`, title: 'Sam', transport: 'whatsapp', from: 'Sam', time: '2026-05-01T00:02:00.000Z' })
    expect(r.searched).toEqual({ chats: 2, hiddenChats: 1 })
    const around = await node.call('read', { chat: r.results[1].chat, after: r.results[1].id }, { person: false }) as any
    expect(around.messages.map((m: any) => m.text)).toEqual(['Yes, flights are booked'])
  })

  test('a chat it may not see is never searched, nor quoted', async () => {
    expect(JSON.stringify(await ask({ query: 'rota' }))).not.toContain('rota is out')
    await expect(ask({ query: 'in:Work holiday' })).rejects.toMatchObject({ code: 'sees_off' })
  })

  test('filters as fields or in the query', async () => {
    expect((await ask({ query: 'has:photo' })).results.map((m: any) => m.text)).toEqual(['[Photo] the beach'])
    expect((await ask({ has: 'photo', chat: 'Sam' })).results).toHaveLength(1)
    expect((await ask({ query: 'from:me' })).results.map((m: any) => m.text)).toEqual(['Yes, flights are booked'])
    expect((await ask({ query: 'holiday from:Mum' })).results.map((m: any) => m.from)).toEqual(['Mum'])
    expect((await ask({ query: 'holiday during:2026-04' })).results).toEqual([])
    expect((await ask({ query: 'holiday has:pinned' })).ignored).toEqual(['has:pinned'])
  })

  test('says how many match in all and where, so a page of the newest is not taken for everything', async () => {
    const r = await ask({ query: 'holiday', limit: 1 })
    expect(r).toMatchObject({ total: 2, more: true, byChat: [{ chat: `wa:${MUM}`, title: 'Mum', n: 1 }, { chat: `wa:${SAM}`, title: 'Sam', n: 1 }] })
    expect(r.note).toContain('Showing 1 of 2, newest first')
    expect(r.byMonth).toBeUndefined() // all in one month
    const old = await ask({ query: 'holiday', order: 'oldest' })
    expect(old.results.map((m: any) => m.text)).toEqual(['Are we still going on holiday to Crete?', 'Holiday photos!'])
    expect(old.note).toContain('oldest first')
  })

  test('pages, and says when nothing matched or nothing was asked', async () => {
    const one = await ask({ query: 'holiday', limit: 1 })
    expect(one).toMatchObject({ more: true })
    const two = await ask({ query: 'holiday', limit: 1, cursor: one.next })
    expect(two.results[0].text).toBe('Are we still going on holiday to Crete?')
    expect((await ask({ query: 'skiing' })).note).toContain('Nothing matched')
    expect((await ask({ query: 'from:Nobody' })).note).toContain('No one called "Nobody"')
    await expect(ask({})).rejects.toMatchObject({ code: 'bad_request' })
  })
})
