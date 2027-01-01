import { afterAll, expect, test } from 'vitest'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { claude } from '../packages/daemon/adapters/claude.ts'
const dir = mkdtempSync(join(tmpdir(), 'sessions-carry-')); afterAll(() => rmSync(dir, { recursive: true, force: true }))
const cli = (name: string, help: string) => { const f = join(dir, name); writeFileSync(f, `#!/bin/sh\necho '${help}'\n`); chmodSync(f, 0o755); return f }
const able = cli('new', '  --allow-account-switch  When resuming'), old = cli('old', '  --resume')
const login = (id: string, command = able) => ({ id, label: id, adapter: 'claude' as const, configDir: join(dir, id), command, auth: 'subscription' as const, simulated: false })

test('the files of a Claude conversation are copied to the other login, and replace an older copy', async () => {
  const a = login('a'), b = login('b'), id = '1c67ea74-dbaa-4fd2-b5a6-6e36f0dc3879', at = (p: typeof a, ...x: string[]) => join(p.configDir, 'projects', '-home-me-app', ...x)
  mkdirSync(at(a, id, 'tool-results'), { recursive: true }); writeFileSync(at(a, id + '.jsonl'), 'one\n'); writeFileSync(at(a, id, 'tool-results', 'x.txt'), 'long'); writeFileSync(at(a, 'other.jsonl'), 'private')
  expect(await claude.carry!(a, b, id, false)).toBe(true); expect(existsSync(b.configDir)).toBe(false)
  expect(await claude.carry!(a, login('c', old), id, false)).toBe(false) // this version could not go on with it
  expect(await claude.carry!(a, b, id, true)).toBe(true); expect(readdirSync(at(b)).sort()).toEqual([id, id + '.jsonl']); expect(readFileSync(at(b, id, 'tool-results', 'x.txt'), 'utf8')).toBe('long')
  writeFileSync(at(b, id + '.jsonl'), 'one\ntwo\n'); expect(await claude.carry!(b, a, id, true)).toBe(true); expect(readFileSync(at(a, id + '.jsonl'), 'utf8')).toBe('one\ntwo\n'); expect(readFileSync(at(a, 'other.jsonl'), 'utf8')).toBe('private')
  expect(await claude.carry!(a, b, 'missing', true)).toBe(false); expect(await claude.carry!(a, b, '../other', true)).toBe(false)
})
