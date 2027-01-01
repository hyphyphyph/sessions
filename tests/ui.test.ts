// Behaviour of the web interface that a live update, a keyboard or a hostile message could break.
import { afterAll, beforeAll, expect, test } from 'vitest'
import { chromium, type Browser, type BrowserContextOptions, type Page } from 'playwright'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sleep, until, world, type World } from './fixture.ts'
let w: World, b: Browser
const errors: string[] = []
beforeAll(async () => { w = await world({ machines: ['snotrock'] }); b = await chromium.launch() })
afterAll(async () => { await b?.close(); await w?.close() })
const open = async (path = '/', o: BrowserContextOptions = {}) => {
  const p = await (await b.newContext({ viewport: { width: 1280, height: 860 }, ...o })).newPage(); p.setDefaultTimeout(6000)
  p.on('pageerror', (e) => errors.push(e.message)); p.on('console', (m) => { if (['error', 'warning'].includes(m.type()) && !/40[19]|ERR_/.test(m.text())) errors.push(m.text()) })
  await p.goto(w.origin); await p.getByRole('link', { name: /Sign in/ }).click(); await p.getByRole('link', { name: 'Derek McTavish' }).click(); await p.getByRole('link', { name: 'New session' }).or(p.getByRole('button', { name: 'Open sessions' })).first().waitFor()
  await p.goto(w.origin + path); return p
}
const focused = (p: Page) => p.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.tagName)

test('live updates change only what is new: opened rows, selections and typed answers stay', async () => {
  const id = await w.admin.start(await w.target('snotrock'), `!plan > one|two\n!read notes.txt\n!run true\n!sleep 300\n!plan x one|> two\n!say ${'word '.repeat(120)}\n!ask Which one?|Arena|Heap`), p = await open('/s/' + id)
  const row = p.locator('.tool').first(); await row.getByRole('button').first().click(); await row.getByText('contents').waitFor()
  const steps = p.locator('.steps'); await steps.getByText('two').waitFor(); await steps.getByRole('button').click(); await steps.getByText('two').waitFor({ state: 'detached' })
  await row.evaluate((e) => { (window as any).kept = e })
  await w.admin.ok('POST', `/api/approvals/${(await w.admin.ask(id)).approvalId}`, { decision: 'allow' })
  // While the text grows: the paragraph is the same node, and a selection in it survives.
  const text = p.locator('.md p').filter({ hasText: 'word word' }); await text.waitFor()
  const before = await text.evaluate((e) => { (window as any).para = e; getSelection()!.setBaseAndExtent(e.firstChild!, 0, e.firstChild!, 4); return e.textContent!.length })
  await until('more text', async () => await text.evaluate((e) => e.textContent!.length) > before + 50)
  expect(await p.evaluate(() => [(window as any).para.isConnected, getSelection()!.toString()])).toEqual([true, 'word'])
  await steps.getByText('1 of 2 done').waitFor(); expect(await steps.locator('li').count()).toBe(0) // closed by the user, so it stays closed
  // An answer that is being typed is not lost when the session's state changes.
  const q = p.getByRole('group', { name: 'Question' }), other = q.getByLabel(/^Other answer/); await other.fill('Neither'); await w.admin.ok('PUT', `/api/threads/${id}/permission`, { permission: 'edits' })
  await p.getByRole('button', { name: 'Permissions: Allow edits' }).waitFor(); expect(await other.inputValue()).toBe('Neither'); expect(await focused(p)).toMatch(/^Other answer/)
  await q.getByRole('radio', { name: 'Heap' }).focus(); await p.keyboard.press('Space'); expect(await other.inputValue()).toBe(''); await q.getByRole('button', { name: 'Answer' }).click(); await p.getByText('You chose Heap.').waitFor()
  expect(await p.evaluate(() => (window as any).kept.isConnected)).toBe(true); expect(await row.getByText('contents').isVisible()).toBe(true); await w.admin.idle(id); await p.context().close()
}, 30_000)

test('Markdown cannot run code or load anything, and shows HTML as text', async () => {
  const id = await w.admin.start(await w.target('snotrock'), String.raw`!md [bad](javascript:alert(1)) [sly](&#x6A;avascript:alert(1)) [data](data:text/html,x) [good](https://example.invalid/a) [near](docs/a.md)\n\n<img src=x onerror=alert(1)> <b>raw</b>\n\n- [x] done\n- [ ] open\n\n![far](https://example.invalid/i.png)`); await w.admin.idle(id)
  const p = await open('/s/' + id); await p.getByText('good', { exact: true }).waitFor()
  expect(await p.locator('.md a').evaluateAll((l) => l.map((a) => [a.textContent, a.getAttribute('href'), a.getAttribute('rel')]))).toEqual([['bad', '', 'noreferrer noopener'], ['sly', '', 'noreferrer noopener'], ['data', '', 'noreferrer noopener'], ['good', 'https://example.invalid/a', 'noreferrer noopener'], ['near', 'docs/a.md', 'noreferrer noopener']])
  expect(await p.locator('.md').filter({ hasText: 'raw' }).innerText()).toContain('<img src=x onerror=alert(1)> <b>raw</b>'); expect(await p.locator('.md img, .md b').count()).toBe(0)
  expect(await p.locator('.md input[type=checkbox]').evaluateAll((l) => l.map((x) => [(x as HTMLInputElement).checked, (x as HTMLInputElement).disabled]))).toEqual([[true, true], [false, true]]); await p.getByText('[image: far]').waitFor(); await p.context().close()
})

test('the @ and / lists stay beside the composer, leave the focus in the text and close like any popover', async () => {
  const id = await w.admin.start(await w.target('snotrock'), '!say hello'); await w.admin.idle(id)
  for (const [path, phone] of [['/s/' + id, false], ['/new', false], ['/s/' + id, true], ['/new', true]] as const) {
    const p = await open(path); if (phone) await p.setViewportSize({ width: 390, height: 844 })
    const box = p.getByRole('combobox', { name: 'Message' }), list = p.getByRole('listbox', { name: 'Commands' }), gone = () => list.waitFor({ state: 'detached' }), here = () => box.evaluate((e) => e === document.activeElement)
    await box.click(); await box.pressSequentially('/'); await list.waitFor(); expect(await here()).toBe(true); expect(await box.getAttribute('aria-expanded')).toBe('true')
    await until('beside the composer', async () => { const l = (await list.boundingBox())!, c = (await p.locator('.composer').boundingBox())!, v = p.viewportSize()!; return Math.abs(l.width - c.width) < 3 && (Math.abs(l.y + l.height + 8 - c.y) < 3 || Math.abs(c.y + c.height + 8 - l.y) < 3) && l.y >= 0 && l.y + l.height <= v.height })
    await p.screenshot({ path: join(import.meta.dirname, `../test-results/70-suggest-${path === '/new' ? 'new' : 'thread'}${phone ? '-phone' : ''}.png`) })
    await p.keyboard.press('Escape'); await gone(); expect(await here()).toBe(true); expect(await box.inputValue()).toBe('/')
    await box.fill(''); await box.pressSequentially('/'); await list.waitFor(); await p.locator('header.top h1').click(); await gone(); expect(await box.inputValue()).toBe('/')
    await box.fill(''); await box.pressSequentially('/'); await list.waitFor(); await list.getByRole('option', { name: /Mention a file/ }).click(); await p.getByRole('listbox', { name: 'Files' }).waitFor(); expect(await here()).toBe(true); expect(await box.inputValue()).toBe('@')
    await box.pressSequentially('chan'); await p.getByRole('option', { name: /channel\.c/ }).click(); expect(await box.inputValue()).toBe('@src/channel.c '); expect(await here()).toBe(true); await p.getByRole('listbox', { name: 'Files' }).waitFor({ state: 'detached' })
    await box.fill(''); await p.context().close()
  }
}, 40_000)

test('menus, lists and dialogs work by keyboard and give focus back', async () => {
  const id = await w.admin.start(await w.target('snotrock'), '!say hello'); await w.admin.idle(id); const p = await open('/s/' + id), menu = p.getByRole('menu'), lit = () => p.locator('[data-highlighted]').innerText()
  const permit = p.getByRole('button', { name: /^Permissions/ }); await permit.focus(); await p.keyboard.press('Enter'); await menu.waitFor(); await until('current one marked', async () => (await lit()).startsWith('Ask'))
  await p.keyboard.press('ArrowDown'); await until('second', async () => (await lit()).startsWith('Allow edits')); await p.keyboard.press('ArrowDown'); await until('third', async () => (await lit()).startsWith('Allow everything'))
  await p.keyboard.press('ArrowUp'); await p.keyboard.press('Enter'); await p.getByRole('button', { name: 'Permissions: Allow edits' }).waitFor(); await until('focus back', async () => (await focused(p))!.startsWith('Permissions'))
  await permit.click(); await menu.waitFor(); await until('new one marked', async () => (await lit()).startsWith('Allow edits')); await p.keyboard.press('Escape'); await menu.waitFor({ state: 'detached' })
  // The switcher closes with Escape, wraps around, and follows the pointer.
  await p.keyboard.press('Control+k'); const find = p.getByRole('combobox', { name: 'Search sessions and commands' }); await until('ready to type', () => find.evaluate((e) => e === document.activeElement)); const first = await lit()
  await p.keyboard.press('ArrowUp'); await until('last', async () => (await lit())?.startsWith('Keyboard shortcuts')); await p.keyboard.press('ArrowDown'); await until('first', async () => (await lit()) === first)
  await p.getByRole('option', { name: 'Machines' }).hover(); await until('under the pointer', async () => (await lit()) === 'Machines'); await p.keyboard.press('Escape'); await find.waitFor({ state: 'detached' })
  // A list inside a dialog: Escape closes the list first, then the dialog. Typing picks by name.
  await p.getByRole('button', { name: 'Derek McTavish' }).click(); const settings = p.getByRole('dialog', { name: 'Settings' }), theme = settings.getByRole('combobox', { name: 'Theme' }); await theme.focus(); await p.keyboard.press('Enter'); await p.getByRole('listbox').waitFor(); await p.keyboard.press('Escape'); await p.getByRole('listbox').waitFor({ state: 'detached' }); expect(await settings.isVisible()).toBe(true)
  await theme.focus(); await p.keyboard.press('Enter'); await p.getByRole('listbox').waitFor(); await p.keyboard.press('d'); await p.keyboard.press('Enter'); await until('dark', () => p.evaluate(() => document.documentElement.dataset.theme === 'dark')); await p.keyboard.press('Escape'); await settings.waitFor({ state: 'detached' })
  // A dialog on a dialog closes on its own, by Escape or a click beside it.
  await p.getByRole('button', { name: /^Machines/ }).click(); const machines = p.getByRole('dialog', { name: 'Machines' }); await machines.getByRole('button', { name: 'Access' }).click(); const access = p.getByRole('dialog', { name: 'snotrock access' }); await access.getByText('Derek McTavish').waitFor(); await p.keyboard.press('Escape'); await access.waitFor({ state: 'detached' }); expect(await machines.isVisible()).toBe(true)
  await p.mouse.click(200, 400); await machines.waitFor({ state: 'detached' }); await until('page usable again', () => p.evaluate(() => getComputedStyle(document.body).pointerEvents !== 'none')); await p.context().close()
}, 30_000)

test('dropped and pasted files are attached, dragged text is not swallowed', async () => {
  const p = await open(); await p.getByRole('link', { name: 'New session' }).click(); const box = p.getByLabel('Message', { exact: true }), thumbs = p.locator('.composer .thumbs img'); await box.waitFor()
  const send = (type: string, what: 'image' | 'text' | 'tiff') => box.evaluate(async (e, [type, what]) => {
    const d = new DataTransfer(), c = document.createElement('canvas'); c.width = c.height = 8
    if (what === 'image') d.items.add(new File([await new Promise<Blob>((r) => c.toBlob((x) => r(x!)))], 'a.png', { type: 'image/png' })); else if (what === 'tiff') d.items.add(new File(['x'], 'a.tiff', { type: 'image/tiff' })); else d.setData('text/plain', 'words')
    return e.dispatchEvent(type === 'paste' ? new ClipboardEvent('paste', { clipboardData: d, bubbles: true, cancelable: true }) : new DragEvent(type!, { dataTransfer: d, bubbles: true, cancelable: true }))
  }, [type, what] as const)
  // A real drag, as the browser itself would deliver it.
  const dir = mkdtempSync(join(tmpdir(), 'sessions-ui-')), file = join(dir, 'a.png'); writeFileSync(file, Buffer.from(await box.evaluate(() => { const c = document.createElement('canvas'); c.width = c.height = 8; return c.toDataURL('image/png').split(',')[1]! }), 'base64'))
  const cdp = await p.context().newCDPSession(p), at = (await box.boundingBox())!, drag = (type: 'dragEnter' | 'dragOver' | 'drop') => cdp.send('Input.dispatchDragEvent', { type, x: at.x + 40, y: at.y + 20, data: { items: [], files: [file], dragOperationsMask: 1 } })
  await drag('dragEnter'); await drag('dragOver'); await p.getByText('Drop files to attach').waitFor(); await drag('drop'); await until('dropped', async () => await thumbs.count() === 1); await p.getByText('Drop files to attach').waitFor({ state: 'detached' })
  await send('paste', 'image'); await until('pasted', async () => await thumbs.count() === 2); expect(await send('paste', 'text')).toBe(true); expect(await send('dragover', 'text')).toBe(true); expect(await send('drop', 'text')).toBe(true) // left to the browser
  await send('paste', 'tiff'); await p.locator('.composer .thumbs .file', { hasText: 'a.tiff' }).waitFor(); expect(await thumbs.count()).toBe(2); await p.getByRole('button', { name: 'Remove a.png' }).first().click(); await until('removed', async () => await thumbs.count() === 1); rmSync(dir, { recursive: true }); await p.context().close()
})

test('phones get bottom sheets, and history moves between sessions', async () => {
  const one = await w.admin.start(await w.target('snotrock'), 'First thread'); await w.admin.idle(one); const two = await w.admin.start(await w.target('snotrock'), 'Second thread'); await w.admin.idle(two)
  const p = await open('/s/' + one, { viewport: { width: 380, height: 760 }, isMobile: true, hasTouch: true }), title = (t: string) => p.getByRole('heading', { name: t }).waitFor(); await title('First thread')
  await p.getByRole('button', { name: 'Open sessions' }).tap(); const drawer = p.getByRole('dialog', { name: 'Sessions' }); await drawer.waitFor(); await drawer.getByRole('link', { name: /^Second thread/ }).tap(); await title('Second thread'); await drawer.waitFor({ state: 'detached' })
  await p.goBack(); await title('First thread'); await p.goForward(); await title('Second thread')
  // Every page has an address that survives a reload; the bare one leads to the last session, and unknown sessions say so.
  await p.goto(w.origin + '/new'); await title('New session'); await p.reload(); await title('New session'); await p.goto(w.origin); await title('Second thread'); expect(p.url()).toBe(`${w.origin}/s/${two}`)
  await p.goto(w.origin + '/s/00000000-0000-0000-0000-000000000000'); await title('This session is not available'); await p.getByRole('link', { name: 'Return to sessions' }).tap(); await title('Second thread')
  const file = p.waitForEvent('download'); await p.getByRole('button', { name: 'Session options' }).tap(); await p.getByRole('link', { name: 'Export as Markdown' }).tap(); await file; await p.getByRole('button', { name: 'Close' }).tap()
  await p.getByRole('button', { name: /^Permissions/ }).tap(); const menu = p.getByRole('menu'); await menu.waitFor(); await sleep(250); expect(await menu.evaluate((e) => { const r = e.getBoundingClientRect(); return [r.left, r.right - innerWidth, Math.round(r.bottom - innerHeight)] })).toEqual([0, 0, 0])
  await p.touchscreen.tap(190, 60); await menu.waitFor({ state: 'detached' }); await p.getByRole('button', { name: /^Permissions/ }).tap(); await p.getByRole('menuitemradio', { name: 'Allow edits' }).tap(); await p.getByRole('button', { name: 'Permissions: Allow edits' }).waitFor(); await p.context().close()
})

test('nothing was logged as an error along the way', () => expect(errors).toEqual([]))
