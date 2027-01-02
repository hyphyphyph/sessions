// The hub's side of boxes, against a machine that only pretends: it enrolls and speaks like a daemon, and remembers what it was asked.
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest'
import { createHash, randomUUID } from 'node:crypto'
import WebSocket from 'ws'
import { PROTOCOL_VERSION, Rpc, type BoxSpec, type DaemonBody, type Inventory, type RpcName } from '../packages/protocol/index.ts'
import { Client, sleep, until, world, type World } from './fixture.ts'

const sha = (s: string) => createHash('sha256').update(s).digest('hex')
const login = (id: string, label: string, adapter: 'claude' | 'codex' = 'claude') => ({ id, label, adapter, simulated: false, status: 'ready' as const, models: ['m1'], efforts: ['high'], permission: 'ask' as const })
type Call = { method: RpcName; p: any }
/** `answers` replaces what it says to a request; a thrown error is a refusal. */
async function pretend(w: World, name: string) {
  const secret = randomUUID(), e = await (await fetch(w.origin + '/api/enroll', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name, credentialHash: sha(secret) }) })).json()
  const id = (await w.admin.ok('POST', '/api/enrollments/approve', { code: e.code, fingerprint: e.fingerprint })).id as string, runs = new Map<string, any>(); let ws: WebSocket, n = 0
  const m = {
    id, secret, calls: [] as Call[], answers: {} as Partial<Record<RpcName, (p: any) => any>>, /** Turns end at once unless this is off. */ quick: true,
    inv: { hostname: name, osUser: 'agent', daemonVersion: '1', folder: '/code', home: '/home/x', worktrees: true, trees: true, branches: true, subs: true, files: true, carry: true, moves: true, terminal: { sudo: false }, profiles: [login('personal', 'Personal'), login('work', 'Work'), login('codex', 'Codex', 'codex')], checkouts: [{ id: 'c1', projectId: 'repo1', project: 'Outboard', path: '/code/outboard', branch: 'main', worktree: false }, { id: 'c2', projectId: 'repo2', project: 'Rudder', path: '/code/rudder', branch: 'main', worktree: false }], boxes: { ready: true, list: [] } } as Inventory,
    of: (method: RpcName) => m.calls.filter((c) => c.method === method).map((c) => c.p),
    last: (method: RpcName) => m.of(method).at(-1),
    emit(runId: string, body: DaemonBody) { const r = runs.get(runId); ws.send(JSON.stringify({ t: 'events', events: [{ n: ++n, id: randomUUID(), runId, threadId: r.threadId, generation: r.generation, at: Date.now(), body }] })) },
    finish(runId: string, status: 'completed' | 'cancelled' | 'interrupted' = 'completed') { runs.get(runId).status = status; m.emit(runId, { type: 'run_finished', status }) },
    report() { ws.send(JSON.stringify({ t: 'inventory', inventory: m.inv })) },
    ask(runId: string, ask: object) { const id = randomUUID(); return new Promise<any>((ok) => { const f = (raw: any) => { const x = JSON.parse(raw.toString()); if (x.t === 'answer' && x.id === id) { ws.off('message', f); ok(x) } }; ws.on('message', f); ws.send(JSON.stringify({ t: 'ask', id, runId, ask })) }) },
    async down() { ws.close(); await until('offline', async () => !(await w.admin.state()).machines.find((x: any) => x.id === id).online) },
    async up() {
      ws = new WebSocket(w.origin.replace('http', 'ws') + '/api/daemon', { headers: { authorization: `Bearer ${id}.${secret}` } }); const mine = ws
      ws.on('open', () => mine.send(JSON.stringify({ t: 'hello', protocol: PROTOCOL_VERSION, inventory: m.inv })))
      ws.on('message', async (raw) => {
        const f = JSON.parse(raw.toString()); if (f.t !== 'req') return
        const reply = (x: object) => mine.send(JSON.stringify({ t: 'res', id: f.id, ...x }))
        try {
          const p = Rpc[f.method as RpcName].parse(f.params) as any; m.calls.push({ method: f.method, p }); const own = m.answers[f.method as RpcName]
          if (own) return reply({ ok: true, data: await own(p) })
          if (f.method === 'run.start') {
            runs.set(p.runId, { ...p, status: 'running' }); reply({ ok: true, data: { accepted: true } }); m.emit(p.runId, { type: 'run_started', nativeId: p.nativeId ?? 'native-' + p.threadId })
            if (m.quick) { m.emit(p.runId, { type: 'text', item: 'i', delta: 'done' }); m.finish(p.runId) }
            return
          }
          if (f.method === 'run.cancel') { reply({ ok: true, data: { ok: true } }); return m.finish(p.runId, 'cancelled') }
          reply({ ok: true, data: f.method === 'runs.status' ? Object.fromEntries(p.runIds.map((r: string) => [r, runs.get(r)?.status ?? 'missing'])) : f.method === 'box.delete' ? { gone: true, repos: [] } : f.method === 'box.key' ? { publicKey: 'ssh-ed25519 AAAA ' + p.key } : f.method === 'terminal.open' ? { created: true }
            : f.method === 'files.search' ? { files: ['a.ts'] } : f.method === 'checkout.diff' ? { files: [], truncated: false, branch: 'main', head: null } : f.method === 'handoff.inspect' ? { projectId: 'repo1', head: 'a'.repeat(40), branch: 'main', files: [], untracked: [], blockers: [], patchBytes: 0, digest: 'd' } : { ok: true } })
        } catch (x: any) { reply({ ok: false, error: x.message }) }
      })
      await until('online', async () => (await w.admin.state()).machines.find((x: any) => x.id === id).online)
    },
  }
  await m.up(); return m
}
type Machine = Awaited<ReturnType<typeof pretend>>

let w: World, M: Machine, N: Machine, sam: Client, samId = ''
beforeAll(async () => { w = await world(); M = await pretend(w, 'snotrock'); N = await pretend(w, 'brainrock'); sam = await new Client(w.origin).login('sam'); samId = (await sam.state()).me.id }, 60_000)
afterAll(() => w?.close())
beforeEach(() => { for (const m of [M, N]) { m.calls.length = 0; m.answers = {}; m.quick = true } })
const act = () => 'a-' + randomUUID(), box = (profileId = 'personal', m = M) => ({ machineId: m.id, checkoutId: 'box', profileId }), folder = (checkoutId = 'c1') => ({ machineId: M.id, checkoutId, profileId: 'personal' })
const access = (b: object, m = M) => w.admin.req('POST', `/api/machines/${m.id}/access`, b), person = async (m = M) => (await w.admin.ok('GET', `/api/machines/${m.id}/access`)).users.find((u: any) => u.id === samId)
const make = async (b: object = {}, who = w.admin) => (await who.ok('POST', '/api/projects', { machineId: M.id, name: 'Boat', repos: ['https://github.com/acme/boat.git'], ...b })).id as string
const project = async (id: string, who = w.admin) => (await who.state()).projects.find((p: any) => p.id === id)
const put = async (id: string, b: object, who = w.admin) => { const p = await project(id, who); return who.req('PUT', '/api/projects/' + id, { name: p.name, machineId: p.machineId, checkoutId: p.checkoutId, profileId: p.profileId, model: p.model, permission: p.permission, ...b }) }
const begin = (target: object, projectId: string | null = null, who = w.admin, more: object = {}) => who.req('POST', '/api/threads', { target, projectId, text: 'Do it', actionId: act(), ...more })
const started = async (target: object, projectId: string | null = null, who = w.admin) => { const r = await begin(target, projectId, who); expect(r.status, JSON.stringify(r.body)).toBe(200); return r.body.id as string }
const audit = async (action: string) => (await w.admin.ok('GET', '/api/audit')).filter((a: any) => a.action === action)
/** Changes what the machine reports, until the returned function is called. */
const report = async (m: Machine, x: Partial<Inventory>) => { const was = m.inv, key = JSON.stringify(x.boxes ?? null); m.inv = { ...m.inv, ...x }; m.report(); await until('reported', async () => JSON.stringify((await w.hub.db.one('select inventory from machines where id=$1', [m.id])).inventory.boxes ?? null).length === key.length); return async () => { m.inv = was; m.report(); await sleep(150) } }

test('a project for boxes: made, checked, changed, with its key', async () => {
  const bad = async (b: object) => { const r = await w.admin.req('POST', '/api/projects', { machineId: M.id, name: 'X', repos: [], ...b }); return [r.status, r.body.error] }
  for (const u of ['/etc/passwd', 'file:///x/y', '--upload-pack=x', 'https://me:secret@github.com/a/b', 'https://github.com/../b']) expect(await bad({ repos: [u] }), u).toEqual([400, expect.stringContaining('is not an address of a Git repository')])
  for (const l of [['https://github.com/a/b', 'https://github.com/a/b.git/'], ['git@GitHub.com:a/b.git', 'https://github.com/a/b'], ['ssh://git@github.com/a/b', 'git@github.com:a/b']]) expect(await bad({ repos: l })).toEqual([400, `${l[1]} is in the list twice.`])
  expect(await bad({ image: '--privileged' })).toEqual([400, expect.stringContaining('not the name of a container image')]); expect((await bad({ name: undefined }))[0]).toBe(400)
  const id = await make({ repos: ['https://github.com/acme/boat.git', ' git@github.com:acme/oars.git '], image: 'docker.io/library/node:26' })
  expect(await project(id)).toMatchObject({ name: 'Boat', place: 'box', checkoutId: 'box:' + id, key: 'box:' + id, path: '', repos: ['https://github.com/acme/boat.git', 'git@github.com:acme/oars.git'], image: 'docker.io/library/node:26', logins: null, empty: true })
  expect(await w.admin.ok('GET', `/api/projects/${id}/key`)).toEqual({ publicKey: 'ssh-ed25519 AAAA box:' + id, own: true }); expect((await sam.req('GET', `/api/projects/${id}/key`)).status).toBe(404)
  expect((await put(id, { repos: ['x'] })).status).toBe(400); expect((await put(id, { logins: [] })).status).toBe(400); expect((await put(id, { logins: ['nobody'] })).status).toBe(409); expect((await put(id, { logins: ['work'], profileId: 'personal' })).body.error).toContain('not among the logins')
  expect((await put(id, { repos: [], image: null, logins: ['work'], setup: 'make' })).status).toBe(200); expect(await project(id)).toMatchObject({ repos: [], image: null, logins: ['work'], setup: 'make' })
  expect((await put(id, { name: 'Ship' })).status).toBe(200); expect(await project(id)).toMatchObject({ name: 'Ship', place: 'box', logins: ['work'] }) // a page that does not know the rest
  for (const [k, v] of [['repos', []], ['image', null], ['logins', ['work']]] as const) expect(await audit('project.' + k)).toMatchObject([{ target: id, detail: { [k]: v } }])
  // To another machine, where it has to be possible.
  const back = await report(N, { boxes: { ready: false, why: 'Podman is missing.', list: [] } }); expect((await put(id, { machineId: N.id, logins: null })).body.error).toBe('brainrock cannot run sessions in boxes. Podman is missing.'); await back()
  expect((await put(id, { machineId: N.id })).status).toBe(200); expect(await project(id)).toMatchObject({ machineId: N.id, checkoutId: 'box:' + id }); expect((await w.admin.req('POST', `/api/projects/${id}/branches`, { fetch: false })).status).toBe(409)
  await w.admin.ok('DELETE', '/api/projects/' + id)
})

test('a folder project goes to boxes and back, and its sessions stay where they are', async () => {
  const id = (await w.admin.ok('POST', '/api/projects', { machineId: M.id, checkoutId: 'c2' })).id, one = await started(folder('c2'), id); await w.admin.idle(one)
  expect((await put(id, { place: 'box', repos: ['https://github.com/acme/rudder'] })).status).toBe(200); expect(await project(id)).toMatchObject({ place: 'box', checkoutId: 'box:' + id, path: '' }); expect(await audit('project.place')).toMatchObject([{ target: id, detail: { place: 'box' } }])
  expect((await w.admin.say(one, 'more')).status).toBe(200); await w.admin.idle(one); expect(M.last('run.start')).toMatchObject({ checkoutId: 'c2' }); expect(M.last('run.start').box).toBeUndefined()
  const two = await started(box(), id); await w.admin.idle(two); expect(await w.admin.thread(one)).toMatchObject({ projectId: id, box: false, path: '/code/rudder' }); expect(await w.admin.thread(two)).toMatchObject({ projectId: id, box: true })
  // A worktree from before comes back from the folder the project had.
  M.answers['worktree.create'] = (p) => { M.inv = { ...M.inv, checkouts: [...M.inv.checkouts, { id: p.id, projectId: 'repo2', project: 'Rudder', path: '/wt', branch: 'sessions/x', worktree: true }] }; M.report(); return { checkoutId: p.id } }; M.answers['worktree.look'] = () => ({ why: null, branch: 'main', branches: [], changed: 0 })
  await w.hub.db.rows(`update segments set worktree=true, checkout_id='wt-gone' where thread_id=$1`, [one]); expect((await w.admin.say(one, 'again')).status).toBe(200); expect(M.last('worktree.create')).toMatchObject({ checkoutId: 'c2', again: true }); await w.admin.idle(one)
  expect((await put(id, { place: 'machine' })).status).toBe(400); expect((await put(id, { place: 'machine', checkoutId: 'c2' })).status).toBe(200); expect(await project(id)).toMatchObject({ place: 'machine', checkoutId: 'c2', key: 'repo2', path: '/code/rudder', repos: ['https://github.com/acme/rudder'] })
  expect((await w.admin.say(two, 'more')).status).toBe(200); await w.admin.idle(two); expect(M.last('run.start')).toMatchObject({ checkoutId: 'box:' + two, box: { key: 'box:' + id } })
})

test('sessions in boxes, several at once, with what the project says at that moment', async () => {
  const id = await make({ image: 'node:26' }); M.quick = false
  const [one, two] = await Promise.all([started(box(), id), started(box(), id)]), runs: any[] = await until('both', () => { const l = M.of('run.start'); return l.length === 2 ? l : null }), spec: BoxSpec = { repos: ['https://github.com/acme/boat.git'], image: 'node:26', setup: '', logins: null, key: 'box:' + id }
  for (const r of runs) { expect(r).toMatchObject({ checkoutId: 'box:' + r.threadId, box: spec }); expect(r.tools).toBeUndefined() }
  expect(await w.admin.thread(one)).toMatchObject({ box: true, path: '/home/agent', worktree: false, branch: null, projectId: id, target: { checkoutId: 'box:' + one } })
  const no = await M.ask(runs[0].runId, { tool: 'start_subsessions', input: { tasks: [{ name: 'x', prompt: 'y' }] } }); expect(no).toMatchObject({ ok: false, text: expect.stringContaining('box') })
  // A follow-up goes to the running turn, the next one is a turn of its own.
  M.answers['run.say'] = () => { throw new Error('not now') }; await until('running', async () => (await w.admin.thread(one)).run?.status === 'running'); await w.admin.ok('PUT', `/api/threads/${one}/queue`, { text: 'And this', actionId: act() }); expect(M.of('run.say')).toHaveLength(1)
  expect((await put(id, { image: null, setup: 'make', logins: ['personal', 'codex'] })).status).toBe(200); M.quick = true; for (const r of runs) M.finish(r.runId); await until('went on', () => M.of('run.start').length === 3); expect(M.last('run.start')).toMatchObject({ threadId: one, prompt: 'And this', nativeId: 'native-' + one, box: { image: null, setup: 'make', logins: ['personal', 'codex'] } }); await w.admin.idle(one); await w.admin.idle(two)
  // Cut short by a restart, it goes on.
  M.quick = false; await w.admin.ok('POST', `/api/threads/${two}/messages`, { text: 'long', actionId: act() }); const cut = M.last('run.start').runId; M.quick = true; M.finish(cut, 'interrupted'); await until('went on', () => M.last('run.start').runId !== cut); expect(M.last('run.start')).toMatchObject({ threadId: two, box: { key: 'box:' + id } }); await w.admin.idle(two)
  expect(await w.admin.ok('GET', `/api/threads/${one}/diff`)).toMatchObject({ branch: 'main' }); expect(M.last('checkout.diff').checkoutId).toBe('box:' + one)
  const files = (who: Client, c: string) => who.req('GET', `/api/machines/${M.id}/files?checkout=${c}&q=a`); expect((await files(w.admin, 'box:' + one)).body).toEqual({ files: ['a.ts'] }); expect((await files(w.admin, 'box')).body).toEqual({ files: [] }); expect((await files(w.admin, 'box:x')).status).toBe(404)
  // Without a project.
  const free = await started(box()); await w.admin.idle(free); expect(await w.admin.thread(free)).toMatchObject({ project: null, box: true }); expect(M.last('run.start').box).toEqual({ repos: [], image: null, setup: '', logins: null, key: 'free-' + (await w.admin.state()).me.id })
  // By a schedule, with the first login that is allowed.
  await put(id, { logins: ['work'] }); const rule = { projectId: id, name: 'Nightly', prompt: 'Look', rule: { kind: 'hours', every: 1, minute: 0 }, zone: 'UTC', permission: null, tidy: true, enabled: true }, t = { machineId: M.id, profileId: null, model: null }
  expect((await w.admin.req('POST', '/api/schedules', { ...rule, targets: [{ ...t, profileId: 'codex' }] })).status).toBe(409)
  const s = (await w.admin.ok('POST', '/api/schedules', { ...rule, targets: [t] })).id; await w.admin.ok('POST', `/api/schedules/${s}/run`, {}); const ran = await until('ran', async () => (await w.admin.state()).schedules[0].runs.find((r: any) => r.outcome === 'completed')); expect(await w.admin.thread(ran.threadId)).toMatchObject({ box: true, projectId: id, target: { profileId: 'work' } }); await w.admin.ok('DELETE', '/api/schedules/' + s)
})

test('what cannot be done yet, or not there, is refused plainly', async () => {
  const id = await make({ name: 'Limits' }); await put(id, { logins: ['work'] }); const said = async (r: Promise<any>) => { const x = await r; return [x.status, x.body.error] }
  expect(await said(begin(box(), id))).toEqual([403, expect.stringContaining('Personal is not among the logins')]); expect((await w.admin.state()).threads.some((t: any) => t.projectId === id)).toBe(false)
  expect((await said(begin(box('work'), id, w.admin, { worktree: { from: null } })))[1]).toContain('worktree'); expect((await said(begin({ ...box(), checkoutId: 'box:' + randomUUID() })))[0]).toBe(400)
  const one = await started(box('work'), id); await w.admin.idle(one)
  let back = await report(M, { boxes: { ready: false, why: 'Podman is missing.', list: [] } }); expect(await said(begin(box()))).toEqual([409, 'snotrock cannot run sessions in boxes. Podman is missing.']); expect((await said(w.admin.say(one, 'x')))[0]).toBe(409); await back()
  back = await report(M, { boxes: undefined }); expect(await said(begin(box()))).toEqual([409, 'Update the daemon on snotrock to run sessions in boxes.']); await back()
  await put(id, { logins: ['personal'] }); expect(await said(w.admin.say(one, 'x'))).toEqual([403, expect.stringContaining('Work is not among')])
})

test('another login in the same box', async () => {
  const id = await make({ name: 'Logins' }), one = await started(box(), id); await w.admin.idle(one); M.calls.length = 0
  const move = async (profileId: string) => { const h = await w.admin.ok('POST', `/api/threads/${one}/handoffs`, { machineId: M.id, profileId }); return { h, go: () => w.admin.req('POST', `/api/handoffs/${h.id}/commit`, { confirm: true, context: h.context, untracked: [], text: 'Go on', actionId: act() }) } }
  const a = await move('work'); expect(a.h).toMatchObject({ mode: 'native', blockers: [], context: '', inspection: null, sameHost: true, destination: '/home/agent' }); expect((await a.go()).status).toBe(200); await w.admin.idle(one)
  expect(M.last('run.start')).toMatchObject({ profileId: 'work', nativeId: 'native-' + one, checkoutId: 'box:' + one, prompt: 'Go on', box: { key: 'box:' + id } })
  const b = await move('codex'); expect(b.h).toMatchObject({ mode: 'portable', blockers: [] }); expect(b.h.context).toContain('same box'); expect((await b.go()).status).toBe(200); await w.admin.idle(one)
  const r = M.last('run.start'); expect(r).toMatchObject({ profileId: 'codex', checkoutId: 'box:' + one }); expect(r.nativeId).toBeNull(); expect(r.prompt).toContain('# Continued work'); expect(M.calls.some((c) => c.method.startsWith('handoff.'))).toBe(false)
  await put(id, { logins: ['codex'] }); expect((await move('work')).h.blockers).toEqual([expect.stringContaining('Work is not among')])
  await put(id, { logins: null }); const late = await move('personal'); await put(id, { logins: ['codex'] }); expect((await late.go()).status).toBe(403); expect((await w.admin.thread(one)).target.profileId).toBe('codex')
})

/** Like `send` and `receive` of a real daemon, with a few bytes. */
const road = (m: Machine, move: string, o: RequestInit = {}) => fetch(`${w.origin}/api/daemon/moves/${move}`, { headers: { authorization: `Bearer ${m.id}.${m.secret}` }, ...o }), sum = (b: string) => ({ bytes: b.length, sha256: sha(b) })
const send = (body: string, told = body) => async (p: any) => { const r = await road(M, p.move, { method: 'PUT', body }); if (!r.ok) throw new Error('not taken'); return sum(told) }, receive = async (p: any) => sum(await (await road(N, p.move)).text())
test('a box goes to another machine, and what stands in its way is said before', async () => {
  const id = await make({ name: 'Moves' }), one = await started(box(), id); await w.admin.idle(one); M.answers['box.look'] = () => ({ bytes: 2e9, left: ['boat/node_modules'], free: 1 }); N.answers['box.look'] = () => ({ bytes: 0, left: [], free: 9e9 })
  const prep = (profileId = 'personal') => w.admin.ok('POST', `/api/threads/${one}/handoffs`, { machineId: N.id, profileId }), go = (h: any, text = '') => w.admin.req('POST', `/api/handoffs/${h.id}/commit`, { confirm: true, context: h.context, untracked: [], text, actionId: act() }), rows = () => w.hub.db.rows('select source, target, done_at from moves where thread_id=$1', [one])
  expect(await prep()).toMatchObject({ mode: 'native', sameHost: false, blockers: [], box: { bytes: 2e9, left: ['boat/node_modules'] }, destination: '/home/agent' }); expect(await prep('codex')).toMatchObject({ mode: 'portable', context: expect.stringContaining('The box has moved to another machine, brainrock') })
  const stops = async (why: any[]) => { const h = await prep(); expect(h.blockers).toEqual(why); expect((await go(h)).status).toBe(409) }
  N.answers['box.look'] = () => ({ bytes: 0, left: [], free: 1e9 }); await stops(['brainrock has not enough disk space: the box needs about 2.0 GB, and 1.0 GB are free.']); N.answers['box.look'] = () => ({ bytes: 0, left: [], free: 9e9 })
  M.answers['box.look'] = () => { throw new Error('The image of this box has no tar.') }; await stops(['The image of this box has no tar.']); M.answers['box.look'] = () => ({ bytes: 5, left: [] })
  for (const [m, name] of [[M, 'snotrock'], [N, 'brainrock']] as const) {
    const was = m.inv, set = async (inv: Inventory) => { m.inv = inv; m.report(); await sleep(200) }
    await set({ ...was, moves: undefined }); await stops([`Update the daemon on ${name} to move sessions in boxes.`]); await set({ ...was, boxes: { ready: false, why: 'Podman is missing.', list: [] } }); await stops([`${name} cannot run sessions in boxes. Podman is missing.`]); await set(was)
  }
  await put(id, { logins: ['work'] }); await stops([expect.stringContaining('Personal is not among')]); await put(id, { logins: null })
  await M.down(); await stops(['snotrock is offline, so the box cannot be moved.']); await M.up(); await N.down(); await stops(['brainrock is offline.']); await N.up()
  // Only these two machines, each once, and only while it is under way.
  let move = ''; const codes: number[] = [], ask = async (m: Machine, method: string) => { const r = await road(m, move, { method, ...(method === 'PUT' ? { body: 'evil' } : {}) }); codes.push(r.status); await r.body?.cancel() }
  N.answers['box.receive'] = async (p) => { move = p.move; for (const [m, x] of [[M, 'GET'], [N, 'PUT'], [N, 'DELETE'], [M, 'PUT']] as const) await ask(m, x); codes.push((await fetch(`${w.origin}/api/daemon/moves/${move}`, { headers: { authorization: `Bearer ${N.id}.wrong` } })).status); const r = await road(N, move); await ask(N, 'GET'); return sum(await r.text()) }
  M.answers['box.send'] = async (p) => { const r = await send('the whole box')(p); await ask(M, 'PUT'); return r }; M.calls.length = N.calls.length = 0
  expect((await go(await prep(), 'Go on')).status).toBe(200); await w.admin.idle(one); expect(codes).toEqual([404, 404, 404, 409, 401, 409, 409]); await ask(N, 'GET'); expect(codes.at(-1)).toBe(404)
  expect(N.last('box.receive')).toEqual({ thread: one, move, box: { repos: ['https://github.com/acme/boat.git'], image: null, setup: '', logins: null, key: 'box:' + id } }); expect(N.last('run.start')).toMatchObject({ prompt: 'Go on', nativeId: 'native-' + one, checkoutId: 'box:' + one }); expect(M.of('run.start')).toEqual([]); expect(M.of('box.stop')).toEqual([{ thread: one }])
  await until('deleted', () => M.last('box.delete')); expect(M.last('box.delete')).toEqual({ thread: one, force: true }); await until('forgotten', async () => !(await rows()).length); expect((await project(id)).machineId).toBe(M.id); expect((await w.admin.thread(one)).target).toMatchObject({ machineId: N.id, checkoutId: 'box:' + one })
}, 120_000)
test('a move that fails changes nothing, and is tidied up on the machine it went to', async () => {
  const one = await started(box()); await w.admin.idle(one); for (const m of [M, N]) m.answers['box.look'] = () => ({ bytes: 5, left: [] })
  const go = async () => { const h = await w.admin.ok('POST', `/api/threads/${one}/handoffs`, { machineId: N.id, profileId: 'work' }); return w.admin.req('POST', `/api/handoffs/${h.id}/commit`, { confirm: true, context: h.context, untracked: [], text: '', actionId: act() }) }
  const fails = async (why: string) => { N.calls.length = 0; expect((await go())).toMatchObject({ status: 409, body: { error: `${why} The session is still on snotrock.` } }); await until('deleted', () => N.last('box.delete')); await until('forgotten', async () => !(await w.hub.db.rows('select 1 from moves where thread_id=$1', [one])).length); expect(M.of('box.delete')).toEqual([]); expect((await w.admin.thread(one)).target.machineId).toBe(M.id) }
  N.answers['box.receive'] = receive; M.answers['box.send'] = send('a box', 'another'); await fails('What arrived is not what was sent. Try again.')
  M.answers['box.send'] = () => { throw new Error('Files in the box changed.') }; await fails('Files in the box changed.')
  M.answers['box.send'] = send('a box'); N.answers['box.receive'] = async (p) => { const r = await road(N, p.move); await r.body!.cancel(); throw new Error('There is not enough disk space.') }; await fails('There is not enough disk space.')
  N.answers['box.receive'] = receive; await put(await make({ name: 'x' }), {}); M.answers['box.send'] = async (p) => { const r = await send('a box')(p); N.inv = { ...N.inv, boxes: { ready: false, why: 'Gone.', list: [] } }; N.report(); await sleep(200); return r }
  // Nothing can be deleted there now, so it waits.
  expect((await go()).body.error).toContain('brainrock cannot run sessions in boxes. Gone.'); expect(await w.hub.db.rows('select done_at from moves where thread_id=$1', [one])).toEqual([{ done_at: null }]); N.calls.length = 0; N.inv = { ...N.inv, boxes: { ready: true, list: [] } }; N.report(); await until('deleted', () => N.last('box.delete'))
  expect((await w.admin.say(one, 'still here')).status).toBe(200); await w.admin.idle(one); expect(M.last('run.start').threadId).toBe(one)
}, 120_000)

test('only some may work directly on a machine, and boxes are for everyone with access', async () => {
  expect((await access({ userId: samId, direct: true })).body.error).toContain('access to the machine first'); expect((await access({ userId: samId })).status).toBe(400); expect((await sam.req('POST', `/api/machines/${M.id}/access`, { userId: samId, direct: true })).status).toBe(404)
  for (const m of [M, N]) expect((await access({ userId: samId, allow: true }, m)).status).toBe(200); expect(await person()).toMatchObject({ effective: true, granted: true, direct: false }); expect((await sam.state()).machines.map((m: any) => m.direct)).toEqual([false, false]); expect((await w.admin.state()).machines[0].direct).toBe(true); expect((await access({ userId: (await w.admin.state()).me.id, direct: false })).status).toBe(409)
  const rule = { projectId: null, name: 'S', prompt: 'x', rule: { kind: 'hours', every: 1, minute: 0 }, zone: 'UTC', targets: [{ machineId: M.id, profileId: null, model: null }], permission: null, tidy: true, enabled: true }, u = `/api/machines/${M.id}`
  const all: [string, string, any?][] = [['POST', '/api/threads', { target: folder(), text: 'x', actionId: act() }], ['POST', '/api/threads', { target: folder('home'), text: 'x', actionId: act() }], ['POST', '/api/threads', { target: folder(), text: 'x', actionId: act(), worktree: { from: null } }], ['POST', '/api/projects', { machineId: M.id, checkoutId: 'c1' }], ['POST', '/api/schedules', rule],
    ['POST', u + '/projects', { name: 'x' }], ['POST', u + '/folders', { name: 'x' }], ['GET', u + '/folders'], ['GET', u + '/worktree?checkout=c1'], ['POST', u + '/worktrees', { fetch: false }], ['GET', u + '/files?checkout=c1&q=x']]
  M.calls.length = 0; for (const [me, p, b] of all) expect([p, (await sam.req(me, p, b)).status]).toEqual([p, 403]); expect(M.calls).toEqual([])
  const k = sam.socket(); await k.open(); k.ws.send(JSON.stringify({ t: 'term_open', machineId: M.id, cols: 80, rows: 20 })); await until('refused', () => k.msgs.some((m) => m.t === 'term_gone' && m.why === 'error')); expect(M.of('terminal.open')).toEqual([])
  const p = await make({ name: 'Sams' }, sam), inside = await started(box(), p, sam); await sam.idle(inside); expect((await put(p, { place: 'machine', checkoutId: 'c1' }, sam)).status).toBe(403)
  // Whose box it is stays with its owner.
  const back = await report(M, { boxes: { ready: true, list: [{ thread: inside, running: true, repos: [], ports: [3000] }] } }), boxes = async (c: Client) => (await c.state()).machines.find((m: any) => m.id === M.id).inventory.boxes.list; expect(await boxes(sam)).toHaveLength(1); expect(await boxes(w.admin)).toEqual([]); await back(); expect((await w.admin.req('GET', `${u}/files?checkout=box:${inside}&q=a`)).status).toBe(404); expect((await w.admin.req('POST', `/api/threads/${inside}/box/stop`, {})).status).toBe(404)
  // With it, all of that goes, until it is taken away.
  expect((await access({ userId: samId, direct: true })).status).toBe(200); expect(await person()).toMatchObject({ direct: true }); expect(await audit('direct.grant')).toMatchObject([{ target: M.id, detail: { user: samId } }])
  const old = await started(folder(), null, sam); await sam.idle(old); const plan = (await sam.ok('POST', '/api/schedules', rule)).id; k.ws.send(JSON.stringify({ t: 'term_open', machineId: M.id, cols: 80, rows: 20 })); await until('opened', () => M.of('terminal.open').length); await until('kept', () => M.last('terminal.keep')?.owners.includes(samId))
  const sys = await started(folder('home'), null, sam); await sam.idle(sys); expect(await audit('system.started')).toMatchObject([{ target: sys, detail: { machine: M.id } }])
  M.quick = false; const direct = await started(folder(), null, sam), boxy = await started(box(), p, sam); await until('running', async () => (await sam.thread(direct)).run?.status === 'running' && (await sam.thread(boxy)).run?.status === 'running'); await w.hub.db.rows(`insert into queued(thread_id,owner,segment_id,message) select id, owner, segment_id, '{"text":"later","actionId":"later-1","mode":"default","attachments":[],"files":[]}' from threads where id=$1`, [old])
  expect((await access({ userId: samId, direct: false })).status).toBe(200); await until('stopped', async () => (await sam.thread(direct)).lastStatus === 'cancelled'); expect((await sam.thread(boxy)).run.status).toBe('running'); await until('terminal ended', () => !M.last('terminal.keep').owners.includes(samId)); expect(await audit('direct.revoke')).toHaveLength(1)
  await until('not sent', async () => (await sam.thread(old)).pending[0]?.paused?.includes('only for sessions in boxes')); expect((await sam.events(old)).length).toBeGreaterThan(2); expect((await sam.ok('GET', `/api/threads/${old}/diff`)).branch).toBe('main')
  for (const [x, b] of [['messages', { text: 'x', actionId: act() }], ['handoffs', { machineId: M.id, profileId: 'work' }], ['handoffs', { machineId: N.id, profileId: 'work' }], ['queue/send', {}]] as const) expect([x, (await sam.req('POST', `/api/threads/${old}/${x}`, b)).status]).toEqual([x, 403]); expect((await sam.req('PUT', `/api/threads/${old}/queue`, { text: 'x', actionId: act() })).status).toBe(403)
  await sam.ok('POST', `/api/schedules/${plan}/run`, {}); expect((await until('failed', async () => (await sam.state()).schedules[0].runs.find((r: any) => r.status === 'failed'))).error).toContain('only for sessions in boxes'); await sam.ok('DELETE', '/api/schedules/' + plan)
  M.finish(M.of('run.start').find((r) => r.threadId === boxy).runId); expect(await sam.idle(boxy)).toBe('completed'); M.quick = true; expect((await sam.say(boxy, 'more')).status).toBe(200); await sam.idle(boxy); k.ws.close()
  // Gone with the access, and not back with it. Access through a group that lapsed for a moment does not count as taken away.
  await access({ userId: samId, direct: true }); await access({ userId: samId, allow: false }); await access({ userId: samId, allow: true }); expect(await person()).toMatchObject({ effective: true, direct: false })
  const db = w.hub.db; await access({ userId: samId, allow: false }); await access({ group: 'crew', allow: true }); await db.rows(`insert into user_groups values ($1,'crew',now()+interval '1 hour')`, [samId]); expect((await access({ userId: samId, direct: true })).status).toBe(200); expect(await person()).toMatchObject({ granted: false, direct: true })
  await db.rows(`update user_groups set expires_at=now()-interval '1 second' where user_id=$1`, [samId]); await w.hub.svc.enforce(); expect(await person()).toMatchObject({ effective: false, direct: false }); await db.rows(`update user_groups set expires_at=now()+interval '1 hour' where user_id=$1`, [samId]); expect(await person()).toMatchObject({ direct: true })
  await access({ group: 'crew', allow: false }); await access({ group: 'crew', allow: true }); expect(await person()).toMatchObject({ effective: true, direct: false })
}, 120_000)

test('a box goes with its session, unless work would be lost', async () => {
  const id = await make({ name: 'Gone' }), one = await started(box(), id), two = await started(box(), id), three = await started(box(), id); for (const t of [one, two, three]) await w.admin.idle(t)
  const del = (t: string, q = '') => w.admin.req('DELETE', `/api/threads/${t}${q}`), repos = [{ path: 'boat', branch: 'main', changed: 2, ahead: 1 }]
  M.answers['box.delete'] = (p) => p.force ? { gone: true, repos: [] } : { gone: false, repos }; const r = await del(one); expect(r).toMatchObject({ status: 409, body: { repos } }); expect(r.body.error).toContain('nowhere else'); expect(await w.admin.thread(one)).toBeTruthy()
  // No turn starts in a box that is being deleted.
  let go = () => {}; M.answers['box.delete'] = () => new Promise((ok) => { go = () => ok({ gone: false, repos }) }); M.calls.length = 0; const slow = del(one); await until('asked', () => M.of('box.delete').length); expect((await w.admin.say(one, 'x')).body.error).toContain('being deleted'); go(); expect((await slow).status).toBe(409); expect((await w.admin.say(one, 'x')).status).toBe(200); await w.admin.idle(one)
  M.answers['box.delete'] = () => { throw new Error('Podman does not answer.') }; expect(await del(one)).toMatchObject({ status: 502, body: { error: 'Podman does not answer.' } }); delete M.answers['box.delete']
  expect((await del(one, '?force=1')).status).toBe(200); expect(M.last('box.delete')).toEqual({ thread: one, force: true }); expect(await w.admin.thread(one)).toBeUndefined()
  // Stopping keeps it.
  await w.admin.ok('POST', `/api/threads/${two}/box/stop`, {}); expect(M.last('box.stop')).toEqual({ thread: two }); M.quick = false; await w.admin.say(two, 'x'); expect((await w.admin.req('POST', `/api/threads/${two}/box/stop`, {})).status).toBe(409); expect((await del(two)).status).toBe(409); await until('running', async () => (await w.admin.thread(two)).run?.status === 'running'); M.finish(M.last('run.start').runId); await w.admin.idle(two); M.quick = true
  // While the machine is away, only the record goes. Then the machine hears of every session that is left, whoever it belongs to and wherever it is now.
  await M.down(); expect((await del(three)).status).toBe(200); expect(M.of('box.delete').some((p) => p.thread === three)).toBe(false); await w.hub.db.rows('update threads set archived=true where id=$1', [two]); M.calls.length = 0
  let free = () => {}; M.answers['box.keep'] = () => new Promise((ok) => { free = () => ok({ ok: true }) }); await M.up(); await until('told', () => M.of('box.keep').length)
  const left = (await w.hub.db.rows(`select distinct t.id from threads t join segments s on s.thread_id=t.id where s.checkout_id='box:'||t.id and s.machine_id=$1`, [M.id])).map((x) => x.id); expect(M.last('box.keep').threads.toSorted()).toEqual(left.toSorted()); expect(left).toContain(two); expect(left).not.toContain(three); expect((await w.hub.db.rows('select distinct owner from threads where id=any($1)', [left])).length).toBe(2)
  // A box made meanwhile is not in that list, so its first turn waits.
  const fresh = started(box(), id); await sleep(400); expect(M.of('run.start')).toEqual([]); free(); await w.admin.idle(await fresh); expect(M.of('run.start')).toHaveLength(1); M.report(); await sleep(200); expect(M.of('box.keep')).toHaveLength(1)
  // Not before the machine can tell what its boxes hold. Boxes of its old entry are in the list after it was enrolled again.
  await N.down(); N.inv = { ...N.inv, boxes: { ready: false, list: [] } }; N.calls.length = 0; await N.up(); await sleep(300); expect(N.of('box.keep')).toEqual([]); N.inv = { ...N.inv, boxes: { ready: true, list: [] } }; N.report(); await until('told', () => N.of('box.keep').length); expect(N.last('box.keep').threads).not.toContain(two)
  await w.admin.ok('DELETE', `/api/machines/${M.id}`); await N.down(); N.calls.length = 0; await N.up(); await until('told', () => N.of('box.keep').length); expect(N.last('box.keep').threads).toContain(two)
}, 120_000)
