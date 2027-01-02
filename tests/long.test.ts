// Long sessions: the end first, the rest while scrolling up, nothing lost, repeated or moved.
import { afterAll, beforeAll, expect, test } from 'vitest'
import { randomUUID } from 'node:crypto'
import { chromium, type Browser } from 'playwright'
import { Client, sleep, until, world, type World } from './fixture.ts'
let w: World, b: Browser, id = ''
const TURNS = 120, errors: string[] = []
beforeAll(async () => {
  w = await world({ machines: ['snotrock'] }); b = await chromium.launch(); id = await w.admin.start(await w.target('snotrock'), 'Message 0'); await w.admin.idle(id)
  const run = (await w.hub.db.rows('select id from runs where thread_id=$1', [id]))[0]!.id, last = (await w.admin.events(id)).at(-1)!.seq
  const ev = Array.from({ length: TURNS }, (_, n) => [{ type: 'user_message', text: `Message ${n + 1}` }, ...Array.from({ length: 20 }, (_, i) => ({ type: 'text', item: `a${n}-${i}`, delta: `Answer ${n + 1}.${i}` })), { type: 'run_finished', status: 'completed' }]).flat().map((body, i) => ({ id: randomUUID(), seq: last + 1 + i, body }))
  await w.hub.db.rows(`insert into events(thread_id,seq,id,run_id,at,body) select $1, (x->>'seq')::int, x->>'id', $3, now(), x->'body' from jsonb_array_elements($2::jsonb) x`, [id, JSON.stringify(ev), run]); await w.hub.db.rows('update threads set seq=$2 where id=$1', [id, last + ev.length])
}, 120_000)
afterAll(async () => { await b?.close(); await w?.close() })

test('the hub gives the recent part, then the parts before it, without gaps', async () => {
  const s = w.admin.socket(); await s.open(); s.ws.send(JSON.stringify({ t: 'subscribe', threadId: id, after: 0, recent: true })); const end = await until('caught up', () => s.msgs.find((m) => m.t === 'events' && m.caughtUp)) as any; expect(end.more).toBe(true)
  let all = s.events().map((e) => e.seq), more = true, rounds = 0; expect(all.length).toBeLessThan(1000); expect(s.events()[0]!.body.type).toBe('user_message'); s.ws.close()
  while (more) { const r = await w.admin.ok('GET', `/api/threads/${id}/events?before=${all[0]}`); all = [...r.events.map((e: any) => e.seq), ...all]; more = r.more; expect(++rounds).toBeLessThan(20) }
  expect(all).toEqual(Array.from({ length: all.length }, (_, i) => i + 1)); expect(all.at(-1)).toBe((await w.admin.thread(id)).seq)
  const sam = await new Client(w.origin).login('sam'); expect((await sam.req('GET', `/api/threads/${id}/events?before=50`)).status).toBe(404)
  const o = w.admin.socket(); await o.open(); o.sub(id); await until('all', () => o.msgs.find((m) => m.t === 'events' && m.caughtUp)); expect(o.events()).toHaveLength(all.length); o.ws.close() // a page from before the update still gets everything
  const js = (await (await fetch(w.origin)).text()).match(/\/assets\/[^"]+\.js/)![0]; expect((await fetch(w.origin + js, { headers: { 'accept-encoding': 'gzip' } })).headers.get('content-encoding')).toBe('gzip'); expect((await fetch(w.origin + '/download/sessions.mjs', { headers: { 'accept-encoding': 'gzip' } })).headers.get('content-encoding')).toBeNull()
})

test('reading back through all of it in the browser', async () => {
  const p = await (await b.newContext({ viewport: { width: 1000, height: 700 }, reducedMotion: 'reduce' })).newPage(); p.setDefaultTimeout(6000); p.on('pageerror', (e) => errors.push(e.message))
  await p.goto(w.origin); await p.getByRole('link', { name: /Sign in/ }).click(); await p.getByRole('link', { name: 'Derek McTavish' }).click(); await p.getByRole('link', { name: 'New session' }).first().waitFor(); await p.goto(`${w.origin}/s/${id}`); await p.getByText(`Answer ${TURNS}.19`, { exact: true }).waitFor(); await sleep(400)
  const users = () => p.locator('.request').allTextContents(), box = p.locator('.scroll'), atEnd = () => box.evaluate((e) => e.scrollHeight - e.scrollTop - e.clientHeight < 2); expect((await users()).length).toBeLessThan(20); expect(await atEnd()).toBe(true)
  // What the reader looks at stays where it is while older turns are added above.
  const moved = await box.evaluate(async (e) => { let worst = 0; for (let i = 0; i < 1500 && !(e.querySelector('.request')?.textContent === 'Message 0' && e.scrollTop < 5); i++) {
    e.scrollTop -= 250; const top = e.getBoundingClientRect().top, seen = [...e.querySelectorAll<HTMLElement>('.user')].find((u) => u.getBoundingClientRect().bottom > top); await new Promise((r) => requestAnimationFrame(r)); const y = seen?.getBoundingClientRect().top; await new Promise((r) => setTimeout(r, 25)); if (seen && y !== undefined) worst = Math.max(worst, Math.abs(seen.getBoundingClientRect().top - y)) } return worst })
  expect(await users()).toEqual(Array.from({ length: TURNS + 1 }, (_, n) => `Message ${n}`)); expect(moved).toBeLessThan(5); expect(await p.getByRole('button', { name: 'Show earlier turns' }).count()).toBe(0)
  // A new message arrives while reading further up: the page stays. Then back to the end.
  await box.evaluate((e) => { e.scrollTop = 3000 }); await sleep(150); const y = await box.evaluate((e) => e.scrollTop); await w.admin.say(id, '!say brand new'); await w.admin.idle(id); await sleep(200); expect(Math.abs(await box.evaluate((e) => e.scrollTop) - y)).toBeLessThan(5)
  await p.getByRole('button', { name: 'Jump to latest' }).click(); await p.locator('.md').getByText('brand new').waitFor(); await until('at the end', atEnd); expect((await users()).at(-1)).toBe('!say brand new'); expect(errors).toEqual([])
}, 180_000)

test('resting on a session fetches it, and pressing opens it before the button is released', async () => {
  const other = await w.admin.start(await w.target('snotrock'), 'Another one'); await w.admin.idle(other)
  const p = await (await b.newContext({ viewport: { width: 1000, height: 700 } })).newPage(); p.setDefaultTimeout(6000); p.on('pageerror', (e) => errors.push(e.message))
  await p.goto(w.origin); await p.getByRole('link', { name: /Sign in/ }).click(); await p.getByRole('link', { name: 'Derek McTavish' }).click(); const fetched = p.waitForResponse((r) => r.url().includes(`/api/threads/${id}/events`)) // by resting on it, or ahead of time if this machine is slow
  await p.goto(w.origin + '/new'); const item = p.locator(`aside a[href="/s/${id}"]`); await item.waitFor()
  const length = await p.evaluate(() => history.length); await item.hover(); await fetched
  await p.mouse.down(); await p.waitForURL('**/s/' + id); await p.locator('.md').last().waitFor(); await p.mouse.up(); await sleep(100); expect(await p.evaluate(() => history.length)).toBe(length + 1); expect(await p.locator('.request').allTextContents()).toContain('!say brand new')
  // What happens after that still arrives, and the keyboard works as before.
  await w.admin.say(id, '!say after the fetch'); await p.locator('.md').getByText('after the fetch').waitFor()
  await p.locator(`aside a[href="/s/${other}"]`).focus(); await p.keyboard.press('Enter'); await p.waitForURL('**/s/' + other); await p.locator('.request').getByText('Another one').waitFor(); await p.goBack(); await p.waitForURL('**/s/' + id); expect(errors).toEqual([])
}, 30_000)

test('one very long turn: only its end is drawn at first, and all of it is there when scrolling up', async () => {
  const one = await w.admin.start(await w.target('snotrock'), 'Long work'); await w.admin.idle(one); const run = (await w.hub.db.rows('select id from runs where thread_id=$1', [one]))[0]!.id, last = (await w.admin.events(one)).at(-1)!.seq, N = 200
  const ev = [{ type: 'user_message', text: 'Do all of it' }, ...Array.from({ length: N }, (_, i) => [{ type: 'text', item: 'p' + i, delta: `Step ${i}. ${'More about it. '.repeat(12)}` }, { type: 'tool_started', item: 't' + i, name: 'Bash', summary: 'make ' + i }, { type: 'tool_finished', item: 't' + i, status: 'completed', exitCode: 0, output: 'fine' }]).flat(), { type: 'run_finished', status: 'completed' }].map((body, i) => ({ id: randomUUID(), seq: last + 1 + i, body }))
  await w.hub.db.rows(`insert into events(thread_id,seq,id,run_id,at,body) select $1, (x->>'seq')::int, x->>'id', $3, now(), x->'body' from jsonb_array_elements($2::jsonb) x`, [one, JSON.stringify(ev), run]); await w.hub.db.rows('update threads set seq=$2 where id=$1', [one, last + ev.length])
  const p = await (await b.newContext({ viewport: { width: 1000, height: 700 }, reducedMotion: 'reduce' })).newPage(); p.setDefaultTimeout(6000); p.on('pageerror', (e) => errors.push(e.message)); await p.goto(w.origin); await p.getByRole('link', { name: /Sign in/ }).click(); await p.getByRole('link', { name: 'Derek McTavish' }).click(); await p.getByRole('link', { name: 'New session' }).first().waitFor(); await p.goto(`${w.origin}/s/${one}`)
  const steps = () => p.locator('.turn .md').allTextContents().then((l) => l.flatMap((x) => x.match(/^Step (\d+)/)?.[1] ?? []).map(Number)); await p.getByText(`Step ${N - 1}.`).waitFor(); await sleep(400)
  const box = p.locator('.scroll'), first = await steps(); expect(first.length).toBeLessThan(60); expect(first.at(-1)).toBe(N - 1); expect(await p.locator('.request').getByText('Do all of it').count()).toBe(0); expect(await box.evaluate((e) => e.scrollHeight - e.scrollTop - e.clientHeight < 2)).toBe(true)
  const moved = await box.evaluate(async (e) => { let worst = 0; for (let i = 0; i < 1500 && !(e.querySelector('.user') && e.scrollTop < 5 && [...e.querySelectorAll('.user')].some((u) => u.textContent!.includes('Long work'))); i++) {
    e.scrollTop -= 250; const top = e.getBoundingClientRect().top, seen = [...e.querySelectorAll<HTMLElement>('.md')].find((u) => u.getBoundingClientRect().top > top); await new Promise((r) => requestAnimationFrame(r)); const y = seen?.getBoundingClientRect().top; await new Promise((r) => setTimeout(r, 25)); if (seen && y !== undefined) worst = Math.max(worst, Math.abs(seen.getBoundingClientRect().top - y)) } return worst })
  expect(await steps()).toEqual(Array.from({ length: N }, (_, i) => i)); expect(await p.locator('.request').getByText('Do all of it').count()).toBe(1); expect(moved).toBeLessThan(5); expect(errors).toEqual([])
}, 120_000)

test('the message that is being answered stays in sight, and one click goes to it', async () => {
  const one = (await w.hub.db.rows(`select id from threads where title='Long work'`))[0]!.id, p = await (await b.newContext({ viewport: { width: 1000, height: 700 } })).newPage(); p.setDefaultTimeout(6000); p.on('pageerror', (e) => errors.push(e.message))
  await p.goto(w.origin); await p.getByRole('link', { name: /Sign in/ }).click(); await p.getByRole('link', { name: 'Derek McTavish' }).click(); await p.getByRole('link', { name: 'New session' }).first().waitFor(); await p.goto(`${w.origin}/s/${one}`); await p.getByText('Step 199.').waitFor()
  const bar = p.locator('.about'), bubble = p.locator('.request').getByText('Do all of it'), off = () => bubble.evaluate((e) => e.closest('.request')!.getBoundingClientRect().top - e.closest('.scroll')!.getBoundingClientRect().top), shot = (n: string) => p.screenshot({ path: `test-results/${n}.png` })
  await bar.getByText('Do all of it').waitFor(); expect(await bubble.count()).toBe(0); await shot('200-asked'); await bar.click(); await bubble.waitFor(); await sleep(500); expect(Math.abs(await off() - 14)).toBeLessThan(3); expect(await bar.count()).toBe(0); await shot('201-asked-there')
  await p.getByRole('button', { name: 'Jump to latest' }).click(); await bar.waitFor()
  // The same from the keyboard, and with the arrow.
  await p.keyboard.press('Alt+Enter'); await p.getByText('Go to your message').click(); await bar.waitFor({ state: 'detached' }); expect(Math.abs(await off() - 14)).toBeLessThan(3)
  await p.reload(); await p.getByText('Step 199.').waitFor(); await bar.waitFor(); await p.locator('.scroll').evaluate((e) => { e.scrollTop -= 300 }); await p.getByRole('button', { name: 'Previous message' }).click(); await bubble.waitFor(); await sleep(300); expect(Math.abs(await off() - 14)).toBeLessThan(3)
  // A short answer leaves the message in view, so nothing is repeated. On a phone it works the same.
  await w.admin.say(one, '!say short'); await w.admin.idle(one); await p.getByRole('button', { name: 'Jump to latest' }).click(); await p.locator('.request').getByText('!say short').waitFor(); await sleep(200); expect(await bar.count()).toBe(0)
  await p.setViewportSize({ width: 390, height: 780 }); await p.locator('.scroll').evaluate((e) => { e.scrollTop -= 1500 }); await bar.getByText('Do all of it').waitFor(); await shot('202-asked-phone'); expect(errors).toEqual([])
}, 40_000)

test('a message leaves the box at once, and comes back if it could not be sent', async () => {
  const one = await w.admin.start(await w.target('snotrock'), 'Sending'); await w.admin.idle(one)
  const p = await b.newPage(); p.setDefaultTimeout(6000); await p.goto(w.origin); await p.getByRole('link', { name: /Sign in/ }).click(); await p.getByRole('link', { name: 'Derek McTavish' }).click(); await p.getByRole('link', { name: 'New session' }).first().waitFor(); await p.goto(`${w.origin}/s/${one}`); await p.getByText('Heard: Sending').waitFor()
  const box = p.getByRole('combobox', { name: 'Message' }), draft = () => p.evaluate((id) => localStorage.getItem('sessions:draft:' + id), one); let fail = true, go = () => {}
  await p.route('**/messages', async (r) => { await new Promise<void>((ok) => { go = ok }); if (fail) await r.abort(); else await r.continue() })
  await box.fill('!say keep me'); await p.keyboard.press('Control+Enter'); await sleep(150); expect(await box.inputValue()).toBe(''); expect(await draft()).toBe('!say keep me') // still saved, should the page be closed now
  await box.pressSequentially('and more'); go(); await p.getByText('The hub cannot be reached').waitFor(); expect(await box.inputValue()).toBe('!say keep me\n\nand more')
  await box.fill('!say again'); fail = false; await p.keyboard.press('Control+Enter'); await sleep(150); go(); await p.locator('.md').getByText('again', { exact: true }).waitFor(); expect(await box.inputValue()).toBe(''); expect(await draft()).toBe(null)
}, 30_000)
