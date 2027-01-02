// A machine from when the app was called Sessions moves to the new command and service with an update. All of it happens in a systemd of its own: it cannot see the services of whoever runs this.
// OLD_CLIENT=path/to/sessions.mjs uses a client that was really released.
import { afterAll, beforeAll, expect, test } from 'vitest'
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readlinkSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { until, world, type World } from './fixture.ts'
const SYSTEMD = '/usr/lib/systemd/systemd', dist = join(import.meta.dirname, '../dist/download'), scope = `jibjarb-rename-${process.pid}.scope`
const able = existsSync(SYSTEMD) && spawnSync('dbus-daemon', ['--version']).status === 0 && spawnSync('systemd-run', ['--user', '--scope', '--quiet', '--collect', '-p', 'Delegate=yes', 'true']).status === 0
let w: World, own: ChildProcess, env: Record<string, string>, home = '', units = '', served = '', bin = '', lib = ''
const ctl = (...a: string[]) => { const r = spawnSync('systemctl', ['--user', ...a], { env }); return r.stdout.toString().trim() }
const hash = (f: string) => createHash('sha256').update(readFileSync(f)).digest('hex'), machine = async () => (await w.admin.state()).machines[0]
const on = (build: string) => until('online with that build', async () => { const m = await machine(); return m.online && m.inventory.build === build && m.inventory.profiles.every((p: any) => p.status === 'ready') }, 45_000).catch(async (e) => {
  const m = await machine(), log = (f: string) => existsSync(f) ? readFileSync(f, 'utf8').slice(-3000) : '(none)'
  throw new Error([e.message, JSON.stringify({ online: m.online, build: m.inventory?.build, want: build, update: m.update, profiles: m.inventory?.profiles?.map((p: any) => p.status) }), ...['sessions', 'jibjarb'].map((u) => ctl('show', u, '-p', 'LoadState,LoadError,ActiveState,SubState,Result,ExecMainStatus,NRestarts')), 'service: ' + log(join(w.dir, 'service.log')), 'systemd: ' + log(join(w.dir, 'systemd.log'))].join('\n'))
})
const publish = (client: string) => { cpSync(client, join(served, 'sessions.mjs')); return w.restartHub() }
let old = ''
/** As the installer left it before. */
function before() {
  mkdirSync(join(lib, '..'), { recursive: true }); mkdirSync(bin, { recursive: true }); cpSync(old, lib)
  writeFileSync(join(bin, 'sessions'), `#!/bin/sh\nexec "${process.execPath}" "${lib}" "$@"\n`); chmodSync(join(bin, 'sessions'), 0o755)
  writeFileSync(join(units, 'sessions.service'), `[Unit]\nDescription=Sessions daemon\nAfter=network-online.target\n\n[Service]\nExecStart=${bin}/sessions run\nEnvironment=PATH=${env.PATH}\nRestart=always\nRestartSec=3\nKillMode=mixed\nTimeoutStopSec=25\nNoNewPrivileges=yes\n\n[Install]\nWantedBy=default.target\n`)
  // What someone added to it. The daemon only finds its data with this.
  mkdirSync(join(units, 'sessions.service.d'), { recursive: true }); writeFileSync(join(units, 'sessions.service.d/mine.conf'), `[Service]\nEnvironment=XDG_CONFIG_HOME=${home}/.config\n` + Object.entries(w.machines.snotrock!.env).filter(([k]) => k.startsWith('SESSIONS_')).map(([k, v]) => `Environment=${k}=${v}\n`).join('') + `StandardOutput=append:${w.dir}/service.log\nStandardError=append:${w.dir}/service.log\n`)
  ctl('daemon-reload')
}
function moved() {
  expect(existsSync(join(units, 'sessions.service'))).toBe(false); expect(existsSync(join(units, 'sessions.service.d'))).toBe(false); expect(existsSync(join(bin, 'sessions'))).toBe(false); expect(ctl('show', '-p', 'ActiveState', '--value', 'sessions')).toBe('inactive')
  expect(ctl('is-active', 'jibjarb')).toBe('active'); const r = spawnSync(join(bin, 'jibjarb'), ['profile', 'list'], { env: { ...w.machines.snotrock!.env, PATH: env.PATH } as NodeJS.ProcessEnv }); expect(r.stdout.toString()).toContain('personal')
}
beforeAll(async () => {
  if (!able) return
  w = await world({ machines: ['snotrock'] }); const m = w.machines.snotrock!; home = m.dir; units = join(home, '.config/systemd/user'); served = join(w.dir, 'download'); bin = join(home, '.local/bin'); lib = join(home, '.local/lib/sessions/sessions.mjs')
  m.proc!.kill('SIGTERM'); await until('stopped', () => m.proc!.exitCode !== null)
  // Its settings are where they were then, and nothing says so but the default.
  const conf = join(home, '.config/sessions'), was = m.env.SESSIONS_CONFIG_DIR!; mkdirSync(join(conf, '..'), { recursive: true }); renameSync(was, conf); writeFileSync(join(conf, 'config.json'), readFileSync(join(conf, 'config.json'), 'utf8').replaceAll(was + '/', conf + '/')); delete m.env.SESSIONS_CONFIG_DIR
  const run = join(w.dir, 'run'), stubs = join(w.dir, 'stubs'), fake = join(w.dir, 'fake'), none = join(w.dir, 'none'); for (const d of [units, run, stubs, fake, none]) mkdirSync(d, { recursive: true, mode: 0o700 })
  for (const t of ['basic', 'default', 'shutdown']) writeFileSync(join(stubs, t + '.target'), `[Unit]\nDescription=${t}\nDefaultDependencies=no\n`)
  writeFileSync(join(fake, 'npm'), '#!/bin/sh\n'); chmodSync(join(fake, 'npm'), 0o755)
  env = { PATH: `${fake}:${process.env.PATH}`, HOME: home, LANG: 'C.UTF-8', XDG_RUNTIME_DIR: run, SYSTEMD_UNIT_PATH: `${units}:${stubs}`, SYSTEMD_ENVIRONMENT_GENERATOR_PATH: none, SYSTEMD_GENERATOR_PATH: none, SYSTEMD_LOG_LEVEL: 'info' }
  own = spawn('systemd-run', ['--user', '--scope', '--quiet', '--collect', '-p', 'Delegate=yes', `--unit=${scope}`, 'env', '-i', ...Object.entries(env).map(([k, v]) => `${k}=${v}`), 'sh', '-c', `dbus-daemon --session --nofork --nopidfile --address=unix:path=${run}/bus & exec ${SYSTEMD} --user --unit=default.target --log-target=console > ${w.dir}/systemd.log 2>&1`], { stdio: 'ignore' })
  await until('a systemd of its own', () => ctl('is-system-running') === 'running'); await until('its bus', () => existsSync(join(run, 'bus')))
  old = process.env.OLD_CLIENT ?? join(w.dir, 'old.mjs'); if (!process.env.OLD_CLIENT) { cpSync(join(dist, 'sessions.mjs'), old); appendFileSync(old, '\n// old\n') } // that one renames the folder already at its first start
  cpSync(dist, served, { recursive: true }); w.cfg.DOWNLOAD_DIR = served; await publish(old)
}, 120_000)
afterAll(async () => {
  if (!able) return
  ctl('stop', 'jibjarb', 'sessions'); spawnSync('systemctl', ['--user', 'kill', '--signal=KILL', scope]); own?.kill('SIGKILL'); if (w) { spawnSync('chmod', ['-R', 'u+rwX', join(w.dir, 'run')]); await w.close() }
})

test.skipIf(!able)('an update replaces the service and the command, and a running turn goes on', async () => {
  before(); ctl('enable', '--now', 'sessions'); await on(hash(old)); expect(ctl('is-enabled', 'sessions')).toBe('enabled')
  const id = await w.admin.start(await w.target('snotrock'), '!sleep 15000\n!say survived\n!env'); await until('running', async () => (await w.admin.thread(id)).run?.status === 'running'); const conf = join(home, '.config'); if (process.env.OLD_CLIENT) expect(existsSync(join(conf, 'jibjarb'))).toBe(false)
  await publish(join(dist, 'sessions.mjs')); await on(hash(join(dist, 'sessions.mjs'))); await until('replaced', () => !existsSync(join(bin, 'sessions')))
  moved(); expect(ctl('is-enabled', 'jibjarb')).toBe('enabled'); expect((await machine()).update).toBeFalsy(); expect((await w.admin.thread(id)).run?.status).toBe('running')
  expect(await w.admin.idle(id).catch(() => w.admin.idle(id))).toBe('completed'); expect(await w.admin.text(id)).toContain('survived'); expect((await w.admin.events(id)).filter((e) => e.body.type === 'user_message')).toHaveLength(1)
  // The settings have the new name too. The turn went on with the old path, the next one has the new path and the same conversation.
  expect(readlinkSync(join(conf, 'sessions'))).toBe('jibjarb'); expect(JSON.parse(readFileSync(join(conf, 'jibjarb/config.json'), 'utf8')).profiles.map((p: any) => p.configDir)).toEqual(['personal', 'work', 'codex'].map((x) => join(conf, 'jibjarb/profiles', x)))
  if (process.env.OLD_CLIENT) expect(await w.admin.text(id)).toContain(join(conf, 'sessions/profiles/personal')); await w.admin.say(id, '!env'); await until('second turn', async () => (await w.admin.text(id)).includes('turn 2')); await w.admin.idle(id); expect(await w.admin.text(id)).toContain(join(conf, 'jibjarb/profiles/personal'))
  // It starts again by itself, also with a release from before, should the hub go back to one.
  const pid = ctl('show', '-p', 'MainPID', '--value', 'jibjarb'); await publish(old); await on(hash(old)); expect(ctl('is-active', 'jibjarb')).toBe('active'); expect(ctl('show', '-p', 'MainPID', '--value', 'jibjarb')).not.toBe(pid)
  const two = await w.admin.start(await w.target('snotrock'), '!say still here'); expect(await w.admin.idle(two)).toBe('completed')
}, 150_000)
test.skipIf(!able)('updated by hand, and only started by itself if it was before', async () => {
  ctl('disable', '--now', 'jibjarb'); rmSync(join(units, 'jibjarb.service')); rmSync(join(units, 'jibjarb.service.d'), { recursive: true }); rmSync(join(bin, 'jibjarb')); before(); await publish(old); ctl('start', 'sessions'); await on(hash(old))
  await w.restartHub(); const script = (await (await fetch(w.origin + '/download/install.sh')).text()); cpSync(join(dist, 'sessions.mjs'), join(served, 'sessions.mjs'))
  const code = await new Promise((ok) => { const p = spawn('/bin/sh', ['-s'], { env, stdio: ['pipe', 'ignore', 'inherit'] }); p.on('exit', ok); p.stdin.end(script) }); expect(code).toBe(0)
  ctl('restart', 'jibjarb'); await w.restartHub(); await on(hash(join(dist, 'sessions.mjs'))); await until('replaced', () => !existsSync(join(bin, 'sessions'))); moved(); expect(ctl('is-enabled', 'jibjarb')).toBe('disabled')
}, 240_000)
