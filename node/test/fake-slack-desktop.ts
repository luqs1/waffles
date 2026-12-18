// A pretend Slack desktop app's cache for tests: the client state written the
// way Chromium writes a big IndexedDB value (V8 wire format, Blink's v21
// envelope, Snappy). The encoder is the reverse of src/bridges/slack-desktop/
// v8.ts for plain data; the decoder itself is checked against a blob real
// Chromium wrote (test/fixtures/slack-desktop).

import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { BLOB_DIR } from '../src/bridges/slack-desktop/reader'

function varint(n: number, out: number[]) {
  do { let b = n % 128; n = Math.floor(n / 128); if (n) b |= 0x80; out.push(b) } while (n)
}
export function encodeV8(v: unknown): Uint8Array {
  const out: number[] = [0xff, 0x0f]
  const put = (x: unknown) => {
    if (x === undefined) out.push(0x5f)
    else if (x === null) out.push(0x30)
    else if (x === true) out.push(0x54)
    else if (x === false) out.push(0x46)
    else if (typeof x === 'number') {
      if (Number.isInteger(x) && x >= -(2 ** 31) && x < 2 ** 31) { out.push(0x49); varint(x >= 0 ? x * 2 : -x * 2 - 1, out) }
      else { out.push(0x4e); const b = new Uint8Array(8); new DataView(b.buffer).setFloat64(0, x, true); out.push(...b) }
    } else if (typeof x === 'string') {
      if ([...x].every((c) => c.charCodeAt(0) < 256) && x.length === [...x].length) { out.push(0x22); varint(x.length, out); for (const c of x) out.push(c.charCodeAt(0)) }
      else {
        if ((out.length + 1 + varintLen(x.length * 2)) % 2) out.push(0) // V8 aligns two-byte strings
        out.push(0x63); varint(x.length * 2, out)
        for (let i = 0; i < x.length; i++) { const c = x.charCodeAt(i); out.push(c & 0xff, c >> 8) }
      }
    } else if (Array.isArray(x)) {
      out.push(0x41); varint(x.length, out)
      for (const e of x) put(e)
      out.push(0x24); varint(0, out); varint(x.length, out)
    } else if (typeof x === 'object') {
      out.push(0x6f)
      const keys = Object.keys(x as object)
      for (const k of keys) { put(k); put((x as any)[k]) }
      out.push(0x7b); varint(keys.length, out)
    } else throw new Error(`can't encode ${typeof x}`)
  }
  put(v)
  return new Uint8Array(out)
}
const varintLen = (n: number) => { let l = 1; while (n >= 128) { n = Math.floor(n / 128); l++ } return l }

// Snappy with literals only: valid, just not compressed.
function snappyLiterals(src: Uint8Array): Uint8Array {
  const out: number[] = []
  varint(src.length, out)
  for (let i = 0; i < src.length; i += 65536) {
    const n = Math.min(65536, src.length - i)
    out.push(61 << 2, (n - 1) & 0xff, (n - 1) >> 8)
    for (let j = i; j < i + n; j++) out.push(src[j])
  }
  return new Uint8Array(out)
}

// The blob Chromium writes: ff 11 02 + snappy( ff 15 fe <12 bytes> + V8 payload ).
export function slackBlob(state: unknown): Uint8Array {
  const v8 = encodeV8(state)
  const inner = new Uint8Array(15 + v8.length)
  inner.set([0xff, 0x15, 0xfe], 0)
  inner.set(v8, 15)
  const snap = snappyLiterals(inner)
  const out = new Uint8Array(3 + snap.length)
  out.set([0xff, 0x11, 0x02], 0)
  out.set(snap, 3)
  return out
}

export function writeSlackDesktop(dir: string, state: unknown, file = join('1', '00', '2')) {
  const p = join(dir, BLOB_DIR, file)
  mkdirSync(join(p, '..'), { recursive: true })
  writeFileSync(p, slackBlob(state))
}

// A client state in the shape the Slack app keeps.
export type FakeDesktop = { team: string; me: string; state: any; msg(ch: string, m: Record<string, unknown>): any; reply(ch: string, parent: string, m: Record<string, unknown>): any }
let seq = 0
export const dts = (secAgo = 0) => { const ms = Date.now() - secAgo * 1000; return `${Math.floor(ms / 1000)}.${String((ms % 1000) * 1000 + (++seq % 1000)).padStart(6, '0')}` }
export function fakeDesktopState(team = 'T0TEAM', me = 'UME'): FakeDesktop {
  const state: any = {
    bootData: { team_id: team, user_id: me, api_token: 'xoxc-must-never-leave-the-reader' },
    selfTeamIds: { teamId: team },
    teams: { [team]: { id: team, name: 'Acme', domain: 'acme' } },
    channels: {}, members: {}, messages: {}, threads: {},
  }
  return {
    team, me, state,
    msg(ch, m) { const ts = String(m.ts || dts()); (state.messages[ch] ||= {})[ts] = { type: 'message', ts, ...m }; return state.messages[ch][ts] },
    reply(ch, parent, m) {
      const ts = String(m.ts || dts())
      const p = state.messages[ch][parent]
      p.reply_count = (p.reply_count || 0) + 1
      p.latest_reply = ts
      ;((state.threads[ch] ||= {})[parent] ||= { replies: [] }).replies.push({ type: 'message', ts, thread_ts: parent, ...m })
      return ts
    },
  }
}
