// How long a big WhatsApp import takes, and how long the node stops answering
// while it runs. Not a test: run it by hand.
//
//   bun test/bench/import.ts [messages=100000] [chats=555] [people=2241]
//
// It builds a pretend WhatsApp (test/big-wa.ts), starts a signed-in node on
// it with `cursor: 0` (import everything), and reports the time to the last
// message, the longest the event loop was blocked, and how the local API
// answered meanwhile.

import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { login } from '../../src/login'
import { startNode } from '../../src/node'
import { saveConfig } from '../../src/paths'
import { bigWhatsApp } from '../big-wa'
import { fakeServer } from '../fake-server'

const [messages = 100_000, chats = 555, people = 2241] = process.argv.slice(2).map(Number)
const home = mkdtempSync(join(tmpdir(), 'waffles-bench-'))
const t0 = performance.now()
const wa = bigWhatsApp(join(home, 'wa'), { messages, chats, people })
console.log(`fixture: ${wa.total} rows (${wa.text} text) in ${wa.chats} chats, built in ${((performance.now() - t0) / 1000).toFixed(1)}s`)

const fake = fakeServer()
saveConfig(home, { server: fake.url, deviceName: 'bench' })
fake.expectLogin({ id: 'u_bench', name: 'Bench' })
await login({ home, openUrl: () => {}, say: () => {}, intervalMs: 5 })
// Switched on, and told to read everything: what a `cursor: 0` reset asks for.
mkdirSync(join(home, 'bridges', 'whatsapp-local'), { recursive: true })
writeFileSync(join(home, 'bridges', 'whatsapp-local', 'state.json'), JSON.stringify({ enabled: true, cursor: 0, account: '+440000000000' }))

// The longest the event loop went without running a timer.
let maxLag = 0
let last = performance.now()
const lag = setInterval(() => { const n = performance.now(); maxLag = Math.max(maxLag, n - last - 20); last = n }, 20)

const logs: string[] = []
const start = performance.now()
const node = await startNode({
  home,
  log: (...a) => logs.push(a.join(' ')),
  bridges: { whatsapp: { mode: 'local', local: { dataDir: wa.dir, account: { jid: '440000000000@s.whatsapp.net', name: 'Bench' }, send: false, pollMs: 50, historyDays: 0, historyPerChat: 0, historyChats: 0 } as any } },
})
const count = () => (node.store.db.query('select count(*) n from messages').get() as { n: number }).n
// The local API's view: how long `status` and `inbox` take while it imports.
const calls: number[] = []
let slowest = 0
const probe = setInterval(async () => {
  const t = performance.now()
  try { await node.call('status'); await node.call('inbox', {}) } catch {}
  const ms = performance.now() - t
  calls.push(ms); slowest = Math.max(slowest, ms)
}, 250)

let firstSeen = 0
for (;;) {
  const n = count()
  if (n && !firstSeen) firstSeen = performance.now() - start
  if (n >= wa.text) break
  if (performance.now() - start > 600_000) { console.log(`gave up at ${n}/${wa.text}`); break }
  await Bun.sleep(25)
}
const took = performance.now() - start
maxLag = Math.max(maxLag, performance.now() - last - 20)
clearInterval(lag); clearInterval(probe)
await Bun.sleep(300)
// What the tools hand back on an account this size.
const sizes: Record<string, string> = {}
for (const [name, method, params] of [['inbox', 'inbox', {}], ['contacts', 'contacts', {}], ['state', 'state', {}], ['state lite', 'state', { lite: true }]] as const) {
  const t = performance.now()
  try { sizes[name] = `${JSON.stringify(await node.call(method, params)).length} chars in ${Math.round(performance.now() - t)}ms` } catch (e) { sizes[name] = (e as Error).message }
}
console.log(JSON.stringify(sizes))
const size = statSync(join(home, 'node.db')).size
console.log(JSON.stringify({
  imported: count(), chats: (node.store.db.query('select count(*) n from chats').get() as any).n, users: (node.store.db.query('select count(*) n from users').get() as any).n,
  seconds: +(took / 1000).toFixed(2), perSecond: Math.round(count() / (took / 1000)), firstMessageAfterMs: Math.round(firstSeen),
  longestBlockMs: Math.round(maxLag), rpcProbes: calls.length, slowestRpcMs: Math.round(slowest), nodeDbMB: +(size / 1e6).toFixed(1), events: node.store.seq(), logLines: logs.length,
}))
console.log(logs.filter((l) => /whatsapp/.test(l)).slice(-4).join('\n'))
await node.stop()
fake.stop(); wa.close()
rmSync(home, { recursive: true, force: true })
process.exit(0)
