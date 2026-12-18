// What runs a turn. The runtime hands a harness one bounded turn: a system
// prompt, a prompt (the inputs the runtime chose for this turn), the names of
// the tools it may use, and a turn token. The harness runs a model with those
// tools and nothing else, and says what it cost.
//
//   claude    the person's own Claude Code CLI, headless (`claude -p`): no
//             built-in tools, no settings, hooks, plugins or CLAUDE.md, no
//             session kept, only the turn's Waffles tools over a stdio MCP
//             server (`waffles agent-mcp`) that holds the turn token.
//   scripted  for tests: a function plays the model and calls the tools
//             through the same node method the MCP server uses.
//
// The harness is not what keeps a turn safe: the node checks every tool call
// against the turn (./runtime.ts). A harness only has to not hand the model
// other tools.

import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

export type TurnRun = {
  kind: string
  token: string // the turn's capability: every tool call carries it
  system: string
  prompt: string
  tools: readonly string[]
  model: string
  usdCap: number
  timeoutMs: number
  home: string
  apiBase: string // the node's local API, for the MCP server
  signal: AbortSignal // the kill switch, or the timeout
}
export type TurnUsage = { inputTokens: number; outputTokens: number; usd: number }
export type TurnResult = { ok: boolean; text?: string; error?: string; usage: TurnUsage; toolCalls?: number }
export type Harness = { name: string; available?: () => string | null; run(t: TurnRun): Promise<TurnResult> } // available: null when ready, else why not

export const ZERO: TurnUsage = { inputTokens: 0, outputTokens: 0, usd: 0 }

// How to start `waffles agent-mcp`: this binary, or (from source) bun on cli.ts.
export function agentMcpCommand(): string[] {
  const compiled = !/(^|[\\/])bun(\.exe)?$/.test(process.execPath)
  return compiled ? [process.execPath, 'agent-mcp'] : [process.execPath, resolve(import.meta.dir, '..', 'cli.ts'), 'agent-mcp']
}

// Where `claude` is: $YAP_CLAUDE, ~/.local/bin/claude (the native installer's), or PATH.
export function findClaude(): string | null {
  const home = process.env.HOME || ''
  for (const p of [process.env.YAP_CLAUDE, home && join(home, '.local', 'bin', 'claude'), home && join(home, '.claude', 'local', 'claude')]) {
    if (p && Bun.file(p).size > 0) return p
  }
  return Bun.which('claude')
}

const KEEP = new Set(['CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY', 'CLAUDE_CONFIG_DIR'])
export const dropEnv = (k: string) => !KEEP.has(k) && (k.startsWith('YAP_') || k.startsWith('CLAUDE_CODE_') || k === 'CLAUDECODE' || k === 'CLAUDE_PID' || k === 'CLAUDE_EFFORT')

// The MCP tool name Claude Code gives our tools: mcp__<server>__<tool>.
export const MCP_SERVER = 'yap'
export const claudeToolName = (t: string) => `mcp__${MCP_SERVER}__${t}`

// The argv for one headless turn. Exported for the tests: this list is the harness's half of the safety argument.
export function claudeArgs(bin: string, t: TurnRun, mcpConfigPath: string): string[] {
  return [
    bin, '-p', t.prompt,
    '--output-format', 'json',
    '--model', t.model,
    '--system-prompt', t.system,
    '--tools', '', // no built-in tools: no Bash, no files, no web
    '--strict-mcp-config', '--mcp-config', mcpConfigPath, // only the turn's Waffles tools
    '--allowedTools', ...t.tools.map(claudeToolName),
    '--permission-prompts', 'none', // anything else that would ask is refused
    '--restricted', // ignore user/project settings, hooks and plugins; no code-running tools
    '--no-session-persistence', // nothing carried from one turn to the next
    '--disable-slash-commands',
    '--max-budget-usd', String(t.usdCap),
  ]
}

export function claudeHarness(o: { bin?: string } = {}): Harness {
  return {
    name: 'claude',
    available: () => (o.bin || findClaude() ? null : 'Claude Code (`claude`) is not installed on this computer.'),
    async run(t) {
      const bin = o.bin || findClaude()
      if (!bin) return { ok: false, error: 'Claude Code (`claude`) is not installed on this computer.', usage: ZERO }
      const dir = join(t.home, 'agent')
      const work = join(dir, 'work') // an empty folder: nothing to read, no CLAUDE.md
      mkdirSync(work, { recursive: true, mode: 0o700 })
      const cfgPath = join(dir, `turn-${t.token.slice(0, 10)}.json`)
      const [cmd, ...args] = agentMcpCommand()
      writeFileSync(cfgPath, JSON.stringify({ mcpServers: { [MCP_SERVER]: { command: cmd, args, env: { YAP_HOME: t.home, YAP_TURN: t.token, YAP_API_BASE: t.apiBase } } } }), { mode: 0o600 })
      // Not "inside" whatever started the node (a Claude Code session's own
      // variables), and none of Waffles's settings; the person's sign-in stays.
      const env: Record<string, string> = {}
      for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !dropEnv(k)) env[k] = v
      try {
        const p = Bun.spawn(claudeArgs(bin, t, cfgPath), { cwd: work, env, stdout: 'pipe', stderr: 'pipe', stdin: 'ignore' })
        const kill = () => { try { p.kill() } catch {} }
        t.signal.addEventListener('abort', kill)
        const timer = setTimeout(kill, t.timeoutMs)
        const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()])
        await p.exited
        clearTimeout(timer)
        t.signal.removeEventListener('abort', kill)
        let res: any = null
        try { res = JSON.parse(out) } catch {}
        const u = res?.usage || {}
        const usage = { inputTokens: (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0), outputTokens: u.output_tokens || 0, usd: Number(res?.total_cost_usd || 0) }
        if (t.signal.aborted) return { ok: false, error: 'stopped', usage }
        if (!res || res.is_error) return { ok: false, error: String(res?.result || err || out || `claude exited ${p.exitCode}`).slice(0, 500), usage }
        return { ok: true, text: String(res.result || ''), usage, toolCalls: Math.max(0, (res.num_turns || 1) - 1) }
      } finally {
        rmSync(cfgPath, { force: true })
      }
    },
  }
}

// Tests: `script` plays the model. It gets the prompt and a `call` that goes
// through the node exactly as the MCP server does (the turn token and all).
export type Script = (t: TurnRun & { call: (tool: string, args?: Record<string, unknown>) => Promise<any> }) => Promise<string | void> | string | void
export function scriptedHarness(script: Script, callTool: (token: string, tool: string, args: Record<string, unknown>) => Promise<any>, usage: TurnUsage = { inputTokens: 1000, outputTokens: 100, usd: 0.01 }): Harness & { runs: TurnRun[] } {
  const runs: TurnRun[] = []
  return {
    name: 'scripted',
    runs,
    async run(t) {
      runs.push(t)
      let calls = 0
      try {
        const text = await script({ ...t, call: (tool, args = {}) => { calls++; return callTool(t.token, tool, args) } })
        return { ok: true, text: text || '', usage, toolCalls: calls }
      } catch (e) {
        return { ok: false, error: (e as Error).message, usage, toolCalls: calls }
      }
    },
  }
}
