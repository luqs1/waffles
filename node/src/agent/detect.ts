// Which AI CLI on this computer can run the always-on agent's turns, and is
// it on the person's own subscription or billed per use?
//
// Asked of the CLIs themselves, with their own status commands. Nothing here
// opens a token, a keychain item or a login file; the answers keep no email
// or organisation name, only what kind of sign-in it is.
//
//   claude   `claude auth status --json`: loggedIn, authMethod ("claude.ai"
//            and "oauth_token" are a Claude subscription; "api_key" or an
//            apiKeySource means an Anthropic API key; "third_party" or an
//            apiProvider other than firstParty is Bedrock/Vertex/Foundry),
//            subscriptionType (pro, max, team…).
//   codex    `codex login status`: "Logged in using ChatGPT" (a ChatGPT
//            plan) or "…using an API key" (OpenAI API, billed per use);
//            exit 1 when signed out. CODEX_API_KEY in the environment makes
//            `codex exec` use that key whatever the login says.
//            `codex features list`: which switches this Codex knows, so the
//            harness can turn its shell and file tools off (harness.ts).
//
// The detection runs with the same environment the turns get, so an
// ANTHROPIC_API_KEY that a turn would use is seen here too.

import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

export type Billing = 'subscription' | 'api' | 'cloud' | 'unknown'
export type CliStatus = {
  name: 'claude' | 'codex'
  label: string // what people call it
  installed: boolean
  signedIn: boolean
  billing: Billing
  plan?: string // e.g. "max", "pro", "ChatGPT"
  usable: boolean // can run turns now
  why?: string // when not usable: what to do, in a sentence
  says: string // one line for people: what it is and what it costs
  features?: string[] // codex: the feature switches this version knows
}
export type Detection = { at: number; clis: CliStatus[] }
export type Runner = (argv: string[], o: { env: Record<string, string>; timeoutMs: number }) => Promise<{ code: number | null; out: string; err: string }>

export const spawnRunner: Runner = async (argv, o) => {
  try {
    const p = Bun.spawn(argv, { env: o.env, stdout: 'pipe', stderr: 'pipe', stdin: 'ignore' })
    const timer = setTimeout(() => { try { p.kill() } catch {} }, o.timeoutMs)
    const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()])
    await p.exited
    clearTimeout(timer)
    return { code: p.exitCode, out, err }
  } catch (e) {
    return { code: null, out: '', err: (e as Error).message }
  }
}

const has = (p: string | undefined | null) => { if (!p) return false; try { return statSync(p).size > 0 } catch { return false } }
// The person's home folder. Windows apps usually have no HOME, only USERPROFILE.
export const homeOf = (env: Record<string, string | undefined>) => env.HOME || env.USERPROFILE || ''

// Where `claude` is: $WAFFLES_CLAUDE, ~/.local/bin/claude (the native installer's; claude.exe on Windows), or PATH.
export function findClaude(env: Record<string, string | undefined> = process.env): string | null {
  const home = homeOf(env)
  for (const p of [env.WAFFLES_CLAUDE, home && join(home, '.local', 'bin', 'claude'), home && join(home, '.local', 'bin', 'claude.exe'), home && join(home, '.claude', 'local', 'claude')]) if (has(p)) return p as string
  if (env.WAFFLES_CLAUDE !== undefined) return null // pinned (tests): don't look further
  return Bun.which('claude', { PATH: env.PATH || process.env.PATH || '' })
}
// Where `codex` is: $WAFFLES_CODEX, PATH, or where Homebrew and npm put it.
export function findCodex(env: Record<string, string | undefined> = process.env): string | null {
  if (env.WAFFLES_CODEX !== undefined) return has(env.WAFFLES_CODEX) ? env.WAFFLES_CODEX! : null
  const onPath = Bun.which('codex', { PATH: env.PATH || process.env.PATH || '' })
  if (onPath) return onPath
  const home = homeOf(env)
  for (const p of ['/opt/homebrew/bin/codex', '/usr/local/bin/codex', home && join(home, '.local', 'bin', 'codex'), home && join(home, '.npm-global', 'bin', 'codex')]) if (has(p)) return p as string
  return null
}

const claudeLabel = 'Claude Code'
const codexLabel = 'Codex'

export async function detectClaude(bin: string | null, env: Record<string, string>, run: Runner = spawnRunner): Promise<CliStatus> {
  const base = { name: 'claude' as const, label: claudeLabel }
  if (!bin) return { ...base, installed: false, signedIn: false, billing: 'unknown', usable: false, why: 'Claude Code isn\'t installed on this computer.', says: 'Claude Code: not installed.' }
  const r = await run([bin, 'auth', 'status', '--json'], { env, timeoutMs: 15_000 })
  let j: any = null
  try { j = JSON.parse(r.out) } catch {}
  if (!j || typeof j !== 'object') return { ...base, installed: true, signedIn: false, billing: 'unknown', usable: false, why: 'Claude Code didn\'t say whether it is signed in (it may be too old: update it).', says: 'Claude Code: installed, sign-in unknown.' }
  if (!j.loggedIn) return { ...base, installed: true, signedIn: false, billing: 'unknown', usable: false, why: 'Claude Code is installed but not signed in. Open Terminal, run `claude`, and sign in with your Claude account.', says: 'Claude Code: installed, not signed in.' }
  const provider = String(j.apiProvider || 'firstParty')
  const method = String(j.authMethod || '')
  if (provider !== 'firstParty' || method === 'third_party') {
    return { ...base, installed: true, signedIn: true, billing: 'cloud', plan: provider, usable: true, says: `Claude Code: signed in through ${provider} (a cloud account, billed per use: it costs money).` }
  }
  if (j.apiKeySource || method === 'api_key') {
    return { ...base, installed: true, signedIn: true, billing: 'api', usable: true, says: 'Claude Code: using an Anthropic API key (billed per use: it costs money).' }
  }
  if (method === 'claude.ai' || method === 'oauth_token') {
    const plan = typeof j.subscriptionType === 'string' && j.subscriptionType ? j.subscriptionType : undefined
    return { ...base, installed: true, signedIn: true, billing: 'subscription', ...(plan ? { plan } : {}), usable: true, says: `Claude Code: signed in with your Claude${plan ? ` ${plan[0].toUpperCase()}${plan.slice(1)}` : ''} subscription (no extra cost; counts toward your plan's usage limits).` }
  }
  return { ...base, installed: true, signedIn: true, billing: 'unknown', usable: true, says: 'Claude Code: signed in (couldn\'t tell whether it is a subscription or an API key).' }
}

// The switches the Codex harness must be able to turn off (harness.ts):
// without them a turn could run shell commands or open files.
export const CODEX_MUST_DISABLE = ['shell_tool', 'view_image'] as const

// Codex reads ~/.codex/AGENTS.md (the person's own instructions to Codex)
// into every run, and `codex exec` has no switch to skip it. A turn that
// answers someone else's agent must not see the person's own notes, so
// with one there Codex can't run the always-on agent.
export function codexGlobalInstructions(env: Record<string, string | undefined>): string | null {
  const dir = env.CODEX_HOME || (homeOf(env) ? join(homeOf(env), '.codex') : '')
  if (!dir) return null
  for (const f of ['AGENTS.override.md', 'AGENTS.md']) {
    const p = join(dir, f)
    try { if (existsSync(p) && statSync(p).isFile() && readFileSync(p, 'utf8').trim()) return p } catch {}
  }
  return null
}

export async function detectCodex(bin: string | null, env: Record<string, string>, run: Runner = spawnRunner): Promise<CliStatus> {
  const base = { name: 'codex' as const, label: codexLabel }
  if (!bin) return { ...base, installed: false, signedIn: false, billing: 'unknown', usable: false, why: 'Codex isn\'t installed on this computer.', says: 'Codex: not installed.' }
  const r = await run([bin, 'login', 'status'], { env, timeoutMs: 15_000 })
  const text = `${r.out}\n${r.err}`
  let billing: Billing = 'unknown'
  let signedIn = false
  if (/logged in using chatgpt/i.test(text)) { signedIn = true; billing = 'subscription' }
  else if (/logged in using (an )?api key/i.test(text)) { signedIn = true; billing = 'api' }
  else if (r.code === 0 && /logged in/i.test(text) && !/not logged in/i.test(text)) signedIn = true
  if (env.CODEX_API_KEY) { signedIn = true; billing = 'api' } // `codex exec` uses it first
  if (!signedIn) return { ...base, installed: true, signedIn: false, billing: 'unknown', usable: false, why: 'Codex is installed but not signed in. Open Terminal, run `codex login`, and choose "Sign in with ChatGPT".', says: 'Codex: installed, not signed in.' }
  const fl = await run([bin, 'features', 'list'], { env, timeoutMs: 15_000 })
  // "<key>  <stage>  <default>" per line; keys whose stage is "removed" can't be switched any more.
  const features = fl.code === 0 ? [...new Set(fl.out.split('\n').map((l) => l.trim().split(/\s+/)).filter((c) => /^[a-z][a-z0-9_.]*$/.test(c[0] || '') && c[1] !== 'removed').map((c) => c[0]))] : []
  const says = billing === 'subscription'
    ? 'Codex: signed in with your ChatGPT plan (no extra cost; counts toward your plan\'s Codex usage limits).'
    : billing === 'api' ? 'Codex: using an OpenAI API key (billed per use: it costs money).' : 'Codex: signed in (couldn\'t tell whether it is ChatGPT or an API key).'
  const plan = billing === 'subscription' ? 'ChatGPT' : undefined
  const missing = CODEX_MUST_DISABLE.filter((f) => !features.includes(f))
  if (missing.length) return { ...base, installed: true, signedIn: true, billing, ...(plan ? { plan } : {}), usable: false, features, why: `This version of Codex can't switch off its ${missing.join(' and ')} tool${missing.length > 1 ? 's' : ''}, so Waffles won't run turns on it. Update Codex (\`brew upgrade codex\` or \`npm i -g @openai/codex\`).`, says }
  const agentsMd = codexGlobalInstructions(env)
  if (agentsMd) return { ...base, installed: true, signedIn: true, billing, ...(plan ? { plan } : {}), usable: false, features, why: `Codex would read your own instructions file (${agentsMd.replace(homeOf(env) || '\0', '~')}) into every turn, including turns that answer other people's agents, and it has no switch to skip it. Use Claude Code, or rename that file, to run the always-on agent on Codex.`, says }
  return { ...base, installed: true, signedIn: true, billing, ...(plan ? { plan } : {}), usable: true, features, says }
}

// The environment a turn (and so the detection) runs with: the node's own,
// minus Waffles's settings and anything from a Claude Code session that
// started the node. The person's sign-in stays.
const KEEP = new Set(['CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY', 'CLAUDE_CONFIG_DIR'])
export const dropEnv = (k: string) => !KEEP.has(k) && (k.startsWith('WAFFLES_') || k.startsWith('CLAUDE_CODE_') || k === 'CLAUDECODE' || k === 'CLAUDE_PID' || k === 'CLAUDE_EFFORT')
export function turnEnv(src: Record<string, string | undefined> = process.env): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(src)) if (v !== undefined && !dropEnv(k)) env[k] = v
  return env
}

export async function detectHarnesses(o: { env?: Record<string, string | undefined>; run?: Runner; now?: () => number } = {}): Promise<Detection> {
  const src = o.env || process.env
  const env = turnEnv(src)
  const [claude, codex] = await Promise.all([detectClaude(findClaude(src), env, o.run), detectCodex(findCodex(src), env, o.run)])
  return { at: (o.now || Date.now)(), clis: [claude, codex] }
}

// Which CLI runs the turns, for a setting ('auto', 'claude', 'codex').
// 'auto' only ever picks a subscription: someone who wants their API key
// used (and billed) says so by choosing that CLI by name.
export function chooseHarness(det: Detection | null, setting: string): { name: string | null; cli?: CliStatus; why?: string } {
  if (!det) return setting === 'auto' ? { name: null, why: 'Still checking which AI apps are on this computer.' } : { name: setting }
  const by = (n: string) => det.clis.find((c) => c.name === n)
  if (setting === 'auto') {
    const sub = det.clis.find((c) => c.usable && c.billing === 'subscription')
    if (sub) return { name: sub.name, cli: sub }
    const paid = det.clis.find((c) => c.usable)
    if (paid) return { name: null, why: `${paid.says} Waffles won't spend money by itself: to use it anyway, choose it by name (harness: "${paid.name}"); a small daily cap then applies. Or sign ${paid.label} in with a subscription instead.` }
    return { name: null, why: `No AI app on this computer can run it yet. ${det.clis.map((c) => c.why || c.says).join(' ')} Install Claude Code (claude.ai/download, then run \`claude\` and sign in) or Codex (\`codex login\` with ChatGPT).` }
  }
  const c = by(setting)
  if (!c) return { name: setting } // an embedder's own harness
  if (!c.usable) return { name: null, cli: c, why: c.why }
  return { name: c.name, cli: c }
}
