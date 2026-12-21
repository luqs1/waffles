// Moving an install off yap.luqmaan.dev, the server's address before Waffles.
//
// Installs made before the rename have https://yap.luqmaan.dev in
// config.json (or no server, which meant the same). It is the same server
// with the same accounts, so on start a node points itself at waffles.to:
// config.json's `server` is rewritten in place and everything else in it
// (device id and token, who is signed in) is kept, so the device stays linked.
// The same goes for a server given in the environment.
//
// TO REMOVE once the old host is switched off (server/src/oldhost.ts) and
// every install has run a build with this file: delete it and its one call
// in paths.ts (loadConfig).

import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'

const OLD_SERVERS = ['https://yap.luqmaan.dev', 'http://yap.luqmaan.dev']
export const isOldServer = (server: string) => OLD_SERVERS.includes(server.trim().replace(/\/+$/, '').toLowerCase())

// The server to use for `server`; rewrites config.json when it named the old one.
export function moveOffOldServer(home: string, server: string, to: string, write: (path: string, data: string) => void): string {
  if (!isOldServer(server)) return server
  const path = join(home, 'config.json')
  try {
    const raw = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null
    if (raw && typeof raw.server === 'string' && isOldServer(raw.server)) write(path, JSON.stringify({ ...raw, server: to }, null, 2))
  } catch {}
  // The old fallback's cache (builds before this one): no longer read.
  try { rmSync(join(home, 'server-reach.json'), { force: true }) } catch {}
  return to
}
