// The `waffles` command line against a real daemon (its own home, a pretend
// server, a pretend WhatsApp): the install order that lost the first import,
// what `waffles status` says while the node is busy, and the WhatsApp commands.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { collapsing } from '../src/log'
import { saveConfig } from '../src/paths'
import { fakeServer, type FakeServer } from './fake-server'
import { fakeWhatsApp, type FakeWhatsApp } from './fake-wa-local'

const CLI = join(import.meta.dir, '..', 'src', 'cli.ts')
const DAY = 86400_000

async function until<T>(fn: () => T | Promise<T>, what = 'condition', ms = 15_000): Promise<NonNullable<T>> {
  const end = Date.now() + ms
  for (;;) {
    let v: T | undefined
    try { v = await fn() } catch {}
    if (v) return v as NonNullable<T>
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await Bun.sleep(25)
  }
}
const freePort = () => { const s = Bun.serve({ port: 0, fetch: () => new Response('') }); const p = s.port!; s.stop(true); return p }

describe('waffles, the command line', () => {
  let fake: FakeServer
  let wa: FakeWhatsApp
  let home: string
  let port: number
  let daemon: ReturnType<typeof Bun.spawn> | null = null
  const env = () => ({ ...(process.env as Record<string, string>), WAFFLES_HOME: home, WAFFLES_PORT: String(port), WAFFLES_SERVER: fake.url, WAFFLES_WA_DIR: wa.dir, WAFFLES_NO_BROWSER: '1', WAFFLES_WA_MODE: 'local', NO_COLOR: '1' })
  const waffles = async (...args: string[]) => {
    const p = Bun.spawn(['bun', CLI, ...args], { env: env(), stdout: 'pipe', stderr: 'pipe' })
    const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
    return out + err
  }
  const log = () => readFileSync(join(home, 'daemon.log'), 'utf8')

  beforeAll(() => {
    fake = fakeServer()
    home = mkdtempSync(join(tmpdir(), 'waffles-cli-'))
    port = freePort()
    wa = fakeWhatsApp(join(home, 'wa'))
    wa.chat('447700900111@s.whatsapp.net', 'Mum')
    wa.chat('120363000000000001@g.us', 'Book club', 1)
    wa.member('120363000000000001@g.us', '447700900444@s.whatsapp.net', 'Tom')
    wa.chat('447700900999@s.whatsapp.net', 'Old friend')
    for (let i = 0; i < 40; i++) wa.message('447700900111@s.whatsapp.net', `hello ${i}`, { ts: Date.now() - DAY - i * 1000 })
    for (let i = 0; i < 20; i++) wa.message('120363000000000001@g.us', `book ${i}`, { from: '447700900444@s.whatsapp.net', ts: Date.now() - 2 * DAY - i * 1000 })
    wa.message('447700900999@s.whatsapp.net', 'two years ago', { ts: Date.now() - 700 * DAY })
    saveConfig(home, { server: fake.url, deviceName: 'cli-mac' })
  })
  afterAll(async () => {
    daemon?.kill()
    await daemon?.exited
    fake.stop()
    wa.close()
  })

  test('nothing running: says so, and how to start it', async () => {
    const out = await waffles('status')
    expect(out).toContain('Not signed in')
    expect(out).toContain('Node: not running')
  })

  test('the installer\'s order (node first, sign-in after): WhatsApp waits, then comes in, with nothing dropped', async () => {
    const out = Bun.file(join(home, 'daemon.log')).writer()
    daemon = Bun.spawn(['bun', CLI, 'daemon'], { env: env(), stdout: 'pipe', stderr: 'pipe' })
    ;(async () => { for await (const chunk of daemon!.stdout as ReadableStream<Uint8Array>) { out.write(chunk); out.flush() } })()
    await until(async () => /Node: running/.test(await waffles('status')), 'the daemon')
    await Bun.sleep(400)
    const before = await waffles('status')
    expect(before).toContain('Not signed in')
    expect(before).toContain(`WhatsApp: found on ${process.platform === 'darwin' ? 'this Mac' : 'this computer'}; it starts coming in once you sign in`)
    expect(log()).not.toContain('dropped')
    expect(log()).not.toContain('first import')

    fake.expectLogin({ id: 'u_cli', name: 'Cli Person' })
    const signedIn = await waffles('login')
    expect(signedIn).toContain("You're in, Cli Person")
    // No restart: the running daemon notices and imports.
    // The first import reads everything: the chat from two years ago too.
    const status = await until(async () => { const s = await waffles('status'); return /Here: 3 chats, 61 messages/.test(s) && /\), connected/.test(s) && s }, 'the import after sign-in')
    expect(status).toContain('Signed in as Cli Person')
    expect(status).toMatch(/Node: running \(v[\d.]+, pid \d+\), connected/)
    expect(status).toContain('WhatsApp: connected, reading the WhatsApp app')
    expect(log()).toContain('whatsapp: first import: 61 messages from 3 chats (all history)')
    expect(log()).toContain('first import done: 61 messages')
    expect(log()).not.toContain('dropped')
  }, 30_000)

  test('waffles whatsapp status, and reimport with other bounds', async () => {
    const s = await waffles('whatsapp', 'status')
    expect(s).toContain('reading the WhatsApp app')
    expect(s).toContain('Here: 3 chats, 61 messages')
    expect(s).toContain('Last import: 61 messages from 3 chats')
    expect(s).toMatch(/WhatsApp last changed \d+ (seconds|minutes) ago/)

    // Less, on purpose: only the last week read again; what is here stays, none twice.
    const week = await waffles('whatsapp', 'reimport', '--days', '7')
    expect(week).toContain('Reading WhatsApp again: 60 messages (the last 7 days)')
    expect(week).toContain('Done. Here now: 3 chats, 61 messages.')
    // Everything was read once already and stays: status doesn't call it partial.
    expect(await waffles('whatsapp', 'status')).not.toContain('History: only part')
    // Everything again, on purpose.
    const all = await waffles('whatsapp', 'reimport', '--all')
    expect(all).toContain('Reading WhatsApp again: 61 messages (all history)')
    expect(all).toContain('Done. Here now: 3 chats, 61 messages.')
    expect(await waffles('whatsapp', 'status')).not.toContain('History: only part')
    // "All" is remembered: a later reimport with no bounds reads everything again.
    wa.message('447700900999@s.whatsapp.net', 'a new one', {})
    await until(async () => /62 messages/.test(await waffles('whatsapp', 'status')), 'the new row')
    const again = await waffles('whatsapp', 'reimport')
    expect(again).toContain('Reading WhatsApp again: 62 messages')
    expect(again).toContain('Done. Here now: 3 chats, 62 messages.')
    const unused = `
`
    void unused
    expect(await waffles('whatsapp', 'reimport', '--days', 'lots')).toContain('--days takes a number')
    expect(await waffles('whatsapp', 'nonsense')).toContain('Usage: waffles whatsapp')
  }, 30_000)

  test('help: Slack and Teams, and no email unless WAFFLES_EMAIL=1 (not in releases)', async () => {
    const help = await waffles('help')
    expect(help).toContain('waffles slack link')
    expect(help).toContain('waffles teams link')
    expect(help).not.toContain('waffles email')
    const run = Bun.spawnSync([process.execPath, CLI, 'help'], { env: { ...env(), WAFFLES_EMAIL: '1' }, stdout: 'pipe' })
    expect(run.stdout.toString()).toContain('waffles email connect gmail')
  })

  test('waffles contacts counts WhatsApp people instead of saying there is nobody', async () => {
    const out = await waffles('contacts')
    expect(out).toContain('0 Waffles contacts, 3 WhatsApp')
    expect(out).not.toContain('No contacts yet')
    const found = await waffles('contacts', 'whatsapp', 'mum')
    expect(found).toContain('Mum')
    expect(found).toContain('+447700900111')
    expect(found).toContain('1 of 1 WhatsApp people')
    expect(await waffles('contacts', 'whatsapp', 'zzz')).toContain('Nobody in your WhatsApp chats matches "zzz"')
  })

  test('new messages show within a couple of seconds at the normal pace; a frozen node (the Mac asleep) catches up on waking', async () => {
    // The daemon polls once a second (nothing here speeds it up).
    const t = Date.now()
    wa.message('447700900111@s.whatsapp.net', 'quick one', { unread: true })
    await until(async () => /63 messages/.test(await waffles('whatsapp', 'status')), 'the new message')
    expect(Date.now() - t).toBeLessThan(2500)
    // Windows has no SIGSTOP to freeze a process with; the catch-up after a restart is the next test.
    if (process.platform === 'win32') return
    // Frozen, as in sleep: nothing runs, WhatsApp writes on.
    process.kill(daemon!.pid, 'SIGSTOP')
    for (let i = 0; i < 5; i++) wa.message('447700900111@s.whatsapp.net', `while asleep ${i}`, { unread: true })
    await Bun.sleep(1500)
    process.kill(daemon!.pid, 'SIGCONT')
    const s = await until(async () => { const x = await waffles('whatsapp', 'status'); return /68 messages/.test(x) && x }, 'the catch-up after waking')
    expect(s).toContain('Here: 3 chats, 68 messages')
    await Bun.sleep(1200)
    expect(await waffles('whatsapp', 'status')).toContain('68 messages') // and none of them twice
  }, 30_000)

  test('the daemon stops cleanly when asked, and a new one carries on without importing again', async () => {
    daemon!.kill('SIGTERM')
    const code = await daemon!.exited
    // Windows has no polite stop: the node is ended (exit 1), and must carry on just the same.
    if (process.platform !== 'win32') expect(code).toBe(0)
    daemon = null
    const before = process.platform === 'win32' ? 63 : 68
    wa.message('447700900111@s.whatsapp.net', 'while it was off', {})
    const lines = log().split('\n').length
    daemon = Bun.spawn(['bun', CLI, 'daemon'], { env: env(), stdout: Bun.file(join(home, 'daemon2.log')), stderr: 'pipe' })
    await until(async () => new RegExp(`Here: 3 chats, ${before + 1} messages`).test(await waffles('status')), 'the catch-up')
    const second = readFileSync(join(home, 'daemon2.log'), 'utf8')
    expect(second).not.toContain('first import')
    expect(lines).toBeGreaterThan(3)
  }, 30_000)
})

describe('a node too busy to answer', () => {
  let stuck: Server
  let home: string
  afterAll(() => stuck?.close())

  test('waffles status says busy, with what it was last doing, and never "not running" or "reinstall"', async () => {
    home = mkdtempSync(join(tmpdir(), 'waffles-busy-'))
    // Something that holds the port and a live pid but never answers: a node deep in a long job.
    stuck = createServer(() => {})
    await new Promise<void>((r) => stuck.listen(0, '127.0.0.1', r))
    const port = (stuck.address() as { port: number }).port
    writeFileSync(join(home, 'api.json'), JSON.stringify({ port, pid: process.pid }))
    writeFileSync(join(home, 'daemon.log'), '2026-12-16 17:10:00 whatsapp: first import: 92784 messages from 555 chats\n2026-12-16 17:10:05 whatsapp: importing 30000/92784\n')
    const p = Bun.spawn(['bun', CLI, 'status'], { env: { ...(process.env as Record<string, string>), WAFFLES_HOME: home, WAFFLES_PORT: String(port) }, stdout: 'pipe', stderr: 'pipe' })
    const out = await new Response(p.stdout).text()
    expect(out).toContain(`Node: busy (pid ${process.pid} is running, but too busy to answer just now)`)
    expect(out).toContain('Last in its log: 2026-12-16 17:10:05 whatsapp: importing 30000/92784')
    expect(out).not.toContain('not running')
    expect(out).not.toContain('service install')

    // The pid is gone (a stale api.json): that is "not running", promptly.
    writeFileSync(join(home, 'api.json'), JSON.stringify({ port, pid: 2 ** 22 - 3 }))
    const t = Date.now()
    const q = Bun.spawn(['bun', CLI, 'status'], { env: { ...(process.env as Record<string, string>), WAFFLES_HOME: home, WAFFLES_PORT: String(port) }, stdout: 'pipe', stderr: 'pipe' })
    expect(await new Response(q.stdout).text()).toContain('Node: not running')
    expect(Date.now() - t).toBeLessThan(6000)
  }, 30_000)
})

describe('the log', () => {
  test('the same line many times is written once, with a count', async () => {
    const lines: string[] = []
    const log = collapsing((l) => lines.push(l), 30)
    for (let i = 0; i < 4190; i++) log('whatsapp: dropped a message: not signed in yet')
    log('whatsapp: first import:', 4190, 'messages')
    expect(lines).toEqual(['whatsapp: dropped a message: not signed in yet', '  (the line above came 4189 more times)', 'whatsapp: first import: 4190 messages'])
    // A repeat with nothing after it is still accounted for, a moment later.
    log('again'); log('again'); log('again')
    await Bun.sleep(80)
    expect(lines.slice(3)).toEqual(['again', '  (the line above came 2 more times)'])
    // Different lines are never folded.
    log('a'); log('b'); log('a')
    expect(lines.slice(5)).toEqual(['a', 'b', 'a'])
  })
})
