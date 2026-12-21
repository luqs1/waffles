// Chromium's "blockfile" HTTP cache, read-only.
//
// On Windows, Chromium (and so Electron apps like Discord) keeps its HTTP
// cache in the older blockfile format, not the "simple cache" of one file per
// response that macOS and Linux use (./discord-cache.ts reads that one):
//
//   Cache_Data\index      a hash table of entry addresses
//   Cache_Data\data_0     36-byte blocks (the LRU list; not read here)
//   Cache_Data\data_1     256-byte blocks: entries, and small streams
//   Cache_Data\data_2     1 KB blocks
//   Cache_Data\data_3     4 KB blocks
//   Cache_Data\f_XXXXXX   streams too big for a block file
//
// An entry (EntryStore, 256 bytes in data_1) holds its key (the request URL)
// and the address and size of each stream: 0 the response headers, 1 the body.
// An address is a 32-bit value: bit 31 set when in use, bits 28–30 the file
// type, then either an external file number (type 0) or, for block files, the
// data_N file, how many blocks, and the first block.
//
// The layout is Chromium's net/disk_cache/blockfile/disk_format.h. Nothing
// is written or locked: each file is read whole and parsed in memory.

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const INDEX_MAGIC = 0xc103cac3
const BLOCK_MAGIC = 0xc104cac3
const BLOCK_HEADER = 8192
const ENTRY_KEY_OFFSET = 96
const MAX_CHAIN = 10_000
// Block sizes by file type (1 rankings, 2 256-byte, 3 1 KB, 4 4 KB; 5–7 are v3 bookkeeping).
const BLOCK_SIZE: Record<number, number> = { 1: 36, 2: 256, 3: 1024, 4: 4096, 5: 8, 6: 104, 7: 48 }

export type Addr = number
export const addrInUse = (a: Addr) => (a & 0x80000000) !== 0
export const addrType = (a: Addr) => (a >>> 28) & 7
export const addrFile = (a: Addr) => (addrType(a) === 0 ? a & 0x0fffffff : (a >>> 16) & 0xff)
export const addrBlocks = (a: Addr) => ((a >>> 24) & 3) + 1
export const addrStart = (a: Addr) => a & 0xffff

// Is this folder a blockfile cache (an index file with the blockfile magic)?
export function isBlockfileCache(dir: string): boolean {
  try {
    const p = join(dir, 'index')
    if (!existsSync(p) || !existsSync(join(dir, 'data_1'))) return false
    const b = readFileSync(p)
    return b.length >= 8 && b.readUInt32LE(0) === INDEX_MAGIC
  } catch {
    return false
  }
}

export type BlockEntry = {
  addr: Addr // the entry's own address: stable while the entry lives
  key: string
  created: number // ms since the epoch
  sizes: number[] // the four streams' sizes
  streams: Addr[] // and their addresses
}

// One pass over a blockfile cache folder. Block files are read once per pass.
export class BlockfileReader {
  private files = new Map<string, Buffer | null>()
  constructor(readonly dir: string) {}

  private file(name: string): Buffer | null {
    if (!this.files.has(name)) {
      let b: Buffer | null = null
      try { b = readFileSync(join(this.dir, name)) } catch {}
      this.files.set(name, b)
    }
    return this.files.get(name)!
  }

  // The bytes at an address, `len` long (or the whole run of blocks).
  read(a: Addr, len?: number): Buffer | null {
    if (!addrInUse(a)) return null
    const t = addrType(a)
    if (t === 0) {
      const b = this.file(`f_${addrFile(a).toString(16).padStart(6, '0')}`)
      if (!b) return null
      return len === undefined ? b : b.subarray(0, Math.min(len, b.length))
    }
    const size = BLOCK_SIZE[t]
    if (!size) return null
    const b = this.file(`data_${addrFile(a)}`)
    if (!b || b.length < BLOCK_HEADER || b.readUInt32LE(0) !== BLOCK_MAGIC) return null
    const off = BLOCK_HEADER + addrStart(a) * size
    const run = addrBlocks(a) * size
    const n = len === undefined ? run : Math.min(len, run)
    if (off + n > b.length) return null
    return b.subarray(off, off + n)
  }

  // Every entry in the index, following each bucket's chain.
  entries(): BlockEntry[] {
    const idx = this.file('index')
    if (!idx || idx.length < 368 || idx.readUInt32LE(0) !== INDEX_MAGIC) return []
    const tableLen = idx.readInt32LE(28)
    const headerLen = idx.length - tableLen * 4
    if (tableLen <= 0 || headerLen < 256) return []
    const out: BlockEntry[] = []
    const seen = new Set<Addr>()
    for (let i = 0; i < tableLen; i++) {
      let a = idx.readUInt32LE(headerLen + i * 4)
      let hops = 0
      while (addrInUse(a) && !seen.has(a) && hops++ < MAX_CHAIN) {
        seen.add(a)
        const e = this.entry(a)
        if (!e) break
        if (e.ok) out.push(e.entry)
        a = e.next
      }
    }
    return out
  }

  private entry(a: Addr): { entry: BlockEntry; next: Addr; ok: boolean } | null {
    const b = this.read(a)
    if (!b || b.length < 256) return null
    const next = b.readUInt32LE(4)
    const state = b.readInt32LE(20) // 0 normal, 1 evicted, 2 doomed
    const created = internalTimeToMs(b.readBigUInt64LE(24))
    const keyLen = b.readInt32LE(32)
    const longKey = b.readUInt32LE(36)
    const sizes = [0, 1, 2, 3].map((k) => b.readInt32LE(40 + k * 4))
    const streams = [0, 1, 2, 3].map((k) => b.readUInt32LE(56 + k * 4))
    if (keyLen <= 0 || keyLen > 64 * 1024) return { entry: null as never, next, ok: false }
    let key: string
    if (addrInUse(longKey)) {
      const k = this.read(longKey, keyLen)
      if (!k || k.length < keyLen) return { entry: null as never, next, ok: false }
      key = k.toString('utf8')
    } else {
      if (ENTRY_KEY_OFFSET + keyLen > b.length) return { entry: null as never, next, ok: false }
      key = b.subarray(ENTRY_KEY_OFFSET, ENTRY_KEY_OFFSET + keyLen).toString('utf8')
    }
    return { entry: { addr: a, key, created, sizes, streams }, next, ok: state === 0 }
  }

  // A stream of an entry (0 headers, 1 body), exactly its recorded size.
  stream(e: BlockEntry, i: number): Buffer | null {
    const len = e.sizes[i]
    if (!len || len < 0) return len === 0 ? Buffer.alloc(0) : null
    const b = this.read(e.streams[i], len)
    return b && b.length >= len ? b : null
  }
}

// Chromium's base::Time internal value: microseconds since 1601-01-01 UTC.
const WINDOWS_EPOCH_MS = 11_644_473_600_000n
export function internalTimeToMs(t: bigint): number {
  if (!t) return 0
  return Number(t / 1000n - WINDOWS_EPOCH_MS)
}

