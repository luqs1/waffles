#!/usr/bin/env bun
// A supervised check of the Gmail route against a real account, with nothing
// kept: sign in (Google's consent page opens in the browser), sync the last
// N days into a throwaway folder, run the email bridge over it, print counts
// only (no addresses beyond the domain, no names, no subjects, no words),
// then revoke the access at Google and delete the folder.
//
//   WAFFLES_GMAIL_CLIENT_ID=… WAFFLES_GMAIL_CLIENT_SECRET=… bun run src/bridges/mail/gmail-check.ts [--days 90]
//
// Needs the OAuth client from docs/email-gmail-setup.md. Touches no Waffles
// home, no node, no other app's files.

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openInBrowser } from '../../login'
import { EmailBridge } from '../email'
import { GmailReader, gmailClient } from './gmail'

const arg = (name: string) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined }
const days = Number(arg('--days') || 90)
const client = gmailClient()
if (!client) { console.log('Set WAFFLES_GMAIL_CLIENT_ID (and WAFFLES_GMAIL_CLIENT_SECRET) first: see docs/email-gmail-setup.md.'); process.exit(1) }

const home = mkdtempSync(join(tmpdir(), 'waffles-gmail-check-'))
const quiet = () => {}
const reader = new GmailReader({ home, client, days, log: quiet, syncMs: 3_600_000 })
const bridge = new EmailBridge({ home, readers: [reader], historyDays: days, pollMs: 3_600_000, log: quiet })
const domain = (a: string) => a.replace(/^[^@]*/, '…')
let address = ''
try {
  const { url, done } = await reader.connect()
  console.log('Opening Google to sign in (read-only Gmail). If nothing opens, visit:\n' + url)
  openInBrowser(url)
  address = (await done).address
  console.log(`Signed in: ${domain(address)}. Syncing the last ${days} days…`)
  const t0 = Date.now()
  await reader.sync()
  const tSync = Date.now() - t0

  let messages = 0
  const chats = new Map<string, { kind: string; n: number; fromMe: number }>()
  bridge.onBatch((b) => {
    for (const m of b.messages) {
      messages++
      const c = chats.get(m.chat.id) || { kind: m.chat.kind, n: 0, fromMe: 0 }
      c.n++; if (m.fromMe) c.fromMe++
      chats.set(m.chat.id, c)
    }
    return true
  })
  const t1 = Date.now()
  await bridge.link()
  for (let i = 0; i < 600 && !bridge.current().imported; i++) await Bun.sleep(100)
  const tImport = Date.now() - t1

  // Counts from the cache itself: everything synced, by Gmail's category, and the date range.
  const s = reader.open()
  const all = s.window(null, s.top())
  const cats = new Map<string, number>()
  for (const r of all) { const labels: string[] = JSON.parse((r.ref as { labels: string }).labels); const c = labels.find((l) => l.startsWith('CATEGORY_')) || (labels.includes('SENT') ? 'SENT' : 'NONE'); cats.set(c, (cats.get(c) || 0) + 1) }
  const threads = new Set(all.map((r) => r.thread)).size
  const ts = all.map((r) => r.ts).sort((a, b) => a - b)
  s.close()
  const dms = [...chats.values()].filter((c) => c.kind === 'dm').length
  console.log(JSON.stringify({
    account: domain(address),
    synced: { messages: all.length, threads, from: ts[0] ? new Date(ts[0]).toISOString().slice(0, 10) : null, to: ts.length ? new Date(ts[ts.length - 1]).toISOString().slice(0, 10) : null, seconds: Math.round(tSync / 100) / 10 },
    byGmailCategory: Object.fromEntries([...cats].sort((a, b) => b[1] - a[1])),
    cameIn: { conversations: chats.size, dm: dms, group: chats.size - dms, messages, ownerWroteIn: [...chats.values()].filter((c) => c.fromMe > 0).length, seconds: Math.round(tImport / 100) / 10 },
    leftOutThreads: threads - chats.size,
  }, null, 2))
} finally {
  await bridge.stop()
  if (address) await reader.disconnect(address).catch(() => {}) // revoke at Google, drop the cache
  reader.forgetAll()
  rmSync(home, { recursive: true, force: true })
  console.log('Access revoked and the throwaway folder deleted.')
}
