// How much memory an IndexedDb holds after load(), on a big synthetic store:
// many tables, several versions of each kept record, big records in a store
// that isn't loaded. Prints heap and RSS after a forced GC.
//   bun test/bench/idb-memory.ts [tables=120] [keys=40000] [versions=3]
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makePrefix, openIndexedDb } from '../../src/lib/indexeddb'
import { envelope, writeIndexedDb, writeTable } from '../fixtures/idb-writer'

const [tables = 120, keys = 40000, versions = 3] = process.argv.slice(2).map(Number)
const dir = join(mkdtempSync(join(tmpdir(), 'idb-mem-')), 'https_x_0.indexeddb.leveldb')
writeIndexedDb(dir, [{ id: 1, name: 'db', stores: [{ name: 'small', records: [] }, { name: 'big', records: [] }] }])
const strKey = (s: string) => { const out = [1, s.length]; for (const c of s) out.push(0, c.charCodeAt(0)); return out }
let seq = 1000
const filler = 'x'.repeat(300)
const bigFiller = 'y'.repeat(10_000)
const perTable = Math.ceil((keys * versions) / tables)
let written = 0
for (let t = 0; t < tables; t++) {
  const entries: { key: Uint8Array; value: Uint8Array; seq: number }[] = []
  for (let i = 0; i < perTable && written < keys * versions; i++, written++) {
    const k = written % keys
    entries.push({ key: Uint8Array.from([...makePrefix(1, 1, 1), ...strKey(`k${k}`)]), value: Uint8Array.from([1, ...envelope({ id: k, v: written, text: filler })]), seq: seq++ })
  }
  for (let i = 0; i < 150; i++) entries.push({ key: Uint8Array.from([...makePrefix(1, 2, 1), ...strKey(`b${t}-${i}`)]), value: Uint8Array.from([1, ...envelope({ big: bigFiller })]), seq: seq++ })
  entries.sort((a, b) => Buffer.compare(Buffer.from(a.key), Buffer.from(b.key)))
  writeTable(join(dir, `${String(100 + t).padStart(6, '0')}.ldb`), entries, { snappy: true })
}
const mb = (n: number) => `${(n / 2 ** 20).toFixed(0)} MB`
const { heapStats } = await import('bun:jsc')
const settle = async () => { for (let i = 0; i < 4; i++) { Bun.gc(true); await Bun.sleep(20) } return { heap: heapStats().heapSize, ab: process.memoryUsage().arrayBuffers, rss: process.memoryUsage().rss } }
const holder: { idb: ReturnType<typeof openIndexedDb> | null } = { idb: null }
function load() {
  const t0 = performance.now()
  const idb = openIndexedDb(dir)
  idb.load((db, store) => db === 1 && store === 1)
  let n = 0
  for (const _ of idb.records(1, 1)) n++
  holder.idb = idb
  return { n, ms: performance.now() - t0 }
}
const base = await settle()
const { n, ms } = load()
const held = await settle()
console.log(`${tables} tables, ${keys} keys × ${versions} versions kept + ${tables * 150} big records not loaded; ${n} records; load ${ms.toFixed(0)} ms`)
console.log(`held by the IndexedDb: heap ${mb(held.heap - base.heap)}, array buffers ${mb(held.ab - base.ab)}; RSS ${mb(held.rss)}`)
const t2 = performance.now()
holder.idb!.refresh()
console.log(`refresh with nothing changed: ${(performance.now() - t2).toFixed(1)} ms`)
holder.idb = null
const gone = await settle()
console.log(`after dropping it: heap ${mb(gone.heap - base.heap)}, array buffers ${mb(gone.ab - base.ab)}`)
