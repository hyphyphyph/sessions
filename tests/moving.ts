// A real hub, two real daemons and real containers, for sessions in boxes that go on to another machine. Each machine reaches the hub through a gate that can cut, hold or change what passes.
import { expect } from 'vitest'
import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { connect, createServer, type AddressInfo, type Socket } from 'node:net'
import { join } from 'node:path'
import { Transform } from 'node:stream'
import { sleep, until, world } from './fixture.ts'
import { IMAGE, Machine, podman } from './machine.ts'

export const HALF = 15_000_000
/** Passes connections on. Only the one that carries a box is ever disturbed. */
async function gate(target: number) {
  const g = { port: 0, /** Of the box, so far. */ bytes: 0, cut: 0, hold: 0, flip: 0, socks: new Set<Socket>(), free: () => {}, /** From the start of the next box. */ arm(what: 'cut' | 'hold' | 'flip') { g.reset(); g[what] = HALF }, reset() { g.bytes = g.cut = g.hold = g.flip = 0; g.free() }, close() { g.reset(); g.socks.forEach((s) => s.destroy()); srv.close() } }
  const srv = createServer((a) => {
    const b = connect(target, '127.0.0.1'), end = () => { a.destroy(); b.destroy() }; let box = false; for (const s of [a, b]) { g.socks.add(s); s.on('error', end); s.on('close', () => { g.socks.delete(s); end() }) }
    const way = (from: Socket, to: Socket) => from.pipe(new Transform({ transform(d: Buffer, _e, cb) {
      if (from === a && /^(PUT|GET) \/api\/daemon\/moves\//.test(d.subarray(0, 60).toString('latin1'))) box = true
      if (!box) return cb(null, d)
      g.bytes += d.length; if (g.cut && g.bytes > g.cut) return end()
      if (g.flip && g.bytes > g.flip && d.length > 8000) { g.flip = 0; d = Buffer.from(d); d[d.length >> 1]! ^= 1 }
      if (g.hold && g.bytes > g.hold) { g.free = () => { g.free = () => {}; cb(null, d) }; return }
      cb(null, d)
    } })).pipe(to)
    way(a, b); way(b, a)
  })
  await new Promise<void>((ok) => srv.listen(0, '127.0.0.1', ok)); g.port = (srv.address() as AddressInfo).port; return g
}

export const names = ['snotrock', 'brainrock'] as const
export async function pair() {
    const m = new Machine(); await m.init(); await m.close() // has the image made
  const gates: Record<string, Awaited<ReturnType<typeof gate>>> = {}, w = await world()
  const act = () => 'a-' + randomUUID()
  const data = (m: string) => w.machines[m]!.env.SESSIONS_DATA_DIR!, dir = (m: string, t: string) => join(data(m), 'boxes', t), home = (m: string, t: string) => join(dir(m, t), 'home'), its = (m: string) => podman('ps', '-a', '--filter', `label=jibjarb.data=${data(m)}`, '--format', '{{.Names}} {{.State}}').split('\n').filter(Boolean)
  const down = async (m: string, sig: NodeJS.Signals = 'SIGTERM') => { const p = w.machines[m]!.proc!; p.kill(sig); await until('daemon ended', () => p.exitCode !== null || p.signalCode !== null) }
  const online = (m: string, yes: boolean) => until(`${m} ${yes}`, async () => (await w.admin.state()).machines.find((x: any) => x.name === m).online === yes)
  const again = async (m: string, env: Record<string, string>) => { await down(m); Object.assign(w.machines[m]!.env, env); await w.run(m) }
  const project = async (b: object = {}, setup = '') => {
    const id = (await w.admin.ok('POST', '/api/projects', { machineId: w.machines.snotrock!.id, name: 'Boat', repos: [], ...b })).id, p = (await w.admin.state()).projects.find((p: any) => p.id === id)
    if (setup) await w.admin.ok('PUT', '/api/projects/' + id, { name: p.name, machineId: p.machineId, checkoutId: p.checkoutId, profileId: null, model: null, permission: null, setup }); return id as string
  }
  const begin = async (text: string, projectId: string | null = null, profileId = 'personal') => { const id = (await w.admin.ok('POST', '/api/threads', { target: { machineId: w.machines.snotrock!.id, checkoutId: 'box', profileId }, projectId, permission: 'all', text, actionId: act() })).id as string; await done(id); return id }
  /** Waits until the turn is over, and says why if it did not complete. */
  const done = async (id: string) => { const s = await until('turn over', async () => { const t = await w.admin.thread(id); return !t.run && t.lastStatus }, 60_000); expect([s, ...(s === 'completed' ? [] : (await w.admin.events(id)).slice(-4).map((e) => JSON.stringify(e.body).slice(0, 600)))]).toEqual(['completed']) }
  const say = async (id: string, text: string) => { const r = await w.admin.say(id, text); expect(r.status, JSON.stringify(r.body)).toBe(200); await until('ran', async () => (await w.admin.events(id)).some((e) => e.body.type === 'user_message' && e.body.text === text)); await done(id) }
  const prep = (id: string, m: string, profileId = 'personal') => w.admin.ok('POST', `/api/threads/${id}/handoffs`, { machineId: w.machines[m]!.id, profileId })
  const commit = (h: any, text = '') => w.admin.req('POST', `/api/handoffs/${h.id}/commit`, { confirm: true, context: h.context, untracked: [], text, actionId: act() })
  /** All of it, and then a message. What the session may do without asking is not taken along, so it is said again. */
  const go = async (id: string, m: string, profileId = 'personal', text = '') => { const h = await prep(id, m, profileId), r = await commit(h); expect(r.body.error).toBeUndefined(); expect(await at(id)).toBe(m); await w.admin.ok('PUT', `/api/threads/${id}/permission`, { permission: 'all' }); if (text) await say(id, text); return h }
  const at = async (id: string) => (await w.admin.thread(id)).label.machine, rows = (id: string) => w.hub.db.rows('select * from moves where thread_id=$1', [id])
  /** As it was: on the source and usable, with nothing left on the target. */
  const unmoved = async (id: string, turn: number) => {
    expect(await at(id)).toBe('snotrock'); await until('nothing left', async () => !(await rows(id)).length && !existsSync(dir('brainrock', id)), 30_000); expect(readdirSync(join(data('brainrock'), 'boxes')).filter((f) => f.startsWith('.'))).toEqual([]); expect(its('brainrock').filter((l) => l.includes('move'))).toEqual([])
    await say(id, `!run cat kept.txt; ps -e -o args= 2>/dev/null | grep -c "[t]ar "; echo turn${turn}`); expect(await w.admin.text(id)).toContain(`turn ${turn}.`)
  }
  for (const n of names) {
      await w.addMachine(n); await down(n); const g = gates[n] = await gate(w.cfg.PORT), f = join(w.machines[n]!.dir, 'config/config.json'); writeFileSync(f, JSON.stringify({ ...JSON.parse(readFileSync(f, 'utf8')), hub: `http://localhost:${g.port}` }))
      Object.assign(w.machines[n]!.env, { SESSIONS_BOX_IMAGE: IMAGE, SESSIONS_BOX_MS: '300', SESSIONS_BOX_MEMORY: '2g', SESSIONS_BOX_NAME: `jibjarb-${n}-`, ...(process.env.XDG_RUNTIME_DIR ? { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR } : {}) }); await w.run(n)
    }
  return { w, gates, data, dir, home, its, down, online, again, project, begin, say, done, prep, commit, go, at, rows, unmoved, act, async close() {
    for (const g of Object.values(gates)) g.close();
    for (const n of names) if (w.machines[n]) { w.machines[n]!.proc?.kill('SIGKILL'); await sleep(200); for (const l of its(n)) podman('rm', '-f', '-t', '0', l.split(' ')[0]!) }
    for (const n of names) if (w.machines[n]) podman('run', '--rm', '--userns', 'keep-id', '--user', '0:0', '-v', `${data(n)}:/d`, IMAGE, 'sh', '-c', 'rm -rf /d/boxes'); await w.close()
  } }
}
export type Pair = Awaited<ReturnType<typeof pair>>
