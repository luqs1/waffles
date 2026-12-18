// Real V8 bytes for the V8 decoder's tests (node/src/lib/v8.ts), written by
// node:v8's serializer (V8 itself). Regenerate: node test/fixtures/v8/gen.mjs
// Each NAME.bin is the serialized value; NAME.json is it in a JSON form the
// test compares against (see `norm` in test/idb.test.ts).
import { serialize } from 'node:v8'
import { writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const out = dirname(fileURLToPath(import.meta.url))
const shared = { id: 'shared' }
const holes = [1, , 3]
const withProps = [1, 2]; withProps.extra = 'x'
const sparse = []; sparse[5] = 'five'
const values = {
  replychain: {
    conversationId: '19:abc@thread.v2', replyChainId: '1768557031836', version: 1768557031836,
    messageMap: {
      '1768557031836': { id: '1768557031836', content: '<div>Hello &amp; welcome</div>', imDisplayName: 'Ann Lee (Org)', originalArrivalTime: 1768557031836, messageType: 'RichText/Html', creator: '8:orgid:aaaa-bbbb', isSentByCurrentUser: false, properties: { edittime: 0 } },
      '1768557031999': { id: '1768557031999', content: 'ünïcödé ✓ emoji 😀 日本語', composetime: '2026-01-16T10:00:00.000Z', messageType: 'Text', isSentByCurrentUser: true },
    },
  },
  scalars: [0, 1, -1, 2147483647, -2147483648, 2147483648, 1.5, -0.25, 1e300, NaN, true, false, null, undefined, '', 'a', 'x'.repeat(300)],
  dates: [new Date(0), new Date(1768557031836)],
  shared: { a: shared, b: shared, list: [shared] },
  holes, withProps, sparse,
  map: new Map([['k', 1], [2, { v: 'two' }]]),
  set: new Set(['a', 2, null]),
  bigint: [0n, 123456789012345678901234567890n, -5n],
  buffer: new Uint8Array([1, 2, 3, 250]).buffer,
  boxed: [Object(5), Object('s'), Object(true)],
  regexp: /ab+c/gi,
  nested: { a: { b: { c: { d: [[[['deep']]]] } } } },
  intKeys: { 1: 'one', 10: 'ten', name: 'n' },
  // Errors without their stack (it would carry this machine's paths).
  error: [Object.assign(new Error('boom'), { stack: undefined }), Object.assign(new TypeError('bad type'), { stack: undefined })].map((e) => (delete e.stack, e)),
}
for (const [name, v] of Object.entries(values)) writeFileSync(join(out, `${name}.bin`), serialize(v))

function norm(v) {
  if (v === undefined) return { $undefined: true }
  if (v === null || typeof v === 'string' || typeof v === 'boolean') return v
  if (typeof v === 'number') return Number.isNaN(v) ? { $nan: true } : Object.is(v, -0) ? { $negzero: true } : v
  if (typeof v === 'bigint') return { $bigint: v.toString() }
  if (v instanceof Date) return { $date: v.getTime() }
  if (v instanceof RegExp) return { $regexp: v.source, flags: v.flags }
  if (v instanceof Error) return { $error: v.message, name: v.name }
  if (v instanceof Uint8Array) return { $bytes: Buffer.from(v).toString('hex') }
  if (v instanceof ArrayBuffer) return { $bytes: Buffer.from(v).toString('hex') }
  if (v instanceof Map) return { $map: [...v].map(([k, x]) => [norm(k), norm(x)]) }
  if (v instanceof Set) return { $set: [...v].map(norm) }
  if (v instanceof Number || v instanceof String || v instanceof Boolean) return norm(v.valueOf())
  if (Array.isArray(v)) { const items = Array.from({ length: v.length }, (_, i) => norm(v[i])); const extra = Object.keys(v).filter((k) => !/^\d+$/.test(k)); return extra.length ? { $array: items, props: Object.fromEntries(extra.map((k) => [k, norm(v[k])])) } : items }
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, norm(x)]))
}
for (const [name, v] of Object.entries(values)) writeFileSync(join(out, `${name}.json`), JSON.stringify(norm(v), null, 1) + '\n')
