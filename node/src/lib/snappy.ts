// Snappy, decompression only (the raw block format LevelDB and Chromium use).
// https://github.com/google/snappy/blob/main/format_description.txt

const LIMIT = 256 * 1024 * 1024 // refuse to inflate past this

export class SnappyError extends Error {}

function varint(b: Uint8Array, pos: number): [number, number] {
  let v = 0
  for (let i = 0, shift = 0; i < 5; i++, shift += 7) {
    if (pos >= b.length) throw new SnappyError('snappy: data ends inside the length')
    const x = b[pos++]
    v += (x & 0x7f) * 2 ** shift
    if (!(x & 0x80)) return [v, pos]
  }
  throw new SnappyError('snappy: length too long')
}

export function snappyDecompress(src: Uint8Array): Uint8Array {
  let [len, pos] = varint(src, 0)
  if (len > LIMIT) throw new SnappyError(`snappy: ${len} bytes is too large`)
  const out = new Uint8Array(len)
  let o = 0
  while (pos < src.length) {
    const tag = src[pos++]
    const kind = tag & 3
    if (kind === 0) {
      let n = tag >>> 2
      if (n >= 60) {
        const bytes = n - 59
        if (pos + bytes > src.length) throw new SnappyError('snappy: literal length cut short')
        n = 0
        for (let i = 0; i < bytes; i++) n += src[pos + i] * 2 ** (8 * i)
        pos += bytes
      }
      n += 1
      if (pos + n > src.length || o + n > len) throw new SnappyError('snappy: literal runs past the end')
      out.set(src.subarray(pos, pos + n), o)
      pos += n
      o += n
      continue
    }
    let n: number, off: number
    if (kind === 1) {
      if (pos >= src.length) throw new SnappyError('snappy: copy cut short')
      n = ((tag >>> 2) & 7) + 4
      off = ((tag >>> 5) << 8) | src[pos++]
    } else if (kind === 2) {
      if (pos + 2 > src.length) throw new SnappyError('snappy: copy cut short')
      n = (tag >>> 2) + 1
      off = src[pos] | (src[pos + 1] << 8)
      pos += 2
    } else {
      if (pos + 4 > src.length) throw new SnappyError('snappy: copy cut short')
      n = (tag >>> 2) + 1
      off = (src[pos] | (src[pos + 1] << 8) | (src[pos + 2] << 16)) + src[pos + 3] * 2 ** 24
      pos += 4
    }
    if (!off || off > o || o + n > len) throw new SnappyError('snappy: bad copy')
    // Byte by byte: a copy may overlap what it writes (a run).
    for (let i = 0; i < n; i++, o++) out[o] = out[o - off]
  }
  if (o !== len) throw new SnappyError(`snappy: got ${o} bytes, expected ${len}`)
  return out
}
