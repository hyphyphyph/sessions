import { afterAll, beforeAll, expect, test } from 'vitest'
import { chromium, type Browser, type Page } from 'playwright'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Client, sleep, until, world, type World } from './fixture.ts'
let w: World, b: Browser
const shots = join(import.meta.dirname, '../test-results'), errors: string[] = []
beforeAll(async () => { mkdirSync(shots, { recursive: true }); w = await world({ machines: ['snotrock'] }); b = await chromium.launch() })
afterAll(async () => { await b?.close(); await w?.close() })
const png = () => b.newPage({ viewport: { width: 320, height: 200 } }).then(async (p) => { await p.setContent('<body style="margin:0;background:#2b4a6b;color:#fff;font:600 30px sans-serif;padding:40px">channel trace</body>'); const s = await p.screenshot(); await p.close(); return s })
const upload = async (c: Client, data: Buffer, type = 'image/png') => { const r = await fetch(c.origin + '/api/attachments?name=trace.png', { method: 'POST', headers: { cookie: [...c.jar].map(([k, v]) => k.split('|')[1] + '=' + v).join('; '), origin: c.origin, 'x-csrf-token': c.csrf, 'content-type': type }, body: new Uint8Array(data) }); return { status: r.status, body: await r.json() as any } }
const msg = (text: string, o = {}) => ({ text, actionId: 'm' + Math.random(), ...o })

test('images reach the agent, stay private to their owner, and are checked by content', async () => {
  const data = await png(), a = await upload(w.admin, data); expect(a.status).toBe(200)
  expect((await upload(w.admin, Buffer.from('<svg onload=alert(1)>'))).body.mime).toBe('application/octet-stream'); expect((await upload(w.admin, data, 'image/svg+xml')).body.mime).toBe('image/png'); expect((await upload(w.admin, Buffer.concat([data, Buffer.alloc(4_100_000)]))).status).toBe(413)
  const sam = await new Client(w.origin).login('sam'); expect((await sam.req('GET', `/api/attachments/${a.body.id}`)).status).toBe(404)
  const { id } = await w.admin.ok('POST', '/api/threads', { target: await w.target('snotrock'), ...msg('', { attachments: [a.body.id], effort: 'high', mode: 'plan' }) }); await w.admin.idle(id)
  expect(await w.admin.text(id)).toContain(`Plan mode. Effort high. Images: trace.png ${data.length}B.`); expect((await w.admin.events(id))[0]!.body).toMatchObject({ attachments: [{ name: 'trace.png' }], mode: 'plan' })
  await w.admin.ok('DELETE', `/api/attachments/${a.body.id}`); expect((await w.admin.req('GET', `/api/attachments/${a.body.id}`)).status).toBe(200) // sent images are part of the record
  expect((await w.admin.req('POST', `/api/threads/${id}/messages`, msg('x', { effort: 'absurd' }))).status).toBe(400); expect((await w.admin.req('POST', `/api/threads/${id}/messages`, msg(''))).status).toBe(400)
})
test('a follow-up is sent once by the hub, survives a restart, and pauses after a stop', async () => {
  const id = await w.admin.start(await w.target('snotrock'), '!sleep 900'), q = msg('!say follow-up'); await w.admin.ok('PUT', `/api/threads/${id}/queue`, q); expect((await w.admin.thread(id)).pending).toMatchObject([{ text: '!say follow-up', paused: null }])
  await w.restartHub(); await until('follow-up', async () => (await w.admin.text(id)).includes('follow-up')); await w.admin.idle(id); expect((await w.admin.thread(id)).pending).toEqual([]); expect((await w.admin.events(id)).filter((e) => e.body.type === 'user_message')).toHaveLength(2)
  await w.admin.say(id, '!sleep 9000'); await w.admin.ok('PUT', `/api/threads/${id}/queue`, msg('!say resumed')); await w.admin.ok('POST', `/api/threads/${id}/stop`, {}); await w.admin.idle(id)
  const p = await until('paused', async () => (await w.admin.thread(id)).pending[0]?.paused); expect(p).toMatch(/did not complete/); await sleep(1300); expect(await w.admin.text(id)).not.toContain('resumed')
  await w.admin.ok('POST', `/api/threads/${id}/queue/send`, {}); await w.admin.idle(id); expect(await w.admin.text(id)).toContain('resumed')
  const sam = await new Client(w.origin).login('sam'); for (const [m, x] of [['PUT', ''], ['DELETE', '/x'], ['POST', '/send']] as const) expect((await sam.req(m, `/api/threads/${id}/queue${x}`, m === 'DELETE' ? undefined : msg('x'))).status).toBe(404)
})
test('file search respects ignore rules and access', async () => {
  const m = w.machines.snotrock!, t = await w.target('snotrock'), u = `/api/machines/${m.id}/files?checkout=${t.checkoutId}&q=`; mkdirSync(join(m.repo, 'build'), { recursive: true }); writeFileSync(join(m.repo, 'build/channel.o'), ''); writeFileSync(join(m.repo, 'channel_notes.md'), 'x')
  expect((await w.admin.ok('GET', u + 'chan')).files).toEqual(['src/channel.c', 'channel_notes.md']); expect((await w.admin.ok('GET', u + 'srcc')).files).toContain('src/channel.c'); expect((await (await new Client(w.origin).login('sam')).req('GET', u)).status).toBe(404)
})

const watch = (p: Page) => { p.setDefaultTimeout(8000); p.on('pageerror', (e) => errors.push(e.message)); p.on('console', (m) => { if (m.type() === 'error' && !/40[19]|ERR_/.test(m.text())) errors.push(m.text()) }); return p }
const shot = async (p: Page, n: string) => { await sleep(160); await p.screenshot({ path: join(shots, n + '.png') }) }
const MD = '## What changed\\n\\nCleanup now happens on the **last release**.\\n\\n```c\\n// Called once per reader\\nvoid channel_close(channel *ch) {\\n    if (release_ref(ch) == 0) channel_destroy(ch);\\n}\\n```\\n\\n| Path | Result |\\n| --- | --- |\\n| writer first | ok |\\n| reader first | ok |\\n\\n> Untested on musl.'
test('composer and message list, driven like a person would', async () => {
  const p = watch(await (await b.newContext({ viewport: { width: 1360, height: 900 }, colorScheme: 'dark' })).newPage()); await p.goto(w.origin); await p.getByRole('link', { name: /Sign in/ }).click(); await p.getByRole('link', { name: 'Derek McTavish' }).click()
  await p.getByRole('link', { name: 'New session' }).click(); const box = p.getByLabel('Message', { exact: true })
  await box.fill('Look at '); await box.pressSequentially('@chan'); await p.getByRole('option', { name: /channel\.c/ }).waitFor(); await shot(p, '20-mention'); await box.press('Enter'); expect(await box.inputValue()).toBe('Look at @src/channel.c ')
  await p.locator('input[type=file]').setInputFiles({ name: 'trace.png', mimeType: 'image/png', buffer: await png() }); await p.locator('.composer .thumbs img').waitFor(); await box.press('Shift+Tab'); expect(await p.getByRole('button', { name: 'Plan' }).getAttribute('aria-pressed')).toBe('true'); await shot(p, '21-new-composer'); expect(await p.evaluate(() => { const c = document.querySelector('.composer')!.getBoundingClientRect(); return [...document.querySelectorAll('.controls>*')].every((e) => e.getBoundingClientRect().right <= c.right) })).toBe(true); expect(await p.locator('.main').evaluate((e) => { const a = e.querySelector('.composer')!.getBoundingClientRect(), b = e.getBoundingClientRect(); return Math.abs((a.left + a.right) - (b.left + b.right)) })).toBeLessThan(20)
  await box.press('End'); await box.pressSequentially('and fix it'); const extra = `\n!plan x Read the channel code|> Move cleanup to the last release|Add a regression test\n!read src/channel.c\n!read README.md\n!write src/channel.c void channel_close(channel *ch) {\\n    if (release_ref(ch) == 0) {\\n        channel_destroy(ch);\\n    }\\n}\n!md ${MD}\n!propose ### Plan\\n\\n1. Move cleanup to \`release_ref\`\\n2. Add a **regression test**`
  await box.fill('Look at @src/channel.c and fix it' + extra); await box.press('Enter'); const plan = p.getByRole('group', { name: 'Approval needed' }); await plan.getByText('Approve this plan?').waitFor(); await shot(p, '22-plan')
  await plan.getByRole('button', { name: 'Request changes' }).click(); await plan.getByLabel(/what to do instead/).fill('Test first'); await plan.getByRole('button', { name: 'Send', exact: true }).click(); await p.getByText('Plan declined: Test first').waitFor()
  await until('idle', async () => !(await w.admin.state()).threads[0].run); await p.locator('.md .hljs-keyword').first().waitFor(); expect(await p.locator('.foot').innerText()).toMatch(/1 file.*24k of 200k context/s); expect(await p.getByRole('button', { name: 'Plan', exact: true }).getAttribute('aria-pressed')).toBe('false')
  await p.locator('.scroll').evaluate((e) => { e.scrollTop = 0 }); await shot(p, '23-messages'); await p.getByRole('button', { name: 'Open trace.png' }).click(); await p.getByRole('dialog').locator('img').waitFor(); await p.keyboard.press('Escape')
  // Question card, prompt history, slash menu.
  await box.fill('!ask Which allocator should the test use?|Arena|System heap'); await box.press('Enter'); const q = p.getByRole('group', { name: 'Question' }); await q.waitFor(); expect(await q.getByRole('button', { name: 'Answer' }).isDisabled()).toBe(true); await q.getByText('Arena', { exact: true }).click(); await shot(p, '24-question'); await q.getByRole('button', { name: 'Answer' }).click(); await p.getByText('You chose Arena.').waitFor()
  await until('idle', async () => !(await w.admin.state()).threads[0].run); await box.press('ArrowUp'); expect(await box.inputValue()).toContain('!ask Which'); await box.press('ArrowDown'); expect(await box.inputValue()).toBe('')
  await box.pressSequentially('/'); await p.getByRole('option', { name: /Show changes/ }).waitFor(); await shot(p, '25-commands'); await box.pressSequentially('chang'); await box.press('Enter'); await p.getByRole('dialog', { name: 'Changes' }).waitFor(); await p.keyboard.press('Escape'); expect(await box.inputValue()).toBe('')
  // Follow-up while running, failures, denial with a note.
  await box.fill('!read a\n!read b\n!run sh -c "echo FAIL channel_test; exit 2"\n!sleep 1500'); await box.press('Enter'); const ask = p.getByRole('group', { name: 'Approval needed' }); await ask.waitFor(); await box.fill('!run rm -rf build'); await p.getByRole('button', { name: 'Send', exact: true }).click(); await p.getByRole('group', { name: 'Follow-up' }).waitFor(); await shot(p, '26-queued')
  await p.locator('.scroll').evaluate((e) => { e.scrollTop = 0 }); await p.getByRole('button', { name: /needs your answer/ }).click(); await ask.getByRole('button', { name: 'Allow once' }).click(); await p.locator('.approve').getByText('rm -rf build').waitFor() /* the message was read, so the steps before it are folded now */; await p.getByRole('button', { name: /Read 2 files, ran 1/ }).click(); await p.getByText('allowed once · exit 2').waitFor(); await p.locator('.term').getByText(/\nFAIL channel_test/).waitFor()
  await p.locator('.approve').getByText('rm -rf build').waitFor(); await ask.getByRole('button', { name: 'Deny with a note' }).click(); await ask.getByLabel(/instead/).fill('Keep it'); await ask.getByLabel(/instead/).press('Enter'); await p.getByText('“Keep it”').waitFor(); await until('idle', async () => !(await w.admin.state()).threads[0].run); await shot(p, '27-activity')
  expect(await p.getByText('declined', { exact: true }).count()).toBe(1); expect(await p.getByText(/^Denied/).count()).toBe(0)
  expect(await p.locator('.foot').evaluateAll((l) => l.every((e) => e.firstElementChild!.getBoundingClientRect().left >= e.closest('.turn')!.getBoundingClientRect().left))).toBe(true) // paint containment would clip it
  // Quote a selection into the composer.
  await p.locator('.past').filter({ hasText: 'You chose Arena.' }).click(); await p.getByText('You chose Arena.').scrollIntoViewIfNeeded(); await p.getByText('You chose Arena.').click({ clickCount: 3 }); await p.getByRole('button', { name: 'Quote' }).click(); expect(await box.inputValue()).toMatch(/^> You chose Arena\./); await box.fill('')
  for (const width of [1360, 1000, 800]) { await p.setViewportSize({ width, height: 900 }); await until(`controls fit at ${width}`, () => p.evaluate(() => { const c = document.querySelector('.composer')!.getBoundingClientRect(); return [...document.querySelectorAll('.controls>*')].every((e) => e.getBoundingClientRect().right <= c.right) })) /* the page sees its new width a frame later */; if (width === 800) await shot(p, '30-narrow') }
  const url = p.url()
  for (const [n, scheme, vp] of [['28-phone', 'dark', { width: 360, height: 780 }], ['29-light', 'light', { width: 1280, height: 860 }]] as const) {
    const m = watch(await (await b.newContext({ viewport: vp, colorScheme: scheme, isMobile: n === '28-phone', hasTouch: n === '28-phone', deviceScaleFactor: n === '28-phone' ? 2 : 1 })).newPage()); await m.goto(w.origin); await m.getByRole('link', { name: /Sign in/ }).click(); await m.getByRole('link', { name: 'Derek McTavish' }).click(); await m.goto(url); await m.getByText('“Keep it”').waitFor()
    await shot(m, n); await m.locator('.past').first().click(); await m.getByRole('heading', { name: 'What changed' }).evaluate((e) => e.scrollIntoView()); await shot(m, n + '-top'); expect(await m.evaluate(() => { const c = document.querySelector('.scroll')!; return document.documentElement.scrollWidth <= innerWidth && c.scrollWidth <= c.clientWidth + 1 })).toBe(true)
    if (n === '28-phone') { await m.getByRole('button', { name: /^Model and effort/ }).tap(); await m.getByRole('dialog').getByText('High', { exact: true }).tap(); await shot(m, '28-phone-settings'); expect(await m.getByRole('dialog').evaluate((e) => Math.abs(innerHeight - e.getBoundingClientRect().bottom))).toBeLessThan(2); await m.getByRole('button', { name: 'Done', exact: true }).tap(); await m.getByRole('button', { name: /high effort/ }).waitFor() }
  }
  expect(errors).toEqual([])
}, 55_000)

test('switcher, settings menu, session details and permanent delete', async () => {
  const keep = await w.admin.start(await w.target('snotrock'), 'Keep the ring buffer'); await w.admin.idle(keep); const a = await upload(w.admin, await png())
  const { id } = await w.admin.ok('POST', '/api/threads', { target: await w.target('snotrock'), ...msg('Rework the mixer\n!say the needle-word is here', { attachments: [a.body.id] }) }); await w.admin.idle(id)
  const p = watch(await (await b.newContext({ viewport: { width: 1360, height: 900 }, colorScheme: 'light' })).newPage()); await p.goto(w.origin); await p.getByRole('link', { name: /Sign in/ }).click(); await p.getByRole('link', { name: 'Derek McTavish' }).click(); await p.goto(w.origin + '/s/' + keep); await p.getByLabel('Message', { exact: true }).waitFor()
  // By title, by content, and commands.
  await p.keyboard.press('Control+k'); const find = p.getByRole('combobox', { name: 'Search sessions and commands' }); await find.waitFor(); await shot(p, '40-switcher'); await find.fill('needle-word'); await p.getByText('Found in the conversation').waitFor(); await find.press('Enter'); await p.waitForURL('**/s/' + id)
  await p.keyboard.press('Control+k'); await find.fill('shortcuts'); await find.press('Enter'); await p.getByRole('dialog', { name: 'Keyboard shortcuts' }).waitFor(); await shot(p, '41-shortcuts'); await p.keyboard.press('Escape')
  // Model and effort by keyboard, then back to the button.
  const tune = p.getByRole('button', { name: /^Model and effort/ }); await tune.click(); await p.getByRole('dialog', { name: 'Model and effort' }).getByText('High', { exact: true }).click(); await shot(p, '42-tune'); await p.keyboard.press('Escape'); expect(await tune.innerText()).toMatch(/High/); expect(await tune.evaluate((e) => e === document.activeElement)).toBe(true)
  await p.getByRole('button', { name: 'Derek McTavish' }).click(); await p.getByRole('dialog', { name: 'Settings' }).waitFor(); await shot(p, '43-settings'); await p.keyboard.press('Escape')
  // Notifications are off until asked for, and only for a tab in the background.
  await p.context().grantPermissions(['notifications'], { origin: w.origin }); await p.evaluate(async () => { await navigator.serviceWorker.ready; (window as any).sent = []; Object.defineProperty(Notification, 'permission', { get: () => 'granted' }) /* the headless shell always says denied */; ServiceWorkerRegistration.prototype.showNotification = async function (t: string, o: any) { (window as any).sent.push(t + ': ' + o.body) } })
  const hide = (v: boolean) => p.evaluate((v) => Object.defineProperty(document, 'hidden', { value: v, configurable: true }), v), sent = () => p.evaluate(() => (window as any).sent as string[])
  await hide(true); await w.admin.say(keep, '!say quiet'); await w.admin.idle(keep); await sleep(400); expect(await sent()).toEqual([])
  await hide(false); await p.getByRole('button', { name: 'Derek McTavish' }).click(); await p.getByText(/^Notify me/).click(); await until('checked', () => p.getByLabel(/^Notify me/).isChecked()); await p.keyboard.press('Escape'); await hide(true)
  await w.admin.say(keep, '!run true'); const need = await w.admin.ask(keep); await until('told', async () => (await sent()).some((x) => x === 'Keep the ring buffer: Claude needs your answer on snotrock')); expect(await p.title()).toMatch(/^\(1\) /)
  await w.admin.ok('POST', `/api/approvals/${need.approvalId}`, { decision: 'allow' }); await until('finished', async () => (await sent()).includes('Keep the ring buffer: Finished on snotrock')); await hide(false)
  await p.getByRole('button', { name: 'Session options' }).click(); await p.getByText(w.machines.snotrock!.repo).last().waitFor(); await shot(p, '44-session'); await p.getByRole('button', { name: 'Delete…' }).click(); await shot(p, '45-delete')
  // Only the owner, never while running, and nothing is left behind on the hub. Files stay.
  const sam = await new Client(w.origin).login('sam'); expect((await sam.req('DELETE', `/api/threads/${id}`)).status).toBe(404)
  await w.admin.say(id, '!sleep 9000'); expect((await w.admin.req('DELETE', `/api/threads/${id}`)).status).toBe(409); await w.admin.ok('POST', `/api/threads/${id}/stop`, {}); await w.admin.idle(id)
  await p.getByRole('button', { name: 'Delete session' }).click(); await p.getByRole('heading', { name: 'New session' }).waitFor(); expect((await w.admin.req('GET', `/api/threads/${id}/events`)).status).toBe(404); expect((await w.admin.req('GET', `/api/attachments/${a.body.id}`)).status).toBe(404)
  expect((await w.admin.state()).threads.some((t: any) => t.id === keep)).toBe(true); expect(errors).toEqual([]); await p.close()
}, 40_000)
