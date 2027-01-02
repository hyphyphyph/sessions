// The sidebar: one project open, the others as a line each with the session that matters most, and what is left when it is hidden.
import { afterAll, beforeAll, expect, test } from 'vitest'
import { chromium, type Browser } from 'playwright'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { makeRepo, sleep, until, world, type World } from './fixture.ts'
let w: World, b: Browser
const errors: string[] = [], shots = join(import.meta.dirname, '../test-results')
beforeAll(async () => { w = await world({ machines: ['snotrock'] }); b = await chromium.launch(); mkdirSync(shots, { recursive: true }) }, 60_000)
afterAll(async () => { await b?.close(); await w?.close() })

test('projects open and close, and say what goes on in them', async () => {
  const S = w.machines.snotrock!, start = async (end: string, text: string) => {
    const id = await until(end, async () => (await w.admin.state()).machines[0].inventory.checkouts.find((c: any) => c.path.endsWith('/' + end))?.id as string); return w.admin.start({ machineId: S.id, checkoutId: id, profileId: 'personal' }, text)
  }
  for (const n of ['piton', 'piton-rs', 'lineage', 'olo']) makeRepo(join(S.dir, n)); await w.admin.ok('POST', `/api/machines/${S.id}/projects/scan`, {})
  const olo = await start('olo', 'Are we sure that it is safe to ship?'), lineage = await start('lineage', 'What is left for you to wrap up?'), port = await start('piton-rs', 'So where are we at with the port?'), old = await start('piton', 'Which renderer should we keep?'); for (const id of [olo, lineage, port, old]) await w.admin.idle(id)
  const rak = await start('piton', '# Build RakYak in the new engine\n!sleep 60000')
  for (const phone of [false, true]) {
    const p = await (await b.newContext({ viewport: phone ? { width: 390, height: 844 } : { width: 1280, height: 800 }, colorScheme: phone ? 'light' : 'dark', hasTouch: phone, isMobile: phone, reducedMotion: 'reduce' })).newPage(); p.setDefaultTimeout(6000); p.on('pageerror', (e) => errors.push(e.message))
    await p.goto(w.origin); await p.getByRole('link', { name: /Sign in/ }).click(); await p.getByRole('link', { name: 'Derek McTavish' }).click(); await p.locator('.app .main').waitFor(); await p.goto(`${w.origin}/s/${rak}`)
    const side = p.locator('aside'), group = (name: string) => side.getByRole('group', { name, exact: true }), items = (name: string) => group(name).locator('.item'), shot = async (n: string) => { await sleep(150); await p.screenshot({ path: join(shots, `180-sidebar-${n}${phone ? '-phone' : ''}.png`) }) }, menu = async () => { if (phone) await p.getByRole('button', { name: 'Open sessions' }).tap() }
    await p.getByText('Heard:').first().waitFor().catch(() => {}); await menu()
    // Only the project one is in is open. A heading is shown without its sign.
    await items('piton').filter({ hasText: /^Build RakYak/ }).getByText('snotrock').waitFor(); expect(await items('piton').count()).toBe(2); await group('piton-rs').getByText('So where are we at with the port?').waitFor(); for (const n of ['piton-rs', 'lineage', 'olo']) expect(await items(n).count()).toBe(0)
    await shot('one'); expect(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    // Opened by hand it stays open, also after a reload, until it is closed.
    await group('olo').getByRole('button', { name: 'Show the sessions of olo' }).click(); await items('olo').waitFor(); await p.reload(); await menu(); await items('olo').waitFor(); await items('piton').first().waitFor(); await shot('two'); await group('olo').getByRole('button', { name: 'olo', exact: true }).click(); await items('olo').waitFor({ state: 'detached' })
    // The current one can be closed too, and the line of a closed one leads to its session.
    await group('piton').getByRole('button', { name: 'piton', exact: true }).click(); await items('piton').first().waitFor({ state: 'detached' }); if (!phone) await p.mouse.move(800, 400); await group('piton').getByText('+1').waitFor(); await group('piton').getByRole('link', { name: /^piton/ }).click(); if (phone) await menu(); await items('piton').first().waitFor()
    await group('lineage').getByRole('link', { name: /^lineage/ }).click(); await p.waitForURL('**/s/' + lineage); await menu(); await items('lineage').waitFor(); await items('piton').first().waitFor({ state: 'detached' }); await group('piton').getByText('Build RakYak in the new engine').waitFor() // it works, so it comes before newer ones
    // One that needs an answer opens its project, wherever one is.
    await w.admin.say(port, '!ask Which allocator?|Arena|System heap'); await items('piton-rs').getByText('Needs your answer').waitFor(); await shot('needs')
    if (!phone) {
      await p.getByRole('button', { name: 'Hide sidebar' }).click(); const strip = p.getByRole('navigation', { name: 'Projects' }); await strip.getByRole('link', { name: 'piton-rs' }).locator('.dot.wait').waitFor(); await strip.getByRole('link', { name: 'piton', exact: true }).locator('.dot.on').waitFor(); expect(await side.isVisible()).toBe(false); await shot('hidden')
      await strip.getByRole('link', { name: 'piton', exact: true }).click(); await p.waitForURL('**/s/' + rak); await p.reload(); await strip.waitFor(); await strip.getByRole('link', { name: 'Schedules' }).click(); await p.waitForURL('**/schedules'); await strip.getByRole('button', { name: 'Show sidebar' }).click(); await items('piton').first().waitFor(); expect(await strip.count()).toBe(0)
    }
    const s = (await w.admin.events(port)).findLast((e) => e.body.type === 'approval_requested')!.body as any; await w.admin.ok('POST', `/api/approvals/${s.approvalId}`, { decision: 'deny', message: 'Later' }); await w.admin.idle(port); await p.context().close()
  }
  expect(errors).toEqual([]); await w.admin.ok('POST', `/api/threads/${rak}/stop`, {})
}, 90_000)
