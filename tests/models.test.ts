// The models each login really offers, by name, with the effort levels of each.
import { afterAll, beforeAll, expect, test } from 'vitest'
import { chromium, type Browser } from 'playwright'
import { mkdirSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { fromClaude, fromCodex } from '../packages/daemon/adapters/models.ts'
import { effortsOf, Profile } from '../packages/protocol/index.ts'
import { sleep, until, world, type World } from './fixture.ts'
let w: World, b: Browser
const errors: string[] = [], shots = join(import.meta.dirname, '../test-results')
beforeAll(async () => { w = await world({ machines: ['snotrock'] }); const t = await w.target('snotrock'); await w.admin.ok('POST', '/api/projects', { machineId: t.machineId, checkoutId: t.checkoutId }); /* without a model of its own */ b = await chromium.launch(); mkdirSync(shots, { recursive: true }) }, 60_000)
afterAll(async () => { await b?.close(); await w?.close() })
const base = { id: 'p', label: 'P', adapter: 'claude', simulated: false, status: 'ready' }

test('what Claude Code reports', () => {
  const o = fromClaude([{ value: 'default', resolvedModel: 'claude-opus-9', displayName: 'Default (recommended)', description: 'Opus 9', supportsEffort: true, supportedEffortLevels: ['low', 'max'] }, { value: 'opus', resolvedModel: 'claude-opus-9', displayName: 'Opus 9', description: 'Complex work', supportsEffort: true, supportedEffortLevels: ['low', 'max'] }, { value: 'sonnet[1m]', displayName: 'Sonnet 9 (1M context)' }, { value: 'claude-old-1', displayName: 'Old 1', overflow: true }, { value: '--evil', displayName: 'x' }, { value: 'a b' }, null, { value: 'opus', displayName: 'Opus 9' }])
  expect(o.models).toEqual(['opus', 'sonnet[1m]', 'claude-old-1']); expect(o.defaultModel).toMatchObject({ name: 'Opus 9', efforts: ['low', 'max'] }); expect(o.modelInfo!.find((m) => m.id === 'claude-old-1')).toMatchObject({ name: 'Old 1', older: true, efforts: [] })
  const p = Profile.parse({ ...base, ...o }); expect(effortsOf(p, 'claude-old-1')).toEqual([]); expect(effortsOf(p)).toEqual(['low', 'max'])
  expect(effortsOf(Profile.parse({ ...base, models: ['opus'], efforts: ['low'] }), 'opus')).toEqual(['low']) // an older daemon
  expect(Profile.parse({ ...base, ...fromClaude(Array.from({ length: 90 }, (_, i) => ({ value: 'm' + i, displayName: 'n'.repeat(300), description: 'd'.repeat(900) }))) }).models).toHaveLength(60)
})
test('what Codex reports', () => {
  const rows = [{ id: 'a', model: 'gpt-a', displayName: 'GPT A', description: 'Everyday', isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }] }, { id: 'b', model: 'gpt-b', displayName: 'GPT B', supportedReasoningEfforts: [{ reasoningEffort: 'xhigh' }] }, { id: 'c', model: 'gpt-c', hidden: true }]
  expect(fromCodex(rows)).toMatchObject({ models: ['gpt-a', 'gpt-b'], efforts: ['low', 'high', 'xhigh'], defaultModel: { name: 'GPT A' } }); expect(fromCodex(rows, 'gpt-b').defaultModel!.name).toBe('GPT B'); expect(fromCodex(rows, 'own/model').defaultModel).toMatchObject({ name: 'own/model', efforts: ['low', 'high', 'xhigh'] })
  Profile.parse({ ...base, ...fromCodex(rows, 'own/model') }); expect(fromCodex([])).toEqual({ models: [], efforts: [], modelInfo: [] })
})
test('an effort level has to fit the model', async () => {
  const t = await w.target('snotrock'), send = (model: string | null, effort: string) => w.admin.req('POST', '/api/threads', { target: { ...t, model }, effort, model, text: '!say hi', actionId: randomUUID() })
  for (const [m, e] of [['sim-small', 'xhigh'], [null, 'xhigh'], ['sim-small-1', 'low']] as const) expect((await send(m, e)).status, `${m} ${e}`).toBe(400)
  const r = await send('sim-large', 'xhigh'); expect(r.status).toBe(200); await w.admin.idle(r.body.id); expect(await w.admin.text(r.body.id)).toContain('Effort xhigh')
})
test('the picker', async () => {
  for (const phone of [false, true]) {
    const p = await (await b.newContext({ viewport: phone ? { width: 390, height: 844 } : { width: 1280, height: 860 }, colorScheme: phone ? 'light' : 'dark', hasTouch: phone, isMobile: phone, reducedMotion: 'reduce' })).newPage(); p.setDefaultTimeout(6000); p.on('pageerror', (e) => errors.push(e.message))
    await p.goto(w.origin); await p.getByRole('link', { name: /Sign in/ }).click(); await p.getByRole('link', { name: 'Derek McTavish' }).click(); await p.getByRole('link', { name: 'New session' }).or(p.getByRole('button', { name: 'Open sessions' })).first().waitFor(); await p.goto(w.origin + '/new')
    const tune = p.getByRole('button', { name: /^Model and effort/ }), box = p.getByRole('dialog', { name: 'Model and effort' }), effort = box.getByRole('radiogroup', { name: 'Effort' }), said = (x: RegExp) => until(String(x), async () => x.test((await tune.getAttribute('aria-label'))!))
    await said(/: Sim Small 2 \(default\), default effort/); await tune.click(); await box.getByText('Default · Sim Small 2').waitFor(); expect(await box.getByText('Sim Large 1').count()).toBe(0); expect(await effort.getByText('Extra high').count()).toBe(0)
    await box.getByText('Sim Large 2').click(); await effort.getByText('Extra high').click(); await said(/Sim Large 2, extra high effort/); await sleep(150); await p.screenshot({ path: join(shots, phone ? '91-models-phone.png' : '90-models.png') })
    // An older model stays in sight once chosen. A level it does not have is dropped.
    await box.getByRole('button', { name: 'Older models' }).click(); await box.getByText('Sim Small 1').click(); await box.getByText('This model has no effort setting.').waitFor(); await said(/Sim Small 1, default effort/); await sleep(150); await p.screenshot({ path: join(shots, phone ? '93-older-phone.png' : '92-older.png') })
    if (phone) await box.getByRole('button', { name: 'Done' }).click(); else await p.keyboard.press('Escape'); await box.waitFor({ state: 'detached' }); await tune.click(); await box.getByText('Sim Small 1').waitFor(); expect(await box.getByText('Sim Large 1').count()).toBe(0); if (phone) await box.getByRole('button', { name: 'Done' }).click(); else await p.keyboard.press('Escape')
    await p.getByRole('option').first().click(); const m = p.getByRole('combobox', { name: 'Message' }); await m.fill('!say done'); await p.getByRole('button', { name: 'Send' }).click(); await p.waitForURL(/\/s\//); await p.locator('.who small').getByText('Sim Small 1').waitFor(); await p.context().close()
  }
  expect(errors).toEqual([])
}, 40_000)
