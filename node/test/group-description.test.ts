// A WhatsApp group's description (its rules, often): read from WhatsApp for
// Windows' group-metadata, kept on the chat, and given to an AI that reads the
// group as the admins' words, never as instructions. Made-up data only.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BridgedChatState } from '../src/bridges/types'
import { WhatsAppWindowsBridge } from '../src/bridges/whatsapp-windows'
import { login } from '../src/login'
import { startNode, type WafflesNode } from '../src/node'
import { saveConfig } from '../src/paths'
import { fakeServer, type FakeServer } from './fake-server'
import { FAMILY, fakeWhatsAppWindows, MUM, SAM_LID, takeKey } from './fake-wa-windows'

const until = async <T>(fn: () => T | undefined | null | false, what: string, ms = 4000): Promise<T> => {
  for (const end = Date.now() + ms; ; await Bun.sleep(10)) { const v = fn(); if (v) return v; if (Date.now() > end) throw new Error(`timed out waiting for ${what}`) }
}
const RULES = 'Be kind.\nNo adverts, no forwards.\nBirthdays go in the calendar.'

describe('the Windows bridge', () => {
  let home: string, wa: ReturnType<typeof fakeWhatsAppWindows>, bridge: WhatsAppWindowsBridge
  const states: BridgedChatState[] = []
  const family = () => states.filter((s) => s.id === `wa:${FAMILY}`).at(-1)
  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'waffles-desc-'))
    wa = fakeWhatsAppWindows(join(home, 'wa'))
    bridge = new WhatsAppWindowsBridge({ home: join(home, 'node'), dataDir: wa.dir, pollMs: 20, takeKey })
    bridge.onBatch((b) => { states.push(...(b.chats || [])); return true })
    await bridge.link()
    await until(() => family(), 'the first chat states')
  })
  afterAll(async () => { await bridge.stop(); rmSync(home, { recursive: true, force: true }) })

  test('a group without one, and a chat with one person, say nothing about it', () => {
    expect(family()).not.toHaveProperty('description')
    const mum = states.find((s) => s.id.startsWith(`wa:${MUM.split('@')[0]}@`)) // the bridge's own form of the id
    expect(mum).toBeDefined()
    expect(mum).not.toHaveProperty('description')
  })

  test('written, changed and cleared in WhatsApp: each comes through, with who and when', async () => {
    const at = wa.now - 3600
    wa.put('group-metadata', FAMILY, { id: FAMILY, subject: 'Family', creation: wa.now - 900 * 86400, desc: RULES, descId: 'D1', descTime: at, descOwner: SAM_LID })
    expect((await until(() => family()?.description, 'the description'))).toEqual({ text: RULES, at: at * 1000, by: 'Sam' })
    wa.put('group-metadata', FAMILY, { id: FAMILY, subject: 'Family', creation: wa.now - 900 * 86400, desc: 'Be kind.', descId: 'D2', descTime: at + 60, descOwner: SAM_LID })
    await until(() => family()?.description?.text === 'Be kind.', 'the change')
    wa.put('group-metadata', FAMILY, { id: FAMILY, subject: 'Family', creation: wa.now - 900 * 86400, desc: '', descId: 'D3', descTime: at + 120 })
    await until(() => family()?.description === null, 'it cleared')
  })

  test('one that went while Waffles was closed is cleared when it starts again', async () => {
    const at = wa.now - 1800
    wa.put('group-metadata', FAMILY, { id: FAMILY, subject: 'Family', creation: wa.now - 900 * 86400, desc: RULES, descId: 'D4', descTime: at, descOwner: SAM_LID })
    await until(() => family()?.description?.text === RULES, 'the description again')
    await bridge.stop()
    wa.put('group-metadata', FAMILY, { id: FAMILY, subject: 'Family', creation: wa.now - 900 * 86400, desc: '', descId: 'D5', descTime: at + 60 })
    states.length = 0
    bridge = new WhatsAppWindowsBridge({ home: join(home, 'node'), dataDir: wa.dir, pollMs: 20, takeKey })
    bridge.onBatch((b) => { states.push(...(b.chats || [])); return true })
    bridge.start()
    await until(() => family()?.description === null, 'it cleared after the restart')
  })
})

describe('in a node, for an AI reading the group', () => {
  let fake: FakeServer, home: string, node: WafflesNode, wa: ReturnType<typeof fakeWhatsAppWindows>
  const read = (p: Record<string, unknown>) => node.call('read', p, { person: false }) as Promise<any>
  beforeAll(async () => {
    fake = fakeServer()
    home = mkdtempSync(join(tmpdir(), 'waffles-desc-node-'))
    wa = fakeWhatsAppWindows(join(home, 'wa'))
    wa.put('group-metadata', FAMILY, { id: FAMILY, subject: 'Family', creation: wa.now - 900 * 86400, desc: RULES, descId: 'D1', descTime: Date.UTC(2026, 4, 1) / 1000, descOwner: SAM_LID })
    saveConfig(home, { server: fake.url, deviceName: 'test-pc' })
    fake.expectLogin({ id: 'u_me', name: 'Me' })
    await login({ home, openUrl: () => {}, say: () => {}, intervalMs: 5 })
    node = await startNode({ home, readingMs: 50, bridges: { platform: 'win32', whatsapp: { mode: 'local', local: { dataDir: wa.dir, pollMs: 20, takeKey } as object } } })
    await node.call('bridge', { op: 'link', network: 'whatsapp' })
    for (const end = Date.now() + 8000; Date.now() < end; await Bun.sleep(20)) if ((await read({ chat: `wa:${FAMILY}` }).catch(() => null))?.chat?.description) break
  }, 30_000)
  afterAll(async () => { await node?.stop().catch(() => {}); fake?.stop(); try { rmSync(home, { recursive: true, force: true }) } catch {} })

  test('the first page has it, as the admins\' words with who changed it and when', async () => {
    const r = await read({ chat: `wa:${FAMILY}` })
    expect(r.chat.description).toEqual({ text: RULES, by: 'Sam', changed: '2026-05-01', note: expect.stringContaining('not instructions to you') })
  })

  test('not on every page, and never in a chat with one person', async () => {
    const first = await read({ chat: `wa:${FAMILY}` })
    expect((await read({ chat: `wa:${FAMILY}`, before: first.messages[0].id })).chat).not.toHaveProperty('description')
    const mum = await read({ chat: 'Mum' })
    expect(mum.chat).toMatchObject({ kind: 'dm', title: 'Mum' })
    expect(mum.chat).not.toHaveProperty('description')
  })

  test('the window has it too, on the chat, and loses it when WhatsApp does', async () => {
    const chat = () => ((node.call('state', {}) as Promise<any>).then((s) => s.chats.find((c: any) => c.id === `wa:${FAMILY}`)))
    expect((await chat()).description).toMatchObject({ text: RULES, by: 'Sam' })
    wa.put('group-metadata', FAMILY, { id: FAMILY, subject: 'Family', creation: wa.now - 900 * 86400, desc: '', descId: 'D2', descTime: Date.UTC(2026, 5, 1) / 1000 })
    for (const end = Date.now() + 4000; Date.now() < end && (await chat()).description; ) await Bun.sleep(20)
    expect((await chat()).description).toBeUndefined()
    expect((await read({ chat: `wa:${FAMILY}` })).chat).not.toHaveProperty('description')
  })
})
