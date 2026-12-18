// Runs when `waffles` is built (a Bun macro: see api.ts), not when it runs: the
// built sidebar (ui/dist/sidebar.html) goes into the binary as a string, so
// an installed `waffles` needs no second file beside it. Null when the UI hasn't
// been built; the node then looks for the file on disk as before.
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export function embeddedSidebar(): string | null {
  const p = join(import.meta.dir, '..', '..', 'ui', 'dist', 'sidebar.html')
  return existsSync(p) ? readFileSync(p, 'utf8') : null
}
