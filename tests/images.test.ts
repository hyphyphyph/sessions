import { afterAll, beforeAll, expect, test } from 'vitest'
import { chromium, type Browser } from 'playwright'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client, sleep, until, world, type World } from './fixture.ts'
import { ImageRefs, readImage, sniff } from '../packages/daemon/images.ts'
import { imageRef } from '../packages/protocol/index.ts'

let w: World, b: Browser
const shots = join(import.meta.dirname, '../test-results')
beforeAll(async () => { mkdirSync(shots, { recursive: true }); w = await world({ machines: ['snotrock'] }); b = await chromium.launch() })
afterAll(async () => { await b?.close(); await w?.close() })
const png = async (label: string, color = '#2b4a6b', width = 900, height = 520) => { const p = await b.newPage({ viewport: { width, height } }); await p.setContent(`<body style="margin:0;background:${color};color:#fff;font:600 40px sans-serif;padding:40px">${label}</body>`); const s = await p.screenshot(); await p.close(); return s }

test('image paths are found in streamed text, whole or in pieces', () => {
  const r = new ImageRefs(), one = 'See ![the page](shots/a.png) and ![](<my shot.png> "t") !'
  expect([...one].flatMap((c) => r.push('x', c))).toEqual(['shots/a.png', 'my shot.png']); expect(r.push('x', '[again](b(1).png) ![dup](shots/a.png)')).toEqual(['b(1).png']); expect(r.push('y', '![](shots/a.png)')).toEqual(['shots/a.png'])
  expect(r.push('z', '![](https://example.invalid/a.png) ![](data:image/png;base64,AAAA) ![](//example.invalid/a.png) [link](c.png) ![](file:///tmp/a%20b.png)')).toEqual(['/tmp/a b.png'])
  expect(imageRef('my%20shot.png')).toBe('my shot.png'); expect(imageRef('100%.png')).toBe('100%.png')
  const t = performance.now(); for (const x of ['![(', '![](', '![](a ', '![](a(', '![](a "']) new ImageRefs().push('q', x.repeat(90_000 / x.length)); expect(performance.now() - t).toBeLessThan(2000)
})
test('only real image files in the project or temporary folder are read', async () => {
  const d = mkdtempSync(join(tmpdir(), 'sessions-img-')), repo = join(import.meta.dirname, '..'), outside = mkdtempSync(join(repo, 'test-results/out-'))
  try {
    const data = await png('x'); writeFileSync(join(d, 'a.png'), data); writeFileSync(join(d, 'fake.png'), 'SECRET=1'); writeFileSync(join(outside, 'o.png'), data); symlinkSync(join(outside, 'o.png'), join(d, 'link.png')); writeFileSync(join(d, 'big.png'), Buffer.concat([data, Buffer.alloc(8_000_000)]))
    expect(readImage(d, 'a.png')).toEqual({ name: 'a.png', data: data.toString('base64') }); expect(readImage(outside, join(d, 'a.png'))?.name).toBe('a.png')
    for (const p of ['fake.png', 'missing.png', 'link.png', 'big.png', '.', join(outside, 'o.png')]) expect(readImage(d, p), p).toBeNull()
    expect(readImage(outside, 'o.png')?.name).toBe('o.png'); expect(sniff(data.toString('base64'))?.name).toBe('image.png'); expect(sniff(Buffer.from('<svg/>').toString('base64'))).toBeNull()
  } finally { rmSync(d, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }) }
})
test('images an agent shows are kept with the session and shown inline', async () => {
  const m = w.machines.snotrock!, before = await png('Before', '#7a3b2e'), after = await png('After', '#2e6b4a')
  writeFileSync(join(m.repo, 'page.png'), before); writeFileSync(join(m.repo, 'my page.png'), after); writeFileSync(join(m.repo, 'notes.png'), 'not an image')
  const id = await w.admin.start(await w.target('snotrock'), '!shot page.png\n!md The page before:\\n\\n![Start page](page.png)\n!sleep 400\n!run cp "my page.png" page.png\n!shot page.png\n!shot my page.png\n!md And now ![New page](<my page.png>) with ![Same path](page.png)\\n\\n![Broken](notes.png) ![Remote](https://example.invalid/x.png)')
  const a = await w.admin.ask(id); await w.admin.ok('POST', `/api/approvals/${a.approvalId}`, { decision: 'allow' })
  const p = await (await b.newContext({ viewport: { width: 1360, height: 1000 }, colorScheme: 'dark' })).newPage(), errors: string[] = [], remote: string[] = []; p.setDefaultTimeout(8000)
  p.on('pageerror', (e) => errors.push(e.message)); p.on('request', (r) => { if (r.url().includes('example.invalid')) remote.push(r.url()) })
  await p.goto(w.origin); await p.getByRole('link', { name: /Sign in/ }).click(); await p.getByRole('link', { name: 'Derek McTavish' }).click(); await p.goto(`${w.origin}/s/${id}`)
  await w.admin.idle(id)
  const ev = (await w.admin.events(id)).flatMap((e) => e.body.type === 'image' ? [e.body] : [])
  expect(ev.map((e) => [e.src ?? null, e.file.name])).toEqual([[null, 'image.png'], ['page.png', 'page.png'], [null, 'image.png'], [null, 'image.png'], ['my page.png', 'my page.png'], ['page.png', 'page.png']]); expect(JSON.stringify(ev)).not.toContain('iVBOR')
  // The first mention keeps showing the file as it was then.
  const get = async (c: Client, i: number) => { const r = await fetch(`${w.origin}/api/attachments/${ev[i]!.file.id}`, { headers: { cookie: [...c.jar].map(([k, v]) => k.split('|')[1] + '=' + v).join('; ') } }); return { status: r.status, body: Buffer.from(await r.arrayBuffer()) } }
  expect((await get(w.admin, 1)).body.equals(before)).toBe(true); expect((await get(w.admin, 5)).body.equals(after)).toBe(true); expect((await get(await new Client(w.origin).login('sam'), 1)).status).toBe(404)
  await p.getByRole('button', { name: 'Open New page' }).waitFor(); expect(await p.locator('.md .shot').count()).toBe(3); expect(await p.locator('.shots .shot').count()).toBe(3)
  await p.locator('.shot').first().scrollIntoViewIfNeeded(); await until('images loaded', () => p.locator('.shot img').evaluateAll((l) => l.slice(0, 2).every((x) => (x as HTMLImageElement).naturalWidth === 900)))
  await p.getByText('[image: Broken]').waitFor(); await p.getByText('[image: Remote]').waitFor(); expect(remote).toEqual([]); await sleep(200); await p.screenshot({ path: join(shots, '60-images.png') })
  await p.locator('.shot').last().scrollIntoViewIfNeeded(); await sleep(400); await p.screenshot({ path: join(shots, '61-images-end.png') })
  await p.getByRole('button', { name: 'Open New page' }).click(); await p.getByRole('dialog', { name: 'New page' }).locator('img').waitFor(); await sleep(200); await p.screenshot({ path: join(shots, '62-image-open.png') }); await p.keyboard.press('Escape')
  await p.setViewportSize({ width: 390, height: 844 }); await sleep(400); expect(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth && [...document.querySelectorAll('.shot')].every((e) => e.getBoundingClientRect().right <= innerWidth))).toBe(true); await p.screenshot({ path: join(shots, '63-images-phone.png') })
  const md = await w.admin.req('GET', `/api/threads/${id}/export`); expect(String(md.body)).toContain('[image: image.png]')
  await w.admin.ok('DELETE', `/api/threads/${id}`); expect((await get(w.admin, 1)).status).toBe(404); expect(errors).toEqual([])
})
