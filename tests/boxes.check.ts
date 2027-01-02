// Real Claude Code in a box, without an account: a few lines in the box stand in for the API. Usage: pnpm build && tsx tests/boxes.check.ts
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { boxOf } from '../packages/protocol/index.ts'
import { runProcesses } from '../packages/daemon/env.ts'
import { until } from './fixture.ts'
import { Machine, REPOS, sleeping } from './machine.ts'

// Does what the last message asks for: "tool <name> <json>" calls it, everything else is answered with the number of messages and the instructions it has seen.
const API = `const say = (r, ev) => { r.writeHead(200, { 'content-type': 'text/event-stream' }); for (const e of ev) r.write('event: ' + e.type + '\\ndata: ' + JSON.stringify(e) + '\\n\\n'); r.end() }
require('http').createServer((q, r) => { let b = ''; q.on('data', (d) => b += d); q.on('end', () => {
  if (!q.url.includes('/messages') || q.url.includes('count_tokens')) { r.writeHead(404); return r.end('{}') }
  const m = JSON.parse(b), all = m.messages, last = all.filter((x) => x.role === 'user').at(-1), text = typeof last.content === 'string' ? last.content : last.content.map((c) => c.text ?? '').join('\\n'), t = m.tools?.length && text.match(/^tool (\\w+) (.*)$/m), done = Array.isArray(last.content) && last.content.some((c) => c.type === 'tool_result')
  const u = { input_tokens: 1, output_tokens: 1 }, block = t && !done ? { type: 'tool_use', id: 'toolu_' + Date.now(), name: t[1], input: {} } : { type: 'text', text: '' }
  const d = block.type === 'text' ? { type: 'text_delta', text: 'asked ' + (JSON.stringify(all).match(/codeword \\w+/g) ?? []).join() + ' guide:' + b.includes('one-2') + ' repo:' + b.includes('REPO-RULE') } : { type: 'input_json_delta', partial_json: t[2] }
  say(r, [{ type: 'message_start', message: { id: 'msg_' + Date.now(), type: 'message', role: 'assistant', model: m.model, content: [], stop_reason: null, usage: u } }, { type: 'content_block_start', index: 0, content_block: block }, { type: 'content_block_delta', index: 0, delta: d }, { type: 'content_block_stop', index: 0 }, { type: 'message_delta', delta: { stop_reason: block.type === 'text' ? 'end_turn' : 'tool_use' }, usage: u }, { type: 'message_stop' }])
}) }).listen(8123, '127.0.0.1')`
const m = new Machine(), ok = (s: string) => console.log('ok ', s)
try {
  await m.init(); const f = join(m.dir, 'config/config.json'), c = JSON.parse(readFileSync(f, 'utf8'))
  for (const id of ['real', 'real2']) { const configDir = join(m.dir, 'logins', id); mkdirSync(configDir, { mode: 0o700 }); c.profiles.push({ id, label: id, adapter: 'claude', configDir, command: process.env.CLAUDE_BIN ?? join(homedir(), '.local/bin/claude'), auth: 'api-key' }) }
  await m.down('SIGTERM'); writeFileSync(f, JSON.stringify(c)); await m.up()
  const t = crypto.randomUUID(), spec = { repos: REPOS }, settings = JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:8123', ANTHROPIC_API_KEY: 'sk-test' } })
  await m.turn(t, '!say made', { spec }); mkdirSync(join(m.home(t), '.claude')); writeFileSync(join(m.home(t), '.claude/settings.json'), settings); writeFileSync(join(m.home(t), '.api.js'), API)
  await m.turn(t, `!run echo REPO-RULE > two/CLAUDE.md; env -i PATH=$PATH setsid node ~/.api.js > /tmp/api.log 2>&1 &`, { spec }); await until('api', () => m.box(t)?.ports.includes(8123))
  for (const x of [crypto.randomUUID(), t]) { const t0 = Date.now(), r = await m.turn(x, '!say x', x === t ? { spec } : {}); console.log(x === t ? 'a turn in a running box:' : 'in a new one:', Date.now() - t0, 'ms, of that in the agent', r.end.durationMs) }
  const real = { spec, profileId: 'real', permission: null }, a = await m.turn(t, 'codeword HERON', real); assert.equal(a.end.status, 'completed', JSON.stringify(a)); assert.match(a.text, /codeword HERON guide:true repo:true/); ok('answers, and knows the home and what a repository says of itself')
  const b = await m.turn(t, 'tool Bash {"command":"pwd; cat /proc/self/cgroup | wc -l; echo $SESSIONS_RUN_ID","description":"x"}', { ...real, permission: 'all', nativeId: a.end.nativeId! }); assert.match(b.ran[0]!, /^\/home\/agent\n1\nr-/); assert.match(b.text, /HERON/); ok('goes on with the conversation and runs a command in the box')
  const e = await m.turn(t, 'tool Write {"file_path":"/home/agent/two/new.txt","content":"hi"}', { ...real, permission: 'edits' }); assert.equal(m.of(e.run, 'approval_requested').length, 0); assert.equal(readFileSync(join(m.home(t), 'two/new.txt'), 'utf8'), 'hi'); assert.equal((await m.call('checkout.diff', { checkoutId: boxOf(t) })).files.at(-1)!.path, 'two/new.txt'); ok('edits in the home count as inside the project')
  const q = await m.start(t, 'tool Write {"file_path":"/tmp/out.txt","content":"hi"}', { ...real, permission: 'edits' }); await until('asked', () => m.of(q, 'approval_requested')[0]); await m.cancel(q); assert.equal((await m.end(q)).status, 'cancelled'); ok('others are asked about')
  assert.deepEqual(await m.call('handoff.carry', { from: 'real', to: 'real2', nativeId: a.end.nativeId!, copy: true }), { possible: true }); const w = await m.turn(t, 'codeword STORK', { ...real, profileId: 'real2', nativeId: a.end.nativeId! }); assert.equal(w.end.status, 'completed', JSON.stringify(w)); assert.match(w.text, /HERON.*STORK/); ok('another login goes on with it')
  const s = await m.start(t, 'tool Bash {"command":"sleep 300","description":"x"}', { ...real, permission: 'all' }); await sleeping(s); await m.cancel(s); assert.equal((await m.end(s)).status, 'cancelled'); assert.deepEqual(runProcesses(s), []); ok('Stop ends it and its command')
} catch (e) { console.error(e, m.log.slice(-1500)); process.exitCode = 1 } finally { await m.close() }
process.exit()
