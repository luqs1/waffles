// The node's memory: one SQLite file (node.db).
//
// Rows hold the UI shapes from shared/shapes.js as JSON, so a snapshot is just
// "read them back": users, chats (with `sees` and `unread` inside), messages
// and assists. `events` is the UI event log; its rowid is `seq`, which is
// what `sync {since}` pages through. `devices` caches who can receive our
// envelopes; `outbox` holds frames written while the socket was down.

import { Database } from 'bun:sqlite'
import { chmodSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { ensureHome } from './paths'
import { HAS, nearAt, searchable, type Fuzzy, type HasRule } from './search'

// A place in a chat: a message's time and row. Row 0 comes before every message of that time.
export type Place = { ts: number; row: number }
const asPlace = (at: number | Place): Place => (typeof at === 'number' ? { ts: at, row: 0 } : at)

export type Json = Record<string, any>
// What a search looks for (./search.ts makes it from a query): see searchMessages.
export type SearchFilter = {
  chats: string[]; match?: string | null; contains?: string[]; from?: string[] | null; has?: string[][]; mentions?: string[]; after?: number; until?: number; before?: Place | null
  to?: { chats: string[]; people: string[] } | null; reply?: boolean; edited?: boolean; fuzzy?: Fuzzy[]
  either?: { match: string | null; contains: string[] }[] // a OR b: one of each
  unread?: [chat: string, from: number][] // unread: in each chat, from then on, not the user's own
  me?: string
  not?: { match?: string | null; contains?: string[]; from?: string[]; has?: string[][] }
}

const SCHEMA = `
create table if not exists kv (key text primary key, value text);
create table if not exists users (id text primary key, json text not null);
create table if not exists chats (id text primary key, json text not null, last_ts integer not null default 0);
create table if not exists messages (id text primary key, chat_id text not null, ts integer not null, json text not null);
create index if not exists messages_chat on messages (chat_id, ts);
create index if not exists messages_ts on messages (ts); -- search without words, newest first: it stops at a page
-- What people said, for search (./search.ts): each message's words, made searchable,
-- under its rowid. The words themselves stay in messages.json. Written by putMessage,
-- a few hundred at a time; a message that goes takes its words with it.
create virtual table if not exists message_words using fts5(text, content='', contentless_delete=1, tokenize='trigram');
create trigger if not exists message_words_gone after delete on messages begin delete from message_words where rowid = old.rowid; end;
create table if not exists assists (id text primary key, chat_id text not null, msg_id text, json text not null);
create index if not exists assists_msg on assists (msg_id);
create table if not exists events (seq integer primary key autoincrement, json text not null);
create table if not exists devices (device_id text primary key, user_id text not null, box_pub text not null, sign_pub text not null, name text, fetched_at integer not null);
create index if not exists devices_user on devices (user_id);
create table if not exists outbox (id integer primary key autoincrement, frame text not null);
create table if not exists owed (user_id text not null, ev_id text not null, ev text not null, at integer not null, primary key (user_id, ev_id));
`

// How many UI events to keep for `sync`. Older clients just reload `state`.
const KEEP_EVENTS = 5000

export type Device = { deviceId: string; userId: string; boxPub: string; signPub: string; name?: string }

export function openStore(home: string) {
  ensureHome(home)
  const db = new Database(join(home, 'node.db'), { create: true })
  // WAL with synchronous=normal: a commit doesn't wait for the disk, and the
  // file still can't be corrupted by a crash (at worst the last moments are lost,
  // and bridges read those again from their cursor).
  db.exec('pragma journal_mode = wal; pragma synchronous = normal; pragma busy_timeout = 3000;')
  db.exec(SCHEMA)
  // Messages are private: only the owner may read the database files.
  for (const f of ['node.db', 'node.db-wal', 'node.db-shm']) {
    const p = join(home, f)
    if (existsSync(p)) try { chmodSync(p, 0o600) } catch {}
  }

  const parse = (r: { json: string } | null | undefined) => (r ? JSON.parse(r.json) : undefined)
  const q = {
    kvGet: db.query<{ value: string }, [string]>('select value from kv where key = ?'),
    kvSet: db.query('insert into kv (key, value) values (?, ?) on conflict(key) do update set value = excluded.value'),
    user: db.query<{ json: string }, [string]>('select json from users where id = ?'),
    users: db.query<{ json: string }, []>('select json from users'),
    putUser: db.query('insert into users (id, json) values (?, ?) on conflict(id) do update set json = excluded.json'),
    chat: db.query<{ json: string }, [string]>('select json from chats where id = ?'),
    chats: db.query<{ json: string }, []>('select json from chats order by last_ts desc'),
    chatRows: db.query<{ json: string; last_ts: number }, []>('select json, last_ts from chats order by last_ts desc, id asc'),
    hasMsg: db.query<{ x: number }, [string]>('select 1 as x from messages where id = ?'),
    msgChat: db.query<{ chat_id: string }, [string]>('select chat_id from messages where id = ?'),
    // A place in a chat is (ts, rowid): many messages can share one second, and a page may end among them.
    before: db.query<{ json: string }, [string, number, number, number]>('select json from (select json, ts, rowid as r from messages where chat_id = ? and (ts, rowid) < (?, ?) order by ts desc, rowid desc limit ?) order by ts asc, r asc'),
    after: db.query<{ json: string }, [string, number, number, number]>('select json from messages where chat_id = ? and (ts, rowid) > (?, ?) order by ts asc, rowid asc limit ?'),
    place: db.query<{ ts: number; row: number }, [string]>('select ts, rowid as row from messages where id = ?'),
    span: db.query<{ n: number; first: number | null; last: number | null }, [string, number]>('select count(*) as n, min(ts) as first, max(ts) as last from messages where chat_id = ? and ts >= ?'),
    countIn: db.query<{ n: number }, [string]>('select count(*) as n from messages where chat_id = ?'),
    countChats: db.query<{ n: number }, [string]>('select count(*) as n from chats where id like ?'),
    countMsgs: db.query<{ n: number }, [string]>('select count(*) as n from messages where chat_id like ?'),
    forgetMsgs: db.query('delete from messages where chat_id like ?'),
    forgetChats: db.query('delete from chats where id like ?'),
    forgetUsers: db.query('delete from users where id like ?'),
    forgetAssists: db.query('delete from assists where chat_id like ?'),
    forgetEvents: db.query('delete from events where json like ?'),
    forgetChatMsgs: db.query('delete from messages where chat_id = ?'),
    forgetChat: db.query('delete from chats where id = ?'),
    forgetChatAssists: db.query('delete from assists where chat_id = ?'),
    forgetUser: db.query('delete from users where id = ?'),
    forgetChatEvents: db.query("delete from events where json like ? escape '!'"),
    putChat: db.query('insert into chats (id, json, last_ts) values (?, ?, ?) on conflict(id) do update set json = excluded.json, last_ts = max(chats.last_ts, excluded.last_ts)'),
    msg: db.query<{ json: string }, [string]>('select json from messages where id = ?'),
    putMsg: db.query('insert into messages (id, chat_id, ts, json) values (?, ?, ?, ?) on conflict(id) do update set json = excluded.json'),
    msgRow: db.query<{ row: number }, [string]>('select rowid as row from messages where id = ?'),
    words: db.query('insert into message_words (rowid, text) values (?, ?)'),
    rowThere: db.query<{ x: number }, [number]>('select 1 as x from messages where rowid = ?'),
    unwords: db.query('delete from message_words where rowid = ?'),
    // How many messages some chats hold, counting no further than the limit (the chat index).
    chatsHold: db.query<{ n: number }, [string, number]>('select count(*) as n from (select 1 from messages where chat_id in (select value from json_each(?)) limit ?)'),
    recent: db.query<{ json: string }, [string, number]>('select json from (select json, ts, rowid as r from messages where chat_id = ? order by ts desc, rowid desc limit ?) order by ts asc, r asc'),
    assist: db.query<{ json: string }, [string]>('select json from assists where id = ?'),
    assists: db.query<{ json: string }, []>('select json from assists'),
    assistsFor: db.query<{ json: string }, [string]>('select json from assists where msg_id = ?'),
    putAssist: db.query('insert into assists (id, chat_id, msg_id, json) values (?, ?, ?, ?) on conflict(id) do update set json = excluded.json'),
    addEvent: db.query('insert into events (json) values (?)'),
    events: db.query<{ seq: number; json: string }, [number]>('select seq, json from events where seq > ? order by seq'),
    lastSeq: db.query<{ s: number | null }, []>('select max(seq) as s from events'),
    firstSeq: db.query<{ s: number | null }, []>('select min(seq) as s from events'),
    trim: db.query('delete from events where seq <= ?'),
    devicesOf: db.query<{ device_id: string; user_id: string; box_pub: string; sign_pub: string; name: string; fetched_at: number }, [string]>('select * from devices where user_id = ?'),
    device: db.query<{ device_id: string; user_id: string; box_pub: string; sign_pub: string; name: string }, [string]>('select * from devices where device_id = ?'),
    dropDevices: db.query('delete from devices where user_id = ?'),
    putDevice: db.query('insert into devices (device_id, user_id, box_pub, sign_pub, name, fetched_at) values (?, ?, ?, ?, ?, ?) on conflict(device_id) do update set user_id = excluded.user_id, box_pub = excluded.box_pub, sign_pub = excluded.sign_pub, name = excluded.name, fetched_at = excluded.fetched_at'),
    pushOut: db.query('insert into outbox (frame) values (?)'),
    outbox: db.query<{ id: number; frame: string }, []>('select id, frame from outbox order by id'),
    dropOut: db.query('delete from outbox where id = ?'),
    owe: db.query('insert or ignore into owed (user_id, ev_id, ev, at) values (?, ?, ?, ?)'),
    owedTo: db.query<{ ev_id: string; ev: string }, [string]>('select ev_id, ev from owed where user_id = ? order by at'),
    owedUsers: db.query<{ user_id: string }, []>('select distinct user_id from owed'),
    dropOwed: db.query('delete from owed where user_id = ? and ev_id = ?'),
    expireOwed: db.query('delete from owed where at < ?'),
  }

  // The words of a message for the index: what a person wrote, and the name of what they sent.
  // Never the agent stream, nor what was deleted.
  // Fuzzy search looks at no more than this many of the messages the index finds.
  const FUZZY_SCAN = 20_000
  const isNear = (words: string, fuzzy: Fuzzy[]) => fuzzy.every((f) => nearAt(words, f.word, f.edits) >= 0)
  const wordsOf = (m: Json) => (m.author === 'agent' || m.deleted ? '' : searchable([m.text, m.attachment?.title].filter(Boolean).join('\n')))
  // Words go in a few hundred at a time: one at a time, beside each message, an import
  // of 186,000 took ten times as long. What is waiting goes in at 500, at the next turn
  // of the event loop, before a search and on close, so a search never misses a message.
  // (`had`: the message was there before, with words to take out.)
  const waiting = new Map<number, { words: string; had: boolean }>()
  let soon: ReturnType<typeof setTimeout> | null = null
  const putWaiting = () => {
    if (soon) clearTimeout(soon)
    soon = null
    if (!waiting.size) return
    db.transaction(() => {
      for (const [row, w] of waiting) {
        if (w.had) q.unwords.run(row)
        if (w.words && q.rowThere.get(row)) q.words.run(row, w.words) // gone again meanwhile: nothing
      }
    })()
    waiting.clear()
  }
  const putMessage = (m: Json) => {
    // Its row: the one it had, or the new one (`returning rowid` made every write three times as slow).
    const had = q.msgRow.get(m.id)?.row
    const put = q.putMsg.run(m.id, m.chatId, m.ts, JSON.stringify(m))
    const row = had ?? Number(put.lastInsertRowid)
    waiting.set(row, { words: wordsOf(m), had: waiting.get(row)?.had ?? had !== undefined })
    if (waiting.size >= 500) putWaiting()
    else soon ??= setTimeout(() => { try { putWaiting() } catch {} }, 0) // the store closed without close(): nothing to do
  }
  // Every message once: a store from before search, or from an older way of making words
  // searchable. Then the messages a crash left without words (newer than any in the index).
  const SEARCH_VERSION = '1'
  const index = (rows: Iterable<{ row: number; json: string }>) => { for (const r of rows) { const w = wordsOf(JSON.parse(r.json)); if (w) q.words.run(r.row, w) } }
  db.transaction(() => {
    if (q.kvGet.get('search_words')?.value !== SEARCH_VERSION) {
      db.run("insert into message_words (message_words) values ('delete-all')")
      index(db.query<{ row: number; json: string }, []>('select rowid as row, json from messages').iterate())
      q.kvSet.run('search_words', SEARCH_VERSION)
    } else {
      const top = db.query<{ r: number | null }, []>('select max(rowid) as r from message_words').get()?.r ?? 0
      index(db.query<{ row: number; json: string }, [number]>('select rowid as row, json from messages where rowid > ?').iterate(top))
    }
  })()

  // The conditions of a search (searchMessages, searchCounts).
  const TEXT = "ifnull(json_extract(m.json, '$.text'), '')"
  const MANY = 20_000 // messages: past this, a search without words goes by time
  const searchWhere = (o: SearchFilter & { oldest?: boolean }) => {
    putWaiting()
    // Without words for the index, across chats with many messages: by time, stopping at a page
    // (the `+` keeps SQLite off the chat index, which would sort every message first). Chats
    // with few (one network's, say) are quicker through the chat index.
    const many = !o.match && !o.unread && o.chats.length > 1 && (q.chatsHold.get(JSON.stringify(o.chats), MANY + 1)?.n ?? 0) > MANY
    const where = [`${many ? '+' : ''}m.chat_id in (select value from json_each(?))`, "ifnull(json_extract(m.json, '$.author'), '') != 'agent'", "json_extract(m.json, '$.deleted') is null"]
    const args: (string | number)[] = [JSON.stringify(o.chats)]
    const like = (s: string) => { where.push("json_extract(m.json, '$.text') like ? escape '!'"); args.push(`%${s.replace(/[!%_]/g, (c) => `!${c}`)}%`) }
    if (o.match) { where.push('m.rowid in (select rowid from message_words where message_words match ?)'); args.push(o.match) }
    for (const w of o.contains || []) like(w)
    for (const who of o.mentions || []) like(`@${who}`)
    if (o.from) { where.push("json_extract(m.json, '$.from') in (select value from json_each(?))"); args.push(JSON.stringify(o.from)) }
    // One of the kinds in a group (a message without text has none of the labels).
    const hasOne = (group: string[]) => {
      const any: string[] = []
      for (const r of group.map((k) => HAS[k]).filter(Boolean) as HasRule[]) {
        for (const l of r.labels || []) { any.push(`${TEXT} like ?`); args.push(`%[${l}%`) }
        if (r.attachment) { any.push("ifnull(json_extract(m.json, '$.attachment.type'), '') = ?"); args.push(r.attachment) }
        if (r.link) any.push(`${TEXT} like '%http://%'`, `${TEXT} like '%https://%'`, "json_extract(m.json, '$.attachment.url') is not null")
        if (r.reaction) any.push("exists (select 1 from json_each(m.json, '$.reactions'))")
      }
      return any.length ? `(${any.join(' or ')})` : '0'
    }
    for (const group of o.has || []) where.push(hasOne(group))
    if (o.reply) where.push("json_extract(m.json, '$.replyTo') is not null")
    if (o.edited) where.push("json_extract(m.json, '$.edited') = 1")
    for (const g of o.either || []) {
      const any: string[] = []
      if (g.match) { any.push('m.rowid in (select rowid from message_words where message_words match ?)'); args.push(g.match) }
      for (const w of g.contains) { any.push(`${TEXT} like ? escape '!'`); args.push(`%${w.replace(/[!%_]/g, (c) => `!${c}`)}%`) }
      where.push(any.length ? `(${any.join(' or ')})` : '0')
    }
    // Unread: in each of those chats, from its first unread on (each pair is a walk of the chat index).
    if (o.unread) {
      where.push(o.unread.length ? `(${o.unread.map(() => '(m.chat_id = ? and m.ts >= ?)').join(' or ')})` : '0', "ifnull(json_extract(m.json, '$.from'), '') != ?")
      args.push(...o.unread.flat(), o.me || '')
    }
    // To someone: in a chat with only them (not their own words), or a reply to them.
    if (o.to) {
      where.push(`((m.chat_id in (select value from json_each(?)) and ifnull(json_extract(m.json, '$.from'), '') not in (select value from json_each(?)))
        or exists (select 1 from messages r where r.id = json_extract(m.json, '$.replyTo') and json_extract(r.json, '$.from') in (select value from json_each(?))))`)
      args.push(JSON.stringify(o.to.chats), JSON.stringify(o.to.people), JSON.stringify(o.to.people))
    }
    // Fuzzy: messages with enough of each word's trigrams (searchMessages checks the rest).
    for (const f of o.fuzzy || []) {
      where.push(`m.rowid in (select rowid from (${f.grams.map(() => 'select rowid from message_words where message_words match ?').join(' union all ')}) group by rowid having count(*) >= ?)`)
      args.push(...f.grams.map((g) => `"${g.replace(/"/g, '""')}"`), f.least)
    }
    // `-`: none of these.
    const not = o.not || {}
    if (not.match) { where.push('m.rowid not in (select rowid from message_words where message_words match ?)'); args.push(not.match) }
    for (const w of not.contains || []) { where.push(`${TEXT} not like ? escape '!'`); args.push(`%${w.replace(/[!%_]/g, (c) => `!${c}`)}%`) }
    if (not.from?.length) { where.push("ifnull(json_extract(m.json, '$.from'), '') not in (select value from json_each(?))"); args.push(JSON.stringify(not.from)) }
    for (const group of not.has || []) where.push(`not ${hasOne(group)}`)
    if (o.after) { where.push('m.ts >= ?'); args.push(o.after) }
    if (o.until) { where.push('m.ts < ?'); args.push(o.until) }
    if (o.before) { where.push(`(m.ts, m.rowid) ${o.oldest ? '>' : '<'} (?, ?)`); args.push(o.before.ts, o.before.row) }
    return { where: where.join(' and '), args }
  }

  const toDevice = (r: { device_id: string; user_id: string; box_pub: string; sign_pub: string; name: string }): Device => ({ deviceId: r.device_id, userId: r.user_id, boxPub: r.box_pub, signPub: r.sign_pub, name: r.name })

  return {
    db,
    get: (key: string) => q.kvGet.get(key)?.value,
    set: (key: string, value: string) => void q.kvSet.run(key, value),

    user: (id: string): Json | undefined => parse(q.user.get(id)),
    users: (): Json[] => q.users.all().map(parse),
    putUser: (u: Json) => void q.putUser.run(u.id, JSON.stringify(u)),

    chat: (id: string): Json | undefined => parse(q.chat.get(id)),
    chats: (): Json[] => q.chats.all().map(parse),
    // Chats, most recent first, with when each last had a message.
    chatRows: (): { chat: Json; lastTs: number }[] => q.chatRows.all().map((r) => ({ chat: JSON.parse(r.json), lastTs: r.last_ts })),
    putChat: (c: Json, lastTs = 0) => void q.putChat.run(c.id, JSON.stringify(c), lastTs),

    message: (id: string): Json | undefined => parse(q.msg.get(id)),
    messages: (chatId: string, limit = 200): Json[] => q.recent.all(chatId, limit).map(parse),
    putMessage,
    hasMessage: (id: string): boolean => !!q.hasMsg.get(id),
    // Which chat a message is in, without reading the message.
    chatOfMessage: (id: string): string | undefined => q.msgChat.get(id)?.chat_id,
    // The `limit` messages just older than a place (a time, or `placeOf` a message), oldest first.
    messagesBefore: (chatId: string, at: number | Place, limit = 100): Json[] => { const p = asPlace(at); return q.before.all(chatId, p.ts, p.row, limit).map(parse) },
    // The `limit` messages from a time on, or just newer than a message, oldest first.
    messagesAfter: (chatId: string, at: number | Place, limit = 100): Json[] => { const p = asPlace(at); return q.after.all(chatId, p.ts, p.row, limit).map(parse) },
    placeOf: (id: string): Place | undefined => q.place.get(id) ?? undefined,
    // How many messages a chat has since `from`, and when the first and last were.
    span: (chatId: string, from = 0) => { const s = q.span.get(chatId, from); return { messages: s?.n ?? 0, first: s?.first ?? 0, last: s?.last ?? 0 } },
    countMessages: (chatId: string): number => q.countIn.get(chatId)?.n ?? 0,
    // How much a bridge has brought in: chats and messages whose ids start with `prefix` (e.g. "wa:").
    countsFor: (prefix: string) => ({ chats: q.countChats.get(`${prefix}%`)?.n ?? 0, messages: q.countMsgs.get(`${prefix}%`)?.n ?? 0 }),
    // Everything a bridge brought in, gone: its chats, messages, people, and
    // the events that carried them (email, when the person switches it off).
    forgetPrefix: (prefix: string) => db.transaction(() => {
      q.forgetMsgs.run(`${prefix}%`); q.forgetChats.run(`${prefix}%`); q.forgetUsers.run(`${prefix}%`); q.forgetAssists.run(`${prefix}%`)
      q.forgetEvents.run(`%"chatId":"${prefix}%`)
    })(),
    // One chat and everything of it (a group the person disconnected), by its exact id.
    forgetChat: (id: string) => db.transaction(() => {
      q.forgetChatMsgs.run(id); q.forgetChat.run(id); q.forgetChatAssists.run(id)
      q.forgetChatEvents.run(`%"chatId":${JSON.stringify(id).replace(/[!%_]/g, (c) => `!${c}`)}%`)
    })(),
    forgetUser: (id: string) => void q.forgetUser.run(id),
    // Many writes as one: all of them land, or none. Far faster than one commit each.
    tx: <T>(fn: () => T): T => db.transaction(fn)(),

    assist: (id: string): Json | undefined => parse(q.assist.get(id)),
    assists: (): Json[] => q.assists.all().map(parse),
    assistsFor: (msgId: string): Json[] => q.assistsFor.all(msgId).map(parse),
    putAssist: (a: Json) => void q.putAssist.run(a.id, a.chatId, a.msgId ?? null, JSON.stringify(a)),

    // Append a UI event; returns it stamped with seq.
    addEvent(ev: Json): Json {
      const res = q.addEvent.run(JSON.stringify(ev))
      const seq = Number(res.lastInsertRowid)
      if (seq % 500 === 0) q.trim.run(seq - KEEP_EVENTS)
      return { ...ev, seq }
    },
    events: (since: number): Json[] => q.events.all(since).map((r) => ({ ...JSON.parse(r.json), seq: r.seq })),
    seq: () => q.lastSeq.get()?.s ?? 0,
    firstSeq: () => q.firstSeq.get()?.s ?? 0,

    devicesOf: (userId: string) => q.devicesOf.all(userId).map(toDevice),
    devicesFetchedAt: (userId: string) => q.devicesOf.all(userId)[0]?.fetched_at ?? 0,
    device: (id: string) => {
      const r = q.device.get(id)
      return r ? toDevice(r) : undefined
    },
    // Replace a user's device list with what the server says now.
    setDevices(userId: string, list: Device[]) {
      db.transaction(() => {
        q.dropDevices.run(userId)
        const at = Date.now()
        for (const d of list) q.putDevice.run(d.deviceId, userId, d.boxPub, d.signPub, d.name ?? '', at)
      })()
    },

    queueFrame: (frame: Json) => void q.pushOut.run(JSON.stringify(frame)),
    outbox: () => q.outbox.all().map((r) => ({ id: r.id, frame: JSON.parse(r.frame) })),
    dropFrame: (id: number) => void q.dropOut.run(id),

    // Events for someone with no device yet (they haven't opened Waffles
    // anywhere): kept until one of their devices shows up, then sealed to it.
    owe: (userId: string, ev: Json) => void q.owe.run(userId, String(ev.id), JSON.stringify(ev), Date.now()),
    owedTo: (userId: string) => q.owedTo.all(userId).map((r) => ({ evId: r.ev_id, ev: JSON.parse(r.ev) })),
    owedUsers: () => q.owedUsers.all().map((r) => r.user_id),
    dropOwed: (userId: string, evId: string) => void q.dropOwed.run(userId, evId),
    expireOwed: (before: number) => void q.expireOwed.run(before),

    // Messages people wrote in `chats` that match: `match`, words for the index (FTS5);
    // `contains`, words looked for in the text; `from`, any of these people; `has`, a kind from
    // each group; `mentions`, @someone; from `after` on and before `before`. Newest first (or
    // `oldest` first, and after `before` then), with `row`, to page on.
    searchMessages: (o: SearchFilter & { limit: number; oldest?: boolean; best?: { offset: number } }): { message: Json; row: number }[] => {
      const { where, args } = searchWhere(o)
      // Best match first (`best`, with words for the index): bm25, then newest; paged by place.
      if (o.best && o.match) {
        const sql = `select m.json, m.rowid as row from messages m join (select rowid, bm25(message_words) as score from message_words where message_words match ?) w on w.rowid = m.rowid where ${where} order by w.score, m.ts desc limit ? offset ?`
        return db.query<{ json: string; row: number }, (string | number)[]>(sql).all(o.match, ...args, o.limit, o.best.offset).map((r) => ({ message: JSON.parse(r.json), row: r.row }))
      }
      const sql = `select m.json, m.rowid as row from messages m where ${where} order by m.ts ${o.oldest ? 'asc' : 'desc'}, m.rowid ${o.oldest ? 'asc' : 'desc'}`
      if (!o.fuzzy?.length) return db.query<{ json: string; row: number }, (string | number)[]>(`${sql} limit ?`).all(...args, o.limit).map((r) => ({ message: JSON.parse(r.json), row: r.row }))
      // Fuzzy: the index finds messages with enough of the same trigrams, and of those (no
      // more than FUZZY_SCAN), this keeps the ones with the words close enough.
      const out: { message: Json; row: number }[] = []
      let seen = 0
      for (const r of db.query<{ json: string; row: number }, (string | number)[]>(sql).iterate(...args)) {
        const message = JSON.parse(r.json)
        if (isNear(wordsOf(message), o.fuzzy) && out.push({ message, row: r.row }) >= o.limit) break
        if (++seen >= FUZZY_SCAN) break
      }
      return out
    },
    // How many match, in all (up to `cap`), by month and by chat: so a page of the newest
    // isn't taken for everything, and a long period can be covered month by month.
    searchCounts: (o: SearchFilter, cap = 50_000): { total: number; capped: boolean; months: [string, number][]; chats: [string, number][] } => {
      const { where, args } = searchWhere({ ...o, before: null, oldest: false })
      type Row = { month: string; chat: string; n: number }
      const month = "strftime('%Y-%m', m.ts / 1000, 'unixepoch')"
      // Fuzzy: of the newest FUZZY_SCAN the index finds, the ones close enough (past that, a count of those).
      let rows: Row[], capped: boolean
      if (o.fuzzy?.length) {
        const found = db.query<{ words: string; month: string; chat: string }, (string | number)[]>(`select concat_ws(char(10), json_extract(m.json, '$.text'), json_extract(m.json, '$.attachment.title')) as words, ${month} as month, m.chat_id as chat from messages m where ${where} order by m.ts desc limit ?`).all(...args, FUZZY_SCAN + 1)
        rows = found.slice(0, FUZZY_SCAN).filter((r) => isNear(searchable(r.words), o.fuzzy!)).slice(0, cap).map((r) => ({ month: r.month, chat: r.chat, n: 1 }))
        capped = found.length > FUZZY_SCAN || rows.length >= cap
      } else {
        rows = db.query<Row, (string | number)[]>(`select month, chat, count(*) as n from (select ${month} as month, m.chat_id as chat from messages m where ${where} order by m.ts desc limit ?) group by month, chat`).all(...args, cap + 1)
        capped = rows.reduce((n, r) => n + r.n, 0) > cap
      }
      const sum = (key: 'month' | 'chat') => { const t = new Map<string, number>(); for (const r of rows) t.set(r[key], (t.get(r[key]) || 0) + r.n); return t }
      const total = rows.reduce((n, r) => n + r.n, 0)
      return { total: Math.min(total, cap), capped, months: [...sum('month')].sort((a, b) => a[0].localeCompare(b[0])), chats: [...sum('chat')].sort((a, b) => b[1] - a[1]) }
    },

    // When the `n` newest messages in a chat that others wrote (not the agent stream) begin: its unread ones.
    unreadFrom: (chatId: string, n: number, me: string): number | null =>
      db.query<{ ts: number }, [string, string, number]>("select ts from messages where chat_id = ? and ifnull(json_extract(json, '$.from'), '') != ? and ifnull(json_extract(json, '$.author'), '') != 'agent' and json_extract(json, '$.deleted') is null order by ts desc limit 1 offset ?").get(chatId, me, n - 1)?.ts ?? null,

    close: () => { putWaiting(); db.close() },
  }
}

export type Store = ReturnType<typeof openStore>
