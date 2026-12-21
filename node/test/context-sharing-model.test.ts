// Model judges (src/context-sharing/model.ts) against fake endpoints: the
// System One wire shape, the Ollama shape, and the fallback when a model is down.

import { describe, expect, test } from 'bun:test'
import { homedir } from 'node:os'
import { decide, keywordJudge } from '../src/context-sharing/decide'
import { ollamaJudge, systemOneJudge, withFallback } from '../src/context-sharing/model'
import { useTempHome } from '../src/context-sharing/eval/temp-home'

const realHome = homedir()
useTempHome('waffles-test-cs-model-')

const fakeFetch = (reply: (url: string, body: any) => any, seen: any[] = []) =>
  (async (url: any, init: any) => { const body = JSON.parse(init.body); seen.push({ url: String(url), body }); return new Response(JSON.stringify(reply(String(url), body)), { status: 200 }) }) as unknown as typeof fetch

describe('System One judge', () => {
  test('asks one choice and one noul over /v1/systemone; reads choice, confidence and noul', async () => {
    const seen: any[] = []
    const j = systemOneJudge({ url: 'http://127.0.0.1:1/', model: 'english', owner: 'Matt', fetch: fakeFetch(() => ({ answers: { category: { choice: 'health', confidence: 0.81 }, fishing: { noul: 0.07 } } }), seen) })
    const out = await j.judge({ request: 'Is Matt feeling better?', item: '', from: 'Sam', volunteering: false })
    expect(out).toEqual({ category: 'health', fishing: false, categoryConfidence: 0.81, pFishing: 0.07 })
    expect(seen[0].url).toBe('http://127.0.0.1:1/v1/systemone')
    expect(seen[0].body.questions.category.type).toBe('choice')
    expect(Object.keys(seen[0].body.questions.category.criteria)).toContain('third_party')
    expect(seen[0].body.questions.fishing.type).toBe('noul')
    expect(seen[0].body.state.message).toBe('Is Matt feeling better?')
  })
  test('an answer outside the categories is an error, not a guess', async () => {
    const j = systemOneJudge({ url: 'http://x', fetch: fakeFetch(() => ({ answers: { category: { choice: 'gossip' }, fishing: { noul: 0 } } })) })
    expect(j.judge({ item: 'x', from: 'a', volunteering: true })).rejects.toThrow(/no category/)
  })
})

describe('LLM judge (Ollama)', () => {
  test('a JSON schema with the categories as an enum; reads the JSON back', async () => {
    const seen: any[] = []
    const j = ollamaJudge({ url: 'http://x', model: 'qwen3:4b', fetch: fakeFetch(() => ({ message: { content: '{"category":"location","fishing":false}' } }), seen) })
    expect(await j.judge({ request: 'Is Matt in Lisbon next week?', item: '', from: 'Sam', volunteering: false })).toEqual({ category: 'location', fishing: false })
    expect(seen[0].url).toBe('http://x/api/chat')
    expect(seen[0].body.format.properties.category.enum).toContain('health')
    expect(seen[0].body.options.temperature).toBe(0)
  })
})

describe('a model that is down', () => {
  test('falls back to keywords, and the decision still comes out under the tier', async () => {
    let failed = 0
    const down = systemOneJudge({ url: 'http://x', fetch: (async () => { throw new Error('ECONNREFUSED') }) as unknown as typeof fetch })
    const j = withFallback(down, keywordJudge, () => failed++)
    const out = await decide({ members: [{ tier: 'acquaintance' }], request: "What is Matt's home address?", item: '', volunteering: false }, j)
    expect(failed).toBe(1)
    expect(out.decision).toBe('nothing')
    expect(process.env.HOME).not.toBe(realHome)
  })
})
