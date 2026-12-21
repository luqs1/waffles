// Unread for WhatsApp chats read from the Mac app: Waffles shows what
// WhatsApp's own chat list shows (node/src/unread.ts has the rule). Every case
// found in a real account is here on a small synthetic ChatStorage
// (test/fake-wa-local.ts); no real data, and nothing touches the real app.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BridgedChatState } from '../src/bridges'
import { unreadState, WhatsAppLocalBridge } from '../src/bridges/whatsapp-local'
import { login } from '../src/login'
import { startNode, type WafflesNode } from '../src/node'
import { saveConfig } from '../src/paths'
import { applyChatState, badge, clearsHere, unreadTotals } from '../src/unread'
import { fakeServer, type FakeServer } from './fake-server'
import { fakeWhatsApp, type FakeWhatsApp } from './fake-wa-local'

delete process.env.WAFFLES_SERVER
delete process.env.WAFFLES_AGENT
delete process.env.WAFFLES_WA_BIN
delete process.env.WAFFLES_WA_MODE
delete process.env.WAFFLES_WA_AX_BIN

const ME = '447700900000@s.whatsapp.net'
const DM = '447700900111@s.whatsapp.net' // unread DM
const BUSY = '120363000000000001@g.us' // a muted group with thousands unread
const QUIET = '120363000000000002@g.us' // muted, archived and unread
const OLDMUTE = '120363000000000003@g.us' // its mute ran out
const ARCH = '447700900222@s.whatsapp.net' // archived, unread, not muted
const MARKED = '447700900333@s.whatsapp.net' // "marked as unread"
const MINE = '447700900444@s.whatsapp.net' // the last word was mine
const READ = '447700900555@s.whatsapp.net' // read on the phone
const COMMUNITY = '120363000000000009@g.us' // a community's announcements (session type 4)
const DAY = 86400_000

async function until<T>(fn: () => T | Promise<T>, what = 'condition', ms = 5000): Promise<NonNullable<T>> {
  const end = Date.now() + ms
  for (;;) {
    let v: T | undefined
    try { v = await fn() } catch {}
    if (v) return v as NonNullable<T>
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await Bun.sleep(15)
  }
}

function seed(wa: FakeWhatsApp) {
  const t = Date.now() - DAY
  for (const [jid, type] of [[DM, 0], [BUSY, 1], [QUIET, 1], [OLDMUTE, 1], [ARCH, 0], [MARKED, 0], [MINE, 0], [READ, 0], [COMMUNITY, 4], ['status@broadcast', 3], ['120363999@newsletter', 5], ['1700000000@broadcast', 2]] as const) {
    wa.chat(jid, `chat ${jid.slice(-6)}`, type)
    wa.message(jid, 'hello', { ts: t })
  }
  wa.unread(DM, 3)
  wa.unread(BUSY, 9118)
  wa.mute(BUSY)
  wa.unread(QUIET, 626)
  wa.mute(QUIET)
  wa.archive(QUIET)
  wa.unread(OLDMUTE, 4)
  wa.mute(OLDMUTE, Date.now() - DAY)
  wa.unread(ARCH, 30)
  wa.archive(ARCH)
  wa.markUnread(MARKED)
  wa.message(MINE, 'my reply', { fromMe: true, ts: t + 1000 })
  wa.unread(READ, 2)
  wa.unread(COMMUNITY, 5)
  wa.unread('status@broadcast', 40)
  wa.unread('120363999@newsletter', 12)
}

describe('the rule, by itself', () => {
  const NOW = 800_000_000 // Core Data seconds
  test("a chat's state is WhatsApp's row: number, dot, muted, archived", () => {
    expect(unreadState({ unread: 7, archived: 0 }, null, NOW)).toEqual({ unread: 7, archived: false, readThereOnly: true })
    expect(unreadState({ unread: 0, archived: 1 }, null, NOW)).toEqual({ unread: 0, archived: true, readThereOnly: true })
    expect(unreadState({ unread: null, archived: null }, null, NOW)).toEqual({ unread: 0, archived: false, readThereOnly: true })
    // Marked as unread: a dot, not "1".
    expect(unreadState({ unread: -1, archived: 0 }, null, NOW)).toEqual({ unread: 0, archived: false, marked: true, readThereOnly: true })
    // Muted "Always", muted for a while, a mute that ran out.
    expect(unreadState({ unread: 5, archived: 0 }, 63113904000, NOW).muted).toBe(true)
    expect(unreadState({ unread: 5, archived: 0 }, NOW + 60, NOW).muted).toBe(true)
    expect(unreadState({ unread: 5, archived: 0 }, NOW - 60, NOW).muted).toBeUndefined()
  })

  test('the badge: the number, 999+ past that, a dot when marked, nothing when read', () => {
    const c = (unread: number, extra = {}) => ({ unread: { me: unread }, ...extra })
    expect(badge(c(0), 'me')).toBe('')
    expect(badge(c(7), 'me')).toBe('7')
    expect(badge(c(999), 'me')).toBe('999')
    expect(badge(c(9118), 'me')).toBe('999+')
    expect(badge(c(1, { markedUnread: true }), 'me')).toBe('•')
  })

  test('applying a state: marked counts as one unread chat; nothing changed is null', () => {
    const chat = { id: 'wa:x', unread: { me: 0 } }
    const s: BridgedChatState = { id: 'wa:x', unread: 0, marked: true, readThereOnly: true }
    const next = applyChatState(chat, s, 'me')!
    expect(next).toMatchObject({ unread: { me: 1 }, markedUnread: true, readThereOnly: true })
    expect(applyChatState(next, s, 'me')).toBeNull()
    // New messages after the mark: the number replaces the dot.
    expect(applyChatState(next, { ...s, unread: 2, marked: false }, 'me')).toMatchObject({ unread: { me: 2 } })
    expect(applyChatState(next, { ...s, unread: 2, marked: false }, 'me')!.markedUnread).toBeUndefined()
    // Muting alone is a change.
    expect(applyChatState(next, { ...s, muted: true }, 'me')).toMatchObject({ muted: true })
    expect(clearsHere(next)).toBe(false)
    expect(clearsHere({ id: 'waffles', unread: { me: 2 } })).toBe(true)
  })

  test('totals leave out muted and archived chats, and count them apart', () => {
    const chats = [
      { unread: { me: 3 } },
      { unread: { me: 9118 }, muted: true },
      { unread: { me: 626 }, muted: true, archived: true },
      { unread: { me: 30 }, archived: true },
      { unread: { me: 1 }, markedUnread: true },
      { unread: { me: 0 } },
    ]
    expect(unreadTotals(chats, 'me')).toEqual({ chats: 2, messages: 3, muted: 1, archived: 2 })
  })
})

describe('the bridge hands over what WhatsApp shows', () => {
  test('every chat in the list, with muted, archived and marked; statuses, channels, broadcasts and communities left out', async () => {
    const home = mkdtempSync(join(tmpdir(), 'waffles-wau-b-'))
    const wa = fakeWhatsApp(join(home, 'wa'))
    seed(wa)
    const b = new WhatsAppLocalBridge({ home, dataDir: wa.dir, account: { jid: ME }, pollMs: 20, yieldMs: 1 })
    const states = new Map<string, BridgedChatState>()
    b.onBatch((batch) => { for (const s of batch.chats || []) states.set(s.id, s) })
    await b.link()
    await until(() => b.current().status === 'linked' && !b.current().importing && states.size >= 8, 'chat states')
    expect(states.get(`wa:${DM}`)).toMatchObject({ unread: 3, archived: false, readThereOnly: true })
    expect(states.get(`wa:${BUSY}`)).toMatchObject({ unread: 9118, muted: true })
    expect(states.get(`wa:${QUIET}`)).toMatchObject({ unread: 626, muted: true, archived: true })
    expect(states.get(`wa:${OLDMUTE}`)).toMatchObject({ unread: 4 })
    expect(states.get(`wa:${OLDMUTE}`)!.muted).toBeUndefined()
    expect(states.get(`wa:${ARCH}`)).toMatchObject({ unread: 30, archived: true })
    expect(states.get(`wa:${MARKED}`)).toMatchObject({ unread: 0, marked: true })
    expect(states.get(`wa:${MINE}`)).toMatchObject({ unread: 0 })
    for (const jid of [COMMUNITY, 'status@broadcast', '120363999@newsletter', '1700000000@broadcast']) expect(states.has(`wa:${jid}`)).toBe(false)
    // Muting on the phone, with nothing else changing, reaches Waffles too.
    states.clear()
    wa.mute(DM)
    await until(() => states.get(`wa:${DM}`)?.muted, 'the mute', 40_000)
    await b.stop()
    wa.close()
  }, 60_000)
})

describe('through the node', () => {
  let fake: FakeServer
  let wa: FakeWhatsApp
  let home: string
  let node: WafflesNode
  const rpc = (m: string, p: Record<string, unknown> = {}) => node.call(m, p) as Promise<any>
  const chatOf = async (jid: string) => (await rpc('state')).chats.find((c: any) => c.id === `wa:${jid}`)

  beforeAll(async () => {
    fake = fakeServer()
    home = mkdtempSync(join(tmpdir(), 'waffles-wau-node-'))
    wa = fakeWhatsApp(join(home, 'wa'))
    seed(wa)
    saveConfig(home, { server: fake.url, deviceName: 'alice-mac' })
    fake.expectLogin({ id: 'u_alice', name: 'Alice' })
    await login({ home, openUrl: () => {}, say: () => {}, intervalMs: 5 })
    node = await startNode({ home, readingMs: 50, bridges: { whatsapp: { mode: 'local', local: { dataDir: wa.dir, account: { jid: ME, name: 'Alice' }, pollMs: 20 } } } })
    await until(() => node.connected, 'node to connect')
    await rpc('bridge', { op: 'link', network: 'whatsapp' })
    await until(async () => (await chatOf(BUSY))?.unread?.u_alice === 9118 && (await chatOf(MARKED))?.markedUnread, 'the counts')
  })
  afterAll(async () => {
    await node?.stop().catch(() => {})
    fake.stop()
    wa.close()
  })

  test('each chat holds WhatsApp\'s count, mute, archive and mark', async () => {
    expect(await chatOf(DM)).toMatchObject({ unread: { u_alice: 3 }, readThereOnly: true })
    expect((await chatOf(DM)).muted).toBeUndefined()
    expect(await chatOf(BUSY)).toMatchObject({ unread: { u_alice: 9118 }, muted: true })
    expect(await chatOf(QUIET)).toMatchObject({ unread: { u_alice: 626 }, muted: true, archived: true })
    expect(await chatOf(ARCH)).toMatchObject({ unread: { u_alice: 30 }, archived: true })
    expect(await chatOf(MARKED)).toMatchObject({ unread: { u_alice: 1 }, markedUnread: true })
    expect(await chatOf(MINE)).toMatchObject({ unread: { u_alice: 0 } })
    expect(await chatOf(COMMUNITY)).toBeUndefined()
  })

  test('the inbox totals are not swamped by muted or archived chats', async () => {
    const inbox = await rpc('inbox', { limit: 100 })
    // DM 3 + OLDMUTE 4 + READ 2 messages; MARKED is an unread chat with no messages.
    expect(inbox.unread).toEqual({ chats: 4, messages: 9, mutedChats: 1, archivedChats: 2 })
    const busy = inbox.chats.find((c: any) => c.chat === `wa:${BUSY}`)
    expect(busy).toMatchObject({ unread: 9118, muted: true })
    expect(inbox.chats.find((c: any) => c.chat === `wa:${MARKED}`)).toMatchObject({ unread: 1, markedUnread: true })
  })

  test('opening a chat in Waffles leaves WhatsApp\'s count; reading it on the phone clears it', async () => {
    await rpc('mark_read', { chat: `wa:${READ}` })
    await Bun.sleep(100)
    expect((await chatOf(READ)).unread.u_alice).toBe(2)
    wa.unread(READ, 0)
    await until(async () => (await chatOf(READ)).unread.u_alice === 0, 'read on the phone')
    // Marked unread, then opened on the phone: the dot goes.
    wa.unread(MARKED, 0)
    await until(async () => !(await chatOf(MARKED)).markedUnread && (await chatOf(MARKED)).unread.u_alice === 0, 'the mark cleared')
  })

  test('a new message counts as WhatsApp counts it, and replying there clears it', async () => {
    wa.message(MINE, 'you there?', { unread: true })
    await until(async () => (await chatOf(MINE)).unread.u_alice === 1, 'the new unread')
    wa.message(MINE, 'yes', { fromMe: true })
    wa.unread(MINE, 0)
    await until(async () => (await chatOf(MINE)).unread.u_alice === 0, 'my reply clears it')
  })
})
