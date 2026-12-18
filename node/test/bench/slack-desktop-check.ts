// What the Slack desktop app has cached on this computer, as counts only:
// for a supervised look at real data before trusting the local route. Prints
// no names, no message words, no ids; reads only the IndexedDB blob folder
// (never Cookies or Local Storage) and writes nothing.
//
//   bun test/bench/slack-desktop-check.ts [slack-data-dir]
//
// On macOS 15+, the App Store build's folder (~/Library/Containers/…) makes
// macOS ask before this can read it; the slack.com build's folder doesn't.

import { blobFiles, decodeBlob, findSlackDesktop, readSlackDesktop } from '../../src/bridges/slack-desktop/reader'
import { readFileSync } from 'node:fs'

const dir = process.argv[2] || findSlackDesktop()
if (!dir) { console.log('No Slack desktop data found here.'); process.exit(0) }
const files = blobFiles(dir)
const now = Date.now()
const age = (ms: number) => `${((now - ms) / 86400_000).toFixed(1)} days ago`
console.log(`blob files: ${files.length}, ${(files.reduce((a, f) => a + f.size, 0) / 1e6).toFixed(2)} MB, newest written ${files.length ? age(Math.max(...files.map((f) => f.mtimeMs))) : '-'}`)
for (const f of files) {
  const raw = new Uint8Array(readFileSync(f.path))
  let framing = 'not a state blob'
  try { if (decodeBlob(raw) !== null) framing = `decodes (${raw[1] === 0x11 && raw[2] === 0x02 ? 'Snappy, ' : ''}Blink header ${raw[1]})` } catch (e) { framing = `error: ${(e as Error).message}` }
  console.log(`  ${(f.size / 1e3).toFixed(0)} KB, ${age(f.mtimeMs)}: ${framing}`)
}
const t = performance.now()
const { states, skipped } = readSlackDesktop(dir)
console.log(`decoded in ${(performance.now() - t).toFixed(0)} ms; workspaces: ${states.length}; unreadable blobs: ${skipped.length}${skipped.length ? ` (${[...new Set(skipped.map((s) => s.why))].join('; ')})` : ''}`)
states.forEach((s, i) => {
  const kinds: Record<string, number> = {}
  for (const c of s.channels.values()) kinds[c.kind] = (kinds[c.kind] || 0) + 1
  const per = new Map<string, number>()
  for (const m of s.messages) per.set(m.channel, (per.get(m.channel) || 0) + 1)
  const withMsgs: Record<string, number> = {}
  for (const ch of per.keys()) { const k = s.channels.get(ch)?.kind || '?'; withMsgs[k] = (withMsgs[k] || 0) + 1 }
  const ts = s.messages.map((m) => Number(String(m.ts).split('.')[0]) * 1000).sort((a, b) => a - b)
  const counts = [...per.values()].sort((a, b) => a - b)
  const q = (p: number) => counts.length ? counts[Math.min(counts.length - 1, Math.floor(p * counts.length))] : 0
  const mine = s.messages.filter((m) => m.user === s.user).length
  const replies = s.messages.filter((m) => m.thread_ts && String(m.thread_ts) !== m.ts).length
  const marks = [...s.channels.values()].filter((c) => c.lastRead).length
  console.log(`workspace ${i + 1}: ${s.members.size} people, conversations known ${JSON.stringify(kinds)}, with cached messages ${JSON.stringify(withMsgs)}`)
  console.log(`  messages ${s.messages.length} (yours ${mine}, thread replies ${replies}); per conversation median ${q(0.5)}, 90th ${q(0.9)}, max ${q(1)}`)
  console.log(`  oldest ${ts.length ? age(ts[0]) : '-'}, newest ${ts.length ? age(ts[ts.length - 1]) : '-'}; read marks on ${marks} conversations`)
})
