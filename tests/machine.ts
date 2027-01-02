// A real daemon that runs sessions in real containers, with a hub of a few lines: only the machine's side is looked at with it.
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WebSocketServer, type WebSocket } from 'ws'
import { boxOf, type Access, type BoxSpec, type DaemonBody, type Inventory, type RpcName, type RpcParams, type RpcResult } from '../packages/protocol/index.ts'
import { runProcesses } from '../packages/daemon/env.ts'
import { SLOW, freePort, until } from './fixture.ts'

export const SOCKET = process.env.SESSIONS_PODMAN ?? join(process.env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid!()}`, 'podman/podman.sock')
export const podman = (...a: string[]) => execFileSync('podman', ['--url', 'unix://' + SOCKET, ...a], { stdio: ['ignore', 'pipe', 'pipe'], cwd: '/' }).toString().trim()
export const able = (() => { try { return podman('info', '--format', '{{.Host.Security.Rootless}}') === 'true' } catch { return false } })()
// Two repositories of the same name and one more, behind an address that only this image knows. Also a server for SSH, see `gitServer`, and no trust needed for the https of a test.
const FILE = `FROM docker.io/library/node:26-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates git openssh-client openssh-server && rm -rf /var/lib/apt/lists/*
RUN set -e; git config --system url.file:///srv/git/.insteadOf https://git.test/; git config --system safe.directory '*'; git config --system http.sslVerify false; git config --system init.defaultBranch main; for r in a/one b/one two; do git init -q /tmp/w; cd /tmp/w; echo "# $r" > README.md; mkdir src; echo 'int x;' > src/x.c; git add .; git -c user.name=T -c user.email=t@example.invalid commit -qm Initial; git clone -q --bare . /srv/git/$r.git; cd /; rm -rf /tmp/w; done; chmod -R a+rwX /srv/git
`
export const IMAGE = 'localhost/jibjarb-test-box:' + createHash('sha256').update(FILE).digest('hex').slice(0, 12)
/** Made once before all tests, see `build.ts`. Building takes what the tests would need, and a second build would replace the image under running ones. */
export function haveImage() { try { podman('image', 'exists', IMAGE) } catch { const d = mkdtempSync(join(tmpdir(), 'sessions-img-')); writeFileSync(join(d, 'Containerfile'), FILE); try { podman('build', '-t', IMAGE, '-f', join(d, 'Containerfile'), d) } finally { rmSync(d, { recursive: true, force: true }) } } }
export const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='

type Body<T> = Extract<DaemonBody, { type: T }>
export class Machine {
  dir = mkdtempSync(join(tmpdir(), 'sessions-box-')); data = join(this.dir, 'data'); log = ''; inv?: Inventory; proc?: ChildProcess; events = new Map<string, DaemonBody[]>(); gen = 0; private gens = new Map<string, number>()
  /** What the hub answers when a turn asks for access: that, an error, or nothing. `asked` has the turns that did. */
  access: (run: string) => Access | string | null = () => ({ keys: [], github: [], notes: [] }); asked: string[] = []; /** What the hub says it knows. */ knows: object = { access: true }; /** Whether it takes connections. */ there = true
  private ws?: WebSocket; private wss?: WebSocketServer; private n = 0; private open = new Map<string, { ok: (d: any) => void; no: (e: Error) => void }>()
  env: Record<string, string> = { PATH: process.env.PATH!, HOME: this.dir, USER: 'agent', LANG: 'C.UTF-8', SESSIONS_SIMULATE: '1', SESSIONS_CONFIG_DIR: join(this.dir, 'config'), SESSIONS_DATA_DIR: this.data, SESSIONS_BOX_IMAGE: IMAGE, SESSIONS_BOX_MS: '300', ANTHROPIC_API_KEY: 'sk-ant-should-never-reach-a-box-00000', ...(process.env.XDG_RUNTIME_DIR ? { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR } : {}) }
  async init() {
    haveImage()
    const port = await freePort(); this.wss = new WebSocketServer({ port, host: '127.0.0.1' })
    this.wss.on('connection', (ws) => {
      if (!this.there) return ws.terminate()
      this.ws = ws; const send = (m: object) => ws.send(JSON.stringify(m))
      ws.on('message', (raw) => {
        const m = JSON.parse(raw.toString())
        if (m.t === 'hello') { this.inv = m.inventory; send({ t: 'welcome', protocol: 2, machineId: 'm', images: true, subs: true, background: true, agents: true, ...this.knows }) }
        else if (m.t === 'ask') { this.asked.push(m.runId); const a = this.access(m.runId); if (a !== null) send({ t: 'answer', id: m.id, ok: typeof a === 'object', text: typeof a === 'string' ? a : JSON.stringify(a) }) }
        else if (m.t === 'inventory') this.inv = m.inventory
        else if (m.t === 'events') { for (const e of m.events) { const l = this.events.get(e.runId) ?? []; l.push(e.body); this.events.set(e.runId, l) } send({ t: 'ack', upTo: m.events.at(-1).n }) }
        else if (m.t === 'res') { const w = this.open.get(m.id); this.open.delete(m.id); if (m.ok) w?.ok(m.data); else w?.no(new Error(m.error)) }
      })
    })
    const login = (id: string, adapter = 'claude') => { const configDir = join(this.dir, 'logins', id); mkdirSync(configDir, { recursive: true, mode: 0o700 }); return { id, label: id, adapter, configDir, command: adapter, simulated: true } }
    mkdirSync(join(this.dir, 'config')); writeFileSync(join(this.dir, 'config/credential'), 'x'.repeat(40)); writeFileSync(join(this.dir, 'config/config.json'), JSON.stringify({ hub: `http://127.0.0.1:${port}`, machineId: 'm', profiles: [login('personal'), login('work'), login('codex', 'codex')], projects: [] }))
    writeFileSync(join(this.dir, '.gitconfig'), '[user]\n\tname = "Derek \\"D\\" McTavish"\n\temail = derek@example.invalid\n'); await this.up(); return this
  }
  async up() { this.inv = undefined; const p = this.proc = spawn(process.execPath, [join(import.meta.dirname, '../dist/download/sessions.mjs'), 'run'], { env: this.env, stdio: ['ignore', 'pipe', 'pipe'] }); p.stdout!.on('data', (d) => this.log += d); p.stderr!.on('data', (d) => this.log += d); await until('connected', () => this.inv) }
  /** The connection ends, and no other one is taken until `there` is true. */
  away() { this.there = false; this.ws?.terminate() }
  async down(sig: NodeJS.Signals) { const p = this.proc!; p.kill(sig); await until('daemon ended', () => p.exitCode !== null || p.signalCode !== null) }
  call<K extends RpcName>(method: K, params: RpcParams<K>): Promise<RpcResult[K]> { const id = String(++this.n); return new Promise((ok, no) => { const t = setTimeout(() => no(new Error(`${method} was not answered. ${this.log.slice(-1000)}`)), 30_000); this.open.set(id, { ok: (d) => { clearTimeout(t); ok(d) }, no: (e) => { clearTimeout(t); no(e) } }); this.ws!.send(JSON.stringify({ t: 'req', id, method, params })) }) }
  async start(thread: string, prompt: string, o: Partial<RpcParams<'run.start'>> & { spec?: Partial<BoxSpec> } = {}) {
    const runId = 'r-' + randomUUID(), { spec, ...rest } = o; this.gens.set(runId, ++this.gen)
    await this.call('run.start', { runId, threadId: thread, generation: this.gens.get(runId)!, checkoutId: boxOf(thread), profileId: 'personal', prompt, mode: 'default', permission: 'all', images: [], box: { repos: [], image: null, setup: '', logins: null, key: 'box:p1', ...spec }, ...rest }); return runId
  }
  at(run: string) { return { runId: run, generation: this.gens.get(run)! } }
  cancel(run: string) { return this.call('run.cancel', this.at(run)) }
  of<T extends DaemonBody['type']>(run: string, type: T) { return (this.events.get(run) ?? []).filter((b) => b.type === type) as Body<T>[] }
  end(run: string, ms = 25_000 * SLOW) { return until('turn over', () => this.of(run, 'run_finished')[0], ms).then((e) => { if (e.status === 'failed') console.log('TURN FAILED', e.error, this.log.slice(-1500)); return e }).catch((e) => { throw new Error(`${e.message} ${JSON.stringify(this.events.get(run))} ${this.log.slice(-2000)}`) }) }
  async turn(thread: string, prompt: string, o: Parameters<Machine['start']>[2] = {}) { const run = await this.start(thread, prompt, o), end = await this.end(run); return { run, end, text: this.of(run, 'text').map((b) => b.delta).join(''), ran: this.of(run, 'tool_finished').map((b) => b.output ?? ''), steps: this.of(run, 'tool_started').map((b) => `${b.name}: ${b.summary}`), notices: this.of(run, 'notice').map((b) => b.message) } }
  box(thread: string) { return this.inv?.boxes?.list.find((b) => b.thread === thread) }
  home(thread: string) { return join(this.data, 'boxes', thread, 'home') }
  async close() {
    if (this.proc && this.proc.exitCode === null && this.proc.signalCode === null) { this.proc.kill('SIGINT'); await until('ended', () => this.proc!.exitCode !== null || this.proc!.signalCode !== null).catch(() => this.proc!.kill('SIGKILL')) }
    this.wss?.close(); for (const id of podman('ps', '-aq', '--filter', `label=jibjarb.data=${this.data}`).split('\n').filter(Boolean)) podman('rm', '-f', '-t', '0', id)
    try { rmSync(this.dir, { recursive: true, force: true }) } catch { podman('run', '--rm', '--userns', 'keep-id', '--user', '0:0', '-v', `${this.dir}:/d`, IMAGE, 'rm', '-rf', '/d/data'); rmSync(this.dir, { recursive: true, force: true }) }
  }
}
/** A server with a private repository for SSH, which takes only these keys. It goes with the machine. */
export async function gitServer(m: Machine, keys: string[]) {
  const port = await freePort(), name = 'jibjarb-test-git-' + randomUUID()
  podman('run', '-d', '--name', name, '--label', `jibjarb.data=${m.data}`, '-p', `${port}:22`, '--entrypoint', 'sh', IMAGE, '-c', `useradd -m -s /bin/sh git && passwd -d git && mkdir -p /run/sshd /home/git/.ssh && printf '%s\\n' "$@" > /home/git/.ssh/authorized_keys && mv /srv/git/two.git /home/git/boat.git && chown -R git /home/git && chmod 700 /home/git/.ssh && ssh-keygen -A && exec /usr/sbin/sshd -D -e`, 'sh', ...keys)
  await until('git server', () => podman('exec', name, 'sh', '-c', 'cat /run/sshd.pid'), 30_000)
  return { url: `ssh://git@host.containers.internal:${port}/home/git/boat.git`, git: (...a: string[]) => podman('exec', '-u', 'git', name, 'git', '-C', '/home/git/boat.git', ...a) }
}
export const REPOS = ['https://git.test/a/one.git', 'https://git.test/b/one', 'https://git.test/two.git'], id = () => randomUUID()
export const inspect = (thread: string, f: string) => podman('inspect', `jibjarb-${thread}`, '--format', f)
/** Waits for so many `sleep` of a turn. Just counting its processes would also find what reads and writes files for it. */
export const sleeping = (run: string, n = 1) => until('commands', () => runProcesses(run).filter((p) => { try { return readFileSync(`/proc/${p}/cmdline`, 'utf8').startsWith('sleep\0') } catch { return false } }).length >= n, 25_000)
