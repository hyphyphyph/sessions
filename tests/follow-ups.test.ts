// Messages written while the agent works: it reads them at its next step, and none is lost if the turn ends first.
import { afterAll, beforeAll, expect, test } from 'vitest'
import { join } from 'node:path'
import { chromium, type Browser } from 'playwright'
import { sleep, until, world, type World } from './fixture.ts'
let w: World, b: Browser
beforeAll(async () => { [w, b] = await Promise.all([world({ machines: ['snotrock'] }), chromium.launch()]) }, 60_000)
afterAll(async () => { await b?.close(); await w?.close() })
let n = 0
const send = async (id: string, text: string, more = {}) => { const actionId = 'f-' + n++; await w.admin.ok('PUT', `/api/threads/${id}/queue`, { text, actionId, ...more }); return actionId }
const said = async (id: string) => (await w.admin.events(id)).flatMap((e) => e.body.type === 'user_message' ? [[e.body.text, e.runId]] : []), pending = async (id: string) => (await w.admin.thread(id)).pending
const works = (id: string) => until('works', async () => (await w.admin.text(id)).includes('. '))

test('several are read in order, in the same turn, before what was still planned', async () => {
  const id = await w.admin.start(await w.target('snotrock'), '!sleep 1500\n!sleep 10\n!say planned'); await works(id)
  const one = await send(id, 'one'); await send(id, 'two'); expect(await pending(id)).toMatchObject([{ text: 'one', given: true, paused: null }, { text: 'two', given: true, paused: null }]); expect((await said(id)).length).toBe(1)
  // It cannot be taken back once the agent has it, and the same request twice is one message.
  expect((await w.admin.req('DELETE', `/api/threads/${id}/queue/${one}`)).status).toBe(409); await w.admin.ok('PUT', `/api/threads/${id}/queue`, { text: 'one', actionId: one })
  expect(await w.admin.idle(id)).toBe('completed'); const s = await said(id); expect(s.map((x) => x[0]).slice(1)).toEqual(['one', 'two']); expect(new Set(s.map((x) => x[1])).size).toBe(1); expect(await pending(id)).toEqual([])
  expect((await w.admin.text(id)).match(/Heard: (one|two)|planned/g)).toEqual(['Heard: one', 'Heard: two', 'planned'])
}, 30_000)
test('after Stop they wait for the user, who can drop or send them', async () => {
  const id = await w.admin.start(await w.target('snotrock'), '!sleep 20000'); await works(id); const a = await send(id, 'drop me'); await send(id, 'first'); await send(id, 'second')
  await w.admin.ok('POST', `/api/threads/${id}/stop`, {}); await w.admin.idle(id); await until('paused', async () => (await pending(id)).every((x: any) => x.paused && !x.given)); expect((await said(id)).length).toBe(1)
  await w.admin.ok('DELETE', `/api/threads/${id}/queue/${a}`); await w.admin.ok('POST', `/api/threads/${id}/queue/send`, {}); await until('read', async () => (await said(id)).length === 3); expect(await w.admin.idle(id)).toBe('completed')
  expect((await said(id)).map((x) => x[0]).slice(1)).toEqual(['first', 'second']); await sleep(300); expect(await pending(id)).toEqual([])
}, 30_000)
test('one the agent cannot take now goes out after the turn, and so do those behind it', async () => {
  const id = await w.admin.start(await w.target('snotrock', 'codex'), '!sleep 1500'); await works(id); await send(id, 'other model', { model: 'sim-large' }); await send(id, 'behind', { model: 'sim-large' })
  expect(await pending(id)).toMatchObject([{ given: false, paused: null }, { given: false, paused: null }]); await until('all', async () => (await said(id)).length === 3); await w.admin.idle(id); const s = await said(id)
  expect(s.map((x) => x[0]).slice(1)).toEqual(['other model', 'behind']); expect(s[1]![1]).not.toBe(s[0]![1]); expect((await w.admin.thread(id)).target.model).toBe('sim-large')
}, 30_000)
test('on the page', async () => {
  const p = await b.newPage({ viewport: { width: 1280, height: 800 } }); p.setDefaultTimeout(8000); await p.goto(w.origin); await p.getByRole('link', { name: /Sign in/ }).click(); await p.getByRole('link', { name: 'Derek McTavish' }).click(); await p.getByRole('link', { name: 'New session' }).first().waitFor()
  const id = await w.admin.start(await w.target('snotrock'), '!say I will run the tests first.\n!read a.ts\n!sleep 3000\n!say planned\n!sleep 1500'); await works(id); await p.goto(`${w.origin}/s/${id}`)
  const box = p.getByRole('combobox', { name: 'Message' }), cards = p.getByRole('group', { name: 'Follow-up' }); await box.waitFor(); expect(await box.getAttribute('placeholder')).toBe('Message Claude')
  for (const t of ['Use the new parser', 'And keep the old name']) { await box.fill(t); await p.getByRole('button', { name: 'Send', exact: true }).click(); await cards.filter({ hasText: t }).getByText('Claude reads this at its next step').waitFor() }
  const shot = (x: string) => p.screenshot({ path: join(import.meta.dirname, `../test-results/${x}.png`) }); await shot('190-follow-ups'); expect(await p.getByRole('button', { name: 'Edit follow-up' }).count()).toBe(0)
  await p.getByText('Heard: And keep the old name').waitFor(); await cards.first().waitFor({ state: 'detached' }); /* which the page is told separately */ expect(await cards.count()).toBe(0); await shot('191-follow-ups-read')
  await box.fill('never mind'); await p.getByRole('button', { name: 'Send', exact: true }).click(); await cards.waitFor(); await p.getByRole('button', { name: 'Stop', exact: true }).click(); await cards.getByText('Not sent.').waitFor(); await shot('192-follow-up-paused')
  await p.getByRole('button', { name: 'Edit follow-up' }).click(); await cards.waitFor({ state: 'detached' }); expect(await box.inputValue()).toBe('never mind')
}, 40_000)
