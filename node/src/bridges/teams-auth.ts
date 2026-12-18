// Signing in to Microsoft for the Teams bridge, from the node itself.
//
// Waffles is a public client: no secret ships in the app, and no Waffles
// server sits between the node and Microsoft. Two ways in:
//
//   browser   (the default) authorization code with PKCE. The node listens
//             on 127.0.0.1 on a free port for the one redirect, the person
//             signs in in their own browser, and the code comes straight back
//             to the node. RFC 8252; Microsoft ignores the port on loopback
//             redirect URIs.
//   device    a code to type at microsoft.com/devicelogin, for a node with no
//             browser (a Linux box over SSH). Many organizations block this
//             flow with Conditional Access, and new tenants block it by
//             default from July 2026, so it is only ever asked for.
//
// Tokens are the person's own, for this app only: the refresh token is kept
// in the bridge's folder (owner-only file) and nowhere else.

import { createHash, randomBytes } from 'node:crypto'

export const GRAPH_RESOURCE = 'https://graph.microsoft.com'

export type AuthConfig = {
  clientId: string
  login: string // e.g. https://login.microsoftonline.com
  tenant: string // 'organizations' (any work or school account), or a tenant id
  scopes: string[] // Graph scope names, e.g. ['User.Read', 'Chat.Read']
  fetch: typeof fetch
}

export type TokenSet = {
  access: string
  refresh: string
  expiresAt: number // ms
  scopes: string[] // what was granted (bare names)
  tenant?: string // the account's tenant id (tid)
  oid?: string // the account's object id
  name?: string
  upn?: string
}

export class AuthError extends Error {
  constructor(public code: string, message: string) {
    super(message)
  }
}

const b64url = (b: Buffer) => b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')

export function pkce() {
  const verifier = b64url(randomBytes(32))
  const challenge = b64url(createHash('sha256').update(verifier).digest())
  return { verifier, challenge }
}

// Scope names as Microsoft wants them: Graph's qualified, the OpenID ones bare.
export function scopeString(scopes: string[]) {
  const qualified = scopes.map((s) => (s.includes('/') ? s : `${GRAPH_RESOURCE}/${s}`))
  return ['openid', 'profile', 'offline_access', ...qualified].join(' ')
}

const base = (c: AuthConfig) => `${c.login.replace(/\/$/, '')}/${encodeURIComponent(c.tenant)}/oauth2/v2.0`

export function authorizeUrl(c: AuthConfig, p: { redirectUri: string; state: string; challenge: string; loginHint?: string }) {
  const q = new URLSearchParams({
    client_id: c.clientId,
    response_type: 'code',
    redirect_uri: p.redirectUri,
    response_mode: 'query',
    scope: scopeString(c.scopes),
    state: p.state,
    code_challenge: p.challenge,
    code_challenge_method: 'S256',
    prompt: 'select_account',
    ...(p.loginHint ? { login_hint: p.loginHint } : {}),
  })
  return `${base(c)}/authorize?${q}`
}

// The link an organization's admin opens to approve Waffles for everyone in
// it, once. `tenant` is theirs when known; 'organizations' lets them pick.
export function adminConsentUrl(c: Pick<AuthConfig, 'clientId' | 'login'>, tenant = 'organizations') {
  return `${c.login.replace(/\/$/, '')}/${encodeURIComponent(tenant)}/adminconsent?client_id=${encodeURIComponent(c.clientId)}`
}

// The claims in an id_token, for who signed in. It came straight from the
// token endpoint over TLS, so it is read, not verified.
export function idClaims(idToken: unknown): Record<string, unknown> {
  try {
    const part = String(idToken || '').split('.')[1]
    return part ? JSON.parse(Buffer.from(part.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')) : {}
  } catch { return {} }
}

// Microsoft's AADSTS codes, in plain words, with what to do next.
export function explain(c: Pick<AuthConfig, 'clientId' | 'login'>, error: string, description = '', codes: number[] = []): AuthError {
  const d = `${description} ${codes.join(' ')}`
  const has = (n: number) => codes.includes(n) || new RegExp(`AADSTS${n}\\b`).test(d)
  if (has(65001) || has(90094) || has(90095) || has(900941) || /admin (consent|approval)|needs? permission.*admin|approval required/i.test(d)) {
    return new AuthError('teams_needs_admin', `Your organization needs an admin to approve Waffles before it can read Teams. Ask your IT admin to open ${adminConsentUrl(c)} and approve it (once, for everyone), then connect Teams again. Microsoft may also have offered you a "request approval" button; that sends them the same request.`)
  }
  if (has(53003) || has(530032) || /conditional access/i.test(d)) return new AuthError('teams_blocked', "Your organization's sign-in rules (Conditional Access) don't allow Waffles to sign in to Teams from here. Your IT admin decides this.")
  if (has(50105) || has(50177)) return new AuthError('teams_blocked', "Your organization only lets chosen people use Waffles with Teams, and you aren't one of them yet. Your IT admin decides this.")
  if (has(700016) || has(7000215) || has(700054)) return new AuthError('teams_not_configured', "Waffles's Microsoft sign-in isn't set up correctly (the app registration). This is ours to fix, not yours.")
  if (has(50020) || has(500200) || has(9002331) || /personal (microsoft )?account|msa/i.test(d)) return new AuthError('teams_personal_account', 'Teams for personal use (a personal Microsoft account) has no way for apps to read chats. Waffles can read Teams for work or school accounts only.')
  if (error === 'access_denied' || /cancel/i.test(d)) return new AuthError('teams_cancelled', 'Sign-in to Teams was cancelled.')
  if (error === 'invalid_grant' || error === 'interaction_required') return new AuthError('teams_signed_out', 'Your Teams sign-in has expired or was revoked. Connect Teams again.')
  if (error === 'expired_token') return new AuthError('teams_signin_timeout', 'The sign-in code expired before it was used. Connect Teams again.')
  return new AuthError('teams_signin_failed', `Microsoft sign-in failed: ${(description || error).split(/\r?\n/)[0].slice(0, 300)}`)
}

async function tokenRequest(c: AuthConfig, form: Record<string, string>): Promise<TokenSet> {
  let res: Response
  try {
    res = await c.fetch(`${base(c)}/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_id: c.clientId, ...form }), signal: AbortSignal.timeout(30_000) })
  } catch (e) {
    throw new AuthError('teams_offline', `Couldn't reach Microsoft to sign in (${(e as Error).message}).`)
  }
  const j = (await res.json().catch(() => ({}))) as Record<string, any>
  if (!res.ok || !j.access_token) throw Object.assign(explain(c, String(j.error || res.status), String(j.error_description || ''), Array.isArray(j.error_codes) ? j.error_codes : []), { raw: j.error })
  const claims = idClaims(j.id_token)
  const granted = String(j.scope || '').split(/\s+/).filter(Boolean).map((s) => s.replace(/^https:\/\/graph\.microsoft\.com\//i, ''))
  return {
    access: String(j.access_token),
    refresh: String(j.refresh_token || form.refresh_token || ''),
    expiresAt: Date.now() + Math.max(60, Number(j.expires_in) || 3600) * 1000,
    scopes: granted,
    ...(claims.tid ? { tenant: String(claims.tid) } : {}),
    ...(claims.oid ? { oid: String(claims.oid) } : {}),
    ...(claims.name ? { name: String(claims.name) } : {}),
    ...(claims.preferred_username ? { upn: String(claims.preferred_username) } : {}),
  }
}

export function exchangeCode(c: AuthConfig, code: string, verifier: string, redirectUri: string) {
  return tokenRequest(c, { grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: verifier, scope: scopeString(c.scopes) })
}

export function refreshTokens(c: AuthConfig, refresh: string) {
  return tokenRequest(c, { grant_type: 'refresh_token', refresh_token: refresh, scope: scopeString(c.scopes) })
}

// ── Browser sign-in ─────────────────────────────────────────────────────
export type BrowserSignIn = { url: string; redirectUri: string; expiresAt: number; done: Promise<TokenSet>; cancel: () => void }

const page = (title: string, body: string) =>
  `<!doctype html><meta charset="utf-8"><title>${title}</title><meta name="viewport" content="width=device-width"><body style="font:16px/1.5 -apple-system,system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1.5rem;color:#222"><h1 style="font-size:1.3rem">${title}</h1><p>${body}</p></body>`
const esc = (s: string) => s.replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]!)

export function browserSignIn(c: AuthConfig, opts: { timeoutMs?: number; loginHint?: string } = {}): BrowserSignIn {
  const { verifier, challenge } = pkce()
  const state = b64url(randomBytes(16))
  let settle!: { ok: (t: TokenSet) => void; fail: (e: Error) => void }
  const done = new Promise<TokenSet>((ok, fail) => { settle = { ok, fail } })
  let finished = false
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: async (req) => {
      const u = new URL(req.url)
      // Only the redirect itself; browsers also ask for /favicon.ico.
      if (!u.searchParams.has('state')) return new Response('Not found', { status: 404 })
      if (finished) return new Response(page('Already done', 'You can close this tab.'), { headers: { 'content-type': 'text/html; charset=utf-8' } })
      if (u.searchParams.get('state') !== state) return new Response(page('That link is out of date', 'Start connecting Teams again from Waffles.'), { status: 400, headers: { 'content-type': 'text/html; charset=utf-8' } })
      finished = true
      let html: string
      try {
        const err = u.searchParams.get('error')
        if (err) throw explain(c, err, u.searchParams.get('error_description') || '')
        const code = u.searchParams.get('code')
        if (!code) throw new AuthError('teams_signin_failed', 'Microsoft sent no sign-in code back.')
        const t = await exchangeCode(c, code, verifier, redirectUri)
        settle.ok(t)
        html = page('Teams is connected', 'Waffles can now read your Teams chats on this computer. You can close this tab.')
      } catch (e) {
        settle.fail(e as Error)
        html = page("Teams didn't connect", esc((e as Error).message))
      }
      setTimeout(() => server.stop(true), 200)
      return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } })
    },
  })
  // 127.0.0.1, not localhost: Microsoft recommends it, and localhost can resolve to ::1 first.
  const redirectUri = `http://127.0.0.1:${server.port}`
  const timeoutMs = opts.timeoutMs ?? 10 * 60_000
  const timer = setTimeout(() => {
    if (finished) return
    finished = true
    server.stop(true)
    settle.fail(new AuthError('teams_signin_timeout', "Sign-in to Teams wasn't finished in time. Connect Teams again."))
  }, timeoutMs)
  ;(timer as { unref?: () => void }).unref?.()
  done.finally(() => clearTimeout(timer)).catch(() => {})
  return {
    url: authorizeUrl(c, { redirectUri, state, challenge, loginHint: opts.loginHint }),
    redirectUri,
    expiresAt: Date.now() + timeoutMs,
    done,
    cancel: () => {
      if (finished) return
      finished = true
      server.stop(true)
      settle.fail(new AuthError('teams_cancelled', 'Sign-in to Teams was cancelled.'))
    },
  }
}

// ── Device code ─────────────────────────────────────────────────────────
export type DeviceSignIn = { url: string; code: string; expiresAt: number; done: Promise<TokenSet>; cancel: () => void }

export async function deviceSignIn(c: AuthConfig): Promise<DeviceSignIn> {
  let res: Response
  try {
    res = await c.fetch(`${base(c)}/devicecode`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_id: c.clientId, scope: scopeString(c.scopes) }), signal: AbortSignal.timeout(30_000) })
  } catch (e) {
    throw new AuthError('teams_offline', `Couldn't reach Microsoft to sign in (${(e as Error).message}).`)
  }
  const j = (await res.json().catch(() => ({}))) as Record<string, any>
  if (!res.ok || !j.device_code) throw explain(c, String(j.error || res.status), String(j.error_description || ''), j.error_codes || [])
  const expiresAt = Date.now() + (Number(j.expires_in) || 900) * 1000
  let interval = Math.max(1, Number(j.interval) || 5) * 1000
  let cancelled = false
  const done = (async () => {
    for (;;) {
      await Bun.sleep(interval)
      if (cancelled) throw new AuthError('teams_cancelled', 'Sign-in to Teams was cancelled.')
      if (Date.now() > expiresAt) throw new AuthError('teams_signin_timeout', 'The sign-in code expired before it was used. Connect Teams again.')
      try {
        return await tokenRequest(c, { grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: String(j.device_code) })
      } catch (e) {
        const raw = (e as { raw?: string }).raw
        if (raw === 'authorization_pending') continue
        if (raw === 'slow_down') { interval += 5000; continue }
        throw e
      }
    }
  })()
  done.catch(() => {})
  return { url: String(j.verification_uri || 'https://microsoft.com/devicelogin'), code: String(j.user_code), expiresAt, done, cancel: () => { cancelled = true } }
}
