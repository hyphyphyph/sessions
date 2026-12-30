// Local OpenID provider for tests and `pnpm dev`. Accounts and groups are mutable so revocation can be exercised.
import Provider from 'oidc-provider'
import type { Server } from 'node:http'
export type Account = { name: string; email: string; groups: string[] }
export async function startIdp(port: number, hubOrigin: string, accounts: Record<string, Account>) {
  const issuer = `http://localhost:${port}`
  const p = new Provider(issuer, {
    clients: [{ client_id: 'sessions', client_secret: 'local-test-secret-not-for-production', redirect_uris: [hubOrigin + '/auth/callback'], post_logout_redirect_uris: [hubOrigin + '/'], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], backchannel_logout_uri: hubOrigin + '/auth/backchannel-logout', backchannel_logout_session_required: true }],
    claims: { openid: ['sub', 'groups'], profile: ['name'], email: ['email'] }, scopes: ['openid', 'profile', 'email'],
    findAccount: async (_c: unknown, id: string) => accounts[id] && { accountId: id, claims: async () => ({ sub: id, ...accounts[id] }) },
    features: { devInteractions: { enabled: false }, backchannelLogout: { enabled: true }, rpInitiatedLogout: { enabled: true } },
    issueRefreshToken: async () => true, pkce: { required: () => true }, cookies: { keys: ['test-only'] },
    interactions: { url: (_c: unknown, i: any) => `/pick/${i.uid}` }, ttl: { AccessToken: 60, Session: 3600, Grant: 3600, Interaction: 600, RefreshToken: 3600, IdToken: 600 },
  } as any)
  const handler = p.callback()
  const { createServer } = await import('node:http')
  const server: Server = createServer(async (req, res) => {
    const m = req.url!.match(/^\/pick\/[^/?]+(?:\?user=(\w+))?$/)
    if (!m) return handler(req, res)
    if (!m[1]) { res.setHeader('content-type', 'text/html'); return res.end(`<!doctype html><title>Local test sign-in</title><h1>Local test sign-in</h1>${Object.entries(accounts).map(([id, a]) => `<p><a href="?user=${id}">${a.name}</a></p>`).join('')}`) }
    const grant = new p.Grant({ accountId: m[1], clientId: 'sessions' }); grant.addOIDCScope('openid profile email')
    await p.interactionFinished(req, res, { login: { accountId: m[1] }, consent: { grantId: await grant.save() } }, { mergeWithLastSubmission: false })
  })
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', r))
  return { issuer, accounts, provider: p, close: () => { server.closeAllConnections(); server.close() } }
}
