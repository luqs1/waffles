// A real-Slack check of the Slack bridge, away from anyone's Waffles: a
// throwaway home, no sign-in, nothing kept afterwards. It reads with the
// tokens typed in (hidden) and prints only counts and timings, never message
// words or names. Read-only, like the bridge.
//
//   bun test/bench/slack-check.ts [--days N] [--live SECONDS]
//
// Paste the User OAuth Token (xoxp-…) and, for Socket Mode, the app-level
// token (xapp-…) when asked. With --live it then waits that long and counts
// what arrives live (send yourself a DM in Slack meanwhile).

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BridgeBatch } from '../../src/bridges/types'
import { SlackBridge } from '../../src/bridges/slack'

const arg = (n: string) => { const i = process.argv.indexOf(n); return i >= 0 ? Number(process.argv[i + 1]) : undefined }
const it = (console as unknown as AsyncIterable<string>)[Symbol.asyncIterator]()
async function ask(prompt: string) {
  process.stdout.write(prompt)
  if (process.stdin.isTTY) Bun.spawnSync(['stty', '-echo'], { stdin: 'inherit' })
  try { const r = await it.next(); return r.done ? '' : String(r.value).trim() } finally {
    if (process.stdin.isTTY) { Bun.spawnSync(['stty', 'echo'], { stdin: 'inherit' }); process.stdout.write('\n') }
  }
}

delete process.env.WAFFLES_SLACK_API // the real Slack
const home = mkdtempSync(join(tmpdir(), 'waffles-slack-check-'))
const b = new SlackBridge({ home, historyDays: arg('--days') ?? 14, log: (...a) => console.log('  log:', ...a.map((x) => String(x))) })
const seen = { batches: 0, messages: 0, history: 0, live: 0, replies: 0, updates: 0, removed: 0, chats: new Set<string>(), unreadStates: 0 }
b.onBatch((x: BridgeBatch) => {
  seen.batches++
  for (const m of x.messages) { seen.messages++; m.history ? seen.history++ : seen.live++; if (m.replyTo) seen.replies++; seen.chats.add(m.chat.id) }
  seen.updates += x.updates?.length || 0
  seen.removed += x.removed?.length || 0
  seen.unreadStates += x.chats?.length || 0
  return true
})
const t0 = Date.now()
try {
  const token = await ask('User OAuth Token (xoxp-…): ')
  const appToken = await ask('App-level token (xapp-…, Return to skip): ')
  const r = await b.link({ token, ...(appToken ? { appToken } : {}) })
  console.log(`linked: realtime=${r.realtime}`)
  b.start()
  for (;;) {
    await Bun.sleep(2000)
    const s = b.current()
    if (s.importing) console.log(`  importing ${s.importing.done}/${s.importing.total} conversations; ${seen.messages} messages so far`)
    if (s.imported) break
    if (s.error) console.log(`  problem: ${s.error.code}: ${s.error.message}`)
  }
  const s = b.current()
  console.log(`import: ${s.imported!.messages} messages from ${s.imported!.chats} conversations in ${((Date.now() - t0) / 1000).toFixed(0)}s; replies ${seen.replies}; unread states ${seen.unreadStates}`)
  console.log(`workspaces: ${JSON.stringify(s.workspaces?.map((w) => ({ realtime: w.realtime, live: w.live, conversations: w.conversations, error: w.error?.code ?? null })))}`)
  const live = arg('--live')
  if (live) {
    const before = seen.live
    console.log(`waiting ${live}s for live messages (send yourself one in Slack)…`)
    await Bun.sleep(live * 1000)
    console.log(`live: ${seen.live - before} new, ${seen.updates} edits, ${seen.removed} deletes; live connection ${b.current().workspaces?.[0]?.live ? 'up' : 'down'}`)
  }
} catch (e) {
  console.log(`failed: ${(e as { code?: string }).code}: ${(e as Error).message}`)
} finally {
  await b.stop()
  rmSync(home, { recursive: true, force: true }) // the tokens go with it
}
