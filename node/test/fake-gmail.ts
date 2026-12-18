// A pretend Google: OAuth (consent, code-for-token with PKCE, refresh,
// revoke) and the parts of the Gmail API the Gmail reader uses (profile,
// messages.list with `after:`, messages.get raw/minimal, history.list with
// its 404 for history too old). Mailboxes are kept in memory. Nothing here
// reaches Google.

import { createHash, randomBytes } from 'node:crypto'

type Msg = { id: string; threadId: string; labelIds: string[]; internalDate: number; raw: string; deleted?: boolean }
type Box = { address: string; msgs: Msg[]; history: number; events: { id: number; type: 'messageAdded' | 'messageDeleted' | 'labelAdded' | 'labelRemoved'; msg: string }[]; oldest: number }
type Addr = { address: string; name?: string }
export type FakeGmail = ReturnType<typeof fakeGmail>

const b64url = (s: string) => Buffer.from(s, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')

export function fakeGmail() {
  const boxes = new Map<string, Box>()
  const codes = new Map<string, { address: string; challenge: string; redirect: string }>()
  const refresh = new Map<string, string>() // refresh token → address
  const access = new Map<string, string>() // access token → address
  const revoked: string[] = []
  const calls: string[] = []
  let n = 0, consentAs = ''
  const fmt = (a: Addr) => (a.name ? `"${a.name}" <${a.address}>` : a.address)
  const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json' } })

  const server = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const u = new URL(req.url)
      calls.push(`${req.method} ${u.pathname}`)
      if (u.pathname === '/token' && req.method === 'POST') {
        const f = new URLSearchParams(await req.text())
        if (f.get('client_id') !== 'test-client') return json({ error: 'invalid_client' }, 401)
        if (f.get('grant_type') === 'authorization_code') {
          const c = codes.get(f.get('code') || '')
          codes.delete(f.get('code') || '')
          const verifier = f.get('code_verifier') || ''
          const challenge = createHash('sha256').update(verifier).digest('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
          if (!c || c.challenge !== challenge || c.redirect !== f.get('redirect_uri')) return json({ error: 'invalid_grant' }, 400)
          const rt = `rt-${randomBytes(8).toString('hex')}`, at = `at-${randomBytes(8).toString('hex')}`
          refresh.set(rt, c.address); access.set(at, c.address)
          return json({ access_token: at, refresh_token: rt, expires_in: 3599, token_type: 'Bearer', scope: 'https://www.googleapis.com/auth/gmail.readonly' })
        }
        if (f.get('grant_type') === 'refresh_token') {
          const who = refresh.get(f.get('refresh_token') || '')
          if (!who) return json({ error: 'invalid_grant' }, 400)
          const at = `at-${randomBytes(8).toString('hex')}`
          access.set(at, who)
          return json({ access_token: at, expires_in: 3599, token_type: 'Bearer' })
        }
        return json({ error: 'unsupported_grant_type' }, 400)
      }
      if (u.pathname === '/revoke') {
        const f = new URLSearchParams(await req.text())
        const t = f.get('token') || ''
        revoked.push(t); refresh.delete(t)
        return json({})
      }
      const m = /^\/gmail\/v1\/users\/me\/(.+)$/.exec(u.pathname)
      if (!m) return new Response('not found', { status: 404 })
      const who = access.get((req.headers.get('authorization') || '').replace(/^Bearer /, ''))
      if (!who) return json({ error: { code: 401 } }, 401)
      const box = boxes.get(who)!
      const path = m[1]
      if (path === 'profile') return json({ emailAddress: box.address, messagesTotal: box.msgs.length, historyId: String(box.history) })
      if (path === 'messages') {
        const after = Number(/after:(\d+)/.exec(u.searchParams.get('q') || '')?.[1] || 0) * 1000
        const all = box.msgs.filter((x) => !x.deleted && x.internalDate >= after && !x.labelIds.some((l) => l === 'SPAM' || l === 'TRASH')).sort((a, b) => b.internalDate - a.internalDate)
        const size = Number(u.searchParams.get('maxResults') || 100)
        const start = Number(u.searchParams.get('pageToken') || 0)
        const page = all.slice(start, start + Math.min(size, 3)) // small pages, to exercise paging
        return json({ messages: page.map((x) => ({ id: x.id, threadId: x.threadId })), ...(start + page.length < all.length ? { nextPageToken: String(start + page.length) } : {}), resultSizeEstimate: all.length })
      }
      const mm = /^messages\/([^/]+)$/.exec(path)
      if (mm) {
        const x = box.msgs.find((y) => y.id === mm[1] && !y.deleted)
        if (!x) return json({ error: { code: 404 } }, 404)
        const base = { id: x.id, threadId: x.threadId, labelIds: x.labelIds, historyId: String(box.history), internalDate: String(x.internalDate), snippet: 'snippet', sizeEstimate: x.raw.length }
        return json(u.searchParams.get('format') === 'raw' ? { ...base, raw: b64url(x.raw) } : base)
      }
      if (path === 'history') {
        const from = Number(u.searchParams.get('startHistoryId'))
        if (from < box.oldest) return json({ error: { code: 404, message: 'Requested entity was not found.' } }, 404)
        const ev = box.events.filter((e) => e.id > from)
        const history = ev.map((e) => ({ id: String(e.id), [e.type === 'messageAdded' ? 'messagesAdded' : e.type === 'messageDeleted' ? 'messagesDeleted' : e.type === 'labelAdded' ? 'labelsAdded' : 'labelsRemoved']: [{ message: { id: e.msg, threadId: '' } }] }))
        return json({ history, historyId: String(box.history) })
      }
      return new Response('not found', { status: 404 })
    },
  })
  const base = `http://127.0.0.1:${server.port}`

  return {
    endpoints: { auth: `${base}/auth`, token: `${base}/token`, api: base, revoke: `${base}/revoke` },
    client: { id: 'test-client', secret: 'not-a-secret' },
    calls,
    revoked,
    tokens: () => [...refresh.keys(), ...access.keys()],
    account(address: string) { boxes.set(address, { address, msgs: [], history: 1000, events: [], oldest: 0 }); return address },
    // The person on Google's consent page: as `address`, they say yes (or no). Returns where Google sends the browser.
    consent(url: string, address: string, yes = true): string {
      const u = new URL(url)
      const redirect = u.searchParams.get('redirect_uri')!
      const state = u.searchParams.get('state')!
      if (!yes) return `${redirect}?error=access_denied&state=${state}`
      const code = `code-${randomBytes(6).toString('hex')}`
      codes.set(code, { address, challenge: u.searchParams.get('code_challenge')!, redirect })
      consentAs = address
      return `${redirect}?code=${code}&state=${state}&scope=${encodeURIComponent(u.searchParams.get('scope')!)}`
    },
    message(address: string, o: { from: Addr; to?: Addr[]; cc?: Addr[]; subject: string; text?: string; html?: string; thread?: string; labels?: string[]; date?: number; headers?: Record<string, string>; messageId?: string }) {
      const box = boxes.get(address)!
      const id = `m${(++n).toString(16).padStart(6, '0')}`
      const date = o.date ?? Date.now()
      const head = [`From: ${fmt(o.from)}`, ...(o.to?.length ? [`To: ${o.to.map(fmt).join(', ')}`] : []), ...(o.cc?.length ? [`Cc: ${o.cc.map(fmt).join(', ')}`] : []),
        `Subject: ${o.subject}`, `Date: ${new Date(date).toUTCString()}`, `Message-ID: <${o.messageId ?? `${id}@fake.test`}>`, 'MIME-Version: 1.0',
        ...Object.entries(o.headers || {}).map(([k, v]) => `${k}: ${v}`), `Content-Type: ${o.html !== undefined ? 'text/html' : 'text/plain'}; charset=utf-8`]
      box.msgs.push({ id, threadId: o.thread ?? id, labelIds: o.labels ?? ['INBOX', 'UNREAD', 'CATEGORY_PERSONAL'], internalDate: date, raw: `${head.join('\r\n')}\r\n\r\n${o.html ?? o.text ?? ''}` })
      box.events.push({ id: ++box.history, type: 'messageAdded', msg: id })
      return id
    },
    labels(address: string, id: string, add: string[], remove: string[] = []) {
      const box = boxes.get(address)!
      const x = box.msgs.find((y) => y.id === id)!
      x.labelIds = [...x.labelIds.filter((l) => !remove.includes(l)), ...add.filter((l) => !x.labelIds.includes(l))]
      if (add.length) box.events.push({ id: ++box.history, type: 'labelAdded', msg: id })
      if (remove.length) box.events.push({ id: ++box.history, type: 'labelRemoved', msg: id })
    },
    remove(address: string, id: string) {
      const box = boxes.get(address)!
      box.msgs.find((y) => y.id === id)!.deleted = true
      box.events.push({ id: ++box.history, type: 'messageDeleted', msg: id })
    },
    // Gmail forgets old history: the next partial sync gets a 404.
    forgetHistory(address: string) { const box = boxes.get(address)!; box.oldest = box.history + 1; box.history += 1 },
    // Access removed at Google (myaccount.google.com › Security › Third-party access).
    revokeAll(address: string) { for (const [t, a] of [...refresh]) if (a === address) refresh.delete(t); for (const [t, a] of [...access]) if (a === address) access.delete(t) },
    stop() { server.stop(true) },
    get lastConsent() { return consentAs },
  }
}
