// The trigger: does this message carry an information need the owner's agent
// could help with? Asked of every incoming message, locally, before any LLM.
// Only a yes hands the message (and the minimum context) to an LLM.
//
// "Information need" is wider than a question: a request ("send me the deck"),
// a plan with a gap ("let's meet Thursday somewhere central"), someone unsure
// ("I think the invoice was £400?"). A missed trigger is invisible to the
// owner, so recall matters more than precision here; the gate (decide.ts)
// still decides what may be shared.
//
// Three triggers, cheapest first:
//   rules      a question mark, request and uncertainty phrases. No model.
//   decision   a System One decision model (local Laya), one noul.
//   llm        a small LLM through Ollama, one boolean.

export type TriggerOut = { need: boolean; p?: number; ms: number }
export type Trigger = { name: string; check: (x: { text: string; context?: string[] }) => Promise<TriggerOut> }

const REQUEST = /\b(can|could|would|will) (you|u|someone|anyone)\b|\b(send|share|forward|let me know|lmk|remind|tell me|show me|give me|find|check)\b|\bplease\b|\bpls\b|\b(do|does|did|is|are|was|were) (you|u|anyone|it|he|she|they|we)\b/i
const OPEN = /^\s*(what|when|where|who|whom|which|why|how|any idea|anyone know|do you know|is there|are there)\b/i
const UNSURE = /\b(not sure|no idea|i (don'?t|dont) know|i forget|forgot|can'?t remember|wondering|i think it was|was it|need (to|a|the)|looking for|trying to (find|figure))\b/i

export const NEED_QUESTION =
  'The message carries an information need someone could help with: it asks a question, requests something (a file, a time, a ' +
  'contact, a decision), makes a plan with a missing detail, or says the writer is unsure of a fact. Greetings, thanks, ' +
  'small talk and plain statements that need nothing are not.'

export const ruleTrigger: Trigger = {
  name: 'rules',
  check: async ({ text }) => {
    const t0 = performance.now()
    const need = /\?/.test(text) || OPEN.test(text) || REQUEST.test(text) || UNSURE.test(text)
    return { need, ms: performance.now() - t0 }
  },
}

export const questionMarkTrigger: Trigger = {
  name: 'question mark',
  check: async ({ text }) => { const t0 = performance.now(); return { need: /\?/.test(text), ms: performance.now() - t0 } },
}

export function systemOneTrigger(o: { url: string; model?: string; threshold?: number; timeoutMs?: number }): Trigger {
  return {
    name: `decision:${o.model || 'default'}`,
    check: async ({ text, context }) => {
      const t0 = performance.now()
      const res = await fetch(o.url.replace(/\/$/, '') + '/v1/systemone', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: o.model || 'english', state: { ...(context?.length ? { before: context.join('\n') } : {}), message: text }, questions: { need: { type: 'noul', instructions: NEED_QUESTION } } }),
        signal: AbortSignal.timeout(o.timeoutMs ?? 10_000),
      })
      if (!res.ok) throw new Error(`system one: HTTP ${res.status}`)
      const p = Number(((await res.json()) as any).answers?.need?.noul)
      return { need: p >= (o.threshold ?? 0.5), p, ms: performance.now() - t0 }
    },
  }
}

export function ollamaTrigger(o: { url: string; model: string; timeoutMs?: number }): Trigger {
  const schema = { type: 'object', properties: { need: { type: 'boolean' } }, required: ['need'] }
  return {
    name: `llm:${o.model}`,
    check: async ({ text, context }) => {
      const t0 = performance.now()
      const res = await fetch(o.url.replace(/\/$/, '') + '/api/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: o.model, stream: false, think: false, format: schema, options: { temperature: 0 },
          messages: [{ role: 'system', content: `Answer in JSON. need: true if ${NEED_QUESTION[0].toLowerCase()}${NEED_QUESTION.slice(1)}` }, { role: 'user', content: JSON.stringify({ ...(context?.length ? { before: context } : {}), message: text }) }],
        }),
        signal: AbortSignal.timeout(o.timeoutMs ?? 60_000),
      })
      if (!res.ok) throw new Error(`ollama: HTTP ${res.status}`)
      const a = JSON.parse(((await res.json()) as any).message?.content || '{}')
      return { need: a.need === true, ms: performance.now() - t0 }
    },
  }
}

// Our rules, each asking a decision model one narrow yes/no question. The
// policy (any rule fires -> trigger) is ours and deterministic; the model only
// answers each rule's question.
export const NEED_RULES: Record<string, string> = {
  asks_question: 'The message asks the reader a question.',
  asks_for_something: 'The message asks the reader to send, share, find, check or do something.',
  writer_unsure: 'The writer says they do not know, cannot remember, or are unsure of a fact.',
  open_plan: 'The message proposes a plan or meeting with a detail still undecided, such as the time or place.',
}
export function systemOneRulesTrigger(o: { url: string; model?: string; threshold?: number; timeoutMs?: number; withRules?: boolean }): Trigger {
  return {
    name: `decision rules:${o.model || 'default'}${o.withRules ? ' + rules' : ''}`,
    check: async ({ text, context }) => {
      const t0 = performance.now()
      const res = await fetch(o.url.replace(/\/$/, '') + '/v1/systemone', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: o.model || 'english', state: { ...(context?.length ? { before: context.join('\n') } : {}), message: text }, questions: Object.fromEntries(Object.entries(NEED_RULES).map(([k, v]) => [k, { type: 'noul', instructions: v }])) }),
        signal: AbortSignal.timeout(o.timeoutMs ?? 10_000),
      })
      if (!res.ok) throw new Error(`system one: HTTP ${res.status}`)
      const a = ((await res.json()) as any).answers || {}
      const p = Math.max(...Object.keys(NEED_RULES).map((k) => Number(a[k]?.noul) || 0))
      const rules = o.withRules ? (await ruleTrigger.check({ text })).need : false
      return { need: rules || p >= (o.threshold ?? 0.5), p, ms: performance.now() - t0 }
    },
  }
}
