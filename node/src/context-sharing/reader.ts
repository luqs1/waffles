// Who reads a message to decide whether context is shared: one explicit choice,
// three modes, and what leaves this computer in each. The policy (the tier
// table, pair memory, our rules) runs here in every mode; only who answers the
// rule questions changes.
//
//   local     on this computer: keywords, or a decision model on 127.0.0.1 (Laya)
//   hosted    a decision model run with zero data retention, or in the
//             customer's own cloud (Jev; any System One endpoint over https)
//   provider  an LLM provider, over an OpenAI-compatible chat API
//
// The message text the agent drafted, the request it answers, and the
// relationship context (tier, how long and how recently the two have talked)
// go to the hosted or provider endpoint. Nothing else: never other chats,
// never pair memory's topic words, never the owner's history.

import { keywordJudge } from './decide'
import { chatRulesJudge, systemOneRulesJudge, withFallback } from './model'
import type { Judge } from './types'

export const READERS = ['local', 'hosted', 'provider'] as const
export type Reader = (typeof READERS)[number]
export const isReader = (x: unknown): x is Reader => typeof x === 'string' && (READERS as readonly string[]).includes(x)
export const JEV_ORIGIN = 'https://api.typesafe.ai'
const LOOPBACK = ['127.0.0.1', 'localhost', '[::1]']

// Shown to the owner beside the choice. Keep in step with what judgeFor sends.
export const READER_LEAVES: Record<Reader, string> = {
  local: 'Nothing leaves this computer.',
  hosted: "The message being shared, the question it answers, and the person's tier and how long you have talked go to the decision model. It keeps nothing.",
  provider: "The message being shared, the question it answers, and the person's tier and how long you have talked go to the LLM provider.",
}

// The reader's endpoint, checked: local must be this computer; hosted and provider must be https (or this computer).
export function checkReaderUrl(reader: Reader, raw: string | undefined): string | undefined {
  if (!raw) return undefined
  let u: URL
  try { u = new URL(raw) } catch { throw new Error(`not a URL: ${raw}`) }
  const local = LOOPBACK.includes(u.hostname)
  if (reader === 'local' && !local) throw new Error('local: a decision model on this computer, http://127.0.0.1:<port>')
  if (reader !== 'local' && !local && u.protocol !== 'https:') throw new Error(`${reader}: an https endpoint`)
  return u.origin
}

// The mode a bare URL implies, for settings written before the reader existed.
export const readerOf = (url: string | undefined): Reader => {
  if (!url) return 'local'
  try { return LOOPBACK.includes(new URL(url).hostname) ? 'local' : 'hosted' } catch { return 'local' }
}

// The judge for a reader. Down or unset, keywords decide (and that is logged by the caller's onError).
export function judgeForReader(o: { reader: Reader; url?: string; model?: string; key?: string; onError?: (e: unknown) => void }): Judge {
  if (!o.url) return keywordJudge
  const jev = (() => { try { return new URL(o.url!).origin === JEV_ORIGIN } catch { return false } })()
  const primary = o.reader === 'provider'
    ? chatRulesJudge({ url: o.url, model: o.model || 'default', key: o.key, expected: true, timeoutMs: 5000 })
    : systemOneRulesJudge({ url: o.url, model: o.model || (jev ? 'jev-latest' : 'english'), key: o.key ?? (jev ? process.env.TYPESAFE_API_KEY : undefined), expected: true, timeoutMs: o.reader === 'local' ? 800 : 2000 })
  return withFallback(primary, keywordJudge, o.onError)
}
