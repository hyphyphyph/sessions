// LIVE check: real Claude Code through hub and daemons. Uses a little of your subscription (Haiku).
// Usage: LIVE_CLAUDE_DIR=~/.claude-personal [LIVE_CLAUDE_DIR_2=~/.claude-work] pnpm check:live
import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { chromium } from 'playwright'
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
  // Runs beside the rest, on the other daemon's own checkout.
  const composer = async () => {
    const b = await chromium.launch(), pg = await b.newPage({ viewport: { width: 600, height: 200 } }); await pg.setContent('<body style="margin:0;background:#fff;color:#000;font:700 64px sans-serif;padding:50px">HERON 4172</body>'); const png = await pg.screenshot(); await b.close()
    const c = w.admin, up = await fetch(c.origin + '/api/attachments?name=sign.png', { method: 'POST', headers: { cookie: [...c.jar].map(([k, v]) => k.split('|')[1] + '=' + v).join('; '), origin: c.origin, 'x-csrf-token': c.csrf, 'content-type': 'image/png' }, body: new Uint8Array(png) }); assert.equal(up.status, 200)
    const there = { ...(await w.target('brainrock', 'real')), model: 'haiku' }, make = (o: object) => c.ok('POST', '/api/threads', { target: there, actionId: 'live-c' + Math.random(), ...o }).then((r: any) => r.id as string)
    const answer = async (id: string, f: (a: any) => object) => { const seen: any[] = []; for (;;) { const t = await c.thread(id); if (!t.run) return seen; const a = (await c.events(id)).filter((x) => x.body.type === 'approval_requested').at(-1)?.body as any; if (t.waiting && a && !seen.some((x) => x.approvalId === a.approvalId)) { seen.push(a); await c.ok('POST', `/api/approvals/${a.approvalId}`, f(a)) } await new Promise((r) => setTimeout(r, 100)) } }
    const text = async (id: string) => (await c.events(id)).map((x) => x.body.type === 'text' ? x.body.delta : '').join('')
    const q = await make({ text: 'Read the text in the attached image. Then use the AskUserQuestion tool to ask me exactly one question, "Which color?", with the options Teal and Amber. Then reply with the image text and the color I picked.', attachments: [((await up.json()) as any).id] })
    const asked = await answer(q, (a) => a.questions ? { decision: 'allow', answers: Object.fromEntries(a.questions.map((x: any) => [x.question, 'Amber'])) } : { decision: 'deny' }), said = await text(q)
    assert(asked.some((a) => a.questions?.length), 'no question card: ' + said); assert.match(said, /HERON\s*4172/i); assert.match(said, /Amber/i); assert((await c.events(q)).some((e) => e.body.type === 'run_finished' && e.body.usage?.contextWindow)); ok('image was read, the question card was answered, context usage reported')
    const file = join(w.machines.brainrock!.repo, 'plan.txt'); let early = false
    const pl = await make({ text: 'Create plan.txt containing exactly: hi. Do not explore anything first; present a one-line plan.', mode: 'plan' })
    const plans = await answer(pl, (a) => { if (a.tool === 'Plan') early = existsSync(file); return { decision: 'allow' } }); assert(plans.some((a) => a.tool === 'Plan'), 'no plan was proposed: ' + await text(pl)); assert(!early); assert.equal(readFileSync(file, 'utf8').trim(), 'hi'); ok(`plan mode proposed first, wrote only after approval (${plans.map((a) => a.tool).join(', ')})`)
  }
  const extra = composer().then(() => null, (e) => e)
  const id = await w.admin.start(target, 'Remember the codeword PELICAN. Use the Write tool to create notes.txt containing exactly "hello". Then use Bash to run exactly: wc -c notes.txt. Then reply done.')
  const n = await approve(id); let ev = await w.admin.events(id); assert.equal((await w.admin.thread(id)).lastStatus, 'completed', JSON.stringify(ev.at(-1))); assert(n >= 1); assert.equal(readFileSync(join(repo, 'notes.txt'), 'utf8').trim(), 'hello')
  assert(ev.some((e) => e.body.type === 'tool_finished' && e.body.files?.length)); ok(`streamed turn with ${n} approval(s), edit shown as a diff`)
  await w.admin.ok('POST', `/api/threads/${id}/messages`, { text: 'What is the codeword? Reply with that word only.', model: 'haiku', actionId: 'live-2' }); await approve(id); const last = async () => { const e = await w.admin.events(id), r = e.at(-1)!.runId; return e.filter((x) => x.runId === r).map((x) => x.body.type === 'text' ? x.body.delta : '').join('') }
  assert.match(await last(), /PELICAN/i); ok('exact native resume remembered the conversation')
  const h = await w.admin.ok('POST', `/api/threads/${id}/handoffs`, { machineId: w.machines.brainrock!.id, profileId: dir2 ? 'real2' : 'real', model: 'haiku' }); assert.deepEqual(h.blockers, [])
  await w.admin.ok('POST', `/api/handoffs/${h.id}/commit`, { confirm: true, context: h.context, untracked: ['notes.txt'], text: 'Without using tools: which codeword was I told to remember, and which file was created? One short sentence.', actionId: 'live-3' }); await approve(id)
  const t = await w.admin.thread(id), said = await last(); assert.equal(t.lastStatus, 'completed'); assert.match(said, /PELICAN/i); assert.match(said, /notes\.txt/); assert.equal(readFileSync(join(t.path, 'notes.txt'), 'utf8').trim(), 'hello'); ok(`live handoff to a second daemon${dir2 ? ' and second login' : ' (same login)'}: a fresh Claude session knew the goal and has the files`)
  if (dir2) {
    const c = await w.admin.start(target, 'Remember the codeword OSPREY. Reply only: ok'); await approve(c); const say = async (profileId: string, text: string) => {
      const h = await w.admin.ok('POST', `/api/threads/${c}/handoffs`, { machineId: w.machines.snotrock!.id, profileId, model: 'haiku' }); assert.deepEqual([h.mode, h.blockers], ['native', []])
      await w.admin.ok('POST', `/api/handoffs/${h.id}/commit`, { confirm: true, context: '', untracked: [], text, actionId: 'live-carry-' + profileId }); await approve(c) }
    const heard = async () => { const e = await w.admin.events(c), r = e.at(-1)!.runId; assert.equal((await w.admin.thread(c)).lastStatus, 'completed', JSON.stringify(e.at(-1))); return e.filter((x) => x.runId === r).map((x) => x.body.type === 'text' ? x.body.delta : '').join('') }
    await say('real2', 'What is the codeword? Reply with that word only.'); assert.match(await heard(), /OSPREY/i)
    await w.admin.ok('POST', `/api/threads/${c}/messages`, { text: 'The second codeword is GANNET. Reply only: ok', model: 'haiku', actionId: 'live-carry-more' }); await approve(c); await heard()
    await say('real', 'Name both codewords, nothing else.'); assert.match(await heard(), /OSPREY[^]*GANNET/i); ok('the whole conversation went to the second login and back')
  }
  const s = await w.admin.start(target, 'Use Bash to run exactly: sleep 45'); const a = await w.admin.ask(s).catch(() => null); if (a) await w.admin.ok('POST', `/api/approvals/${a.approvalId}`, { decision: 'allow' })
  const run = (await w.admin.thread(s)).run?.id; assert(run, 'the command should still be running'); await until('command', () => runProcesses(run).length > 1); await w.admin.ok('POST', `/api/threads/${s}/stop`, {}); assert.equal(await w.admin.idle(s), 'cancelled'); assert.deepEqual(runProcesses(run), []); ok('stop ended the turn and its command')
  const failed = await extra; if (failed) throw failed
} catch (e) { console.error(e); process.exitCode = 1 } finally { await w.close() }
process.exit()
