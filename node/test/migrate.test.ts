// An install from before the rename (config.json naming yap.luqmaan.dev, or
// no server at all) moves itself to waffles.to and stays linked (migrate.ts).
import { expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_SERVER, loadConfig } from '../src/paths'

const home = () => mkdtempSync(join(tmpdir(), 'waffles-migrate-'))
const linked = { deviceId: 'dev_1', deviceToken: 'tok_secret', user: { id: 'u1', name: 'Ada', email: 'ada@example.com' }, deviceName: 'Ada Mac', agent: 'claude' }

test('config.json naming the old host is rewritten to waffles.to, keeping the device link', () => {
  for (const old of ['https://yap.luqmaan.dev', 'https://yap.luqmaan.dev/', 'HTTPS://YAP.LUQMAAN.DEV']) {
    const h = home()
    writeFileSync(join(h, 'config.json'), JSON.stringify({ server: old, ...linked, extra: 1 }), { mode: 0o600 })
    writeFileSync(join(h, 'server-reach.json'), JSON.stringify({ server: old, at: Date.now() }))
    const cfg = loadConfig(h, {})
    expect(cfg.server).toBe(DEFAULT_SERVER)
    expect(cfg).toMatchObject(linked)
    const onDisk = JSON.parse(readFileSync(join(h, 'config.json'), 'utf8'))
    expect(onDisk).toEqual({ server: DEFAULT_SERVER, ...linked, extra: 1 })
    expect(statSync(join(h, 'config.json')).mode & 0o777).toBe(0o600)
    expect(existsSync(join(h, 'server-reach.json'))).toBe(false)
  }
})

test('no server in config.json (made before the rename) means waffles.to', () => {
  const h = home()
  writeFileSync(join(h, 'config.json'), JSON.stringify(linked))
  expect(loadConfig(h, {}).server).toBe(DEFAULT_SERVER)
})

test('the old host in the environment is waffles.to too; any other server is left alone', () => {
  const h = home()
  expect(loadConfig(h, { WAFFLES_SERVER: 'https://yap.luqmaan.dev' }).server).toBe(DEFAULT_SERVER)
  writeFileSync(join(h, 'config.json'), JSON.stringify({ server: 'https://example.test', ...linked }))
  expect(loadConfig(h, {}).server).toBe('https://example.test')
  expect(JSON.parse(readFileSync(join(h, 'config.json'), 'utf8')).server).toBe('https://example.test')
  expect(loadConfig(h, { WAFFLES_SERVER: 'http://localhost:1/' }).server).toBe('http://localhost:1')
})
