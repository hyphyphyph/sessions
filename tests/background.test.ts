// An agent that has answered but left something running can be written to, without waiting for it and without ending it.
import { afterAll, beforeAll, expect, test } from 'vitest'
import { join } from 'node:path'
import { chromium, type Browser } from 'playwright'
import { sleep, until, world, type World } from './fixture.ts'
let w: World, b: Browser
beforeAll(async () => { [w, b] = await Promise.all([world({ machines: ['snotrock'] }), chromium.launch()]) }, 60_000)
afterAll(async () => { await b?.close(); await w?.close() })
const msg = (text: string) => ({ text, actionId: 'b-' + Math.random() }), rests = (id: string) => until('waits', async () => (await w.admin.thread(id)).run?.background)
const said = async (id: string) => (await w.admin.events(id)).flatMap((e) => e.body.type === 'user_message' ? [[e.body.text, e.runId]] : [])

test('a message reaches it at once, in the same turn, and what runs goes on', async () => {
  const id = await w.admin.start(await w.target('snotrock'), '!bg 4000 Waiting for the tests\n!say Shall I merge?'); expect(await rests(id)).toEqual(['Waiting for the tests'])
  const t0 = Date.now(); await w.admin.ok('PUT', `/api/threads/${id}/queue`, msg('yes merge')); await until('answer', async () => (await w.admin.text(id)).includes('Heard: yes merge')); expect(Date.now() - t0).toBeLessThan(2000)
  await rests(id); expect((await w.admin.thread(id)).pending).toEqual([])
  expect(await w.admin.idle(id)).toBe('completed'); expect(await w.admin.text(id)).toMatch(/Shall I merge\?[\s\S]*Heard: yes merge[\s\S]*Ended: Waiting for the tests/)
  const u = await said(id); expect(u.map((x) => x[0])).toEqual([expect.stringContaining('!bg'), 'yes merge']); expect(u[0]![1]).toBe(u[1]![1])
}, 30_000)
test('a follow-up written while it still works is read at its next step', async () => {
  const id = await w.admin.start(await w.target('snotrock'), '!bg 60000 Server\n!sleep 1000'); await w.admin.ok('PUT', `/api/threads/${id}/queue`, msg('next')); await sleep(300); expect((await w.admin.thread(id)).pending).toMatchObject([{ text: 'next', given: true }])
  await until('answer', async () => (await w.admin.text(id)).includes('Heard: next')); await rests(id)
  // Also after the hub was away.
  await w.restartHub(); await until('back', async () => (await w.admin.thread(id)).run?.status === 'running'); await w.admin.ok('PUT', `/api/threads/${id}/queue`, msg('after')); await until('answer', async () => (await w.admin.text(id)).includes('Heard: after')); await rests(id)
  // Ending what runs in the background does not count as a turn that was cut short.
  await w.admin.ok('POST', `/api/threads/${id}/stop`, {}); expect(await w.admin.idle(id)).toBe('completed'); expect((await said(id)).length).toBe(3)
}, 40_000)
test('on the page', async () => {
  const p = await b.newPage({ viewport: { width: 1280, height: 800 } }); p.setDefaultTimeout(8000); await p.goto(w.origin); await p.getByRole('link', { name: /Sign in/ }).click(); await p.getByRole('link', { name: 'Derek McTavish' }).click(); await p.getByRole('link', { name: 'New session' }).first().waitFor()
  const id = await w.admin.start(await w.target('snotrock'), '!say Shall I merge them?\n!bg 60000 Tell when the last runs have ended'); await rests(id); await p.goto(`${w.origin}/s/${id}`)
  await p.getByText('Running in the background: Tell when').waitFor(); await p.screenshot({ path: join(import.meta.dirname, '../test-results/180-background.png') }); expect(await p.locator('.working').count()).toBe(0)
  const box = p.getByRole('combobox', { name: 'Message' }); expect(await box.getAttribute('placeholder')).toBe('Message Claude'); await box.fill('yes merge'); await p.getByRole('button', { name: 'Send', exact: true }).click(); await p.getByText('Heard: yes merge').waitFor()
  await p.getByRole('button', { name: 'Stop it' }).click(); await p.getByText('Running in the background').waitFor({ state: 'detached' }); expect(await p.getByText('Stopped.').count()).toBe(0)
}, 40_000)
