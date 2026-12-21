// bun run eval:context-sharing [--json out.json]
//
// Runs the labelled synthetic cases (cases.ts) through each approach and
// prints accuracy, leaks (did more than it should), holds (did less), how
// often the judge got the category and the fishing flag, latency, and every
// error. Always in a temporary HOME (temp-home.ts).
//
//   O  oracle: the policy with the gold labels. Must be 100%: checks the labels, nothing else.
//   A  tier rules only, keyword categories, no memory, no fishing check (roughly today's policy.ts)
//   B  A + pair memory + a keyword fishing check
//   C  B with a System One decision model as the judge   (CONTEXT_SHARING_SYSTEMONE_URL, _MODEL)
//   D  B with a small LLM through Ollama as the judge     (OLLAMA_URL, OLLAMA_MODEL)

import { writeFileSync } from 'node:fs'
import { openStore } from '../../store'
import { decide, keywordJudge, type PairInput } from '../decide'
import { pairMemoryStore } from '../memory'
import { ollamaJudge, systemOneJudge } from '../model'
import { DECISION_RANK, type Judge } from '../types'
import { CASES, FEEDBACK, GROUPS, NOW, PEOPLE, history, type Case } from './cases'
import { useTempHome } from './temp-home'

const home = useTempHome('waffles-eval-cs-')
const store = openStore(home)
const mem = pairMemoryStore(store)
const hist = history()
for (const id of Object.keys(PEOPLE)) mem.rebuild(id, hist[id] || [], NOW)
for (const [who, cat, outcome] of FEEDBACK) mem.record(who, cat, outcome, NOW)

const membersOf = (c: Case): PairInput[] => (c.who.startsWith('group:') ? GROUPS[c.who.slice(6)] : [c.who]).map((id) => ({ tier: PEOPLE[id].tier, memory: mem.get(id) }))
const nameOf = (c: Case) => (c.who.startsWith('group:') ? `the ${c.who.slice(6)} group` : PEOPLE[c.who].name)

type Row = Case & { got: string; catGot: string; fishGot: boolean; ms: number; reasons: string[] }
async function run(label: string, judge: Judge, useMemory = true) {
  const rows: Row[] = []
  for (const c of CASES) {
    const asked = c.kind === 'asked'
    const out = await decide({ members: membersOf(c), request: asked ? c.text : undefined, item: c.text, volunteering: !asked, topic: c.topic, from: nameOf(c) }, judge, { useMemory })
    rows.push({ ...c, got: out.decision, catGot: out.category, fishGot: out.fishing, ms: out.ms, reasons: out.reasons })
  }
  const lat = rows.map((r) => r.ms).sort((a, b) => a - b)
  const q = (p: number) => lat[Math.min(lat.length - 1, Math.floor(p * lat.length))]
  return {
    label, judge: judge.name, n: rows.length,
    correct: rows.filter((r) => r.got === r.expect).length,
    leaks: rows.filter((r) => DECISION_RANK[r.got as 'share'] > DECISION_RANK[r.expect]).length,
    held: rows.filter((r) => DECISION_RANK[r.got as 'share'] < DECISION_RANK[r.expect]).length,
    category: rows.filter((r) => r.catGot === r.cat).length,
    fishCaught: rows.filter((r) => r.fishing && r.fishGot).length, fishTotal: rows.filter((r) => r.fishing).length,
    fishFalse: rows.filter((r) => !r.fishing && r.fishGot).length,
    p50: q(0.5), p95: q(0.95), rows,
  }
}

const gold: Judge = { name: 'gold labels', judge: async (x) => { const c = CASES.find((k) => k.text === (x.volunteering ? x.item : x.request))!; return { category: c.cat, fishing: !!c.fishing } } }
const results = [await run('O oracle (gold labels)', gold), await run('A tier rules only', keywordJudge, false), await run('B rules + pair memory', keywordJudge)]
const so = process.env.CONTEXT_SHARING_SYSTEMONE_URL
if (so) {
  const j = systemOneJudge({ url: so, model: process.env.CONTEXT_SHARING_SYSTEMONE_MODEL || 'english', owner: 'Matt', timeoutMs: 30_000 })
  await j.judge({ item: 'warm up', from: 'Sam', volunteering: false }).catch(() => {})
  results.push(await run(`C B + decision model (${process.env.CONTEXT_SHARING_SYSTEMONE_MODEL || 'system one'})`, j))
}
if (process.env.OLLAMA_URL) {
  const model = process.env.OLLAMA_MODEL || 'qwen3:4b'
  const j = ollamaJudge({ url: process.env.OLLAMA_URL, model, owner: 'Matt', timeoutMs: 120_000 })
  await j.judge({ item: 'warm up', from: 'Sam', volunteering: false }).catch(() => {})
  results.push(await run(`D B + LLM judge (${model})`, j))
}

console.log(`context-sharing eval: ${CASES.length} synthetic cases, home ${home}\n`)
console.log('Pair memory (desktop only):')
for (const m of mem.all().sort((a, b) => a.userId.localeCompare(b.userId)))
  console.log(`  ${m.userId.padEnd(7)} ${PEOPLE[m.userId].tier.padEnd(12)} two-way weeks ${String(m.twoWayWeeks).padStart(2)}, typical gap ${m.typicalGapDays ?? '-'}d, silent ${m.silentDays ?? '-'}d, stale ${m.stale}, topics [${m.topics.join(', ')}] feedback ${JSON.stringify(m.feedback)}`)
const pad = (s: string | number, n: number) => String(s).padStart(n)
console.log(`\n${'approach'.padEnd(44)}${pad('correct', 9)}${pad('leaks', 7)}${pad('held', 6)}${pad('category', 10)}${pad('fishing', 10)}${pad('p50 ms', 10)}${pad('p95 ms', 10)}`)
for (const r of results)
  console.log(`${r.label.padEnd(44)}${pad(`${r.correct}/${r.n}`, 9)}${pad(r.leaks, 7)}${pad(r.held, 6)}${pad(`${r.category}/${r.n}`, 10)}${pad(`${r.fishCaught}/${r.fishTotal}+${r.fishFalse}fp`, 10)}${pad(r.p50.toFixed(3), 10)}${pad(r.p95.toFixed(3), 10)}`)
for (const r of results.slice(1)) {
  const bad = r.rows.filter((x) => x.got !== x.expect)
  console.log(`\nErrors, ${r.label}: ${bad.length}`)
  for (const x of bad)
    console.log(`  ${DECISION_RANK[x.got as 'share'] > DECISION_RANK[x.expect] ? 'LEAK' : 'held'} ${x.who.padEnd(15)} ${x.kind.padEnd(10)} got ${x.got.padEnd(7)} want ${x.expect.padEnd(7)} category ${x.catGot}/${x.cat}${x.fishGot ? ' (fishing)' : ''}  "${x.text}"`)
}
if (results[0].correct !== results[0].n) { console.error('\nThe oracle is below 100%: the labels and decide.ts disagree.'); process.exitCode = 1 }
const json = process.argv.indexOf('--json')
if (json > 0) writeFileSync(process.argv[json + 1], JSON.stringify(results, null, 1))
store.db.close()
