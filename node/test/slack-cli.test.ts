// `waffles slack …` against a real daemon (its own home, a pretend Waffles
// server, a pretend Slack). Tokens are piped in, as a script would; on a
// terminal they are typed with the echo off.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { saveConfig } from '../src/paths'
import { fakeServer, type FakeServer } from './fake-server'
import { fakeSlack, ts, type FakeSlack } from './fake-slack'

const CLI = join(import.meta.dir, '..', 'src', 'cli.ts')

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

describe('waffles slack', () => {
  let fake: FakeServer
  let s: FakeSlack
  let home: string
  let port: number
  let daemon: ReturnType<typeof Bun.spawn> | null = null
  const env = () => ({ ...(process.env as Record<string, string>), WAFFLES_HOME: home, WAFFLES_PORT: String(port), WAFFLES_SERVER: fake.url, WAFFLES_SLACK_API: s.url, WAFFLES_NO_BROWSER: '1', NO_COLOR: '1' })
  const waffles = async (args: string[], input?: string) => {
    const p = Bun.spawn(['bun', CLI, ...args], { env: env(), stdin: input === undefined ? 'ignore' : new Blob([input]), stdout: 'pipe', stderr: 'pipe' })
    const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
    return out + err
  }

  beforeAll(async () => {
    fake = fakeServer()
    s = fakeSlack()
    s.user(s.me, 'me', 'Me')
    s.user('UANA', 'ana', 'Ana Lima')
    s.conv({ id: 'DANA', kind: 'im', user: 'UANA' })
    for (let i = 0; i < 5; i++) s.post('DANA', { user: 'UANA', text: `hello ${i}`, ts: ts(3600 + i) })
    home = mkdtempSync(join(tmpdir(), 'waffles-slack-cli-'))
    port = freePort()
    saveConfig(home, { server: fake.url, deviceName: 'cli-mac' })
    daemon = Bun.spawn(['bun', CLI, 'daemon'], { env: env(), stdout: Bun.file(join(home, 'daemon.log')), stderr: 'pipe' })
    await until(async () => /Node: running/.test(await waffles(['status'])), 'the daemon')
    fake.expectLogin({ id: 'u_cli', name: 'Cli Person' })
    expect(await waffles(['login'])).toContain("You're in")
    // The running daemon notices the sign-in by itself, within a couple of seconds.
    await until(async () => /Slack: not connected/.test(await waffles(['slack', 'status'])), 'the daemon to see the sign-in')
  }, 30_000)
  afterAll(async () => {
    daemon?.kill()
    await daemon?.exited
    fake.stop()
    s.stop()
  })

  test('status before; link with piped tokens; status after; tokens never printed', async () => {
    expect(await waffles(['slack', 'status'])).toContain('Slack: not connected. Run `waffles slack link`.')
    const bad = await waffles(['slack', 'link'], 'xoxb-1-2-3\n\n')
    expect(bad).toContain("Couldn't connect Slack: That's the app's bot token")
    expect(bad).not.toContain('xoxb-1-2-3')
    const out = await waffles(['slack', 'link'], `${s.userToken}\n${s.appToken}\n`)
    expect(out).toContain('Connected Acme. New messages come in as they arrive.')
    expect(out).not.toContain(s.userToken)
    const st = await until(async () => { const x = await waffles(['slack', 'status']); return /Here: 1 chats, 5 messages/.test(x) && /Last import/.test(x) && x }, 'the import')
    expect(st).toContain('Slack: reading Acme (read-only: reply in Slack itself)')
    expect(st).toContain('Acme: 1 conversations, live')
    expect(await waffles(['status'])).toContain('Slack: reading Acme')
    expect(await waffles(['slack', 'link'])).toContain('Slack is already connected (Acme)')
    expect(readFileSync(join(home, 'daemon.log'), 'utf8')).not.toContain(s.userToken)
    expect(readFileSync(join(home, 'daemon.log'), 'utf8')).not.toContain(s.appToken)
  }, 30_000)

  test('the manifest, and the link that creates the app from it', async () => {
    expect(JSON.parse(await waffles(['slack', 'manifest'])).settings.socket_mode_enabled).toBe(true)
    expect((await waffles(['slack', 'manifest', '--link'])).trim()).toStartWith('https://api.slack.com/apps?new_app=1&manifest_json=')
  })

  test('unlink by name', async () => {
    expect(await waffles(['slack', 'unlink', 'nope'])).toContain('No Slack workspace called "nope" here. Connected: Acme.')
    expect(await waffles(['slack', 'unlink', 'acme'])).toContain('Stopped reading Acme.')
    expect(await waffles(['slack', 'status'])).toContain('Slack: not connected.')
  })
})
