// Connects to real GitLab, Forgejo and Gitea servers in containers: `pnpm check:forges [gitlab] [forgejo] [gitea]`. GitLab needs about 3 minutes to start and 8 GB of memory. KEEP=1 leaves the servers for the next time.
import { execFile } from 'node:child_process'
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { Db } from '../packages/hub/db.ts'
import { Forges } from '../packages/hub/forges.ts'
import { opening } from '../packages/daemon/forge-help.ts'
import { ForgeKind } from '../packages/protocol/index.ts'
import { until, world } from './fixture.ts'

const run = promisify(execFile), podman = (...a: string[]) => run('podman', ['--url', `unix://${process.env.XDG_RUNTIME_DIR}/podman/podman.sock`, ...a]).then((r) => (r.stdout + r.stderr).trim())
const IMAGES = { gitlab: 'docker.io/gitlab/gitlab-ce:latest', forgejo: 'codeberg.org/forgejo/forgejo:14', gitea: 'docker.io/gitea/gitea:latest' }, WEB = { gitlab: 31821, forgejo: 31801, gitea: 31811 }
const kinds = process.argv.slice(2).length ? process.argv.slice(2).map((k) => ForgeKind.parse(k)) : ForgeKind.options, w = await world(), db = new Db(w.cfg.DATABASE_URL); let bad = 0
async function start(kind: ForgeKind) {
  const box = 'jibjarb-check-' + kind, web = WEB[kind], ssh = web + 1, url = `http://localhost:${web}`, up = kind.toUpperCase(), gl = kind === 'gitlab'
  if (await podman('container', 'exists', box).then(() => true, () => false)) await podman('start', box); else await podman('run', '-d', '--name', box, '-p', `127.0.0.1:${web}:${gl ? web : 3000}`, '-p', `127.0.0.1:${ssh}:22`, ...(gl ? ['--shm-size', '256m', '--memory', '8g', '-e', `GITLAB_OMNIBUS_CONFIG=external_url '${url}'; gitlab_rails['gitlab_shell_ssh_port']=${ssh}; puma['worker_processes']=0; sidekiq['concurrency']=5; prometheus_monitoring['enable']=false`]
    : ['security__INSTALL_LOCK=true', `server__ROOT_URL=${url}/`, `server__SSH_PORT=${ssh}`, 'server__SSH_LISTEN_PORT=22', 'server__SSH_DOMAIN=localhost'].flatMap((x) => ['-e', `${up}__${x}`])), IMAGES[kind])
  await until(kind + ' up', async () => [200, 401].includes((await fetch(url + (gl ? '/api/v4/version' : '/api/v1/version')).catch(() => null))?.status ?? 0), gl ? 600_000 : 60_000)
  const n = randomUUID().slice(0, 8), json = { 'content-type': 'application/json' }, ok = async (r: Response) => { if (!r.ok) throw new Error(`${r.status} ${await r.text()}`); return r.json() }
  if (gl) {
    const token = (await podman('exec', box, 'gitlab-rails', 'runner', `puts 'TOKEN ' + User.find_by_username('root').personal_access_tokens.create!(name:'${n}',scopes:%w[api],expires_at:30.days.from_now).token`)).match(/TOKEN (\S+)/)![1]!
    const p = await ok(await fetch(url + '/api/v4/projects', { method: 'POST', headers: { ...json, 'private-token': token }, body: JSON.stringify({ name: 'boat-' + n, initialize_with_readme: true, default_branch: 'main' }) }))
    return { url, token, name: p.path_with_namespace as string, pulls: async () => (await ok(await fetch(`${url}/api/v4/projects/${p.id}/merge_requests`, { headers: { 'private-token': token } }))).map((m: any) => ({ title: m.title, body: m.description, to: m.target_branch })) }
  }
  await podman('exec', '-u', 'git', box, kind, 'admin', 'user', 'create', '--username', 'u' + n, '--password', 'Passw0rd!x', '--email', n + '@example.invalid', '--must-change-password=false'); const basic = { ...json, authorization: 'Basic ' + Buffer.from(`u${n}:Passw0rd!x`).toString('base64') }
  const token = (await ok(await fetch(`${url}/api/v1/users/u${n}/tokens`, { method: 'POST', headers: basic, body: JSON.stringify({ name: n, scopes: ['write:user', 'read:repository'] }) }))).sha1 as string; await ok(await fetch(url + '/api/v1/user/repos', { method: 'POST', headers: basic, body: JSON.stringify({ name: 'boat', private: true, auto_init: true, default_branch: 'main' }) }))
  return { url, token, name: `u${n}/boat`, pulls: async () => (await ok(await fetch(`${url}/api/v1/repos/u${n}/boat/pulls`, { headers: basic }))).map((p: any) => ({ title: p.title, body: p.body, to: p.base.ref })) }
}
await Promise.all(kinds.map(async (kind) => {
  const t0 = Date.now(), say = (x: string) => console.log(`${kind.padEnd(8)} ${((Date.now() - t0) / 1000).toFixed(0).padStart(4)}s  ${x}`), must = (x: unknown, what: string) => { if (!x) throw new Error(what); say('ok  ' + what) }
  try {
    const s = await start(kind), me = (await db.one('insert into users(issuer,subject,is_admin) values ($1,$1,true) returning id', [randomUUID()])).id as string, F = new Forges(w.cfg, db), dir = join(w.dir, kind); mkdirSync(dir); say('the server is ready')
    const key = (n: string) => { const k = generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'der' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } }), part = (b: Buffer) => { const l = Buffer.alloc(4); l.writeUInt32BE(b.length); return Buffer.concat([l, b]) }; writeFileSync(join(dir, n), k.privateKey, { mode: 0o600 }); return `ssh-ed25519 ${Buffer.concat([part(Buffer.from('ssh-ed25519')), part(k.publicKey.subarray(-32))]).toString('base64')} jibjarb` }
    const sh = (k: string, line: string, cwd = dir) => run('/bin/sh', ['-ec', line], { cwd, timeout: 30_000, env: { PATH: process.env.PATH, HOME: dir, GIT_SSH_COMMAND: `ssh -F none -i ${join(dir, k)} -o IdentitiesOnly=yes -o IdentityAgent=none -o BatchMode=yes -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR`, GIT_AUTHOR_NAME: 'a', GIT_AUTHOR_EMAIL: 'a@example.invalid', GIT_COMMITTER_NAME: 'a', GIT_COMMITTER_EMAIL: 'a@example.invalid' } }).then((r) => r.stdout + r.stderr)
    const one = key('one'), id = await F.connect({ id: me, isAdmin: true }, { url: s.url + '/' + s.name, token: s.token }, one), v = (await F.view(me, one))[0]!; must(v.kind === kind && v.url === s.url && v.keyed && !v.problem, `recognized as ${v.kind}, with the key added`); if (kind === 'gitlab') must(v.endsAt, 'says when the token ends')
    const r = (await F.list(me, id, 'boat')).find((r) => r.name === s.name)!; must(r?.push && r.private && v.ssh === `localhost:${WEB[kind] + 1}`, 'the repository is listed: ' + r?.url); await sh('one', `git clone -q ${r.url} w`); must(readFileSync(join(dir, 'w/README.md')), 'cloned with the key')
    const help = opening(kind, 'main'), fill = (c: string) => c.replaceAll('<title>', 'From a box').replaceAll('<description>', 'Why it is so').replaceAll('<branch>', 'fix')
    await sh('one', `git checkout -q -b fix; echo x > x; git add x; git commit -qm one; ${fill(help.open)}`, join(dir, 'w')); await until('a request', async () => (await s.pulls()).length, 20_000); const p = await s.pulls(); must(p.length === 1 && p[0].title === 'From a box' && p[0].body === 'Why it is so' && p[0].to === 'main', 'opened with: ' + help.open)
    await sh('one', `echo y > x; git commit -qam two; ${fill(help.update)}; git commit -q --amend -m three; ${fill(help.force)}`, join(dir, 'w')); must((await s.pulls()).length === 1, `changed with: ${help.update} | ${help.force}`)
    const two = key('two'); await F.rekey(me, two); must((await F.view(me, two))[0]!.keyed, 'has the new key'); await sh('two', `git ls-remote ${r.url}`); await until('the old key to end', () => sh('one', `git ls-remote ${r.url}`).then(() => false, () => true), 20_000); say('ok  the new key works, the old one does not')
    await F.disconnect(me, id); await until('the key to end', () => sh('two', `git ls-remote ${r.url}`).then(() => false, () => true), 20_000); say('ok  disconnected, and the key is gone')
  } catch (e: any) { bad++; say('FAILED ' + (e.stack ?? e) + (e.stderr ?? '')) }
  if (!process.env.KEEP) await podman('rm', '-f', '-v', 'jibjarb-check-' + kind).catch(() => {})
}))
await db.pool.end(); await w.close(); process.exit(bad ? 1 : 0)
