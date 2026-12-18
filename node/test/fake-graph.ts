// A pretend Microsoft for the Teams bridge: the sign-in endpoints
// (authorize, token, devicecode) and the parts of Graph the bridge reads.
// Nothing here talks to Microsoft. Data is plain objects the tests change.

import { createHash } from 'node:crypto'

export type FUser = { id: string; displayName: string; email?: string; tenantId?: string }
export type FMsg = {
  id: string
  createdDateTime: string
  lastModifiedDateTime: string
  lastEditedDateTime?: string | null
  deletedDateTime?: string | null
  messageType?: string
  subject?: string | null
  replyToId?: string | null
  from: { user?: FUser & { userIdentityType?: string }; application?: { id: string; displayName: string } } | null
  body: { contentType: 'html' | 'text'; content: string }
  attachments?: unknown[]
  mentions?: unknown[]
  replies?: FMsg[]
}
export type FChat = { id: string; chatType: 'oneOnOne' | 'group' | 'meeting'; topic?: string | null; members: FUser[]; messages: FMsg[]; lastRead?: string | null; hidden?: boolean }
export type FChannel = { id: string; displayName: string; posts: FMsg[] }
export type FTeam = { id: string; displayName: string; channels: FChannel[] }

const b64url = (b: Buffer) => b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')

export function fakeGraph(o: { tenant?: string; me?: FUser } = {}) {
  const tenant = o.tenant || '11111111-2222-3333-4444-555555555555'
  const me: FUser = o.me || { id: 'me-oid', displayName: 'Pat Doe', email: 'pat@contoso.test', tenantId: tenant }
  let clock = Date.now() - 1000
  // Now, never the same millisecond twice; or a given moment (seeding the past).
  const now = (at?: number) => {
    if (at !== undefined) return new Date(at).toISOString()
    clock = Math.max(Date.now(), clock + 1)
    return new Date(clock).toISOString()
  }
  let n = 1000
  const id = () => String(++n)

  const chats: FChat[] = []
  const teams: FTeam[] = []
  const codes = new Map<string, { challenge: string; scope: string; redirect: string }>()
  const access = new Set<string>()
  const refresh = new Set<string>()
  const requests: string[] = []
  const g = {
    tenant,
    me,
    chats,
    teams,
    requests,
    // What the next sign-in does: 'ok', or an error Microsoft would send back.
    authError: null as null | { error: string; error_description: string },
    grantChannels: true, // grant the channel scopes when asked
    channelsForbidden: false, // channel endpoints answer 403
    throttleNext: 0, // this many Graph requests answer 429 first
    replyPage: 2, // replies inlined per root before replies@odata.nextLink
    pageSize: 0, // cap on page sizes (0: what was asked)
    devicePending: 1, // device-code polls answered authorization_pending first
    expiresIn: 3600,
    tokensIssued: 0,
    url: '',
    // ── changing things ──
    chat(c: Partial<FChat> & { id: string; members: FUser[] }) {
      const chat: FChat = { chatType: 'group', topic: null, messages: [], lastRead: null, hidden: false, ...c }
      chats.push(chat)
      return chat
    },
    say(chatId: string, from: FUser | null, html: string, extra: Partial<FMsg> & { at?: number } = {}) {
      const chat = chats.find((c) => c.id === chatId)!
      const t = now(extra.at)
      const { at: _at, ...rest } = extra
      const m: FMsg = { id: id(), createdDateTime: t, lastModifiedDateTime: t, messageType: 'message', from: from ? { user: { ...from, userIdentityType: 'aadUser', tenantId: from.tenantId || tenant } } : null, body: { contentType: 'html', content: html }, attachments: [], mentions: [], ...rest }
      chat.messages.push(m)
      return m
    },
    edit(m: FMsg, html: string) {
      m.body = { contentType: 'html', content: html }
      m.lastEditedDateTime = m.lastModifiedDateTime = now()
    },
    remove(m: FMsg) {
      m.deletedDateTime = m.lastModifiedDateTime = now()
      m.body = { contentType: 'html', content: '' }
    },
    team(t: FTeam) {
      teams.push(t)
      return t
    },
    post(channelId: string, from: FUser, html: string, extra: Partial<FMsg> & { at?: number } = {}) {
      const ch = teams.flatMap((t) => t.channels).find((c) => c.id === channelId)!
      const t = now(extra.at)
      const { at: _at, ...rest } = extra
      const m: FMsg = { id: id(), createdDateTime: t, lastModifiedDateTime: t, messageType: 'message', replyToId: null, from: { user: { ...from, userIdentityType: 'aadUser' } }, body: { contentType: 'html', content: html }, replies: [], ...rest }
      ch.posts.push(m)
      return m
    },
    reply(channelId: string, root: FMsg, from: FUser, html: string, extra: { at?: number } = {}) {
      const t = now(extra.at)
      const m: FMsg = { id: id(), createdDateTime: t, lastModifiedDateTime: t, messageType: 'message', replyToId: root.id, from: { user: { ...from, userIdentityType: 'aadUser' } }, body: { contentType: 'html', content: html } }
      root.replies!.push(m)
      void channelId
      return m
    },
    revokeAccess() { access.clear() },
    revokeAll() { access.clear(); refresh.clear() },
    stop() { server.stop(true) },
  }

  const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })
  const issue = (scope: string) => {
    const a = `at-${++g.tokensIssued}-${Math.random().toString(36).slice(2)}`
    const r = `rt-${g.tokensIssued}-${Math.random().toString(36).slice(2)}`
    access.add(a)
    refresh.add(r)
    const granted = scope.split(/\s+/).filter((s) => g.grantChannels || !/ChannelMessage|Channel\.ReadBasic|Team\.ReadBasic/.test(s)).join(' ')
    const idt = `x.${b64url(Buffer.from(JSON.stringify({ tid: tenant, oid: me.id, name: me.displayName, preferred_username: me.email })))}.y`
    return { token_type: 'Bearer', access_token: a, refresh_token: r, expires_in: g.expiresIn, scope: granted, id_token: idt }
  }

  const iso = (s: string) => Date.parse(s)
  const chainTs = (p: FMsg) => Math.max(iso(p.lastModifiedDateTime), ...(p.replies || []).map((r) => iso(r.lastModifiedDateTime)))
  // A list as Graph pages it: $top, then $skiptoken (an offset here).
  const page = <T>(u: URL, items: T[], dflt = 20, map: (x: T) => unknown = (x) => x) => {
    let top = Math.min(Number(u.searchParams.get('$top')) || dflt, 50)
    if (g.pageSize) top = Math.min(top, g.pageSize)
    const skip = Number(u.searchParams.get('$skiptoken')) || 0
    const slice = items.slice(skip, skip + top)
    const out: Record<string, unknown> = { value: slice.map(map) }
    if (skip + top < items.length) {
      const next = new URL(u)
      next.searchParams.set('$skiptoken', String(skip + top))
      out['@odata.nextLink'] = next.toString()
    }
    return out
  }
  const lastOf = (c: FChat) => c.messages.reduce<FMsg | null>((a, m) => (!a || iso(m.createdDateTime) > iso(a.createdDateTime) ? m : a), null)
  const chatJson = (c: FChat) => {
    const last = lastOf(c)
    const updated = c.messages.reduce((t, m) => Math.max(t, iso(m.lastModifiedDateTime)), 0)
    return {
      id: c.id,
      topic: c.topic ?? null,
      chatType: c.chatType,
      createdDateTime: c.messages[0]?.createdDateTime || null,
      lastUpdatedDateTime: updated ? new Date(updated).toISOString() : null,
      viewpoint: { isHidden: !!c.hidden, lastMessageReadDateTime: c.lastRead ?? null },
      lastMessagePreview: last ? { id: last.id, createdDateTime: last.createdDateTime, isDeleted: !!last.deletedDateTime, messageType: 'message', body: last.body, from: last.from } : null,
    }
  }
  const replyJson = (m: FMsg) => m
  const postJson = (u: URL) => (p: FMsg) => {
    const expand = u.searchParams.get('$expand') === 'replies'
    const { replies, ...root } = p
    if (!expand) return root
    const sorted = [...(replies || [])].sort((a, b) => iso(a.createdDateTime) - iso(b.createdDateTime))
    const out: Record<string, unknown> = { ...root, replies: sorted.slice(0, g.replyPage) }
    if (sorted.length > g.replyPage) out['replies@odata.nextLink'] = `${g.url}/v1.0/teams/x/channels/x/messages/${p.id}/replies?$skiptoken=${g.replyPage}&root=${p.id}`
    return out
  }
  const allPosts = () => teams.flatMap((t) => t.channels.flatMap((c) => c.posts))

  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const u = new URL(req.url)
      const path = u.pathname.split('/').map(decodeURIComponent)
      requests.push(`${req.method} ${decodeURIComponent(u.pathname)}${u.search ? decodeURIComponent(u.search) : ''}`)

      // ── sign-in ──
      if (path[2] === 'oauth2' && path[4] === 'authorize') {
        const redirect = u.searchParams.get('redirect_uri')!
        const state = u.searchParams.get('state')!
        const back = new URL(redirect)
        back.searchParams.set('state', state)
        if (g.authError) {
          back.searchParams.set('error', g.authError.error)
          back.searchParams.set('error_description', g.authError.error_description)
        } else {
          const code = `code-${Math.random().toString(36).slice(2)}`
          codes.set(code, { challenge: u.searchParams.get('code_challenge')!, scope: u.searchParams.get('scope')!, redirect })
          back.searchParams.set('code', code)
        }
        return new Response(null, { status: 302, headers: { location: back.toString() } })
      }
      if (path[2] === 'oauth2' && path[4] === 'devicecode' && req.method === 'POST') {
        const f = new URLSearchParams(await req.text())
        codes.set('device-1', { challenge: '', scope: f.get('scope')!, redirect: '' })
        return json({ device_code: 'device-1', user_code: 'ABCD-EFGH', verification_uri: 'https://microsoft.com/devicelogin', expires_in: 900, interval: 1 })
      }
      if (path[2] === 'oauth2' && path[4] === 'token' && req.method === 'POST') {
        const f = new URLSearchParams(await req.text())
        const grant = f.get('grant_type')
        if (grant === 'authorization_code') {
          const c = codes.get(f.get('code') || '')
          codes.delete(f.get('code') || '')
          const verifier = f.get('code_verifier') || ''
          if (!c || b64url(createHash('sha256').update(verifier).digest()) !== c.challenge || f.get('redirect_uri') !== c.redirect) return json({ error: 'invalid_grant', error_description: 'AADSTS70008: bad code or verifier' }, 400)
          return json(issue(c.scope))
        }
        if (grant === 'refresh_token') {
          const r = f.get('refresh_token') || ''
          if (!refresh.has(r)) return json({ error: 'invalid_grant', error_description: 'AADSTS700082: The refresh token has expired.' }, 400)
          refresh.delete(r)
          return json(issue(f.get('scope') || ''))
        }
        if (grant === 'urn:ietf:params:oauth:grant-type:device_code') {
          if (g.devicePending-- > 0) return json({ error: 'authorization_pending', error_description: 'AADSTS70016: pending' }, 400)
          return json(issue(codes.get('device-1')!.scope))
        }
        return json({ error: 'unsupported_grant_type' }, 400)
      }

      // ── Graph ──
      if (path[1] !== 'v1.0') return json({ error: 'not found' }, 404)
      const auth = (req.headers.get('authorization') || '').replace(/^Bearer /, '')
      if (!access.has(auth)) return json({ error: { code: 'InvalidAuthenticationToken', message: 'Access token has expired or is not yet valid.' } }, 401)
      if (g.throttleNext > 0) { g.throttleNext--; return json({ error: { code: 'TooManyRequests', message: 'Too many requests' } }, 429, { 'retry-after': '0' }) }
      const p = path.slice(2)
      if (p[0] === 'me' && p.length === 1) return json({ id: me.id, displayName: me.displayName, mail: me.email, userPrincipalName: me.email })
      if (p[0] === 'me' && p[1] === 'chats') {
        const sorted = chats.filter((c) => c.messages.length).sort((a, b) => iso(lastOf(b)!.createdDateTime) - iso(lastOf(a)!.createdDateTime))
        return json(page(u, sorted, 50, chatJson))
      }
      if (p[0] === 'chats' && p[2] === 'members') {
        const c = chats.find((x) => x.id === p[1])
        if (!c) return json({ error: { code: 'NotFound', message: 'no chat' } }, 404)
        return json(page(u, [me, ...c.members], 50, (m) => ({ '@odata.type': '#microsoft.graph.aadUserConversationMember', userId: m.id, displayName: m.displayName, email: m.email, tenantId: m.tenantId || tenant })))
      }
      if (p[0] === 'chats' && p[2] === 'messages' && p.length === 3) {
        const c = chats.find((x) => x.id === p[1])
        if (!c) return json({ error: { code: 'NotFound', message: 'no chat' } }, 404)
        const order = (u.searchParams.get('$orderby') || 'lastModifiedDateTime desc').split(' ')[0] as 'lastModifiedDateTime' | 'createdDateTime'
        const filter = u.searchParams.get('$filter') || ''
        let list = [...c.messages]
        const fm = /^(lastModifiedDateTime|createdDateTime) (gt|lt) (\S+)$/.exec(filter)
        if (fm) {
          if (fm[1] !== order) return json({ error: { code: 'BadRequest', message: '$filter and $orderby must name the same property' } }, 400)
          const t = iso(fm[3])
          list = list.filter((m) => (fm[2] === 'gt' ? iso(m[order]) > t : iso(m[order]) < t))
        }
        list.sort((a, b) => iso(b[order]) - iso(a[order]))
        return json(page(u, list, 20))
      }
      if (p[0] === 'me' && p[1] === 'joinedTeams') return json(page(u, teams, 50, (t) => ({ id: t.id, displayName: t.displayName })))
      if (p[0] === 'teams') {
        if (g.channelsForbidden) return json({ error: { code: 'Forbidden', message: 'Missing scope permissions on the request. API requires one of ChannelMessage.Read.All.' } }, 403)
        const team = teams.find((t) => t.id === p[1])
        if (p[2] === 'channels' && p.length === 3) return json(page(u, team?.channels || [], 50, (c) => ({ id: c.id, displayName: c.displayName })))
        if (p[2] === 'channels' && p[4] === 'messages' && p[6] === 'replies') {
          const root = allPosts().find((x) => x.id === (u.searchParams.get('root') || p[5]))
          const sorted = [...(root?.replies || [])].sort((a, b) => iso(a.createdDateTime) - iso(b.createdDateTime))
          return json(page(u, sorted, 50, replyJson))
        }
        if (p[2] === 'channels' && p[4] === 'messages' && p.length === 5) {
          const ch = team?.channels.find((c) => c.id === p[3])
          if (!ch) return json({ error: { code: 'NotFound', message: 'no channel' } }, 404)
          const sorted = [...ch.posts].sort((a, b) => chainTs(b) - chainTs(a))
          return json(page(u, sorted, 20, postJson(u)))
        }
      }
      return json({ error: { code: 'NotFound', message: `fake graph: nothing at ${u.pathname}` } }, 404)
    },
  })
  g.url = `http://127.0.0.1:${server.port}`
  return g
}
export type FakeGraph = ReturnType<typeof fakeGraph>
