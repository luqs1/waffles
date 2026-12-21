// Runs the Windows WhatsApp bridge over a real install and prints only counts
// and timings (never names, numbers or ids): bun test/bench/wa-win-real.ts <IndexedDB dir> [copy-for-refresh-test]
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BridgeBatch } from '../../src/bridges'
import { WhatsAppWindowsBridge } from '../../src/bridges/whatsapp-windows'

const home = mkdtempSync(join(tmpdir(), 'waffles-wawreal-'))
const batches: BridgeBatch[] = []
const t0 = Date.now()
const b = new WhatsAppWindowsBridge({ home, dataDir: process.argv[2], pollMs: 3_600_000, historyDays: 0, log: (...a) => console.log('log:', String(a[0]).replace(/\d{6,}/g, 'N')) })
b.onBatch((x) => { batches.push(x); return true })
const r = await b.link()
console.log('account shape ok:', /^\+\d{8,15}$/.test(String(r.account)), 'link ms', Date.now() - t0)
for (let i = 0; i < 600 && !b.current().imported; i++) await Bun.sleep(100)
console.log('first look ms', Date.now() - t0)
const heap = () => { Bun.gc(true); return Math.round(process.memoryUsage().heapUsed / 1e6) }
console.log('after import: heap MB', heap(), 'rss MB', Math.round(process.memoryUsage().rss / 1e6))
if (process.env.PROFILE) {
  batches.length = 0; console.log('without the batches:', heap())
  ;(b as any).names = null; console.log('and without names:', heap())
  ;(b as any).idb = null; console.log('and without the IndexedDb:', heap())
  await b.stop(); console.log('stopped:', heap()); process.exit(0)
}
const msgs = batches.flatMap((x) => x.messages)
const kinds = new Map<string, number>(); for (const m of msgs) kinds.set(m.text!, (kinds.get(m.text!) || 0) + 1)
const chats = new Map(msgs.map((m) => [m.chat.id, m.chat]))
const dm = [...chats.values()].filter((c) => c.kind === 'dm'), grp = [...chats.values()].filter((c) => c.kind === 'group')
const named = (t: string) => t !== 'WhatsApp' && !/^\+\d+$/.test(t)
const senders = msgs.filter((m) => !m.fromMe).map((m) => m.sender!)
console.log({ messages: msgs.length, fromMe: msgs.filter((m) => m.fromMe).length, chats: chats.size, dms: dm.length, dmsNamed: dm.filter((c) => named(c.title)).length, dmsNumberOnly: dm.filter((c) => /^\+\d+$/.test(c.title)).length, groups: grp.length, groupsNamed: grp.filter((c) => c.title !== 'WhatsApp group').length, sendersNamed: senders.filter((s) => s.name !== 'Someone' && !/^\+\d+$/.test(s.name)).length, sendersWithNumber: senders.filter((s) => s.handle).length, senders: senders.length, replies: msgs.filter((m) => m.replyTo).length, chatStates: batches.flatMap((x) => x.chats || []).length, unreadChats: batches.flatMap((x) => x.chats || []).filter((c) => c.unread > 0).length })
console.log('kinds', Object.fromEntries(kinds))
console.log('status', JSON.stringify({ ...b.current(), account: 'hidden' }))
if (process.argv[3]) {
  // A copy, with one record appended as WhatsApp would: how long does noticing it take?
  const { idbPut } = await import('../fixtures/idb-writer')
  const copy = new WhatsAppWindowsBridge({ home: mkdtempSync(join(tmpdir(), 'waffles-wawcopy-')), dataDir: process.argv[3], pollMs: 3_600_000, historyDays: 1 })
  const got: BridgeBatch[] = []
  copy.onBatch((x) => { got.push(x); return true })
  await copy.link()
  for (let i = 0; i < 600 && !copy.current().imported; i++) await Bun.sleep(100)
  let t = Date.now(); await copy.poll(); console.log('poll, nothing changed:', Date.now() - t, 'ms')
  const now = Math.floor(Date.now() / 1000)
  const v = { id: 'false_447700900999@c.us_BENCH1', type: 'chat', t: now, from: '447700900999@c.us', to: { _serialized: '447700900999@c.us', server: 'c.us', user: '447700900999' } }
  const { openIndexedDb } = await import('../../src/lib/indexeddb')
  const lvl = join(process.argv[3], 'https_web.whatsapp.com_0.indexeddb.leveldb')
  const meta = openIndexedDb(lvl)
  const ms = meta.databases().find((d) => d.name === 'model-storage')!
  idbPut(lvl, ms.id, meta.stores(ms.id).find((x) => x.name === 'message')!.id, v.id, v, 2 ** 40)
  t = Date.now(); const n = await copy.poll(); console.log('poll after one new record:', Date.now() - t, 'ms, new messages:', n, 'found:', got.flatMap((x) => x.messages).some((m) => m.id === 'wa:BENCH1'))
  t = Date.now(); await copy.poll(); console.log('poll again, nothing changed:', Date.now() - t, 'ms')
  await copy.stop()
}
Bun.gc(true)
const mu = process.memoryUsage()
console.log('rss MB', Math.round(mu.rss / 1e6), 'heap used MB', Math.round(mu.heapUsed / 1e6), 'array buffers MB', Math.round(mu.arrayBuffers / 1e6))
await b.stop()
rmSync(home, { recursive: true, force: true })
