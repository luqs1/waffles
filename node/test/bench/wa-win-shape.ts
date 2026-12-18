// Prints the SHAPE of WhatsApp for Windows' IndexedDB (store names, counts,
// field names and value types, id patterns), never a value. For checking the
// reader against a real install: bun test/bench/wa-win-shape.ts <IndexedDB dir>
import { join } from 'node:path'
import { openIndexedDb } from '../../src/lib/indexeddb'

const dir = process.argv[2]
const t0 = Date.now()
const idb = openIndexedDb(join(dir, 'https_web.whatsapp.com_0.indexeddb.leveldb'))
console.log('databases:', idb.databases().map((d) => d.name).join(', '), `(${Date.now() - t0} ms)`, 'damage:', idb.damage.length)
const ms = idb.databases().find((d) => d.name === 'model-storage')!
const stores = new Map(idb.stores(ms.id).map((s) => [s.name, s.id]))
const want = ['message', 'chat', 'contact', 'group-metadata']
idb.load((db, st) => db === ms.id && want.some((w) => stores.get(w) === st))
console.log('loaded in', Date.now() - t0, 'ms; damage', idb.damage.length)
const kind = (v: unknown): string => v === null ? 'null' : v === undefined ? 'undef' : Array.isArray(v) ? 'array' : v instanceof Uint8Array ? 'bytes' : typeof v === 'object' ? `{${Object.keys(v as object).sort().join(',')}}` : typeof v
const idShape = (s: string) => s.replace(/\d+/g, 'N').replace(/[A-F0-9]{12,}/gi, 'HEX').replace(/(?<=_)[A-Za-z0-9]{10,}(?=$|_)/g, 'ID')
for (const name of want) {
  const id = stores.get(name)
  if (!id) { console.log(name, 'missing'); continue }
  let n = 0, bad = 0, maxSeq = 0
  const fields = new Map<string, Map<string, number>>()
  const keyShapes = new Map<string, number>()
  for (const r of idb.records(ms.id, id)) {
    n++
    maxSeq = Math.max(maxSeq, r.seq)
    if (typeof r.key === 'string') { const s = idShape(r.key); keyShapes.set(s, (keyShapes.get(s) || 0) + 1) }
    let v: any
    try { v = r.value() } catch { bad++; continue }
    if (n > 4000 || !v || typeof v !== 'object') continue
    for (const [k, x] of Object.entries(v)) {
      const m = fields.get(k) || new Map(); fields.set(k, m)
      const t = kind(x); m.set(t, (m.get(t) || 0) + 1)
    }
  }
  console.log(`\n${name}: ${n} records, ${bad} undecodable, newest seq ${maxSeq}`)
  console.log('  key shapes:', [...keyShapes].sort((a, b) => b[1] - a[1]).slice(0, 8))
  const keep = name === 'message' ? /^(id|type|t|from|to|author|ack|isNewMsg|star|rowId|msgRowOpaqueData|quotedStanzaID|subtype|invis|broadcast|isMediaMsg|isDocMsg|kind|viewMode)$/ : /./
  for (const [k, m] of fields) if (keep.test(k)) console.log(`  ${k}:`, Object.fromEntries(m))
}
