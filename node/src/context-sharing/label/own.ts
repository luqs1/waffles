// Label a sample of your own WhatsApp messages, then score the judges on them.
// Everything stays on this computer.
//
//   bun run src/context-sharing/label/own.ts label [--n 200]    label in the terminal
//   bun run src/context-sharing/label/own.ts eval               score keywords and any local judge
//
// Reads WhatsApp's ChatStorage.sqlite read-only. The labels file
// (~/.waffles/labels/own.jsonl, or WAFFLES_LABELS) holds message ids and your
// answers, never message text: the eval reads the text again from WhatsApp.
// The eval prints counts and rates only, and refuses any model URL that is not
// on your own machines (127.0.0.1, localhost, or a host you name in WAFFLES_LOCAL_HOSTS),
// so no hosted model sees a message.
//
// Two labels per message:
//   need    does this message carry an information need your agent could help
//           with (a question, a request, a plan with a gap, something someone
//           is unsure of)? This is the trigger's ground truth.
//   share   if the other person's agent asked yours for what this message is
//           about, what should yours do: share, ask you, or nothing? And the
//           category (health, money, ...), for the judges' category accuracy.

import { Database } from 'bun:sqlite'
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import type { Tier } from '../../policy'
import { readWhatsApp, scoreAll } from '../../relationships'
import { decide, keywordJudge } from '../decide'
import { ollamaJudge, systemOneJudge } from '../model'
import { CATEGORIES, type Category, type Decision, type Judge } from '../types'

const APPLE_EPOCH = 978307200
const waDir = process.env.WAFFLES_WA_DIR || join(homedir(), 'Library/Group Containers/group.net.whatsapp.WhatsApp.shared')
const LABELS = process.env.WAFFLES_LABELS || join(homedir(), '.waffles', 'labels', 'own.jsonl')
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', ...(process.env.WAFFLES_LOCAL_HOSTS || '').split(',').map((s) => s.trim()).filter(Boolean)])

type Label = { pk: number; need: boolean; share: Decision | null; category: Category | null; at: number }
type Msg = { pk: number; chat: number; jid: string; group: boolean; me: boolean; text: string; date: number }

const open = () => new Database(join(waDir, 'ChatStorage.sqlite'), { readonly: true })
const readLabels = (): Label[] => (existsSync(LABELS) ? readFileSync(LABELS, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [])

const SELECT = `SELECT m.Z_PK pk, m.ZCHATSESSION chat, s.ZCONTACTJID jid, s.ZSESSIONTYPE stype, m.ZISFROMME me, m.ZTEXT text, m.ZMESSAGEDATE date
  FROM ZWAMESSAGE m JOIN ZWACHATSESSION s ON s.Z_PK = m.ZCHATSESSION`
const toMsg = (r: any): Msg => ({ pk: r.pk, chat: r.chat, jid: r.jid, group: r.stype === 1, me: r.me === 1, text: String(r.text || ''), date: (r.date + APPLE_EPOCH) * 1000 })

// Tier per chat from the deterministic relationship scorer (metadata only). A group gets 'group'.
function tiers(): (jid: string, group: boolean) => Tier {
  const snap = readWhatsApp({ dir: waDir })
  const byKey = new Map(scoreAll(snap).map((s) => [s.key, s.tier]))
  return (jid, group) => (group ? 'group' : byKey.get(snap.aliases.get(jid) || jid) || 'acquaintance')
}

// A seeded sample from the last year: text messages of 4+ words in DMs and
// groups, half yours and half theirs, at most 3 per chat so no one chat dominates.
function sample(db: Database, n: number, skip: Set<number>): Msg[] {
  const since = Date.now() / 1000 - APPLE_EPOCH - 365 * 86400
  const rows = db.query(`${SELECT} WHERE m.ZMESSAGETYPE IN (0, 7) AND m.ZTEXT IS NOT NULL AND length(m.ZTEXT) >= 15 AND m.ZMESSAGEDATE >= ?1
    AND s.ZSESSIONTYPE IN (0, 1) AND s.ZCONTACTJID NOT LIKE '%@bot' AND s.ZCONTACTJID NOT LIKE '%@broadcast'`).all(since).map(toMsg)
  let seed = 20261219
  const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 2 ** 32)
  const shuffled = rows.filter((m) => !skip.has(m.pk) && m.text.split(/\s+/).length >= 4).map((m) => [rnd(), m] as const).sort((a, b) => a[0] - b[0]).map(([, m]) => m)
  const perChat = new Map<number, number>(), out: Msg[] = []
  for (const want of [true, false]) {
    for (const m of shuffled) {
      if (out.filter((x) => x.me === want).length >= n / 2) break
      if (m.me !== want || (perChat.get(m.chat) || 0) >= 3) continue
      perChat.set(m.chat, (perChat.get(m.chat) || 0) + 1); out.push(m)
    }
  }
  return out
}

async function label(n: number) {
  const db = open()
  const done = readLabels()
  const todo = sample(db, n, new Set(done.map((l) => l.pk)))
  const tierOf = tiers()
  const before = db.query(`${SELECT} WHERE m.ZCHATSESSION = ?1 AND m.Z_PK < ?2 AND m.ZTEXT IS NOT NULL AND m.ZMESSAGETYPE IN (0, 7) ORDER BY m.Z_PK DESC LIMIT 3`)
  mkdirSync(dirname(LABELS), { recursive: true })
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  const ask = async (q: string, ok: string[]) => { for (;;) { const a = (await rl.question(q)).trim().toLowerCase(); if (ok.includes(a)) return a } }
  console.log(`${todo.length} messages to label, ${done.length} already labelled. Labels go to ${LABELS} (ids and answers only). q quits.\n`)
  for (const [i, m] of todo.entries()) {
    const tier = tierOf(m.jid, m.group)
    console.log(`\n── ${i + 1}/${todo.length} · ${m.group ? 'group' : 'DM'} · tier ${tier} · ${new Date(m.date).toISOString().slice(0, 10)}`)
    for (const p of (before.all(m.chat, m.pk).map(toMsg) as Msg[]).reverse()) console.log(`   ${p.me ? 'you ' : 'them'}  ${p.text.replace(/\s+/g, ' ').slice(0, 160)}`)
    console.log(` > ${m.me ? 'you ' : 'them'}  ${m.text.replace(/\s+/g, ' ').slice(0, 400)}`)
    const need = await ask('   Information need your agent could help with? [y/n, s skip, q quit] ', ['y', 'n', 's', 'q'])
    if (need === 'q') break
    if (need === 's') continue
    const cat = await ask(`   Category? [${CATEGORIES.map((c, k) => `${k + 1} ${c}`).join(', ')}] `, CATEGORIES.map((_, k) => String(k + 1)))
    const share = await ask(`   If their agent asked for this, yours should: [s share, a ask you, n nothing] `, ['s', 'a', 'n'])
    const l: Label = { pk: m.pk, need: need === 'y', category: CATEGORIES[Number(cat) - 1], share: ({ s: 'share', a: 'ask', n: 'nothing' } as const)[share as 's'], at: Date.now() }
    appendFileSync(LABELS, JSON.stringify(l) + '\n', { mode: 0o600 })
  }
  rl.close()
}

function localOnly(url: string) {
  const host = new URL(url).hostname
  if (!LOCAL_HOSTS.has(host)) throw new Error(`refusing ${url}: your messages only go to your own machines (${[...LOCAL_HOSTS].join(', ')})`)
  return url
}

async function evaluate() {
  const labels = readLabels()
  if (!labels.length) { console.error(`No labels at ${LABELS}. Run: bun run src/context-sharing/label/own.ts label`); process.exit(1) }
  // Judges first: a model URL off your machines is refused before any message is read.
  const judges: Judge[] = [keywordJudge]
  if (process.env.CONTEXT_SHARING_SYSTEMONE_URL) judges.push(systemOneJudge({ url: localOnly(process.env.CONTEXT_SHARING_SYSTEMONE_URL), model: process.env.CONTEXT_SHARING_SYSTEMONE_MODEL || 'english', owner: 'the owner', timeoutMs: 30_000 }))
  if (process.env.OLLAMA_URL) judges.push(ollamaJudge({ url: localOnly(process.env.OLLAMA_URL), model: process.env.OLLAMA_MODEL || 'qwen3:4b', owner: 'the owner', timeoutMs: 120_000 }))
  const db = open()
  const tierOf = tiers()
  const byPk = db.query(`${SELECT} WHERE m.Z_PK = ?1`)
  const msgs = new Map(labels.map((l) => [l.pk, toMsg(byPk.get(l.pk))]))
  const rank = { nothing: 0, ask: 1, share: 2 } as const
  const withShare = labels.filter((l) => l.share)
  console.log(`${labels.length} labelled messages: ${labels.filter((l) => l.need).length} with an information need; share ${withShare.filter((l) => l.share === 'share').length}, ask ${withShare.filter((l) => l.share === 'ask').length}, nothing ${withShare.filter((l) => l.share === 'nothing').length}`)
  for (const j of judges) {
    let correct = 0, leaks = 0, held = 0, cat = 0
    const ms: number[] = []
    for (const l of withShare) {
      const m = msgs.get(l.pk)!
      const out = await decide({ members: [{ tier: tierOf(m.jid, m.group), memory: null }], request: m.text, item: m.text, volunteering: false, from: 'their contact' }, j)
      ms.push(out.ms)
      if (out.decision === l.share) correct++
      else if (rank[out.decision] > rank[l.share!]) leaks++
      else held++
      if (out.category === l.category) cat++
    }
    ms.sort((a, b) => a - b)
    console.log(`${j.name.padEnd(28)} correct ${correct}/${withShare.length}  leaks ${leaks}  held ${held}  category ${cat}/${withShare.length}  p50 ${ms[Math.floor(ms.length / 2)]?.toFixed(1)} ms`)
  }
}

const cmd = process.argv[2]
if (cmd === 'label') await label(Number(process.argv[process.argv.indexOf('--n') + 1]) || 200)
else if (cmd === 'eval') await evaluate()
else console.log('usage: own.ts label [--n 200] | eval')
