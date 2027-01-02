// The home page, and a session as a document: one request with its steps beside it, finished ones folded above it.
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

test('finished requests fold to one line, open again with a click, and the current one has its steps beside it', async () => {
  const id = await start('What would it take to use one engine everywhere?\n!read a.c\n!read b.c\n!md Three parts still use the **old** one. The tokenizer goes first.'); await w.admin.idle(id)
  await w.admin.say(id, 'Move the tokenizer to the new engine, and keep the old one until both agree\n!write src/new.c one\\ntwo\n!md Both run side by side.'); await w.admin.idle(id)
  const p = await open('/s/' + id), past = p.locator('.past'), track = p.getByRole('region', { name: 'Steps' }); await p.locator('.request h2').getByText('Move the tokenizer').waitFor()
  expect(await past.allInnerTexts().then((l) => l.map((x) => x.split('\n').slice(0, 3)))).toEqual([['What would it take to use one engine everywhere?', 'Three parts still use the old one. The tokenizer goes first.', 'Read 2 files']])
  // Without a plan the steps are what was done so far.
  expect(await track.getByText('1 step', { exact: true }).count()).toBe(1); expect(await track.getByText('src/new.c').count()).toBeGreaterThan(0); expect(await track.getByText('1 file changed').count()).toBe(1); expect(await track.locator('.segs').count()).toBe(0)
  await past.click(); await p.locator('.tool').getByText('a.c').waitFor(); expect(await past.count()).toBe(0); await p.getByRole('button', { name: 'Fold' }).click(); await past.waitFor(); expect(await p.locator('.tool').getByText('a.c').count()).toBe(0)
  await w.admin.say(id, `Fix those three, then switch the parser over\n!plan x Write the new tokenizer|x Compare both on the samples|> Fix the three expected results|Switch the parser over|Remove the comparison|Update the notes\n!write src/new.c one\\nthree\n!sleep 1200\n!plan x Write the new tokenizer|x Compare both on the samples|x Fix the three expected results|> Switch the parser over|Remove the comparison|Update the notes\n!md The old tokenizer treats the backslash as an escape, even in a raw string. That is the bug, so the new one is right.\n!run printf 'raw_backslash  ok\\nempty_file     ok\\n'; sleep 2\n!sleep 7000\n!md ${'A long answer goes on. '.repeat(20)}\\n\\n${'More of it.\\n\\n'.repeat(40)}`)
  await w.admin.ok('POST', `/api/approvals/${(await w.admin.ask(id)).approvalId}`, { decision: 'allow' }); await p.getByText('Step 4 of 6').waitFor(); await tidy(id); await p.reload(); await p.getByText('That is the bug').waitFor(); expect(await past.count()).toBe(2); expect(await track.locator('li').evaluateAll((l) => l.map((e) => e.className))).toEqual(['done', 'done', 'done', 'active', 'pending', 'pending']); expect(await track.locator('li').nth(2).innerText()).toMatch(/1s|2s/)
  await p.screenshot({ path: img('home-session') }); const a = (await p.locator('.request h2').last().boundingBox())!, c = (await track.boundingBox())!; expect(c.x).toBeGreaterThan(a.x + 500); expect(Math.abs(c.y - a.y)).toBeLessThan(40)
  await track.getByText('raw_backslash').waitFor(); await p.screenshot({ path: img('home-session') }); await p.emulateMedia({ colorScheme: 'light' }); await p.screenshot({ path: img('home-session-light') }); await p.emulateMedia({ colorScheme: 'dark' })
  // On a narrow page a button opens the same steps.
  await p.setViewportSize({ width: 390, height: 844 }); const peek = p.getByRole('button', { name: /Show the steps/ }); await peek.waitFor(); expect(await track.count()).toBe(0); await p.screenshot({ path: img('home-session-phone') }); await peek.click(); const sheet = p.getByRole('dialog', { name: 'Steps' }); await sheet.getByText('Switch the parser over').waitFor(); await p.screenshot({ path: img('home-steps-phone') }); await p.keyboard.press('Escape'); await sheet.waitFor({ state: 'detached' })
  await p.setViewportSize({ width: 1440, height: 900 }); await w.admin.idle(id); await p.getByText('3 of 6 steps done').waitFor()
  // The card stays in sight at the end of a long answer.
  await until('at the end', () => p.locator('.scroll').evaluate((e) => e.scrollTop > 300 && e.scrollHeight - e.scrollTop - e.clientHeight < 3)); const s = (await track.boundingBox())!; expect(s.y).toBeGreaterThan(40); expect(s.y).toBeLessThan(200); await p.screenshot({ path: img('home-session-end') })
  // Someone who reads an answer keeps it when the next request begins.
  await p.locator('.scroll').evaluate((e) => { e.scrollTop -= 400 }); await sleep(150); await w.admin.say(id, '!say next one'); await w.admin.idle(id); await p.getByRole('button', { name: 'Fold' }).waitFor({ state: 'attached' }); expect(await past.count()).toBe(2)
  expect(errors).toEqual([]); await p.context().close()
}, 60_000)

test('the home page answers what waits, shows what works and what has finished, and starts something new', async () => {
  const q = await apart('Renderer\n!md The GPU renderer is twice as fast but fails on your old laptop.\n!ask Which renderer should we keep?|Keep the GPU one|Keep both'), q2 = await apart('Arena\n!ask Which arena?|One|Two'), run = await apart('Is it safe to ship this?\n!md Yes, once the database is up to date.\n!run touch migrated'), busy = await apart('Split the importer into parts\n!md I look at what imports what first.\n!read a.c\n!read b.c\n!write src/import.c one\\ntwo\n!agent Find every caller\n!md The parser can go first.\n!run sleep 25'), bad = await apart('Hit the wall\n!limit')
  await w.admin.idle(bad); for (const x of [q, q2, run]) await w.admin.ask(x); await w.admin.ok('POST', `/api/approvals/${(await w.admin.ask(busy)).approvalId}`, { decision: 'allow' })
  const p = await open(), waits = p.getByRole('region', { name: 'Waits for you' }), works = p.getByRole('region', { name: 'Working' }), done = p.getByRole('region', { name: 'Finished' })
  await sleep(1500); await p.screenshot({ path: img('home-home') }); await waits.getByText('3 wait for you').waitFor(); await works.getByText('1 is working').waitFor(); await works.getByText('Running sleep 25').waitFor(); await waits.getByText('twice as fast').waitFor(); await done.getByText('1 file', { exact: false }).or(done.getByText('Answered')).first().waitFor(); expect(await done.getByText('Failed').count()).toBe(1)
  await p.screenshot({ path: img('home-home') }); await p.emulateMedia({ colorScheme: 'light' }); await p.screenshot({ path: img('home-home-light') }); await p.emulateMedia({ colorScheme: 'dark' }); await p.setViewportSize({ width: 390, height: 844 }); await p.screenshot({ path: img('home-home-phone') }); await p.setViewportSize({ width: 1440, height: 900 })
  await tidy(busy); const s = await open('/s/' + busy); await s.getByRole('region', { name: 'Steps' }).getByText('sleep 25').waitFor(); await s.getByText('5 steps').or(s.getByText('4 steps')).waitFor(); await s.screenshot({ path: img('home-steps') }); await s.context().close()
  await waits.getByRole('button', { name: 'Keep both' }).click(); await w.admin.idle(q); expect(await w.admin.text(q)).toContain('You chose Keep both.'); await waits.getByText('2 wait for you').waitFor()
  const own = waits.getByRole('article', { name: 'Arena' }); await own.getByRole('button', { name: 'Write an answer' }).click(); await own.getByLabel('Your answer').fill('Neither'); await p.keyboard.press('Enter'); await w.admin.idle(q2); expect(await w.admin.text(q2)).toContain('You chose Neither.')
  await waits.getByText('touch migrated').waitFor(); await waits.getByRole('button', { name: 'Allow once' }).click(); await w.admin.idle(run); await waits.getByText('Nothing waits for you').waitFor()
  await p.getByRole('combobox', { name: 'Message' }).fill('!say from home'); await p.getByRole('button', { name: 'Send' }).click(); await p.waitForURL(/\/s\//); await p.getByText('from home', { exact: true }).last().waitFor()
  // The logo leads back, also when the sidebar is hidden.
  await p.getByRole('link', { name: 'JibJarb' }).click(); await works.waitFor(); expect(new URL(p.url()).pathname).toBe('/'); await p.getByRole('button', { name: 'Hide sidebar' }).click(); await done.getByText('Arena').first().click(); await p.waitForURL(/\/s\//); await p.getByRole('link', { name: 'Home' }).click(); await works.waitFor()
  // Another user sees nothing of it.
  const { Client } = await import('./fixture.ts'), sam = await new Client(w.origin).login('sam'); expect((await sam.ok('GET', '/api/home')).glances).toEqual([]); expect(errors).toEqual([])
}, 60_000)
