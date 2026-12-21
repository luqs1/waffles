// What runs a turn. The runtime hands a harness one bounded turn: a system
// prompt, a prompt (the inputs the runtime chose for this turn), the names of
// the tools it may use, and a turn token. The harness runs a model with those
// tools and nothing else, and says what it cost.
//
//   claude    the person's own Claude Code CLI, headless (`claude -p`): no
//             built-in tools, no settings, hooks, plugins or CLAUDE.md, no
//             session kept, only the turn's Waffles tools over a stdio MCP
//             server (`waffles agent-mcp`) that holds the turn token.
//   codex     the person's own Codex CLI (`codex exec`), on their ChatGPT
//             plan: shell, file, image, web, app and plugin tools switched
//             off, their config.toml, rules and project files not loaded, a
//             read-only sandbox, nothing kept; only the turn's Waffles tools.
//
// Both run on the person's own sign-in (detect.ts says which, and whether it
// is a subscription or billed per use). On a subscription nothing is billed:
// turns count toward the plan's usage. Only when a CLI is billed per use (an
// API key, a cloud account) does a dollar cap apply (`usdCap`).
//   scripted  for tests: a function plays the model and calls the tools
//             through the same node method the MCP server uses.
//
// The harness is not what keeps a turn safe: the node checks every tool call
// against the turn (./runtime.ts). A harness only has to not hand the model
// other tools.

import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { CODEX_MUST_DISABLE, findClaude, findCodex, turnEnv } from './detect'
export { findClaude, findCodex, dropEnv } from './detect'

export type TurnRun = {
  kind: string
  token: string // the turn's capability: every tool call carries it
  system: string
  prompt: string
  tools: readonly string[]
  model: string // '' = the CLI's own default
  usdCap: number | null // only when billed per use (API key, cloud); null on a subscription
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

// The MCP tool name Claude Code gives our tools: mcp__<server>__<tool>.
export const MCP_SERVER = 'yap'
export const claudeToolName = (t: string) => `mcp__${MCP_SERVER}__${t}`

// The argv for one headless turn. Exported for the tests: this list is the harness's half of the safety argument.
export function claudeArgs(bin: string, t: TurnRun, mcpConfigPath: string): string[] {
  return [
    bin, '-p', t.prompt,
    '--output-format', 'json',
    ...(t.model ? ['--model', t.model] : []),
    '--system-prompt', t.system,
    '--tools', '', // no built-in tools: no Bash, no files, no web
    '--strict-mcp-config', '--mcp-config', mcpConfigPath, // only the turn's Waffles tools
    '--allowedTools', ...t.tools.map(claudeToolName),
    '--permission-prompts', 'none', // anything else that would ask is refused
    '--restricted', // ignore user/project settings, hooks and plugins; no code-running tools
    '--no-session-persistence', // nothing carried from one turn to the next
    '--disable-slash-commands',
    // Billed per use (an API key): a hard cap per turn. On a subscription there is no bill to cap.
    ...(t.usdCap != null ? ['--max-budget-usd', String(t.usdCap)] : []),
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
      writeFileSync(cfgPath, JSON.stringify({ mcpServers: { [MCP_SERVER]: { command: cmd, args, env: { WAFFLES_HOME: t.home, WAFFLES_TURN: t.token, WAFFLES_API_BASE: t.apiBase } } } }), { mode: 0o600 })
      // Not "inside" whatever started the node (a Claude Code session's own
      // variables), and none of Waffles's settings; the person's sign-in stays.
      const env = turnEnv()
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

// ── Codex ────────────────────────────────────────────────────────────────
// Everything Codex could otherwise hand the model, switched off where this
// version knows the switch (detect.ts lists them; CODEX_MUST_DISABLE must be
// among them or the CLI isn't used). A turn then has the Waffles tools and
// nothing else: no shell, no files, no pictures from disk, no web, no apps,
// plugins, skills, memories or hooks. (Not `code_mode_host`: current Codex
// routes MCP tool calls through it; with it off the Waffles tools can't be
// called. Checked with a real turn: drivers/agentcfg/codex-smoke.ts.)
export const CODEX_DISABLE = [
  ...CODEX_MUST_DISABLE, 'unified_exec', 'shell_snapshot', 'apps', 'plugins', 'remote_plugin', 'plugin_sharing', 'hooks', 'memories',
  'browser_use', 'browser_use_external', 'computer_use', 'in_app_browser', 'image_generation', 'multi_agent', 'multi_agent_v2',
  'goals', 'skill_search', 'skill_mcp_dependency_install', 'tool_suggest', 'code_mode', 'workspace_dependencies',
  'worktrees', 'sleep_tool', 'realtime_conversation',
] as const
const toml = (v: string) => JSON.stringify(v) // a TOML basic string (JSON's escapes are valid TOML)
const tomlList = (v: readonly string[]) => `[${v.map(toml).join(', ')}]`

// The argv for one `codex exec` turn (the prompt goes on stdin: "-").
// Exported for the tests: like claudeArgs, this list is the harness's half of the safety argument.
export function codexArgs(bin: string, t: TurnRun, o: { work: string; features: readonly string[]; mcp: string[] }): string[] {
  const [cmd, ...args] = o.mcp
  const known = new Set(o.features)
  return [
    bin, 'exec',
    '--json', // events on stdout, one per line
    '--ephemeral', // no session files: nothing carried to the next turn
    '--skip-git-repo-check',
    '--ignore-user-config', // not the person's config.toml: none of their MCP servers, profiles or settings
    '--ignore-rules', // nor their exec-policy rules
    '-s', 'read-only', // if anything were left that could touch the disk, it can't write
    '-C', o.work, // an empty folder: no project files, no AGENTS.md
    '-c', 'approval_policy="never"', // anything that would ask is refused
    '-c', 'web_search="disabled"',
    '-c', 'project_doc_max_bytes=0',
    '-c', 'include_environment_context=false',
    '-c', 'include_apps_instructions=false',
    '-c', 'memories.use_memories=false', '-c', 'memories.generate_memories=false',
    '-c', 'skills.bundled.enabled=false',
    '-c', `developer_instructions=${toml(t.system)}`,
    // Only the turn's Waffles tools, over `waffles agent-mcp`. The turn token
    // reaches it through the environment (env_vars names it), never argv.
    '-c', `mcp_servers.${MCP_SERVER}.command=${toml(cmd)}`,
    '-c', `mcp_servers.${MCP_SERVER}.args=${tomlList(args)}`,
    '-c', `mcp_servers.${MCP_SERVER}.env_vars=${tomlList(['WAFFLES_HOME', 'WAFFLES_TURN', 'WAFFLES_API_BASE'])}`,
    '-c', `mcp_servers.${MCP_SERVER}.enabled_tools=${tomlList(t.tools)}`,
    // Codex asks before an MCP tool runs, and "never" would refuse: these are the turn's own tools.
    '-c', `mcp_servers.${MCP_SERVER}.default_tools_approval_mode="approve"`,
    '-c', `mcp_servers.${MCP_SERVER}.startup_timeout_sec=20`,
    ...CODEX_DISABLE.filter((f) => known.has(f)).flatMap((f) => ['--disable', f]),
    ...(t.model ? ['-m', t.model] : []),
    '-',
  ]
}

// What `codex exec --json` said: the last message, tokens, tool calls, or the error.
export function parseCodexEvents(out: string): { text: string; usage: TurnUsage; toolCalls: number; error?: string } {
  let text = ''
  let error: string | undefined
  let toolCalls = 0
  const usage = { inputTokens: 0, outputTokens: 0, usd: 0 } // no price from Codex: a ChatGPT plan isn't billed per turn
  for (const line of out.split('\n')) {
    let ev: any
    try { ev = JSON.parse(line) } catch { continue }
    if (ev?.type === 'item.completed' && ev.item?.type === 'agent_message') text = String(ev.item.text || '')
    else if (ev?.type === 'item.completed' && ev.item?.type === 'mcp_tool_call') toolCalls++
    else if (ev?.type === 'turn.completed' && ev.usage) {
      usage.inputTokens += Number(ev.usage.input_tokens || 0)
      usage.outputTokens += Number(ev.usage.output_tokens || 0)
    } else if (ev?.type === 'turn.failed') error = String(ev.error?.message || 'the turn failed')
    else if (ev?.type === 'error') error = String(ev.message || 'error')
  }
  return { text, usage, toolCalls, ...(error ? { error } : {}) }
}

export function codexHarness(o: { bin?: string; features: () => readonly string[] }): Harness {
  return {
    name: 'codex',
    available: () => (o.bin || findCodex() ? null : 'Codex (`codex`) is not installed on this computer.'),
    async run(t) {
      const bin = o.bin || findCodex()
      if (!bin) return { ok: false, error: 'Codex (`codex`) is not installed on this computer.', usage: ZERO }
      const features = o.features()
      const missing = CODEX_MUST_DISABLE.filter((f) => !features.includes(f))
      if (missing.length) return { ok: false, error: `This Codex can't switch off ${missing.join(', ')}; not running a turn on it.`, usage: ZERO }
      const work = join(t.home, 'agent', 'work')
      mkdirSync(work, { recursive: true, mode: 0o700 })
      const env = { ...turnEnv(), WAFFLES_HOME: t.home, WAFFLES_TURN: t.token, WAFFLES_API_BASE: t.apiBase }
      const p = Bun.spawn(codexArgs(bin, t, { work, features, mcp: agentMcpCommand() }), { cwd: work, env, stdout: 'pipe', stderr: 'pipe', stdin: new Blob([t.prompt]) })
      const kill = () => { try { p.kill() } catch {} }
      t.signal.addEventListener('abort', kill)
      const timer = setTimeout(kill, t.timeoutMs)
      const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()])
      await p.exited
      clearTimeout(timer)
      t.signal.removeEventListener('abort', kill)
      const r = parseCodexEvents(out)
      if (t.signal.aborted) return { ok: false, error: 'stopped', usage: r.usage }
      if (r.error || p.exitCode !== 0) return { ok: false, error: String(r.error || err.trim().split('\n').pop() || `codex exited ${p.exitCode}`).slice(0, 500), usage: r.usage, toolCalls: r.toolCalls }
      return { ok: true, text: r.text, usage: r.usage, toolCalls: r.toolCalls }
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
