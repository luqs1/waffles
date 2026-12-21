// Relationship tiers, send limits and server groups (node/src/policy.ts,
// policy-gate.ts), end to end against the fake server.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { login } from '../src/login'
import { dmId, startNode, type WafflesNode } from '../src/node'
import { saveConfig } from '../src/paths'
import { AGENT_LIMITS, HUMAN_LIMITS, RELATIONSHIP_INSTRUCTIONS, TIERS, checkAgentSend, checkHumanSend, lowestTier } from '../src/policy'
import { fakeServer, type FakeServer } from './fake-server'

delete process.env.WAFFLES_SERVER
delete process.env.WAFFLES_AGENT

const ALICE = { id: 'p_alice', name: 'Alice' }
const BOB = { id: 'p_bob', name: 'Bob' }
const CAROL = { id: 'p_carol', name: 'Carol' }

async function until<T>(fn: () => T | Promise<T>, what = 'condition', ms = 4000): Promise<NonNullable<T>> {
  const end = Date.now() + ms
  for (;;) {
    let v: T | undefined
    try { v = await fn() } catch {}
    if (v) return v as NonNullable<T>
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await Bun.sleep(15)
  }
}

async function linkDevice(fake: FakeServer, user: { id: string; name: string }, label: string) {
  const home = mkdtempSync(join(tmpdir(), `waffles-${label}-`))
  saveConfig(home, { server: fake.url, deviceName: label })
  fake.expectLogin(user)
  await login({ home, openUrl: () => {}, say: () => {}, intervalMs: 5 })
  return home
}

type N = { node: WafflesNode; rpc: (m: string, p?: Record<string, unknown>) => Promise<any> }
async function boot(home: string): Promise<N> {
  const node = await startNode({ home, readingMs: 80 })
  await until(() => node.connected, 'node to connect')
  await node.flush()
  return { node, rpc: (m, p = {}) => node.call(m, p) as Promise<any> }
}

describe('policy rules (pure)', () => {
  test('a chat is as open as its least trusted member', () => {
    expect(lowestTier(['close', 'team'])).toBe('team')
    expect(lowestTier(['close', 'acquaintance', 'group'])).toBe('acquaintance')
    expect(lowestTier([])).toBe('acquaintance')
  })

  test('acquaintances get replies only, no files, short messages', () => {
    const base = { tier: 'acquaintance' as const, chars: 100, file: false, sentLastHour: 0, theyAsked: true, name: 'Finn' }
    expect(checkAgentSend(base)).toBeNull()
    expect(checkAgentSend({ ...base, theyAsked: false })?.code).toBe('tier_unprompted')
    expect(checkAgentSend({ ...base, file: true })?.code).toBe('tier_files')
    expect(checkAgentSend({ ...base, chars: AGENT_LIMITS.acquaintance.maxChars + 1 })?.code).toBe('tier_too_long')
    expect(checkAgentSend({ ...base, sentLastHour: AGENT_LIMITS.acquaintance.perHour })?.code).toBe('tier_rate')
    expect(checkAgentSend({ ...base, tier: 'close', theyAsked: false, file: true, chars: 16000 })).toBeNull()
  })

  test('human-stream limits: per chat, fan-out, broadcast, knock once', () => {
    const base = { tier: 'team' as const, name: 'Finn', text: 'hi', dm: true, chat: 'c0', inChatLastHour: 0, chatsLastHour: [], sameTextChats: [], theyNeverWrote: false, weWrote: 3 }
    expect(checkHumanSend(base)).toBeNull()
    expect(checkHumanSend({ ...base, inChatLastHour: HUMAN_LIMITS.perChatPerHour })?.code).toBe('rate_chat')
    expect(checkHumanSend({ ...base, chatsLastHour: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'] })?.code).toBe('rate_fanout')
    expect(checkHumanSend({ ...base, chatsLastHour: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'c0'] })).toBeNull() // the same chat again is fine
    expect(checkHumanSend({ ...base, sameTextChats: ['a', 'b', 'c'] })?.code).toBe('rate_broadcast')
    expect(checkHumanSend({ ...base, tier: 'group', theyNeverWrote: true, weWrote: 1 })?.code).toBe('knock_once')
    expect(checkHumanSend({ ...base, tier: 'team', theyNeverWrote: true, weWrote: 1 })).toBeNull()
  })

  test('the instructions name every tier and the human limits', () => {
    for (const t of TIERS) expect(RELATIONSHIP_INSTRUCTIONS).toContain(`- ${t}:`)
    expect(RELATIONSHIP_INSTRUCTIONS).toContain(`${HUMAN_LIMITS.perChatPerHour} an hour per chat`)
  })
})

describe('the node enforces tiers', () => {
  let fake: FakeServer
  let alice: N, bob: N, carol: N
  let carolHome: string
  const ab = dmId(ALICE.id, BOB.id)
  const ac = dmId(ALICE.id, CAROL.id)

  beforeAll(async () => {
    fake = fakeServer()
    const homes = await Promise.all([linkDevice(fake, ALICE, 'alice'), linkDevice(fake, BOB, 'bob'), linkDevice(fake, CAROL, 'carol')])
    carolHome = homes[2]
    ;[alice, bob, carol] = await Promise.all(homes.map(boot))
  })
  afterAll(async () => {
    for (const n of [alice, bob, carol]) await n.node.stop().catch(() => {})
    fake.stop()
  })

  test('contacts and the inbox carry each person\'s tier; the server can change it', async () => {
    const contacts = await alice.rpc('contacts')
    expect(contacts.find((u: any) => u.id === BOB.id).tier).toBe('team') // nobody chose: the default
    fake.setTier(ALICE.id, BOB.id, 'acquaintance')
    await until(async () => (await alice.rpc('contacts')).find((u: any) => u.id === BOB.id).tier === 'acquaintance', 'tier to arrive')
    await alice.rpc('send', { chat: BOB.id, text: 'hi Bob' }) // typed by Alice: no limits
    expect((await alice.rpc('inbox')).chats.find((c: any) => c.chat === ab).tier).toBe('acquaintance')
  })

  test('a new contact has the tier the server sent from the first look (no team default in between)', async () => {
    const t0 = Date.now()
    fake.addContact(ALICE.id, { id: 'p_dana', name: 'Dana' }, 'group')
    // The first look that sees Dana at all already has her tier: never team, never a default.
    const seen = await until(async () => (await alice.rpc('contacts')).find((u: any) => u.id === 'p_dana'), 'Dana to arrive')
    expect(seen.tier).toBe('group')
    expect(Date.now() - t0).toBeLessThan(1000)
  })

  test('an older server (no tier in the frame): the node refreshes at once, and is never more open than acquaintance meanwhile', async () => {
    fake.addContact(ALICE.id, { id: 'p_eli', name: 'Eli' }, 'group', { frameTier: false })
    const looks: string[] = []
    await until(async () => { const u = (await alice.rpc('contacts')).find((x: any) => x.id === 'p_eli'); if (u) looks.push(u.tier); return u?.tier === 'group' }, 'Eli at group', 2000)
    expect(looks.every((t) => t === 'acquaintance' || t === 'group')).toBe(true)
    expect(looks.at(-1)).toBe('group')
  })

  test('set_tier: the person picks a tier from the sidebar; it is saved on the server', async () => {
    expect(await alice.rpc('set_tier', { user: CAROL.id, tier: 'close' })).toEqual({ user: CAROL.id, tier: 'close' })
    expect((await alice.rpc('contacts')).find((u: any) => u.id === CAROL.id).tier).toBe('close')
    await expect(alice.rpc('set_tier', { user: CAROL.id, tier: 'bestie' })).rejects.toMatchObject({ code: 'bad_request' })
    await expect(alice.rpc('set_tier', { user: 'nobody', tier: 'team' })).rejects.toMatchObject({ code: 'bad_request' })
  })

  test('an acquaintance\'s agent only gets answers, short, and no files', async () => {
    await expect(alice.rpc('agent_send', { chat: ab, text: 'Alice is building a CRM; here is her roadmap…' })).rejects.toMatchObject({ code: 'tier_unprompted' })
    // Bob's agent asks (Bob's tier for Alice is the default, team).
    await bob.rpc('agent_send', { chat: ab, text: 'Does Alice have a public demo link?' })
    await until(async () => (await alice.rpc('read', { chat: ab })).messages.some((m: any) => m.author === 'agent'), 'Bob\'s agent message')
    expect((await alice.rpc('agent_send', { chat: ab, text: 'Yes: https://example.com/demo' })).ok).toBe(true)
    await expect(alice.rpc('agent_send', { chat: ab, text: 'x'.repeat(2500) })).rejects.toMatchObject({ code: 'tier_too_long' })
    await expect(alice.rpc('send_file', { chat: ab, data: Buffer.from('notes').toString('base64'), name: 'notes.txt', to: 'agent', agent: true }))
      .rejects.toMatchObject({ code: 'tier_files' })
    // Closer, and the same sends go.
    fake.setTier(ALICE.id, BOB.id, 'close')
    await until(async () => (await alice.rpc('contacts')).find((u: any) => u.id === BOB.id).tier === 'close', 'close tier')
    expect((await alice.rpc('agent_send', { chat: ab, text: 'x'.repeat(2500) })).ok).toBe(true)
  })

  test('a group-mate who never replied gets one relayed message, then the agent waits', async () => {
    fake.setTier(ALICE.id, CAROL.id, 'group')
    await until(async () => (await alice.rpc('contacts')).find((u: any) => u.id === CAROL.id).tier === 'group', 'group tier')
    expect((await alice.rpc('send', { chat: CAROL.id, text: 'Hi Carol, Alice from the EF group', agent: true })).ok).toBe(true)
    await expect(alice.rpc('send', { chat: ac, text: 'Did you see my message?', agent: true })).rejects.toMatchObject({ code: 'knock_once' })
    await carol.rpc('send', { chat: ac, text: 'hey Alice!' })
    await until(async () => (await alice.rpc('read', { chat: ac })).messages.some((m: any) => m.text === 'hey Alice!'), 'Carol\'s reply')
    expect((await alice.rpc('send', { chat: ac, text: 'Coffee Thursday?', agent: true })).ok).toBe(true)
  })

  test('relayed human messages: per-chat, broadcast and fan-out caps', async () => {
    fake.setTier(ALICE.id, CAROL.id, 'team')
    await until(async () => (await alice.rpc('contacts')).find((u: any) => u.id === CAROL.id).tier === 'team', 'team tier')
    // Two relayed already in this chat (above); fill up to the cap.
    for (let i = 2; i < HUMAN_LIMITS.perChatPerHour; i++) await alice.rpc('send', { chat: ac, text: `note ${i}`, agent: true })
    await expect(alice.rpc('send', { chat: ac, text: 'one more', agent: true })).rejects.toMatchObject({ code: 'rate_chat' })
    expect((await alice.rpc('send', { chat: ac, text: 'typed by Alice herself' })).ok).toBe(true) // the person is never limited

    const groups = await Promise.all(Array.from({ length: 9 }, (_, i) => alice.rpc('create_chat', { members: [CAROL.id], title: `g${i}` })))
    const ids = groups.map((g: any) => g.chat.id)
    for (const id of ids.slice(0, 3)) await alice.rpc('send', { chat: id, text: 'Demo day is Friday 4pm', agent: true })
    await expect(alice.rpc('send', { chat: ids[3], text: 'Demo day is Friday 4pm', agent: true })).rejects.toMatchObject({ code: 'rate_broadcast' })
    // ac + 3 groups so far; 4 more distinct chats reach the fan-out cap of 8.
    for (const id of ids.slice(3, 7)) await alice.rpc('send', { chat: id, text: `hello ${id.slice(0, 4)}`, agent: true })
    await expect(alice.rpc('send', { chat: ids[7], text: 'and you', agent: true })).rejects.toMatchObject({ code: 'rate_fanout' })
  })

  test('server groups become one group chat on every member\'s node, and follow joins and leaves', async () => {
    fake.setGroup({ chat: 'grp:ef', title: 'EF founders', members: [ALICE.id, BOB.id] })
    await until(() => bob.node.call('inbox').then((i: any) => i.chats.find((c: any) => c.chat === 'grp:ef')), 'group chat on Bob')
    await alice.rpc('send', { chat: 'grp:ef', text: 'welcome to the group' })
    await until(async () => (await bob.rpc('read', { chat: 'grp:ef' })).messages.some((m: any) => m.text === 'welcome to the group'), 'group message')

    // Carol joins while her node is off: she gets the chat when it comes back.
    await carol.node.stop()
    fake.setGroup({ chat: 'grp:ef', title: 'EF founders', members: [ALICE.id, BOB.id, CAROL.id] })
    await until(async () => (await alice.rpc('read', { chat: 'grp:ef' })).chat.members.length === 3, 'Alice sees Carol join')
    carol = await boot(carolHome)
    await until(async () => (await carol.rpc('inbox')).chats.find((c: any) => c.chat === 'grp:ef'), 'group chat on Carol')
    await bob.rpc('send', { chat: 'grp:ef', text: 'hi Carol' })
    await until(async () => (await carol.rpc('read', { chat: 'grp:ef' })).messages.some((m: any) => m.text === 'hi Carol'), 'Carol gets group messages')
    // The group's tier is its least trusted member's (Alice: Bob close, Carol team).
    expect((await alice.rpc('inbox')).chats.find((c: any) => c.chat === 'grp:ef').tier).toBe('team')

    // Carol leaves: her chat says so, and the others stop sending to her.
    fake.setGroup({ chat: 'grp:ef', title: 'EF founders', members: [ALICE.id, BOB.id] }, [CAROL.id])
    await until(async () => (await carol.rpc('state')).chats.find((c: any) => c.id === 'grp:ef')?.left, 'Carol has left')
    await until(async () => (await alice.rpc('read', { chat: 'grp:ef' })).chat.members.length === 2, 'Alice sees Carol leave')
  })
})
