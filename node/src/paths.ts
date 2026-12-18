// Where a node keeps its things. Everything lives in one folder,
// ~/.yapping by default; YAP_HOME moves it, so tests (or two people on one
// Mac) can run two nodes side by side.
//
//   keys.json    device keypairs (mode 600)
//   config.json  server URL, device token, who we are (mode 600)
//   local-token  the secret local clients send as x-yap-token (mode 600)
//   node.db      messages, chats, assists… (SQLite)
//   bridges/     bridge sidecars' state (next phase)

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir, hostname } from 'node:os'
import { join } from 'node:path'
import { createHash, randomBytes } from 'node:crypto'

export const DEFAULT_SERVER = 'https://waffles.to'
// The server's old address. It keeps answering (server YAP_ORIGINS), so an
// install made before the rename stays on it: no forced migration.
export const LEGACY_SERVER = 'https://yap.luqmaan.dev' // codemod:keep
export const DEFAULT_PORT = 7790

// ── Which server, when none is named ─────────────────────────────────────
// The default is waffles.to. Until it answers (its DNS goes live on launch
// day), a client that hasn't been told a server uses the old address, which
// is the same server with the same accounts. The rule:
//   - YAP_SERVER, or a server in config.json other than the default: used as is.
//   - Otherwise probeServer() asks DEFAULT_SERVER/healthz (3 s). If it answers,
//     the default; if not, FALLBACK_SERVER. The answer is kept for 10 minutes in
//     <home>/server-reach.json (not config.json), and the daemon asks again
//     every 5 minutes, so clients move to waffles.to by themselves once it is live.
//   - config.json never gets the fallback written into it: saveConfig writes the
//     default in its place.
// Sign-in links come from the host the client reached (the server builds them per request).
export const FALLBACK_SERVER = LEGACY_SERVER
const REACH_TTL_MS = 10 * 60_000
let autoServer: string | null = null // what loadConfig put in place of DEFAULT_SERVER, in this process

const reachFile = (home: string) => join(home, 'server-reach.json')
function cachedReach(home: string): { server: string; at: number } | null {
  try {
    const r = JSON.parse(readFileSync(reachFile(home), 'utf8'))
    return typeof r.server === 'string' && typeof r.at === 'number' ? r : null
  } catch { return null }
}

// Is this home's server the automatic one (nothing named)?
export function serverIsAutomatic(home: string, env = process.env): boolean {
  if (env.YAP_SERVER) return false
  const path = join(home, 'config.json')
  if (!existsSync(path)) return true
  try {
    const c = JSON.parse(readFileSync(path, 'utf8'))
    return typeof c.server === 'string' && c.server.replace(/\/+$/, '') === DEFAULT_SERVER
  } catch { return false }
}

// Ask whether the default server answers; remember the answer for this home.
export async function probeServer(home: string, o: { timeoutMs?: number; fetch?: typeof fetch } = {}): Promise<string> {
  const f = o.fetch || fetch
  let server = FALLBACK_SERVER
  try {
    const r = await f(`${DEFAULT_SERVER}/healthz`, { signal: AbortSignal.timeout(o.timeoutMs ?? 3000) })
    if (r.ok) server = DEFAULT_SERVER
  } catch {}
  try { if (existsSync(home)) writePrivate(reachFile(home), JSON.stringify({ server, at: Date.now() })) } catch {}
  return server
}

// Before a command talks to the server: make sure the automatic choice is fresh (at most 3 s, then cached).
export async function settleServer(home: string, env = process.env): Promise<void> {
  if (env.YAP_NO_SERVER_PROBE || !serverIsAutomatic(home, env)) return
  const c = cachedReach(home)
  if (c && Date.now() - c.at < REACH_TTL_MS) return
  await probeServer(home)
}

export function yapHome(env = process.env): string {
  return env.YAP_HOME || join(homedir(), '.yapping')
}

// The folder is the owner's alone: messages and keys live here.
export function ensureHome(home: string): string {
  if (!existsSync(home)) mkdirSync(home, { recursive: true, mode: 0o700 })
  try { chmodSync(home, 0o700) } catch {}
  return home
}

// A file only its owner may read.
export function writePrivate(path: string, data: string) {
  writeFileSync(path, data, { mode: 0o600 })
  chmodSync(path, 0o600)
}

export type User = { id: string; name: string; email?: string; avatar?: string | null }

export type Config = {
  server: string
  deviceToken?: string
  deviceId?: string
  user?: User
  deviceName?: string
  // Which harness this person's agent is, for assistedBy and the chibi.
  agent?: string
  // Who installed the launchd agent ('mcpb': the Claude bundle, which may also remove it).
  service?: string
}

export function loadConfig(home: string, env = process.env): Config {
  const path = join(home, 'config.json')
  let cfg: Config = { server: DEFAULT_SERVER }
  if (existsSync(path)) {
    // A config from before the rename that never named a server meant the old address.
    cfg.server = LEGACY_SERVER
    try { cfg = { ...cfg, ...JSON.parse(readFileSync(path, 'utf8')) } } catch {}
  }
  // The environment wins, so tests and staging can point anywhere.
  if (env.YAP_SERVER) cfg.server = env.YAP_SERVER
  cfg.server = cfg.server.replace(/\/+$/, '')
  // Nothing named: the default, or the fallback while the default doesn't answer (probeServer).
  if (!env.YAP_SERVER && cfg.server === DEFAULT_SERVER && !env.YAP_NO_SERVER_PROBE) {
    const r = cachedReach(home)
    if (r && r.server !== DEFAULT_SERVER && Date.now() - r.at < 3 * REACH_TTL_MS) { cfg.server = r.server; autoServer = r.server }
  }
  return cfg
}

export function saveConfig(home: string, cfg: Config) {
  ensureHome(home)
  // Never write the fallback in: the default stays, so the client moves over by itself.
  if (autoServer && cfg.server === autoServer) cfg = { ...cfg, server: DEFAULT_SERVER }
  writePrivate(join(home, 'config.json'), JSON.stringify(cfg, null, 2))
}

// The local API's secret. Made once; local clients read it from disk.
export function localToken(home: string): string {
  ensureHome(home)
  const path = join(home, 'local-token')
  if (existsSync(path)) {
    const t = readFileSync(path, 'utf8').trim()
    if (t) return t
  }
  const t = randomBytes(24).toString('base64url')
  writePrivate(path, t)
  return t
}

// The port the local API actually got. 7790 is the default, but another
// program may hold it (agentbus does on some Macs), so the node takes the
// next free one and says which in YAP_HOME/api.json.
export function apiPort(home: string): number | undefined {
  try {
    const p = Number(JSON.parse(readFileSync(join(home, 'api.json'), 'utf8')).port)
    return p > 0 ? p : undefined
  } catch {
    return undefined
  }
}

// The node that last claimed this home's local API: its port and process.
export function apiInfo(home: string): { port: number; pid?: number } | undefined {
  try {
    const j = JSON.parse(readFileSync(join(home, 'api.json'), 'utf8'))
    return Number(j.port) > 0 ? { port: Number(j.port), pid: Number(j.pid) > 0 ? Number(j.pid) : undefined } : undefined
  } catch {
    return undefined
  }
}

// Which YAP_HOME a node serves, without saying the path: /health carries it
// so a client never talks to another home's node.
export const homeId = (home: string) => createHash('sha256').update(home).digest('hex').slice(0, 12)

export function saveApiPort(home: string, port: number) {
  writePrivate(join(home, 'api.json'), JSON.stringify({ port, pid: process.pid }))
}

export function localPort(env = process.env): number {
  return env.YAP_PORT ? Number(env.YAP_PORT) : DEFAULT_PORT
}

export function deviceName(): string {
  return hostname().replace(/\.local$/, '') || 'Mac'
}
