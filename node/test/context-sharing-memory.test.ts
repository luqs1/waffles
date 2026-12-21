// Pair memory (src/context-sharing/memory.ts): built from synthetic history
// only, stored in a throwaway home that is checked not to be the real one.

import { afterAll, describe, expect, test } from 'bun:test'
import { rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { wafflesHome } from '../src/paths'
import { openStore } from '../src/store'
import { buildPairMemory, explain, isStale, pairMemoryStore, type Contact } from '../src/context-sharing/memory'
import { assertNotRealHome, useTempHome } from '../src/context-sharing/eval/temp-home'

const realHome = homedir()
const home = useTempHome('waffles-test-cs-mem-')
afterAll(() => rmSync(join(home, '..'), { recursive: true, force: true }))

const DAY = 86_400_000
const NOW = Date.UTC(2026, 11, 19)
// Both sides write on each of these days (days before NOW), with a topic.
const both = (days: number[], topic = 'launch'): Contact[] => days.flatMap((d) => [{ ts: NOW - d * DAY, mine: true, topics: [topic] }, { ts: NOW - d * DAY + 3600_000, mine: false, topics: [topic] }])
const range = (from: number, to: number, step: number) => { const o: number[] = []; for (let d = from; d <= to; d += step) o.push(d); return o }

describe('the home is a throwaway one', () => {
  test('HOME and WAFFLES_HOME point into a temp folder, never ~/.yapping or ~/.waffles', () => {
    expect(process.env.HOME).not.toBe(realHome)
    expect(wafflesHome()).not.toBe(join(realHome, '.yapping'))
    expect(wafflesHome().startsWith(join(home, '..'))).toBe(true)
    expect(() => assertNotRealHome(join(realHome, '.yapping'))).toThrow(/refusing/)
    expect(() => assertNotRealHome(join(realHome, '.waffles', 'node.db'))).toThrow(/refusing/)
  })
})

describe('staleness: silence measured against the pair\'s own rhythm', () => {
  test('a daily chat silent for four weeks is stale; a fortnightly one silent for a month is not', () => {
    const daily = buildPairMemory('u_tom', both(range(28, 300, 1)), NOW)
    expect(daily.typicalGapDays).toBe(1)
    expect(daily.stale).toBe(true)
    const fortnightly = buildPairMemory('u_jane', both(range(30, 300, 14)), NOW)
    expect(fortnightly.typicalGapDays).toBe(14)
    expect(fortnightly.stale).toBe(false)
  })
  test('the 21-day floor: a daily chat quiet for ten days is still current', () => {
    expect(buildPairMemory('u', both(range(10, 200, 1)), NOW).stale).toBe(false)
  })
  test('one-way contact never counts: someone who writes and is never answered has no current tie', () => {
    const m = buildPairMemory('u_ayesha', range(1, 60, 5).map((d) => ({ ts: NOW - d * DAY, mine: false, topics: ['intro'] })), NOW)
    expect(m.lastTwoWay).toBeNull()
    expect(m.stale).toBe(true)
    expect(m.topics).toEqual([])
  })
  test('the owner\'s word beats the inference, both ways', () => {
    expect(isStale({ lastTwoWay: NOW, typicalGapDays: 1, status: 'ended' }, NOW)).toBe(true)
    expect(isStale({ lastTwoWay: NOW - 400 * DAY, typicalGapDays: 1, status: 'active' }, NOW)).toBe(false)
  })
})

describe('topics', () => {
  test('kept when they came up at least twice in 90 days; never text', () => {
    const m = buildPairMemory('u', [...both(range(1, 40, 1), 'hiring'), { ts: NOW - DAY, mine: true, topics: ['once'] }], NOW)
    expect(m.topics).toEqual(['hiring'])
    expect(JSON.stringify(m)).not.toMatch(/text|message/)
  })
  test('a stale pair has no current topics', () => {
    expect(buildPairMemory('u', both(range(100, 200, 1), 'atlas'), NOW).topics).toEqual([])
  })
})

describe('the store, in node.db', () => {
  const store = openStore(wafflesHome())
  const mem = pairMemoryStore(store)
  test('feedback survives a rebuild from history; corrections are the owner\'s', () => {
    mem.rebuild('u_sam', both(range(1, 100, 1)), NOW)
    mem.record('u_sam', 'location', 'approved', NOW)
    mem.record('u_sam', 'location', 'approved', NOW)
    mem.record('u_sam', 'health', 'refused', NOW)
    const again = mem.rebuild('u_sam', both(range(1, 120, 1)), NOW + DAY)
    expect(again.feedback).toEqual({ location: { approved: 2 }, health: { refused: 1 } })
    const c = mem.correct('u_sam', NOW, { status: 'ended', standing: { category: 'file', value: 'never' }, forget: 'health' })
    expect(c.stale).toBe(true)
    expect(c.standing).toEqual({ file: 'never' })
    expect(c.feedback.health).toBeUndefined()
    expect(mem.rebuild('u_sam', both(range(1, 120, 1)), NOW).stale).toBe(true) // still ended: history doesn't overrule the owner
    expect(mem.correct('u_sam', NOW, { status: null }).stale).toBe(false)
    expect(explain(mem.get('u_sam')!, 'Sam', NOW).join(' ')).toMatch(/location: you approved 2/)
    expect(mem.forgetAll('u_sam')).toBe(true)
    expect(mem.get('u_sam')).toBeNull()
  })
})
