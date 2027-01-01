// LIVE check of sub-sessions: real Claude Code splits work, and the results are merged. Uses a little of your subscription (Haiku).
// Usage: LIVE_CLAUDE_DIR=~/.claude-personal pnpm check:live-subs
import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { git, until, world } from './fixture.ts'
const dir = resolve((process.env.LIVE_CLAUDE_DIR ?? '').replace(/^~/, homedir())); assert(process.env.LIVE_CLAUDE_DIR && existsSync(dir), 'Set LIVE_CLAUDE_DIR to a signed-in Claude configuration directory')
const t0 = Date.now(), ok = (m: string) => console.log(`ok  ${((Date.now() - t0) / 1000).toFixed(1)}s  ${m}`), w = await world({ machines: ['forge'] }); let id = ''
try {
  const m = w.machines.forge!, f = join(m.env.SESSIONS_CONFIG_DIR!, 'config.json'), c = JSON.parse(readFileSync(f, 'utf8'))
  c.profiles.push({ id: 'real', label: 'Real', adapter: 'claude', configDir: dir, command: process.env.CLAUDE_BIN ?? join(homedir(), '.local/bin/claude') }); writeFileSync(f, JSON.stringify(c)); m.proc!.kill('SIGTERM'); await until('stopped', () => m.proc!.exitCode !== null); await w.run('forge')
  const target = { ...(await w.target('forge', 'real')), model: 'haiku' }, main = git(m.repo, 'rev-parse', 'main')
  id = (await w.admin.ok('POST', '/api/threads', { target, model: 'haiku', actionId: 'live-subs', permission: 'all', worktree: { from: null }, text: 'Do these three things in parallel, with one agent each: 1. create a.txt with the line "alpha". 2. create b.txt with the line "beta". 3. change the first line of README.md to "# Outboard motor". When everything is merged, reply with the word READY.' })).id
  const thread = () => w.admin.thread(id)
  await until('sub-sessions', async () => (await thread()).subs.length, 60_000); ok(`Claude started ${(await thread()).subs.map((s: any) => s.name).join(', ')}`)
  await until('the parent knows all results', async () => { const t = await thread(); return !t.run && t.subs.every((s: any) => s.told) }, 120_000); const t = await thread(); ok(`finished: ${t.subs.map((s: any) => s.status).join(', ')}`)
  assert.equal(t.lastStatus, 'completed'); assert(t.subs.every((s: any) => s.status === 'merged'), JSON.stringify(t.subs)); assert.match(readFileSync(join(t.path, 'a.txt'), 'utf8'), /alpha/); assert.match(readFileSync(join(t.path, 'b.txt'), 'utf8'), /beta/); assert.match(readFileSync(join(t.path, 'README.md'), 'utf8'), /^# Outboard motor/)
  assert.equal(git(m.repo, 'rev-parse', 'main'), main); assert.equal(git(m.repo, 'worktree', 'list').split('\n').length, 2); assert.match(await w.admin.text(id), /READY/); ok('merged into the branch of the parent, worktrees gone, main untouched, and Claude went on by itself')
  const a = await w.admin.ok('POST', '/api/threads', { target, model: 'haiku', actionId: 'live-agent', permission: 'all', worktree: { from: null }, text: 'Use the Agent tool once (Explore, quick) to find what src/channel.c does. Then answer in one sentence.' }); await until('turn', async () => !(await w.admin.thread(a.id)).run, 90_000)
  const e = (await w.admin.events(a.id)).map((x) => x.body as any), inside = e.filter((b) => b.parent); assert(inside.some((b) => b.type === 'tool_started'), 'no steps of the subagent'); assert(inside.every((b) => e.some((x) => x.type === 'tool_started' && x.item === b.parent))); ok(`a subagent of Claude itself: ${inside.length} steps and texts belong to it`)
} catch (e) { console.error(e); if (id) { const x = await w.admin.thread(id); console.error(JSON.stringify(x.subs), await w.admin.text(id)) } process.exitCode = 1 } finally { await w.close() }
process.exit()
