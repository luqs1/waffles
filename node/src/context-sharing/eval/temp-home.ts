// Every eval and test of context sharing runs in a throwaway home, and checks
// that it is one: an earlier run once migrated a real ~/.yapping by accident.

import { mkdtempSync, realpathSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { wafflesHome } from '../../paths'

const inside = (p: string, dir: string) => { const a = resolve(p), b = resolve(dir); return a === b || a.startsWith(b + '/') }

// The real home is read once, before anything changes HOME.
const REAL_HOME = process.env.WAFFLES_REAL_HOME || homedir()
const REAL_DATA = ['.yapping', '.waffles'].map((d) => join(REAL_HOME, d))

export function assertNotRealHome(path: string) {
  const p = (() => { try { return realpathSync(path) } catch { return resolve(path) } })()
  for (const real of REAL_DATA) if (inside(p, real) || inside(path, real)) throw new Error(`refusing to run: ${path} is the real ${real}`)
  if (resolve(path) === resolve(REAL_HOME)) throw new Error(`refusing to run: ${path} is the real home`)
}

// Point HOME and WAFFLES_HOME at a fresh temporary folder, check, and return it.
export function useTempHome(label = 'waffles-cs-'): string {
  const tmp = mkdtempSync(join(tmpdir(), label))
  process.env.HOME = tmp
  process.env.WAFFLES_HOME = join(tmp, '.waffles')
  const home = wafflesHome()
  assertNotRealHome(tmp)
  assertNotRealHome(home)
  if (!inside(home, tmp)) throw new Error(`refusing to run: WAFFLES_HOME ${home} is not inside ${tmp}`)
  // os.homedir() is read once per process by Bun, so the check is on what children and paths.ts read: HOME and WAFFLES_HOME.
  if (process.env.HOME !== tmp) throw new Error(`refusing to run: HOME is ${process.env.HOME}, not ${tmp}`)
  return home
}
