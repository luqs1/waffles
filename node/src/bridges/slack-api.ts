// A small Slack Web API client for the Slack bridge (./slack.ts).
//
// Only the methods that read are here: the bridge never changes anything in
// Slack (no posting, no reactions, no marking read). Calls are paced per
// Slack's rate-limit tiers so a history import never trips them, and a 429
// waits as long as Slack asks before trying again. Tokens are sent as a
// Bearer header and never logged; errors come back as plain English.
//
// The base URL is WAFFLES_SLACK_API (tests point it at a fake server; the suite
// points it nowhere by default, test/setup.ts), else https://slack.com/api/.

export const defaultSlackApi = (env = process.env) => env.WAFFLES_SLACK_API || 'https://slack.com/api/'

// Slack's tiers, as the least time between two calls of one method (ms).
// Tier 2: 20+ a minute, Tier 3: 50+, Tier 4: 100+. We stay under each.
const TIER: Record<string, number> = {
  'auth.test': 0,
  'apps.connections.open': 3200,
  'users.conversations': 1300,
  'conversations.history': 1300,
  'conversations.replies': 1300,
  'conversations.info': 1300,
  'conversations.members': 700,
  'users.info': 700,
  'bots.info': 700,
  'team.info': 3200,
}

export class SlackError extends Error {
  constructor(public code: string, message: string, public slack?: string) {
    super(message)
  }
}

// What Slack's error codes mean, for a person.
export function explain(err: string, team = 'that workspace'): SlackError {
  switch (err) {
    case 'invalid_auth':
    case 'not_authed':
    case 'token_revoked':
    case 'token_expired':
    case 'account_inactive':
    case 'app_uninstalled':
      return new SlackError('slack_signed_out', `Slack no longer accepts Waffles's key for ${team} (the app was removed, or its token was revoked). Connect Slack again from + › Slack.`, err)
    case 'missing_scope':
      return new SlackError('slack_missing_scope', `The Slack app in ${team} is missing a permission Waffles needs. Create it again from the link in + › Slack (it has the right permissions), install it, and paste the new token.`, err)
    case 'not_allowed_token_type':
      return new SlackError('slack_wrong_token', 'That is the wrong kind of Slack token. Waffles needs the User OAuth Token (it starts with xoxp-).', err)
    case 'team_access_not_granted':
    case 'ekm_access_denied':
    case 'access_denied':
      return new SlackError('slack_denied', `${team} doesn't allow Waffles to read this. A workspace admin may need to approve the app.`, err)
    case 'ratelimited':
      return new SlackError('slack_rate_limited', 'Slack asked Waffles to slow down. It will carry on by itself.', err)
    default:
      return new SlackError('slack_api_error', `Slack said: ${err}.`, err)
  }
}

export type SlackApiOptions = {
  token: string
  base?: string
  pace?: number // multiplies the pacing above (tests: 0)
  log?: (...a: unknown[]) => void
  team?: string // for error messages
  fetch?: typeof fetch
  maxRetries?: number
}

export type SlackResponse = { ok: boolean; error?: string; response_metadata?: { next_cursor?: string; scopes?: string[] }; [k: string]: any }

export class SlackApi {
  private next = new Map<string, number>() // method → earliest time for its next call
  private base: string
  constructor(private o: SlackApiOptions) {
    this.base = (o.base || defaultSlackApi()).replace(/\/?$/, '/')
  }

  // One call. Throws a SlackError that says what went wrong.
  async call(method: string, params: Record<string, string | number | boolean | undefined> = {}): Promise<SlackResponse> {
    const tries = this.o.maxRetries ?? 4
    for (let attempt = 0; ; attempt++) {
      await this.pace(method)
      const body = new URLSearchParams()
      for (const [k, v] of Object.entries(params)) if (v !== undefined) body.set(k, String(v))
      let res: Response
      try {
        res = await (this.o.fetch || fetch)(this.base + method, {
          method: 'POST',
          headers: { authorization: `Bearer ${this.o.token}`, 'content-type': 'application/x-www-form-urlencoded' },
          body,
          signal: AbortSignal.timeout(30_000),
        })
      } catch (e) {
        if (attempt < tries) { await Bun.sleep(Math.min(30_000, 1000 * 2 ** attempt)); continue }
        throw new SlackError('slack_offline', `Couldn't reach Slack (${(e as Error).message}).`)
      }
      if (res.status === 429) {
        const wait = Math.max(1, Number(res.headers.get('retry-after')) || 30)
        this.o.log?.(`slack: ${method} rate limited; waiting ${wait}s`)
        if (attempt >= tries) throw explain('ratelimited', this.o.team)
        this.next.set(method, Date.now() + wait * 1000)
        continue
      }
      if (res.status >= 500) {
        if (attempt < tries) { await Bun.sleep(Math.min(30_000, 1000 * 2 ** attempt)); continue }
        throw new SlackError('slack_unavailable', `Slack isn't answering properly right now (HTTP ${res.status}). Waffles will try again.`)
      }
      let data: SlackResponse
      try { data = (await res.json()) as SlackResponse } catch {
        throw new SlackError('slack_api_error', `Slack sent something Waffles didn't understand (HTTP ${res.status}).`)
      }
      if (!data.ok) throw explain(String(data.error || 'unknown_error'), this.o.team)
      const scopes = res.headers.get('x-oauth-scopes')
      if (scopes) data.response_metadata = { ...(data.response_metadata || {}), scopes: scopes.split(',').map((s) => s.trim()).filter(Boolean) }
      return data
    }
  }

  // Every page of a cursor-paginated method, `key` holding the items.
  async *pages<T = any>(method: string, key: string, params: Record<string, string | number | boolean | undefined> = {}): AsyncGenerator<T[]> {
    let cursor: string | undefined
    for (;;) {
      const r = await this.call(method, { ...params, ...(cursor ? { cursor } : {}) })
      yield (r[key] || []) as T[]
      cursor = r.response_metadata?.next_cursor || undefined
      if (!cursor) return
    }
  }

  private async pace(method: string) {
    const gap = (TIER[method] ?? 1300) * (this.o.pace ?? 1)
    const now = Date.now()
    const at = Math.max(now, this.next.get(method) || 0)
    this.next.set(method, at + gap)
    if (at > now) await Bun.sleep(at - now)
  }
}

// Socket Mode: Slack opens a WebSocket to us instead of posting to a public
// URL, so events reach a Mac behind any router. Needs the app-level token
// (xapp-…, scope connections:write). Every envelope is acknowledged.
export type SocketEnvelope = { type: string; envelope_id?: string; payload?: any; reason?: string }

export function openSocket(o: { url: string; onEnvelope: (e: SocketEnvelope) => void; onClose: (why: string) => void; onOpen?: () => void; log?: (...a: unknown[]) => void }) {
  const ws = new WebSocket(o.url)
  let closed = false
  const close = (why: string) => { if (!closed) { closed = true; o.onClose(why) } }
  ws.onopen = () => o.onOpen?.()
  ws.onmessage = (m) => {
    let env: SocketEnvelope
    try { env = JSON.parse(String(m.data)) } catch { return }
    if (env.envelope_id) try { ws.send(JSON.stringify({ envelope_id: env.envelope_id })) } catch {}
    if (env.type === 'disconnect') { close(env.reason || 'disconnect'); try { ws.close() } catch {} ; return }
    o.onEnvelope(env)
  }
  ws.onerror = () => close('error')
  ws.onclose = () => close('closed')
  return { close: () => { closed = true; try { ws.close() } catch {} } }
}
