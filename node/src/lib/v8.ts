// V8's ValueSerializer format, decoding only: what Chromium stores as an
// IndexedDB value (inside Blink's envelope, see ./indexeddb.ts), and what
// node:v8 serialize writes.
//
// Values come back as plain JavaScript: objects as plain objects (null
// prototype), arrays (holes as undefined), Map, Set, Date, bigint, strings,
// numbers, booleans, null, undefined, ArrayBuffer contents as Uint8Array,
// RegExp as { $regexp, flags }, Blink host objects (blob and file
// references) as { $host, ... }. Read-only and bounded: refuses absurd
// lengths rather than allocating them.
//
// Format: v8/src/objects/value-serializer.cc. Cross-checked against
// teamscache (MIT) and ccl_chromium_reader (MIT).

export class V8Error extends Error {}

const MAX_SLOTS = 1 << 22
const MAX_DEPTH = 2000

export type HostObject = { $host: string; [k: string]: unknown }

// What to leave out while decoding, for callers that must never hold some of
// what a value contains (a sign-in token, say):
//   drop(path)   property names from the top: true leaves that property out.
//                Its subtree is still walked (to stay in step with the data),
//                but none of its strings are decoded into JS strings.
//   redact(s)    every string decoded, rewritten before it is used anywhere.
export type V8Options = { host?: (d: V8Reader) => unknown; drop?: (path: readonly string[]) => boolean; redact?: (s: string) => string }

export function deserializeV8(data: Uint8Array, opts: V8Options = {}): unknown {
  const r = new V8Reader(data, opts.host || blinkHostObject, opts)
  if (r.tag() !== 0xff) throw new V8Error('v8: no version header')
  r.version = r.varint()
  return r.object()
}

export class V8Reader {
  pos = 0
  version = 0
  private objects: unknown[] = []
  private slots = 0
  private depth = 0
  private muted = 0 // inside a dropped property: strings are skipped, not decoded
  private path: string[] = []
  constructor(readonly data: Uint8Array, private host: (d: V8Reader) => unknown, private opts: V8Options = {}) {}
  private text(bytes: Uint8Array, decode: (b: Uint8Array) => string): string {
    if (this.muted) return ''
    const s = decode(bytes)
    return this.opts.redact ? this.opts.redact(s) : s
  }

  varint(): number {
    let v = 0
    for (let i = 0, shift = 0; i < 10; i++, shift += 7) {
      if (this.pos >= this.data.length) throw new V8Error('v8: data ends inside a varint')
      const b = this.data[this.pos++]
      v += (b & 0x7f) * 2 ** shift
      if (!(b & 0x80)) return v
    }
    throw new V8Error('v8: varint too long')
  }
  raw(n: number): Uint8Array {
    if (n < 0 || n > this.data.length - this.pos) throw new V8Error(`v8: wanted ${n} bytes, ${this.data.length - this.pos} left`)
    const out = this.data.subarray(this.pos, this.pos + n)
    this.pos += n
    return out
  }
  byte(): number { return this.raw(1)[0] }
  // The next tag, skipping padding; -1 at the end.
  tag(): number {
    while (this.pos < this.data.length) {
      const t = this.data[this.pos++]
      if (t !== 0) return t
    }
    return -1
  }
  peek(): number {
    const at = this.pos
    const t = this.tag()
    this.pos = at
    return t
  }
  private double(): number {
    const b = this.raw(8)
    return new DataView(b.buffer, b.byteOffset, 8).getFloat64(0, true)
  }
  private reserve(n: number) {
    this.slots += n
    if (n > MAX_SLOTS || this.slots > MAX_SLOTS) throw new V8Error('v8: value too large')
  }

  object(): unknown {
    if (++this.depth > MAX_DEPTH) throw new V8Error('v8: nested too deep')
    try {
      const v = this.inner()
      if (this.peek() === 0x56 /* V: a view on the buffer just read */) { this.tag(); return this.view(v) }
      return v
    } finally { this.depth-- }
  }

  private inner(): unknown {
    const t = this.tag()
    switch (t) {
      case 0x5f: // _ undefined
      case 0x2d: // - the hole
        return undefined
      case 0x30: return null // 0
      case 0x54: return true // T
      case 0x46: return false // F
      case 0x79: case 0x78: { const v = t === 0x79; this.objects.push(v); return v } // boxed booleans
      case 0x49: { const u = this.varint(); return u % 2 ? -(u + 1) / 2 : u / 2 } // I: zigzag int32
      case 0x55: return this.varint() // U
      case 0x4e: return this.double() // N
      case 0x6e: { const v = this.double(); this.objects.push(v); return v } // boxed number
      case 0x5a: return this.bigint() // Z
      case 0x7a: { const v = this.bigint(); this.objects.push(v); return v }
      case 0x53: return this.text(this.raw(this.varint()), (b) => new TextDecoder().decode(b)) // S: utf-8
      case 0x22: return this.text(this.raw(this.varint()), latin1) // ": one-byte
      case 0x63: return this.text(this.raw(this.varint()), utf16le) // c: two-byte
      case 0x73: { const v = this.string(); this.objects.push(v); return v } // boxed string
      case 0x44: { const v = new Date(this.double()); this.objects.push(v); return v } // D
      case 0x52: { const v = { $regexp: this.string(), flags: this.varint() }; this.objects.push(v); return v } // R
      case 0x5e: { // ^ a reference to an earlier object
        const id = this.varint()
        if (id >= this.objects.length) throw new V8Error(`v8: reference to unknown object ${id}`)
        return this.objects[id]
      }
      case 0x6f: { // o object
        const o: Record<string, unknown> = Object.create(null)
        this.objects.push(o)
        const n = this.properties(0x7b, (k, v) => { o[String(k)] = v })
        if (this.varint() !== n) throw new V8Error('v8: object property count mismatch')
        return o
      }
      case 0x41: { // A dense array
        const len = this.varint()
        if (len > this.data.length - this.pos) throw new V8Error('v8: dense array longer than the data')
        this.reserve(len)
        const a: unknown[] = new Array(len)
        this.objects.push(a)
        for (let i = 0; i < len; i++) a[i] = this.object()
        this.arrayTail(a, 0x24)
        return a
      }
      case 0x61: { // a sparse array
        const len = this.varint()
        if (len > 1 << 20) throw new V8Error('v8: sparse array too long')
        this.reserve(len)
        const a: unknown[] = new Array(len).fill(undefined)
        this.objects.push(a)
        this.arrayTail(a, 0x40)
        return a
      }
      case 0x3b: { // ; Map
        const m = new Map<unknown, unknown>()
        this.objects.push(m)
        const n = this.properties(0x3a, (k, v) => { m.set(k, v) })
        if (this.varint() !== n * 2) throw new V8Error('v8: map size mismatch')
        return m
      }
      case 0x27: { // ' Set
        const s = new Set<unknown>()
        this.objects.push(s)
        for (;;) {
          const p = this.peek()
          if (p === 0x2c) { this.tag(); break }
          if (p === -1) throw new V8Error('v8: data ends inside a set')
          this.reserve(1)
          s.add(this.object())
        }
        if (this.varint() !== s.size) throw new V8Error('v8: set size mismatch')
        return s
      }
      case 0x42: { const b = this.raw(this.varint()).slice(); this.objects.push(b); return b } // B ArrayBuffer
      case 0x5c: { const v = this.host(this); this.objects.push(v); return v } // \ host object
      case 0x72: return this.error() // r Error
      case -1: throw new V8Error('v8: data ends where a value was expected')
      default: throw new V8Error(`v8: unsupported tag 0x${t.toString(16)} at ${this.pos - 1}`)
    }
  }

  // An Error: its kind, message, stack and cause, as tagged fields until '.'.
  private error(): Error {
    const kinds: Record<number, string> = { 0x45: 'EvalError', 0x52: 'RangeError', 0x46: 'ReferenceError', 0x53: 'SyntaxError', 0x54: 'TypeError', 0x55: 'URIError' }
    const e = new Error()
    this.objects.push(e)
    for (;;) {
      const t = this.byte()
      if (t === 0x2e) return e // .
      if (kinds[t]) e.name = kinds[t]
      else if (t === 0x6d) e.message = this.string() // m
      else if (t === 0x73) e.stack = this.string() // s
      else if (t === 0x63) (e as Error & { cause?: unknown }).cause = this.object() // c
      else throw new V8Error(`v8: unknown error field 0x${t.toString(16)}`)
    }
  }

  private string(): string {
    const v = this.object()
    if (typeof v !== 'string') throw new V8Error('v8: expected a string')
    return v
  }
  private bigint(): bigint {
    const bits = this.varint()
    const b = this.raw(Math.floor(bits / 2))
    let v = 0n
    for (let i = b.length - 1; i >= 0; i--) v = (v << 8n) | BigInt(b[i])
    return bits % 2 ? -v : v
  }
  // key/value pairs up to `end`; returns how many.
  private properties(end: number, add: (k: unknown, v: unknown) => void): number {
    let n = 0
    for (;;) {
      const p = this.peek()
      if (p === end) { this.tag(); return n }
      if (p === -1) throw new V8Error('v8: data ends inside an object')
      this.reserve(2)
      const k = this.object()
      const drop = !this.muted && !!this.opts.drop && this.opts.drop([...this.path, String(k)])
      if (drop) this.muted++
      this.path.push(String(k))
      let v: unknown
      try { v = this.object() } finally { this.path.pop(); if (drop) this.muted-- }
      if (!drop) add(k, v)
      n++
    }
  }
  private arrayTail(a: unknown[], end: number) {
    const n = this.properties(end, (k, v) => {
      const i = typeof k === 'number' ? k : Number(k)
      if (Number.isInteger(i) && i >= 0 && i < a.length) a[i] = v
      else (a as unknown as Record<string, unknown>)[String(k)] = v
    })
    if (this.varint() !== n) throw new V8Error('v8: array property count mismatch')
    this.varint() // length
  }
  private view(buffer: unknown): unknown {
    if (!(buffer instanceof Uint8Array)) throw new V8Error('v8: a view without a buffer')
    const sub = this.byte()
    const offset = this.varint()
    const length = this.varint()
    if (this.version >= 14) this.varint() // flags
    if (offset + length > buffer.length) throw new V8Error('v8: view outside its buffer')
    const bytes = buffer.subarray(offset, offset + length)
    const v = { $view: String.fromCharCode(sub), bytes }
    this.objects.push(v)
    return v
  }
}

const latin1 = (b: Uint8Array) => { let s = ''; for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode(...b.subarray(i, i + 8192)); return s }
const utf16le = (b: Uint8Array) => {
  if (b.length % 2) throw new V8Error('v8: two-byte string with an odd length')
  return new TextDecoder('utf-16le').decode(b)
}

// Blink's own objects inside a V8 value: references to blobs and files kept
// beside the database, and a few others we only need to step over.
export function blinkHostObject(d: V8Reader): HostObject {
  const tag = d.byte()
  switch (tag) {
    case 0x69: return { $host: 'blob', index: d.varint() } // i
    case 0x65: return { $host: 'file', index: d.varint() } // e
    case 0x4c: { // L file list
      const n = d.varint()
      if (n > d.data.length) throw new V8Error('v8: file list too long')
      const list: number[] = []
      for (let i = 0; i < n; i++) list.push(d.varint())
      return { $host: 'files', indexes: list }
    }
    case 0x6e: case 0x4e: { // n / N file system handles
      const name = new TextDecoder().decode(d.raw(d.varint()))
      return { $host: tag === 0x6e ? 'fileHandle' : 'dirHandle', name, token: d.varint() }
    }
    default: throw new V8Error(`v8: unsupported Blink host object 0x${tag.toString(16)}`)
  }
}
