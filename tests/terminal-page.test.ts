// The terminal in the browser, on a desktop and on a phone.
import { afterAll, beforeAll, expect, test } from 'vitest'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { chromium, type Browser, type Page } from 'playwright'
import { sleep, until, world, type World } from './fixture.ts'
const shots = join(import.meta.dirname, '../test-results'), errors: string[] = []
let w: World, b: Browser, id = ''
beforeAll(async () => { mkdirSync(shots, { recursive: true }); w = await world({ machines: ['snotrock'] }); b = await chromium.launch(); id = w.machines.snotrock!.id; writeFileSync(join(w.machines.snotrock!.dir, '.bash_profile'), "PS1='$ '\n") }, 60_000)
afterAll(async () => { await b?.close(); await w?.close() })

test('in the browser', async () => {
  const go = async (phone: boolean) => {
    const p = await (await b.newContext({ viewport: phone ? { width: 390, height: 844 } : { width: 1280, height: 800 }, colorScheme: phone ? 'light' : 'dark', hasTouch: phone, isMobile: phone, reducedMotion: 'reduce', permissions: ['clipboard-read', 'clipboard-write'] })).newPage(); p.setDefaultTimeout(8000); p.on('pageerror', (e) => errors.push(e.message)); p.on('console', (m) => { if (m.type() === 'error' && !/status of 401/.test(m.text()) /* before signing in */) errors.push(m.text()) })
    await p.goto(w.origin); await p.getByRole('link', { name: /Sign in/ }).click(); await p.getByRole('link', { name: 'Derek McTavish' }).click(); await p.getByRole('link', { name: 'New session' }).or(p.getByRole('button', { name: 'Open sessions' })).first().waitFor(); return p
  }
  const text = (p: Page) => p.locator('.xterm-rows').innerText().then((t) => t.replaceAll('\u00a0', ' ')), shows = (p: Page, s: string) => until(s, async () => (await text(p)).includes(s))
  const p = await go(false); await p.getByRole('button', { name: /^Machines/ }).click(); await sleep(150); await p.screenshot({ path: join(shots, '160-machines.png') }); await p.getByRole('button', { name: 'Terminal' }).click(); await p.waitForURL(`**/m/${id}/terminal`); await shows(p, '$')
  // It has the focus, and the shell's own shortcuts work: Ctrl+E and Ctrl+K edit the line instead of opening something here.
  await p.keyboard.type('echo one two'); await p.keyboard.press('Control+a'); await p.keyboard.press('Control+e'); await p.keyboard.press('Control+w'); await p.keyboard.type('three; printf "\\e[31mred \\e[32mgreen \\e[34mblue\\e[0m\\n"'); await p.keyboard.press('Enter'); await shows(p, 'one three'); await p.keyboard.type('junk'); await p.keyboard.press('Control+a'); await p.keyboard.press('Control+k'); await p.keyboard.press('Escape'); await p.keyboard.press('Control+c'); expect(await p.getByRole('dialog').count()).toBe(0)
  await p.keyboard.type('ls --color=always -la'); await p.keyboard.press('Enter'); await shows(p, 'outboard'); await sleep(200); await p.screenshot({ path: join(shots, '161-terminal.png') })
  // It follows the size of the window.
  const cols = async () => { await p.keyboard.type('clear; stty size'); await p.keyboard.press('Enter'); await sleep(400); return Number((await text(p)).match(/^\d+ (\d+)/m)?.[1]) }, wide = await cols(); await p.setViewportSize({ width: 900, height: 600 }); await sleep(400); const narrow = await cols(); expect(narrow).toBeLessThan(wide); expect(narrow).toBeGreaterThan(40)
  // Shift twice still leads out, and the terminal gets the focus back.
  await p.keyboard.press('Shift'); await p.keyboard.press('Shift'); await p.getByRole('dialog').waitFor(); await p.keyboard.press('Escape'); await p.getByRole('dialog').waitFor({ state: 'detached' }); await until('focus is back', () => p.evaluate(() => !!document.activeElement?.closest('.xterm')), 2000); await p.keyboard.type('echo back-$((40+2))'); await p.keyboard.press('Enter'); await shows(p, 'back-42')
  // Leaving and coming back. Programs' old questions are not answered again.
  await p.keyboard.type("clear; printf '\\e[6n'; sleep .3; read -t .2 -n 99 x; echo came-$((1+1))"); await p.keyboard.press('Enter'); await shows(p, 'came-2'); await p.goto(w.origin + '/new'); await p.goto(`${w.origin}/m/${id}/terminal`); await shows(p, 'came-2'); await sleep(300); expect((await text(p)).trimEnd().endsWith('$')).toBe(true)
  // A program that takes the whole screen is there again too.
  await p.keyboard.type('less .bash_profile'); await p.keyboard.press('Enter'); await shows(p, '(END)'); await p.reload(); await shows(p, 'PS1='); await shows(p, '(END)'); await p.keyboard.type('q')
  // The phone takes it over.
  const q = await go(true); await q.goto(`${w.origin}/m/${id}/terminal`); await p.getByText('opened in another window').waitFor(); await shows(q, '$'); await q.keyboard.type('echo phone; sleep 99'); await q.keyboard.press('Enter'); await q.getByRole('button', { name: 'Ctrl' }).tap(); await q.keyboard.type('c'); await q.getByRole('button', { name: 'Up', exact: true }).tap(); await until('earlier command', async () => (await text(q)).match(/sleep 99/g)?.length === 2); await sleep(200); await q.screenshot({ path: join(shots, '162-terminal-phone.png') }); expect(await q.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  await p.screenshot({ path: join(shots, '163-terminal-taken.png') }); await p.getByRole('button', { name: 'Use it here' }).click(); await q.getByText('opened in another window').waitFor(); await q.context().close()
  // The daemon restarts and says so. After a crash the page finds out by itself.
  const m = w.machines.snotrock!, ended = p.getByText('The terminal has ended'), fresh = p.getByRole('button', { name: 'New terminal' }); await p.keyboard.press('Control+c'); m.proc!.kill('SIGTERM'); await ended.waitFor(); await until('stopped', () => m.proc!.exitCode !== null); await fresh.click(); await p.getByText(/snotrock is offline/).waitFor(); await w.run('snotrock'); await p.getByRole('button', { name: 'End terminal' }).waitFor(); await p.keyboard.type('echo up-$((6*6))'); await p.keyboard.press('Enter'); await shows(p, 'up-36')
  m.proc!.kill('SIGKILL'); await p.getByText(/snotrock is offline/).waitFor(); await w.run('snotrock'); await shows(p, 'This is a new one.')
  await p.getByRole('button', { name: 'End terminal' }).click(); await p.getByRole('button', { name: /^Confirm/ }).click(); await p.getByText('The terminal has ended').waitFor(); await p.screenshot({ path: join(shots, '164-terminal-ended.png') }); expect(await p.getByText(/with code/).count()).toBe(0); await p.getByRole('button', { name: 'New terminal' }).click(); await p.getByRole('button', { name: 'End terminal' }).waitFor(); await p.keyboard.type('echo new-$((6*7))'); await p.keyboard.press('Enter'); await shows(p, 'new-42')
  expect(errors).toEqual([]); await p.context().close()
}, 70_000)
