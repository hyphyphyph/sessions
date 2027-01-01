// LIVE check: the subagents, worktrees and branches that real Claude Code starts by itself are noticed, and each goes to the right session. Uses a little of your subscription (Haiku).
// Usage: LIVE_CLAUDE_DIR=~/.claude-personal pnpm check:live-reality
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
  const thread = (id: string) => w.admin.thread(id), made = async (id: string) => ((await w.admin.state()).machines[0].inventory.made as any[]).filter((x) => x.thread === id), dump = async (id: string) => JSON.stringify([await thread(id), await made(id), (await w.admin.events(id)).map((e) => e.body)]).slice(0, 5000)
  const agents = (id: string, n: number) => until(`${n} agents`, async () => ((await thread(id)).run?.agents.length ?? 0) === n && ((await thread(id)).run?.agents ?? []), 45_000).catch(async (e) => { throw new Error(e.message + ' ' + await dump(id)) })
  const front = async () => {
    const id = await start('Call the Agent tool once, in the foreground (run_in_background false), with isolation "worktree", subagent_type general-purpose, description "Write a file", and this prompt: "Run with Bash exactly: echo hi > made.txt && sleep 8". Then answer: done.', 'real-front'); ok('in front: ' + JSON.stringify(await agents(id, 1)))
    const l = await until('its worktree', async () => (await made(id)).find((x) => x.path), 20_000).catch(async (e) => { throw new Error(e.message + ' ' + await dump(id)) }); ok(`its worktree: ${l.path.replace(w.dir, '')} on ${l.branch}`); await until('end', async () => !(await thread(id)).run, 60_000); assert.equal((await thread(id)).lastStatus, 'completed')
  }
  const back = async () => {
    const id = await start('First run with Bash exactly: git switch -q -c feature/mine && git branch spare-one. Then call the Agent tool once with run_in_background true, subagent_type general-purpose, description "Wait a little", and this prompt: "Run with Bash exactly: sleep 15". Do not wait for it: answer at once with: started.', 'real-back')
    await until('it rests', async () => (await thread(id)).run?.background, 45_000).catch(async (e) => { throw new Error(e.message + ' ' + await dump(id)) }); ok('in the background, after the answer: ' + JSON.stringify(await agents(id, 1))); await agents(id, 0); ok('and gone when it ended')
    const now = (await w.admin.state()).machines[0].inventory.checkouts.find((x: any) => x.id === undefined || x.branch === 'feature/mine'); assert(now, 'the branch of its folder'); assert.deepEqual((await made(id)).map((x) => x.branch).sort(), ['feature/mine', 'spare-one']); ok('its branches, and not those of the other session'); await until('end', async () => !(await thread(id)).run, 30_000)
  }
  await Promise.all([front(), back()]); console.log('All live checks passed.')
} catch (e) { console.error(e); process.exitCode = 1 } finally { await w.close() }
