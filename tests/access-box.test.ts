// How Git in a box reaches private repositories: the SSH agent and the tokens of a turn, with a real SSH server and a small stand-in for GitHub.
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { execFile, execFileSync, spawn } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:https'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { address, hostOf, repoName, rewrites } from '../packages/daemon/access.ts'
import { readKey, readKeyFile, SshAgent } from '../packages/daemon/ssh-agent.ts'
import { freePort, git, sleep, until } from './fixture.ts'
import { able, gitServer, inspect, Machine, podman, REPOS, sleeping } from './machine.ts'
const id = () => crypto.randomUUID()
/** A key as the hub has it, with the line for a server and everything that would give it away. */
function newKey() {
  const k = generateKeyPairSync('ed25519').privateKey, der = k.export({ format: 'der', type: 'pkcs8' }), key = der.toString('base64'), pub = readKey('x', key)!.blob.toString('base64')
  return { key, line: `ssh-ed25519 ${pub}`, secrets: [der.subarray(16), ...[der, der.subarray(16)].flatMap((b) => [b.toString('base64').slice(0, 64).replace(/=+$/, ''), b.toString('hex')]), (k.export({ format: 'jwk' }) as { d: string }).d].map((s) => typeof s === 'string' ? Buffer.from(s) : s) }
}
const all = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? all(join(dir, e.name)) : e.isFile() ? [join(dir, e.name)] : [])
/** Files that hold one of these. */
const holding = (dir: string, secrets: (Buffer | string)[]) => all(dir).filter((f) => { let b: Buffer; try { b = readFileSync(f) } catch { return false /* just renamed or deleted */ } return secrets.some((s) => b.includes(s)) })
/** What the environment or the arguments of any process of ours tell. */
const told = (secrets: (Buffer | string)[]) => readdirSync('/proc').filter((d) => /^\d+$/.test(d)).filter((d) => ['environ', 'cmdline'].some((f) => { try { const b = readFileSync(`/proc/${d}/${f}`); return secrets.some((s) => b.includes(s)) } catch { return false } }))

test('only what is exactly owner/name becomes a path', () => {
  expect(['Acme/One', 'acme/.github', 'a_b/c.d-e', 'a/one.github.io'].map(repoName)).toEqual(['acme/one', 'acme/.github', 'a_b/c.d-e', 'a/one.github.io'])
  for (const s of ['', 'a', 'a/', '/a', 'a/..', 'a/.', '../a', '.a/b', 'a/b/c', 'a/b.git', 'a/b\n', 'a\0/b', 'a/b"', 'a/b c', '-a/b', 'a/' + 'x'.repeat(101)]) expect(repoName(s), JSON.stringify(s)).toBe(null)
  expect(address('git@github.com:Acme/One.git')).toMatchObject({ host: 'github.com', start: 'git@github.com:', path: 'Acme/One', repo: 'acme/one', ssh: true, dot: true }); expect(address('ssh://git@ssh.github.com:443/a/b')).toMatchObject({ host: 'github.com', repo: 'a/b', dot: false }); expect(address('https://git.corp:8443/a/b/')).toMatchObject({ host: 'git.corp:8443', ssh: false }); expect(address('ssh://git@h/home/git/a.git')).toBe(null)
  expect(hostOf([], ['a/b'])).toBe('github.com'); expect(hostOf(['https://gitlab.com/a/b', 'git@github.com:A/b.git'], ['a/b'])).toBe('github.com'); expect(hostOf(['https://git.corp/a/b', 'https://x.test/a/b', 'git@git.corp:a/c'], ['a/b', 'a/c'])).toBe('git.corp'); expect(hostOf(['https://git.corp/a/b', 'https://x.test/a/b'], ['a/b'])).toBe(null)
})
test('only the SSH addresses of these repositories are sent to https', () => {
  const d = mkdtempSync(join(tmpdir(), 'sessions-ins-'))
  try {
    const f = join(d, 'c'), to = (u: string) => execFileSync('git', ['ls-remote', '--get-url', u], { cwd: d, env: { PATH: process.env.PATH!, GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_GLOBAL: f } }).toString().trim()
    writeFileSync(f, rewrites('github.com', ['git@github.com:Acme/Acme', 'git@github.com:acme/two.git'], ['acme/acme', 'acme/two', 'acme/acme-x']))
    for (const [a, b] of [['git@github.com:Acme/Acme', 'https://github.com/Acme/Acme'], ['git@github.com:acme/acme.git', 'https://github.com/acme/acme.git'], ['ssh://git@github.com/Acme/Acme.git', 'https://github.com/Acme/Acme.git'], ['ssh://git@ssh.github.com:443/acme/two.git', 'https://github.com/acme/two.git'], ['git@github.com:acme/acme-x.git', 'https://github.com/acme/acme-x.git']]) expect(to(a!)).toBe(b)
    for (const u of ['git@github.com:Acme/Acme-more', 'git@github.com:Acme/Acme2.git', 'git@github.com:acme/acme.github.io.git', 'git@github.com:acme/two-b.git', 'git@gitlab.com:acme/two.git', 'https://github.com/acme/other']) expect(to(u)).toBe(u)
  } finally { rmSync(d, { recursive: true, force: true }) }
})

describe('the SSH agent', () => {
  const d = join(tmpdir(), 'sessions-agent-' + id()), a = new SshAgent(), one = newKey(), two = newKey(), sock = join(d, 's'), old = join(d, 'old')
  // Never synchronous: the agent is in this process.
  const ssh = (cmd: string, args: string[], input = '', cwd = d, at = sock) => new Promise<{ code: unknown; out: string; err: string }>((ok) => { const p = execFile(cmd, args, { cwd, timeout: 8000, env: { PATH: process.env.PATH!, HOME: d, SSH_AUTH_SOCK: at } }, (e, out, err) => ok({ code: e ? e.code ?? 'killed' : 0, out, err })); p.stdin!.on('error', () => {}); p.stdin!.end(input) })
  const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b }, str = (b: Buffer) => Buffer.concat([u32(b.length), b])
  /** What comes back, until the agent hangs up or has said so many bytes. */
  const raw = (bytes: Buffer[], want: number, pause = 0) => new Promise<Buffer>((ok) => { let got = Buffer.alloc(0); const s = connect(sock, async () => { for (const b of bytes) { s.write(b); if (pause) await sleep(pause) } }); s.on('data', (x) => { got = Buffer.concat([got, x as Buffer]); if (got.length >= want) s.destroy() }); s.on('error', () => {}); s.on('close', () => ok(got)) })
  beforeAll(async () => { mkdirSync(d, { mode: 0o700 }); execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'x', '-f', old]); await a.listen(d, 's'); a.use([readKey('first', one.key), readKey('again', one.key), readKeyFile('old', readFileSync(old, 'utf8')), readKey('bad', 'AAAA'), readKey('ec', generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'der', type: 'pkcs8' }))]) })
  afterAll(async () => { await a.close(); expect(existsSync(sock)).toBe(false); rmSync(d, { recursive: true, force: true }) })

  test('lists its keys in order and signs with them only', async () => {
    const line = readFileSync(old + '.pub', 'utf8').split(' ').slice(0, 2).join(' '); expect((await ssh('ssh-add', ['-L'])).out).toBe(`${one.line} first\n${line} old\n`); expect(statSync(sock).mode & 0o777).toBe(0o600)
    for (const [l, good] of [[one.line, true], [line, true], [two.line, false]] as const) { const f = join(d, 'k.pub'); writeFileSync(f, l + '\n'); const r = await ssh('ssh-keygen', ['-Y', 'sign', '-f', f, '-n', 'test'], 'hello'); expect(r.code === 0, r.err).toBe(good); if (!good) continue; writeFileSync(join(d, 'sig'), r.out); writeFileSync(join(d, 'who'), 'me ' + l + '\n'); expect((await ssh('ssh-keygen', ['-Y', 'verify', '-f', join(d, 'who'), '-I', 'me', '-n', 'test', '-s', join(d, 'sig')], 'hello')).out).toContain('Good') }
  })
  test('refuses to take, delete or lock keys', async () => { for (const [c, ...x] of [['ssh-add', old], ['ssh-add', '-D'], ['ssh-add', '-d', old]]) expect((await ssh(c!, x)).code).toBe(1); expect((await ssh('ssh-add', ['-L'])).out.split('\n')).toHaveLength(3) })
  test('survives garbage, pieces and crowds', async () => {
    const fail = Buffer.concat([u32(1), Buffer.from([5])]), ask = Buffer.concat([u32(1), Buffer.from([11])])
    expect(await raw([Buffer.concat([u32(1), Buffer.from([13])])], 5)).toEqual(fail); expect(await raw([Buffer.concat([u32(5), Buffer.from([13]), u32(0xffffffff)])], 5)).toEqual(fail); expect(await raw([Buffer.concat([u32(3), Buffer.from([255, 1, 2])])], 5)).toEqual(fail)
    for (const b of [u32(0), u32(0xffffffff), u32(256 * 1024 + 1), Buffer.from('GET / HTTP/1.1\r\n\r\n')]) expect((await raw([b], 1)).length).toBe(0)
    expect((await raw([...ask].map((x) => Buffer.from([x])), 9, 5))[4]).toBe(12) // byte by byte
    const sign = str(Buffer.concat([Buffer.from([13]), str(readKey('', one.key)!.blob), str(Buffer.alloc(200_000)), u32(0)])); expect((await raw(Array(20).fill(sign), 20 * 92)).length).toBe(20 * 92)
    const many = Array.from({ length: 100 }, () => connect(sock)); let shut = 0; for (const s of many) { s.on('error', () => {}); s.on('close', () => shut++); s.resume() } await until('crowd cut', () => shut >= 36); for (const s of many) s.destroy(); await until('room', async () => (await ssh('ssh-add', ['-L'])).code === 0)
  })
  test('a long path works too, and closing removes only its own socket', async () => {
    const far = join(d, 'x'.repeat(90)); mkdirSync(far); const b = new SshAgent(); await b.listen(far, 's'); b.use([readKey('far', two.key)]); expect((await ssh('ssh-add', ['-L'], '', far, 's')).out).toBe(`${two.line} far\n`)
    await b.close(); expect(existsSync(join(far, 's'))).toBe(false); expect(existsSync(sock)).toBe(true)
  })
})

/** Git over https for repositories below `dir`. Each needs a token that is in `tokens` for it. */
async function fakeGitHub(dir: string) {
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=test', '-days', '2', '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem')], { stdio: 'ignore' })
  const tokens = new Map<string, string>(), used: string[] = [], port = await freePort()
  const srv = createServer({ key: readFileSync(join(dir, 'key.pem')), cert: readFileSync(join(dir, 'cert.pem')) }, (q, s) => {
    const u = new URL(q.url!, 'https://x'), repo = u.pathname.slice(1).toLowerCase().split('/').slice(0, 2).join('/').replace(/\.git$/, ''), [user, pass] = Buffer.from((q.headers.authorization ?? '').replace('Basic ', ''), 'base64').toString().split(':')
    if (user !== 'x-access-token' || !pass || tokens.get(pass) !== repo) return void s.writeHead(401, { 'www-authenticate': 'Basic realm="x"' }).end()
    used.push(pass); const p = spawn('git', ['http-backend'], { env: { PATH: process.env.PATH!, GIT_CONFIG_NOSYSTEM: '1', HOME: dir, GIT_PROJECT_ROOT: dir, GIT_HTTP_EXPORT_ALL: '1', PATH_INFO: `/${repo}.git/${u.pathname.split('/').slice(3).join('/')}`, QUERY_STRING: u.search.slice(1), REQUEST_METHOD: q.method!, CONTENT_TYPE: q.headers['content-type'] ?? '', HTTP_CONTENT_ENCODING: String(q.headers['content-encoding'] ?? ''), GIT_PROTOCOL: String(q.headers['git-protocol'] ?? ''), REMOTE_USER: 'x' } }), out: Buffer[] = []
    q.pipe(p.stdin); p.stdin.on('error', () => {}); p.stdout.on('data', (d) => out.push(d)); p.on('close', () => { const b = Buffer.concat(out), i = b.indexOf('\r\n\r\n'), h = Object.fromEntries(b.subarray(0, i).toString().split('\r\n').map((l) => l.split(': ') as [string, string])); s.writeHead(Number.parseInt(h.Status ?? '200'), h).end(b.subarray(i + 4)) })
  })
  await new Promise<void>((r) => srv.listen(port, '0.0.0.0', r))
  return { host: `host.containers.internal:${port}`, tokens, used, close: () => { srv.closeAllConnections(); srv.close() }, repo(name: string) { const w = mkdtempSync(join(dir, 'w-')); git(w, 'init', '-q', '-b', 'main'); writeFileSync(join(w, 'readme.txt'), 'SECRET-HARBOUR\n'); git(w, 'add', '.'); git(w, 'commit', '-qm', 'first'); mkdirSync(join(dir, name, '..'), { recursive: true }); git(dir, 'clone', '-q', '--bare', w, `${name}.git`) } }
}

describe.skipIf(!able)('a box', { concurrent: true }, () => {
  let m: Machine, hub: Awaited<ReturnType<typeof fakeGitHub>>, dir: string; const answers = new Map<string, Machine['access']>()
  // Each test has a project of its own, and the hub finds its answer by the session.
  const starts = new Map<string, string>(), answer = (t: string, f: Machine['access']) => answers.set(t, f)
  const start = async (t: string, prompt: string, o: Parameters<Machine['start']>[2] = {}) => { waiting = waiting.then(async () => { now = t; run = await m.start(t, prompt, o); starts.set(run, t) }); let run = ''; await waiting; return run }
  let waiting: Promise<void> = Promise.resolve(), now = ''
  const turn = async (t: string, prompt: string, o: Parameters<Machine['start']>[2] = {}) => { const run = await start(t, prompt, o), end = await m.end(run, 40_000); if (end.status === 'failed') throw new Error(`the turn failed: ${end.error} ${JSON.stringify(m.events.get(run)).slice(0, 4000)} ${m.log.slice(-2000)}`); return { end, run, ran: m.of(run, 'tool_finished').map((b) => b.output ?? ''), notices: m.of(run, 'notice') } }
  const inFolder = (t: string) => readdirSync(join(m.data, 'boxes', t, 'in')).sort(), EMPTY = ['access.gitconfig', 'credential', 'files', 'gitconfig', 'scratch']
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'sessions-hub-')); hub = await fakeGitHub(dir); for (const r of ['acme/one', 'acme/two']) hub.repo(r)
    m = new Machine(); Object.assign(m.env, { SESSIONS_ACCESS_WAIT_MS: '10000', SESSIONS_ACCESS_EARLY_MS: '5000' }); m.access = (run) => answers.get(starts.get(run) ?? now)?.(run) ?? { keys: [], github: [], notes: [] }; await m.init()
  }, 300_000)
  afterAll(async () => { await m?.close(); hub?.close(); rmSync(dir, { recursive: true, force: true }) })

  test('clones, commits and pushes over SSH with a key that it never sees', async () => {
    const k = newKey(), other = newKey(), s = await gitServer(m, [k.line]), t = id(), spec = { repos: [s.url], setup: 'cat boat/README.md' }; answer(t, () => ({ keys: [{ name: 'harbour', key: k.key }], github: [], notes: [] }))
    const look = 'ls /jibjarb; ls -a /jibjarb/in; cat /proc/*/environ /proc/*/cmdline 2>/dev/null | tr "\\0" "\\n" | sort -u; cat /proc/mounts'
    const a = await turn(t, `!run ssh-add -L\n!run cd boat && echo x > new && git add new && git commit -qm "from the box" && git push -q 2>&1 && git status -sb\n!run echo '${other.line}' > k.pub; echo x | ssh-keygen -Y sign -f k.pub -n test 2>&1\n!run ${look}\n!run ssh-add -D 2>&1; ssh-add -L`, { spec })
    expect(a.end.status).toBe('completed'); expect(a.notices).toEqual([]); expect(a.ran[1]).toBe('# two'); expect(a.ran[2]).toBe(`${k.line} harbour\n`); expect(a.ran[3]).toContain('## main...origin/main\n'); expect(s.git('log', '-1', '--format=%s')).toBe('from the box')
    expect(a.ran[4]).toMatch(/No private key found/); expect(a.ran[4]).not.toContain('BEGIN SSH SIGNATURE'); expect(a.ran[5]).toMatch(/^in\nlogins\ntalk\n/); expect(a.ran[5]).toContain('SSH_AUTH_SOCK=/jibjarb/in/agent'); expect(k.secrets.some((x) => a.ran[5]!.includes(x.toString()))).toBe(false); expect(a.ran[6]).toContain(k.line)
    expect(holding(m.dir, k.secrets)).toEqual([]); expect(inFolder(t)).toEqual(EMPTY)
    // While it runs: not in the box, its home, the journal, a log, or the arguments and environment of any process.
    const run = await start(t, '!run sleep 300', { spec }); await sleeping(run); expect(inFolder(t)).toContain('agent'); expect(holding(m.dir, k.secrets)).toEqual([]); expect(told(k.secrets)).toEqual([]); expect(JSON.stringify(await until('its events', () => m.events.get(run)))).not.toContain(k.key); await m.cancel(run); await m.end(run); expect(inFolder(t)).toEqual(EMPTY)
    // Another key does not get in, and it is said what to do.
    const u = id(); answer(u, () => ({ keys: [{ name: 'x', key: other.key }], github: [], notes: [] })); const b = await turn(u, '!say x', { spec: { repos: [s.url] } }); expect(b.end.status).toBe('completed'); expect(b.ran[0]).toMatch(/Permission denied/); expect(b.notices.map((n) => n.recovery)).toEqual([expect.stringMatching(/connect GitHub.*SSH key/)])
  }, 240_000)

  test('a key that this machine made before is still offered, after the others and without a hub that knows more', async () => {
    const key = 'box:' + id(), line = (await m.call('box.key', { key })).publicKey.split(' ').slice(0, 2).join(' '), s = await gitServer(m, [line]), k = newKey(), t = id(); answer(t, () => ({ keys: [{ name: 'new', key: k.key }], github: [], notes: [] }))
    const a = await turn(t, '!run ssh-add -L; ls boat', { spec: { repos: [s.url], key } }); expect(a.ran[1]).toBe(`${k.line} new\n${line} jibjarb\nREADME.md\nsrc\n`)
    const u = id(); answer(u, () => 'No such session.'); const b = await turn(u, '!run ls boat', { spec: { repos: [s.url], key } }); expect(b.ran[1]).toBe('README.md\nsrc\n'); expect(b.notices.map((n) => n.message)).toEqual([expect.stringContaining('could not give this box access')])
    const v = id(), none = 'box:' + id(); await turn(v, '!say x', { spec: { key: none } }); expect(existsSync(join(m.data, 'keys', none))).toBe(false)
  }, 180_000)

  test('tokens: clone, push, `gh`, other spellings, and one that is replaced while the turn runs', async () => {
    const t = id(), [one, two, three] = ['ghs_' + 'a'.repeat(36), 'ghs_' + 'b'.repeat(36), 'ghs_' + 'c'.repeat(36)], https = `https://${hub.host}`; hub.tokens.set(one, 'acme/one').set(two, 'acme/one'); let n = 0
    answer(t, () => ({ keys: [], github: [{ repos: ['acme/one', '../../x', 'acme/../y'], token: n++ ? two : one, until: Date.now() + (n > 1 ? 3_600_000 : 9000) }, { repos: ['acme/gone'], token: three, until: Date.now() + 3_600_000 }], notes: ['acme/two is not included.'] }))
    const fill = (host: string, path: string) => `printf 'protocol=https\\nhost=${host}\\npath=${path}\\n\\n' | git credential fill 2>&1 | grep -c ^password=ghs_`
    const a = await turn(t, [`!run cd One && cat readme.txt && echo x > new && git add new && git commit -qm pushed && git push -q 2>&1 && git status -sb`, `!run ${[fill(hub.host, 'Acme/ONE'), fill(hub.host, 'acme/one.git'), fill(hub.host, 'acme/one.git/info/lfs'), fill(hub.host, 'acme/two'), fill('github.com', 'acme/one'), fill(hub.host, '../acme/one'), fill(hub.host, 'acme'), fill('evil.test', 'acme/one')].join('; ')}`,
      `!run cd /tmp && git ls-remote ${https}/acme/two 2>&1; echo; git ls-remote ${https}/ACME/one.git HEAD`, `!run echo "$GH_CONFIG_DIR"; stat -c %a /jibjarb/in/github/acme/one /jibjarb/in/gh/hosts.yml; find /jibjarb/in/github -type f; tr -d '"' < /jibjarb/in/gh/hosts.yml | sed 's/ghs_[ab]*/T/'`,
      `!run touch /jibjarb/in/github/acme/one 2>&1; until grep -q ghs_b /jibjarb/in/github/acme/one; do sleep 0.2; done; grep -c ghs_b /jibjarb/in/gh/hosts.yml; git -C One fetch 2>&1 && echo fetched`].join('\n'), { spec: { repos: [`${https}/Acme/One.git`] } })
    expect(a.end.status).toBe('completed'); expect(a.notices.map((x) => x.message)).toEqual(['acme/two is not included.']); expect(a.ran[1]).toContain('SECRET-HARBOUR\n'); expect(a.ran[1]).toContain('## main...origin/main\n'); expect(git(join(dir, 'acme/one.git'), 'log', '-1', '--format=%s')).toBe('pushed')
    expect(a.ran[2]!.trim().split('\n')).toEqual(['1', '1', '1', '0', '0', '0', '0', '0']); expect(a.ran[3]).toMatch(/JibJarb has no access to acme\/two[^]*could not read Username[^]*\n[0-9a-f]{40}\tHEAD/)
    const l = a.ran[4]!.split('\n'); expect(l.slice(0, 3)).toEqual(['/jibjarb/in/gh', '600', '600']); expect(l.slice(3, 5).sort()).toEqual(['/jibjarb/in/github/acme/gone', '/jibjarb/in/github/acme/one']); expect(l.slice(5).join('\n')).toBe(`${hub.host}:\n    oauth_token: T\n    user: x-access-token\n    git_protocol: https\n`)
    expect(a.ran[5]).toMatch(/Read-only[^]*\n1\nfetched\n$/); expect(hub.used.at(-1)).toBe(two); expect(m.asked.filter((r) => r === a.run)).toHaveLength(2)
    expect(inFolder(t)).toEqual(EMPTY); expect(holding(m.dir, [one, two, three])).toEqual([]); expect(JSON.stringify(m.events.get(a.run))).not.toContain(one)
  }, 240_000)

  test('SSH addresses of repositories with a token go over https, only these', async () => {
    const t = id(), token = 'ghs_' + 'd'.repeat(36), name = hub.host.split(':')[0]; answer(t, () => ({ keys: [], github: [{ repos: ['acme/one', 'acme/three'], token, until: Date.now() + 3_600_000 }], notes: [] }))
    const a = await turn(t, `!run for u in git@github.com:Acme/Three.git ssh://git@github.com/acme/three.git git@github.com:acme/other.git git@${name}:acme/one.git; do git ls-remote --get-url $u; done; ls /jibjarb/in/gh`, { spec: { repos: ['git@github.com:Acme/Three.git'] } })
    expect(a.ran[0]).toMatch(/https:\/\/github\.com\/Acme\/Three\.git|Authentication|not found/); expect(a.ran[1]).toBe(`https://github.com/Acme/Three.git\nhttps://github.com/acme/three.git\ngit@github.com:acme/other.git\ngit@${name}:acme/one.git\nconfig.yml\nhosts.yml\n`)
  }, 120_000)

  test('a private https address without a token fails at once and says why', async () => {
    const t = id(), a = await turn(t, '!run echo "${GH_CONFIG_DIR-none}"', { spec: { repos: [`https://${hub.host}/acme/two.git`, REPOS[0]!] } }), c = m.of(a.run, 'tool_finished').find((x) => x.output?.includes('JibJarb'))!
    expect(c.output).toMatch(/JibJarb has no login for host\.containers\.internal[^]*SSH/); expect(a.notices).toHaveLength(1); expect(a.ran.at(-1)).toBe('none\n')
  }, 120_000)

  test('everything is gone after the process of a turn was killed', async () => {
    const t = id(), k = newKey(), token = 'ghs_' + 'e'.repeat(36); answer(t, () => ({ keys: [{ name: 'k', key: k.key }], github: [{ repos: ['acme/one'], token, until: Date.now() + 3_600_000 }], notes: [] }))
    const run = await start(t, '!run sleep 300'); await sleeping(run); expect(inFolder(t)).toEqual([...EMPTY, 'agent', 'gh', 'github'].sort()); expect(holding(m.dir, k.secrets)).toEqual([]); expect(told([token])).toEqual([]); expect(holding(m.dir, [token]).map((f) => f.slice(join(m.data, 'boxes', t, 'in/').length)).sort()).toEqual(['gh/hosts.yml', 'github/acme/one'])
    for (const p of readdirSync('/proc').filter((d) => /^\d+$/.test(d))) try { if (readFileSync(`/proc/${p}/environ`, 'latin1').split('\0').includes('SESSIONS_TURN=' + run)) process.kill(Number(p), 'SIGKILL') } catch { /* gone, or not ours */ }
    expect((await m.end(run)).status).toBe('interrupted'); expect(inFolder(t)).toEqual(EMPTY); expect(holding(m.dir, [token])).toEqual([]); expect((await turn(t, '!run ssh-add -L')).ran).toEqual([`${k.line} k\n`])
  }, 120_000)

  test('a container from before is made again without the key, and its home stays', async () => {
    const t = id(); await turn(t, '!write keep.txt x'); const env = inspect(t, '{{range .Config.Env}}{{.}}\n{{end}}'); expect(env).toContain('SSH_AUTH_SOCK=/jibjarb/in/agent'); podman('rm', '-f', '-t', '0', `jibjarb-${t}`)
    const key = join(m.dir, 'k-' + t); writeFileSync(key, 'x'); chmodSync(key, 0o600); podman('run', '-d', '--name', `jibjarb-${t}`, '--label', `jibjarb.data=${m.data}`, '--label', `jibjarb.thread=${t}`, '--label', 'jibjarb.spec=old', '--userns', 'keep-id', '-v', `${m.home(t)}:/home/agent`, '-v', `${key}:/jibjarb/key:ro`, '--entrypoint', 'sleep', inspectImage(), 'infinity')
    expect((await turn(t, '!run cat keep.txt; ls /jibjarb')).ran).toEqual(['x\nin\nlogins\ntalk\n'])
  }, 120_000)
  const inspectImage = () => m.env.SESSIONS_BOX_IMAGE!
})

describe.skipIf(!able)('a hub that does not answer', () => {
  let m: Machine; beforeAll(async () => { m = new Machine(); m.env.SESSIONS_ACCESS_WAIT_MS = '2500'; await m.init() }, 300_000); afterAll(() => m?.close())
  const said = (r: string) => m.of(r, 'notice').map((n) => n.message)
  test('costs a short wait and a notice, and is asked again when it is back', async () => {
    const k = newKey(), t = id(); await m.turn(t, '!say x'); m.access = () => null
    const a = await m.turn(t, '!run echo worked'); expect(a.ran).toEqual(['worked\n']); expect(said(a.run)).toEqual([expect.stringContaining('did not answer in time')])
    m.access = () => ({ keys: [{ name: 'late', key: k.key }], github: [], notes: ['Look.'] }); const run = await m.start(t, '!run until ssh-add -L | grep ssh-ed; do sleep 0.3; done'); m.away(); await sleep(4000); m.there = true
    expect((await m.end(run)).status).toBe('completed'); expect(m.of(run, 'tool_finished')[0]!.output).toBe(`${k.line} late\n`); expect(said(run).at(-1)).toBe('Look.')
  }, 180_000)
  test('no agent can ask for it with its tools', async () => {
    m.there = true; m.access = () => ({ keys: [], github: [], notes: [] }); git(m.dir, 'init', '-q'); git(m.dir, 'commit', '-q', '--allow-empty', '-m', 'x'); m.asked = []
    const a = await m.turn(id(), '!tool access {}\n!tool list_subsessions', { checkoutId: 'home', tools: true }); expect(a.text).toContain('Tool: Error: There is no such tool.'); expect(m.asked).toHaveLength(1) // the second one
  }, 120_000)
  test('an old one is not asked', async () => {
    m.knows = {}; await m.down('SIGTERM'); m.there = true; await m.up(); m.asked = []; const a = await m.turn(id(), '!say x'); expect(said(a.run)).toEqual([expect.stringContaining('This hub does not give boxes access')]); expect(m.asked).toEqual([]); expect(m.inv!.access).toBe(true)
  }, 120_000)
})
