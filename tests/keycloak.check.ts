// Live check against a real Keycloak at KEYCLOAK_URL (realm from deploy/keycloak). Usage: KEYCLOAK_URL=http://localhost:8180 pnpm check:keycloak
import { chromium } from 'playwright'
import assert from 'node:assert/strict'
import { until, world } from './fixture.ts'
const kc = process.env.KEYCLOAK_URL ?? 'http://localhost:8180'
await until('Keycloak', async () => (await fetch(kc + '/realms/sessions/.well-known/openid-configuration')).ok, 50_000)
const w = await world({ idp: { OIDC_ISSUER: kc + '/realms/sessions' }, hub: { PUBLIC_URL: 'http://localhost:8080', PORT: '8080', INITIAL_ADMIN_SUBJECT: '11111111-1111-4111-8111-111111111111', CLAIMS_REFRESH_SECONDS: '2' } })
const b = await chromium.launch()
const kcAdmin = async (method: string, path: string, body?: object) => {
  const t: any = await (await fetch(kc + '/realms/master/protocol/openid-connect/token', { method: 'POST', body: new URLSearchParams({ grant_type: 'password', client_id: 'admin-cli', username: 'admin', password: 'admin' }) })).json()
  const r = await fetch(kc + '/admin/realms/sessions' + path, { method, headers: { authorization: 'Bearer ' + t.access_token, 'content-type': 'application/json' }, body: body && JSON.stringify(body) }); assert(r.ok, `${path} ${r.status}`); return r.status === 204 ? null : r.json()
}
try {
  const open = async (user: string) => { const p = await (await b.newContext()).newPage(); await p.goto('http://localhost:8080'); await p.getByRole('link', { name: /Sign in/ }).click(); await p.locator('#username').fill(user); await p.locator('#password').fill('local-only'); await p.locator('#kc-login').click(); await p.getByText('No machine assigned').waitFor(); return p }
  const d = await open('derek'); await d.getByRole('button', { name: 'Add machine' }).waitFor(); console.log('ok  sign-in with PKCE, state and nonce; initial admin recognized')
  const a = await open('alex'); await a.getByText('Ask Derek').waitFor(); console.log('ok  second identity has no machines and no admin controls')
  const [m] = await w.hub.db.rows(`insert into machines(name,fingerprint,credential_hash) values ('kc-test','x','x') returning id`); await w.hub.db.rows('insert into group_grants values ($1,$2)', ['agents-operators', m.id])
  const seen = () => a.evaluate(async () => (await (await fetch('/api/state')).json()).machines.length); assert.equal(await seen(), 1); console.log('ok  group claim maps to machine access')
  const g: any = (await kcAdmin('GET', '/groups?search=agents-operators') as any)[0], alex = '22222222-2222-4222-8222-222222222222'
  await kcAdmin('DELETE', `/users/${alex}/groups/${g.id}`); await until('group removal', async () => (await seen()) === 0, 15_000); console.log('ok  group removal reaches an open session through fresh claims')
  await kcAdmin('PUT', `/users/${alex}/groups/${g.id}`)
  await kcAdmin('POST', `/users/${alex}/logout`); await a.getByText('Sign in to Sessions').waitFor({ timeout: 15_000 }); console.log('ok  ending the Keycloak session signs out the open page')
  await d.getByRole('button', { name: /Derek Test/ }).click(); await d.getByRole('button', { name: 'Sign out' }).click(); await d.waitForURL(/realms\/sessions/); console.log('ok  sign-out continues to the Keycloak end-session page')
} finally { await b.close(); await w.close() }
process.exit(0)
