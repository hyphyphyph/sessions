// Sessions in boxes: what happens in and to one of them. The tests run at the same time, each with boxes of its own.
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { boxOf } from '../packages/protocol/index.ts'
import { runProcesses } from '../packages/daemon/env.ts'
import { readInside } from '../packages/daemon/files.ts'
import { serveTools } from '../packages/daemon/tools.ts'
import { until } from './fixture.ts'
import { able, IMAGE, inspect, Machine, podman, sleeping, PNG, REPOS, SOCKET } from './machine.ts'
const id = () => crypto.randomUUID()

test('a file of a box is never read through a link that leads out', () => {
  const d = mkdtempSync(join(tmpdir(), 'sessions-in-'))
  try {
    mkdirSync(join(d, 'home/a'), { recursive: true }); writeFileSync(join(d, 'home/a/x'), 'yes'); writeFileSync(join(d, 'secret'), 'no'); symlinkSync('a/x', join(d, 'home/in')); symlinkSync('../secret', join(d, 'home/out')); symlinkSync('..', join(d, 'home/up')); execFileSync('mkfifo', [join(d, 'home/pipe')])
    const get = (p: string, max = 100) => readInside(join(d, 'home'), p, max)?.toString() ?? null
    expect([get('a/x'), get('in'), get('out'), get('up/secret'), get('../secret'), get('/etc/passwd', 1e6), get('a'), get('pipe'), get('a/x', 2)]).toEqual(['yes', 'yes', null, null, null, null, null, null, null])
  } finally { rmSync(d, { recursive: true, force: true }) }
})

describe.skipIf(!able)('boxes', { concurrent: true }, () => {
  let m: Machine
  beforeAll(async () => { m = await new Machine().init() }, 300_000)
  afterAll(() => m?.close())

  test('the first turn clones, sets up and works in the box', async () => {
    expect(m.inv!.boxes!.ready).toBe(true)
    const t = id(), spec = { repos: REPOS, setup: 'echo hi > made.txt; pwd; git config user.name; git config user.email' }
    const a = await m.turn(t, '!run pwd; id -u; ls; cat made.txt; env\n!env\n!write one/new.txt hello\n!tool list_subsessions', { spec, tools: true })
    expect(a.end).toMatchObject({ status: 'completed' }); expect(a.notices).toEqual([])
    expect(a.steps.slice(0, 4).sort()).toEqual([`Clone: ${REPOS[0]}`, `Clone: ${REPOS[1]}`, `Clone: ${REPOS[2]}`, `Setup: ${spec.setup}`]); expect(a.ran[3]).toBe('/home/agent\nDerek "D" McTavish\nderek@example.invalid')
    const out = a.ran.find((x) => x.includes('PATH='))!; expect(out).toMatch(new RegExp(`^/home/agent\n${process.getuid!()}\nAGENTS.md\nCLAUDE.md\nmade.txt\none\none-2\ntwo\nhi\n`)); expect(out).toContain('CLAUDE_CONFIG_DIR=/jibjarb/logins/personal'); expect(out).toContain('HOME=/home/agent\n'); expect(out).not.toMatch(/sk-ant|ANTHROPIC/)
    expect(a.text).toContain('`/jibjarb/logins/personal` keys:none'); expect(a.text).toContain('Tool: none')
    expect(readFileSync(join(m.home(t), 'one/new.txt'), 'utf8')).toBe('hello\n'); expect(readFileSync(join(m.home(t), 'CLAUDE.md'), 'utf8')).toContain('`one-2`: https://git.test/b/one'); for (const d of ['home', 'talk', '']) expect(statSync(join(m.data, 'boxes', t, d)).mode & 0o777).toBe(0o700)
    // Once only, and in the same container.
    const c = inspect(t, '{{.Id}}'), b = await m.turn(t, '!run cat /proc/self/status | grep -E "CapEff|NoNewPrivs"; touch /jibjarb/in/x /jibjarb/in/gitconfig 2>&1; ls /jibjarb', { spec, nativeId: a.end.nativeId! }); expect(b.steps).toHaveLength(1); expect(b.text).toContain('turn 2'); expect(b.ran[0]).toMatch(/CapEff:\t0+\nNoNewPrivs:\t1\n[^]*Read-only[^]*Read-only[^]*\nin\nlogins\ntalk\n$/); expect(inspect(t, '{{.Id}}')).toBe(c); expect(inspect(t, '{{gt .HostConfig.Memory 0}} {{.HostConfig.PidsLimit}}')).toBe('true 4096')
    expect(podman('inspect', `jibjarb-${t}`, '--format', '{{range .Mounts}}{{.Source}}\n{{end}}').split('\n').filter((s) => s === m.data || s === join(m.dir, 'config') || s === m.dir || s.includes('.sock'))).toEqual([])
    // What has changed, over all repositories.
    writeFileSync(join(m.home(t), 'two/README.md'), '# two\nmore\n'); writeFileSync(join(m.home(t), 'two/.env'), 'A=1\n')
    const d = await m.call('checkout.diff', { checkoutId: boxOf(t) }); expect(d.files.map((f) => [f.path, f.additions, f.deletions])).toEqual([['one/new.txt', 1, 0], ['two/.env', 0, 0], ['two/README.md', 1, 0]]); expect(d.files[1]!.diff).toMatch(/credential/); expect(d).toMatchObject({ truncated: false, branch: null, head: null })
    expect((await m.call('files.search', { checkoutId: boxOf(t), query: 'x.c' })).files).toEqual(['one/src/x.c', 'two/src/x.c', 'one-2/src/x.c'])
    expect(execFileSync('git', ['-C', join(m.home(t), 'one'), 'status', '--porcelain'], { env: { PATH: process.env.PATH! } }).toString()).toBe('?? new.txt\n') // looking has not changed anything
    await until('state', () => m.box(t)?.repos.find((r) => r.path === 'one')?.changed === 1); expect(m.box(t)).toMatchObject({ running: true, ports: [] }); expect(m.box(t)!.repos.map((r) => [r.path, r.branch, r.ahead])).toEqual([['one', 'main', 0], ['one-2', 'main', 0], ['two', 'main', 0]])
  }, 180_000)

  test('what cannot be cloned or set up is told, tried again, and the agent still starts', async () => {
    const t = id(), a = await m.turn(t, '!say here', { spec: { repos: [REPOS[0]!, 'https://git.test/missing.git'], setup: 'echo no; exit 3' } })
    expect(a.end).toMatchObject({ status: 'completed' }); expect(a.text).toContain('here'); expect(a.notices).toEqual([expect.stringContaining('https://git.test/missing.git could not be cloned')]); expect(a.steps).toHaveLength(2)
    const b = await m.turn(t, '!say again', { spec: { repos: [REPOS[0]!], setup: 'echo no; exit 3' } }); expect(b.steps).toEqual(['Setup: echo no; exit 3']); expect(b.notices).toEqual([expect.stringContaining('exit code 3')]); expect((await m.turn(t, '!say x', { spec: { repos: [REPOS[0]!], setup: 'exit 3' } })).steps).toEqual([])
  }, 120_000)

  test('files and images go both ways, and links lead nowhere', async () => {
    const t = id(), a = await m.turn(t, `!run cat /jibjarb/in/files/note.txt; echo ${PNG} | base64 -d > a.png; cp a.png /tmp/b.png; ln -s /etc/hostname l.png; ln -s ${m.dir}/host.png h.png; ln -s ../../../../host.png r.png\n!shot a.png\n!md ![a](a.png) ![b](/tmp/b.png) ![l](l.png) ![h](h.png) ![r](r.png) ![e](/home/agent/../../etc/x.png)`, { files: [{ name: 'note.txt', data: Buffer.from('from the user').toString('base64') }] })
    writeFileSync(join(m.dir, 'host.png'), Buffer.from(PNG, 'base64')); expect(a.ran[0]).toBe('from the user'); expect(a.text).toContain('- /jibjarb/in/files/note.txt'); expect(m.of(a.run, 'image').map((i) => i.src ?? null)).toEqual([null, 'a.png', '/tmp/b.png'])
    const b = await m.turn(t, '!md ![h](h.png) ![r](r.png)'); expect(m.of(b.run, 'image')).toEqual([])
  }, 120_000)

  test('the socket of the tools can be reached from a box', async () => {
    const t = id(); await m.turn(t, '!say x'); const s = (await serveTools(async (tool, input) => `${tool} ${input.a}`, { dir: join(m.data, 'boxes', t, 'in'), seen: '/jibjarb/in' }))!
    try { const p = spawn('podman', ['--url', 'unix://' + SOCKET, 'exec', '-i', `jibjarb-${t}`, s.tools.command, ...s.tools.args], { stdio: ['pipe', 'pipe', 'ignore'] }); let out = ''; p.stdout.on('data', (d) => out += d); p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'hey', arguments: { a: 7 } } }) + '\n'); await until('answer', () => out.includes('hey 7')); p.stdin.end(); p.kill() } finally { s.close() }
  }, 120_000)

  test('Stop ends everything in the box, also what has detached itself', async () => {
    const t = id(), run = await m.start(t, '!run (setsid sleep 300 &); trap "" TERM; sleep 300'); await sleeping(run, 2)
    await m.cancel(run); expect((await m.end(run)).status).toBe('cancelled'); expect(runProcesses(run)).toEqual([]); expect(podman('exec', `jibjarb-${t}`, 'sh', '-c', 'cat /proc/[0-9]*/comm').split('\n').filter((x) => x === 'sleep')).toHaveLength(1) // its own
    // One that ends normally leaves nothing either.
    const b = await m.turn(t, '!run (setsid sleep 300 &) ; echo done'); expect(b.ran).toEqual(['done\n']); expect(b.end).toMatchObject({ status: 'completed' }); expect(runProcesses(b.run)).toEqual([])
    // While the box is being set up.
    const u = id(), slow = await m.start(u, '!say never', { spec: { setup: 'sleep 200' } }); await sleeping(slow); await m.cancel(slow); expect((await m.end(slow)).status).toBe('cancelled'); expect(m.of(slow, 'text')).toEqual([]); expect(runProcesses(slow)).toEqual([])
  }, 180_000)

  test('another login goes on with the conversation, and no box sees the one of another', async () => {
    const t = id(), u = id(), a = await m.turn(t, '!say one'), n = a.end.nativeId!, carry = (to: string, copy: boolean) => m.call('handoff.carry', { from: 'personal', to, nativeId: n, copy })
    expect(await carry('work', false)).toEqual({ possible: true }); expect(await carry('codex', false)).toEqual({ possible: false }); await carry('work', true); expect(readdirSync(join(m.dir, 'logins/work/projects'))).toEqual([]) // nothing was copied
    const b = await m.turn(t, '!run ls /jibjarb/logins/*/projects/*', { nativeId: n, profileId: 'work' }); expect(b.text).toContain('(work), turn 2. Carried over.'); expect(b.ran[0]!.split(n)).toHaveLength(3)
    expect((await m.turn(u, '!say x', { nativeId: n })).end.error).toMatch(/No conversation/); const x = await m.turn(u, '!run ls /jibjarb/logins; find /jibjarb -name "*.jsonl"', { profileId: 'codex', spec: { logins: ['codex'] } }); expect(x.ran[0]).toMatch(/^codex\n/); expect(x.ran[0]).not.toContain(n)
    await expect(m.start(u, 'x', { profileId: 'work', spec: { logins: ['codex'] } })).rejects.toThrow('does not allow work')
    // Settings that could run commands on the machine cannot be changed from a box. The rest of the login can.
    const c = await m.turn(t, '!run exec 2>&1; cd /jibjarb/logins/personal; echo x > settings.json; mv settings.json y; echo k > .credentials.tmp && mv .credentials.tmp .credentials.test && ls -A'); expect(c.ran[0]).toMatch(/Read-only[^]*busy[^]*\.credentials\.test/); expect(readFileSync(join(m.dir, 'logins/personal/settings.json'), 'utf8')).toBe('{}\n'); expect(existsSync(join(m.dir, 'logins/personal/.credentials.test'))).toBe(true)
  }, 180_000)

  test('a container is replaced when it is made of something else or gone, and the home stays', async () => {
    const t = id(); await m.turn(t, '!write keep.txt x'); const one = inspect(t, '{{.Id}}'); podman('stop', '-t', '0', `jibjarb-${t}`); expect((await m.turn(t, '!run cat keep.txt')).ran).toEqual(['x\n']); expect(inspect(t, '{{.Id}}')).toBe(one)
    await m.turn(t, '!say x', { spec: { key: 'box:p2' } }); expect(inspect(t, '{{.Id}}')).toBe(one); await m.turn(t, '!say x', { spec: { logins: ['personal'] } }); const two = inspect(t, '{{.Id}}'); expect(two).not.toBe(one); podman('rm', '-f', '-t', '0', `jibjarb-${t}`)
    expect((await m.call('checkout.diff', { checkoutId: boxOf(t) })).files).toEqual([]); podman('rm', '-f', '-t', '0', `jibjarb-${t}`); expect((await m.turn(t, '!run cat keep.txt')).ran).toEqual(['x\n'])
  }, 120_000)

  test('keys are made once and private', async () => {
    const a = (await m.call('box.key', { key: 'box:p9' })).publicKey; expect(a).toMatch(/^ssh-ed25519 \S+ jibjarb$/); expect((await m.call('box.key', { key: 'box:p9' })).publicKey).toBe(a); expect((await Promise.all([1, 2, 3].map(() => m.call('box.key', { key: 'k2' })))).every((x, _i, l) => x.publicKey === l[0]!.publicKey)).toBe(true)
    expect(statSync(join(m.data, 'keys/box:p9')).mode & 0o777).toBe(0o600); expect(statSync(join(m.data, 'keys')).mode & 0o777).toBe(0o700); expect(readdirSync(join(m.data, 'keys')).filter((f) => f.startsWith('.'))).toEqual([])
    for (const key of ['..', '.x']) await expect(m.call('box.key', { key })).rejects.toThrow(); await expect(m.call('box.delete', { thread: '..', force: true })).rejects.toThrow(); expect(existsSync(join(m.data, 'daemon.db'))).toBe(true)
  })

  test('deleting tells what would be lost, and then leaves nothing', async () => {
    const t = id(), at = (r: string) => `cd ~/${r} && git -c commit.gpgsign=false`, spec = { repos: REPOS }; await m.turn(t, `!run ${at('one')} commit -q --allow-empty -m local\n!run echo x > ~/two/x; ${at('one-2')} worktree add -q .trees/w -b w && echo y > ~/one-2/.trees/w/y\n!write notes.md x`, { spec })
    const del = (force: boolean, thread = t) => m.call('box.delete', { thread, force }); expect(await del(false)).toEqual({ gone: false, repos: [{ path: 'one', branch: 'main', changed: 0, ahead: 1 }, { path: 'one-2', branch: 'main', changed: 1, ahead: 0 }, { path: 'one-2/.trees/w', branch: 'w', changed: 1, ahead: 0 }, { path: 'two', branch: 'main', changed: 1, ahead: 0 }, { path: '.', branch: null, changed: 1, ahead: 0 }] })
    const run = await m.start(t, '!sleep 60000', { spec }); await expect(del(true)).rejects.toThrow('still running'); await m.cancel(run); await m.end(run)
    // Pushed and committed, nothing is lost. Stopped, it is started for the question.
    await m.turn(t, `!run ${at('one')} push -q; rm ~/two/x ~/notes.md; ${at('one-2')} worktree remove --force .trees/w; mkdir -p ~/.cache/ro/x; chmod 500 ~/.cache/ro`, { spec }); await m.call('box.stop', { thread: t }); expect(m.box(t)?.running).toBe(false)
    podman('run', '--rm', '--label', `jibjarb.data=${m.data}`, '--userns', 'keep-id', '--user', '0:0', '-v', `${m.home(t)}:/h`, IMAGE, 'sh', '-c', 'mkdir -m 700 /h/.cache/other; touch /h/.cache/other/f; chown -R 33:33 /h/.cache/other'); expect(() => readdirSync(join(m.home(t), '.cache/other'))).toThrow()
    expect(await del(false)).toEqual({ gone: true, repos: [] }); expect(existsSync(join(m.data, 'boxes', t))).toBe(false); expect(podman('ps', '-aq', '--filter', `name=jibjarb-${t}`)).toBe(''); await until('gone from the list', () => !m.box(t)); expect(await del(false)).toEqual({ gone: true, repos: [] })
  }, 240_000)
})
