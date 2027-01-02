// Sessions in boxes that go on to another machine: what goes along, and what happens to what is left.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as createWeb } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sleep, until, type World } from './fixture.ts'
import { able, IMAGE, podman, REPOS } from './machine.ts'
import { pair, type Pair } from './moving.ts'

describe.skipIf(!able)('moving boxes', () => {
  let w: World, x: Pair, dir: Pair['dir'], home: Pair['home'], its: Pair['its'], down: Pair['down'], online: Pair['online'], project: Pair['project'], begin: Pair['begin'], say: Pair['say'], prep: Pair['prep'], commit: Pair['commit'], go: Pair['go'], at: Pair['at'], rows: Pair['rows']
  beforeAll(async () => { x = await pair(); ({ w, dir, home, its, down, online, project, begin, say, prep, commit, go, at, rows } = x) }, 300_000)
  beforeEach(() => { for (const g of Object.values(x.gates)) g.reset() })
  afterAll(() => x?.close(), 60_000)

  test('everything goes along, there and back again', async () => {
    const g = 'git -c user.name=T -c user.email=t@example.invalid -c commit.gpgsign=false', p = await project({ repos: REPOS.slice(0, 2) }, 'mkdir -p one/node_modules/x && echo made >> one/node_modules/x/f; echo ran >> setup.log')
    const id = await begin(`!run cd one && printf 'node_modules\\n.env\\ndist/\\nbuild/\\nonly/.env\\n' > .gitignore && ${g} add . && ${g} commit -qm local && ${g} checkout -qb topic && echo t > topic.txt && ${g} add . && ${g} commit -qm topic && echo s > stashed.txt && ${g} stash -qu && echo changed >> README.md && echo SECRET=1 > .env && mkdir -p dist build/inner target "pkg/a b/node_modules/y" only && echo SECRET=2 > only/.env && echo d > dist/d && echo t > target/t && ${g} init -q build/inner && echo i > build/inner/i && echo y > "pkg/a b/node_modules/y/f" && echo p > "pkg/a b/p"
!run printf a > "$(printf 'two\\nlines')"; printf b > "$(printf 'bad\\377name')"; printf c > "  *?[x] '\\"\\$ "; ln -s /etc/hostname out; ln -s one/README.md in; ln -s nowhere gone; echo h > h1; ln h1 h2; echo '#!/bin/sh' > run.sh; chmod 4750 run.sh; touch -d '2021-02-03 04:05:06.123456789' h1; mkdir -m 500 ro; mkfifo pipe; node -e "require('net').createServer().listen('sock',()=>{require('fs').writeFileSync('ro2','');process.kill(process.pid,'SIGKILL')})"; mkdir -p .cache/x go/pkg/mod/m .config/tool; echo c > .cache/x/c; echo k > .config/tool/k; echo m > go/pkg/mod/m/m; chmod 500 go/pkg/mod/m; truncate -s 300M holes
!run head -c 60000000 /dev/urandom > big; ls -A; sha256sum big`, p)
    await say(id, '!say two')
    const see = (m: string) => execFileSync('sh', ['-c', `cd "$1" && find . -path './.cache' -prune -o -path ./go -prune -o -name node_modules -prune -o -path ./one/dist -prune -o -path ./setup.log -prune -o -path './one*/.git' -prune -o ! -type s ! -name sock -printf '%y %m %n %T@ %s %l %P\\0' | tr '\\0\\n' '\\n ' | sed 's/^d \\([0-9]*\\) [0-9]* [0-9.]* [0-9]*/d \\1/' | LC_ALL=C sort`, 'sh', home(m, id)]).toString('latin1'), sum = (m: string) => createHash('sha256').update(readFileSync(join(home(m, id), 'big'))).digest('hex')
    const was = see('snotrock'), big = sum('snotrock'), h = await prep(id, 'brainrock')
    expect(h).toMatchObject({ mode: 'native', sameHost: false, blockers: [], inspection: null, destination: '/home/agent', crosses: ['machine: the box moves to brainrock, with all its files and the conversation'] })
    expect(h.box.left).toEqual(['.cache', 'go/pkg/mod', 'one/dist', 'one/node_modules', 'one/pkg/a b/node_modules']); expect(h.box.bytes).toBeGreaterThan(60_000_000); expect(h.box.bytes).toBeLessThan(75_000_000)
    expect((await commit(h)).status).toBe(200); expect(await at(id)).toBe('brainrock'); await w.admin.ok('PUT', `/api/threads/${id}/permission`, { permission: 'all' }); expect((await w.admin.events(id)).at(-1)!.body).toMatchObject({ type: 'boundary', mode: 'native', files: 0, to: { machine: 'brainrock' } })
    expect(see('brainrock')).toBe(was); expect(sum('brainrock')).toBe(big); expect(was).toMatch(/f 4750 .* run\.sh/); expect(was).toContain('1612325106.1234567890 2  h1'); expect(was).toContain('l 777 1'); expect(was).toContain('build/inner/i'); expect(was).toContain('only/.env')
    for (const f of ['.cache', 'go/pkg/mod', 'one/node_modules', 'one/dist', 'one/pkg/a b/node_modules', 'sock']) expect([f, existsSync(join(home('brainrock', id), f))]).toEqual([f, false]); expect(readFileSync(join(home('brainrock', id), 'one/.env'), 'utf8')).toBe('SECRET=1\n')
    expect(Number(execFileSync('du', ['-sk', join(home('brainrock', id), 'holes')]).toString().split('\t')[0])).toBeLessThan(1000)
    // The one on the source waits, stopped, until a turn has completed.
    await until('stopped', () => its('snotrock').some((l) => l === `jibjarb-snotrock-${id} exited`)); expect(existsSync(home('snotrock', id))).toBe(true); expect(await rows(id)).toHaveLength(1)
    await say(id, `!run cd one && git log --format=%s topic | head -3; git stash list; git status --short; git branch --format='%(refname:short)'; cat node_modules/x/f ../setup.log`)
    const ran = (await w.admin.events(id)).filter((e) => e.body.type === 'tool_finished').at(-1)!.body as any; expect(ran.output).toContain('topic\nlocal\nInitial'); expect(ran.output).toContain('stash@{0}'); expect(ran.output).toMatch(/ M README\.md[^]*\?\? pkg\/[^]*main\ntopic\nmade\nran\nran\n/)
    expect(await w.admin.text(id)).toContain('(Personal), turn 3. Carried over.'); const steps = (await w.admin.events(id)).flatMap((e) => e.body.type === 'tool_started' && ['Clone', 'Setup'].includes(e.body.name) ? [e.body.name] : []); expect(steps).toEqual(['Clone', 'Clone', 'Setup', 'Setup'])
    await until('deleted', () => !existsSync(dir('snotrock', id)) && !its('snotrock').some((l) => l.includes(id))); await until('forgotten', async () => !(await rows(id)).length)
    // Back at once, before a turn has completed there, and then to and fro: what was left is replaced.
    await say(id, '!write kept.txt one'); await go(id, 'snotrock'); expect(existsSync(home('brainrock', id))).toBe(true)
    await go(id, 'brainrock', 'work', '!write kept.txt two'); expect(await w.admin.text(id)).toContain('(Work), turn 5. Carried over.'); await until('deleted', async () => !existsSync(dir('snotrock', id)) && !(await rows(id)).length)
    await go(id, 'snotrock', 'work'); expect(readFileSync(join(home('snotrock', id), 'kept.txt'), 'utf8')).toBe('two\n'); expect(sum('snotrock')).toBe(big)
    // The project is not touched: its next session starts where it always did.
    expect((await w.admin.state()).projects.find((x: any) => x.id === p).machineId).toBe(w.machines.snotrock!.id)
    expect((await w.admin.req('DELETE', `/api/threads/${id}?force=1`)).status).toBe(200); await until('gone on both', () => !existsSync(dir('snotrock', id)) && !existsSync(dir('brainrock', id)))
  }, 240_000)

  test('Codex goes on as well, and another agent gets the written context', async () => {
    const id = await begin('!write kept.txt x', null, 'codex'), h = await go(id, 'brainrock', 'codex', '!say on'); expect(h.mode).toBe('native'); expect(await w.admin.text(id)).toContain('codex (Work), turn 2.')
    const b = await go(id, 'snotrock', 'personal', '!run cat kept.txt'); expect(b.mode).toBe('portable'); expect(b.context).toContain('has moved to another machine, snotrock'); expect(await w.admin.text(id)).toContain('claude (Personal), turn 1. Received the portable context.'); expect(JSON.stringify(await w.admin.events(id))).toContain('"output":"x\\n"')
  }, 240_000)

  test('a machine that was away deletes what is not needed once it is back', async () => {
    const one = await begin('!run echo x > work.txt'), two = await begin('!run echo x > work.txt'), three = await begin('!run echo x > work.txt')
    for (const id of [one, two, three]) expect((await commit(await prep(id, 'brainrock'))).status).toBe(200); await down('snotrock'); await online('snotrock', false)
    await say(one, '!say done'); expect((await w.admin.req('DELETE', `/api/threads/${two}?force=1`)).status).toBe(200); await until('deleted there', () => !existsSync(dir('brainrock', two))); for (const id of [one, two, three]) expect(existsSync(dir('snotrock', id))).toBe(true)
    await w.run('snotrock'); await until('deleted', () => !existsSync(dir('snotrock', one)) && !existsSync(dir('snotrock', two))); await sleep(1000); expect(existsSync(join(home('snotrock', three), 'work.txt'))).toBe(true); expect(await rows(two)).toEqual([]); expect(await rows(three)).toHaveLength(1)
    // Offline, it is said before anything is tried.
    await down('snotrock'); await online('snotrock', false); expect((await prep(three, 'snotrock')).blockers).toEqual(['snotrock is offline.', expect.any(String)].slice(0, 1)); await w.run('snotrock')
  }, 240_000)

})

// ---------- an archive that means harm ----------
/** One entry of an archive, as no `tar` would write it. */
function entry(name: string, o: { type?: string; link?: string; body?: string; mode?: number } = {}) {
  const b = Buffer.alloc(512), body = Buffer.from(o.body ?? ''), put = (s: string, at: number) => b.write(s, at, 'latin1'); put(name, 0); put((o.mode ?? 0o755).toString(8).padStart(7, '0'), 100); put('0001750', 108); put('0001750', 116); put(body.length.toString(8).padStart(11, '0'), 124); put('14000000000', 136); put('        ', 148); put(o.type ?? '0', 156); put(o.link ?? '', 157); put('ustar\x0000', 257)
  put(b.reduce((n, x) => n + x, 0).toString(8).padStart(6, '0') + '\0 ', 148); return Buffer.concat([b, body, Buffer.alloc((512 - body.length % 512) % 512)])
}
test.skipIf(!able)('a hostile archive reaches nothing but the new box', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sessions-evil-')), secret = join(root, 'secret'); process.env.SESSIONS_DATA_DIR = join(root, 'data'); process.env.SESSIONS_MOVE_MS = '1500'; mkdirSync(join(root, 'data/boxes'), { recursive: true }); mkdirSync(secret); writeFileSync(join(secret, 'key'), 'mine')
  const { receive } = await import('../packages/daemon/move.ts'); let body = Buffer.alloc(0), n = 0, stall = false; const srv = createWeb((_q, s) => { s.writeHead(200); if (stall) s.write(body); else s.end(body) }); await new Promise<void>((ok) => srv.listen(0, '127.0.0.1', ok)); const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`
  const get = async (entries: Buffer[], head: object | string = { tar: 'gnu', cloned: {}, state: [] }) => {
    const json = Buffer.from(typeof head === 'string' ? head : JSON.stringify(head)), size = Buffer.alloc(4); size.writeUInt32BE(json.length); body = Buffer.concat([Buffer.from('JJB1'), size, json, ...entries, Buffer.alloc(1024)])
    const dir = join(root, 'data/boxes', '.move-' + ++n), r = await receive({ url, bearer: 'x' }, 'm' + n, dir, IMAGE).then(() => 'ok', (e) => e.message as string); return { dir, r, in: execFileSync('find', [dir, '-mindepth', '2', '-printf', '%y %P\n']).toString().split('\n').filter(Boolean).sort() }
  }
  try {
    const good = entry('home/agent/a', { body: 'a' }); expect(await get([good])).toMatchObject({ r: 'ok', in: ['f home/a'] })
    for (const e of [[entry('../../../../../../../../' + secret + '/up', { body: 'x' })], [entry(secret + '/abs', { body: 'x' })], [entry('home/agent/l', { type: '2', link: secret }), entry('home/agent/l/via', { body: 'x' })], [entry('home/agent/l', { type: '2', link: '/' }), entry('home/agent/l/etc/via', { body: 'x' })], [entry('etc/passwd', { body: 'x' })], [entry('home/agent/h', { type: '1', link: secret + '/key' })], [entry('home/agent/dev', { type: '4' })], [entry('home/agent', { type: '2', link: secret }), entry('home/agent/x', { body: 'x' })]]) {
      const x = await get(e); expect(x.r, JSON.stringify(x)).not.toBe('ok'); expect(x.in.filter((f) => /up|abs|via|dev|\bh$/.test(f))).toEqual([]); expect(readdirSync(secret)).toEqual(['key']); expect(readFileSync(join(secret, 'key'), 'utf8')).toBe('mine')
    }
    // The daemon mounts folders of the conversations by their path, so there are no links among them.
    const t = await get([entry('jibjarb/talk/claude', { type: '5' }), entry('jibjarb/talk/claude/projects', { type: '2', link: secret }), entry('jibjarb/talk/codex', { type: '2', link: secret }), entry('jibjarb/talk/claude/todos', { type: '5', mode: 0 })]); expect(t).toMatchObject({ r: 'ok', in: ['d talk/claude', 'd talk/claude/todos'] })
    for (const h of ['{', { tar: 'x' }, { tar: 'gnu', cloned: { 'https://git.test/a': { dir: '../x', there: true } }, state: [] }]) expect((await get([good], h)).r).toBe('What arrived is not a box.'); stall = true; expect((await get([good])).r).toBe('The box stopped moving on its way.'); stall = false; body = Buffer.from('HTTP?'); expect((await receive({ url, bearer: 'x' }, 'z', join(root, 'data/boxes/.move-z'), IMAGE).catch((e) => e.message))).toContain('connection was lost')
    expect(podman('ps', '-aq', '--filter', `label=jibjarb.data=${join(root, 'data')}`)).toBe('')
  } finally { srv.close(); rmSync(root, { recursive: true, force: true }) }
}, 240_000)
