#!/usr/bin/env bun
// See what the scorer makes of this Mac's WhatsApp history, in the terminal:
//   bun run src/relationships/report.ts            counts per tier and the top of each
//   bun run src/relationships/report.ts --top 40   more of each
//   bun run src/relationships/report.ts --who "Ana Lima"   one person, with every signal
// Everything stays on this machine; message text is never read.
//
// On a Mac only Waffles.app's node reads WhatsApp's files (../mac.ts): a
// terminal reading them makes macOS ask about the terminal. So this reads the
// real folder only when you say so (WAFFLES_READ_OTHER_APPS=1, and expect the
// question), or a copy you point it at with --dir.

import { createRelationships, cuts, scoreAll, readWhatsApp, whatsappDir } from './index'
import { otherAppsBlock } from '../mac'

const arg = (name: string) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined }
const top = Number(arg('--top') || 10)
const given = arg('--dir')
const block = given ? null : otherAppsBlock()
if (block) {
  console.error(`Not reading WhatsApp's files from this terminal: on a Mac only Waffles.app reads them, so macOS asks once, not once per program.
  The node's own suggestions are in the tier picker (Waffles window, or the sidebar).
  To run this report anyway: WAFFLES_READ_OTHER_APPS=1 bun run src/relationships/report.ts   (macOS will ask about your terminal)
  Or on a copy: --dir <a copy of ${whatsappDir()}>`)
  process.exit(2)
}
const dir = given || whatsappDir()

if (arg('--who')) {
  const r = createRelationships({ whatsappDir: dir }).forContact({ id: 'cli', name: arg('--who') })
  console.log(JSON.stringify(r, null, 2))
  if (r.suggestion) {
    const snap = readWhatsApp({ dir })
    console.log(JSON.stringify(snap.people.find((p) => p.key === r.suggestion!.matched.key), null, 2))
  }
  process.exit(0)
}

const t0 = Date.now()
const snap = readWhatsApp({ dir })
const all = scoreAll(snap)
const by = new Map(snap.people.map((p) => [p.key, p]))
const day = (ts: number) => new Date(ts).toISOString().slice(0, 10)
console.log(`${snap.people.length} people (+${snap.coMembers.size} seen only in bigger groups), history ${day(snap.window.from)} → ${day(snap.window.to)} (${snap.window.weeks} weeks), read in ${Date.now() - t0} ms`)
console.log('cut-offs', cuts(snap))
const weight = (key: string) => { const p = by.get(key)!; return (p.dm?.twoWayWeeks || 0) * 1e4 + (p.dm ? Math.min(p.dm.sent, p.dm.received) : 0) + p.groups.myRepliesToThem + p.groups.theirRepliesToMe }
for (const tier of ['close', 'team', 'group', 'acquaintance'] as const) {
  const xs = all.filter((s) => s.tier === tier).sort((a, b) => weight(b.key) - weight(a.key))
  const lv = (l: string) => xs.filter((s) => s.level === l).length
  console.log(`\n${tier}: ${xs.length}  (high ${lv('high')}, medium ${lv('medium')}, low ${lv('low')})`)
  for (const s of xs.slice(0, top)) console.log(`  ${s.name.slice(0, 26).padEnd(26)} ${s.confidence.toFixed(2)} ${s.flags.length ? `[${s.flags.join(',')}] ` : ''}${s.reasons.join(' · ')}`)
}
