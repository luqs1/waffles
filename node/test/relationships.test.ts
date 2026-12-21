// Relationship signals and tier suggestions from a WhatsApp database
// (node/src/relationships/), against a small made-up one (fake-wa-db.ts).

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { login } from '../src/login'
import { startNode, type YapNode } from '../src/node'
import { saveConfig } from '../src/paths'
import { createRelationships, cuts, findPerson, maskNumber, normName, readWhatsApp, scoreAll, type Suggestion, type WaSnapshot } from '../src/relationships'
import { quotedJid } from '../src/relationships/whatsapp'
import { fakeServer, type FakeServer } from './fake-server'
import { fakeWhatsAppDir, ME, NOW, P, SECRET } from './fake-wa-db'

delete process.env.WAFFLES_SERVER
delete process.env.WAFFLES_AGENT

let dir: string
let snap: WaSnapshot
let all: Suggestion[]
const who = (key: string) => snap.people.find((p) => p.key === key)!
const sug = (key: string) => all.find((s) => s.key === key)!
const sha = (f: string) => createHash('sha256').update(readFileSync(f)).digest('hex')

beforeAll(() => {
  dir = fakeWhatsAppDir()
  snap = readWhatsApp({ dir, now: NOW, utcOffsetMin: 0 })
  all = scoreAll(snap)
})

describe('reading WhatsApp', () => {
  test('one person per human: phone and lid chats merge, with the saved name', () => {
    const ana = who(P.ana.phone)
    expect(ana.jids.sort()).toEqual([P.ana.phone, P.ana.lid].sort())
    expect(snap.people.filter((p) => p.name === 'Ana Lima')).toHaveLength(1)
    expect(ana.saved).toBe(true)
    expect(ana.phone).toBe(P.ana.phone.split('@')[0]!)
    expect(ana.dm).toMatchObject({ sent: 150, received: 150, twoWayWeeks: 30, twoWayDays: 30 })
    expect(snap.aliases.get(P.ana.lid)).toBe(P.ana.phone)
  })

  test('it works out who "me" is, and leaves me out', () => {
    expect(snap.own).toContain(ME.lid)
    expect(snap.own).toContain(ME.phone) // the notes-to-self chat pairs my lid with my number
    expect(snap.people.some((p) => p.jids.includes(ME.lid) || p.jids.includes(ME.phone))).toBe(false)
  })

  test('direct-chat signals: who starts, how fast, when', () => {
    const ben = who(P.ben.phone).dm!
    expect(ben).toMatchObject({ sent: 32, received: 32, conversations: 8, startedByThem: 8, startedByMe: 0, myReplies: 32, ignoredByMe: 0 })
    expect(ben.myReplyMedianSec).toBe(60)
    expect(ben.workHoursShare).toBe(1)
    expect(who(P.ana.phone).dm!.weekendShare).toBe(1)
    // System notices and call notices are not messages.
    expect(who(P.ana.phone).dm!.sent + who(P.ana.phone).dm!.received).toBe(300)
    const shop = who(P.shop.phone)
    expect(shop.business).toBe(true)
    expect(shop.dm).toMatchObject({ sent: 0, received: 20, ignoredByMe: 20 })
    const gus = who(P.gus.phone).dm!
    expect(gus.recent90).toBe(0)
    expect(Math.round((NOW - gus.lastTwoWayAt) / 86400_000)).toBeGreaterThan(170)
  })

  test('calls: history and chat notices, the same call counted once', () => {
    expect(who(P.ana.phone).calls).toMatchObject({ total: 6, connected: 5, talkSec: 1500 })
    expect(who(P.fay.phone).calls).toMatchObject({ total: 8, connected: 5, weeks: 5 })
  })

  test('groups: sizes, who replies to whom, and groups I have left do not count', () => {
    const dev = who(P.dev.phone)
    expect(dev.dm).toBeNull()
    expect(dev.groups).toMatchObject({ shared: 1, small: 1, smallest: 5, myRepliesToThem: 3, theirRepliesToMe: 3, coActiveSmall: 1 })
    expect(who(P.ana.phone).groups).toMatchObject({ shared: 2, small: 2, coActiveSmall: 2, smallest: 3 })
    // Only in bigger groups: counted, not profiled.
    expect(snap.coMembers.get(P.eve.lid)).toEqual([1, 80])
    expect(snap.coMembers.get(P.moe.lid)).toEqual([1, 20])
    expect(snap.people.some((p) => p.key === P.eve.lid)).toBe(false)
    expect(snap.people.some((p) => p.key === P.zed.lid)).toBe(false)
    expect(snap.coMembers.has(P.zed.lid)).toBe(false)
  })

  test('message text never leaves the database, and the database is never written', () => {
    const before = sha(join(dir, 'ChatStorage.sqlite'))
    const again = readWhatsApp({ dir, now: NOW, utcOffsetMin: 0 })
    expect(JSON.stringify([again.people, [...again.coMembers], scoreAll(again)])).not.toContain(SECRET)
    expect(sha(join(dir, 'ChatStorage.sqlite'))).toBe(before)
    expect(readFileSync(join(dir, 'ChatStorage.sqlite')).includes(SECRET)).toBe(true) // it really was there to leak
  })

  test('a reply names who it quotes; anything else in the blob is ignored', () => {
    const jid = new TextEncoder().encode(P.dev.lid)
    expect(quotedJid(new Uint8Array([0x08, 0x01, 0x32, jid.length, ...jid]))).toBe(P.dev.lid)
    expect(quotedJid(new Uint8Array([0x08, 0x01, 0x2a, 3, 65, 66, 67, 0x10, 0x05]))).toBeNull()
    expect(quotedJid(new Uint8Array([0x32, 200, 1, 2]))).toBeNull() // truncated
    expect(quotedJid(null)).toBeNull()
  })

  test('no WhatsApp on this machine is an answer, not a crash', () => {
    expect(() => readWhatsApp({ dir: mkdtempSync(join(tmpdir(), 'yap-no-wa-')) })).toThrow(/no chat history/)
  })
})

describe('suggesting a tier', () => {
  test('cut-offs come from this history, with floors', () => {
    expect(cuts(snap)).toMatchObject({ sustained: 12, heavy: 40, calls: 6, teamWeeks: 4, teamMutual: 10 })
  })

  test('close: sustained, heavy both ways, calls, shared small circles', () => {
    const s = sug(P.ana.phone)
    expect(s.tier).toBe('close')
    expect(s.level).toBe('high')
    expect(s.reasons[0]).toMatch(/30 of the last \d+ weeks \(300 messages\)/)
    expect(s.reasons.join(' ')).toMatch(/6 calls/)
    expect(s.reasons.join(' ')).toMatch(/2 small groups/)
  })

  test('team: a real two-way chat that is alive; work hours are said, not hidden', () => {
    const s = sug(P.ben.phone)
    expect(s.tier).toBe('team')
    expect(s.flags).toContain('work_hours')
    expect(s.reasons.join(' ')).toMatch(/weekday working hours/)
  })

  test('someone you mostly call is not a stranger', () => {
    const s = sug(P.fay.phone)
    expect(s.tier).toBe('team')
    expect(s.reasons.join(' ')).toMatch(/8 calls/)
  })

  test('a burst is not a relationship, and an old one fades', () => {
    expect(sug(P.cara.phone)).toMatchObject({ tier: 'acquaintance' })
    const gus = sug(P.gus.phone)
    expect(gus.tier).toBe('acquaintance')
    expect(gus.flags).toContain('faded')
    expect(gus.reasons[0]).toMatch(/^Quiet since \w+: 50 direct messages/)
  })

  test('group: known through a small group, more so when you reply to each other', () => {
    const s = sug(P.dev.phone)
    expect(s.tier).toBe('group')
    expect(s.reasons.join(' ')).toMatch(/smallest has 5/)
    expect(s.reasons.join(' ')).toMatch(/3 from you, 3 from them/)
  })

  test('businesses and one-way senders stay acquaintances', () => {
    expect(sug(P.shop.phone)).toMatchObject({ tier: 'acquaintance', level: 'high' })
    expect(sug(P.shop.phone).flags).toEqual(expect.arrayContaining(['business', 'one_way']))
    expect(sug(P.hal.lid)).toMatchObject({ tier: 'acquaintance' })
    expect(sug(P.hal.lid).reasons[0]).toMatch(/1 message from them, none from you/)
  })

  test('every suggestion has a known tier, a confidence and at least one reason', () => {
    for (const s of all) {
      expect(['close', 'team', 'group', 'acquaintance']).toContain(s.tier)
      expect(s.confidence).toBeGreaterThanOrEqual(0.2)
      expect(s.confidence).toBeLessThanOrEqual(0.95)
      expect(s.reasons.length).toBeGreaterThanOrEqual(1)
      expect(s.reasons.length).toBeLessThanOrEqual(3)
    }
    expect(all.filter((s) => s.tier === 'close')).toHaveLength(1)
  })

  test('too little history: nobody is close, and nothing is confident', () => {
    // The same database, seen eleven weeks in.
    const early = readWhatsApp({ dir, now: NOW, utcOffsetMin: 0 })
    early.window.weeks = 11
    const out = scoreAll(early)
    expect(out.every((s) => s.confidence <= 0.5)).toBe(true)
  })
})

describe('which WhatsApp person is this contact', () => {
  test('by bridged id, by phone handle, by a unique name', () => {
    expect(findPerson(snap, { id: `wa:${P.ana.lid}`, bridge: 'whatsapp' })).toMatchObject({ by: 'bridge', person: { key: P.ana.phone } })
    expect(findPerson(snap, { id: 'u1', name: 'Whoever', handle: '+44 7700 000002' })).toMatchObject({ by: 'phone', person: { name: 'Ben Okoro' } })
    expect(findPerson(snap, { id: 'u2', name: 'ANA  Líma 🌊', handle: 'ana@example.com' })).toMatchObject({ by: 'name', person: { key: P.ana.phone } })
  })

  test('two people with one name: no guess, the owner picks', () => {
    const m = findPerson(snap, { id: 'u3', name: 'Sam Reed' })
    expect(m.person).toBeUndefined()
    expect(m.candidates).toHaveLength(2)
    expect(findPerson(snap, { id: 'u3', name: 'Sam Reed' }, P.sam2.phone)).toMatchObject({ by: 'link', person: { key: P.sam2.phone } })
  })

  test('nobody by that name: no match', () => {
    expect(findPerson(snap, { id: 'u4', name: 'Nobody Here', handle: 'n@example.com' })).toEqual({})
    expect(normName('  Ána-María  O’Neil ✨')).toBe('ana maria o neil')
    expect(maskNumber('447700000001')).toBe('+44 ···· 0001')
  })

  test('a name match is never "high", and says who it matched', () => {
    const links = new Map<string, string>()
    const rel = createRelationships({ whatsappDir: dir, now: () => NOW, links: { get: (id) => links.get(id), set: (id, k) => void (k ? links.set(id, k) : links.delete(id)) } })
    const r = rel.forContact({ id: 'u2', name: 'Ana Lima', handle: 'ana@example.com' })
    expect(r.suggestion).toMatchObject({ tier: 'close', level: 'medium', source: 'whatsapp', matched: { by: 'name', name: 'Ana Lima', number: '+44 ···· 0001' } })
    expect(rel.forContact({ id: 'u3', name: 'Sam Reed' })).toMatchObject({ suggestion: null, why: 'ambiguous' })
    expect(rel.forContact({ id: 'u4', name: 'Nobody Here' })).toEqual({ suggestion: null, why: 'no_match' })
    // Someone known only from a bigger group, once the owner says who they are.
    rel.link('u5', P.eve.lid)
    expect(rel.forContact({ id: 'u5', name: 'Eve' }).suggestion).toMatchObject({ tier: 'acquaintance', matched: { by: 'link' } })
    rel.link('u6', P.moe.lid)
    expect(rel.forContact({ id: 'u6', name: 'Moe' }).suggestion).toMatchObject({ tier: 'group' })
    expect(createRelationships({ whatsappDir: false }).forContact({ id: 'u2', name: 'Ana Lima' })).toMatchObject({ suggestion: null, why: 'unavailable' })
  })
})

describe('in the node', () => {
  let fake: FakeServer
  let node: YapNode
  const ANA = { id: 'u_ana', name: 'Ana Lima', email: 'ana@example.com' }

  beforeAll(async () => {
    fake = fakeServer()
    const link = async (user: { id: string; name: string; email?: string }, label: string) => {
      const home = mkdtempSync(join(tmpdir(), `yap-${label}-`))
      saveConfig(home, { server: fake.url, deviceName: label })
      fake.expectLogin(user)
      await login({ home, openUrl: () => {}, say: () => {}, intervalMs: 5 })
      return home
    }
    await link(ANA, 'ana-mac')
    node = await startNode({ home: await link({ id: 'u_owner', name: 'Owner' }, 'owner-mac'), bridges: { whatsapp: false }, relationships: { whatsappDir: dir, now: () => NOW } })
  }, 20_000) // two sign-ins and a node start: ~3 s alone, over bun's 5 s default on a loaded machine
  afterAll(async () => { await node.stop(); fake.stop() })

  test('tier_suggestion advises; only set_tier changes the tier', async () => {
    const contacts = (await node.call('contacts')) as any[]
    expect(contacts.find((c) => c.id === ANA.id)?.tier).toBe('team')
    const r = (await node.call('tier_suggestion', { user: ANA.id })) as any
    expect(r).toMatchObject({ user: ANA.id, tier: 'team', suggestion: { tier: 'close', matched: { by: 'name' } } })
    expect(r.suggestion.reasons.length).toBeGreaterThanOrEqual(2)
    // Asking changed nothing.
    expect(((await node.call('contacts')) as any[]).find((c) => c.id === ANA.id)?.tier).toBe('team')
    // Accepting is the person's own set_tier.
    await node.call('set_tier', { user: ANA.id, tier: r.suggestion.tier })
    expect(((await node.call('tier_suggestion', { user: ANA.id })) as any).tier).toBe('close')
    await expect(node.call('tier_suggestion', { user: 'u_nobody' })).rejects.toThrow(/Which contact/)
  })
})
