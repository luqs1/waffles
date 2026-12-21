// What the Slack desktop app keeps on this computer, read without touching
// Slack: the app (Electron, so Chromium underneath) persists its client
// state (workspaces, channels, people, read marks and the messages it has
// loaded) as one IndexedDB value, which Chromium writes as a file under
// IndexedDB/https_app.slack.com_0.indexeddb.blob/. Each file is optionally
// Snappy-compressed, wrapped in Blink's envelope, and V8-serialized.
//
// Only that folder is read, read-only. Cookies and Local Storage (where the
// app's sign-in lives) are never opened, and of the decoded state only
// messages, conversations and people are kept: nothing else leaves this file.
//
// Prior art: openclaw/slacrawl (desktop mode); TalTech 2024 forensic study of
// Slack's IndexedDB (no per-channel cap, written lazily, wiped at sign-out).

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { decodeEnvelope } from '../../lib/indexeddb'
import { redactTokens } from '../slack-text'

export const BLOB_DIR = join('IndexedDB', 'https_app.slack.com_0.indexeddb.blob')

// Where the Slack desktop app keeps its data, most likely first. WAFFLES_SLACK_DESKTOP_DIR
// overrides (tests point it at a fixture, or nowhere).
export function slackDesktopDirs(env = process.env, platform: string = process.platform): string[] {
  if (env.WAFFLES_SLACK_DESKTOP_DIR) return [env.WAFFLES_SLACK_DESKTOP_DIR]
  const h = homedir()
  if (platform === 'darwin') return [
    join(h, 'Library', 'Application Support', 'Slack'), // downloaded from slack.com
    join(h, 'Library', 'Containers', 'com.tinyspeck.slackmacgap', 'Data', 'Library', 'Application Support', 'Slack'), // the App Store build (reading it asks macOS for access)
  ]
  if (platform === 'win32') return [join(env.APPDATA || join(h, 'AppData', 'Roaming'), 'Slack')]
  return [join(env.XDG_CONFIG_HOME || join(h, '.config'), 'Slack'), join(h, 'snap', 'slack', 'current', '.config', 'Slack'), join(h, '.var', 'app', 'com.slack.Slack', 'config', 'Slack')]
}
export const inContainer = (dir: string) => dir.includes(`${join('Library', 'Containers')}`)

// The first data folder that has Slack's IndexedDB in it, or null.
export function findSlackDesktop(env = process.env, platform: string = process.platform): string | null {
  for (const d of slackDesktopDirs(env, platform)) {
    try { if (existsSync(join(d, BLOB_DIR))) return d } catch {}
  }
  return null
}

export type DesktopChannel = { id: string; kind: 'im' | 'mpim' | 'private' | 'public'; name?: string; user?: string; members?: string[]; lastRead?: string; isMember?: boolean; unread?: number }
export type DesktopMember = { id: string; name: string; handle?: string }
export type DesktopMessage = Record<string, any> & { ts: string; channel: string }
export type DesktopState = {
  team: string
  teamName: string
  user: string
  channels: Map<string, DesktopChannel>
  members: Map<string, DesktopMember>
  messages: DesktopMessage[]
  file: string
  mtimeMs: number
}

// The blob files and their sizes and times: cheap to compare between looks.
export function blobFiles(dir: string): { path: string; size: number; mtimeMs: number }[] {
  const root = join(dir, BLOB_DIR)
  const out: { path: string; size: number; mtimeMs: number }[] = []
  const walk = (d: string, depth: number) => {
    if (depth > 4) return
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name)
      if (e.isDirectory()) walk(p, depth + 1)
      else if (e.isFile()) { const s = statSync(p); out.push({ path: p, size: s.size, mtimeMs: s.mtimeMs }) }
    }
  }
  walk(root, 0)
  return out.sort((a, b) => (a.path < b.path ? -1 : 1))
}

// A blob file's bytes → the value inside (../../lib/indexeddb.ts reads
// Blink's envelope: Snappy, the v21 trailer, then V8). Null for files that
// aren't a stored value at all (an image a page kept, say).
//
// Only the parts of Slack's state Waffles uses are decoded at all: every
// other top-level part, and all of bootData but the team and user ids, is
// skipped while decoding (its strings never become strings in memory), and
// anything token-shaped left anywhere is hidden as it is decoded.
const KEEP = new Set(['bootData', 'selfTeamIds', 'teams', 'channels', 'members', 'messages', 'threads', 'channelCursors', 'unreadChannelCounts'])
const KEEP_BOOT = new Set(['team_id', 'user_id', 'team_name'])
export const DECODE_ONLY = {
  drop: (p: readonly string[]) => (p.length === 1 && !KEEP.has(p[0])) || (p.length === 2 && p[0] === 'bootData' && !KEEP_BOOT.has(p[1])),
  redact: redactTokens,
}
export function decodeBlob(raw: Uint8Array): unknown | null {
  if (raw.length < 3 || raw[0] !== 0xff) return null
  return decodeEnvelope(raw, undefined, 0, DECODE_ONLY)
}

const looksLikeMessage = (e: any) => !!e && typeof e === 'object' && !Array.isArray(e) && (typeof e.ts === 'string' || typeof e.ts === 'number') && (e.type === 'message' || typeof e.text === 'string' || typeof e.subtype === 'string' || typeof e.user === 'string')
const isConv = (k: string) => /^[CDG][A-Z0-9]{2,}$/.test(k)

// Messages under one conversation: keyed by ts, in arrays, or nested a
// little (threads keep replies under the parent). Attachments, files and
// blocks hold message-like things that aren't messages: not walked.
function collect(node: unknown, channel: string, out: Map<string, DesktopMessage>, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 5) return
  const items = node instanceof Map ? [...node.entries()] : Array.isArray(node) ? node.map((v, i) => [String(i), v] as const) : Object.entries(node as object)
  for (const [k, v] of items) {
    if (k === 'attachments' || k === 'files' || k === 'blocks' || k === 'metadata' || k === 'root') continue
    if (looksLikeMessage(v)) {
      const ts = String((v as any).ts)
      const ch = String((v as any).channel || channel)
      if (ch === channel && !out.has(ts)) out.set(ts, { ...(v as object), ts, channel } as DesktopMessage)
      // A parent with its replies kept inside it.
      if (Array.isArray((v as any).replies)) collect((v as any).replies, channel, out, depth + 1)
      continue
    }
    collect(v, channel, out, depth + 1)
  }
}

function entries(x: unknown): [string, any][] {
  if (!x || typeof x !== 'object') return []
  return x instanceof Map ? [...x.entries()].map(([k, v]) => [String(k), v]) : Object.entries(x as object)
}

// A decoded client state → what Waffles needs, or null if it isn't one.
export function fromState(v: any, file = '', mtimeMs = 0): DesktopState | null {
  if (!v || typeof v !== 'object' || (!v.messages && !v.channels)) return null
  const team = String(v.selfTeamIds?.teamId || v.selfTeamIds?.defaultWorkspaceId || v.bootData?.team_id || '')
  const user = String(v.bootData?.user_id || v.selfUserId || '')
  if (!team || !user) return null
  const teamObj = entries(v.teams).map(([, t]) => t).find((t) => t?.id === team)
  const teamName = String(teamObj?.name || v.bootData?.team_name || teamObj?.domain || 'Slack')
  const channels = new Map<string, DesktopChannel>()
  const cursors: Record<string, unknown> = Object.fromEntries(entries(v.channelCursors))
  const counts: Record<string, any> = Object.fromEntries(entries(v.unreadChannelCounts))
  for (const [, c] of entries(v.channels)) {
    if (!c || typeof c !== 'object' || typeof c.id !== 'string') continue
    const kind: DesktopChannel['kind'] = c.is_im ? 'im' : c.is_mpim ? 'mpim' : c.is_private || c.is_group ? 'private' : 'public'
    channels.set(c.id, {
      id: c.id, kind,
      ...(typeof c.name === 'string' && kind !== 'im' ? { name: c.name } : {}),
      ...(typeof c.user === 'string' ? { user: c.user } : {}),
      ...(Array.isArray(c.members) ? { members: c.members.filter((m: unknown) => typeof m === 'string') } : {}),
      // Slack's read mark: on the channel (older builds) or in channelCursors (4.4x+).
      ...(typeof c.last_read === 'string' ? { lastRead: c.last_read } : typeof cursors[c.id] === 'string' ? { lastRead: cursors[c.id] } : {}),
      // Slack's own unread count, when it keeps one.
      ...(typeof counts[c.id]?.unreadCnt === 'number' ? { unread: counts[c.id].unreadCnt } : {}),
      ...(typeof c.is_member === 'boolean' ? { isMember: c.is_member } : {}),
    })
  }
  const members = new Map<string, DesktopMember>()
  for (const [, m] of entries(v.members)) {
    if (!m || typeof m !== 'object' || typeof m.id !== 'string') continue
    const name = String(m.profile?.display_name || m.profile?.real_name || m.real_name || m.name || '').trim()
    members.set(m.id, { id: m.id, name: name || m.id, ...(m.name ? { handle: `@${m.name}` } : {}) })
  }
  const byConv = new Map<string, Map<string, DesktopMessage>>()
  for (const src of [v.messages, v.threads]) {
    for (const [ch, node] of entries(src)) {
      if (!isConv(ch)) continue
      const out = byConv.get(ch) || new Map()
      collect(node, ch, out)
      byConv.set(ch, out)
    }
  }
  const messages = [...byConv.values()].flatMap((m) => [...m.values()])
  return { team, teamName, user, channels, members, messages, file, mtimeMs }
}

export type ReadResult = { states: DesktopState[]; skipped: { file: string; why: string }[] }

// Every workspace in the cache, the richest blob per workspace.
export function readSlackDesktop(dir: string): ReadResult {
  const skipped: ReadResult['skipped'] = []
  const best = new Map<string, DesktopState>()
  for (const f of blobFiles(dir)) {
    let st: DesktopState | null = null
    try {
      const v = decodeBlob(new Uint8Array(readFileSync(f.path)))
      if (v === null) continue
      st = fromState(v, f.path, f.mtimeMs)
    } catch (e) {
      skipped.push({ file: f.path, why: (e as Error).message })
      continue
    }
    if (!st) continue
    const prev = best.get(st.team)
    const score = (s: DesktopState) => s.messages.length + s.channels.size
    if (!prev || score(st) > score(prev) || (score(st) === score(prev) && st.mtimeMs > prev.mtimeMs)) best.set(st.team, st)
  }
  return { states: [...best.values()], skipped }
}
