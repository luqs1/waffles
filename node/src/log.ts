// The daemon's log lines, with repeats folded: a line the same as the one
// before it isn't written again; when something else is logged (or a few
// seconds pass) one line says how many times it repeated. A loop that would
// have written the same thing four thousand times writes two lines.

import { format } from 'node:util'

export function collapsing(write: (line: string) => void, flushMs = 5000) {
  let last: string | null = null
  let repeats = 0
  let timer: ReturnType<typeof setTimeout> | null = null
  const flush = () => {
    if (timer) clearTimeout(timer)
    timer = null
    if (repeats > 0) write(`  (the line above came ${repeats} more time${repeats === 1 ? '' : 's'})`)
    repeats = 0
  }
  const log = (...a: unknown[]) => {
    const line = format(...a)
    if (line === last) {
      repeats++
      if (!timer) { timer = setTimeout(flush, flushMs); (timer as { unref?: () => void }).unref?.() }
      return
    }
    flush()
    last = line
    write(line)
  }
  log.flush = flush
  return log
}
