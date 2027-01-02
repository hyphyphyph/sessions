// A terminal on a machine: a real shell, for its owner only, that survives the browser and the hub.
import { afterAll, beforeAll, expect, test } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { runProcesses } from '../packages/daemon/env.ts'
import { Client, sleep, until, world, type World } from './fixture.ts'
let w: World, id = ''
beforeAll(async () => { w = await world({ machines: ['snotrock'] }); id = w.machines.snotrock!.id; writeFileSync(join(w.machines.snotrock!.dir, '.bash_profile'), "PS1='$ '\n") }, 60_000)
afterAll(async () => { await w?.close() })
let at = 0
/** Shows a terminal the way the page does. `ack` off: a browser that does not keep up. */
async function look(c: Client, ack = true) {
  const s = c.socket(); await s.open(); const say = (m: object) => s.ws.send(JSON.stringify({ machineId: id, ...m }))
  const mine = () => s.msgs.filter((m: any) => m.machineId === id) as any[], out = () => { const l = mine(), i = l.findLastIndex((m) => m.reset); return l.slice(Math.max(0, i)).filter((m) => m.t === 'term').map((m) => m.data).join('') }
  s.ws.on('message', (r) => { const m = JSON.parse(r.toString()); if (ack && m.t === 'term' && m.data) say({ t: 'term_seen', n: m.data.length }) })
  return { s, say, mine, out, open: (cols = 90, rows = 25) => say({ t: 'term_open', cols, rows }), type: (data: string) => say({ t: 'term_in', data }), last: (t: string) => mine().filter((m) => m.t === t).at(-1),
    run: async (cmd: string) => { await until('open', () => mine().some((m) => m.reset)); const k = `done${++at}x`; say({ t: 'term_in', data: `${cmd}; echo "${k.slice(0, 4)}""${k.slice(4)}"\r` }); await until(cmd, () => out().includes(k)); return out() } }
}
const opened = async () => (await w.admin.ok('GET', '/api/audit')).filter((a: any) => a.action === 'terminal.opened').length

test('a real shell in the home directory, which goes on without the browser', async () => {
  const a = await look(w.admin); a.open(); await until('prompt', () => a.out().includes('$ ')); expect(a.last('term') && a.mine()[0]).toMatchObject({ reset: true, fresh: true })
  const o = await a.run('pwd; stty size; tty; echo é😀 $TERM; test -t 0 && echo is-a-tty; echo key=$ANTHROPIC_API_KEY.'); expect(o).toContain(w.machines.snotrock!.dir + '\r\n'); expect(o).toContain('25 90'); expect(o).toContain('/dev/pts/'); expect(o).toContain('é😀 xterm-256color'); expect(o).toContain('is-a-tty'); expect(o).toContain('key=.')
  a.say({ t: 'term_size', cols: 120, rows: 40 }); await until('resized', async () => (await a.run('stty size')).includes('40 120'))
  a.type('sleep 30\r'); await sleep(300); a.type('\x03'); await a.run('true')
  await a.run('MARK=kept'); a.type('sleep 1; echo late-$MARK\r'); await sleep(100); a.s.ws.close(); await sleep(1500)
  const c = await look(w.admin); c.open(100, 30); await until('all of it again', () => c.out().includes('late-kept')); expect(c.last('term').fresh).toBeFalsy(); expect(c.mine()[0].fresh).toBe(false); expect(await c.run('echo $MARK; stty size')).toContain('30 100'); expect(await opened()).toBe(1)
  // One place at a time.
  const d = await look(w.admin); d.open(); await until('taken', () => c.last('term_gone')?.why === 'taken'); await until('moved', () => d.out().includes('late-kept')); c.type('echo from-the-old-one\r'); await d.run('true'); expect(d.out()).not.toContain('from-the-old-one')
  d.type('exit 3\r'); expect((await until('ended', () => d.last('term_end'))).code).toBe(3); d.open(); await until('a new one', () => d.mine().some((m) => m.fresh)); await d.run('true'); expect(await opened()).toBe(2)
  // Closing it ends what runs in it.
  d.type('sleep 4711\r'); await sleep(300); d.say({ t: 'term_close' }); await until('closed', () => d.mine().filter((m) => m.t === 'term_end').length === 2); await until('gone', () => !running('sleep 4711'))
}, 40_000)
const running = (cmd: string) => { try { return !!execFileSync('pgrep', ['-fx', cmd]).length } catch { return false } }

test('a flood of output waits for the browser, and sessions go on meanwhile', async () => {
  const a = await look(w.admin, false); a.open(); await until('prompt', () => a.out().includes('$ ')); a.type('yes | head -c 20000000; echo the-end\r'); await sleep(1500)
  const got = a.out().length; expect(got).toBeGreaterThan(300_000); expect(got).toBeLessThan(700_000); await w.admin.idle(await w.admin.start(await w.target('snotrock'), 'Hello')); expect(a.out().length).toBe(got)
  a.say({ t: 'term_seen', n: got }); await until('more', () => a.out().length > got); a.s.ws.close()
  // Without anyone looking it does not wait.
  await sleep(1500); const c = await look(w.admin); c.open(); await until('ended', () => c.out().includes('the-end'), 30_000); expect(c.mine()[0].data.length).toBeLessThan(400_001); c.say({ t: 'term_close' }); await until('closed', () => c.last('term_end')); c.s.ws.close()
}, 120_000)

test('only with access, separate for each person, and ended when access ends', async () => {
  const sam = await new Client(w.origin).login('sam'), samId = (await sam.state()).me.id, s = await look(sam); s.open(); expect((await until('refused', () => s.last('term_gone'))).why).toBe('error'); s.type('touch ~/sam\r')
  const bad = await look(sam); bad.say({ t: 'term_open', cols: 1e9, rows: 2 }); await until('closed', () => bad.s.code === 4400)
  const grant = (allow: boolean) => w.admin.ok('POST', `/api/machines/${id}/access`, { userId: samId, allow, ...(allow ? { direct: true } : {}) })
  await grant(true); const a = await look(w.admin); a.open(); await a.run('echo mine'); s.open(); await s.run('echo theirs'); expect(s.out()).not.toContain('mine'); expect(a.out()).not.toContain('theirs'); expect(existsSync(join(w.machines.snotrock!.dir, 'sam'))).toBe(false)
  const tag = (await s.run('echo tag=$SESSIONS_RUN_ID')).match(/tag=(terminal-[0-9a-f-]+)/)![1]!; await s.run('(setsid sleep 4712 &)'); expect(runProcesses(tag).length).toBeGreaterThan(1)
  await grant(false); await until('ended', () => s.last('term_end')); await until('all gone', () => !runProcesses(tag).length); await a.run('echo still'); expect(a.last('term_end')).toBeUndefined()
  // Also when access ends while the hub cannot tell the machine, and nobody is looking.
  await grant(true); const s2 = await look(sam); s2.open(); const two = (await s2.run('echo tag=$SESSIONS_RUN_ID')).match(/tag=(terminal-[0-9a-f-]+)(?![\s\S]*tag=terminal)/)![1]!; expect(two).not.toBe(tag); s2.s.ws.close()
  await w.restartHub(async () => { const { Client: Pg } = (await import('pg')).default, c = new Pg({ connectionString: w.cfg.DATABASE_URL }); await c.connect(); await c.query('delete from direct_grants where user_id=$1', [samId]); await c.end() }); await until('gone after the restart', () => !runProcesses(two).length, 15_000)
  // Mine went on through the restart of the hub.
  const m = await look(w.admin); await until('online', async () => (await w.admin.state()).machines[0].online); m.open(); await until('still there', () => m.out().includes('still')); m.say({ t: 'term_close' }); await until('closed', () => m.last('term_end'))
}, 50_000)
