// Searching what people said (waffles_search): the query, the index in node.db,
// and a node, where only the chats the agent may see are searched.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { login } from '../src/login'
import { startNode, type WafflesNode } from '../src/node'
import { saveConfig } from '../src/paths'
import { fuzzyOf, hasKinds, nearAt, parseQuery, searchable, snippet, spanOf, splitWords } from '../src/search'
import { openStore, type Store } from '../src/store'
import { fakeServer, type FakeServer } from './fake-server'
import { fakeWhatsApp, type FakeWhatsApp } from './fake-wa-local'

describe('reading a query', () => {
  test('words, phrases and filters, as in Discord and WhatsApp', () => {
    const q = parseQuery('Holiday "running late" from:Sam in:"Family chat" has:photos mentions:@Mum network:WhatsApp 10:30 https://x.example')
    expect(q).toMatchObject({ words: ['holiday', 'running late', '10:30', 'https://x.example'], from: ['Sam'], chats: ['Family chat'], has: [['photo']], mentions: ['Mum'], networks: ['whatsapp'], unknown: [] })
    expect(parseQuery('has:media has:embed has:pinned').has).toEqual([['photo', 'video', 'sticker', 'othermedia'], ['link']])
    expect(parseQuery('has:pinned').unknown).toEqual(['has:pinned'])
  })

  test('on: and during: are a day, a month or a year', () => {
    expect(spanOf('2026-05-01')).toEqual([Date.UTC(2026, 4, 1), Date.UTC(2026, 4, 2)])
    expect(spanOf('2026-12')).toEqual([Date.UTC(2026, 11, 1), Date.UTC(2027, 0, 1)])
    expect(spanOf('2026')).toEqual([Date.UTC(2026, 0, 1), Date.UTC(2027, 0, 1)])
    expect(spanOf('soon')).toBeNull()
    expect(parseQuery('during:2026-05')).toMatchObject({ after: Date.UTC(2026, 4, 1), before: Date.UTC(2026, 5, 1) })
  })

  test('since:, until:, between:, and how long ago', () => {
    const now = Date.UTC(2026, 11, 26, 15)
    expect(parseQuery('since:2026-05 until:2026-06', now)).toMatchObject({ after: Date.UTC(2026, 4, 1), before: Date.UTC(2026, 6, 1) }) // until: takes in June
    expect(parseQuery('between:2026-01..2026-03', now)).toMatchObject({ after: Date.UTC(2026, 0, 1), before: Date.UTC(2026, 3, 1) })
    expect(parseQuery('after:7d', now).after).toBe(now - 7 * 86_400_000)
    expect(parseQuery('since:3m', now).after).toBe(Date.UTC(2026, 8, 26, 15))
    expect(parseQuery('on:yesterday', now)).toMatchObject({ after: Date.UTC(2026, 11, 25), before: Date.UTC(2026, 11, 26) })
    expect(parseQuery('before:2026-03-01T09:00', now).before).toBe('2026-03-01T09:00') // a moment, or a message id: for the node
    expect(parseQuery('between:2026', now).unknown).toEqual(['between:2026'])
  })

  test('to:, is:, and - to leave something out', () => {
    const q = parseQuery('dinner -pizza -"too late" to:Sam is:group is:reply is:pinned -from:Mum -in:Work -has:link -to:Mum')
    expect(q).toMatchObject({ words: ['dinner'], to: ['Sam'], is: ['group', 'reply'], not: { words: ['pizza', 'too late'], from: ['Mum'], chats: ['Work'], has: [['link']] } })
    expect(q.unknown).toEqual(['is:pinned', '-to:Mum'])
    expect(parseQuery('well-known - x').words).toEqual(['well-known', '-', 'x'])
    expect(parseQuery('"exact" loose').exact).toEqual(['exact'])
  })

  test('several networks, OR, and what has: and is: mean in every app', () => {
    expect(parseQuery('network:slack,discord -network:mail network:myspace')).toMatchObject({ networks: ['slack', 'discord'], not: { networks: ['email'] }, unknown: ['network:myspace'] })
    expect(parseQuery('dubai OR "abu dhabi" OR doha flight')).toMatchObject({ words: ['flight'], either: [['dubai', 'abu dhabi', 'doha']] })
    expect(parseQuery('a OR b c OR d')).toMatchObject({ words: [], either: [['a', 'b'], ['c', 'd']] })
    expect(parseQuery('OR or lower').words).toEqual(['or', 'lower']) // OR in capitals only, between two words
    expect(parseQuery('is:unread is:edited -is:dm -is:reply')).toMatchObject({ is: ['unread', 'edited', 'group'], unknown: ['-is:reply'] })
    expect(hasKinds('media')).toEqual(['photo', 'video', 'sticker', 'othermedia'])
    expect(hasKinds('attachments')).toEqual(['file'])
    expect(hasKinds('reactions')).toEqual(['reaction'])
    expect(hasKinds('othermedia')).toBeNull()
  })

  test('fuzzy: a typo or two away, in words of four letters or more', () => {
    expect(fuzzyOf('ok')).toBeNull()
    expect(fuzzyOf('two words')).toBeNull()
    expect(fuzzyOf('receive')).toMatchObject({ edits: 1, least: 1 })
    expect(fuzzyOf('restaurant')).toMatchObject({ edits: 2 })
    expect(nearAt('i recieve them', 'receive', 1)).toBeGreaterThan(0) // two letters swapped
    expect(nearAt('the resturant', 'restaurant', 2)).toBeGreaterThan(0)
    expect(nearAt('see you tommorow', 'tomorrow', 2)).toBeGreaterThan(0)
    expect(nearAt('nothing like it', 'receive', 1)).toBe(-1)
    expect(snippet(`${'blah '.repeat(100)}the resturant 🍝 ${'blah '.repeat(100)}`, [], 40, [fuzzyOf('restaurant')!])).toContain('resturant')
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

describe('leaving out, to:, replies and typos, in node.db', () => {
  let home: string
  let store: Store
  const day = (d: number) => Date.UTC(2026, 5, d)
  const find = (o: Partial<Parameters<Store['searchMessages']>[0]>) => store.searchMessages({ chats: ['wa:dm', 'wa:g'], limit: 50, ...o }).map((r) => r.message.id)
  beforeAll(() => {
    home = mkdtempSync(join(tmpdir(), 'waffles-search-more-'))
    store = openStore(home)
    const put = (id: string, chatId: string, from: string, text: string, d: number, o = {}) => store.putMessage({ id, chatId, from, text, ts: day(d), ...o })
    put('ask', 'wa:g', 'wa:sam', 'Which restaurant tonight?', 1)
    put('ans', 'wa:g', 'u_me', 'The Italian one', 2, { replyTo: 'ask' })
    put('late', 'wa:dm', 'u_me', 'Running late, sorry', 3)
    put('fine', 'wa:dm', 'wa:sam', 'No worries 👍', 4)
    put('typo', 'wa:g', 'wa:mum', 'I recieve the tickets tommorow', 5)
    put('guests', 'wa:g', 'wa:mum', 'Receiving guests at the restaurant', 6)
    put('pic', 'wa:g', 'wa:mum', '[Photo] restaurant menu', 7)
  })
  afterAll(() => { store.close(); rmSync(home, { recursive: true, force: true }) })

  test('- leaves out words, short words, people and kinds', () => {
    expect(find({ match: '"restaurant"' })).toEqual(['pic', 'guests', 'ask'])
    expect(find({ match: '"restaurant"', not: { match: '"guests" OR "menu"' } })).toEqual(['ask'])
    expect(find({ match: '"restaurant"', not: { has: [['photo']], from: ['wa:sam'] } })).toEqual(['guests'])
    expect(find({ from: ['wa:sam'], not: { contains: ['👍'] } })).toEqual(['ask'])
  })

  test('to: is their chat with only the user, and replies to them; is:reply', () => {
    expect(find({ to: { chats: ['wa:dm'], people: ['wa:sam'] } })).toEqual(['late', 'ans'])
    expect(find({ reply: true })).toEqual(['ans'])
  })

  test('OR, is:edited, has:reaction, has:file in an email or iMessage, unread, and best match', () => {
    const put = (id: string, from: string, text: string, d: number, o = {}) => store.putMessage({ id, chatId: 'wa:x', from, text, ts: day(d), ...o })
    put('ed', 'wa:mum', 'Changed my mind', 10, { edited: true })
    put('rx', 'wa:mum', 'Nice one', 11, { reactions: { '👍': ['u_me'] } })
    put('mail', 'wa:mum', 'See attached\n\n[Attached: plan.pdf]', 12)
    put('imsg', 'wa:mum', '[Attachment] two things', 13)
    put('dub', 'wa:mum', 'Flying to Dubai, then Dubai again: Dubai', 14)
    put('abu', 'wa:mum', 'Abu Dhabi is hot', 15)
    put('ok', 'wa:mum', 'ok', 16)
    put('mine', 'u_me', 'ok then', 17)
    const x = (o: Partial<Parameters<Store['searchMessages']>[0]>) => find({ chats: ['wa:x'], ...o })
    expect(x({ either: [{ match: '"dubai" OR "abu dhabi"', contains: ['ok'] }] })).toEqual(['mine', 'ok', 'abu', 'dub'])
    expect(x({ edited: true })).toEqual(['ed'])
    expect(x({ has: [['reaction']] })).toEqual(['rx'])
    expect(x({ has: [['file']] })).toEqual(['imsg', 'mail'])
    expect(x({ not: { has: [['reaction']] }, contains: ['n'] })).toEqual(['mine', 'dub', 'imsg', 'mail', 'ed'])
    // The two newest from others are unread; the user's own never are.
    const from = store.unreadFrom('wa:x', 2, 'u_me')!
    expect(from).toBe(day(15))
    expect(x({ unread: [['wa:x', from]], me: 'u_me' })).toEqual(['ok', 'abu'])
    // Best match: the one that says it most, then the newest.
    const best = store.searchMessages({ chats: ['wa:x', 'wa:g'], match: '"dubai" OR "restaurant"', limit: 2, best: { offset: 0 } }).map((r) => r.message.id)
    expect(best[0]).toBe('dub')
    expect(store.searchMessages({ chats: ['wa:x', 'wa:g'], match: '"dubai" OR "restaurant"', limit: 50, best: { offset: 2 } })).toHaveLength(2)
  })

  test('fuzzy finds a word misspelt either way, and counts only what it found', () => {
    const fuzzy = (w: string) => ({ fuzzy: [fuzzyOf(w)!] })
    expect(find(fuzzy('receive'))).toEqual(['guests', 'typo'])
    expect(find(fuzzy('tomorrow'))).toEqual(['typo'])
    expect(find(fuzzy('resturant'))).toEqual(['pic', 'guests', 'ask'])
    expect(find({ ...fuzzy('resturant'), limit: 1 })).toEqual(['pic'])
    expect(find({ ...fuzzy('resturant'), not: { has: [['photo']] } })).toEqual(['guests', 'ask'])
    expect(store.searchCounts({ chats: ['wa:dm', 'wa:g'], ...fuzzy('receive') })).toMatchObject({ total: 2, capped: false })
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

  test('to:, is:, -in:, since: and until:', async () => {
    const texts = async (p: Record<string, unknown>) => (await ask(p)).results.map((m: any) => m.text)
    expect(await texts({ query: 'to:Mum' })).toEqual(['Yes, flights are booked'])
    expect(await texts({ to: 'Mum' })).toEqual(['Yes, flights are booked'])
    expect(await texts({ query: 'holiday is:group' })).toEqual([]) // these are all chats with one person
    expect(await texts({ query: 'holiday is:dm -in:Sam' })).toEqual(['Are we still going on holiday to Crete?'])
    expect(await texts({ query: 'holiday since:2026-05-01 until:2026-05-01' })).toHaveLength(2)
    expect(await texts({ query: 'holiday until:2026-04' })).toEqual([])
    expect((await ask({ query: 'to:Nobody' })).note).toContain('No one called "Nobody"')
  })

  test('one network or several, OR, and best match', async () => {
    const texts = async (p: Record<string, unknown>) => (await ask(p)).results.map((m: any) => m.text)
    expect(await texts({ query: 'holiday network:slack,discord' })).toEqual([])
    expect(await texts({ query: 'holiday', network: ['wa', 'slack'] })).toHaveLength(2)
    expect(await texts({ query: 'holiday -network:whatsapp' })).toEqual([])
    const none = await ask({ query: 'holiday network:myspace' })
    expect(none).toMatchObject({ results: [], ignored: ['network:myspace'] })
    expect(none.note).toContain('No network called "myspace"')
    expect((await ask({ query: 'holiday network:wa,myspace' })).results).toHaveLength(2) // one it knows: that one
    expect(await texts({ query: 'crete OR beach' })).toEqual(['[Photo] the beach', 'Are we still going on holiday to Crete?'])
    const best = await ask({ query: 'holiday', order: 'best', limit: 1 })
    expect(best).toMatchObject({ more: true, next: 'b1' })
    expect(best.results[0].text).toBe('Holiday photos!') // shorter: says it more
    expect(best.note).toContain('best match first')
    expect((await ask({ query: 'holiday', order: 'best', cursor: best.next })).results[0].text).toBe('Are we still going on holiday to Crete?')
    expect((await ask({ query: 'has:photo', order: 'best' })).note).toContain('Best match needs words')
  })

  test('fuzzy only when asked, and suggested when nothing matched', async () => {
    const miss = await ask({ query: 'holliday' })
    expect(miss.results).toEqual([])
    expect(miss.note).toContain('fuzzy: true')
    const r = await ask({ query: 'holliday', fuzzy: true })
    expect(r.results.map((m: any) => m.text)).toEqual(['Holiday photos!', 'Are we still going on holiday to Crete?'])
    expect(r.total).toBe(2)
    expect((await ask({ query: '"holliday"', fuzzy: true })).results).toEqual([]) // in quotes: as written
  })
})
