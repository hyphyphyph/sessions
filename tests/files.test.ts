import { afterAll, beforeAll, expect, test, vi } from 'vitest'
import { chromium, type Browser } from 'playwright'
import { existsSync, mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Client, sleep, until, world, type World } from './fixture.ts'
import { fileName } from '../packages/daemon/files.ts'

let w: World, b: Browser
const shots = join(import.meta.dirname, '../test-results')
beforeAll(async () => { mkdirSync(shots, { recursive: true }); w = await world({ machines: ['snotrock'] }); b = await chromium.launch() })
afterAll(async () => { await b?.close(); await w?.close() })
const headers = (c: Client) => ({ cookie: [...c.jar].map(([k, v]) => k.split('|')[1] + '=' + v).join('; '), origin: c.origin, 'x-csrf-token': c.csrf })
const upload = async (name: string, data: Buffer | string, type = 'text/html') => { const r = await fetch(`${w.origin}/api/attachments?name=${encodeURIComponent(name)}`, { method: 'POST', headers: { ...headers(w.admin), 'content-type': type }, body: new Uint8Array(Buffer.from(data as string)) }); return { status: r.status, body: await r.json() as any } }
const msg = (text: string, attachments: string[] = []) => ({ text, attachments, actionId: 'm' + Math.random() })
const kept = (id: string) => join(w.machines.snotrock!.env.SESSIONS_DATA_DIR!, 'files', id)

test('names are made safe for the file system', () => {
  expect(['../../etc/passwd', '..', '', 'a\nb.txt', 'Отчёт 1.pdf', '.env'].map(fileName)).toEqual(['.._.._etc_passwd', 'file', 'file', 'a_b.txt', 'Отчёт 1.pdf', '.env'])
  const long = fileName('ж'.repeat(200) + '.csv'); expect(Buffer.byteLength(long)).toBeLessThanOrEqual(200); expect(long.endsWith('ж.csv')).toBe(true)
})
test('files reach the agent as paths, stay for later turns, and are only offered as a download', async () => {
  const html = '<script>alert(1)</script>', a = await upload('Отчёт.html', html), c = await upload('data.csv', 'a,b\n1,2\n'); expect(a.body).toMatchObject({ name: 'Отчёт.html', mime: 'application/octet-stream', size: html.length })
  const { id } = await w.admin.ok('POST', '/api/threads', { target: await w.target('snotrock'), ...msg('', [a.body.id, c.body.id]) }); await w.admin.idle(id)
  expect((await w.admin.thread(id)).title).toBe('Отчёт.html'); expect(readFileSync(join(kept(id), 'Отчёт.html'), 'utf8')).toBe(html)
  const said = await w.admin.text(id); expect(said).toContain('The user attached these files:'); expect(said).toContain(join(kept(id), 'data.csv')); expect(said).not.toContain('Images:')
  const get = await fetch(`${w.origin}/api/attachments/${a.body.id}`, { headers: headers(w.admin) }); expect(get.headers.get('content-type')).toBe('application/octet-stream'); expect(get.headers.get('content-disposition')).toBe(`attachment; filename*=UTF-8''${encodeURIComponent('Отчёт.html')}`); expect(await get.text()).toBe(html)
  const sam = await new Client(w.origin).login('sam'); expect((await sam.req('GET', `/api/attachments/${a.body.id}`)).status).toBe(404)
  // Another file of the same name does not replace the first. The conversation has the message as it was written.
  await w.admin.ok('POST', `/api/threads/${id}/messages`, msg('Newer data', [(await upload('data.csv', 'a,b\n3,4\n')).body.id])); await w.admin.idle(id)
  expect(readFileSync(join(kept(id), 'data.csv'), 'utf8')).toBe('a,b\n1,2\n'); expect(readFileSync(join(kept(id), 'data-2.csv'), 'utf8')).toBe('a,b\n3,4\n')
  expect((await w.admin.events(id)).flatMap((e) => e.body.type === 'user_message' ? [e.body.text] : [])).toEqual(['', 'Newer data']); expect(String((await w.admin.req('GET', `/api/threads/${id}/export`)).body)).toContain('[file: data.csv]')
  const none = await w.admin.start(await w.target('snotrock'), 'No files'); await w.admin.idle(none); expect(existsSync(kept(none))).toBe(false)
})
test('a file can be sent while the agent works', async () => {
  const id = await w.admin.start(await w.target('snotrock'), '!sleep 1500'), f = await upload('late.txt', 'late'); await w.admin.ok('PUT', `/api/threads/${id}/queue`, msg('Use this', [f.body.id])); await w.admin.idle(id)
  await until('read', async () => (await w.admin.text(id)).includes(join(kept(id), 'late.txt'))); await w.admin.idle(id); expect(readFileSync(join(kept(id), 'late.txt'), 'utf8')).toBe('late')
  const m = (await w.admin.events(id)).flatMap((e) => e.body.type === 'user_message' ? [e.body] : []); expect(m).toHaveLength(2); expect(m[1]).toMatchObject({ text: 'Use this', attachments: [{ name: 'late.txt' }] })
})
test('sizes are limited, and a daemon that would drop files is not given any', async () => {
  expect((await upload('big.bin', Buffer.alloc(10_000_001))).status).toBe(413); const big = await Promise.all([1, 2].map((n) => upload(`${n}.bin`, Buffer.alloc(7_000_000, n)))), target = await w.target('snotrock')
  const r = await w.admin.req('POST', '/api/threads', { target, ...msg('Both', big.map((x) => x.body.id)) }); expect(r.status).toBe(413)
  const one = await w.admin.ok('POST', '/api/threads', { target, ...msg('One', [big[0]!.body.id]) }); await w.admin.idle(one.id); expect(readFileSync(join(kept(one.id), '1.bin')).length).toBe(7_000_000)
  const m = w.machines.snotrock!.id; await w.hub.db.rows(`create function old() returns trigger language plpgsql as $$ begin new.inventory = new.inventory - 'files'; return new; end $$`); await w.hub.db.rows('create trigger old before update on machines for each row execute function old()') // also what it reports meanwhile
  await w.hub.db.rows('update machines set name=name where id=$1', [m])
  const old = await w.admin.req('POST', '/api/threads', { target, ...msg('Old', [big[1]!.body.id]) }); expect(old.status).toBe(409); expect(JSON.stringify(old.body)).toContain('Update the daemon on snotrock')
  await w.hub.db.rows('drop trigger old on machines'); await w.hub.db.rows(`update machines set inventory=inventory||'{"files":true}' where id=$1`, [m])
})
test('files are attached, shown and downloaded in the browser', async () => {
  const p = await (await b.newContext({ viewport: { width: 1100, height: 800 }, colorScheme: 'dark' })).newPage(), errors: string[] = []; p.on('pageerror', (e) => errors.push(e.message)); p.setDefaultTimeout(8000)
  const id = await w.admin.start(await w.target('snotrock'), 'Hello'); await w.admin.idle(id)
  await p.goto(w.origin); await p.getByRole('link', { name: /Sign in/ }).click(); await p.getByRole('link', { name: 'Derek McTavish' }).click(); await p.goto(`${w.origin}/s/${id}`); await p.getByLabel('Message', { exact: true }).waitFor()
  const choose = p.waitForEvent('filechooser'); await p.getByRole('button', { name: 'Attach files' }).click(); await (await choose).setFiles([{ name: 'quarterly figures with a rather long name.xlsx', mimeType: '', buffer: Buffer.alloc(48_000, 1) }, { name: 'notes.md', mimeType: 'text/markdown', buffer: Buffer.from('# Notes') }, { name: 'empty.log', mimeType: '', buffer: Buffer.alloc(0) }])
  const chips = p.locator('.composer .file'); await until('attached', async () => await chips.count() === 3); await p.screenshot({ path: join(shots, '64-files-composer.png') })
  await p.getByRole('button', { name: 'Remove empty.log' }).click(); await until('removed', async () => await chips.count() === 2)
  await p.getByLabel('Message', { exact: true }).fill('Compare these'); await p.getByRole('button', { name: 'Send', exact: true }).click(); const link = p.getByRole('link', { name: /notes\.md/ }); await link.waitFor(); await w.admin.idle(id)
  const down = p.waitForEvent('download'); await link.click(); const d = await down; expect(d.suggestedFilename()).toBe('notes.md'); expect(readFileSync(await d.path(), 'utf8')).toBe('# Notes')
  await sleep(300); await p.screenshot({ path: join(shots, '65-files-sent.png') })
  await p.setViewportSize({ width: 390, height: 844 }); await sleep(400); expect(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true); await p.screenshot({ path: join(shots, '66-files-phone.png') }); expect(errors).toEqual([])
})
test('files of sessions that have long been quiet are deleted', async () => {
  const m = w.machines.snotrock!, root = join(m.env.SESSIONS_DATA_DIR!, 'files'); expect(readdirSync(root).length).toBeGreaterThan(1)
  process.env.SESSIONS_DATA_DIR = m.env.SESSIONS_DATA_DIR!; vi.resetModules(); const { sweepFiles } = await import('../packages/daemon/files.ts')
  mkdirSync(join(root, 'old')); writeFileSync(join(root, 'old', 'a.txt'), 'a'); const t = new Date(Date.now() - 31 * 86_400_000); utimesSync(join(root, 'old'), t, t); const n = readdirSync(root).length
  sweepFiles(); expect(readdirSync(root)).toHaveLength(n - 1); expect(existsSync(join(root, 'old'))).toBe(false)
})
