// Reads a Chromium IndexedDB folder over and over while the browser that owns
// it keeps writing (test/bench/idb-live.html): can another process read the
// files Chromium has open, without errors, and see new rows as they land?
//   bun test/bench/idb-live-check.ts <...\IndexedDB\<origin>.indexeddb.leveldb> [seconds]
import { openIndexedDb } from '../../src/lib/indexeddb'
const dir = process.argv[2]
const secs = Number(process.argv[3] || 30)
const end = Date.now() + secs * 1000
let reads = 0, errors = 0, last = 0, grew = 0, damage = 0
const seen: string[] = []
while (Date.now() < end) {
  try {
    const idb = openIndexedDb(dir)
    const db = idb.databases().find((d) => d.name === 'live-check')
    if (db) {
      const st = idb.stores(db.id).find((s) => s.name === 'rows')!
      idb.load((d, s) => d === db.id && s === st.id)
      let max = 0
      for (const r of idb.records(db.id, st.id)) { const v: any = r.value(); if (v?.n > max) max = v.n }
      if (max > last) grew++
      last = Math.max(last, max)
      damage += idb.damage.filter((d) => !/still being written/.test(d.reason)).length
    }
    reads++
  } catch (e) { errors++; if (seen.length < 5) seen.push((e as Error).message) }
  await Bun.sleep(500)
}
console.log(JSON.stringify({ reads, errors, newestRow: last, readsThatSawNewRows: grew, damage, firstErrors: seen }))
