// A terminal in the box of a session: for its owner only, on a desktop and on a phone, and never on the machine itself. With real containers.
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { chromium, type Browser, type Page } from 'playwright'
import { runProcesses } from '../packages/daemon/env.ts'
import { Client, sleep, until, world, type World } from './fixture.ts'
import { able, haveImage, IMAGE, inspect, podman } from './machine.ts'
const shots = join(import.meta.dirname, '../test-results'), errors: string[] = []
let w: World, b: Browser, machineId = '', id = '', at = 0

describe.skipIf(!able)('a terminal in a box', () => {
  const m = () => w.machines.snotrock!, data = () => join(m().dir, 'data')
  const restart = async (env: Record<string, string> = {}) => { const p = m().proc!; p.kill('SIGTERM'); await until('ended', () => p.exitCode !== null || p.signalCode !== null); Object.assign(m().env, env); await w.run('snotrock') }
  const begin = async (c: Client, project: string, text: string) => { const r = await c.ok('POST', '/api/threads', { target: { machineId, checkoutId: 'box', profileId: 'personal' }, projectId: project, text, permission: 'all', actionId: 'a-' + crypto.randomUUID() }); await c.idle(r.id); return r.id as string }
  const project = async (c: Client, name: string) => (await c.ok('POST', '/api/projects', { machineId, name, repos: ['https://git.test/two.git'] })).id as string
  beforeAll(async () => {
    haveImage(); mkdirSync(shots, { recursive: true }); w = await world({ machines: ['snotrock'] }); b = await chromium.launch(); machineId = m().id
    await restart({ SESSIONS_BOX_IMAGE: IMAGE, SESSIONS_BOX_MS: '300', ...(process.env.XDG_RUNTIME_DIR ? { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR } : {}) })
    await until('boxes', async () => (await w.admin.state()).machines[0].inventory.boxes?.ready); id = await begin(w.admin, await project(w.admin, 'Boat'), 'Look at the boat')
  }, 300_000)
  afterAll(async () => { await b?.close(); const l = w ? podman('ps', '-aq', '--filter', `label=jibjarb.data=${data()}`).split('\n').filter(Boolean) : []; for (const x of l) podman('rm', '-f', '-t', '0', x); await w?.close() }, 60_000)

  async function look(c: Client, of: string | null = id) {
    const thread = of ?? undefined
    const s = c.socket(); await s.open(); const say = (x: object) => s.ws.send(JSON.stringify({ machineId, threadId: thread, ...x }))
    const mine = () => s.msgs.filter((x: any) => x.machineId === machineId && x.threadId === thread) as any[], out = () => { const l = mine(); return l.slice(Math.max(0, l.findLastIndex((x) => x.reset))).filter((x) => x.t === 'term').map((x) => x.data).join('') }
    s.ws.on('message', (r) => { const x = JSON.parse(r.toString()); if (x.t === 'term' && x.data) say({ t: 'term_seen', n: x.data.length }) })
    return { s, say, mine, out, open: () => say({ t: 'term_open', cols: 90, rows: 25 }), type: (d: string) => say({ t: 'term_in', data: d }), last: (t: string) => mine().filter((x) => x.t === t).at(-1),
      run: async (cmd: string) => { await until('open', () => mine().some((x) => x.reset)); const k = `done${++at}x`, n = out().length; say({ t: 'term_in', data: `${cmd}; echo "${k.slice(0, 4)}""${k.slice(4)}"\r` }); await until(cmd, () => out().includes(k), 15_000); return out().slice(n) } }
  }
  const tagOf = async (t: Awaited<ReturnType<typeof look>>) => (await t.run('echo tag=$SESSIONS_RUN_ID.')).match(/tag=(terminal-[0-9a-f-]+)\./)![1]!

  test('a real shell in the box, which goes on without anyone looking and is cleaned up after', async () => {
    const a = await look(w.admin); a.open(); const o = await a.run('pwd; stty size; tty; hostname; echo é😀 $TERM $0; git log --oneline | wc -l')
    expect(o).toContain('/home/agent/two\r\n'); expect(o).toContain('25 90'); expect(o).toContain('/dev/pts/'); expect(o).toContain('\nbox\r\n'); expect(o).toContain('é😀 xterm-256color bash')
    // Nothing of the machine is there, and no secrets of the daemon.
    const env = await a.run(`env; ls ${m().dir} ${data()}`); expect(env).not.toMatch(/sk-ant/); expect(env).toMatch(/No such file/); expect(readFileSync(`/proc/${runProcesses(await tagOf(a))[0]}/cmdline`, 'latin1')).not.toContain('sk-ant')
    a.say({ t: 'term_size', cols: 120, rows: 40 }); await until('resized', async () => (await a.run('stty size')).includes('40 120'))
    a.type('sleep 30\r'); await sleep(300); a.type('\x03'); await a.run('true')
    // Podman would keep Ctrl+P to itself. The shell shows the last command with it.
    await a.run('echo before'); a.type('\x10'); await until('the command before', () => (a.out().match(/echo before/g) ?? []).length >= 2, 3000).catch(() => { throw new Error(JSON.stringify(a.out().slice(-600))) }); a.type('\x03')
    await a.run('MARK=kept; echo x > mine.txt'); await until('the change is seen', async () => (await w.admin.state()).machines[0].inventory.boxes.list.find((x: any) => x.thread === id)?.repos[0]?.changed === 1, 60_000) // on a busy machine it is asked less often
    a.type('sleep 1; echo late-$MARK\r'); await sleep(100); a.s.ws.close(); await sleep(1500)
    const c = await look(w.admin); c.open(); await until('all of it again', () => c.out().includes('late-kept')); expect(c.mine()[0].fresh).toBe(false)
    // The agent works in the same box meanwhile.
    await w.admin.say(id, '!run cat two/mine.txt'); await w.admin.idle(id); expect(JSON.stringify(await w.admin.events(id))).toContain('"output":"x\\n"'); await c.run('echo still-$MARK')
    const tag = await tagOf(c); await c.run('sleep 4713 & true'); c.say({ t: 'term_close' }); await until('ended', () => c.last('term_end')); await until('nothing left', () => !runProcesses(tag).length); expect(inspect(id, '{{.State.Running}}')).toBe('true')
    const log = (await w.admin.ok('GET', '/api/audit')).filter((x: any) => x.action === 'terminal.opened'); expect(log).toHaveLength(1)
  }, 200_000)

  test('only for the owner of the session, and it ends with their access. Never on the machine itself', async () => {
    const sam = await new Client(w.origin).login('sam'), samId = (await sam.state()).me.id, grant = (allow: boolean) => w.admin.ok('POST', `/api/machines/${machineId}/access`, { userId: samId, allow }), refused = async (t: Awaited<ReturnType<typeof look>>) => { t.open(); return (await until('refused', () => t.last('term_gone'))).message as string }
    expect(await refused(await look(sam))).toMatch(/not available/); await grant(true)
    expect(await refused(await look(sam))).toMatch(/no box/) // the session of somebody else
    expect(await refused(await look(sam, null))).toMatch(/only for sessions in boxes/) // the machine itself
    const plain = await w.admin.start(await w.target('snotrock'), 'Not in a box'); await w.admin.idle(plain); expect(await refused(await look(w.admin, plain))).toMatch(/no box/)
    const own = await begin(sam, await project(sam, 'Raft'), 'Look at the raft'), s = await look(sam, own); s.open(); const tag = await tagOf(s); await s.run('(setsid sleep 4714 &)')
    const a = await look(w.admin); a.open(); await a.run('echo mine'); expect(s.out()).not.toContain('mine')
    await grant(false); await until('ended', () => s.last('term_end')); await until('all gone', () => !runProcesses(tag).length); await a.run('echo on'); expect(a.last('term_end')).toBeUndefined(); a.say({ t: 'term_close' }); await until('closed', () => a.last('term_end'))
  }, 120_000)

  test('a box that was stopped is started for it, stays while it is used, and stops some time after', async () => {
    await restart({ SESSIONS_BOX_IDLE_MS: '2500' }); await w.admin.ok('POST', `/api/threads/${id}/box/stop`, {}); expect(inspect(id, '{{.State.Running}}')).toBe('false')
    const a = await look(w.admin); a.open(); await a.run('sleep 5; echo awake'); expect(inspect(id, '{{.State.Running}}')).toBe('true')
    await w.admin.ok('POST', `/api/threads/${id}/box/stop`, {}); await until('ended', () => a.last('term_end')); a.open(); await until('a new one', () => a.mine().filter((x) => x.fresh).length === 2); await a.run('true')
    a.type('exit\r'); await until('left', () => a.mine().filter((x) => x.t === 'term_end').length === 2); await until('stops', () => inspect(id, '{{.State.Running}}') === 'false', 20_000); await restart({ SESSIONS_BOX_IDLE_MS: '1800000' })
  }, 120_000)

  test('in the browser, on a desktop and on a phone', async () => {
    const go = async (phone: boolean) => {
      const p = await (await b.newContext({ viewport: phone ? { width: 390, height: 844 } : { width: 1280, height: 800 }, colorScheme: 'dark', hasTouch: phone, isMobile: phone, reducedMotion: 'reduce', permissions: ['clipboard-read', 'clipboard-write'] })).newPage(); p.setDefaultTimeout(15_000); p.on('pageerror', (e) => errors.push(e.message)); p.on('console', (x) => { if (x.type() === 'error' && !/status of 401/.test(x.text())) errors.push(x.text()) })
      await p.goto(w.origin); await p.getByRole('link', { name: /Sign in/ }).click(); await p.getByRole('link', { name: 'Derek McTavish' }).click(); await p.locator('.app .main').waitFor(); await p.goto(`${w.origin}/s/${id}`); await p.locator('.request').first().waitFor(); return p
    }
    const text = (p: Page) => p.locator('.xterm-rows').innerText().then((t) => t.replaceAll('\u00a0', ' ')), shows = (p: Page, s: string) => until(s, async () => (await text(p)).includes(s), 15_000)
    const p = await go(false); await p.getByRole('link', { name: 'Terminal', exact: true }).click(); await p.waitForURL(`**/s/${id}/terminal`); await shows(p, 'You are in the box'); await p.keyboard.type('ls --color=always -la; git status -sb'); await p.keyboard.press('Enter'); await shows(p, 'mine.txt'); await sleep(200); await p.screenshot({ path: join(shots, '300-box-terminal.png') })
    await p.getByRole('link', { name: 'Back to session' }).click(); await p.locator('.request').first().waitFor()
    // On a phone it is in the menu of the session and behind the name of its box.
    const q = await go(true); await q.getByRole('button', { name: /^Box/ }).tap(); await q.getByRole('dialog').getByRole('button', { name: 'Terminal' }).waitFor(); await sleep(200); await q.screenshot({ path: join(shots, '301-box-sheet-phone.png') }); await q.keyboard.press('Escape'); await q.getByRole('dialog').waitFor({ state: 'detached' })
    await q.getByRole('button', { name: 'Session options' }).tap(); await q.getByRole('link', { name: 'Terminal in the box' }).tap(); await q.waitForURL(`**/s/${id}/terminal`); await shows(q, 'mine.txt')
    await q.getByRole('button', { name: 'Ctrl' }).tap(); await q.keyboard.type('l'); await q.evaluate(() => navigator.clipboard.writeText('echo pasted-$((40+2))')); await q.getByRole('button', { name: 'Paste' }).tap(); await shows(q, 'pasted-$'); await q.keyboard.press('Enter'); await shows(q, 'pasted-42'); await q.getByRole('button', { name: 'Copy' }).tap(); await q.getByText('The text on the screen is copied.').waitFor(); expect(await q.evaluate(() => navigator.clipboard.readText())).toContain('pasted-42')
    // A finger scrolls back through the output.
    await q.keyboard.type('clear; seq 1 200'); await q.keyboard.press('Enter'); await shows(q, '200'); await sleep(300); const cdp = await q.context().newCDPSession(q), touch = (type: string, y?: number) => cdp.send('Input.dispatchTouchEvent', { type: type as any, touchPoints: y === undefined ? [] : [{ x: 180, y }] })
    const drag = async () => { await touch('touchStart', 300); for (let y = 320; y <= 600; y += 20) { await touch('touchMove', y); await sleep(16) } await touch('touchEnd') }
    await drag(); await until('earlier lines', async () => !(await text(q)).includes('200'), 3000)
    await q.keyboard.type("clear; printf '\\e[?1049hfull'; read -rsn3 k; printf '\\e[?1049l'; printf 'got-%q\\n' \"$k\""); await q.keyboard.press('Enter'); await until('fills the screen', async () => /^full/.test((await text(q)).trim())); await drag(); await shows(q, "got-$'\\E[A'") // as with a wheel
    // With its keyboard open less is left, and the keys stay above it.
    await q.keyboard.type('#'); await q.setViewportSize({ width: 390, height: 480 }); await sleep(400); const keys = (await q.getByRole('toolbar', { name: 'Keys' }).boundingBox())!; expect(Math.round(keys.y + keys.height)).toBe(480); expect(await q.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true); await q.screenshot({ path: join(shots, '302-box-terminal-phone.png') })
    await q.setViewportSize({ width: 390, height: 844 }); await sleep(300); await q.screenshot({ path: join(shots, '303-box-terminal-phone.png') })
    await q.getByRole('link', { name: 'Back to session' }).tap(); await q.locator('.request').first().waitFor(); expect(await q.evaluate(() => document.documentElement.style.getPropertyValue('--seen'))).toBe('')
    // The box goes with its session, and the page says so.
    await p.goto(`${w.origin}/s/${id}/terminal`); await shows(p, '#'); await w.admin.ok('DELETE', `/api/threads/${id}?force=1`); await p.getByText(/not available/).waitFor(); expect(existsSync(join(data(), 'boxes', id))).toBe(false); expect(errors.filter((x) => !/404/.test(x))).toEqual([])
  }, 120_000)
})
