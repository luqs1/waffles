// A first WhatsApp import at the owner's size (~190,000 messages), with the
// default bounds (everything), through a real node: how long, how much
// memory, whether the node keeps answering, and that a stop half-way
// carries on from where it was. Fake data only, in a throwaway home.
//   bun test/bench/wa-import-size.ts [messages]
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { login } from '../../src/login'
import { startNode, type WafflesNode } from '../../src/node'
import { saveConfig } from '../../src/paths'
import { bigWhatsApp } from '../big-wa'
import { fakeServer } from '../fake-server'

process.env.WAFFLES_WA_DIR ||= join(tmpdir(), 'waffles-bench-no-whatsapp')
process.env.WAFFLES_MAC_APP = 'none'
process.env.WAFFLES_NO_BROWSER = '1'
delete process.env.WAFFLES_SERVER
const N = Number(process.argv[2]) || 190_000
const ME = '440000000000@s.whatsapp.net'
const fake = fakeServer()
const home = mkdtempSync(join(tmpdir(), 'waffles-bench-import-'))
const t0 = performance.now()
const wa = bigWhatsApp(join(home, 'wa'), { messages: N, chats: 900, people: 3500 })
console.log(`fixture: ${N} messages in ${((performance.now() - t0) / 1000).toFixed(1)}s`)
saveConfig(home, { server: fake.url, deviceName: 'bench' })
fake.expectLogin({ id: 'u_me', name: 'Me' })
await login({ home, openUrl: () => {}, say: () => {}, intervalMs: 5 })
const opts = { home, log: () => {}, bridges: { whatsapp: { mode: 'local' as const, local: { dataDir: wa.dir, account: { jid: ME, name: 'Me' }, send: false, pollMs: 25 } } } }
const until = async (f: () => unknown, ms = 600_000) => { const end = Date.now() + ms; while (!f()) { if (Date.now() > end) throw new Error('timeout'); await Bun.sleep(20) } }

let maxLag = 0, last = performance.now(), slowest = 0
const lag = setInterval(() => { const n = performance.now(); maxLag = Math.max(maxLag, n - last - 10); last = n }, 10)
let node: WafflesNode = await startNode(opts)
const probe = setInterval(async () => { const t = performance.now(); await node.call('status').catch(() => null); slowest = Math.max(slowest, performance.now() - t) }, 50)
const wab = () => node.bridges.get('whatsapp')!.current!()
const start = performance.now()
await until(() => (wab().importing?.done ?? 0) > N / 2)
const half = wab().importing!
console.log(`half way: ${half.done}/${half.total} after ${((performance.now() - start) / 1000).toFixed(1)}s; stopping the node`)
await node.stop()
node = await startNode(opts)
console.log(`restarted: importing ${JSON.stringify(wab().importing)} (carries on, not from 0)`)
await until(() => wab().imported)
const secs = (performance.now() - start) / 1000
clearInterval(lag); clearInterval(probe)
const here = node.store.countsFor('wa:')
const rss = process.memoryUsage().rss / 1024 / 1024
console.log(`done: ${here.messages} messages, ${here.chats} chats in ${secs.toFixed(1)}s (${Math.round(here.messages / secs)} a second); longest event-loop stall ${Math.round(maxLag)} ms; slowest status ${Math.round(slowest)} ms; rss ${Math.round(rss)} MB`)
console.log(`imported: ${JSON.stringify(wab().imported)}`)
await node.stop(); fake.stop(); wa.close()
rmSync(home, { recursive: true, force: true })
