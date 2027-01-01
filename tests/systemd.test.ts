// As installed: the daemon is a systemd service, and each turn has a group of its own. Uses units with names of its own, and is skipped where systemd has no session for this user.
import { afterAll, beforeAll, expect, test } from 'vitest'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { procId } from '../packages/daemon/env.ts'
import { until, world, type World } from './fixture.ts'
const able = spawnSync('systemd-run', ['--user', '--scope', '--quiet', '--collect', 'true']).status === 0, unit = `sessions-test-${process.pid}.service`
const ctl = (...a: string[]) => spawnSync('systemctl', ['--user', ...a]).stdout.toString().trim()
let w: World
beforeAll(async () => { if (able) w = await world({ machines: ['snotrock'] }) })
afterAll(async () => { if (!able) return; ctl('kill', '--signal=INT', unit); await until('ended', () => ctl('is-active', unit) !== 'active').catch(() => {}); ctl('stop', unit); await w?.close() })

test.skipIf(!able)('a turn survives a restart of the service and takes its whole group with it', async () => {
  const m = w.machines.snotrock!; m.proc!.kill('SIGTERM'); await until('stopped', () => m.proc!.exitCode !== null)
  const env = Object.entries({ ...m.env, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR! }).flatMap(([k, v]) => [`--setenv=${k}=${v}`]), cli = join(import.meta.dirname, '../dist/download/sessions.mjs')
  execFileSync('systemd-run', ['--user', '--quiet', '--collect', `--unit=${unit}`, '-p', 'KillMode=mixed', '-p', 'TimeoutStopSec=25', '-p', 'NoNewPrivileges=yes', ...env, process.execPath, cli, 'run'])
  const online = () => until('online', async () => (await w.admin.state()).machines[0].online); await online()
  // `env -i` hides the command from a search by environment, and `setsid` from one by parent: only the group still has it.
  const id = await w.admin.start(await w.target('snotrock'), '!run env -i setsid sleep 4711 & echo $! > pid.txt\n!sleep 3000\n!say survived'); await w.admin.ok('POST', `/api/approvals/${(await w.admin.ask(id)).approvalId}`, { decision: 'allow' })
  const pid = Number(await until('command', () => existsSync(join(m.repo, 'pid.txt')) && readFileSync(join(m.repo, 'pid.txt'), 'utf8').trim())), run = (await w.admin.thread(id)).run.id, scope = `sessions-turn-${run}.scope`
  const group = readFileSync(`/proc/${pid}/cgroup`, 'utf8'); expect(group).toContain(scope); expect(readFileSync(`/proc/${pid}/status`, 'utf8')).toMatch(/NoNewPrivs:\s*1/); const was = ctl('show', '-p', 'MainPID', '--value', unit)
  ctl('restart', unit); expect(ctl('show', '-p', 'MainPID', '--value', unit)).not.toBe(was); expect(procId(pid)).toBeTruthy(); await online()
  expect(await w.admin.idle(id)).toBe('completed'); expect(await w.admin.text(id)).toContain('survived'); expect((await w.admin.events(id)).filter((e) => e.body.type === 'user_message')).toHaveLength(1)
  await until('group gone', () => !procId(pid) && ctl('is-active', scope) !== 'active')
  // The process of a turn is lost: its group ends with it.
  const two = await w.admin.start(await w.target('snotrock'), '!run env -i setsid sleep 4712 & echo $! > pid.txt\n!sleep 30000'); await w.admin.ok('POST', `/api/approvals/${(await w.admin.ask(two)).approvalId}`, { decision: 'allow' })
  const p2 = await until('command', () => { const x = Number(readFileSync(join(m.repo, 'pid.txt'), 'utf8')); return x !== pid ? x : 0 }), r2 = (await w.admin.thread(two)).run.id, host = ctl('show', '-p', 'ControlGroup', '--value', `sessions-turn-${r2}.scope`)
  const first = readFileSync(`/sys/fs/cgroup${host}/cgroup.procs`, 'utf8').split('\n').map(Number).find((p) => p && readFileSync(`/proc/${p}/cmdline`, 'utf8').includes('sessions.mjs'))!; process.kill(first, 'SIGKILL')
  await until('interrupted', async () => (await w.admin.events(two)).some((e) => e.body.type === 'run_finished' && e.body.status === 'interrupted')); expect(procId(p2)).toBe(null)
  await until('goes on', async () => (await w.admin.events(two)).some((e) => e.body.type === 'user_message' && e.body.from === 'restart')); expect(await w.admin.idle(two)).toBe('completed')
}, 60_000)
test.skipIf(!able)('a turn without a group of its own leaves the group it runs in alone', async () => {
  // Such as these tests, when an agent runs them in Sessions: the group around them is that of the agent's turn.
  const m = w.machines.snotrock!, outer = `sessions-turn-outer-${process.pid}.scope`; ctl('kill', '--signal=INT', unit); await until('ended', () => ctl('is-active', unit) !== 'active')
  const by = spawn('systemd-run', ['--user', '--scope', '--quiet', '--collect', `--unit=${outer}`, 'sh', '-c', 'sleep 4713 & echo $!; exec env -u XDG_RUNTIME_DIR "$0" "$1" run', process.execPath, join(import.meta.dirname, '../dist/download/sessions.mjs')], { env: { ...m.env, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR }, stdio: ['ignore', 'pipe', 'ignore'] })
  let out = ''; by.stdout!.on('data', (d) => out += d)
  try {
    const pid = Number(await until('bystander', () => out.match(/^\d+/)?.[0])); await until('online', async () => (await w.admin.state()).machines[0].online)
    const id = await w.admin.start(await w.target('snotrock'), '!say fine'); expect(await w.admin.idle(id)).toBe('completed'); expect(procId(pid)).toBeTruthy(); expect(by.exitCode ?? by.signalCode).toBe(null)
  } finally { ctl('kill', '--signal=KILL', outer); ctl('stop', outer) }
}, 60_000)
