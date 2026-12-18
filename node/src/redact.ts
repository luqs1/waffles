// Secrets that turn up in words from other networks: a token someone pasted
// into a message, or one sitting in an app's saved state next to the parts a
// reader uses. Whatever words reach Waffles from any source (message text,
// names, chat titles, link titles) pass through here before they are stored
// or handed on, so no credential-shaped string reaches the agent, an event,
// a log or a file.
//
// Only shapes that ordinary writing never makes: a fixed prefix and a long
// run of key characters (or a JWT's three dotted parts, two of them base64
// JSON). Generic "long random string" rules are left out on purpose: they
// would eat commit hashes, file ids, tracking numbers and URLs people share.

import type { BridgeBatch, BridgedMessage, BridgedPerson } from './bridges/types'

type Shape = { re: RegExp; label: string }

const SLACK = '[a Slack key, hidden]'
const KEY = '[a key, hidden]'

export const SECRET_SHAPES: Shape[] = [
  // Slack: user, bot, session and app tokens (xoxp-, xoxb-, xoxc-, xoxd-, xoxe-, xapp-).
  // A digit or eight key characters after the dash, so a sign-off like "xoxo-Mom" stays.
  { re: /\b(?:xox[a-z]|xapp)-(?:[A-Za-z0-9-]*\d[A-Za-z0-9-]*|[A-Za-z0-9-]{8,})/gi, label: SLACK },
  // JWTs: Microsoft access and id tokens, Teams' Skype tokens, most bearer tokens.
  // Header and payload are base64url JSON, so both start with eyJ ("{").
  { re: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g, label: KEY },
  // Microsoft (Entra) refresh tokens: "0.A" or "1.A" then a long base64url run.
  { re: /\b[01]\.A[A-Za-z0-9_-]{40,}(?:\.[A-Za-z0-9_-]+)*/g, label: KEY },
  // Google: OAuth access (ya29.) and refresh (1//0…) tokens, API keys, OAuth client secrets.
  { re: /\bya29\.[A-Za-z0-9_-]{20,}/g, label: KEY },
  { re: /(?<![A-Za-z0-9])1\/\/0[A-Za-z0-9_-]{20,}/g, label: KEY },
  { re: /\bAIza[0-9A-Za-z_-]{35}\b/g, label: KEY },
  { re: /\bGOCSPX-[A-Za-z0-9_-]{20,}/g, label: KEY },
  // GitHub tokens (ghp_, gho_, ghu_, ghs_, ghr_, and fine-grained github_pat_).
  { re: /\bgh[pousr]_[A-Za-z0-9]{36,}\b/g, label: KEY },
  { re: /\bgithub_pat_[A-Za-z0-9_]{22,}/g, label: KEY },
  // OpenAI and Anthropic style API keys: sk- (sk-proj-, sk-ant-…) and at least
  // 32 more key characters including a digit, so "sk-" in ordinary words stays.
  { re: /\bsk-(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{32,}/g, label: KEY },
  // Stripe secret and restricted keys.
  { re: /\b[sr]k_(?:live|test)_[A-Za-z0-9]{16,}/g, label: KEY },
  // AWS access key ids.
  { re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, label: KEY },
  // "Bearer <token>" in pasted headers: the token goes, whatever its shape.
  { re: /\b(Bearer\s+)[A-Za-z0-9._~+/-]{20,}=*/g, label: `$1${KEY}` },
]

// Every shape above contains one of these: a cheap look first, since nearly
// all words have none (the Slack app's saved state is millions of strings).
const HINTS = ['xox', 'XOX', 'xapp', 'XAPP', 'eyJ', '0.A', '1.A', 'ya29.', '1//0', 'AIza', 'GOCSPX', 'hp_', 'ho_', 'hu_', 'hs_', 'hr_', 'github_pat_', 'sk-', 'k_live_', 'k_test_', 'AKIA', 'ASIA', 'Bearer']
const hinted = (s: string) => { for (const h of HINTS) if (s.includes(h)) return true; return false }

// The same, as one test: does this text hold anything secret-shaped?
export const SECRET_SHAPE = new RegExp(SECRET_SHAPES.map((s) => s.re.source).join('|'), 'i')

export function redactSecrets(s: string): string
export function redactSecrets(s: string | null | undefined): string | null | undefined
export function redactSecrets(s: string | null | undefined) {
  // One pass to see whether there is anything at all (most words have nothing), then each shape.
  if (!s || s.length < 6 || !hinted(s)) return s
  let out = s
  for (const { re, label } of SECRET_SHAPES) out = out.replace(re, label)
  return out
}

// A batch from any bridge, with every word in it passed through redactSecrets:
// what the node stores and hands on (the inbox, events, the sidebar, logs).

const person = (p: BridgedPerson): BridgedPerson => ({ ...p, name: redactSecrets(p.name), ...(p.handle !== undefined ? { handle: redactSecrets(p.handle) } : {}) })
export function redactMessage(m: BridgedMessage): BridgedMessage {
  return {
    ...m,
    chat: { ...m.chat, title: redactSecrets(m.chat.title), members: (m.chat.members || []).map(person) },
    ...(m.sender ? { sender: person(m.sender) } : {}),
    ...(m.text !== undefined ? { text: redactSecrets(m.text) } : {}),
    ...(m.attachment ? { attachment: { ...m.attachment, title: redactSecrets(m.attachment.title), ...(m.attachment.subtitle !== undefined ? { subtitle: redactSecrets(m.attachment.subtitle) } : {}), ...(m.attachment.url !== undefined ? { url: redactSecrets(m.attachment.url) } : {}) } } : {}),
  }
}
export function redactBatch(b: BridgeBatch): BridgeBatch {
  return { ...b, messages: b.messages.map(redactMessage), ...(b.updates ? { updates: b.updates.map(redactMessage) } : {}) }
}
