// A pretend Slack for the Slack bridge's tests: the Web API methods the
// bridge reads with (paginated as Slack does), Socket Mode over a local
// WebSocket, and a record of every call. Nothing here talks to real Slack.

export type FakeMsg = { ts: string; user?: string; text?: string; blocks?: any[]; thread_ts?: string; subtype?: string; bot_id?: string; username?: string; files?: any[]; reply_count?: number; reply_users?: string[]; latest_reply?: string }
export type FakeConv = { id: string; kind: 'im' | 'mpim' | 'private' | 'public'; name?: string; user?: string; members: string[]; messages: FakeMsg[]; lastRead?: string }

export type FakeSlack = {
  url: string // the Web API base, for `api`
  team: { id: string; name: string }
  me: string
  userToken: string
  appToken: string
  calls: { method: string; params: Record<string, string>; auth: string }[]
  acks: string[]
  users: Map<string, { name: string; display: string }>
  convs: Map<string, FakeConv>
  scopes: string[]
  noLastRead: boolean
  rateLimitOnce: Set<string> // methods that answer 429 once
  revoked: boolean
  user(id: string, name: string, display?: string): void
  conv(c: Omit<FakeConv, 'messages' | 'members'> & { members?: string[] }): FakeConv
  post(channel: string, m: Partial<FakeMsg> & { ts?: string }): FakeMsg
  // Socket Mode: send an event to every open socket, as Slack would.
  emit(event: any): void
  sockets(): number
  dropSockets(reason?: string): void
  stop(): void
}

let tsSeq = 0
// A Slack timestamp `secAgo` seconds ago, unique, to the microsecond as Slack's are.
export const ts = (secAgo = 0) => { const ms = Date.now() - secAgo * 1000; return `${Math.floor(ms / 1000)}.${String((ms % 1000) * 1000 + (++tsSeq % 1000)).padStart(6, '0')}` }
const key = (t: string) => { const [s, f = ''] = t.split('.'); return s.padStart(12, '0') + '.' + f.padEnd(6, '0') }

export function fakeSlack(o: { team?: { id: string; name: string }; me?: string; userToken?: string; appToken?: string } = {}): FakeSlack {
  const team = o.team || { id: 'T0TEAM', name: 'Acme' }
  const me = o.me || 'UME'
  const socks = new Set<any>()
  const f: FakeSlack = {
    url: '',
    team,
    me,
    userToken: o.userToken || 'xoxp-1-test-user',
    appToken: o.appToken || 'xapp-1-test-app',
    calls: [],
    acks: [],
    users: new Map(),
    convs: new Map(),
    scopes: ['channels:history', 'groups:history', 'im:history', 'mpim:history', 'channels:read', 'groups:read', 'im:read', 'mpim:read', 'users:read'],
    noLastRead: false,
    rateLimitOnce: new Set(),
    revoked: false,
    user(id, name, display) { f.users.set(id, { name, display: display ?? name }) },
    conv(c) { const v: FakeConv = { members: [], ...c, messages: [] }; f.convs.set(c.id, v); return v },
    post(channel, m) {
      const c = f.convs.get(channel)!
      const msg: FakeMsg = { ts: m.ts || ts(), ...m } as FakeMsg
      c.messages.push(msg)
      c.messages.sort((a, b) => (key(a.ts) < key(b.ts) ? -1 : 1))
      if (msg.thread_ts && msg.thread_ts !== msg.ts) {
        const p = c.messages.find((x) => x.ts === msg.thread_ts)
        if (p) {
          p.reply_count = (p.reply_count || 0) + 1
          p.latest_reply = msg.ts
          p.reply_users = [...new Set([...(p.reply_users || []), msg.user || ''])].filter(Boolean)
        }
      }
      return msg
    },
    emit(event) {
      const env = { type: 'events_api', envelope_id: `env-${++tsSeq}`, accepts_response_payload: false, payload: { team_id: team.id, api_app_id: 'A1', event, type: 'event_callback', authorizations: [{ team_id: team.id, user_id: me, is_bot: false }] } }
      for (const ws of socks) ws.send(JSON.stringify(env))
    },
    sockets: () => socks.size,
    dropSockets(reason = 'refresh_requested') { for (const ws of socks) { ws.send(JSON.stringify({ type: 'disconnect', reason })); ws.close() } },
    stop() { server.stop(true) },
  }

  const page = <T>(items: T[], p: Record<string, string>, def = 100) => {
    const limit = Math.max(1, Math.min(1000, Number(p.limit) || def))
    const start = Number(p.cursor ? Buffer.from(p.cursor, 'base64').toString() : 0) || 0
    const slice = items.slice(start, start + limit)
    const next = start + limit < items.length ? Buffer.from(String(start + limit)).toString('base64') : ''
    return { slice, meta: { next_cursor: next } }
  }
  const inWindow = (m: FakeMsg, p: Record<string, string>) => {
    const inc = p.inclusive === 'true' || p.inclusive === '1'
    if (p.oldest && !(inc ? key(m.ts) >= key(p.oldest) : key(m.ts) > key(p.oldest))) return false
    if (p.latest && !(inc ? key(m.ts) <= key(p.latest) : key(m.ts) < key(p.latest))) return false
    return true
  }
  const chanObj = (c: FakeConv) => ({
    id: c.id,
    ...(c.kind === 'im' ? { is_im: true, user: c.user } : { name: c.name, is_channel: c.kind === 'public', is_group: c.kind === 'private', is_private: c.kind !== 'public', is_mpim: c.kind === 'mpim' }),
    ...(f.noLastRead ? {} : { last_read: c.lastRead ?? '0000000000.000000' }),
  })

  const methods: Record<string, (p: Record<string, string>, auth: string) => any> = {
    'auth.test': () => ({ ok: true, url: `https://${team.name.toLowerCase()}.slack.com/`, team: team.name, user: 'me', team_id: team.id, user_id: me }),
    'users.info': (p) => {
      const u = f.users.get(p.user)
      return u ? { ok: true, user: { id: p.user, name: u.name, real_name: u.display, profile: { display_name: u.display, real_name: u.display } } } : { ok: false, error: 'user_not_found' }
    },
    'users.conversations': (p) => {
      const types = String(p.types || 'public_channel').split(',')
      const want = (c: FakeConv) => types.includes(c.kind === 'im' ? 'im' : c.kind === 'mpim' ? 'mpim' : c.kind === 'private' ? 'private_channel' : 'public_channel')
      const all = [...f.convs.values()].filter(want).map(chanObj)
      const { slice, meta } = page(all, p)
      return { ok: true, channels: slice, response_metadata: meta }
    },
    'conversations.info': (p) => {
      const c = f.convs.get(p.channel)
      return c ? { ok: true, channel: chanObj(c) } : { ok: false, error: 'channel_not_found' }
    },
    'conversations.members': (p) => {
      const c = f.convs.get(p.channel)
      return c ? { ok: true, members: [me, ...c.members] } : { ok: false, error: 'channel_not_found' }
    },
    'conversations.history': (p) => {
      const c = f.convs.get(p.channel)
      if (!c) return { ok: false, error: 'channel_not_found' }
      const top = c.messages.filter((m) => !m.thread_ts || m.thread_ts === m.ts || m.subtype === 'thread_broadcast').filter((m) => inWindow(m, p)).reverse()
      const { slice, meta } = page(top, p)
      return { ok: true, messages: slice, has_more: !!meta.next_cursor, response_metadata: meta }
    },
    'conversations.replies': (p) => {
      const c = f.convs.get(p.channel)
      if (!c) return { ok: false, error: 'channel_not_found' }
      const parent = c.messages.find((m) => m.ts === p.ts)
      if (!parent) return { ok: false, error: 'thread_not_found' }
      const replies = c.messages.filter((m) => m.thread_ts === p.ts && m.ts !== p.ts).filter((m) => inWindow(m, p))
      const { slice, meta } = page([parent, ...replies], p)
      return { ok: true, messages: slice, has_more: !!meta.next_cursor, response_metadata: meta }
    },
    'apps.connections.open': (_p, auth) => (auth === f.appToken ? { ok: true, url: f.url.replace(/^http/, 'ws').replace(/api\/$/, 'socket') } : { ok: false, error: auth.startsWith('xoxp-') ? 'not_allowed_token_type' : 'invalid_auth' }),
  }

  const server = Bun.serve({
    port: 0,
    async fetch(req, srv) {
      const url = new URL(req.url)
      if (url.pathname === '/socket') return srv.upgrade(req) ? undefined : new Response('no', { status: 400 })
      const method = url.pathname.replace(/^\/api\//, '')
      const auth = String(req.headers.get('authorization') || '').replace(/^Bearer /, '')
      const params = Object.fromEntries(new URLSearchParams(await req.text()))
      f.calls.push({ method, params, auth })
      if (f.rateLimitOnce.delete(method)) return new Response(JSON.stringify({ ok: false, error: 'ratelimited' }), { status: 429, headers: { 'retry-after': '1' } })
      const fn = methods[method]
      if (!fn) return Response.json({ ok: false, error: 'unknown_method' })
      if (method !== 'apps.connections.open' && (f.revoked || auth !== f.userToken)) return Response.json({ ok: false, error: f.revoked ? 'token_revoked' : 'invalid_auth' })
      return Response.json(fn(params, auth), { headers: method === 'auth.test' ? { 'x-oauth-scopes': f.scopes.join(',') } : {} })
    },
    websocket: {
      open(ws) { socks.add(ws); ws.send(JSON.stringify({ type: 'hello', num_connections: socks.size })) },
      message(_ws, m) { try { const j = JSON.parse(String(m)); if (j.envelope_id) f.acks.push(j.envelope_id) } catch {} },
      close(ws) { socks.delete(ws) },
    },
  })
  f.url = `http://127.0.0.1:${server.port}/api/`
  return f
}
