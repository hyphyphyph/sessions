import { afterAll, beforeAll, expect, test } from 'vitest'
import { spawn } from 'node:child_process'
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { Client, sleep, until, world, type World } from './fixture.ts'
let w: World, supervise = true
const tmp = mkdtempSync(join(tmpdir(), 'sessions-update-')), served = join(tmp, 'download'), bin = join(tmp, 'bin'), broken = join(tmp, 'npm-broken'), client = join(served, 'sessions.mjs')
beforeAll(async () => {
  cpSync(join(import.meta.dirname, '../dist/download'), served, { recursive: true }); appendFileSync(client, '\n// first\n'); mkdirSync(bin)
  // Neither the registry nor this machine's own systemd is touched.
  writeFileSync(join(bin, 'npm'), `#!/bin/sh\n[ ! -e ${broken} ] || { echo "registry unreachable" >&2; exit 1; }\n`); writeFileSync(join(bin, 'systemctl'), '#!/bin/sh\n'); for (const f of ['npm', 'systemctl']) chmodSync(join(bin, f), 0o755)
  w = await world({ machines: ['snotrock'], hub: { DOWNLOAD_DIR: served } })
})
afterAll(async () => { supervise = false; await w?.close(); rmSync(tmp, { recursive: true, force: true }) })
const machine = async () => (await w.admin.state()).machines[0]
const publish = async (f: () => void) => { f(); await w.restartHub() }
const current = (not: string) => until('updated', async () => { const m = await machine(); return m.online && !m.update && m.inventory.build !== not && m.inventory.build })

test('a daemon that cannot update itself says so, with instructions in the app', async () => {
  expect((await machine()).update).toEqual({ state: 'manual' }); expect((await w.admin.req('POST', `/api/machines/${(await machine()).id}/update`, {})).status).toBe(409)
  const b = await chromium.launch()
  try {
    const p = await b.newPage({ viewport: { width: 1200, height: 800 } }); p.setDefaultTimeout(8000); await p.goto(w.origin); await p.getByRole('link', { name: /Sign in/ }).click(); await p.getByRole('link', { name: 'Derek McTavish' }).click()
    const note = p.getByRole('status', { name: 'snotrock update' }); await note.getByText('snotrock needs an update.').waitFor(); await note.getByText(`${w.origin}/download/install.sh | sh`).waitFor(); await p.screenshot({ path: join(import.meta.dirname, '../test-results/60-update.png') })
  } finally { await b.close() }
})
test('an installed daemon follows its hub, waits for running work, and survives bad versions', async () => {
  const m = w.machines.snotrock!, lib = join(m.dir, '.local/lib/sessions/sessions.mjs'); m.env.PATH = `${bin}:${m.env.PATH}`
  m.proc!.kill('SIGTERM'); await until('stopped', () => m.proc!.exitCode !== null)
  // Not synchronous: the hub it downloads from lives in this process.
  const script = await (await fetch(w.origin + '/download/install.sh')).text(); expect(await new Promise((ok) => { const p = spawn('/bin/sh', ['-s'], { env: m.env, stdio: ['pipe', 'ignore', 'inherit'] }); p.on('exit', ok); p.stdin.end(script) })).toBe(0)
  // Stands in for systemd: the same variable, and a restart whenever the daemon exits.
  let starts = 0; const start = () => { starts++; const p = m.proc = spawn('/bin/sh', ['-c', 'SYSTEMD_EXEC_PID=$$ exec "$0" "$1" run', process.execPath, lib], { env: m.env, stdio: ['ignore', 'pipe', 'pipe'] }); p.stdout!.on('data', (x) => m.log += x); p.stderr!.on('data', (x) => m.log += x); p.on('exit', () => { if (supervise) start() }) }
  start(); const first = await current(''); expect(starts).toBe(1)
  const ready = () => until('ready', async () => { const x = await machine(); return x.online && x.inventory.profiles.every((p: any) => p.status === 'ready') }); await ready()

  // Installed at once, restarted only after the turn.
  const id = await w.admin.start(await w.target('snotrock'), '!sleep 6000\n!say finished'); await until('running', async () => (await w.admin.thread(id)).run?.status === 'running')
  await publish(() => appendFileSync(client, '// second\n')); await until('waiting', async () => (await machine()).update?.state === 'waiting'); expect(readFileSync(lib, 'utf8')).toContain('// second'); expect(starts).toBe(1)
  expect(await w.admin.idle(id)).toBe('completed'); expect(await w.admin.text(id)).toContain('finished'); const second = await current(first); expect(starts).toBe(2); await ready()

  // A version that does not start is never put in place.
  await publish(() => writeFileSync(client, 'this is not javascript(')); const bad = await until('failed', async () => { const u = (await machine()).update; return u?.state === 'failed' && u }); expect(bad.error).toBeTruthy()
  expect(readFileSync(lib, 'utf8')).toContain('// second'); await sleep(300); expect(starts).toBe(2); expect((await machine()).inventory.build).toBe(second)

  // A temporary problem can be retried, by people with access only.
  writeFileSync(broken, ''); await publish(() => { cpSync(join(import.meta.dirname, '../dist/download/sessions.mjs'), client); appendFileSync(client, '// third\n') })
  await until('npm failure', async () => (await machine()).update?.error?.includes('registry unreachable')); rmSync(broken); expect(existsSync(broken)).toBe(false)
  const sam = await new Client(w.origin).login('sam'); expect((await sam.req('POST', `/api/machines/${m.id}/update`, {})).status).toBe(404)
  await w.admin.ok('POST', `/api/machines/${m.id}/update`, {}); const third = await current(second); expect(starts).toBe(3); await ready()

  // Where systemd gives each turn a group of its own, here a stand-in that only starts the command, an update does not wait for turns.
  writeFileSync(join(bin, 'systemd-run'), '#!/bin/sh\nwhile [ "${1#-}" != "$1" ]; do [ "$1" != -- ] || { shift; break; }; [ "$1" != -p ] || shift; shift; done\nexec "$@"\n'); chmodSync(join(bin, 'systemd-run'), 0o755)
  const was = m.proc!; was.kill('SIGTERM'); await until('restarted', () => m.proc !== was); await until('online', async () => starts === 4 && (await machine()).online); await ready()
  const long = await w.admin.start(await w.target('snotrock'), '!sleep 9000\n!say on the old version'); await until('running', async () => (await w.admin.thread(long)).run?.status === 'running')
  await publish(() => appendFileSync(client, '// fourth\n')); await current(third); expect(starts).toBe(5); await until('still running', async () => (await w.admin.thread(long)).run?.status === 'running')
  expect(await w.admin.idle(long)).toBe('completed'); expect(await w.admin.text(long)).toContain('on the old version'); expect((await w.admin.events(long)).filter((e) => e.body.type === 'user_message')).toHaveLength(1)
}, 180_000)
