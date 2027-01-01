// LIVE check: real Claude Code answers while a command it started is still running, and can be written to. Uses a little of your subscription (Haiku).
// Also messages written while it works: read at its next step, kept after Stop, and answered when they come too late for a step.
// Usage: LIVE_CLAUDE_DIR=~/.claude-personal pnpm check:live-background
import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { until, world } from './fixture.ts'
const dir = resolve((process.env.LIVE_CLAUDE_DIR ?? '').replace(/^~/, homedir())); assert(process.env.LIVE_CLAUDE_DIR && existsSync(dir), 'Set LIVE_CLAUDE_DIR to a signed-in Claude configuration directory')
const t0 = Date.now(), ok = (m: string) => console.log(`ok  ${((Date.now() - t0) / 1000).toFixed(1)}s  ${m}`), w = await world({ machines: ['forge'] })
try {
  const m = w.machines.forge!, f = join(m.env.SESSIONS_CONFIG_DIR!, 'config.json'), c = JSON.parse(readFileSync(f, 'utf8'))
  c.profiles.push({ id: 'real', label: 'Real', adapter: 'claude', configDir: dir, command: process.env.CLAUDE_BIN ?? join(homedir(), '.local/bin/claude') }); writeFileSync(f, JSON.stringify(c)); m.proc!.kill('SIGTERM'); await until('stopped', () => m.proc!.exitCode !== null); await w.run('forge')
  const target = { ...(await w.target('forge', 'real')), model: 'haiku' }, start = (text: string, actionId: string) => w.admin.ok('POST', '/api/threads', { target, model: 'haiku', actionId, permission: 'all', worktree: { from: null }, text }).then((r) => r.id as string)
  const one = async () => {
    const id = await start('Use Bash with run_in_background true to run exactly: sleep 20; echo FINISHED-7 > out.txt. Do not wait for it. Then immediately answer with exactly: Do you want to merge?', 'live-bg'), rest = () => until('waits', async () => (await w.admin.thread(id)).run?.background, 40_000)
    ok('answered, with this in the background: ' + await rest()); const at = Date.now()
    await w.admin.ok('PUT', `/api/threads/${id}/queue`, { text: 'Yes. Reply with exactly: MERGED-OK', model: 'haiku', effort: 'low', actionId: 'live-bg2' }); await until('reply', async () => (await w.admin.text(id)).includes('MERGED-OK'), 15_000); ok(`a reply was answered after ${((Date.now() - at) / 1000).toFixed(1)} s, while it still ran: ${!existsSync(join((await w.admin.thread(id)).path, 'out.txt'))}`)
    assert(!existsSync(join((await w.admin.thread(id)).path, 'out.txt'))); await until('end', async () => !(await w.admin.thread(id)).run, 45_000); const t = await w.admin.thread(id); assert.equal(t.lastStatus, 'completed'); assert.match(readFileSync(join(t.path, 'out.txt'), 'utf8'), /FINISHED-7/); ok('the command was not interrupted, and the turn ended after it')
    assert(!(await w.admin.events(id)).some((e) => e.body.type === 'notice'), 'unexpected notice')
  }
  const two = async () => {
    const id = await start('Use Bash with run_in_background true to run exactly: sleep 600. Do not wait for it. Then immediately answer with exactly: Started.', 'live-bg3'); await until('waits', async () => (await w.admin.thread(id)).run?.background, 40_000)
    await w.admin.ok('POST', `/api/threads/${id}/stop`, {}); await until('end', async () => !(await w.admin.thread(id)).run, 15_000); assert.equal((await w.admin.thread(id)).lastStatus, 'completed'); await w.admin.say(id, 'Reply with exactly: STILL-HERE'); await until('answer', async () => (await w.admin.text(id)).includes('STILL-HERE'), 30_000); ok('one that never ends can be stopped, and the conversation goes on')
  }
  const put = (id: string, text: string, actionId: string, more = {}) => w.admin.ok('PUT', `/api/threads/${id}/queue`, { text, actionId, model: 'haiku', ...more }), said = async (id: string) => (await w.admin.events(id)).flatMap((e) => e.body.type === 'user_message' ? [{ text: e.body.text, run: e.runId, seq: e.seq }] : [])
  const runs = (id: string) => until('command', async () => (await w.admin.events(id)).some((e) => e.body.type === 'tool_started' && /sleep/.test(e.body.summary)), 40_000)
  const three = async () => {
    const id = await start('Run these as three separate Bash calls in the foreground, one after the other: `sleep 5; echo one`, `sleep 5; echo two`, `sleep 5; echo three`. Then answer: finished.', 'live-say'); await runs(id)
    await put(id, 'Change of plan: run no more commands.', 'live-say2'); await put(id, 'Answer with exactly: BANANA-7', 'live-say3', { effort: 'low' }); assert((await w.admin.thread(id)).pending.every((x: any) => x.given)); await until('end', async () => !(await w.admin.thread(id)).run, 45_000)
    const s = await said(id), ev = await w.admin.events(id); assert.equal(s.length, 3); assert.equal(new Set(s.map((x) => x.run)).size, 1); assert((await w.admin.text(id)).includes('BANANA-7')); assert(!ev.some((e) => e.body.type === 'notice'), 'unexpected notice')
    const tools = ev.filter((e) => e.body.type === 'tool_started').length; assert(tools < 3, `${tools} commands ran`); assert.equal((await w.admin.thread(id)).lastStatus, 'completed'); ok(`two messages during a command were read right after it, in the same turn (${tools} of 3 commands ran)`)
  }
  const four = async () => {
    const id = await start('Run with Bash in the foreground exactly: sleep 90; echo over', 'live-stop'); await runs(id); await put(id, 'Answer with exactly: AFTER-STOP', 'live-stop2'); await w.admin.ok('POST', `/api/threads/${id}/stop`, {}); await until('end', async () => !(await w.admin.thread(id)).run, 15_000)
    await until('paused', async () => (await w.admin.thread(id)).pending[0]?.paused); assert.equal((await said(id)).length, 1); assert(!(await w.admin.text(id)).includes('AFTER-STOP')); await w.admin.ok('POST', `/api/threads/${id}/queue/send`, {}); await until('answer', async () => (await w.admin.text(id)).includes('AFTER-STOP'), 30_000); assert.equal((await said(id)).length, 2); ok('one that was not read before Stop is kept, and sent when asked')
  }
  const five = async () => {
    // Written while the answer is being given, so there is no further step to read it at.
    const id = await start('Write 12 short sentences about rivers. Use no tools.', 'live-late'); await until('answers', async () => (await w.admin.text(id)).length > 40, 40_000); await put(id, 'Answer with exactly: LATE-9', 'live-late2'); await until('answer', async () => (await w.admin.text(id)).includes('LATE-9'), 40_000); await until('end', async () => !(await w.admin.thread(id)).run, 20_000)
    const s = await said(id); assert.equal(s.length, 2); assert.equal((await w.admin.text(id)).split('LATE-9').length, 2); ok(`one written during the last answer was answered once, ${s[0]!.run === s[1]!.run ? 'in the same turn' : 'in the next turn'}`)
  }
  await Promise.all([one(), two(), three(), four(), five()])
} catch (e) { console.error(e); process.exitCode = 1 } finally { await w.close() }
process.exit()
