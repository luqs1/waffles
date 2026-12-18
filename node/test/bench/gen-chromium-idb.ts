// @ts-nocheck
// Makes test/fixtures/chromium-idb/idb.tgz: an IndexedDB written by real
// headless Chromium, with fake data. Needs playwright-core and its headless
// shell (not dependencies of the node; install them in a scratch folder):
//   bun test/bench/gen-chromium-idb.ts <out-dir> && COPYFILE_DISABLE=1 tar --no-mac-metadata -czf idb.tgz -C <out-dir> .
// (on a Mac, without those flags tar adds "._" AppleDouble files that Windows' tar writes out)
import { chromium } from 'playwright-core'
import { mkdtempSync, readdirSync, statSync, cpSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const out = process.argv[2]
const srv = Bun.serve({ port: 0, fetch: () => new Response('<html>ok</html>', { headers: { 'content-type': 'text/html' } }) })
const dir = mkdtempSync(join(tmpdir(), 'chr-'))
const ctx = await chromium.launchPersistentContext(dir, { headless: true, executablePath: `${process.env.HOME}/Library/Caches/ms-playwright/chromium_headless_shell-1228/chrome-headless-shell-mac-arm64/chrome-headless-shell` })
const page = await ctx.newPage()
await page.goto(`http://127.0.0.1:${srv.port}/`)
await page.evaluate(async () => {
  const open = (name: string, up: (db: IDBDatabase) => void) => new Promise<IDBDatabase>((res, rej) => { const r = indexedDB.open(name, 1); r.onupgradeneeded = () => up(r.result); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error) })
  const tx = (db: IDBDatabase, stores: string[], fn: (t: IDBTransaction) => void) => new Promise<void>((res, rej) => { const t = db.transaction(stores, 'readwrite'); fn(t); t.oncomplete = () => res(); t.onerror = () => rej(t.error) })
  const a = await open('chat-cache', (db) => {
    const m = db.createObjectStore('messages', { keyPath: 'id' }); m.createIndex('byConv', 'conv')
    db.createObjectStore('conversations')
  })
  // Bulk: enough to push the log past its size so Chromium writes a sorted table (.ldb), compressed.
  const filler = 'a'.repeat(3200)
  for (let b = 0; b < 3; b++) await tx(a, ['messages'], (t) => { for (let i = 0; i < 500; i++) t.objectStore('messages').put({ id: `m${b}-${i}`, conv: `c${i % 7}`, text: `bulk ${b}-${i} ${filler}`, n: i }) })
  await tx(a, ['conversations'], (t) => {
    const s = t.objectStore('conversations')
    s.put({ title: 'Ünïcödé ✓ 🎉', members: ['a', 'b'] }, 'c1')
    s.put({ title: 'number key' }, 42)
    s.put({ title: 'date key' }, new Date(1700000000000))
    s.put({ title: 'array key' }, ['x', 7])
    s.put({ title: 'to be deleted' }, 'gone')
    s.put({ title: 'first version' }, 'changed')
  })
  await tx(a, ['conversations'], (t) => { const s = t.objectStore('conversations'); s.delete('gone'); s.put({ title: 'second version' }, 'changed') })
  // A value too big to keep inline: Chromium writes it to the .blob folder.
  const big: any = { kind: 'big', items: [] as any[] }
  for (let i = 0; i < 40000; i++) big.items.push({ i, s: "item" })
  await tx(a, ['conversations'], (t) => t.objectStore('conversations').put(big, 'big'))
  const b = await open('other-db', (db) => db.createObjectStore('kv'))
  await tx(b, ['kv'], (t) => t.objectStore('kv').put('just a string', 'k'))
})
await page.waitForTimeout(800)
await ctx.close(); srv.stop(true)
const base = join(dir, 'Default', 'IndexedDB')
for (const d of readdirSync(base)) { const walk = (p: string): string[] => readdirSync(p, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(join(p, e.name)) : [join(p, e.name)]); for (const f of walk(join(base, d))) console.log(statSync(f).size, f.replace(base, '')) }
cpSync(base, out, { recursive: true })
