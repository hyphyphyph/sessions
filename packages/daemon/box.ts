import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readSync, closeSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { totalmem } from 'node:os'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { BOX_HOME, LIMITS, type BoxSpec } from '../protocol/index.ts'
import { ACCESS_ENV, ACCESS_GIT, GH_AT, SEEN, shut } from './access.ts'
import { DATA_DIR, type LocalProfile } from './config.ts'
import { baseEnv, exec, OWNED } from './env.ts'
import { readInside } from './files.ts'
import { CONTAINERFILE, imageTag } from './image.ts'
import { sniff } from './images.ts'
import { dirOf, nameOf, OWNER, podman, podmanArgs, spawnPodman, trouble } from './podman.ts'
import { clean } from './redact.ts'
import type { Store } from './store.ts'
import { result } from './worktrees.ts'

/** Everything in a box that is not its home is below this. */
const IN = '/jibjarb', HOUR = 3_600_000
/** Ids from the hub become names of folders here, so none may lead elsewhere. */
export function plain(id: string) { if (!/^[\w-][\w:.-]{0,99}$/.test(id)) throw new Error('That id cannot name a box.'); return id }

// ---------- logins ----------
/** Where each program keeps what belongs to a conversation. In a box these are folders of the session, whichever login it uses: so the login can change, and nothing of other sessions is seen. */
const TALK = { claude: ['projects', 'file-history', 'todos', 'tasks', 'plans', 'session-env', 'shell-snapshots'], codex: ['sessions', 'archived_sessions', 'shell_snapshots'] }
/** Settings that can name commands. A box may not change them, because the same login is also used outside of it. They have to exist for that. */
const FIXED: Record<'claude' | 'codex', Record<string, string | null>> = { claude: { 'settings.json': '{}\n' }, codex: { 'config.toml': '', 'hooks.json': '{}\n', rules: null } }
const slug = (id: string) => id.replace(/[^\w-]/g, (c) => '_' + c.charCodeAt(0).toString(16))
const loginAt = (p: LocalProfile) => `${IN}/logins/${slug(p.id)}`, programAt = (p: LocalProfile) => `${IN}/bin/${slug(p.id)}`

const isProgram = (f: string) => { const fd = openSync(f, 'r'); try { const b = Buffer.alloc(4); readSync(fd, b); return b.equals(Buffer.from('\x7fELF', 'latin1')) } finally { closeSync(fd) } }
/** What to mount to have a login's program in a box: one file that needs nothing else, or for Codex the folder with what comes along. `run` is where to find the program in it. Null if it is made of scripts that need more of the machine. */
function program(p: LocalProfile): { src: string; run: string } | null {
  try {
    const real = realpathSync(p.command); let bin = isProgram(real) ? real : null
    if (p.adapter === 'claude') return bin ? { src: bin, run: '' } : null
    if (!bin) { // from npm: a script that starts the program in a package beside it
      const arm = process.arch === 'arm64'; let vendor = join(dirname(real), '../vendor'); try { vendor = join(dirname(createRequire(real).resolve(`@openai/codex-linux-${arm ? 'arm64' : 'x64'}/package.json`)), 'vendor') } catch { /* an older package has it in itself */ }
      bin = join(vendor, `${arm ? 'aarch64' : 'x86_64'}-unknown-linux-musl`, 'bin/codex'); if (!isProgram(bin)) return null
    }
    return existsSync(join(dirname(bin), '../codex-package.json')) ? { src: dirname(dirname(bin)), run: '/bin/' + basename(bin) } : { src: bin, run: '' }
  } catch { return null }
}
/** A login as the agent in the box uses it. */
export function inside(p: LocalProfile): LocalProfile {
  const at = p.simulated ? { run: '' } : program(p); if (!at) throw new Error(`${p.command} cannot run in a box, because it is not a single program. Install ${p.adapter === 'claude' ? 'Claude Code with its own installer' : 'the Codex CLI again'} on this machine.`)
  return { ...p, configDir: loginAt(p), command: programAt(p) + at.run }
}

// ---------- the key ----------
/** The SSH key that this machine has for a project, made on first use. Only hubs from before users had keys ask for it. Returns its path. */
export async function keyOf(key: string): Promise<string> {
  const dir = join(DATA_DIR, 'keys'), at = join(dir, plain(key)); if (existsSync(at)) return at
  mkdirSync(dir, { recursive: true, mode: 0o700 }); const tmp = join(dir, `.${randomUUID()}`)
  try {
    const r = await exec('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'jibjarb', '-f', tmp], baseEnv())
    if (r.code) throw new Error(r.code === 127 ? 'This machine has no ssh-keygen. Install OpenSSH.' : `ssh-keygen failed: ${clean(r.err).slice(0, 300)}`)
    chmodSync(tmp, 0o600); try { linkSync(tmp, at) } catch (e: any) { if (e.code !== 'EEXIST') throw e } // whoever was first has made the one that counts
  } finally { rmSync(tmp, { force: true }); rmSync(tmp + '.pub', { force: true }) }
  return at
}
export async function publicKey(key: string): Promise<string> {
  const r = await exec('ssh-keygen', ['-y', '-f', await keyOf(key)], baseEnv()); if (r.code) throw new Error('The key of this project could not be read.')
  return r.out.trim().split(' ').slice(0, 2).join(' ') + ' jibjarb'
}

// ---------- one box ----------
/** What of the machine's environment also holds in a box. Nothing else is passed on. */
const SAME = ['TZ', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY']
/** These mean something to podman itself, so their values for the box are written out. None is a secret. */
const WRITTEN = new Set(['HOME', 'PATH', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'XDG_RUNTIME_DIR', 'SSH_AUTH_SOCK'])
export type Ran = { code: number; out: string }
/** Carries something out as a step that the user sees. */
export type Step = (name: string, summary: string, f: () => Promise<Ran>) => Promise<Ran>

export class Box {
  readonly name: string; private dir: string
  /** Whether `gh` uses the login that this turn has put there. */
  gh: () => boolean = () => false
  constructor(readonly thread: string) { this.name = nameOf(plain(thread)); this.dir = dirOf(thread) }
  /** Written by the daemon and read-only in the box: attached files, the sockets of tools and other things of a turn. */
  get files() { return join(this.dir, 'in/files') }
  get scratch() { return join(this.dir, 'in/scratch') }
  get home() { return join(this.dir, 'home') }
  /** Where the box has what the daemon wrote there. */
  seen(path: string) { return `${SEEN}/${relative(join(this.dir, 'in'), path)}` }

  env(runId?: string, p?: LocalProfile): Record<string, string> {
    const e: Record<string, string> = { TERM: 'dumb', ...(this.gh() ? { GH_CONFIG_DIR: GH_AT } : {}) }; for (const k of SAME) if (process.env[k] !== undefined) e[k] = process.env[k]!
    return { ...e, ...(p?.adapter === 'claude' ? { CLAUDE_CONFIG_DIR: loginAt(p), DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD: '1' } : p ? { CODEX_HOME: loginAt(p), CODEX_SQLITE_HOME: `${IN}/talk/codex/db` } : {}), ...(runId ? { ...OWNED, SESSIONS_RUN_ID: runId } : {}) }
  }
  private pass(env: Record<string, string | undefined>) {
    const own: Record<string, string> = {}, names: string[] = []
    for (const [k, v] of Object.entries(env)) if (v !== undefined) { if (WRITTEN.has(k)) names.push('-e', `${k}=${v}`); else { own[k] = v; names.push('-e', k) } }
    return { own, names }
  }
  /** What to run for a shell in the box that a person uses, in the only repository if there is one. Podman holds back the first of the keys that lead out of a box, which are Ctrl+P and Ctrl+Q unless told otherwise. It cannot do without any, so these are some that nobody types. */
  shell(tag: string): { command: string[]; env: Record<string, string> } {
    const { own, names } = this.pass({ ...this.env(tag), TERM: 'xterm-256color', COLORTERM: 'truecolor', GIT_TERMINAL_PROMPT: '1' })
    const start = 'set -- */.git; [ $# = 1 ] && [ -e "$1" ] && cd -- "${1%/.git}"; if command -v bash >/dev/null 2>&1; then SHELL=$(command -v bash); export SHELL; exec bash -l; fi; exec sh -l'
    return { command: ['podman', ...podmanArgs(['exec', '-it', '--detach-keys', 'ctrl-],ctrl-^,ctrl-],ctrl-^', '-w', BOX_HOME, ...names, this.name, '/bin/sh', '-c', start])], env: { ...baseEnv(), ...own } }
  }
  /** Starts a program in the box. Only names of variables are on the command line, which everyone on the machine can read. Ending this process does not end the program: `quiesce` does, which finds both. */
  spawn(command: string, args: string[], o: Omit<SpawnOptions, 'env'> & { env: Record<string, string | undefined> }): ChildProcess {
    const { env, cwd, ...rest } = o, { own, names } = this.pass(env)
    return spawnPodman(['exec', '-i', '-w', String(cwd ?? BOX_HOME), ...names, this.name, command, ...args], { ...rest, env: { ...baseEnv(), ...own } })
  }
  /** Runs a shell script in the box for the daemon and returns what it wrote, up to `max` bytes. It does not belong to a turn, so it ends by itself after `ms`. */
  ask(script: string, args: string[] = [], o: { env?: Record<string, string>; input?: string | Buffer; max?: number; ms?: number } = {}): Promise<{ code: number; out: Buffer; err: string; cut: boolean }> {
    const { max = 1_000_000, ms = 30_000 } = o, late = ms + 3000
    return new Promise((ok) => {
      const p = this.spawn('timeout', ['-k', '2', String(Math.ceil(ms / 1000)), '/bin/sh', '-c', script, 'sh', ...args], { env: { ...this.env(), ...o.env }, stdio: ['pipe', 'pipe', 'pipe'] }), all: Buffer[] = []
      let size = 0, err = '', cut = false; const t = setTimeout(() => p.kill('SIGKILL'), late)
      p.stdout!.on('data', (d: Buffer) => { if (cut) return; if ((size += d.length) > max) { cut = true; d = d.subarray(0, d.length - (size - max)); p.kill('SIGKILL') } all.push(d) })
      p.stderr!.on('data', (d) => { if (err.length < 4000) err += d }); p.stdin!.on('error', () => {})
      const end = (code: number) => { clearTimeout(t); ok({ code, out: Buffer.concat(all), err: clean(err).trim(), cut }) }
      p.on('error', () => end(127)); p.on('close', (code) => end(cut ? 0 : code ?? 1)); p.stdin!.end(o.input)
    })
  }
  /** Where a path of the box is on the machine, if it is in a folder both have. Links are not followed here. */
  private find(path: string) {
    const p = resolve(BOX_HOME, path)
    for (const [at, root] of [[BOX_HOME, this.home], ['/tmp', join(this.dir, 'tmp')]] as const) if (p.startsWith(at + '/')) return { root, path: p.slice(at.length + 1) }
  }
  read(path: string, max = 1_000_000) { const at = this.find(path); return at ? readInside(at.root, at.path, max) : null }
  image(path: string) { const b = this.read(path, LIMITS.shownBytes), i = b && sniff(b.toString('base64')); return i ? { ...i, name: basename(path).slice(0, 200) } : null }
  /** Where that is on the machine, for asking whether an agent may change it. Outside of the home nothing counts. */
  hostPath(path: string) { const at = this.find(path); return at?.root === this.home ? join(at.root, at.path) : '/' }
}

// ---------- making it ----------
type Container = { running: boolean; spec: string; pid: number }
/** The container of a box, or null. Never one of somebody else. */
export async function container(name: string): Promise<Container | null> {
  const r = await podman(['ps', '-a', '--filter', `name=^${name}$`, '--format', `{{.State}}\t{{.Pid}}\t{{.Label "${OWNER}"}}\t{{.Label "jibjarb.spec"}}`])
  if (r.code) throw new Error(await trouble() ?? `Podman does not answer: ${clean(r.err).trim().slice(0, 300)}`)
  const l = r.out.trim(); if (!l) return null
  const [state, pid, owner, spec] = l.split('\t'); if (owner !== DATA_DIR) throw new Error(`The container ${name} does not belong to this installation of JibJarb.`)
  return { running: state === 'running', spec: spec ?? '', pid: Number(pid) }
}
/** Gets the image of a box if it is not there. One at a time on a machine: others wait, and then usually find it. */
export async function getImage(store: Store, name: string, o: { runId: string; step: Step; over?: () => boolean }, file: string | null = name === imageTag() ? CONTAINERFILE : null): Promise<void> {
  const there = async () => { const r = await podman(['image', 'exists', name]); if (r.code > 1) throw new Error(await trouble() ?? 'Podman does not answer.'); return !r.code }
  if (await there()) return
  const r = await o.step('Box', file ? 'Build the image for boxes. This is only needed once, and again after some updates.' : `Download ${name}`, async () => {
    while (!store.build()) { if (o.over?.()) return { code: 1, out: '' }; await new Promise((r) => setTimeout(r, 300)) }
    const dir = mkdtempSync(join(DATA_DIR, 'image-'))
    try {
      if (await there()) return { code: 0, out: 'Another session has got it meanwhile.' }
      if (file) writeFileSync(join(dir, 'Containerfile'), file)
      return await result(spawnPodman(file ? ['build', '-t', name, '--label', `${OWNER}=${DATA_DIR}`, '-f', join(dir, 'Containerfile'), dir] : ['pull', name], { env: { ...baseEnv(), ...OWNED, SESSIONS_RUN_ID: o.runId }, stdio: ['ignore', 'pipe', 'pipe'] }), o.runId, HOUR)
    } finally { store.built(); rmSync(dir, { recursive: true, force: true }) }
  })
  if (r.code && !o.over?.()) throw new Error(file ? 'The image for boxes could not be built.' : `The image ${name} could not be downloaded.`)
}
const MEMORY = process.env.SESSIONS_BOX_MEMORY ?? `${Math.max(2, Math.floor(totalmem() / 2 ** 30 * 0.75))}g`, PROCESSES = 4096
export const imageOf = (s: BoxSpec) => process.env.SESSIONS_BOX_IMAGE ?? s.image ?? imageTag()
/** Git's own settings in a box come last, so those of a repository and of the agent count more. */
async function gitSettings(file: string) {
  const of = async (k: string) => (await exec('git', ['config', '--get', k], baseEnv())).out.trim(), name = await of('user.name'), email = await of('user.email'), q = (s: string) => `"${s.replace(/[\x00-\x1f]/g, '').replace(/["\\]/g, '\\$&')}"`
  writeFileSync(file, `[include]\n\tpath = /etc/gitconfig\n[user]\n\tname = ${q(name || 'JibJarb')}\n\temail = ${q(email || 'sessions@localhost')}\n${ACCESS_GIT}`, { mode: 0o600 })
}
/** Makes the container of a box, or starts it again. One that was made with something else is replaced, and its home stays. */
export async function open(store: Store, o: { thread: string; spec: BoxSpec; logins: LocalProfile[]; runId: string; step: Step; over?: () => boolean }): Promise<Box> {
  const b = new Box(o.thread), dir = dirOf(o.thread), image = imageOf(o.spec), uid = process.getuid!()
  for (const d of ['', 'home', 'talk', 'tmp', 'in', 'in/files', 'in/scratch', 'talk/codex', 'talk/codex/db']) { mkdirSync(join(dir, d), { recursive: true, mode: 0o700 }); if (!d.includes('/')) chmodSync(join(dir, d), 0o700) }
  await gitSettings(join(dir, 'in/gitconfig')); shut(o.thread)
  const mounts: string[] = [], seen: unknown[] = []
  // As one field of CSV, so that a path may hold a comma.
  const mount = (src: string, dst: string, ro = false) => { mounts.push('--mount', `type=bind,"src=${src.replaceAll('"', '""')}",dst=${dst}${ro ? ',ro' : ''}`) }
  mount(b.home, BOX_HOME); mount(join(dir, 'tmp'), '/tmp'); mount(join(dir, 'in'), SEEN, true); mount(join(dir, 'talk'), IN + '/talk')
  for (const p of o.logins) {
    if (!statSync(p.configDir, { throwIfNoEntry: false })?.isDirectory()) continue
    const prog = p.simulated ? null : program(p), at = loginAt(p); mount(p.configDir, at)
    if (prog) { const s = statSync(prog.src + prog.run); mount(prog.src, programAt(p), true); seen.push(s.size, s.mtimeMs) } // replaced in place by an update, it is another one
    for (const f of TALK[p.adapter]) { for (const d of [join(dir, 'talk', p.adapter, f), join(p.configDir, f)]) mkdirSync(d, { recursive: true, mode: 0o700 }); mount(join(dir, 'talk', p.adapter, f), `${at}/${f}`) }
    for (const [f, empty] of Object.entries(FIXED[p.adapter])) { const src = join(p.configDir, f); if (!existsSync(src)) { if (lstatSync(src, { throwIfNoEntry: false })) continue; if (empty === null) mkdirSync(src, { mode: 0o700 }); else writeFileSync(src, empty, { mode: 0o600, flag: 'wx' }) } mount(realpathSync(src), `${at}/${f}`, true) }
  }
  const env = { HOME: BOX_HOME, LANG: 'C.UTF-8', GIT_CONFIG_SYSTEM: `${SEEN}/gitconfig`, ...ACCESS_ENV, GIT_SSH_COMMAND: `ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=${BOX_HOME}/.ssh/known_hosts` }
  const args = ['--init', '--userns', 'keep-id', '--user', `${uid}:${process.getgid!()}`, '--security-opt', 'no-new-privileges', '--security-opt', 'label=disable', '--cap-drop', 'ALL', '--memory', MEMORY, '--pids-limit', String(PROCESSES), '--shm-size', '1g', '--hostname', 'box', '--stop-timeout', '5', '--label', `${OWNER}=${DATA_DIR}`, '--label', `jibjarb.thread=${o.thread}`,
    ...Object.entries(env).flatMap(([k, v]) => ['--env', `${k}=${v}`]), '--workdir', BOX_HOME, ...mounts, '--entrypoint', 'sleep', image, 'infinity']
  const spec = createHash('sha256').update(JSON.stringify([args, seen])).digest('hex').slice(0, 32)
  const had = await container(b.name); if (had?.spec === spec && (had.running || !(await podman(['start', b.name])).code)) return b
  await getImage(store, image, o); if (o.over?.()) return b
  if (had) { await podman(['rm', '-f', '-t', '2', b.name]); rmSync(join(dir, 'tmp'), { recursive: true, force: true }); mkdirSync(join(dir, 'tmp'), { mode: 0o700 }) }
  const r = await podman(['run', '-d', '--name', b.name, '--label', `jibjarb.spec=${spec}`, '--pull', 'never', ...args], 120_000)
  if (r.code) throw new Error(`The box could not be started. ${clean(r.err).trim().slice(-600)}`)
  return b
}
