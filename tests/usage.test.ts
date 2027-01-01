// How much of its plan each account has used.
import { afterAll, beforeAll, expect, test } from 'vitest'
import { chromium, type Browser } from 'playwright'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { accountKey, limitsFromClaude, limitsFromCodex } from '../packages/daemon/adapters/limits.ts'
import { Limits } from '../packages/protocol/index.ts'
import { Client, sleep, world, type World } from './fixture.ts'
let w: World, b: Browser
const errors: string[] = [], shots = join(import.meta.dirname, '../test-results')
beforeAll(async () => { w = await world({ machines: ['snotrock', 'brainrock'] }); b = await chromium.launch(); mkdirSync(shots, { recursive: true }) }, 60_000)
afterAll(async () => { await b?.close(); await w?.close() })

test('what Claude Code reports, whatever it looks like', () => {
  const at = '2027-01-03T15:00:00+00:00', r = limitsFromClaude({ subscription_type: 'max', rate_limits_available: true, rate_limits: { five_hour: null, seven_day: { utilization: 89, resets_at: at }, seven_day_opus: { utilization: null, resets_at: null }, model_scoped: [{ display_name: 'Fable', utilization: 130, resets_at: 'soon' }], extra_usage: { is_enabled: false, utilization: 5 }, unknown_thing: { utilization: 7 } } }, 'k')!
  expect(Limits.parse(r)).toMatchObject({ plan: 'max', account: 'k', windows: [{ label: 'Week', percent: 89, resetsAt: Date.parse(at) }, { label: 'Week, Fable', percent: 100, resetsAt: null, model: true }] })
  expect(limitsFromClaude({ rate_limits_available: false, rate_limits: null })).toMatchObject({ windows: [], unlimited: true })
  for (const bad of [undefined, null, 'x', {}, { rate_limits: null }, { rate_limits: 'x' }, { rate_limits: { five_hour: 'x', model_scoped: {} } }, { rate_limits: { seven_day: { utilization: 'NaN' }, model_scoped: [null] } }]) expect(limitsFromClaude(bad), JSON.stringify(bad)).toBeNull()
  expect(accountKey('a@b.c', 'org')).toBe(accountKey('a@b.c', 'org')); expect(accountKey('a@b.c', 'org')).not.toBe(accountKey('a@b.c', 'other')); expect(accountKey(undefined, 'org')).toBeUndefined()
})
test('what Codex reports', () => {
  const main = { limitId: 'codex', planType: 'plus', primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1_800_000_000 }, secondary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: null } }
  expect(Limits.parse(limitsFromCodex({ rateLimits: main, rateLimitsByLimitId: { codex: main, spark: { limitId: 'spark', limitName: 'Spark', primary: { usedPercent: 3, windowDurationMins: 1440 } } } }))).toMatchObject({ plan: 'plus', windows: [{ label: '5 hours', percent: 12, resetsAt: 1_800_000_000_000 }, { label: 'Week', percent: 40 }, { label: 'Day, Spark', model: true }] })
  for (const bad of [null, {}, { rateLimits: null }, { rateLimits: { primary: 'x' }, rateLimitsByLimitId: { a: null } }]) expect(limitsFromCodex(bad)).toBeNull()
})
test('an administrator without access to a machine does not see its usage', async () => {
  const id = w.machines.brainrock!.id, me = (await w.admin.state()).me.id, of = async () => (await w.admin.state()).machines.find((m: any) => m.id === id).inventory.profiles
  expect((await of()).every((p: any) => p.limits)).toBe(true); await w.admin.ok('POST', `/api/machines/${id}/access`, { userId: me, allow: false }); expect((await of()).length).toBe(3); expect((await of()).some((p: any) => p.limits)).toBe(false); await w.admin.ok('POST', `/api/machines/${id}/access`, { userId: me, allow: true })
  const sam = await new Client(w.origin).login('sam'); expect((await sam.state()).machines).toEqual([])
})
test('the panel shows each account once', async () => {
  for (const [text, m, login] of [['On personal', 'snotrock', 'personal'], ['On work', 'snotrock', 'work'], ['On codex', 'snotrock', 'codex'], ['Work elsewhere', 'brainrock', 'work']] as const) await w.admin.idle(await w.admin.start(await w.target(m, login), text))
  for (const phone of [false, true]) {
    const p = await (await b.newContext({ viewport: phone ? { width: 390, height: 844 } : { width: 1280, height: 860 }, colorScheme: phone ? 'light' : 'dark', hasTouch: phone, isMobile: phone, reducedMotion: 'reduce' })).newPage(); p.setDefaultTimeout(6000); p.on('pageerror', (e) => errors.push(e.message)); p.on('console', (m) => { if (['error', 'warning'].includes(m.type()) && !/40[19]|ERR_/.test(m.text())) errors.push(m.text()) })
    await p.goto(w.origin); await p.getByRole('link', { name: /Sign in/ }).click(); await p.getByRole('link', { name: 'Derek McTavish' }).click(); await p.getByRole('link', { name: 'New session' }).or(p.getByRole('button', { name: 'Open sessions' })).first().waitFor(); if (phone) await p.getByRole('button', { name: 'Open sessions' }).tap()
    const item = p.getByRole('button', { name: /^Usage/ }); const side = p.getByRole('progressbar'); await side.nth(2).waitFor(); expect(await side.evaluateAll((l) => l.map((e) => e.getAttribute('aria-valuenow')))).toEqual(['41', '93', '0']) // one each, the limit that stops it first
    expect(await p.locator('.gauge').allInnerTexts().then((l) => l.map((x) => x.replace(/\s+/g, ' ')))).toEqual(['Claude · Personal 41%', 'Claude · Work 93%', 'Codex · Work 0%']); expect(await p.locator('.gauge').nth(1).getAttribute('title')).toMatch(/^Claude · Work\nWeek: 93% used, resets in 2 days$/)
    // Three accounts, three colors, and each session has the one of its account, wherever it runs.
    const color = (l: ReturnType<typeof p.locator>) => l.locator('.swatch').first().evaluate((e) => getComputedStyle(e).backgroundColor), own = [0, 1, 2].map((i) => p.locator('.gauge').nth(i)), colors = await Promise.all(own.map(color)); expect(new Set(colors).size).toBe(3)
    for (const [t, i] of [['On personal', 0], ['On work', 1], ['On codex', 2], ['Work elsewhere', 1]] as const) expect(await color(p.locator('aside .item').filter({ hasText: t })), t).toBe(colors[i])
    await sleep(250); await p.screenshot({ path: join(shots, phone ? '104-usage-side-phone.png' : '103-usage-side.png') }); if (phone) await item.click(); else await p.locator('.gauge').first().click(); const box = p.getByRole('dialog', { name: 'Usage' }), work = box.getByRole('region', { name: 'Claude · Work' }); await work.waitFor(); expect(await box.getByRole('region').count()).toBe(3)
    await work.getByText(/snotrock/).and(work.getByText(/brainrock/)).waitFor(); await work.getByText('93% used').waitFor(); await work.getByText('Nearly used up').waitFor(); await work.getByText('Limit reached').waitFor(); await work.getByText(/^Resets .* in 2 days$/).first().waitFor(); expect(await work.getByRole('progressbar').count()).toBe(3); expect(await work.getByRole('progressbar').nth(1).getAttribute('aria-valuenow')).toBe('93')
    const wide = await work.locator('.meter').nth(1).evaluate((e) => e.firstElementChild!.getBoundingClientRect().width / e.getBoundingClientRect().width); expect(wide).toBeCloseTo(0.93, 1); expect(await box.locator('.meter').evaluateAll((l) => l.every((e) => { const r = e.getBoundingClientRect(); return r.height === 6 && r.width > 300 }))).toBe(true)
    await sleep(250); await p.screenshot({ path: join(shots, phone ? '101-usage-phone.png' : '100-usage.png') }); expect(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true); await box.getByRole('button', { name: 'Check again' }).click(); await box.getByRole('button', { name: 'Check again' }).waitFor()
    if (!phone) { await p.keyboard.press('Escape'); await p.goto(w.origin + '/new'); await p.getByRole('button', { name: /^Destination/ }).click(); await p.getByRole('dialog', { name: 'Where it runs' }).locator('label').filter({ hasText: 'Claude · Work' }).getByText('93% used').waitFor(); await sleep(150); await p.screenshot({ path: join(shots, '102-usage-login.png') }) } await p.context().close()
  }
  expect(errors).toEqual([])
}, 40_000)
