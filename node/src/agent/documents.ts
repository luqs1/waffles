// The owner's documents, for the always-on agent: one folder the owner chose
// (`waffles settings set documents=<folder> --confirm`, or `waffles agent set
// --documents <folder>`), nothing else. Text files only, read-only, inside
// that folder (no `..`, no links out of it), a size cap. What a turn may
// read is decided in runtime.ts (READ_TOOLS, the tier); this only reads.

import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { extname, join, relative, sep } from 'node:path'

const TEXT = new Set(['.txt', '.md', '.markdown', '.csv', '.tsv', '.json', '.yaml', '.yml', '.ics', '.html', '.htm', '.xml', '.org', '.rst', '.log', ''])
const MAX_BYTES = 200_000
const MAX_FILES = 2000
const MAX_CHARS = 12_000
// A path as the agent sees it: relative to the folder, with / on every system.
const shown = (base: string, p: string) => relative(base, p).split(sep).join('/')

// Every readable file in the folder, as paths relative to it (hidden files and folders skipped, and links out of it).
export function listDocuments(root: string): string[] {
  let base: string
  try { base = realpathSync(root) } catch { return [] }
  const out: string[] = []
  const walk = (dir: string, depth: number) => {
    if (depth > 6 || out.length >= MAX_FILES) return
    let names: string[] = []
    try { names = readdirSync(dir) } catch { return }
    for (const name of names.sort()) {
      if (name.startsWith('.')) continue
      const p = join(dir, name)
      // A link that leads out of the folder (to a file, or to a folder of files) isn't listed: not even names from outside.
      let real
      try { real = realpathSync(p) } catch { continue }
      if (real !== base && !real.startsWith(base + sep)) continue
      let st
      try { st = statSync(p) } catch { continue }
      if (st.isDirectory()) walk(p, depth + 1)
      else if (st.isFile() && TEXT.has(extname(name).toLowerCase()) && st.size <= MAX_BYTES) out.push(shown(base, p))
    }
  }
  walk(base, 0)
  return out
}

// Read one, by its path relative to the folder. Anything outside it (`..`, a link that leads out) is refused.
export function readDocument(root: string, rel: string): { path: string; text: string; cut: boolean } {
  const base = realpathSync(root)
  const want = String(rel || '').replace(/^[/\\]+/, '')
  const full = join(base, want)
  if (!existsSync(full)) throw new Error(`No document "${want}" in the folder you may read.`)
  const real = realpathSync(full)
  if (real !== base && !real.startsWith(base + sep)) throw new Error('That is outside the folder you may read.')
  const st = statSync(real)
  if (!st.isFile() || !TEXT.has(extname(real).toLowerCase())) throw new Error('Only text documents can be read here.')
  if (st.size > MAX_BYTES) throw new Error('That document is too big to read here.')
  const text = readFileSync(real, 'utf8')
  return { path: shown(base, real), text: text.slice(0, MAX_CHARS), cut: text.length > MAX_CHARS }
}

// Which documents mention these words (in the name or the text), best first, with the lines that match.
export function findDocuments(root: string, words: string, limit = 5): { path: string; lines: string[] }[] {
  const ws = [...new Set(String(words || '').toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) || [])]
  if (!ws.length) return listDocuments(root).slice(0, 20).map((path) => ({ path, lines: [] }))
  const hits: { path: string; lines: string[]; score: number }[] = []
  for (const path of listDocuments(root)) {
    let text = ''
    try { text = readDocument(root, path).text } catch { continue }
    const name = path.toLowerCase()
    const lines = text.split(/\r?\n/).filter((l) => ws.some((w) => l.toLowerCase().includes(w)))
    const score = ws.filter((w) => name.includes(w)).length * 3 + ws.filter((w) => text.toLowerCase().includes(w)).length
    if (score) hits.push({ path, lines: lines.slice(0, 5).map((l) => l.slice(0, 200)), score })
  }
  return hits.sort((a, b) => b.score - a.score).slice(0, limit).map(({ path, lines }) => ({ path, lines }))
}
