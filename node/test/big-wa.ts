// A big pretend WhatsApp for load tests: the same files as fake-wa-local.ts,
// filled in bulk with made-up chats, people and messages. Deterministic, so
// two runs (before and after a change) import exactly the same thing.
//
//   bigWhatsApp(dir, { messages: 100_000, chats: 555, people: 2241 })
//
// A third of the chats are groups; a few chats hold most of the messages, as
// on a real account; the history runs back three years, most of it recent.

import { fakeWhatsApp } from './fake-wa-local'

const APPLE_EPOCH = 978307200
const DAY = 86400_000
const WORDS = 'ok yes no maybe later tonight tomorrow lunch call me when you can the plan is fine thanks see you there running late on my way did you see that lol sounds good what time works which one send it over please sure done'.split(' ')

export type BigOptions = { messages?: number; chats?: number; people?: number; now?: number; seed?: number }

export function bigWhatsApp(dir: string, o: BigOptions = {}) {
  const total = o.messages ?? 100_000
  const nChats = o.chats ?? 555
  const nPeople = o.people ?? 2241
  const now = o.now ?? Date.now()
  let seed = o.seed ?? 42
  const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32)
  const pick = (n: number) => Math.floor(rnd() * n)
  const wa = fakeWhatsApp(dir)
  const { db } = wa

  const nGroups = Math.floor(nChats / 3)
  const nDms = nChats - nGroups
  const person = (i: number) => `4477${String(100000000 + i).slice(1)}@s.whatsapp.net`
  const chats: { jid: string; pk: number; members: number[] }[] = []
  db.exec('BEGIN')
  for (let i = 0; i < nDms; i++) chats.push({ jid: person(i), pk: wa.chat(person(i), `Person ${i}`), members: [] })
  // Group members come from everyone; the biggest groups have hundreds.
  for (let g = 0; g < nGroups; g++) {
    const jid = `12036300${String(1000000 + g).slice(1)}@g.us`
    const pk = wa.chat(jid, `Group ${g}`, 1)
    const size = g < 5 ? 400 : 3 + pick(40)
    const members: number[] = []
    const first = pick(nPeople)
    for (let k = 0; k < size; k++) members.push(wa.member(jid, person((first + k * 7) % nPeople), `Person ${(first + k * 7) % nPeople}`))
    chats.push({ jid, pk, members })
  }
  // Busy chats first: chat k gets a share like 1/(k+1)^0.9. Shuffled so busy ones aren't all DMs.
  for (let i = chats.length - 1; i > 0; i--) { const j = pick(i + 1); [chats[i], chats[j]] = [chats[j], chats[i]] }
  const weights = chats.map((_, k) => 1 / (k + 1) ** 0.9)
  const sum = weights.reduce((a, b) => a + b, 0)
  const cum: number[] = []
  weights.reduce((a, w, i) => (cum[i] = a + w / sum), 0)
  const chatFor = () => { const r = rnd(); let lo = 0, hi = cum.length - 1; while (lo < hi) { const mid = (lo + hi) >> 1; if (cum[mid] < r) lo = mid + 1; else hi = mid } return chats[lo] }

  const ins = db.query('INSERT INTO ZWAMESSAGE (Z_OPT, ZISFROMME, ZMESSAGETYPE, ZCHATSESSION, ZGROUPMEMBER, ZMESSAGEDATE, ZFROMJID, ZTOJID, ZSTANZAID, ZTEXT) VALUES (2, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
  const last = new Map<number, number>()
  const span = 3 * 365 * DAY
  // Oldest first, as WhatsApp wrote them: row order follows time.
  const times: number[] = []
  for (let i = 0; i < total; i++) times.push(now - Math.floor(rnd() ** 2.2 * span) - 60_000)
  times.sort((a, b) => a - b)
  let text = 0
  for (let i = 0; i < total; i++) {
    const c = chatFor()
    const me = rnd() < 0.35
    const r = rnd()
    const type = r < 0.9 ? 0 : r < 0.94 ? 7 : r < 0.98 ? 1 : 6
    const words = 2 + pick(18)
    let body = ''
    for (let w = 0; w < words; w++) body += (w ? ' ' : '') + WORDS[pick(WORDS.length)]
    const ts = times[i] / 1000 - APPLE_EPOCH
    if (type === 0 || type === 7) text++
    ins.run(me ? 1 : 0, type, c.pk, !me && c.members.length ? c.members[pick(c.members.length)] : null, ts, me ? null : c.jid, me ? c.jid : null, `3EB0BIG${String(i).padStart(8, '0')}`, type === 1 || type === 6 ? null : body)
    last.set(c.pk, ts)
  }
  const upd = db.query('UPDATE ZWACHATSESSION SET ZLASTMESSAGEDATE = ?, ZUNREADCOUNT = ? WHERE Z_PK = ?')
  let k = 0
  for (const [pk, ts] of last) upd.run(ts, k++ % 9 === 0 ? 1 + pick(40) : 0, pk)
  db.exec('COMMIT')
  return { ...wa, total, text, chats: last.size }
}
