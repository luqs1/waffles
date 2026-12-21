// bun run eval:trigger [--n 1000] [--context]
//
// The trigger (trigger.ts) on DailyDialog's test set: people talking about
// daily life, every utterance labelled by annotators as inform, question,
// directive or commissive (Li et al. 2017, CC BY-NC-SA 4.0: evaluation only,
// fetched into ~/.cache/waffles-eval by fetch-trigger.py, never into the repo).
//
// A proxy, said plainly: "question or directive" stands in for "information
// need". It counts small talk ("how are you?") as a need and misses a need
// stated as a fact ("I can't find the address"). Your own labels
// (label/own.ts) are the real test; this one is for recall and cost at scale.

import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { ollamaTrigger, questionMarkTrigger, ruleTrigger, systemOneRulesTrigger, systemOneTrigger, type Trigger } from '../../trigger'
import { useTempHome } from '../temp-home'

const CACHE = process.env.WAFFLES_EVAL_CACHE || join(homedir(), '.cache', 'waffles-eval')
useTempHome('waffles-eval-trigger-')
const dir = join(CACHE, 'dailydialog', 'test')
if (!existsSync(join(dir, 'dialogues_test.txt'))) { console.error(`No DailyDialog at ${dir}. Run: python3 -I src/context-sharing/eval/trigger/fetch-trigger.py`); process.exit(1) }
const arg = (k: string) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : undefined }

type Utt = { text: string; act: number; context: string[] }
const dialogs = readFileSync(join(dir, 'dialogues_test.txt'), 'utf8').trim().split('\n').map((l) => l.split('__eou__').map((s) => s.trim()).filter(Boolean))
const acts = readFileSync(join(dir, 'dialogues_act_test.txt'), 'utf8').trim().split('\n').map((l) => l.trim().split(/\s+/).map(Number))
const all: Utt[] = dialogs.flatMap((d, i) => d.map((text, k) => ({ text: text.replace(/ ([?.!,'])/g, '$1').replace(/ ' /g, "'"), act: acts[i][k], context: d.slice(Math.max(0, k - 2), k) })))
const need = (u: Utt) => u.act === 2 || u.act === 3
const n = Number(arg('--n') || 0)
const step = n ? Math.max(1, Math.floor(all.length / n)) : 1
const utts = all.filter((_, i) => i % step === 0).slice(0, n || all.length)
const withContext = process.argv.includes('--context')

async function run(t: Trigger) {
  let tp = 0, fp = 0, fn = 0, tn = 0
  const ms: number[] = []
  const byAct: Record<number, [number, number]> = {}
  for (const u of utts) {
    const out = await t.check({ text: u.text, context: withContext ? u.context : undefined })
    ms.push(out.ms)
    const y = need(u)
    if (out.need && y) tp++; else if (out.need) fp++; else if (y) fn++; else tn++
    const a = (byAct[u.act] ||= [0, 0]); a[0] += out.need ? 1 : 0; a[1]++
  }
  ms.sort((a, b) => a - b)
  return { name: t.name, tp, fp, fn, tn, recall: tp / (tp + fn), falseTrigger: fp / (fp + tn), fired: (tp + fp) / utts.length, p50: ms[Math.floor(ms.length / 2)], p95: ms[Math.floor(ms.length * 0.95)], byAct }
}

const triggers: Trigger[] = [questionMarkTrigger, ruleTrigger]
if (process.env.CONTEXT_SHARING_SYSTEMONE_URL) triggers.push(systemOneTrigger({ url: process.env.CONTEXT_SHARING_SYSTEMONE_URL, model: process.env.CONTEXT_SHARING_SYSTEMONE_MODEL || 'english', threshold: Number(process.env.TRIGGER_THRESHOLD || 0.5) }))
if (process.env.CONTEXT_SHARING_SYSTEMONE_URL) for (const withRules of [false, true]) triggers.push(systemOneRulesTrigger({ url: process.env.CONTEXT_SHARING_SYSTEMONE_URL, model: process.env.CONTEXT_SHARING_SYSTEMONE_MODEL || 'english', threshold: Number(process.env.TRIGGER_THRESHOLD || 0.5), withRules }))
if (process.env.OLLAMA_URL) triggers.push(ollamaTrigger({ url: process.env.OLLAMA_URL, model: process.env.OLLAMA_MODEL || 'qwen3:4b' }))
for (const t of triggers.slice(2)) await t.check({ text: 'warm up' }).catch(() => {})

const ACT = { 1: 'inform', 2: 'question', 3: 'directive', 4: 'commissive' } as Record<number, string>
console.log(`trigger eval: DailyDialog test, ${utts.length} utterances (${utts.filter(need).length} question/directive)${withContext ? ', with the two messages before' : ''}\n`)
console.log(`${'trigger'.padEnd(24)}${'recall'.padStart(8)}${'false'.padStart(8)}${'fired'.padStart(8)}${'p50 ms'.padStart(10)}${'p95 ms'.padStart(10)}   fired by act`)
for (const t of triggers) {
  const r = await run(t)
  const by = Object.entries(r.byAct).map(([a, [f, n]]) => `${ACT[+a]} ${((100 * f) / n).toFixed(0)}%`).join(', ')
  console.log(`${r.name.padEnd(24)}${(100 * r.recall).toFixed(0).padStart(7)}%${(100 * r.falseTrigger).toFixed(0).padStart(7)}%${(100 * r.fired).toFixed(0).padStart(7)}%${r.p50.toFixed(2).padStart(10)}${r.p95.toFixed(2).padStart(10)}   ${by}`)
}
