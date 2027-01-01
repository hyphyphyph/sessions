// Runs the REAL Codex binary and app-server protocol through our adapter, against a FAKE local model endpoint. No OpenAI account is used or verified.
// Usage: CODEX_BIN=/path/to/codex pnpm check:codex
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { codex } from '../packages/daemon/adapters/codex.ts'
import { profileEnv, quiesce, runProcesses } from '../packages/daemon/env.ts'
import type { LocalProfile } from '../packages/daemon/config.ts'
import { serveTools, type Tools } from '../packages/daemon/tools.ts'
import type { DaemonBody } from '../packages/protocol/index.ts'
import { git, makeRepo, until } from './fixture.ts'
const command = process.env.CODEX_BIN ?? 'codex', base = join(homedir(), '.cache'); mkdirSync(base, { recursive: true })
const dir = mkdtempSync(join(base, 'sessions-codex-')), repo = join(dir, 'repo'), home = join(dir, 'home'); mkdirSync(home); makeRepo(repo)
let step: (tools: any[], input: any[]) => any[] = () => [], seen: any[] = []
const srv = createServer((q, s) => { let b = ''; q.on('data', (d) => b += d); q.on('end', () => {
  if (!q.url!.endsWith('/responses')) { s.statusCode = 404; return s.end('{}') }
  const j = JSON.parse(b || '{}'); seen.push(j); s.setHeader('content-type', 'text/event-stream'); const id = 'resp_' + seen.length, ev = (o: any) => s.write(`event: ${o.type}\ndata: ${JSON.stringify(o)}\n\n`)
  ev({ type: 'response.created', response: { id } })
  for (const item of step(j.tools ?? [], j.input ?? [])) { ev({ type: 'response.output_item.added', output_index: 0, item: { ...item, content: item.content && [] } }); if (item.type === 'message') for (const w of item.content[0].text.split(/(?<= )/)) ev({ type: 'response.output_text.delta', item_id: item.id, output_index: 0, content_index: 0, delta: w }); ev({ type: 'response.output_item.done', output_index: 0, item }) }
  ev({ type: 'response.completed', response: { id, usage: { input_tokens: 1, input_tokens_details: null, output_tokens: 1, output_tokens_details: null, total_tokens: 2 } } }); s.end()
}) })
await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
const p: LocalProfile = { id: 'cx', label: 'Fixture', adapter: 'codex', configDir: home, command, auth: 'api-key', simulated: false }
const msg = (text: string) => ({ type: 'message', role: 'assistant', id: 'msg_' + seen.length, content: [{ type: 'output_text', text, annotations: [] }] })
const sh = (tools: any[], cmd: string) => { const n = tools.map((t) => t.name), exec = n.includes('exec_command'); assert(exec || n.includes('shell') || n.includes('shell_command'), 'tools: ' + n); const name = exec ? 'exec_command' : n.includes('shell') ? 'shell' : 'shell_command'; return { type: 'function_call', id: 'fc_' + seen.length, call_id: 'call_' + seen.length, name, arguments: JSON.stringify(exec ? { cmd } : name === 'shell' ? { command: ['sh', '-c', cmd] } : { command: cmd }) } }
const turn = (runId: string, nativeId: string | null, decide: 'allow' | 'deny', tools: Tools | null = null, cwd = repo) => { const ev: DaemonBody[] = [], asks: any[] = []; let text = ''; const r = codex.start({ runId, prompt: 'go', cwd, tools, home: false, nativeId, profile: p, env: profileEnv(p, runId), emit: (b) => ev.push(b), image() {}, read(id) { ev.push({ type: 'said', actionId: id, text: '' }) }, text: (_, d) => { text += d }, ask: async (a) => { asks.push(a); return { decision: decide } }, permission: () => null, mode: 'default', images: [], scratch: dir }); return { r, ev, asks, get text() { return text } } }
try {
  assert.equal((await codex.check({ ...p, auth: 'subscription' })).status, 'signed_out'); console.log('ok  a signed-out login is reported as signed out')
  execFileSync(command, ['login', '--with-api-key'], { env: profileEnv(p), input: 'sk-fixture-not-a-real-key', stdio: ['pipe', 'ignore', 'pipe'] })
  assert.equal((await codex.check({ ...p, auth: 'subscription' })).status, 'error'); const c = await codex.check(p); assert.equal(c.status, 'ready'); console.log(`ok  codex ${c.version}: an API key is refused for a subscription login; ${c.models.length} models listed`)
  writeFileSync(join(home, 'config.toml'), `model = "fixture"\nmodel_provider = "fixture"\n[model_providers.fixture]\nname = "fixture"\nbase_url = "http://127.0.0.1:${(srv.address() as AddressInfo).port}/v1"\nwire_api = "responses"\n`)
  const out = (i: any[]) => i.some((x) => x.type === 'function_call_output')
  step = (t, i) => out(i) ? [msg('All finished now.')] : [sh(t, 'touch made-by-codex && echo built')]
  const a = turn('codex-1', null, 'allow'), ra = await a.r.done; assert.equal(ra.status, 'completed', JSON.stringify([ra, a.ev])); assert.equal(a.asks.length, 1); assert.match(a.asks[0].command, /touch made-by-codex/); assert.equal(a.asks[0].cwd, repo); assert(existsSync(join(repo, 'made-by-codex'))); assert.equal(a.text, 'All finished now.')
  const f = a.ev.find((e) => e.type === 'tool_finished') as any; assert.equal(f.exitCode, 0); assert.match(f.output, /built/); console.log('ok  command approval, output, exit code and streamed text')
  const before = seen.length; step = () => [msg('Resumed.')]; const b = turn('codex-2', ra.nativeId!, 'allow'), rb = await b.r.done; assert.equal(rb.status, 'completed'); assert.equal(rb.nativeId, ra.nativeId); assert(JSON.stringify(seen[before].input).includes('All finished now.')); console.log('ok  exact native thread resume carries history')
  step = (t, i) => out(i) ? [msg('Understood.')] : [sh(t, 'touch denied-file')]; const d = turn('codex-3', null, 'deny'); assert.equal((await d.r.done).status, 'completed'); assert(!existsSync(join(repo, 'denied-file'))); assert.equal((d.ev.find((e) => e.type === 'tool_finished') as any).status, 'declined'); console.log('ok  a denied command does not run')
  step = (t) => [sh(t, 'sleep 40')]; const e = turn('codex-4', null, 'allow'); await until('command', () => e.asks.length && runProcesses('codex-4').length > 1); await new Promise((r) => setTimeout(r, 500)); e.r.cancel(); assert.equal((await e.r.done).status, 'cancelled'); await quiesce('codex-4'); assert.deepEqual(runProcesses('codex-4'), []); console.log('ok  interrupt ends the turn and its command')
  const used: any[] = [], served = (await serveTools(async (tool, input) => { used.push([tool, input]); await new Promise((r) => setTimeout(r, 1500)); return 'Two are running.' }))!
  step = (t, i) => { if (out(i)) return [msg('Started.')]; const ns = t.find((x) => x.name === 'mcp__sessions' || x.tools?.some((y: any) => y.name === 'list_subsessions')), flat = t.find((x) => /list_subsessions$/.test(x.name)); assert(ns || flat, 'no tool: ' + JSON.stringify(t.map((x) => x.name ?? x.type))); return [{ type: 'function_call', id: 'fc_t', call_id: 'call_t', ...(ns ? { namespace: ns.name, name: 'list_subsessions' } : { name: flat.name }), arguments: '{}' }] }
  const g = turn('codex-5', null, 'deny', served.tools); assert.equal((await g.r.done).status, 'completed', JSON.stringify(g.ev)); served.close(); assert.deepEqual(used, [['list_subsessions', {}]]); assert.equal(g.asks.length, 0); assert(JSON.stringify(seen.at(-1).input).includes('Two are running.')); console.log('ok  the tools for sub-sessions work, and only the daemon asks about them')
  const more = (actionId: string, mode: 'default' | 'plan' = 'default') => ({ actionId, text: `Message ${actionId}`, mode, images: [], model: null, effort: null })
  const first = seen.length; step = (t, i) => out(i) ? [msg('Read it.')] : [sh(t, 'sleep 2; echo slept')]; const s = turn('codex-7', null, 'allow'); assert.equal(await s.r.say!(more('early')), true); await until('command', () => s.ev.some((e) => e.type === 'tool_started')); assert.equal(await s.r.say!(more('mid')), true); assert.equal(await s.r.say!(more('plan', 'plan')), false)
  assert.equal((await s.r.done).status, 'completed'); assert(JSON.stringify(seen.slice(first + 1).map((x) => x.input)).includes('Message mid')); const order = s.ev.map((e) => e.type === 'said' ? e.actionId : e.type).filter((x) => ['early', 'mid', 'tool_finished'].includes(x)); assert.deepEqual([...order].sort(), ['early', 'mid', 'tool_finished']); assert(order.indexOf('mid') > order.indexOf('tool_finished'), order.join()); assert.equal(await s.r.say!(more('late')), false); console.log(`ok  messages during a turn are read at its next step: ${order.join(', ')}`)
  const wt = join(dir, 'wt'); git(repo, 'worktree', 'add', '-q', '-b', 'side', wt); step = (t, i) => out(i) ? [msg('Done.')] : [sh(t, 'echo x > new && git add new && git commit -qm new')]
  const h = turn('codex-6', null, 'allow', null, wt); assert.equal((await h.r.done).status, 'completed'); assert.equal(git(wt, 'log', '-1', '--format=%s').trim(), 'new', JSON.stringify(h.ev)); console.log(`ok  a commit in a worktree works, ${h.asks.length} approval`)
  assert(git(repo, 'status', '--short').includes('made-by-codex'))
} catch (e) { console.error(e); process.exitCode = 1 } finally { for (const i of [1, 2, 3, 4, 5, 6, 7]) await quiesce('codex-' + i); srv.closeAllConnections(); srv.close(); rmSync(dir, { recursive: true, force: true }) }
process.exit()
