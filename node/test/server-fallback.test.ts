// The default server, and the old address while it doesn't answer (paths.ts).
import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_SERVER, FALLBACK_SERVER, loadConfig, probeServer, saveConfig, serverIsAutomatic } from '../src/paths'

const env = {} as Record<string, string | undefined>
const home = () => mkdtempSync(join(tmpdir(), 'waffles-fallback-'))
const answers = (ok: boolean) => (async () => { if (!ok) throw new Error('no answer'); return new Response('{}') }) as unknown as typeof fetch

test('a fresh install uses waffles.to when it answers', async () => {
  const h = home()
  expect(await probeServer(h, { fetch: answers(true) })).toBe(DEFAULT_SERVER)
  expect(loadConfig(h, env).server).toBe(DEFAULT_SERVER)
})

test('while waffles.to does not answer, the old address; never written to config.json', async () => {
  const h = home()
  expect(serverIsAutomatic(h, env)).toBe(true)
  expect(await probeServer(h, { fetch: answers(false) })).toBe(FALLBACK_SERVER)
  const cfg = loadConfig(h, env)
  expect(cfg.server).toBe(FALLBACK_SERVER)
  saveConfig(h, { ...cfg, deviceToken: 't' })
  expect(JSON.parse(readFileSync(join(h, 'config.json'), 'utf8')).server).toBe(DEFAULT_SERVER)
  expect(serverIsAutomatic(h, env)).toBe(true)
  // Once it answers, the same home moves over by itself.
  await probeServer(h, { fetch: answers(true) })
  expect(loadConfig(h, env).server).toBe(DEFAULT_SERVER)
})

test('a named server is never second-guessed', async () => {
  const h = home()
  writeFileSync(join(h, 'config.json'), JSON.stringify({ server: 'https://example.test' }))
  expect(serverIsAutomatic(h, env)).toBe(false)
  await probeServer(h, { fetch: answers(false) })
  expect(loadConfig(h, env).server).toBe('https://example.test')
  expect(serverIsAutomatic(h, { YAP_SERVER: 'http://localhost:1' })).toBe(false)
})
