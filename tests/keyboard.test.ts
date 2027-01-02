// The whole way from session to session, and answering what they ask, without a mouse.
import { afterAll, beforeAll, expect, test } from 'vitest'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { chromium, type Browser, type Page } from 'playwright'
import { sleep, until, world, type World } from './fixture.ts'
const shots = join(import.meta.dirname, '../test-results'), errors: string[] = []
let w: World, b: Browser, p: Page, one = '', two = '', three = ''
beforeAll(async () => {
  mkdirSync(shots, { recursive: true }); w = await world({ machines: ['snotrock', 'brainrock'] }); b = await chromium.launch(); const t = await w.target('snotrock'), other = await w.target('brainrock') // sessions in one folder take turns, so the second is elsewhere
  for (const [n, set] of [['First one', (x: string) => { one = x }], ['Second one', (x: string) => { two = x }], ['Third one', (x: string) => { three = x }]] as const) { const id = await w.admin.start(n === 'Second one' ? other : t, n); await w.admin.idle(id); set(id) }
  const c = await b.newContext({ viewport: { width: 1280, height: 860 }, colorScheme: 'dark', permissions: ['clipboard-read', 'clipboard-write'] }); p = await c.newPage(); p.setDefaultTimeout(5000); p.on('pageerror', (e) => errors.push(e.message))
  await p.goto(w.origin); await p.getByRole('link', { name: /Sign in/ }).click(); await p.getByRole('link', { name: 'Derek McTavish' }).click(); await p.goto(`${w.origin}/s/${one}`); await p.locator('.request').getByText('First one').waitFor()
}, 120_000)
afterAll(async () => { await b?.close(); await w?.close() })
const at = (id: string) => p.waitForURL('**/s/' + id), key = (k: string) => p.keyboard.press(k), dialog = (name: string) => p.getByRole('dialog', { name, exact: true }), lit = () => p.locator('.found [data-highlighted]').innerText()
const writing = () => until('the message box has the focus', () => p.evaluate(() => document.activeElement?.matches('.composer textarea'))), gone = (name: string) => dialog(name).waitFor({ state: 'detached' })

test('Ctrl+E goes back to the previous session, and on from there', async () => {
  await key('Alt+ArrowDown'); await until('another one', () => !p.url().endsWith(one) ? true : key('Alt+ArrowUp').then(() => !p.url().endsWith(one))); await writing()
  await p.goto(`${w.origin}/s/${two}`); await p.locator('.request').getByText('Second one').waitFor(); await p.goto(`${w.origin}/s/${three}`); await p.locator('.request').getByText('Third one').waitFor()
  await key('Control+e'); await dialog('Recent sessions').waitFor(); expect(await lit()).toMatch(/^Second one/); await p.screenshot({ path: join(shots, '130-recent.png') }); await key('Enter'); await at(two); await gone('Recent sessions'); await writing()
  await key('Control+e'); await dialog('Recent sessions').waitFor(); expect(await lit()).toMatch(/^Third one/); await key('Enter'); await at(three); await writing()
  await key('Control+e'); await dialog('Recent sessions').waitFor(); await key('Control+e'); expect(await lit()).toMatch(/^First one/); await key('Escape'); await gone('Recent sessions'); await writing(); expect(p.url()).toContain(three)
}, 30_000)

test('Shift twice searches, but capitals and slow taps do not', async () => {
  await key('Shift'); await key('Shift'); await dialog('Search').waitFor(); await p.keyboard.type('recent'); expect(await p.locator('.found').innerText()).toMatch(/Recent sessions\s*Ctrl\+E/); await key('Escape'); await gone('Search')
  await writing(); await p.keyboard.type('AB'); await key('Shift'); await p.keyboard.type('c'); await key('Shift'); await sleep(450); await key('Shift'); await sleep(450); await p.keyboard.down('Shift'); await p.mouse.click(700, 300); await p.keyboard.up('Shift'); await key('Shift'); await sleep(100)
  expect(await dialog('Search').count()).toBe(0); await p.locator('.composer textarea').fill('')
})

test('Esc closes what is open, and then goes back to writing', async () => {
  const model = p.getByRole('button', { name: /^Model and effort/ }); await model.focus(); await key('Enter'); await p.getByRole('dialog', { name: 'Model and effort' }).waitFor()
  await key('Escape'); await p.getByRole('dialog', { name: 'Model and effort' }).waitFor({ state: 'detached' }); await until('back on the button', () => model.evaluate((e) => e === document.activeElement)); await key('Escape'); await writing()
  await p.locator('.composer textarea').fill('/'); await p.locator('.suggest').waitFor(); await key('Escape'); await p.locator('.suggest').waitFor({ state: 'detached' }); await p.locator('.composer textarea').fill('')
})

test('F2 goes to each session that needs an answer, and Alt+Enter answers it', async () => {
  await key('F2'); await p.getByText('Nothing needs you.').waitFor(); expect(p.url()).toContain(three)
  await w.admin.say(one, '!run echo from-one'); await w.admin.ask(one); await w.admin.say(two, '!ask Which allocator?|Arena|System heap'); await until('both wait', async () => (await w.admin.state()).threads.filter((t: any) => t.waiting).length === 2); await p.locator('aside .item', { hasText: 'Needs you' }).nth(1).waitFor()
  const card = p.getByRole('group', { name: 'Approval needed' }), seen = new Set<string>()
  for (let i = 0; i < 2; i++) { await key('F2'); await sleep(50); await p.locator('.approve').waitFor(); const id = p.url().split('/').pop()!; seen.add(id); await until('the request has the focus', () => p.evaluate(() => !!document.activeElement?.closest('.approve'))) }
  expect([...seen].sort()).toEqual([one, two].sort()); if (!p.url().endsWith(one)) { await key('F2'); await at(one) }; await card.waitFor(); await until('focus', () => card.evaluate((e) => e === document.activeElement))
  // Nothing is allowed by a key that is held down, or by pressing Enter once more.
  await p.keyboard.down('Alt'); await p.keyboard.down('Enter'); await dialog('Actions').waitFor(); for (let i = 0; i < 5; i++) await p.keyboard.down('Enter'); await p.keyboard.up('Enter'); await p.keyboard.up('Alt'); await sleep(100)
  expect(await dialog('Actions').isVisible()).toBe(true); expect(await lit()).toMatch(/^Go to the request/); await p.screenshot({ path: join(shots, '131-here.png') }); await key('Enter'); await gone('Actions'); await until('on the request', () => card.evaluate((e) => e === document.activeElement)); expect((await w.admin.thread(one))!.waiting).toBe(true)
  await key('Alt+Enter'); await dialog('Actions').waitFor(); await key('ArrowDown'); expect(await lit()).toMatch(/^Allow once/); await key('Enter'); await w.admin.idle(one); await p.getByText('from-one').last().waitFor()
  await key('Escape'); await writing(); await key('F2'); await at(two); await until('the first choice', () => p.evaluate(() => document.activeElement?.matches('.question input')))
  await key('Alt+Enter'); await dialog('Actions').waitFor(); await p.keyboard.type('heap'); expect(await lit()).toMatch(/^Answer: System heap/); await key('Enter'); await w.admin.idle(two); await p.getByText('You chose System heap').waitFor()
}, 40_000)

test('Alt+Enter: deny with a note, copy, and a draft is not sent by it', async () => {
  await w.admin.say(two, '!run rm -rf build'); await w.admin.ask(two); await p.getByRole('group', { name: 'Approval needed' }).waitFor(); await key('Alt+Enter'); await dialog('Actions').waitFor(); await p.keyboard.type('note'); await key('Enter'); await gone('Actions')
  await until('the note has the focus', () => p.evaluate(() => document.activeElement?.closest('.reply') !== null && document.activeElement?.tagName === 'INPUT')); await p.keyboard.type('Keep it'); await key('Enter'); await p.getByText('You said “Keep it”').waitFor(); await w.admin.idle(two)
  await key('Escape'); await writing(); await p.keyboard.type('a draft'); const seq = (await w.admin.thread(two))!.seq; await key('Alt+Enter'); await dialog('Actions').waitFor(); await p.keyboard.type('copy the last'); await key('Enter'); await p.getByText('Copied.').waitFor(); expect(await p.evaluate(() => navigator.clipboard.readText())).toContain('Simulated claude')
  expect((await w.admin.thread(two))!.seq).toBe(seq); expect(await p.locator('.composer textarea').inputValue()).toBe('a draft'); await p.locator('.composer textarea').fill('')
  await p.evaluate(() => (document.activeElement as HTMLElement).blur()); await key('?'); await dialog('Keyboard shortcuts').waitFor(); expect(await dialog('Keyboard shortcuts').innerText()).toMatch(/F2/); await p.screenshot({ path: join(shots, '132-shortcuts.png') }); await key('Escape'); expect(errors).toEqual([])
}, 30_000)

test('recent sessions are under their projects, and the previous one is picked also in another', async () => {
  const home = { ...(await w.target('snotrock')), checkoutId: 'home' }, free = await w.admin.start(home, 'Without a project'); await w.admin.idle(free)
  for (const [id, text] of [[one, 'First one'], [free, 'Without a project'], [three, 'Third one']] as const) { await p.goto(`${w.origin}/s/${id}`); await p.locator('.request').getByText(text, { exact: true }).first().waitFor() }
  const names = () => p.locator('.found .label').allInnerTexts(), group = (name: string) => p.locator('.found').getByRole('group', { name, exact: true })
  await key('Control+e'); await dialog('Recent sessions').waitFor(); expect(await names()).toEqual(['Outboard', 'No project']); expect(await lit()).toMatch(/^Without a project/); await p.screenshot({ path: join(shots, '133-recent-projects.png') })
  expect(await group('Outboard').getByRole('option').allInnerTexts()).toEqual([expect.stringMatching(/^Third one/), expect.stringMatching(/^First one/), expect.stringMatching(/^Second one/)]); expect(await group('No project').getByRole('option').count()).toBe(1)
  // The same key goes on by when they were opened; the arrows go through the list as it is shown.
  await key('Control+e'); expect(await lit()).toMatch(/^First one/); await key('ArrowDown'); expect(await lit()).toMatch(/^Second one/); await key('ArrowDown'); expect(await lit()).toMatch(/^Without a project/)
  await p.keyboard.type('outboard'); await until('filtered', async () => (await names())[0] === 'Outboard' && !(await names()).includes('No project')); await key('Escape'); await gone('Recent sessions')
  await p.setViewportSize({ width: 390, height: 780 }); await key('Control+e'); await dialog('Recent sessions').waitFor(); await sleep(150); await p.screenshot({ path: join(shots, '134-recent-phone.png') }); expect(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true); await key('Enter'); await at(free); expect(errors).toEqual([])
}, 40_000)
