// Boxes and the daemon around them: restarts, tidying up, stopping idle ones, getting the image.
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { spawn } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { boxOf } from '../packages/protocol/index.ts'
import { runProcesses } from '../packages/daemon/env.ts'
import { sleep, until } from './fixture.ts'
import { able, IMAGE, inspect, Machine, podman, sleeping } from './machine.ts'
const id = () => crypto.randomUUID()

describe.skipIf(!able)('the daemon and its boxes', () => {
  let m: Machine
  beforeAll(async () => { m = await new Machine().init() }, 300_000)
  afterAll(() => m?.close())

  test('background tasks, ports and a daemon that is restarted meanwhile', async () => {
    const t = id(), run = await m.start(t, `!run echo x >> once; (node -e 'require("http").createServer().listen(4321,"127.0.0.1")' &) ; (node -e 'require("http").createServer().listen(4322)' &) ; sleep 1\n!bg 60000 Server`); await until('rests', () => m.of(run, 'background')[0], 20_000)
    await until('ports', () => JSON.stringify(m.box(t)?.ports) === '[4321,4322]'); await m.down('SIGKILL'); await m.up(); expect((await m.call('runs.status', { runIds: [run] }))[run]).toBe('running'); await until('seen again', () => m.box(t)?.ports.length === 2)
    await m.call('run.say', { ...m.at(run), actionId: 'a1', text: '!run echo y >> once; cat once', mode: 'default', images: [] }); await until('said', () => m.of(run, 'tool_finished').some((b) => b.output === 'x\ny\n'))
    await m.cancel(run); expect((await m.end(run)).status).toBe('completed'); expect(runProcesses(run)).toEqual([]); await until('no ports', () => m.box(t)?.ports.length === 0)
    // Its process is killed: the next daemon finds what was left in the box.
    const lost = await m.start(t, '!run sleep 300'); await sleeping(lost); await m.down('SIGKILL')
    for (const p of readdirSync('/proc').filter((d) => /^\d+$/.test(d))) try { if (readFileSync(`/proc/${p}/environ`, 'latin1').split('\0').includes('SESSIONS_TURN=' + lost)) process.kill(Number(p), 'SIGKILL') } catch { /* gone, or not ours */ }
    expect(runProcesses(lost).length).toBeGreaterThan(0); await m.up(); expect((await m.end(lost)).status).toBe('interrupted'); await until('nothing left', () => !runProcesses(lost).length)
  }, 240_000)

  test('boxes without a session go, unless something would be lost', async () => {
    const [keep, loses, free] = [id(), id(), id()]; await Promise.all([m.turn(keep, '!say x'), m.turn(loses, '!write a.txt x'), m.turn(free, '!say x')]); await m.call('box.keep', { threads: [keep] })
    await until('tidied', () => !existsSync(join(m.data, 'boxes', free)), 30_000); await until('looked at all', () => m.log.includes(`deleted the box of ${free}`)); await sleep(1500); expect([keep, loses].map((t) => existsSync(m.home(t)))).toEqual([true, true])
  }, 120_000)

  test('stopping ends a turn too, and a box that is not used stops by itself', async () => {
    const t = id(), run = await m.start(t, '!run sleep 300'); await sleeping(run); await m.call('box.stop', { thread: t }); expect((await m.end(run)).status).toBe('cancelled'); expect(inspect(t, '{{.State.Running}}')).toBe('false')
    await m.down('SIGTERM'); m.env.SESSIONS_BOX_IDLE_MS = '2500'; await m.up()
    const a = await m.turn(t, `!run env -i PATH=$PATH setsid node -e 'require("http").createServer().listen(4400); setTimeout(() => process.exit(), 6000)' >/dev/null 2>&1 &`); expect(a.end.status).toBe('completed'); await until('port', () => m.box(t)?.ports[0] === 4400); await sleep(3200); expect(m.box(t)).toMatchObject({ running: true }) // in use
    await until('stopped', () => m.box(t)?.running === false, 15_000); expect(inspect(t, '{{.State.Running}}')).toBe('false'); expect((await m.turn(t, '!run echo back')).ran).toEqual(['back\n'])
  }, 180_000)

  test('the image is built once when two turns need it, as a step of theirs, and a missing Podman is said', async () => {
    const tag = 'localhost/jibjarb-test-built:' + id(), one = `import { Store } from ${JSON.stringify(join(import.meta.dirname, '../packages/daemon/store.ts'))}; import { getImage } from ${JSON.stringify(join(import.meta.dirname, '../packages/daemon/box.ts'))}; const s = []; await getImage(new Store(), '${tag}', { runId: 'x', step: async (n, t, f) => { const r = await f(); s.push(r.out); return r } }, 'FROM ${IMAGE}\\nRUN sleep 1; echo built\\n'); console.log(JSON.stringify(s))`, f = join(m.dir, 'get.mts'); writeFileSync(f, one)
    const go = () => new Promise<string>((ok) => { const p = spawn(process.execPath, [join(import.meta.dirname, '../node_modules/tsx/dist/cli.mjs'), f], { env: m.env, cwd: join(import.meta.dirname, '..'), stdio: ['ignore', 'pipe', 'pipe'] }); let out = ''; p.stdout.on('data', (d) => out += d); p.stderr.on('data', (d) => out += d); p.on('close', () => ok(out)) })
    try { const l = (await Promise.all([go(), go()])).map((x) => JSON.parse(x)[0] as string); expect(l.filter((x) => /STEP 2/.test(x))).toHaveLength(1); expect(l.filter((x) => x === 'Another session has got it meanwhile.')).toHaveLength(1); expect(await go()).toBe('[]\n') } finally { try { podman('rmi', '-f', tag) } catch { /* was not built */ } }
    await m.down('SIGTERM'); m.env.SESSIONS_PODMAN = join(m.dir, 'none.sock'); await m.up(); expect(m.inv!.boxes).toMatchObject({ ready: false, why: expect.stringContaining('podman.socket') }); await expect(m.start(id(), 'x')).rejects.toThrow('podman.socket')
  }, 180_000)
})
