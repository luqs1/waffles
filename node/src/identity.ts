// The names Waffles goes by on a computer: the Mac app's bundle id and
// executable, the home folder, the login agent, the systemd unit and the Windows Run value.

import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

export const APP_BUNDLE_ID = 'dev.luqmaan.waffles'
export const APP_EXECUTABLE = 'WafflesApp'
export const HOME_DIR = '.waffles'
export const LAUNCH_LABEL = 'dev.luqmaan.waffles'
export const UNIT = 'waffles.service'
export const RUN_VALUE = 'waffles'

// A bundle's id and executable, from its Info.plist.
export function appIdentity(bundle: string): { id: string; exe: string } {
  let xml = ''
  try { xml = readFileSync(join(bundle, 'Contents', 'Info.plist'), 'utf8') } catch {}
  const key = (k: string) => new RegExp(`<key>${k}</key>\\s*<string>([^<]+)</string>`).exec(xml)?.[1]
  const exe = key('CFBundleExecutable') || APP_EXECUTABLE
  return { id: key('CFBundleIdentifier') || APP_BUNDLE_ID, exe }
}

export const defaultHome = (h = homedir()) => join(h, HOME_DIR)
// Is this the default home? (Another WAFFLES_HOME gets its own login agent,
// unit and Run entry; the default one doesn't.)
export const isDefaultHome = (home: string, h = homedir()) => resolve(home) === join(h, HOME_DIR)
