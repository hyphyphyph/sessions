// The home page, and a session as a document, with what the agent does and has done beside it.
import { afterAll, beforeAll, expect, test } from 'vitest'
import { chromium, type Browser, type BrowserContextOptions } from 'playwright'
import { join } from 'node:path'
import { sleep, until, world, type World } from './fixture.ts'
let w: World, b: Browser
const errors: string[] = [], img = (n: string) => join(import.meta.dirname, `../test-results/${n}.png`)
const start = async (text: string) => w.admin.start(await w.target('snotrock'), text)
/** Leaves the script of the simulated agent out of what was asked, so that a request looks as people write it. */
const tidy = (id: string) => w.hub.db.rows(`update events set body=jsonb_set(body,'{text}',to_jsonb(split_part(body->>'text',E'\n',1))) where thread_id=$1 and body->>'type'='user_message'`, [id])
/** Several at once need a folder each. */
const apart = async (text: string) => (await w.admin.ok('POST', '/api/threads', { target: await w.target('snotrock'), text, actionId: 'a-' + crypto.randomUUID(), worktree: { from: null } })).id as string
beforeAll(async () => { w = await world({ machines: ['snotrock'] }); b = await chromium.launch() }, 120_000)
afterAll(async () => { await b?.close(); await w?.close() })
const open = async (path = '/', o: BrowserContextOptions = {}) => {
  const p = await (await b.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: 'dark', ...o })).newPage(); p.setDefaultTimeout(8000)
  p.on('pageerror', (e) => errors.push(e.message)); p.on('console', (m) => { if (['error', 'warning'].includes(m.type()) && !/40[19]|ERR_/.test(m.text())) errors.push(m.text()) })
  await p.goto(w.origin); await p.getByRole('link', { name: /Sign in/ }).click(); await p.getByRole('link', { name: 'Derek McTavish' }).click(); await p.locator('.app .main').waitFor(); await p.goto(w.origin + path); return p
}

test('every request stays open, and beside the current one is what the agent does and has done for it', async () => {
  const id = await start('What would it take to use one engine everywhere?\n!read a.c\n!read b.c\n!md Three parts still use the **old** one. The tokenizer goes first.'); await w.admin.idle(id)
  await w.admin.say(id, 'Move the tokenizer to the new engine, and keep the old one until both agree\n!write src/new.c one\\ntwo\n!md Both run side by side.'); await w.admin.idle(id); await tidy(id)
  const p = await open('/s/' + id), did = p.getByRole('region', { name: 'What it did' }), what = () => did.locator('.what').allInnerTexts(); await p.locator('.request').getByText('Move the tokenizer').waitFor()
  // What was asked is on the right in text of the usual size, the answer on the left.
  const asked = p.locator('.request').last(), box = (await asked.boundingBox())!, flow = (await p.locator('.flow').boundingBox())!; expect(Math.abs(box.x + box.width - flow.x - flow.width)).toBeLessThan(3); expect(box.x).toBeGreaterThan(flow.x + 60); expect(await asked.evaluate((e) => parseFloat(getComputedStyle(e).fontSize))).toBeLessThan(18); await p.screenshot({ path: img('home-chat') })
  // Past messages are never folded.
  expect(await p.locator('.request').allInnerTexts()).toEqual(['What would it take to use one engine everywhere?', 'Move the tokenizer to the new engine, and keep the old one until both agree']); expect(await p.locator('.md').getByText('Three parts still use the').count()).toBe(1); expect(await p.locator('.tool').getByText('a.c').count()).toBe(1)
  // The inventory is about the current request only.
  expect(await what()).toEqual(['Changed 1 file']); expect(await did.getByText('src/new.c').count()).toBe(1); expect(await did.locator('.doing').count()).toBe(0)
  await w.admin.say(id, `Fix those three, then switch the parser over\n!plan x Write the new tokenizer|x Compare both on the samples|> Fix the three expected results|Switch the parser over|Remove the comparison|Update the notes\n!read src/new.c\n!write src/new.c one\\nthree\n!run make test\n!run printf 'test:\\n\\t@echo 2 passed\\nbuild:\\n\\t@sleep 9\\n' > Makefile\n!run make test\n!plan x Write the new tokenizer|x Compare both on the samples|x Fix the three expected results|> Switch the parser over|Remove the comparison|Update the notes\n!md The old tokenizer treats the backslash as an escape, even in a raw string. That is the bug, so the new one is right.\n!run make build\n!md ${'A long answer goes on. '.repeat(20)}\\n\\n${'More of it.\\n\\n'.repeat(40)}`)
  for (let i = 0; i < 4; i++) await w.admin.ok('POST', `/api/approvals/${(await w.admin.ask(id, i + 1)).approvalId}`, { decision: 'allow' })
  await did.getByText('Building the code').waitFor(); await did.getByText('make build').waitFor()
  // The Makefile came from a command, which reports no files itself.
  await did.getByText('Changed 2 files').waitFor(); expect(await what()).toEqual(['Plan: 3 of 6 done', 'Changed 2 files', 'Ran the tests twice', 'Read 1 file']); await did.getByText('Makefile', { exact: true }).waitFor()
  await did.getByText('Failed first, then passed').waitFor(); await did.getByText('Switch the parser over').waitFor()
  await tidy(id); await p.reload(); await p.getByText('That is the bug').waitFor(); await did.getByText('Building the code').waitFor(); await sleep(300); await p.screenshot({ path: img('home-session') })
  const a = (await p.locator('.flow').boundingBox())!, c = (await did.boundingBox())!, m = (await p.locator('.main').boundingBox())!; expect(c.x).toBeGreaterThan(a.x + a.width); expect(c.y + c.height).toBeLessThanOrEqual(m.y + m.height)
  await p.emulateMedia({ colorScheme: 'light' }); await p.screenshot({ path: img('home-session-light') }); await p.emulateMedia({ colorScheme: 'dark' })
  // On a narrow page a bar says what it does now, and opens the rest.
  await p.setViewportSize({ width: 390, height: 844 }); const peek = p.getByRole('button', { name: /Show what it did/ }); await peek.waitFor(); expect(await did.count()).toBe(0); await p.screenshot({ path: img('home-session-phone') }); await peek.click(); const sheet = p.getByRole('dialog', { name: 'What it did' }); await sheet.getByText('Ran the tests twice').waitFor(); await p.screenshot({ path: img('home-did-phone') }); await p.keyboard.press('Escape'); await sheet.waitFor({ state: 'detached' })
  await p.setViewportSize({ width: 1440, height: 900 }); await w.admin.idle(id); await did.getByText('Built the code').waitFor(); expect(await did.locator('.doing').count()).toBe(0)
  // It stays in sight at the end of a long answer.
  await until('at the end', () => p.locator('.scroll').evaluate((e) => e.scrollTop > 300 && e.scrollHeight - e.scrollTop - e.clientHeight < 3)); const s = (await did.boundingBox())!; expect(s.y).toBeGreaterThan(40); expect(s.y).toBeLessThan(200); await p.screenshot({ path: img('home-session-end') })
  // Someone who reads an answer keeps it when the next request begins.
  await p.locator('.scroll').evaluate((e) => { e.scrollTop -= 400 }); await sleep(150); const at = () => p.getByText('More of it.').first().evaluate((e) => e.getBoundingClientRect().top), was = await at(); await w.admin.say(id, '!say next one'); await w.admin.idle(id); await p.locator('.request').nth(3).waitFor({ state: 'attached' }); expect(Math.abs(await at() - was)).toBeLessThan(3)
  expect(errors).toEqual([]); await p.context().close()
}, 90_000)

test('the home page answers what waits, shows what works and what has finished, and starts something new', async () => {
  const q = await apart('Renderer\n!md The GPU renderer is twice as fast but fails on your old laptop.\n!ask Which renderer should we keep?|Keep the GPU one|Keep both'), q2 = await apart('Arena\n!ask Which arena?|One|Two'), run = await apart('Is it safe to ship this?\n!md Yes, once the database is up to date.\n!run touch migrated'), busy = await apart('Split the importer into parts\n!md I look at what imports what first.\n!read a.c\n!read b.c\n!write src/import.c one\\ntwo\n!agent Find every caller\n!md The parser can go first.\n!run sleep 25'), bad = await apart('Hit the wall\n!limit')
  await w.admin.idle(bad); for (const x of [q, q2, run]) await w.admin.ask(x); await w.admin.ok('POST', `/api/approvals/${(await w.admin.ask(busy)).approvalId}`, { decision: 'allow' })
  const p = await open(), waits = p.getByRole('region', { name: 'Waits for you' }), works = p.getByRole('region', { name: 'Working' }), done = p.getByRole('region', { name: 'Finished' })
  await sleep(1500); await p.screenshot({ path: img('home-home') }); await waits.getByText('3 wait for you').waitFor(); await works.getByText('1 is working').waitFor(); await works.getByText('Waiting a moment').waitFor(); await waits.getByText('twice as fast').waitFor(); await done.getByText('1 file', { exact: false }).or(done.getByText('Answered')).first().waitFor(); expect(await done.getByText('Failed').count()).toBe(1)
  await p.screenshot({ path: img('home-home') }); await p.emulateMedia({ colorScheme: 'light' }); await p.screenshot({ path: img('home-home-light') }); await p.emulateMedia({ colorScheme: 'dark' }); await p.setViewportSize({ width: 390, height: 844 }); await p.screenshot({ path: img('home-home-phone') }); await p.setViewportSize({ width: 1440, height: 900 })
  await tidy(busy); const s = await open('/s/' + busy); await s.getByRole('region', { name: 'What it did' }).getByText('sleep 25').waitFor(); await s.getByText('Used 1 subagent', { exact: true }).waitFor(); await s.screenshot({ path: img('home-did') }); await s.context().close()
  await waits.getByRole('button', { name: 'Keep both' }).click(); await w.admin.idle(q); expect(await w.admin.text(q)).toContain('You chose Keep both.'); await waits.getByText('2 wait for you').waitFor()
  const own = waits.getByRole('article', { name: 'Arena' }); await own.getByRole('button', { name: 'Write an answer' }).click(); await own.getByLabel('Your answer').fill('Neither'); await p.keyboard.press('Enter'); await w.admin.idle(q2); expect(await w.admin.text(q2)).toContain('You chose Neither.')
  await waits.getByText('touch migrated').waitFor(); await waits.getByRole('button', { name: 'Allow once' }).click(); await w.admin.idle(run); await waits.getByText('Nothing waits for you').waitFor()
  await p.getByRole('combobox', { name: 'Message' }).fill('!say from home'); await p.getByRole('button', { name: 'Send' }).click(); await p.waitForURL(/\/s\//); await p.getByText('from home', { exact: true }).last().waitFor()
  // The logo leads back, also when the sidebar is hidden.
  await p.getByRole('link', { name: 'JibJarb' }).click(); await works.waitFor(); expect(new URL(p.url()).pathname).toBe('/'); await p.getByRole('button', { name: 'Hide sidebar' }).click(); await done.getByText('Arena').first().click(); await p.waitForURL(/\/s\//); await p.getByRole('link', { name: 'Home' }).click(); await works.waitFor()
  // Another user sees nothing of it.
  const { Client } = await import('./fixture.ts'), sam = await new Client(w.origin).login('sam'); expect((await sam.ok('GET', '/api/home')).glances).toEqual([]); expect(errors).toEqual([])
}, 60_000)
