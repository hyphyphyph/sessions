// LIVE check: real Claude Code through hub and daemons. Uses a little of your subscription (Haiku).
// Usage: LIVE_CLAUDE_DIR=~/.claude-personal [LIVE_CLAUDE_DIR_2=~/.claude-work] pnpm check:live
import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { runProcesses } from '../packages/daemon/env.ts'
import { until, world } from './fixture.ts'
const dir = resolve((process.env.LIVE_CLAUDE_DIR ?? '').replace(/^~/, homedir())), dir2 = process.env.LIVE_CLAUDE_DIR_2 && resolve(process.env.LIVE_CLAUDE_DIR_2.replace(/^~/, homedir()))
assert(process.env.LIVE_CLAUDE_DIR && existsSync(dir), 'Set LIVE_CLAUDE_DIR to a signed-in Claude configuration directory')
const t0 = Date.now(), ok = (m: string) => console.log(`ok  ${((Date.now() - t0) / 1000).toFixed(1)}s  ${m}`), w = await world({ machines: ['snotrock', 'brainrock'] })
try {
  await Promise.all(Object.entries(w.machines).map(async ([name, m]) => {
    const f = join(m.env.SESSIONS_CONFIG_DIR!, 'config.json'), c = JSON.parse(readFileSync(f, 'utf8')), command = process.env.CLAUDE_BIN ?? join(homedir(), '.local/bin/claude')
    c.profiles.push({ id: 'real', label: 'Real', adapter: 'claude', configDir: dir, command }); if (dir2) c.profiles.push({ id: 'real2', label: 'Real 2', adapter: 'claude', configDir: dir2, command })
    writeFileSync(f, JSON.stringify(c)); m.proc!.kill('SIGTERM'); await until('stopped', () => m.proc!.exitCode !== null); await w.run(name)
  }))
  const p = (await w.admin.state()).machines[0].inventory.profiles.find((x: any) => x.id === 'real'); assert.deepEqual([p.status, p.simulated], ['ready', false]); ok(`real Claude ${p.version} is ready although ANTHROPIC_API_KEY was set in the daemon environment`)
  const target = { ...(await w.target('snotrock', 'real')), model: 'haiku' }, repo = w.machines.snotrock!.repo
  const approve = async (id: string) => { let n = 0; for (;;) { const t = await w.admin.thread(id); if (!t.run) return n; const e = await w.admin.events(id), a = e.filter((x) => x.body.type === 'approval_requested').at(-1)?.body as any; if (t.waiting && a) { n++; await w.admin.req('POST', `/api/approvals/${a.approvalId}`, { decision: 'allow' }) } await new Promise((r) => setTimeout(r, 100)) } }
  const id = await w.admin.start(target, 'Remember the codeword PELICAN. Use the Write tool to create notes.txt containing exactly "hello". Then use Bash to run exactly: wc -c notes.txt. Then reply done.')
  const n = await approve(id); let ev = await w.admin.events(id); assert.equal((await w.admin.thread(id)).lastStatus, 'completed', JSON.stringify(ev.at(-1))); assert(n >= 1); assert.equal(readFileSync(join(repo, 'notes.txt'), 'utf8').trim(), 'hello')
  assert(ev.some((e) => e.body.type === 'tool_finished' && e.body.files?.length)); ok(`streamed turn with ${n} approval(s), edit shown as a diff`)
  await w.admin.ok('POST', `/api/threads/${id}/messages`, { text: 'What is the codeword? Reply with that word only.', model: 'haiku', actionId: 'live-2' }); await approve(id); const last = async () => { const e = await w.admin.events(id), r = e.at(-1)!.runId; return e.filter((x) => x.runId === r).map((x) => x.body.type === 'text' ? x.body.delta : '').join('') }
  assert.match(await last(), /PELICAN/i); ok('exact native resume remembered the conversation')
  const h = await w.admin.ok('POST', `/api/threads/${id}/handoffs`, { machineId: w.machines.brainrock!.id, profileId: dir2 ? 'real2' : 'real', model: 'haiku' }); assert.deepEqual(h.blockers, [])
  await w.admin.ok('POST', `/api/handoffs/${h.id}/commit`, { confirm: true, context: h.context, untracked: ['notes.txt'], text: 'Without using tools: which codeword was I told to remember, and which file was created? One short sentence.', actionId: 'live-3' }); await approve(id)
  const t = await w.admin.thread(id), said = await last(); assert.equal(t.lastStatus, 'completed'); assert.match(said, /PELICAN/i); assert.match(said, /notes\.txt/); assert.equal(readFileSync(join(t.path, 'notes.txt'), 'utf8').trim(), 'hello'); ok(`live handoff to a second daemon${dir2 ? ' and second login' : ' (same login)'}: a fresh Claude session knew the goal and has the files`)
  const s = await w.admin.start(target, 'Use Bash to run exactly: sleep 45'); const a = await w.admin.ask(s).catch(() => null); if (a) await w.admin.ok('POST', `/api/approvals/${a.approvalId}`, { decision: 'allow' })
  const run = (await w.admin.thread(s)).run?.id; assert(run, 'the command should still be running'); await until('command', () => runProcesses(run).length > 1); await w.admin.ok('POST', `/api/threads/${s}/stop`, {}); assert.equal(await w.admin.idle(s), 'cancelled'); assert.deepEqual(runProcesses(run), []); ok('stop ended the turn and its command')
} catch (e) { console.error(e); process.exitCode = 1 } finally { await w.close() }
process.exit()
