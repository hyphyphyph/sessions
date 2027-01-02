// What people have goes on when a new version comes: sessions of every kind are begun with an old one, then the hub is replaced, and later the daemon, as it happens for real.
// Usage: git worktree add /tmp/old <commit> && ln -s "$PWD/node_modules" /tmp/old/node_modules && (cd /tmp/old && node scripts/build.mjs) && pnpm build && OLD=/tmp/old tsx tests/upgrade.check.ts
import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Client, git, sleep, until, world } from './fixture.ts'
import { IMAGE, Machine, podman } from './machine.ts'
assert(process.env.OLD && existsSync(join(process.env.OLD, 'dist/download/sessions.mjs')), 'Set OLD to a built copy of the old version')
const t0 = Date.now(), ok = (m: string) => console.log(`ok  ${((Date.now() - t0) / 1000).toFixed(1)}s  ${m}`), w = await world({ machines: ['snotrock'], old: process.env.OLD })
try {
  { const x = new Machine(); await x.init(); await x.close() } // has the image for boxes made
  Object.assign(w.machines.snotrock!.env, { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR, SESSIONS_BOX_IMAGE: IMAGE, SESSIONS_BOX_MEMORY: '2g' }); w.machines.snotrock!.proc!.kill('SIGTERM'); await until('stopped', () => w.machines.snotrock!.proc!.exitCode !== null || w.machines.snotrock!.proc!.signalCode !== null); await w.run('snotrock')
  const c = w.admin, m = w.machines.snotrock!, base = await w.target('snotrock'), act = () => 'a-' + Math.random(), sam = await new Client(w.origin).login('sam'), samId = (await sam.state()).me.id
  await c.ok('POST', `/api/machines/${m.id}/access`, { userId: samId, allow: true, direct: true })
  const project = (await c.ok('POST', '/api/projects', { machineId: m.id, checkoutId: base.checkoutId })).id as string
  const begin = (text: string, o: any = {}, who = c) => who.ok('POST', '/api/threads', { target: { ...base, ...o.target }, projectId: o.project === undefined ? project : o.project, text, actionId: act(), permission: o.permission === undefined ? 'all' : o.permission, worktree: o.tree ? { from: null } : null }).then((r: any) => r.id as string)
  const s: Record<string, string> = {}
  s.folder = await begin('!say hello folder'); await c.idle(s.folder)
  s.tree = await begin('!write kept.txt from-before\n!say hello tree', { tree: true }); await c.idle(s.tree)
  s.home = await begin('!say hello home', { target: { checkoutId: 'home' }, project: null }); await c.idle(s.home)
  s.box = await begin('!write kept.txt in-the-box\n!say hello box', { target: { checkoutId: 'box' }, project: null }); assert.equal(await c.idle(s.box), 'completed')
  s.codex = await begin('!say hello codex', { target: { profileId: 'codex' } }); await c.idle(s.codex)
  s.loose = await begin('!say hello without a project', { project: null }); await c.idle(s.loose)
  s.sam = await begin('!say hello sam', { project: null }, sam); await sam.idle(s.sam)
  s.parent = await begin('!tool start_subsessions ' + JSON.stringify({ tasks: [{ name: 'Alpha', prompt: '!write a.txt one' }] }), { tree: true }); await until('sub-session', async () => (await c.thread(s.parent!)).subs?.[0]?.status === 'merged' && !(await c.thread(s.parent!)).run, 30_000)
  s.filed = await begin('!say archived'); await c.idle(s.filed); await c.ok('PATCH', `/api/threads/${s.filed}`, { archived: true }).catch(() => {})
  const sched = (await c.ok('POST', '/api/schedules', { projectId: project, name: 'Nightly', prompt: '!say nightly', rule: { kind: 'hours', every: 6, minute: 0 }, zone: 'UTC', targets: [{ machineId: m.id, profileId: null, model: null }], permission: null, tidy: true, enabled: true })).id
  s.long = await begin('!say started\n!sleep 9000\n!say survived the hub'); s.asks = await begin('!run echo allowed > allowed.txt\n!say went on', { permission: null, tree: true }); const a = await c.ask(s.asks); await until('runs', async () => (await c.thread(s.long!)).run?.status === 'running')
  const view = async (who = c) => { const x = await who.state(); return { threads: Object.fromEntries(x.threads.map((t: any) => [t.id, t])) as Record<string, any>, projects: x.projects } }, was = await view(), wasSam = await view(sam), talk = async () => Object.fromEntries(await Promise.all(Object.entries(s).filter(([k]) => !['long', 'asks', 'sam'].includes(k)).map(async ([k, id]) => [k, JSON.stringify(await c.events(id))]))), said = await talk()
  ok(`with the old version: ${Object.keys(was.threads).length + 1} sessions, one running and one waiting for an answer`)

  const KEEPS = ['title', 'project', 'projectId', 'pinned', 'archived', 'path', 'branch', 'worktree', 'parentId', 'target', 'permission', 'tidied', 'model']
  const same = async (who: Client, old: typeof was, skip: string[] = []) => { const now = await view(who); assert.deepEqual(Object.keys(now.threads).sort(), Object.keys(old.threads).sort()); for (const [id, t] of Object.entries(old.threads)) if (!skip.includes(id)) for (const k of KEEPS) assert.deepEqual(now.threads[id][k], t[k], `${t.title}: ${k}`); for (const p of old.projects) for (const k of Object.keys(p)) assert.deepEqual(now.projects.find((x: any) => x.id === p.id)?.[k], p[k], 'project: ' + k) }
  const goesOn = async (when: string) => {
    for (const k of ['folder', 'tree', 'home', 'codex', 'loose', 'parent', 'sam', 'box']) {
      const who = k === 'sam' ? sam : c, id = s[k]!, n = (await who.events(id)).filter((e) => e.body.type === 'run_finished').length, r = await who.say(id, `!say ${when} ${k}`); assert.equal(r.status, 200, `${k}: ${JSON.stringify(r.body)}`)
      await until(k + ' answered', async () => (await who.events(id)).filter((e) => e.body.type === 'run_finished').length > n); assert.equal(await who.idle(id), 'completed', k); const t = await who.text(id); assert.match(t, new RegExp(`${when} ${k}`)); assert.match(t, /turn [2-9]/, `${k} has forgotten what came before`)
    }
    assert.equal(readFileSync(join((await c.thread(s.tree!)).path, 'kept.txt'), 'utf8').trim(), 'from-before'); assert((await c.ok('GET', `/api/threads/${s.tree}/diff`)).files.some((f: any) => f.path === 'kept.txt'))
    assert.equal((await c.say(s.box!, '!run cat kept.txt')).status, 200); assert.equal(await c.idle(s.box!), 'completed'); assert((await c.events(s.box!)).some((e) => e.body.type === 'tool_finished' && /in-the-box/.test(e.body.output ?? '')))
    const fresh = await begin(`!say new ${when}`, { tree: true }); assert.equal(await c.idle(fresh), 'completed'); const his = await begin('!say his', { project: null }, sam); assert.equal(await sam.idle(his), 'completed')
  }
  const online = () => until('online', async () => (await c.state()).machines[0].online, 30_000)

  await w.upgradeHub(); await online(); await same(c, was, [s.long, s.asks]); await same(sam, wasSam); assert.deepEqual(await talk(), said); ok('new hub, old daemon: every session and project is there as before, word for word')
  assert.equal((await c.state()).machines[0].direct, true); assert.equal((await sam.state()).machines[0].direct, true); ok('who could use the machine still can')
  await c.ok('POST', `/api/approvals/${a.approvalId}`, { decision: 'allow' }); assert.equal(await c.idle(s.asks), 'completed'); assert(existsSync(join((await c.thread(s.asks)).path, 'allowed.txt'))); await until('long one', async () => (await c.text(s.long!)).includes('survived the hub')); assert.equal(await c.idle(s.long), 'completed'); ok('the running turn finished, and the waiting one got its answer')
  await goesOn('hub'); ok('all of them go on with the old daemon')

  s.long = await begin('!say started\n!sleep 9000\n!say survived the daemon'); s.asks = await begin('!run echo allowed > allowed.txt\n!say went on', { permission: null, tree: true }); const b = await c.ask(s.asks); await until('runs', async () => (await c.thread(s.long!)).run?.status === 'running')
  const mid = await view(); await w.upgrade('snotrock'); await online(); await same(c, mid, [s.long, s.asks]); ok('new daemon: everything is still as before')
  await c.ok('POST', `/api/approvals/${b.approvalId}`, { decision: 'allow' }); assert.equal(await c.idle(s.asks), 'completed'); await until('long one', async () => (await c.text(s.long!)).includes('survived the daemon')); assert.equal(await c.idle(s.long), 'completed'); ok('a turn begun by the old daemon finished under the new one, and the other got its answer')
  await goesOn('daemon'); ok('all of them go on')
  const h = await c.ok('POST', `/api/threads/${s.folder}/handoffs`, { machineId: m.id, profileId: 'work' }); assert.deepEqual([h.mode, h.blockers], ['native', []]); await c.ok('POST', `/api/handoffs/${h.id}/commit`, { confirm: true, context: '', untracked: [], text: '!say other login', actionId: act() }); await c.idle(s.folder); assert.match(await c.text(s.folder), /Carried over/); ok('an old session changes its login')
  await c.ok('POST', `/api/schedules/${sched}/run`, {}); await until('schedule', async () => (await c.state()).schedules[0].runs.some((x: any) => x.outcome === 'completed')); ok('the old schedule runs')
  const kid = (await c.thread(s.parent)).subs[0].threadId; assert.equal((await c.say(kid, '!write a2.txt two')).status, 200); await until('merged again', async () => existsSync(join((await c.thread(s.parent!)).path, 'a2.txt')), 30_000); ok('an old sub-session goes on and merges into its parent')
  assert.equal(git(m.repo, 'status', '--porcelain'), ''); await sleep(200)
} catch (e) { console.error(e, w.machines.snotrock?.log.slice(-1500)); process.exitCode = 1 } finally {
  const d = w.machines.snotrock?.env.SESSIONS_DATA_DIR; if (d) for (const l of podman('ps', '-a', '--filter', `label=jibjarb.data=${d}`, '--format', '{{.Names}}').split('\n').filter(Boolean)) podman('rm', '-f', '-t', '0', l); await w.close()
}
process.exit()
