// LIVE check: turns of real Claude Code and real Codex go on while the systemd service of the daemon is restarted, and Claude continues after its process was lost.
// Uses a little of your subscription (Haiku). Codex is the real program with a FAKE local model. The service has a name of its own; an installed daemon is not touched.
// Usage: LIVE_CLAUDE_DIR=~/.claude-personal CODEX_BIN=/path/to/codex pnpm check:live-restart
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { runProcesses } from '../packages/daemon/env.ts'
import { until, world } from './fixture.ts'
const dir = resolve((process.env.LIVE_CLAUDE_DIR ?? '').replace(/^~/, homedir())); assert(process.env.LIVE_CLAUDE_DIR && existsSync(dir), 'Set LIVE_CLAUDE_DIR to a signed-in Claude configuration directory')
const t0 = Date.now(), ok = (m: string) => console.log(`ok  ${((Date.now() - t0) / 1000).toFixed(1)}s  ${m}`), unit = `sessions-check-${process.pid}.service`, ctl = (...a: string[]) => spawnSync('systemctl', ['--user', ...a]).stdout.toString().trim()
let n = 0; const model = createServer((q, s) => { let b = ''; q.on('data', (d) => b += d); q.on('end', () => {
  if (!q.url!.endsWith('/responses')) { s.statusCode = 404; return s.end('{}') }
  const j = JSON.parse(b), id = 'r' + n++, done = j.input.some((x: any) => x.type === 'function_call_output'), exec = j.tools.some((t: any) => t.name === 'exec_command'), cmd = 'sleep 9; echo CODEX-DONE > codex.txt'; s.setHeader('content-type', 'text/event-stream'); const ev = (o: any) => s.write(`event: ${o.type}\ndata: ${JSON.stringify(o)}\n\n`); ev({ type: 'response.created', response: { id } })
  const item = done ? { type: 'message', role: 'assistant', id: 'm' + n, content: [{ type: 'output_text', text: 'CODEX-SURVIVED', annotations: [] }] } : { type: 'function_call', id: 'f' + n, call_id: 'c' + n, name: exec ? 'exec_command' : 'shell_command', arguments: JSON.stringify(exec ? { cmd, yield_time_ms: 20_000 } : { command: cmd }) }
  ev({ type: 'response.output_item.added', output_index: 0, item: { ...item, content: [] } }); if (done) ev({ type: 'response.output_text.delta', item_id: item.id, output_index: 0, content_index: 0, delta: 'CODEX-SURVIVED' }); ev({ type: 'response.output_item.done', output_index: 0, item })
  ev({ type: 'response.completed', response: { id, usage: { input_tokens: 1, input_tokens_details: null, output_tokens: 1, output_tokens_details: null, total_tokens: 2 } } }); s.end()
}) })
await new Promise<void>((r) => model.listen(0, '127.0.0.1', r))
const w = await world({ machines: ['forge'] })
try {
  const m = w.machines.forge!, f = join(m.env.SESSIONS_CONFIG_DIR!, 'config.json'), c = JSON.parse(readFileSync(f, 'utf8')), cx = join(m.dir, 'codex'); mkdirSync(cx)
  c.profiles.push({ id: 'real', label: 'Real', adapter: 'claude', configDir: dir, command: process.env.CLAUDE_BIN ?? join(homedir(), '.local/bin/claude') })
  const codex = process.env.CODEX_BIN; if (codex) {
    execFileSync(codex, ['login', '--with-api-key'], { env: { PATH: process.env.PATH, HOME: m.dir, CODEX_HOME: cx }, input: 'sk-fixture-not-a-real-key', stdio: ['pipe', 'ignore', 'ignore'] })
    writeFileSync(join(cx, 'config.toml'), `model = "fixture"\nmodel_provider = "fixture"\n[model_providers.fixture]\nname = "fixture"\nbase_url = "http://127.0.0.1:${(model.address() as AddressInfo).port}/v1"\nwire_api = "responses"\n`); c.profiles.push({ id: 'cx', label: 'Fixture', adapter: 'codex', configDir: cx, command: codex, auth: 'api-key' })
  }
  m.proc!.kill('SIGTERM'); await until('stopped', () => m.proc!.exitCode !== null); writeFileSync(f, JSON.stringify(c))
  execFileSync('systemd-run', ['--user', '--quiet', '--collect', `--unit=${unit}`, '-p', 'KillMode=mixed', '-p', 'TimeoutStopSec=25', '-p', 'NoNewPrivileges=yes', ...Object.entries({ ...m.env, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR! }).map(([k, v]) => `--setenv=${k}=${v}`), process.execPath, join(import.meta.dirname, '../dist/download/sessions.mjs'), 'run'])
  const ready = () => until('ready', async () => { const x = (await w.admin.state()).machines[0]; return x.online && ['real', ...(codex ? ['cx'] : [])].every((id) => x.inventory.profiles.find((p: any) => p.id === id)?.status === 'ready') }, 40_000); await ready(); ok('the service runs')
  const start = async (profile: string, text: string) => w.admin.ok('POST', '/api/threads', { target: await w.target('forge', profile), ...(profile === 'real' ? { model: 'haiku' } : {}), actionId: 'r-' + Math.random(), permission: 'all', worktree: { from: null }, text }).then((r) => r.id as string)
  const at = async (id: string, file: string) => join((await w.admin.thread(id)).path, file), busy = (id: string) => until('command', async () => { const e = await w.admin.events(id); return e.some((x) => x.body.type === 'tool_started') }, 40_000), said = async (id: string) => (await w.admin.events(id)).flatMap((e) => e.body.type === 'user_message' ? [e.body.from ?? 'user'] : [])
  const a = await start('real', 'Use Bash (not in the background) to run exactly: sleep 9; echo CLAUDE-DONE > claude.txt. When it has ended, answer with exactly: CLAUDE-SURVIVED'), b = codex ? await start('cx', 'go') : null
  await Promise.all([a, ...(b ? [b] : [])].map(busy)); ctl('restart', unit); ok('restarted while both commands ran')
  await Promise.all([[a, 'claude.txt', 'CLAUDE'], ...(b ? [[b, 'codex.txt', 'CODEX']] : [])].map(async ([id, file, name]) => {
    await until('end', async () => { const t = await w.admin.thread(id!); return t && !t.run }, 60_000); assert.equal((await w.admin.thread(id!)).lastStatus, 'completed', JSON.stringify((await w.admin.events(id!)).slice(-3))); assert.match(readFileSync(await at(id!, file!), 'utf8'), new RegExp(name + '-DONE')); assert((await w.admin.text(id!)).includes(name + '-SURVIVED')); assert.deepEqual(await said(id!), ['user']); ok(`${name}: the same turn went on, its command finished, and it answered`)
  }))
  await ready(); const d = await start('real', 'Remember the word PELICAN. Use Bash (not in the background) to run exactly: echo started > part.txt; sleep 25; echo ended > part.txt. Then answer with exactly the word you remembered.'); await until('command', async () => existsSync(await at(d, 'part.txt')), 40_000)
  const run = (await w.admin.thread(d)).run.id; ctl('kill', '--signal=KILL', `sessions-turn-${run}.scope`); await until('continued', async () => (await said(d)).includes('restart'), 20_000); assert.deepEqual(runProcesses(run), []); ok('a lost turn left nothing running, and Claude was told to continue')
  await until('end', async () => !(await w.admin.thread(d)).run, 90_000); assert.equal((await w.admin.thread(d)).lastStatus, 'completed'); assert((await w.admin.text(d)).includes('PELICAN')); assert.match(readFileSync(await at(d, 'part.txt'), 'utf8'), /ended/); ok('it did the work again and still knew the conversation')
  await until('no groups left', () => !ctl('list-units', '--plain', '--no-legend', `sessions-turn-${run}*`))
} finally { ctl('kill', '--signal=INT', unit); await until('service ended', () => ctl('is-active', unit) !== 'active').catch(() => {}); ctl('stop', unit); model.close(); await w.close() }
