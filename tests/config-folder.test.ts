// The settings folder gets the new name of the app. Logins are in it, so nothing may be lost, whatever the daemon finds or wherever it was interrupted.
import { afterEach, expect, test } from 'vitest'
import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const root = join(import.meta.dirname, '..'), dirs: string[] = []
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })
function home(o: { conf?: string } = {}) {
  const h = mkdtempSync(join(tmpdir(), 'config-folder-')), real = join(h, o.conf ?? '.config'); dirs.push(h); mkdirSync(real, { recursive: true }); if (o.conf) symlinkSync(o.conf, join(h, '.config'))
  const conf = join(h, '.config'), old = join(conf, 'sessions'), now = join(conf, 'jibjarb')
  const fill = (dir = old) => { mkdirSync(join(dir, 'profiles/me'), { recursive: true }); writeFileSync(join(dir, 'profiles/me/token'), 'secret'); writeFileSync(join(dir, 'credential'), 'key', { mode: 0o600 }); writeFileSync(join(dir, 'config.json'), JSON.stringify({ hub: 'https://hub.example', machineId: 'm', profiles: [{ id: 'me', label: 'Me', adapter: 'claude', configDir: join(real, 'sessions/profiles/me'), command: 'claude' }, { id: 'else', label: 'Else', adapter: 'codex', configDir: '/srv/sessions/codex', command: 'codex' }] })) }
  const run = (code: string, env = {}) => { const r = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `const c = await import(${JSON.stringify(join(root, 'packages/daemon/config.ts'))}); ${code}`], { cwd: root, env: { PATH: process.env.PATH, HOME: h, ...env } }); if (r.status) throw new Error(r.stderr.toString()); return r.stdout.toString().trim() + r.stderr.toString() }
  const move = () => run('c.moveConfig(); console.log(c.CONFIG_DIR)')
  const good = () => { expect(readFileSync(join(now, 'credential'), 'utf8')).toBe('key'); expect(readlinkSync(old)).toBe('jibjarb'); expect(lstatSync(now).isDirectory()).toBe(true); expect(readFileSync(join(old, 'profiles/me/token'), 'utf8')).toBe('secret'); expect(JSON.parse(readFileSync(join(now, 'config.json'), 'utf8')).profiles.map((p: any) => p.configDir)).toEqual([join(real, 'jibjarb/profiles/me'), '/srv/sessions/codex']); expect(lstatSync(join(now, 'config.json')).mode & 0o777).toBe(0o600) }
  return { h, conf, old, now, fill, run, move, good }
}

test('it is renamed once, logins are found at the new path, and the old one still works', () => {
  const x = home(); x.fill(); expect(x.run('console.log(c.CONFIG_DIR, c.loadCredential())')).toBe(x.old + ' key'); expect(existsSync(x.now)).toBe(false) // other commands only use it
  expect(x.move()).toContain('is now'); x.good(); const before = readFileSync(join(x.now, 'config.json'), 'utf8'); expect(x.move()).toBe(x.now); x.good(); expect(readFileSync(join(x.now, 'config.json'), 'utf8')).toBe(before)
  const y = home({ conf: 'dotfiles' }); y.fill(); y.move(); y.good() // ~/.config is a link itself
})
test('it goes on where it was interrupted, and keeps what was written to the old path in between', () => {
  const a = home(); a.fill(); renameSync(a.old, a.now); a.move(); a.good() // no link yet
  const b = home(); b.fill(); renameSync(b.old, b.now); symlinkSync('jibjarb', b.old); b.move(); b.good() // the paths of the logins are still old
  const c = home(); c.fill(); renameSync(c.old, c.now); mkdirSync(join(c.old, 'profiles/me'), { recursive: true }); writeFileSync(join(c.old, 'profiles/me/late'), 'x'); c.move(); c.good(); const aside = readdirSync(c.now).find((d) => d.startsWith('moved-'))!; expect(readFileSync(join(c.now, aside, 'profiles/me/late'), 'utf8')).toBe('x')
})
test('nothing is overwritten or guessed', () => {
  const a = home(); a.fill(); mkdirSync(a.now); a.move(); a.good() // empty
  const b = home(); b.fill(); mkdirSync(b.now); writeFileSync(join(b.now, 'notes'), 'mine'); expect(b.move()).toContain('something else'); expect(b.run('console.log(c.CONFIG_DIR, c.loadCredential())')).toBe(b.old + ' key'); expect(lstatSync(b.old).isDirectory()).toBe(true)
  const c = home(); c.fill(); c.fill(c.now); writeFileSync(join(c.old, 'credential'), 'other'); expect(c.move()).toBe(c.now); expect(readFileSync(join(c.old, 'credential'), 'utf8')).toBe('other'); expect(JSON.parse(readFileSync(join(c.now, 'config.json'), 'utf8')).profiles[0].configDir).toBe(join(c.old, 'profiles/me')) // two that are used: both stay
  const d = home(); expect(d.move()).toBe(d.now); expect(readdirSync(d.conf)).toEqual([]) // a new machine
  const e = home(); e.fill(); expect(e.run('c.moveConfig(); console.log(c.CONFIG_DIR)', { SESSIONS_CONFIG_DIR: e.old })).toBe(e.old); expect(existsSync(e.now)).toBe(false)
})
