// LIVE check: real Claude Code in real boxes, through hub, daemon and browser. Uses a little of your subscription (Haiku), and builds the image if it is not there.
// Usage: LIVE_CLAUDE_DIR=~/.claude-personal LIVE_CLAUDE_DIR_2=~/.claude-work pnpm check:live-boxes
import assert from 'node:assert/strict'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { chromium } from 'playwright'
import { runProcesses } from '../packages/daemon/env.ts'
import { nameOf, podman } from '../packages/daemon/podman.ts'
import { freePort, until, world } from './fixture.ts'
const dirs = [process.env.LIVE_CLAUDE_DIR, process.env.LIVE_CLAUDE_DIR_2].map((d) => resolve((d ?? '').replace(/^~/, homedir()))); assert(process.env.LIVE_CLAUDE_DIR && process.env.LIVE_CLAUDE_DIR_2 && dirs.every((d) => existsSync(d)), 'Set LIVE_CLAUDE_DIR and LIVE_CLAUDE_DIR_2 to signed-in Claude configuration directories')
const t0 = Date.now(), ok = (m: string) => console.log(`ok  ${((Date.now() - t0) / 1000).toFixed(1)}s  ${m}`), shots = join(import.meta.dirname, '../test-results'), made: string[] = [], empty = dirs.map((d) => join(d, 'settings.json')).filter((f) => !existsSync(f))
const w = await world({ machines: ['forge'], hub: { PREVIEW_HOST: 'preview.localhost' } }), c = w.admin, m = w.machines.forge!, server = 'jibjarb-check-git-' + process.pid
const run = async (...a: string[]) => { const r = await podman(a, 300_000); assert.equal(r.code, 0, a.join(' ').slice(0, 200) + ': ' + r.err.slice(-800)); return r.out.trim() }
try {
  const f = join(m.env.SESSIONS_CONFIG_DIR!, 'config.json'), cfg = JSON.parse(readFileSync(f, 'utf8')); cfg.profiles = [cfg.profiles[0], ...dirs.map((configDir, i) => ({ id: 'real' + (i + 1), label: 'Real ' + (i + 1), adapter: 'claude', configDir, command: process.env.CLAUDE_BIN ?? join(homedir(), '.local/bin/claude') }))]
  writeFileSync(f, JSON.stringify(cfg)); m.proc!.kill('SIGTERM'); await until('stopped', () => m.proc!.exitCode !== null); await w.run('forge'); const inv = (await c.state()).machines[0].inventory; assert.equal(inv.boxes.ready, true, inv.boxes.why); assert.deepEqual(inv.profiles.map((p: any) => p.status), ['ready', 'ready', 'ready'])
  // A server with a private repository, which takes only the key of the project.
  const port = await freePort(); await run('run', '-d', '--name', server, '-p', `${port}:22`, 'docker.io/library/node:26-slim', 'sh', '-c', `apt-get update -qq && apt-get install -qq -y git openssh-server >/dev/null && useradd -m -s /bin/sh git && passwd -d git && mkdir -p /run/sshd /home/git/.ssh && su git -c 'git init -q -b main /tmp/x && cd /tmp/x && echo SECRET-HARBOUR > readme.txt && git add . && git -c user.name=x -c user.email=x@example.invalid commit -qm first && git clone -q --bare /tmp/x /home/git/boat.git' && exec /usr/sbin/sshd -D`)
  await until('git server', async () => !(await podman(['exec', server, 'sh', '-c', 'pgrep sshd || ls /run/sshd.pid'])).code, 120_000); ok('a Git server with a private repository')
  const boat = `ssh://git@host.containers.internal:${port}/home/git/boat.git`, project = (await c.ok('POST', '/api/projects', { machineId: m.id, name: 'Harbour', repos: ['https://github.com/octocat/Hello-World.git', boat] })).id as string, key = (await c.ok('GET', `/api/projects/${project}/key`)).publicKey as string
  await run('exec', server, 'sh', '-c', `echo '${key}' > /home/git/.ssh/authorized_keys && chown -R git /home/git/.ssh && chmod 700 /home/git/.ssh && chmod 600 /home/git/.ssh/authorized_keys`)
  const begin = async (text: string, profileId = 'real1', permission: string | null = 'all') => { const id = (await c.ok('POST', '/api/threads', { target: { machineId: m.id, checkoutId: 'box', profileId }, model: 'haiku', projectId: project, text, actionId: 'a-' + Math.random(), permission })).id as string; made.push(id); return id }
  const over = async (id: string, ms = 120_000) => { const s = await until('turn over', async () => { const t = await c.thread(id); return !t.run && t.lastStatus }, ms).catch(async (e) => { throw new Error(e.message + JSON.stringify((await c.events(id)).slice(-8).map((x) => x.body))) }); assert.equal(s, 'completed', JSON.stringify((await c.events(id)).slice(-4).map((x) => x.body))); const e = await c.events(id), r = e.at(-1)!.runId; return e.filter((x) => x.runId === r).map((x) => x.body.type === 'text' ? x.body.delta : '').join('') }
  const say = async (id: string, text: string) => { await c.ok('POST', `/api/threads/${id}/messages`, { text, model: 'haiku', actionId: 'a-' + Math.random() }); return over(id) }, box = async (id: string) => (await c.state()).machines[0].inventory.boxes.list.find((b: any) => b.thread === id)

  const one = await begin('Remember the codeword PELICAN. Look at both repositories in this folder. In each, create a file note.txt with the word hi, and commit it in boat only. Then start a web server on port 3000 that answers every request with <h1>Ahoy from the box</h1>; keep it running as a background task with your Bash tool. Then reply done.'), two = await begin('Remember the codeword HERON. Reply only with the content of boat/readme.txt.', 'real2')
  assert.match(await over(two, 900_000), /SECRET-HARBOUR/); ok('the image was built if needed, a private repository was cloned with the key of the project, the second login answered')
  await until('port', async () => (await box(one))?.ports.includes(3000), 180_000); const state = await until('repositories', async () => { const b = await box(one); return b?.repos.some((r: any) => r.ahead === 1) && b.repos.some((r: any) => r.changed === 1) && b }, 30_000); ok('the first login worked in both repositories at the same time: ' + JSON.stringify(state.repos))
  assert((await c.ok('GET', `/api/threads/${one}/diff`)).files.some((x: any) => x.path === 'Hello-World/note.txt')); assert.deepEqual((await c.req('GET', `/api/machines/${m.id}/files?checkout=box:${one}&q=readme`)).body.files.includes('boat/readme.txt'), true); ok('its changes and files are shown')

  const b = await chromium.launch(), ctx = await b.newContext({ viewport: { width: 1280, height: 860 } }); try {
    const p = await ctx.newPage(); p.setDefaultTimeout(15_000); await p.goto(w.origin); await p.getByRole('link', { name: /Sign in/ }).click(); await p.getByRole('link', { name: 'Derek McTavish' }).click(); await p.goto(`${w.origin}/s/${one}`)
    const link = p.locator('header.session').getByRole('link', { name: 'Open preview' }); await link.waitFor(); await p.screenshot({ path: join(shots, '230-live-box.png') }); const [tab] = await Promise.all([ctx.waitForEvent('page'), link.click()]); await tab.getByText('Ahoy from the box').waitFor(); await tab.screenshot({ path: join(shots, '231-live-preview.png') }); ok('the preview opens in the browser: ' + new URL(tab.url()).host)
  } finally { await b.close() }
  await c.req('POST', `/api/threads/${one}/stop`, {}); await until('first is over', async () => !(await c.thread(one)).run, 30_000)

  const move = async (profileId: string, text: string) => { const h = await c.ok('POST', `/api/threads/${one}/handoffs`, { machineId: m.id, profileId, model: 'haiku' }); assert.deepEqual([h.mode, h.blockers], ['native', []]); await c.ok('POST', `/api/handoffs/${h.id}/commit`, { confirm: true, context: h.context, untracked: [], text, actionId: 'a-' + Math.random() }); return over(one) }
  assert.match(await move('real2', 'What is the codeword? Reply with that word only.'), /PELICAN/i); assert.match(await move('real1', 'And again, only the codeword.'), /PELICAN/i); ok('the conversation went to the other login and back')
  await run('rm', '-f', '-t', '0', nameOf(one)); assert.match(await say(one, 'Reply with the codeword and the content of Hello-World/note.txt, nothing else.'), /PELICAN[^]*hi/i); ok('its container was deleted, and it went on in a new one')
  assert.doesNotMatch(await say(two, 'Without tools: do you know any codeword apart from your own? Name all you know.'), /PELICAN/i); ok('the other box does not know it')

  const asks = await begin('Use Bash to run exactly: touch asked.txt && sleep 45', 'real1', null), a = await c.ask(asks).catch(() => null) ?? await until('asked', async () => (await c.events(asks)).find((e) => e.body.type === 'approval_requested')?.body as any, 60_000); assert(!existsSync(join(m.env.SESSIONS_DATA_DIR!, 'boxes', asks, 'home/asked.txt'))); await c.ok('POST', `/api/approvals/${a.approvalId}`, { decision: 'allow' })
  const id = (await c.thread(asks)).run.id; await until('command', () => runProcesses(id).length > 1, 30_000); await c.ok('POST', `/api/threads/${asks}/stop`, {}); await until('stopped', async () => !(await c.thread(asks)).run, 20_000); assert.equal((await c.thread(asks)).lastStatus, 'cancelled'); assert.deepEqual(runProcesses(id), []); ok('it asked before a command, and Stop ended that')
  const no = await c.req('DELETE', `/api/threads/${one}`); assert.equal(no.status, 409); assert(no.body.repos?.length, JSON.stringify(no.body)); assert.equal((await c.req('DELETE', `/api/threads/${one}?force=1`)).status, 200); assert(!existsSync(join(m.env.SESSIONS_DATA_DIR!, 'boxes', one))); assert((await podman(['container', 'exists', nameOf(one)])).code); ok('deleting warned of unsaved work first, and then left nothing')
} catch (e) { console.error(e, m.log.slice(-2500)); process.exitCode = 1 } finally {
  for (const n of [server, ...made.map(nameOf)]) await podman(['rm', '-f', '-t', '0', n]); await w.close()
  for (const f of empty) if (existsSync(f) && readFileSync(f, 'utf8').trim() === '{}') rmSync(f) // made by the daemon, in folders that are not ours
}
process.exit()
