// What a request's inventory says, and how the files that commands change are found.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { Trace } from '../packages/daemon/trace.ts'
import { turns } from '../packages/web/turns.ts'
import { purposes, work } from '../packages/web/work.ts'

test('what a command is for', () => {
  const is = (line: string, ...what: string[]) => expect([line, [...purposes(line).what].sort()]).toEqual([line, what.sort()])
  is('npx vitest run tests/a.test.ts', 'test'); is('cd web && pnpm test', 'test'); is('cargo test --all', 'test'); is('FOO=1 python -m pytest -q', 'test')
  is('npx tsc --noEmit -p .', 'check'); is('npm run build', 'build'); is('make', 'build'); is('npm run build && npm test', 'build', 'test')
  is('git add -A && git commit -m "Run the build && npm test"', 'commit'); is('git push origin main', 'push'); is('git status', 'look'); is('ls -la | head', 'look'); is("grep -rn 'npm test' src", 'look')
  is('node scripts/seed.mjs', 'run')
  // The exit code of a pipe is that of its last part.
  expect(purposes('npx vitest run').sure).toBe(true); expect(purposes('npx vitest run | tail -5').sure).toBe(false)
})
const did = (l: any[], live = false) => work(turns([{ type: 'user_message', text: 'Do it' }, { type: 'run_started' }, ...l].map((body, i) => ({ id: 'e' + i, seq: i + 1, at: i, runId: 'r', body })) as any), live)
let n = 0
const cmd = (summary: string, exitCode: number | null = 0, output = '', more = {}) => { const item = 'i' + n++; return [{ type: 'tool_started', item, name: 'Bash', summary, ...more }, { type: 'tool_finished', item, status: exitCode ? 'failed' : 'completed', exitCode, output }] }
test('an inventory has one entry for each kind of work, however often it was done', () => {
  const w = did([...cmd('npm test', 1), ...cmd('npm test', 1), ...cmd('npm test'), ...cmd('npm run build'), ...cmd('git commit -m x'), ...cmd('./deploy.sh', 0, '', { about: 'Put it on the test server' })])!
  expect(w.now).toBe(null); expect(w.did.map((e) => [e.text, e.note, e.ok])).toEqual([['Built the code', '', true], ['Ran the tests 3 times', 'Failed twice, then passed', true], ['Committed', '', null], ['Put it on the test server', '', null]])
  // Whether it passed is only said when it is known.
  expect(did(cmd('npm test | tail -3'))!.did[0]!.ok).toBe(null); expect(did(cmd('npm test | tail -3', 0, 'Tests  2 failed | 5 passed'))!.did[0]!.ok).toBe(false); expect(did(cmd('npm test | tail -3', 0, 'Tests  5 passed'))!.did[0]!.ok).toBe(true)
})
test('an inventory says what is being done now', () => {
  expect(did([{ type: 'tool_started', item: 'x', name: 'Bash', summary: 'npm test' }], true)!.now).toMatchObject({ text: 'Running the tests', code: '$ npm test', waiting: false })
  const l = turns([{ type: 'user_message', text: 'Do it' }, ...cmd('npm test')].map((body, i) => ({ id: 'e' + i, seq: i + 1, at: i, runId: 'r', body })) as any); expect(work(l, true)!.now!.text).toBe('Working'); expect(work(l, true, true)!.now).toMatchObject({ text: 'Waiting for you', waiting: true })
  expect(did([], true)).toBe(null); expect(did([{ type: 'text', item: 't', delta: 'Hello' }])).toBe(null)
})

const git = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...a], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
const objects = (d: string): number => readdirSync(d, { withFileTypes: true }).reduce((s, e) => s + (e.isDirectory() ? objects(join(d, e.name)) : 1), 0)
test('the files a command changes are found, without touching the repository', async () => {
  const top = mkdtempSync(join(tmpdir(), 'trace-')), dir = join(top, 'repo'), own = join(top, 'own'); mkdirSync(dir); git(dir, 'init', '-q', '-b', 'main')
  writeFileSync(join(dir, 'a.txt'), 'one\n'); writeFileSync(join(dir, '.gitignore'), 'out/\n'); git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'first'); git(dir, 'branch', 'other')
  writeFileSync(join(dir, 'mine.txt'), 'there before\n')
  const index = readFileSync(join(dir, '.git/index')), stored = objects(join(dir, '.git/objects')), t = new Trace(dir, own), paths = async () => (await t.changes()).map((f) => f.path).sort(); await t.ready()
  try {
    expect(await paths()).toEqual([])
    writeFileSync(join(dir, 'a.txt'), 'one\ntwo\n'); mkdirSync(join(dir, 'out')); writeFileSync(join(dir, 'out/x'), 'ignored'); writeFileSync(join(dir, 'new.txt'), 'new\n')
    const l = await t.changes(); expect(l.map((f) => [f.path, f.additions, f.deletions])).toEqual([['a.txt', 1, 0], ['new.txt', 1, 0]]); expect(l[0]!.diff).toContain('+two'); expect(await paths()).toEqual([])
    expect(readFileSync(join(dir, '.git/index')).equals(index)).toBe(true); expect(objects(join(dir, '.git/objects'))).toBe(stored)
    writeFileSync(join(dir, '.env'), 'TOKEN=abc\n'); expect((await t.changes())[0]).toMatchObject({ path: '.env', diff: expect.stringMatching(/^Not shown/) }); rmSync(join(dir, '.env')); await t.changes()
    // A commit changes no file. Another branch does, but that is not the agent's work.
    git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'second'); expect(await paths()).toEqual([]); git(dir, 'switch', '-q', 'other'); expect(existsSync(join(dir, 'new.txt'))).toBe(false); expect(await paths()).toEqual([])
    writeFileSync(join(dir, 'a.txt'), 'three\n'); expect(await paths()).toEqual(['a.txt'])
  } finally { await t.end(); expect(existsSync(own)).toBe(false); rmSync(top, { recursive: true, force: true }) }
})
test('a folder without Git has no trace', async () => {
  const top = mkdtempSync(join(tmpdir(), 'trace-')), t = new Trace(top, join(top, 'own')); await t.ready(); writeFileSync(join(top, 'a'), 'x'); expect(await t.changes()).toEqual([]); await t.end(); rmSync(top, { recursive: true, force: true })
})
