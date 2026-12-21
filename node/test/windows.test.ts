// Windows: the Run entry's command line, the console-less copy of waffles.exe,
// and the supervisor that keeps the node running. The pure parts run on
// every system; the one that writes a real Run entry only on Windows, and
// only when asked (WAFFLES_TEST_WINDOWS_SERVICE=1), since it changes what that
// account starts at login (under a name of its own, removed at the end).
import { describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { peSubsystem, replaceFile, runValueName, setPeSubsystem, splitWinCommandLine, winCommandLine, winQuote } from '../src/service'
import { daemonCommand, rotate, serviceEnv, supervise } from '../src/supervise'

const tmp = (p: string) => realpathSync(mkdtempSync(join(tmpdir(), p)))

// The smallest file with the headers we touch: MZ, the PE offset, PE\0\0, a
// file header and a PE32+ optional header.
function fakePe(subsystem = 3): Uint8Array {
  const b = new Uint8Array(512)
  const v = new DataView(b.buffer)
  v.setUint16(0, 0x5a4d, true)
  v.setUint32(0x3c, 0x80, true)
  v.setUint32(0x80, 0x00004550, true)
  v.setUint16(0x80 + 24, 0x20b, true)
  v.setUint16(0x80 + 24 + 68, subsystem, true)
  return b
}

describe('the Run entry', () => {
  test('arguments are quoted the way Windows programs read them, and read back the same', () => {
    expect(winQuote('C:\\Users\\x\\.waffles\\bin\\wafflesd.exe')).toBe('C:\\Users\\x\\.waffles\\bin\\wafflesd.exe')
    expect(winQuote('C:\\Users\\Ann Lee\\.waffles')).toBe('"C:\\Users\\Ann Lee\\.waffles"')
    expect(winQuote('')).toBe('""')
    expect(winQuote('say "hi"')).toBe('"say \\"hi\\""')
    // A folder name ending in a backslash, inside quotes, keeps its backslash.
    expect(winQuote('C:\\a b\\')).toBe('"C:\\a b\\\\"')
    const cases = [
      ['C:\\Users\\Ann Lee\\.waffles\\bin\\wafflesd.exe', 'supervise', '--home', 'C:\\Users\\Ann Lee\\.waffles'],
      ['C:\\x\\waffles.exe', '', 'a"b', 'trailing\\', 'c:\\with space\\', 'x\\\\"y'],
    ]
    for (const args of cases) expect(splitWinCommandLine(winCommandLine(args))).toEqual(args)
  })

  test('~/.waffles is "waffles"; any other home gets its own entry', () => {
    expect(runValueName(join(homedir(), '.waffles'))).toBe('waffles')
    expect(runValueName('/tmp/other/.waffles')).toMatch(/^waffles-[0-9a-f]{12}$/)
    expect(runValueName('/tmp/other/.waffles')).not.toBe(runValueName('/tmp/another/.waffles'))
  })
})

describe('wafflesd.exe', () => {
  test('is waffles.exe with the GUI subsystem, so no console window opens at login', () => {
    const exe = fakePe(3)
    expect(peSubsystem(exe)).toBe(3)
    const quiet = setPeSubsystem(exe.slice(), 2)
    expect(peSubsystem(quiet)).toBe(2)
    // Only those two bytes differ.
    let diff = 0
    for (let i = 0; i < exe.length; i++) if (exe[i] !== quiet[i]) diff++
    expect(diff).toBe(1)
    expect(() => setPeSubsystem(new Uint8Array(512), 2)).toThrow(/MZ/)
    const noPe = fakePe(); noPe[0x80] = 0
    expect(() => setPeSubsystem(noPe, 2)).toThrow(/PE header/)
  })

  test('the supervisor in wafflesd.exe runs waffles.exe beside it; anything else runs itself', () => {
    expect(daemonCommand('C:\\Users\\x\\.waffles\\bin\\wafflesd.exe')).toEqual(['C:\\Users\\x\\.waffles\\bin\\waffles.exe', 'daemon'])
    expect(daemonCommand('/usr/local/bin/waffles').at(-1)).toBe('daemon')
  })

  test('replacing a file moves it into place (and on Windows, moves a running copy aside first)', () => {
    const dir = tmp('waffles-replace-')
    try {
      writeFileSync(join(dir, 'a.tmp'), 'new')
      writeFileSync(join(dir, 'a'), 'old')
      replaceFile(join(dir, 'a.tmp'), join(dir, 'a'))
      expect(readFileSync(join(dir, 'a'), 'utf8')).toBe('new')
      expect(existsSync(join(dir, 'a.tmp'))).toBe(false)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
})

describe('the supervisor', () => {
  test('runs the node, writes what it prints to daemon.log, starts it again when it stops, with the saved settings', async () => {
    const home = tmp('waffles-sup-')
    try {
      writeFileSync(join(home, 'service.json'), JSON.stringify({ env: { WAFFLES_SERVER: 'https://example.test' } }))
      expect(serviceEnv(home)).toEqual({ WAFFLES_SERVER: 'https://example.test' })
      const lines: string[] = []
      const script = 'console.log("node up", process.env.WAFFLES_SERVER, process.env.WAFFLES_HOME === process.argv[1]); process.exit(3)'
      const t0 = Date.now()
      await supervise({ home, command: [process.execPath, '-e', script, home], runs: 3, throttleMs: 300, log: (l) => lines.push(l) })
      const log = readFileSync(join(home, 'daemon.log'), 'utf8')
      expect(log.match(/node up https:\/\/example\.test true/g)?.length).toBe(3)
      expect(lines.filter((l) => /exit 3/.test(l)).length).toBe(3)
      // Stopping at once each time: started again no more than once per throttle period.
      expect(Date.now() - t0).toBeGreaterThanOrEqual(2 * 300 - 50)
      expect(JSON.parse(readFileSync(join(home, 'supervisor.json'), 'utf8')).pid).toBe(process.pid)
    } finally { rmSync(home, { recursive: true, force: true }) }
  })

  test('a second supervisor for the same home leaves the first alone', async () => {
    const home = tmp('waffles-sup2-')
    const other = Bun.spawn([process.execPath, '-e', 'setTimeout(() => {}, 20000)'], { stdout: 'ignore', stderr: 'ignore' })
    try {
      writeFileSync(join(home, 'supervisor.json'), JSON.stringify({ pid: other.pid }))
      const lines: string[] = []
      await supervise({ home, command: [process.execPath, '-e', 'console.log("should not run")'], runs: 1, log: (l) => lines.push(l) })
      expect(lines.join('\n')).toMatch(/already running/)
      expect(existsSync(join(home, 'daemon.log'))).toBe(false)
    } finally {
      other.kill()
      rmSync(home, { recursive: true, force: true })
    }
  })

  test('daemon.log is kept to a size: the older part moves to daemon.log.1', () => {
    const dir = tmp('waffles-rot-')
    try {
      const p = join(dir, 'daemon.log')
      writeFileSync(p, 'x'.repeat(2000))
      rotate(p, 1000)
      expect(existsSync(p)).toBe(false)
      expect(readFileSync(`${p}.1`, 'utf8').length).toBe(2000)
      writeFileSync(p, 'small')
      rotate(p, 1000)
      expect(readFileSync(p, 'utf8')).toBe('small')
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
})

// On Windows itself, with WAFFLES_TEST_WINDOWS_SERVICE=1: the whole round trip
// through the registry and a real node, in a home of its own.
const CLI = join(import.meta.dir, '..', 'src', 'cli.ts')
const onWindows = process.platform === 'win32' && process.env.WAFFLES_TEST_WINDOWS_SERVICE === '1'
describe.skipIf(!onWindows)('waffles service on Windows', () => {
  test('install starts it now and at login; restart gives a new node; uninstall stops it and removes the entry', async () => {
    const home = tmp('waffles-winsvc-')
    const port = (() => { const s = Bun.serve({ port: 0, fetch: () => new Response('') }); const p = s.port!; s.stop(true); return p })()
    const env = { ...process.env, WAFFLES_HOME: home, WAFFLES_SERVER: 'http://127.0.0.1:9', WAFFLES_PORT: String(port), WAFFLES_NO_BROWSER: '1' }
    const waffles = (...a: string[]) => {
      const r = Bun.spawnSync([process.execPath, CLI, ...a], { env, stdout: 'pipe', stderr: 'pipe' })
      return (r.stdout?.toString() || '') + (r.stderr?.toString() || '')
    }
    const nodePid = () => { try { return Number(JSON.parse(readFileSync(join(home, 'api.json'), 'utf8')).pid) || 0 } catch { return 0 } }
    const waitFor = async (fn: () => boolean, ms = 30_000) => { const end = Date.now() + ms; while (!fn()) { if (Date.now() > end) return false; await Bun.sleep(200) } return true }
    const name = runValueName(home)
    const inRegistry = () => Bun.spawnSync(['reg', 'query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run', '/v', name], { stdout: 'pipe', stderr: 'pipe' }).exitCode === 0
    try {
      expect(waffles('service', 'install')).toContain('Installed')
      expect(inRegistry()).toBe(true)
      expect(await waitFor(() => /Node: running/.test(waffles('status')))).toBe(true)
      expect(JSON.parse(readFileSync(join(home, 'service.json'), 'utf8')).env.WAFFLES_SERVER).toBe('http://127.0.0.1:9')
      const first = nodePid()
      expect(first).toBeGreaterThan(0)
      expect(waffles('service', 'restart')).toContain('Restarted')
      expect(await waitFor(() => nodePid() > 0 && nodePid() !== first)).toBe(true)
      expect(waffles('service', 'uninstall')).toContain('Removed')
      expect(inRegistry()).toBe(false)
      expect(await waitFor(() => /Node: not running/.test(waffles('status')))).toBe(true)
    } finally {
      waffles('service', 'uninstall')
      rmSync(home, { recursive: true, force: true })
    }
  }, 120_000)
})
