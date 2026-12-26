// The shared readers (src/lib) against storage real Chromium wrote, with fake
// data: an IndexedDB from headless Chromium (test/bench/gen-chromium-idb.ts
// made test/fixtures/chromium-idb) and a value Chromium moved to a blob file
// (the Slack desktop app's layout, test/fixtures/slack-desktop), decoded
// exactly as Node's own v8.deserialize decodes it.

import { beforeAll, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { decodeEnvelope, openIndexedDb, type IdbKey } from '../src/lib/indexeddb'
import { LevelDbFolder, newest } from '../src/lib/leveldb'

let ldb = ''
beforeAll(() => {
  const dir = mkdtempSync(join(tmpdir(), 'waffles-idb-'))
  // The archive on stdin, inside the folder: no paths for tar, which on Windows (GNU tar, from Git) takes "C:" for another computer.
  const r = Bun.spawnSync(['tar', '-xzf', '-'], { cwd: dir, stdin: readFileSync(join(import.meta.dir, 'fixtures', 'chromium-idb', 'idb.tgz')) })
  if (r.exitCode !== 0) throw new Error(r.stderr.toString())
  // The folder, not a macOS "._" sidecar of it (some tars write those out as files).
  ldb = join(dir, readdirSync(dir, { withFileTypes: true }).find((e) => e.isDirectory() && e.name.endsWith('.indexeddb.leveldb'))!.name)
})

test('the fixture archive holds no macOS AppleDouble ("._") entries', () => {
  const tar = Bun.gunzipSync(readFileSync(join(import.meta.dir, 'fixtures', 'chromium-idb', 'idb.tgz')))
  const names: string[] = []
  for (let p = 0; p + 512 <= tar.length; ) {
    const name = new TextDecoder().decode(tar.subarray(p, p + 100)).replace(/\0.*$/s, '')
    if (!name) break
    names.push(name)
    const size = parseInt(new TextDecoder().decode(tar.subarray(p + 124, p + 136)).replace(/\0.*$/s, '').trim() || '0', 8)
    p += 512 + Math.ceil(size / 512) * 512
  }
  expect(names.some((n) => n.endsWith('.indexeddb.leveldb/000005.ldb'))).toBe(true)
  expect(names.filter((n) => /(^|\/)\._/.test(n))).toEqual([])
})

const key = (k: IdbKey) => JSON.stringify(k)

describe('an IndexedDB real Chromium wrote', () => {
  test('LevelDB: the log (records split across blocks) and a compressed table, no damage', () => {
    const { records, damage } = new LevelDbFolder(ldb).read()
    expect(damage).toEqual([])
    expect(new Set(records.map((r) => r.file.split('.').pop()))).toEqual(new Set(['log', 'ldb']))
    expect(newest(records).size).toBeLessThan(records.length)
  })

  test('databases and stores by name', () => {
    const idb = openIndexedDb(ldb)
    expect(idb.databases().map((d) => d.name).sort()).toEqual(['chat-cache', 'other-db'])
    const cc = idb.databases().find((d) => d.name === 'chat-cache')!
    expect(cc.origin).toMatch(/^http_127\.0\.0\.1_\d+/)
    expect(idb.stores(cc.id).map((s) => s.name)).toEqual(['messages', 'conversations'])
  })

  test('every key type, the overwrite, the deletion, unicode, and a value in a blob file', () => {
    const idb = openIndexedDb(ldb)
    const cc = idb.databases().find((d) => d.name === 'chat-cache')!
    const conv = idb.stores(cc.id).find((s) => s.name === 'conversations')!.id
    idb.load(() => true)
    const recs = [...idb.records(cc.id, conv)]
    const by = (k: IdbKey) => recs.find((r) => key(r.key) === key(k))
    expect(by('c1')!.value()).toEqual(Object.assign(Object.create(null), { title: 'Ünïcödé ✓ 🎉', members: ['a', 'b'] }))
    expect((by(42)!.value() as any).title).toBe('number key')
    expect((recs.find((r) => r.key instanceof Date)!.key as Date).getTime()).toBe(1700000000000)
    expect((by(['x', 7])!.value() as any).title).toBe('array key')
    expect((by('changed')!.value() as any).title).toBe('second version')
    expect(by('gone')).toBeUndefined()
    expect([...idb.deleted(cc.id, conv)].map((r) => r.key)).toContain('gone')
    const big = by('big')!.value() as any
    expect(big.items.length).toBe(40000)
    expect({ ...big.items[39999] }).toEqual({ i: 39999, s: 'item' })
    expect(idb.damage).toEqual([])
  })

  test('the bulk records, from the log and the table, all decode', () => {
    const idb = openIndexedDb(ldb)
    const cc = idb.databases().find((d) => d.name === 'chat-cache')!
    const store = idb.stores(cc.id).find((s) => s.name === 'messages')!.id
    idb.load((db, s) => db === cc.id && s === store)
    const msgs = [...idb.records(cc.id, store)]
    expect(msgs.length).toBe(1500)
    const m = msgs.find((r) => r.key === 'm1-42')!.value() as any
    expect({ id: m.id, conv: m.conv, n: m.n }).toEqual({ id: 'm1-42', conv: 'c0', n: 42 })
    expect(m.text).toStartWith('bulk 1-42 aaaa')
    for (const r of msgs) r.value() // none throws
    const other = idb.databases().find((d) => d.name === 'other-db')!
    idb.load((db) => db === other.id)
    expect([...idb.records(other.id, 1)].map((r) => [r.key, r.value()])).toEqual([['k', 'just a string']])
  })
})

describe('a blob file real Chromium wrote (the Slack desktop layout)', () => {
  // sha256 of Node's own v8.deserialize of that blob, as JSON (Node v24.15.0).
  const NODE_SHA = '961a7287c535409067c1bdd9c4829fca3e39343947a443c33d287598e14c256a'
  const asJson = (v: unknown) => JSON.stringify(v, (_k, x) => (x instanceof Map ? { map: [...x] } : x instanceof Set ? { set: [...x] } : x === undefined ? '__undef' : x))
  test('decodes exactly as Node decodes it: Snappy, Blink v21 envelope, V8 wire format 16', () => {
    const raw = new Uint8Array(readFileSync(join(import.meta.dir, 'fixtures', 'slack-desktop', 'chromium-v21-snappy.blob')))
    expect([...raw.subarray(0, 3)]).toEqual([0xff, 0x11, 0x02])
    const v = decodeEnvelope(raw) as any
    expect(createHash('sha256').update(asJson(v)).digest('hex')).toBe(NODE_SHA)
    expect(v.misc.shared[0]).toBe(v.misc.shared[1])
  })
})
