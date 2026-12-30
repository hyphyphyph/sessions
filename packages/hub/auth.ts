import * as oidc from 'openid-client'
import { createRemoteJWKSet, jwtVerify } from 'jose'
import type { Context, MiddlewareHandler } from 'hono'
import { deleteCookie, getCookie, setCookie } from 'hono/cookie'
import type { Config } from './config.ts'
import type { Db } from './db.ts'
import { fail, seal, sha, token, unseal } from './util.ts'

export type User = { id: string; name: string | null; email: string | null; isAdmin: boolean; csrf: string; session: string }
export type Env = { Variables: { user: User } }

export class Auth {
  private client?: Promise<oidc.Configuration>
  /** Called after a user's group membership may have shrunk or a session ended. */
  onAccessChange: (userId: string) => Promise<void> = async () => {}
  onSessionEnd: (sessionHashes: string[]) => void = () => {}
  constructor(private cfg: Config, private db: Db) {}

  private get cookie() { return this.cfg.secure ? '__Host-sessions' : 'sessions' }
  private get loginCookie() { return this.cfg.secure ? '__Host-sessions-login' : 'sessions-login' }
  private cookieOpts(maxAge: number) { return { httpOnly: true, secure: this.cfg.secure, sameSite: 'Lax' as const, path: '/', maxAge } }

  private issuer() {
    this.client ??= oidc.discovery(new URL(this.cfg.OIDC_ISSUER), this.cfg.OIDC_CLIENT_ID, this.cfg.OIDC_CLIENT_SECRET, undefined,
      this.cfg.OIDC_ALLOW_HTTP ? { execute: [oidc.allowInsecureRequests] } : undefined).catch((e) => { this.client = undefined; throw e })
    return this.client
  }

  async login(c: Context) {
    const conf = await this.issuer().catch((e) => { console.error('OIDC discovery failed:', e.message); return fail(503, 'The identity provider is unreachable. Try again shortly.') })
    const state = oidc.randomState(), nonce = oidc.randomNonce(), verifier = oidc.randomPKCECodeVerifier(), id = token()
    await this.db.rows('delete from login_attempts where expires_at < now()')
    await this.db.rows("insert into login_attempts values ($1,$2,$3,$4, now() + interval '10 minutes')", [sha(id), state, nonce, verifier])
    setCookie(c, this.loginCookie, id, this.cookieOpts(600))
    const url = oidc.buildAuthorizationUrl(conf, {
      redirect_uri: this.cfg.origin + '/auth/callback', scope: this.cfg.OIDC_SCOPES, state, nonce,
      code_challenge: await oidc.calculatePKCECodeChallenge(verifier), code_challenge_method: 'S256',
    })
    return c.redirect(url.href)
  }

  async callback(c: Context) {
    const id = getCookie(c, this.loginCookie)
    deleteCookie(c, this.loginCookie, { path: '/', secure: this.cfg.secure })
    const a = id && await this.db.one('delete from login_attempts where id=$1 and expires_at > now() returning *', [sha(id)])
    if (!a) return c.redirect('/?error=signin')
    let tokens, claims
    try {
      const conf = await this.issuer()
      const q = new URL(c.req.url).search
      // Library validates issuer, audience, expiry, signature, state, nonce and PKCE.
      tokens = await oidc.authorizationCodeGrant(conf, new URL(this.cfg.origin + '/auth/callback' + q), { expectedState: a.state, expectedNonce: a.nonce, pkceCodeVerifier: a.verifier, idTokenExpected: true })
      claims = await this.claims(conf, tokens, tokens.claims()!.sub)
    } catch (e: any) { console.error('sign-in rejected:', e.code ?? e.name); return c.redirect('/?error=signin') }
    const iss = tokens.claims()!.iss, sub = tokens.claims()!.sub
    const admin = this.cfg.INITIAL_ADMIN_SUBJECT.split(',').map((s) => s.trim()).includes(sub)
    const u = await this.db.one(`insert into users(issuer,subject,email,name,is_admin) values ($1,$2,$3,$4,$5)
      on conflict (issuer,subject) do update set email=$3, name=$4, is_admin=$5 returning id`, [iss, sub, str(claims.email), str(claims.name ?? claims.preferred_username), admin])
    await this.saveGroups(u.id, claims)
    const sid = token()
    await this.db.rows(`insert into web_sessions values ($1,$2,$3,$4,$5,now(), now() + make_interval(secs => $6))`,
      [sha(sid), u.id, token(24), str(tokens.claims()!.sid), tokens.refresh_token ? seal(this.cfg.SESSION_SECRET, tokens.refresh_token) : null, this.cfg.SESSION_TTL_SECONDS])
    setCookie(c, this.cookie, sid, this.cookieOpts(this.cfg.SESSION_TTL_SECONDS))
    return c.redirect('/')
  }

  private async claims(conf: oidc.Configuration, t: oidc.TokenEndpointResponse & oidc.TokenEndpointResponseHelpers, sub: string): Promise<Record<string, unknown>> {
    const idc = t.claims() ?? {}
    return conf.serverMetadata().userinfo_endpoint ? { ...idc, ...(await oidc.fetchUserInfo(conf, t.access_token, sub)) } : idc
  }
  private async saveGroups(userId: string, claims: Record<string, unknown>) {
    const raw = claims[this.cfg.OIDC_GROUPS_CLAIM], groups = [...new Set((Array.isArray(raw) ? raw : []).filter((g): g is string => typeof g === 'string'))].slice(0, 500)
    await this.db.tx(async (q) => {
      await q.query('delete from user_groups where user_id=$1', [userId])
      await q.query('insert into user_groups select $1, unnest($2::text[]), now() + make_interval(secs => $3)', [userId, groups, this.cfg.GROUPS_TTL_SECONDS])
    })
    await this.onAccessChange(userId)
  }

  /** Bounded-interval reconciliation: refresh claims for sessions older than the configured interval. */
  async reconcile() {
    const due = await this.db.rows(`select s.*, u.subject from web_sessions s join users u on u.id=s.user_id
      where refresh_token is not null and claims_at < now() - make_interval(secs => $1) order by claims_at limit 50`, [this.cfg.CLAIMS_REFRESH_SECONDS])
    for (const s of due) {
      try {
        const conf = await this.issuer(), t = await oidc.refreshTokenGrant(conf, unseal(this.cfg.SESSION_SECRET, s.refresh_token))
        const claims = await this.claims(conf, t, s.subject)
        await this.db.rows('update web_sessions set claims_at=now(), refresh_token=coalesce($2, refresh_token) where id_hash=$1', [s.id_hash, t.refresh_token ? seal(this.cfg.SESSION_SECRET, t.refresh_token) : null])
        await this.saveGroups(s.user_id, claims)
      } catch (e: any) {
        // The provider ended the login: end ours. A network failure instead leaves it for the next pass; group grants still expire by TTL.
        if (e.error === 'invalid_grant') await this.end([s.id_hash])
        else console.error('claims refresh failed:', e.code ?? e.name)
      }
    }
    const old = await this.db.rows('delete from web_sessions where expires_at < now() returning id_hash')
    if (old.length) this.onSessionEnd(old.map((r) => r.id_hash))
  }
  private async end(hashes: string[]) {
    await this.db.rows('delete from web_sessions where id_hash = any($1)', [hashes])
    this.onSessionEnd(hashes)
  }

  async userFromCookie(raw: string | undefined): Promise<User | undefined> {
    if (!raw) return
    return this.db.one<User>(`select u.id, u.name, u.email, u.is_admin as "isAdmin", s.csrf, s.id_hash as session from web_sessions s join users u on u.id=s.user_id
      where s.id_hash=$1 and s.expires_at > now()`, [sha(raw)])
  }
  userFromHeader(header: string | undefined) {
    const v = header?.split(';').map((p) => p.trim()).find((p) => p.startsWith(this.cookie + '='))
    return this.userFromCookie(v?.slice(this.cookie.length + 1))
  }

  require: MiddlewareHandler<Env> = async (c, next) => {
    const user = await this.userFromCookie(getCookie(c, this.cookie))
    if (!user) return fail(401, 'Sign in to continue.')
    if (!['GET', 'HEAD'].includes(c.req.method)) {
      if (c.req.header('origin') !== this.cfg.origin || c.req.header('x-csrf-token') !== user.csrf) return fail(403, 'Request blocked. Reload the page and try again.')
    }
    c.set('user', user)
    await next()
  }

  async logout(c: Context<Env>) {
    const u = c.get('user')
    await this.end([u.session])
    deleteCookie(c, this.cookie, { path: '/', secure: this.cfg.secure })
    let url = '/'
    try { url = oidc.buildEndSessionUrl(await this.issuer(), { post_logout_redirect_uri: this.cfg.origin + '/' }).href } catch { /* provider has no end-session endpoint */ }
    return c.json({ url })
  }

  /** OIDC back-channel logout 1.0 */
  async backchannel(c: Context) {
    const t = (await c.req.parseBody()).logout_token
    if (typeof t !== 'string') return fail(400, 'invalid_request')
    try {
      const m = (await this.issuer()).serverMetadata()
      const { payload: p } = await jwtVerify(t, createRemoteJWKSet(new URL(m.jwks_uri!)), { issuer: m.issuer, audience: this.cfg.OIDC_CLIENT_ID, maxTokenAge: '5 minutes' })
      if (!(p.events as any)?.['http://schemas.openid.net/event/backchannel-logout'] || p.nonce || (!p.sid && !p.sub)) throw new Error('claims')
      const s = await this.db.rows(`select id_hash from web_sessions s join users u on u.id=s.user_id where u.issuer=$1 and ($2::text is null or s.oidc_sid=$2) and ($3::text is null or u.subject=$3)`,
        [m.issuer, p.sid ?? null, p.sub ?? null])
      await this.end(s.map((r) => r.id_hash))
    } catch { return fail(400, 'invalid logout token') }
    c.header('cache-control', 'no-store')
    return c.body(null, 200)
  }
}
const str = (v: unknown) => typeof v === 'string' ? v.slice(0, 300) : null
