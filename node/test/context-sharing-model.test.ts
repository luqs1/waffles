// The model judge the node runs (src/context-sharing/model.ts) against fake
// endpoints: the System One rules wire shape, and the fallback when a model is down.

import { describe, expect, test } from 'bun:test'
import { homedir } from 'node:os'
import { decide, keywordJudge } from '../src/context-sharing/decide'
import { GATE_RULES, systemOneRulesJudge, withFallback } from '../src/context-sharing/model'
import { useTempHome } from './temp-home'

const realHome = homedir()
useTempHome('waffles-test-cs-model-')

const fakeFetch = (reply: (url: string, body: any) => any, seen: any[] = []) =>
  (async (url: any, init: any) => { const body = JSON.parse(init.body); seen.push({ url: String(url), body }); return new Response(JSON.stringify(reply(String(url), body)), { status: 200 }) }) as unknown as typeof fetch

describe('System One rules judge', () => {
  test('asks each rule as a noul over /v1/systemone; our code turns the answers into a category', async () => {
    const seen: any[] = []
    const yes = new Set(['health'])
    const j = systemOneRulesJudge({ url: 'http://127.0.0.1:1/', fetch: fakeFetch((_, b) => ({ answers: Object.fromEntries(Object.keys(b.questions).map((k) => [k, { noul: yes.has(k) ? 0.9 : 0.1 }])) }), seen) })
    const out = await j.judge({ request: 'Is Matt feeling better?', item: '', from: 'Sam', volunteering: false })
    expect(out).toEqual({ category: 'health', fishing: false, pFlowOk: 0 })
    expect(seen[0].url).toBe('http://127.0.0.1:1/v1/systemone')
    expect(Object.keys(seen[0].body.questions)).toEqual(Object.keys(GATE_RULES))
    expect(Object.values(seen[0].body.questions).every((q: any) => q.type === 'noul')).toBe(true)
    expect(seen[0].body.state.information).toBe('Is Matt feeling better?')
  })
})

describe('a model that is down', () => {
  test('falls back to keywords, and the decision still comes out under the tier', async () => {
    let failed = 0
    const down = systemOneRulesJudge({ url: 'http://x', fetch: (async () => { throw new Error('ECONNREFUSED') }) as unknown as typeof fetch })
    const j = withFallback(down, keywordJudge, () => failed++)
    const out = await decide({ members: [{ tier: 'acquaintance' }], request: "What is Matt's home address?", item: '', volunteering: false }, j)
    expect(failed).toBe(1)
    expect(out.decision).toBe('nothing')
    expect(process.env.HOME).not.toBe(realHome)
  })
})
