#!/usr/bin/env node
import { spawn } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, realpathSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { parseArgs } from 'node:util'
import { AdapterName, Id } from '../protocol/index.ts'
import { sweep } from './branches.ts'
import { CONFIG_DIR, DATA_DIR, expand, loadConfig, loadCredential, LocalProfile, moveConfig, saveConfig, saveCredential, VERSION, watchConfig } from './config.ts'
import { baseEnv, exec, profileEnv, quiesce } from './env.ts'
import { branch, identity, toplevel } from './git.ts'
import { Link } from './link.ts'
import { adapterFor, usable } from './adapters/index.ts'
import { Runner } from './runs.ts'
import { carryOut } from './turn.ts'
import { idFor, projectsFolder } from './projects.ts'
import { handOver, takeOver } from './rename.ts'
import { Updater } from './update.ts'

const HELP = `jibjarb ${VERSION} - connect this machine to a JibJarb hub

  jibjarb enroll <hub-url> [--name <name>]     request access; an administrator confirms the code
  jibjarb profile add <id> --adapter claude|codex [--label <text>] [--dir <path>] [--command <path>]
                      [--permission default|acceptEdits|plan|untrusted|on-request] [--api-key]
  jibjarb profile list | remove <id>
  jibjarb login <profile-id>                   official provider sign-in, kept on this machine
  jibjarb project folder [<path>]              where projects are found and created (default: your home directory)
  jibjarb project add <path> [--label <text>]  add a project from somewhere else
  jibjarb project list | remove <id>
  jibjarb doctor [--live]                      check every login at the same time (--live sends one tiny prompt each)
  jibjarb run                                  run the daemon in the foreground`
const die = (m: string): never => { console.error(m); process.exit(1) }

const { values: o, positionals: [cmd, a1, a2] } = parseArgs({ allowPositionals: true, options: { name: { type: 'string' }, adapter: { type: 'string' }, label: { type: 'string' }, dir: { type: 'string' }, command: { type: 'string' }, permission: { type: 'string' }, 'api-key': { type: 'boolean' }, simulated: { type: 'boolean' }, live: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } } })
if (cmd === 'run') moveConfig()
const cfg = loadConfig()

async function post(hub: string, path: string, body: unknown) {
  const r = await fetch(new URL(path, hub), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).catch((e) => die(`Cannot reach ${hub}: ${e.cause?.message ?? e.message}`))
  const j: any = await r.json().catch(() => ({}))
  return r.ok ? j : die(j.error ?? `The hub answered ${r.status}.`)
}

async function enroll() {
  if (!a1) die('Usage: jibjarb enroll <hub-url>')
  const hub = new URL(/^https?:\/\//.test(a1!) ? a1! : 'https://' + a1)
  if (hub.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(hub.hostname)) die('The hub must use https.')
  const secret = randomBytes(32).toString('base64url'), name = o.name ?? hostname().split('.')[0]!
  const e = await post(hub.origin, '/api/enroll', { name, credentialHash: createHash('sha256').update(secret).digest('hex') })
  console.log(`\nIn JibJarb, open Machines, choose "Add machine" and enter this code:\n\n    ${e.code}\n\nThen confirm that it shows:\n\n    ${name}  ·  ${e.fingerprint}\n\nWaiting for approval (expires in 5 minutes)...`)
  for (;;) {
    await new Promise((r) => setTimeout(r, 2000))
    const p = await post(hub.origin, '/api/enroll/poll', { poll: e.poll })
    if (!p.machineId) continue
    saveCredential(secret); saveConfig({ ...loadConfig(), hub: hub.origin, machineId: p.machineId, name })
    return console.log(`Enrolled. The credential is stored in ${CONFIG_DIR} and readable only by you.`)
  }
}

async function profile() {
  if (a1 === 'list') return cfg.profiles.forEach((p) => console.log(`${p.id}\t${p.adapter}\t${p.label}\t${p.configDir}`))
  if (!a2 || !Id.safeParse(a2).success) die('Give the login a short id, for example: personal')
  const rest = cfg.profiles.filter((p) => p.id !== a2)
  if (a1 === 'remove') { saveConfig({ ...cfg, profiles: rest }); return console.log(`Removed ${a2}. Its login files were left in place.`) }
  if (a1 !== 'add') die(HELP)
  const adapter = AdapterName.safeParse(o.adapter).data ?? die('Choose --adapter claude or --adapter codex')
  if (o.simulated && process.env.SESSIONS_SIMULATE !== '1') die('Simulated logins need SESSIONS_SIMULATE=1 and are for development only.')
  const dir = expand(o.dir ?? join(CONFIG_DIR, 'profiles', a2!))
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const real = realpathSync(dir)
  if (rest.some((p) => p.configDir === real && p.adapter === adapter)) die('Another login already uses that directory. Each login needs its own.')
  const which = o.command ? expand(o.command) : (await exec('/bin/sh', ['-c', `command -v ${adapter}`], baseEnv())).out.trim()
  if (!which && !o.simulated) die(`${adapter} was not found on PATH. Install it or pass --command.`)
  const p = LocalProfile.safeParse({ id: a2, label: o.label ?? a2![0]!.toUpperCase() + a2!.slice(1), adapter, configDir: real, command: which || adapter, auth: o['api-key'] ? 'api-key' : 'subscription', permission: o.permission, simulated: !!o.simulated })
  if (!p.success) return die(p.error.issues.map((i) => `${i.path}: ${i.message}`).join('\n'))
  if (p.data.permission && (adapter === 'claude') === ['untrusted', 'on-request'].includes(p.data.permission)) die(`--permission ${p.data.permission} does not apply to ${adapter}.`)
  saveConfig({ ...cfg, profiles: [...rest, p.data] })
  console.log(`Added ${p.data.label}. ${o.simulated ? 'This login is SIMULATED.' : `Sign in with: jibjarb login ${a2}`}\nA running daemon picks this up within a few seconds.`)
}

async function project() {
  if (a1 === 'folder') {
    if (!a2) return console.log(cfg.folder ?? projectsFolder())
    const folder = projectsFolder(a2) ?? die(`${expand(a2)} is not a folder.`)
    if (folder === '/') die('Choose a folder for projects, not the whole system.')
    saveConfig({ ...cfg, folder }); return console.log(`Projects are now found and created in ${folder}.\nA running daemon picks this up within a few seconds.`)
  }
  if (a1 === 'list') return cfg.projects.forEach((p) => console.log(`${p.id}\t${p.label}\t${p.root}`))
  if (a1 === 'remove') { saveConfig({ ...cfg, projects: cfg.projects.filter((p) => p.id !== a2) }); return }
  if (a1 !== 'add' || !a2) die(HELP)
  const path = expand(a2!)
  if (!existsSync(path)) die(`${path} does not exist.`)
  const root = realpathSync(path), top = await toplevel(root)
  if (top && top !== root) die(`Register the repository root instead: ${top}`)
  if (['/', process.env.HOME && realpathSync(process.env.HOME)].includes(root)) die('Register a project directory, not a whole home or system directory.')
  const old = cfg.projects.find((p) => p.root === root), pid = await identity(root)
  const p = { id: old?.id ?? idFor(root), projectId: pid ?? 'local:' + randomUUID(), label: o.label ?? basename(root), root }
  saveConfig({ ...cfg, projects: [...cfg.projects.filter((x) => x.root !== root), p] })
  console.log(`Registered ${p.label} (${root}${top ? `, ${await branch(root) ?? 'detached'}` : ''}).${pid ? '' : '\nIt has no complete Git history, so sessions here cannot move to another machine.'}\nA running daemon picks this up within a few seconds.`)
}

async function doctor() {
  const ps = cfg.profiles.filter(usable)
  if (!ps.length) die('No logins configured. Start with: jibjarb profile add personal --adapter claude')
  if (new Set(ps.map((p) => p.adapter + p.configDir)).size !== ps.length) die('Two logins share a configuration directory.')
  const res = await Promise.all(ps.map(async (p) => {
    const h = await adapterFor(p).check(p)
    if (!o.live || h.status !== 'ready') return { p, h, live: '' }
    const runId = 'doctor-' + randomUUID(); let said = ''
    const run = adapterFor(p).start({ runId, prompt: 'Reply with only the word: ready', cwd: realpathSync(tmpdir()), home: false, model: p.adapter === 'claude' ? 'haiku' : null, profile: p, env: profileEnv(p, runId), emit() {}, image() {}, read() {}, text: (_, d) => { said += d }, ask: async () => ({ decision: 'deny' }), permission: () => 'ask', mode: 'default', images: [], scratch: realpathSync(tmpdir()) })
    const t = setTimeout(() => run.cancel(), 60_000), r = await run.done
    clearTimeout(t); await quiesce(runId)
    return { p, h, live: r.status === 'completed' ? `answered "${said.trim().slice(0, 40)}"` : `live check ${r.status}: ${r.error ?? ''}` }
  }))
  for (const { p, h, live } of res) console.log(`${h.status === 'ready' && !live.startsWith('live') ? 'ok  ' : 'FAIL'} ${p.adapter} / ${p.label}${p.simulated ? ' (simulated)' : ''}  ${h.version ?? ''}  ${live || h.status}${h.fix ? `\n     ${h.fix}` : ''}`)
  console.log(`${ps.length} login(s) checked at the same time, each in its own directory.`)
  if (res.some((r) => r.h.status !== 'ready' || r.live.startsWith('live'))) process.exitCode = 1
}

async function run() {
  await handOver()
  const secret = loadCredential()
  if (!cfg.hub || !cfg.machineId || !secret) return die('This machine is not enrolled. Run: jibjarb enroll <hub-url>')
  if (process.getuid?.() === 0) die('Run the daemon as an unprivileged user, not root.')
  const r = new Runner(cfg)
  watchConfig((next) => {
    if (next.hub !== cfg.hub || next.machineId !== cfg.machineId) console.log('The enrollment changed. Restart the daemon to use it.')
    r.reload(next)
  })
  r.store.tidy(); await r.turns.check(); void sweep(r.store.worktrees().map((w) => w.path)).catch((e) => console.error('worktrees:', e.message))
  const survive = await r.turns.survive(); if (!survive) console.log('systemd does not give turns a group of their own here, so they end when this daemon does.')
  const link = new Link(r, cfg.hub, `${cfg.machineId}.${secret}`)
  let closing = false
  // Turns go on without the daemon and are found again by the next one, unless someone ends it by hand in a terminal.
  const stop = async (all = !survive) => {
    if (closing) return; closing = r.closing = true; clearInterval(t); clearInterval(c); r.watch.stop(); r.boxes.close()
    if (all) await r.stopAll('interrupted'); else { r.turns.leave(); await r.terminals.keep([]) }
    await link.stop(all ? 2000 : 300); process.exit(0)
  }
  const up = new Updater(cfg.hub, {
    busy: () => (!survive && r.store.running().length > 0) || r.calls > 0 || r.terminals.busy(), changed: () => r.onInventory(), restart: () => void stop(), // systemd starts it again
    prepare: () => import('@anthropic-ai/claude-agent-sdk').catch(() => {}), // kept in memory: npm may replace the files while it is in use
  })
  r.self = () => ({ build: up.build, selfUpdate: up.able, update: up.state }); r.onUpdate = () => up.retry(); link.onBuild = (b) => up.offer(b)
  await r.scan() // the hub must not see an inventory without them
  r.watch.start(); r.boxes.watch(); link.connect(); void r.checkProfiles(); void takeOver().catch((e) => console.error('renaming:', e.message))
  const t = setInterval(() => void r.checkProfiles(), 5 * 60_000)
  const c = setInterval(() => void r.turns.check().catch((e) => console.error('turns:', e.message)), 60_000)
  process.on('SIGINT', () => void stop(true)); process.on('SIGTERM', () => void stop())
  console.log(`jibjarb ${VERSION} running. Data: ${DATA_DIR}`)
}

if (o.help || !cmd) console.log(HELP)
else if (cmd === 'enroll') await enroll()
else if (cmd === 'profile') await profile()
else if (cmd === 'project') await project()
else if (cmd === 'doctor') await doctor()
else if (cmd === 'run') await run()
else if (cmd === 'turn' && a1) { await carryOut(a1); process.exit(0) } // started by the daemon only
else if (cmd === 'login') {
  const p = cfg.profiles.find((x) => x.id === a1) ?? die('Unknown login. See: jibjarb profile list')
  const c = spawn(p.command, p.adapter === 'claude' ? ['auth', 'login'] : ['login'], { stdio: 'inherit', env: { ...profileEnv(p), TERM: process.env.TERM ?? 'xterm', ...(process.env.DISPLAY ? { DISPLAY: process.env.DISPLAY } : {}), ...(process.env.WAYLAND_DISPLAY ? { WAYLAND_DISPLAY: process.env.WAYLAND_DISPLAY } : {}) } })
  c.on('error', () => die(`${p.command} could not be started.`)); c.on('exit', (n) => {
    process.exitCode = n ?? 1
    if (n === 0) saveConfig(loadConfig()) // makes a running daemon check its logins again
  })
} else die(HELP)
