// The app, its command and its service used to be called `sessions`. This moves a machine to the new names after an update. The settings folder is renamed in config.ts. The data folder keeps its name: conversations and worktrees are bound to their paths.
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { baseEnv, exec } from './env.ts'

const OLD = 'sessions.service', NEW = 'jibjarb.service', UNITS = join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'systemd/user'), COMMAND = join(homedir(), '.local/bin/sessions')
/** Says what went wrong, or what took long: nobody is connected at this point, so the journal is all there is. */
async function ctl(...a: string[]) {
  const t = Date.now(), env = { ...baseEnv(), ...Object.fromEntries(['XDG_CONFIG_HOME', 'DBUS_SESSION_BUS_ADDRESS'].flatMap((k) => process.env[k] ? [[k, process.env[k]!]] : [])) }
  const r = await exec('/bin/sh', ['-c', 'exec systemctl --user "$@" 2>&1', 'sh', ...a], env), ms = Date.now() - t
  if ((r.code && a[0] !== 'is-enabled') || ms > 3000) console.error(`systemctl ${a.join(' ')}: code ${r.code} after ${ms} ms. ${r.out.trim().slice(0, 500)}`)
  return r
}
/** The service that systemd started this process as. */
function service() {
  if (process.env.SYSTEMD_EXEC_PID !== String(process.pid)) return ''
  try { return basename(readFileSync('/proc/self/cgroup', 'utf8').match(/^0::(.*)$/m)![1]!) } catch { return '' }
}

/** First of all: still started as the old service, it has systemd start the new one in its place. That one conflicts with the old one and comes after it, so systemd ends this process first and the two never run side by side. Returns if there is nothing to do, or if it did not work: then the old service goes on, and the next start tries again. */
export async function handOver() {
  if (service() !== OLD || !existsSync(join(UNITS, NEW))) return
  console.log(`continuing as ${NEW}`); await ctl('daemon-reload')
  if ((await ctl('start', '--no-block', NEW)).code === 0) await new Promise((ok) => setTimeout(ok, 20_000)) // ended meanwhile
  console.error(`${NEW} could not be started. Going on as ${OLD}.`)
}
/** Started as the new service: takes over whether it starts by itself, then removes the old service and command. */
export async function takeOver() {
  if (service() !== NEW) return
  const unit = join(UNITS, OLD)
  if (existsSync(unit)) {
    if (/^enabled$/m.test((await ctl('is-enabled', OLD)).out) && (await ctl('enable', NEW)).code !== 0) return console.error(`${NEW} could not be enabled, so ${OLD} was kept.`)
    await ctl('disable', OLD); rmSync(unit, { force: true }); if (existsSync(join(UNITS, NEW + '.d'))) rmSync(join(UNITS, OLD + '.d'), { recursive: true, force: true })
    await ctl('daemon-reload'); console.log(`${OLD} was replaced by ${NEW}`)
  }
  // Only the one the installer wrote.
  try { if (readFileSync(COMMAND, 'utf8').includes('/.local/lib/sessions/sessions.mjs')) rmSync(COMMAND) } catch { /* not there */ }
}
