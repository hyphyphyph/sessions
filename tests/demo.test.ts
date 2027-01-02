// The opening demo from the specification, driven through a real browser with SIMULATED providers.
import { afterAll, beforeAll, expect, test } from 'vitest'
import { chromium, type Browser, type BrowserContext, type Locator, type Page } from 'playwright'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { sleep, until, world, type World } from './fixture.ts'
let w: World, b: Browser, laptop: BrowserContext, phone: BrowserContext
const shots = join(import.meta.dirname, '../test-results'), errors: string[] = []
beforeAll(async () => { mkdirSync(shots, { recursive: true }); w = await world(); b = await chromium.launch() })
afterAll(async () => { await b?.close(); await w?.close() })
const watch = (p: Page) => { p.setDefaultTimeout(8000); p.on('pageerror', (e) => errors.push(e.message)); p.on('console', (m) => { if (m.type() === 'error' && !/40[19]|ERR_|Failed to load/.test(m.text())) errors.push(m.text()) }); return p }
const shot = async (p: Page, n: string) => { await sleep(150); await p.screenshot({ path: join(shots, n + '.png') }) }
const fits = async (p: Page) => expect(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth && [...document.querySelectorAll('.scroll,.sheet')].every((e) => e.scrollWidth <= e.clientWidth + 1))).toBe(true)
const choose = async (p: Page | Locator, name: string, option: string | number) => { await p.getByRole('combobox', { name, exact: true }).click(); const l = p.getByRole('option'); await (typeof option === 'number' ? l.nth(option) : l.filter({ hasText: option })).click(); await p.getByRole('listbox').waitFor({ state: 'detached' }) }
const signIn = async (p: Page) => { await p.goto(w.origin); await p.getByRole('link', { name: /Sign in/ }).click(); await p.getByRole('link', { name: 'Derek McTavish' }).click() }

test('the demo that defines done (simulated providers)', async () => {
  laptop = await b.newContext({ viewport: { width: 1360, height: 860 }, colorScheme: 'dark' }); const p = watch(await laptop.newPage())
  await p.goto(w.origin); await shot(p, '01-sign-in'); await signIn(p)
  // Enroll both machines through the interface.
  for (const name of ['snotrock', 'brainrock']) await w.addMachine(name, { approve: async (code) => {
    if (name === 'snotrock') await p.getByRole('button', { name: 'Add machine' }).click()
    else { await p.getByRole('button', { name: /^Machines/ }).click(); await p.getByRole('button', { name: 'Add machine' }).click() }
    await p.getByLabel('Code shown in that terminal').fill(code); await p.getByRole('button', { name: 'Continue', exact: true }).click(); await p.getByText('Approve only if').waitFor(); if (name === 'snotrock') await shot(p, '02-enroll')
    await p.getByRole('button', { name: 'Approve machine' }).click(); await p.getByRole('button', { name: 'Done' }).click(); await p.keyboard.press('Escape')
  } })
  writeFileSync(join(w.machines.snotrock!.repo, 'run-tests.sh'), 'echo "channel suite in $PWD"; echo "3 passed"\n')
  // Start Claude with Personal on snotrock.
  await p.getByRole('button', { name: /^Destination/ }).click(); const to = p.getByRole('dialog', { name: 'Where it runs' }); await to.getByText('brainrock').click(); await to.getByText('snotrock').click(); await to.getByText('Claude · Personal').click(); await shot(p, '03-destination'); await p.keyboard.press('Escape'); await p.getByRole('button', { name: 'Destination: Claude, Personal, snotrock. Change' }).waitFor(); await shot(p, '03-new-session')
  await p.getByLabel('Message', { exact: true }).fill('Fix the shared memory channel closing before the last reader detaches.\n!say The writer was releasing the channel while readers still held a reference. I moved cleanup to the last release.\n!write src/channel.c void channel_close(channel *ch) {\\n    if (release_ref(ch) == 0) {\\n        channel_destroy(ch);\\n    }\\n}\n!sleep 1200\n!run sh run-tests.sh')
  await p.getByRole('button', { name: 'Send', exact: true }).click(); await p.waitForURL(/\/s\//); await p.locator('.md').getByText(/moved cleanup/).waitFor(); const url = p.url(), id = url.split('/').at(-1)!
  await p.close() // the laptop is closed; the run goes on
  // Same URL on a phone: one sign-in, everything is there.
  phone = await b.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, colorScheme: 'dark', reducedMotion: 'reduce' }); const m = watch(await phone.newPage()); await signIn(m)
  // The home page shows that it waits, and leads there.
  await m.getByText('1 waits for you').waitFor(); await m.getByText('sh run-tests.sh').waitFor(); await shot(m, '04-phone-home'); await fits(m); await m.getByRole('link', { name: 'Open the session' }).tap()
  await m.getByRole('group', { name: 'Approval needed' }).waitFor(); expect(m.url()).toBe(url)
  const card = m.getByRole('group', { name: 'Approval needed' }); await card.getByText('snotrock', { exact: true }).waitFor(); await card.getByText('sh run-tests.sh').waitFor(); await shot(m, '04-phone-approval'); await fits(m); expect(await m.getByRole('button', { name: /^Destination/ }).locator('.clip').evaluate((e) => e.scrollWidth <= e.clientWidth)).toBe(true)
  const allow = (await card.getByRole('button', { name: 'Allow once' }).boundingBox())!; expect(allow.height).toBeGreaterThanOrEqual(44); expect(allow.y + allow.height).toBeLessThan(844)
  await m.getByRole('button', { name: 'Open sessions' }).tap(); await m.getByText('2 online').waitFor(); await shot(m, '05-phone-drawer'); await m.locator('.scrim').tap({ position: { x: 370, y: 400 } })
  await card.getByRole('button', { name: 'Allow once' }).tap(); await m.getByText('allowed once · exit 0').waitFor()
  await m.getByRole('button', { name: 'Show changes' }).tap(); await m.getByText('if (release_ref(ch) == 0)').last().waitFor(); await shot(m, '06-phone-diff'); await fits(m); await m.getByRole('button', { name: 'Close' }).tap()
  // Another thread stays on Personal while this one switches login: one selection plus confirmation.
  const other = await w.admin.start(await w.target('brainrock'), 'Review audio timing\n!sleep 15000'), d = watch(await laptop.newPage()); await d.goto(url)
  await d.getByRole('button', { name: 'Continue on', exact: true }).click(); await d.getByText('Keeps the current checkout').waitFor(); expect(await d.getByRole('dialog').getByRole('combobox', { name: 'Login' }).innerText()).toContain('Work')
  await d.getByText('The whole conversation comes along.').waitFor(); await d.getByText('Work will receive the whole conversation').waitFor(); expect(await d.getByText('Review and edit context').count()).toBe(0); await shot(d, '07-switch-login'); await d.getByLabel('Next instruction').fill('!env')
  await d.getByRole('button', { name: /^Continue on (Claude|Codex) · Work/ }).click(); await d.getByText(/profiles\/work/).waitFor()
  await until('idle', async () => !(await w.admin.thread(id)).run); expect((await w.admin.thread(other)).label.profile).toBe('Personal'); expect((await w.admin.thread(other)).run).toBeTruthy()
  // Then to Codex on brainrock, with the real edits.
  await d.getByRole('button', { name: 'Continue on', exact: true }).click(); const s = d.getByRole('dialog'); await choose(s, 'Machine', 'brainrock'); await choose(s, 'Login', 'Codex · Work (simulated)')
  await s.getByText(/Matching base/).waitFor(); await s.getByText('OpenAI will receive').waitFor(); await s.getByText('Review and edit context').click(); expect(await s.getByLabel('Context to send').inputValue()).toContain('Fix the shared memory channel'); await s.getByText('run-tests.sh', { exact: true }).click(); await until('included', () => s.getByLabel(/run-tests.sh/).isChecked()); await s.getByLabel('Next instruction').fill('!run sh run-tests.sh'); await shot(d, '08-handoff')
  await s.getByRole('button', { name: /^Continue on (Claude|Codex) · Work/ }).click(); await d.getByRole('group', { name: 'Approval needed' }).waitFor(); const t = await w.admin.thread(id); expect(t.label).toMatchObject({ adapter: 'codex', machine: 'brainrock' })
  await d.getByRole('button', { name: 'Allow once' }).click(); await until('codex done', async () => !(await w.admin.thread(id)).run)
  const done = (await w.admin.events(id)).filter((e) => e.body.type === 'tool_finished').at(-1)!.body as any; expect(done.output).toContain(t.path); expect(done.output).toContain('3 passed')
  expect(await d.locator('.boundary').allInnerTexts()).toEqual([expect.stringContaining('Claude · Personal · snotrock → Claude · Work · snotrock'), expect.stringContaining('Claude · Work · snotrock → Codex · Work · brainrock')]); await shot(d, '09-after-handoff')
  // Removing access to brainrock ends live access at once, on every device.
  await w.admin.ok('POST', `/api/machines/${w.machines.brainrock!.id}/access`, { userId: (await w.admin.state()).me.id, allow: false })
  await d.getByText('This session is not available').waitFor(); await m.goto(url); await m.getByText('This session is not available').waitFor(); await shot(d, '10-access-removed'); expect(await d.getByText('release_ref').count()).toBe(0)
  await w.admin.ok('POST', `/api/machines/${w.machines.brainrock!.id}/access`, { userId: (await w.admin.state()).me.id, allow: true }); await d.close(); await m.close()
}, 120_000)

test('drafts survive offline, dispatch is disabled, long content never scrolls the page sideways', async () => {
  const id = await w.admin.start(await w.target('snotrock'), 'A very long title '.repeat(12) + `\n!write ${'deeply/nested/'.repeat(12)}file.ts ${Array.from({ length: 900 }, (_, i) => `const line${i} = "${'x'.repeat(i % 7 ? 20 : 240)}"`).join('\\n')}\n!say ${'unbroken'.repeat(60)}\n!say | a | b |`); await w.admin.idle(id)
  for (const [name, c, vp] of [['phone', phone, { width: 340, height: 700 }], ['light', await b.newContext({ colorScheme: 'light' }), { width: 1280, height: 800 }]] as const) {
    const p = watch(await c.newPage()); await p.setViewportSize(vp); if (name === 'light') await signIn(p); await p.goto(w.origin + '/s/' + id); await p.getByText('unbroken').first().waitFor(); await fits(p); await shot(p, '11-long-' + name)
    await p.getByRole('button', { name: 'Show changes' }).click(); await p.getByRole('dialog').getByText('file.ts').first().waitFor(); await fits(p); await p.keyboard.press('Escape'); await until('focus restored', () => p.evaluate(() => document.activeElement?.getAttribute('aria-label') === 'Show changes'))
    if (name !== 'phone') { await p.getByRole('button', { name: /^Machines/ }).click(); await p.getByText('daemon 0.1.0').first().waitFor(); await shot(p, '12-machines'); await p.keyboard.press('Escape'); await p.close(); continue }
    await p.locator('.scroll').evaluate((e) => { e.scrollTop = 0 }); await p.getByRole('button', { name: 'Jump to latest' }).waitFor()
    await c.setOffline(true); await w.restartHub(); await p.getByText('Reconnecting to the hub').waitFor(); await p.getByLabel('Message', { exact: true }).fill('kept draft'); expect(await p.getByRole('button', { name: 'Send', exact: true }).isDisabled()).toBe(true); await shot(p, '13-phone-offline'); expect(await p.locator('.target .dot').getAttribute('class')).toBe('dot ') // unknown, not online
    expect(await p.locator('.scroll').evaluate((e) => e.scrollTop)).toBeLessThan(80) // reading position is preserved
    await p.reload(); await p.getByText('The hub cannot be reached').waitFor(); await c.setOffline(false); await p.getByRole('button', { name: 'Try again' }).click(); await p.getByText('unbroken').first().waitFor(); expect(await p.getByLabel('Message', { exact: true }).inputValue()).toBe('kept draft'); await until('send enabled', () => p.getByRole('button', { name: 'Send', exact: true }).isEnabled())
  }
  expect(errors).toEqual([])
}, 120_000)
