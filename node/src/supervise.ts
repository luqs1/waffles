// `waffles supervise`: keep this home's node running (Windows).
//
// What launchd's KeepAlive and systemd's Restart=always do on the other
// systems. Started at login by the Run entry `waffles service install` writes
// (as wafflesd.exe, which opens no console window), it runs `waffles daemon` with
// its window hidden, appends what the node prints to daemon.log (as the
// launchd agent does), and starts it again whenever it stops: at once after
// a long run, at most once every ten seconds if it keeps stopping.
//
// One supervisor per home: supervisor.json names it, and a second one that
// finds the first still running leaves.

import { closeSync, existsSync, openSync, readFileSync, renameSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { ensureHome, writePrivate } from './paths'
import { alive, selfCommand, serviceEnvFile, supervisorFile } from './service'

export const THROTTLE_MS = 10_000
export const LOG_LIMIT = 10 * 1024 * 1024

// The node's command: waffles.exe beside wafflesd.exe, or this same program.
export function daemonCommand(exe = process.execPath): string[] {
  const m = /^(.*)([\\/])wafflesd\.exe$/i.exec(exe)
  if (m) return [`${m[1]}${m[2]}waffles.exe`, 'daemon']
  return [...selfCommand(), 'daemon']
}

// The settings `waffles service install` was run with (WAFFLES_SERVER and the like).
export function serviceEnv(home: string): Record<string, string> {
  try {
    const env = JSON.parse(readFileSync(serviceEnvFile(home), 'utf8')).env
    return env && typeof env === 'object' ? env : {}
  } catch { return {} }
}

// daemon.log is kept to about ten megabytes: the older half moves to daemon.log.1.
export function rotate(path: string, limit = LOG_LIMIT) {
  try { if (statSync(path).size > limit) renameSync(path, `${path}.1`) } catch {}
}

export type SuperviseOpts = {
  home: string
  command?: string[]
  throttleMs?: number
  // Stop after this many runs of the node (tests).
  runs?: number
  log?: (line: string) => void
}

export async function supervise(o: SuperviseOpts): Promise<void> {
  const home = ensureHome(o.home)
  const file = supervisorFile(home)
  let other = 0
  try { other = Number(JSON.parse(readFileSync(file, 'utf8')).pid) || 0 } catch {}
  if (other && other !== process.pid && alive(other)) return o.log?.(`a supervisor is already running for ${home} (pid ${other})`)
  writePrivate(file, JSON.stringify({ pid: process.pid, startedAt: Date.now() }))
  const cmd = o.command || daemonCommand()
  const throttle = o.throttleMs ?? THROTTLE_MS
  const logPath = join(home, 'daemon.log')
  const env = { ...process.env, ...serviceEnv(home), WAFFLES_HOME: home }
  for (let n = 0; o.runs === undefined || n < o.runs; n++) {
    rotate(logPath)
    const fd = openSync(logPath, 'a')
    const started = Date.now()
    let code: number | null = null
    try {
      const child = Bun.spawn(cmd, { env, stdin: 'ignore', stdout: fd, stderr: fd, windowsHide: true } as Parameters<typeof Bun.spawn>[1])
      closeSync(fd)
      code = await child.exited
    } catch (e) {
      try { closeSync(fd) } catch {}
      o.log?.(`couldn't start the node: ${(e as Error).message}`)
    }
    // Someone else took over this home (a reinstall): leave it to them.
    if (!existsSync(file) || readFileSync(file, 'utf8').indexOf(`"pid":${process.pid}`) < 0) return
    const ran = Date.now() - started
    o.log?.(`the node stopped (exit ${code}) after ${Math.round(ran / 1000)}s; starting it again`)
    if (o.runs !== undefined && n + 1 >= o.runs) break
    if (ran < throttle) await Bun.sleep(throttle - ran)
  }
}
