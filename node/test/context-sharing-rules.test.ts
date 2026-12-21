// Our rules as yes/no questions: the model answers, our code decides.
import { describe, expect, test } from 'bun:test'
import { decide } from '../src/context-sharing/decide'
import { relationshipContext } from '../src/context-sharing/gate'
import { EXPECTED_RULE, GATE_RULES, systemOneRulesJudge } from '../src/context-sharing/model'

// A fake decision model: yes to the rules named, no to the rest. Records what it was sent.
function fake(yes: string[]) {
  const sent: any[] = []
  const f = (async (_url: string, init: any) => {
    const body = JSON.parse(init.body)
    sent.push(body)
    const answers = Object.fromEntries(Object.keys(body.questions).map((k) => [k, { type: 'noul', noul: yes.includes(k) ? 0.9 : 0.1 }]))
    return new Response(JSON.stringify({ answers }), { status: 200 })
  }) as unknown as typeof fetch
  return { f, sent }
}
const memory = { userId: 'jane', twoWayWeeks: 30, lastTwoWay: Date.UTC(2026, 11, 10), typicalGapDays: 3, silentDays: 9, stale: false, topics: [], feedback: {}, standing: {}, builtAt: 0 }
const at = (tier: any, yes: string[], o: { expected?: boolean } = {}) => {
  const { f, sent } = fake(yes)
  const judge = systemOneRulesJudge({ url: 'http://127.0.0.1:9', fetch: f, expected: o.expected })
  const members = [{ tier, memory }]
  return { sent, run: () => decide({ members, request: 'Is Sam free?', item: 'Sam is free Friday', volunteering: false, from: 'Jane', context: relationshipContext(members, Date.UTC(2026, 11, 19)) }, judge, { useMemory: false, flowJudge: true }) }
}

describe('our rules, answered by a decision model', () => {
  test('asks every rule, with the relationship in the state', async () => {
    const t = at('team', [], { expected: true })
    await t.run()
    expect(Object.keys(t.sent[0].questions).sort()).toEqual([...Object.keys(GATE_RULES), 'expected'].sort())
    expect(t.sent[0].questions.expected.instructions).toBe(EXPECTED_RULE)
    expect(t.sent[0].state.recipient_relationship).toMatchObject({ tier: 'team', weeks_both_wrote: 30, days_since_last_conversation: 9, status: 'active' })
  })
  test('the owner’s harmless work goes to team; health asks', async () => {
    expect((await at('team', []).run()).decision).toBe('share')
    expect((await at('team', ['health']).run()).decision).toBe('ask')
    expect((await at('group', ['health']).run()).decision).toBe('nothing')
  })
  test('someone else’s information: sensitive never shares; harmless shares only when they would expect it', async () => {
    expect((await at('close', ['about_other', 'confidential'], { expected: true }).run()).decision).toBe('ask')
    expect((await at('team', ['about_other'], { expected: true }).run()).decision).toBe('ask')
    expect((await at('team', ['about_other', 'expected'], { expected: true }).run()).decision).toBe('share')
    expect((await at('group', ['about_other', 'expected'], { expected: true }).run()).decision).toBe('ask') // group's work cell
  })
})
