// Stands in for yapping.app's node in tests (YAP_MAC_APP_START): answers
// /health for $YAP_HOME and echoes /rpc calls, never reading anything. Each
// start is counted in $YAP_HOME/fake-app-starts.
import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { homeId, saveApiPort } from '../src/paths'

const home = process.env.YAP_HOME!
const delay = Number(process.env.FAKE_APP_DELAY_MS || 0)
appendFileSync(join(home, 'fake-app-starts'), `${process.pid}\n`)
await Bun.sleep(delay)
const server = Bun.serve({
  hostname: '127.0.0.1',
  port: Number(process.env.FAKE_APP_PORT || 0),
  async fetch(req) {
    const url = new URL(req.url)
    if (url.pathname === '/health') return Response.json({ app: 'yapping', home: homeId(home), ok: true, version: 'fake', pid: process.pid, connected: true, signedIn: true })
    if (url.pathname === '/rpc') {
      const body: any = await req.json()
      return Response.json({ result: { fromApp: true, method: body.method, me: { id: 'u_app' }, signedIn: true } })
    }
    return new Response('no', { status: 404 })
  },
})
saveApiPort(home, server.port!)
setTimeout(() => process.exit(0), Number(process.env.FAKE_APP_LIFE_MS || 60_000))
