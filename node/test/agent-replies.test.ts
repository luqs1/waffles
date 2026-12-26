// "Sam's agent replied": the window hears that another person's agent wrote back
// to the owner's AI, from whom, how many times and when, and never what it said.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { login } from '../src/login'
import { dmId, startNode, type WafflesNode } from '../src/node'
import { saveConfig } from '../src/paths'
import { scriptedHarness } from '../src/agent/harness'
import { fakeServer, type FakeServer } from './fake-server'

delete process.env.WAFFLES_SERVER
delete process.env.WAFFLES_AGENT

const ALICE = { id: 'u_alice', name: 'Alice Ames' }
const BOB = { id: 'u_bob', name: 'Bob Brook' }
const CARA = { id: 'u_cara', name: 'Cara Chen' }
const DAN = { id: 'u_dan', name: 'Dan Diaz' }
const EVE = { id: 'u_eve', name: 'Eve Ennis' }
const FAY = { id: 'u_fay', name: 'Fay Fox' }

type Running = { node: WafflesNode; rpc: (m: string, p?: Record<string, unknown>) => Promise<any> }

async function until<T>(fn: () => T | Promise<T>, what: string, ms = 5000): Promise<NonNullable<T>> {
  const end = Date.now() + ms
  for (;;) {
    let v: T | undefined
    try { v = await fn() } catch {}
    if (v) return v as NonNullable<T>
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await Bun.sleep(15)
  }
}

async function boot(fake: FakeServer, user: { id: string; name: string }): Promise<Running> {
  const home = mkdtempSync(join(tmpdir(), `waffles-replies-${user.id}-`))
  saveConfig(home, { server: fake.url, deviceName: user.id })
  fake.expectLogin(user)
  await login({ home, openUrl: () => {}, say: () => {}, intervalMs: 5 })
  const harness = scriptedHarness(() => {}, async () => ({}))
  const node = await startNode({ home, readingMs: 50, bridges: { whatsapp: false }, agentRuntime: { harness, apiBase: () => '', debounceScale: 0, tickMs: 1e9 } })
  await until(() => node.connected, `${user.name} to connect`)
  await node.flush()
  return { node, rpc: (m, p = {}) => node.call(m, p) as Promise<any> }
}

let fake: FakeServer
let alice: Running, bob: Running, cara: Running, dan: Running, eve: Running, fay: Running
const agentFrom = (r: Running, chat: string, from: string) => r.node.store.messages(chat, 200).filter((m) => m.author === 'agent' && m.from === from).length
// Alice's own AI asks someone's agent; that agent answers `n` times.
async function askAndAnswer(them: Running, who: { id: string }, n: number, ask = { text: 'When is the dinner?' }) {
  const chat = dmId(ALICE.id, who.id)
  const asked = agentFrom(them, chat, ALICE.id), had = agentFrom(alice, chat, who.id)
  await alice.rpc('agent_send', { chat: who.id, ...ask })
  await until(() => agentFrom(them, chat, ALICE.id) > asked, 'the question to arrive')
  for (let i = 0; i < n; i++) {
    await Bun.sleep(5)
    await them.rpc('agent_send', { chat: ALICE.id, text: `SECRET-REPLY-${i}: Friday at 8, at Rosa's.` })
  }
  await until(() => agentFrom(alice, chat, who.id) >= had + n, 'the replies to arrive')
  return chat
}
const replies = async () => (await alice.rpc('agent_replies')) as { on: boolean; items: { chat: string; from: { id: string; name: string }[]; count: number; at: number }[] }
const itemFor = async (chat: string) => (await replies()).items.find((i) => i.chat === chat)

beforeAll(async () => {
  fake = fakeServer()
  ;[alice, bob, cara, dan, eve, fay] = await Promise.all([ALICE, BOB, CARA, DAN, EVE, FAY].map((u) => boot(fake, u)))
  for (const r of [alice, bob, cara, dan, eve, fay]) await r.rpc('contacts')
})

afterAll(async () => {
  for (const r of [alice, bob, cara, dan, eve, fay]) await r.node.stop().catch(() => {})
  fake.stop()
})

describe("a friend's agent replied", () => {
  test('several replies make one line: whose agent, how many, when; never what it said', async () => {
    const chat = await askAndAnswer(bob, BOB, 3)
    const r = await replies()
    expect(r.on).toBe(true)
    const item = r.items.find((i) => i.chat === chat)!
    expect(item.from).toEqual([{ id: BOB.id, name: BOB.name }])
    expect(item.count).toBe(3)
    expect(item.at).toBeGreaterThan(Date.now() - 60_000)
    expect(JSON.stringify(r)).not.toContain('SECRET-REPLY')
    expect(JSON.stringify(r)).not.toContain('Friday')
    // Still nothing for people: no unread.
    expect(alice.node.store.chat(chat)!.unread?.[ALICE.id] || 0).toBe(0)
  })

  test("a note their agent starts, with no question from Alice's AI, isn't a reply", async () => {
    const chat = dmId(ALICE.id, CARA.id)
    await cara.rpc('agent_send', { chat: ALICE.id, text: 'SECRET-REPLY: Cara is in town next week.' })
    await until(() => agentFrom(alice, chat, CARA.id), 'the note to arrive')
    expect(await itemFor(chat)).toBeUndefined()
  })

  test("what Alice's always-on agent asked is its own business: no line", async () => {
    const chat = await askAndAnswer(dan, DAN, 1, { text: 'Is Dan free on Thursday?', intent: 'ask' } as any)
    expect(await itemFor(chat)).toBeUndefined()
  })

  test("it goes when Alice's AI reads the chat, and comes back with the next reply", async () => {
    const chat = await askAndAnswer(eve, EVE, 1)
    expect((await itemFor(chat))?.count).toBe(1)
    await alice.rpc('read', { chat: EVE.id })
    expect(await itemFor(chat)).toBeUndefined()
    await Bun.sleep(5)
    await eve.rpc('agent_send', { chat: ALICE.id, text: 'SECRET-REPLY: one more thing.' })
    await until(() => agentFrom(alice, chat, EVE.id) >= 2, 'the second reply')
    expect((await itemFor(chat))?.count).toBe(1)
  })

  test('marking it read clears it, one chat or all', async () => {
    const chat = await askAndAnswer(fay, FAY, 1)
    expect(await itemFor(chat)).toBeDefined()
    await alice.rpc('agent_replies', { op: 'seen', chat })
    expect(await itemFor(chat)).toBeUndefined()
    await alice.rpc('agent_replies', { op: 'seen' })
    expect((await replies()).items).toEqual([])
  })

  test('it can be switched off, from the window or by the AI through waffles_settings', async () => {
    const chat = await askAndAnswer(bob, BOB, 1, { text: 'And the address?' })
    expect(await itemFor(chat)).toBeDefined()
    expect(await alice.rpc('agent_replies', { op: 'off' })).toEqual({ on: false, items: [] })
    const read = await alice.rpc('settings', { action: 'read' })
    expect(read.settings.find((s: any) => s.key === 'agentReplies').value).toBe(false)
    const on = await alice.rpc('settings', { action: 'change', changes: { agentReplies: true } })
    expect(on.changed).toBe(true)
    expect(on.needsConfirm).toBeUndefined()
    expect((await replies()).on).toBe(true)
    expect(await itemFor(chat)).toBeDefined()
    const off = await alice.rpc('settings', { action: 'change', changes: { agentReplies: false } })
    expect(off.changed).toBe(true)
    expect(await replies()).toEqual({ on: false, items: [] })
  })
})
