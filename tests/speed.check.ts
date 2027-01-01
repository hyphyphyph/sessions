// Not part of the test suite: how fast the app feels with long sessions, in a browser slowed down four times.
// Usage: pnpm check:speed. Prints milliseconds; "work" is how long the page was busy.
import { randomUUID } from 'node:crypto'
import { chromium } from 'playwright'
import type { EventBody, ThreadEvent } from '../packages/protocol/index.ts'
import { sleep, until, world } from './fixture.ts'

const MD = (n: number) => `Here is what I found in **part ${n}**. The function \`channel_close\` frees the channel too early, see [the docs](https://example.com/${n}).\n\n- First, the lock is taken in \`src/channel.c\`\n- Then the peer is told\n\n\`\`\`ts\n${Array.from({ length: 14 }, (_, i) => `export const value${i} = await compute(${n}, { retries: ${i}, label: 'part' }) // step ${i}`).join('\n')}\n\`\`\`\n\n| Case | Before | After |\n| --- | --- | --- |\n| open | ${n} | ${n + 1} |\n| closed | 2 | 3 |\n`
const diff = (n: number) => `@@ -1,20 +1,24 @@\n` + Array.from({ length: 40 }, (_, i) => `${i % 5 === 0 ? '+' : i % 7 === 0 ? '-' : ' '}  const line${i} = update(${n}, ${i})`).join('\n')
/** One turn of an agent that works for a while. */
function turn(n: number, tools: number, end = true): EventBody[] {
  const out: EventBody[] = [{ type: 'user_message', text: `Question ${n}: fix the channel and check part ${n}` }, { type: 'run_started', nativeId: 'x', model: 'sim-small' }]
  for (let i = 0; i < tools; i++) {
    const item = randomUUID(), edit = i % 6 === 5
    if (i % 5 === 0) for (const d of MD(n * 100 + i).match(/[\s\S]{1,120}/g)!) out.push({ type: 'text', item: 't' + i, delta: d })
    out.push({ type: 'tool_started', item, name: edit ? 'Edit' : i % 3 ? 'Bash' : 'Read', summary: edit ? `src/part${i}.ts` : `grep -rn "value${i}" src | head -${i}` })
    out.push({ type: 'tool_finished', item, status: 'completed', exitCode: 0, output: `src/file${i}.ts:12: const value = ${i}\n`.repeat(60), files: edit ? [{ path: `src/part${i}.ts`, diff: diff(i), additions: 8, deletions: 4 }] : undefined } as EventBody)
  }
  out.push({ type: 'text', item: 'last', delta: MD(n) + `\nFinished ${n}.` })
  if (end) out.push({ type: 'run_finished', status: 'completed', durationMs: 90_000, usage: { contextTokens: 50_000, contextWindow: 200_000, outputTokens: 900 } } as EventBody)
  return out
}
const TURNS = Number(process.env.TURNS ?? 30), RATE = Number(process.env.RATE ?? 4)
const w = await world({ machines: ['snotrock', 'brainrock'] }), b = await chromium.launch(), db = w.hub.db, owner = (await w.admin.state()).me.id
const fill = async (id: string, bodies: EventBody[]) => {
  const { seq } = (await db.rows('select seq from threads where id=$1', [id]))[0] as any, run = (await db.rows('select id from runs where thread_id=$1', [id]))[0]!.id
  const ev: ThreadEvent[] = bodies.map((body, i) => ({ id: randomUUID(), seq: seq + 1 + i, runId: body.type === 'user_message' ? null : run, at: Date.now(), body }))
  await db.rows(`insert into events(thread_id,seq,id,run_id,at,body) select $1, (x->>'seq')::int, x->>'id', (x->>'runId')::uuid, now(), x->'body' from jsonb_array_elements($2::jsonb) x`, [id, JSON.stringify(ev)])
  await db.rows('update threads set seq=$2 where id=$1', [id, seq + ev.length]); return ev
}
const t = await w.target('snotrock'), big: string[] = []
for (const [k, name] of ['Long one', 'Long two'].entries()) { const id = await w.admin.start(t, name); await w.admin.idle(id); await fill(id, Array.from({ length: TURNS }, (_, n) => turn(n + 1000 * (k + 1), 30)).flat()); big.push(id) }
console.log('two long ones'); const small = await w.admin.start(t, 'Short one'); await w.admin.idle(small)
for (let i = 0; i < 80; i++) { const [x] = await db.rows(`insert into threads(owner,title,parent,segment_id,seq) select owner, 'Older session ${i}', parent, null, 0 from threads where id=$1 returning id`, [small]); const [s] = await db.rows(`insert into segments(thread_id,machine_id,checkout_id,path,adapter,profile_id,profile_label,simulated) select $2, machine_id, checkout_id, path, adapter, profile_id, profile_label, simulated from segments where thread_id=$1 returning id`, [small, x!.id]); await db.rows('update threads set segment_id=$2 where id=$1', [x!.id, s!.id]); await db.rows('insert into thread_machines select $2, machine_id from thread_machines where thread_id=$1', [small, x!.id]) }
console.log('older ones'); const live = await w.admin.start(await w.target('brainrock'), '!sleep 600000'); await until('running', async () => (await w.admin.thread(live))?.run?.status === 'running'); await fill(live, [...Array.from({ length: 10 }, (_, n) => turn(n, 30)).flat(), ...turn(99, 120, false)])

console.log('running one'); const out: Record<string, number | string> = {}
const p = await (await b.newContext({ viewport: { width: 1280, height: 860 }, bypassCSP: true })).newPage(), cdp = await p.context().newCDPSession(p); p.setDefaultTimeout(60_000); await p.addInitScript('globalThis.__name = (x) => x'); await cdp.send('Performance.enable')
await p.goto(w.origin); await p.getByRole('link', { name: /Sign in/ }).click(); await p.getByRole('link', { name: 'Derek McTavish' }).click(); await p.getByRole('link', { name: 'New session' }).first().waitFor(); await p.goto(w.origin + '/s/' + small); await p.getByText('Heard: Short one').waitFor(); await sleep(500); console.log('browser ready')
await cdp.send('Emulation.setCPUThrottlingRate', { rate: RATE })
const work = async () => (await cdp.send('Performance.getMetrics')).metrics.find((m) => m.name === 'TaskDuration')!.value * 1000
/** Time and work from an action until `text` can be seen and the page has painted. */
const timed = async (name: string, act: string, ready: string) => { const a = await work(); out[name] = Math.round(await p.evaluate(([act, ready]) => new Promise<number>((ok) => { const t = performance.now(); (0, eval)(act!); const look = () => (0, eval)(ready!) || performance.now() - t > 15_000 ? requestAnimationFrame(() => setTimeout(() => ok(performance.now() - t))) : setTimeout(look, 4); look() }), [act, ready])); await sleep(1200); out[name + ', work'] = Math.round(await work() - a); console.log(name, out[name], out[name + ', work']) }
const profiled = async (f: () => Promise<unknown>, name = 'open') => { if (process.env.TRACE === name) {
  await b.startTracing(p, { categories: ['devtools.timeline', 'disabled-by-default-devtools.timeline'] }); await f(); const ev = JSON.parse((await b.stopTracing()).toString()).traceEvents.filter((e: any) => e.ph === 'X'), sum = new Map<string, [number, number, number]>()
  for (const e of ev) { const r = sum.get(e.name) ?? [0, 0, 0]; r[0] += e.dur / 1000; r[1]++; r[2] = Math.max(r[2], e.args?.elementCount ?? e.args?.beginData?.dirtyObjects ?? 0); sum.set(e.name, r) }
  console.log([...sum].filter(([, r]) => r[0] > 3).sort((x, y) => y[1][0] - x[1][0]).map(([k, r]) => `TRACE ${r[0].toFixed(0).padStart(6)} ms ${String(r[1]).padStart(5)}x  most ${r[2]}  ${k}`).join('\n')); return
}
if (process.env.PROFILE !== name) return f(); await cdp.send('Profiler.enable'); await cdp.send('Profiler.start'); await f(); const { profile } = await cdp.send('Profiler.stop'), self = new Map<string, number>(), by = new Map(profile.nodes.map((n) => [n.id, n])); profile.samples!.forEach((id, i) => { const n = by.get(id)!.callFrame, k = `${n.functionName || '?'} ${n.url.split('/').pop()}:${n.lineNumber}:${n.columnNumber}`; self.set(k, (self.get(k) ?? 0) + profile.timeDeltas![i]! / 1000) }); console.log([...self].sort((a, b) => b[1] - a[1]).slice(0, 22).map(([k, v]) => `${v.toFixed(0).padStart(6)} ${k}`).join('\n')) }
const click = (href: string) => `document.querySelector('aside a[href="${href}"]').click()`, says = (s: string) => `[...document.querySelectorAll('.md')].some((e) => e.textContent.includes(${JSON.stringify(s)}))`
await profiled(() => timed('open a long session', click('/s/' + big[0]), says(`Finished ${TURNS + 999}`))); await timed('open another long one', click('/s/' + big[1]), says(`Finished ${TURNS + 1999}`)); await timed('go back to the first', click('/s/' + big[0]), says(`Finished ${TURNS + 999}`)); await timed('go to a short one', click('/s/' + small), says('Heard: Short one')); await timed('new session page', click('/new'), `document.querySelector('h2')?.textContent.includes('What are we')`)
await profiled(() => timed('open the running one', click('/s/' + live), says('Finished 99')), 'running')
{ // typing with a long session open
  await p.getByRole('combobox', { name: 'Message' }).focus(); await p.evaluate(() => { (window as any).keys = []; new PerformanceObserver((l) => { for (const e of l.getEntries()) if (e.name === 'keydown' || e.name === 'input') (window as any).keys.push(e.duration) }).observe({ type: 'event', durationThreshold: 16 } as any) }); const a = await work(); await profiled(() => p.keyboard.type('please look at this again now', { delay: 40 }), 'typing'); await sleep(300); out['typing, work per key'] = +((await work() - a) / 29).toFixed(1); out['typing, slowest key'] = await p.evaluate(() => Math.max(0, ...(window as any).keys)) }
{ const a = await work(); let seq = (await db.rows('select seq from threads where id=$1', [live]))[0]!.seq; const run = (await db.rows('select id from runs where thread_id=$1', [live]))[0]!.id; await p.evaluate(() => { (window as any).long = 0; new PerformanceObserver((l) => { for (const e of l.getEntries()) (window as any).long += e.duration }).observe({ type: 'longtask' }) })
  for (let i = 0; i < 100; i++) { (w.hub.svc as any).publish(owner, live, [{ id: randomUUID(), seq: ++seq, runId: run, at: Date.now(), body: { type: 'text', item: 'streamed', delta: `word${i} and **more** of \`the answer\`${i % 12 ? ' ' : '\n\n'}` } }]); await sleep(30) }
  await p.getByText('word99').waitFor(); await sleep(300); out['streaming 100 pieces over 3 s, work'] = Math.round(await work() - a); out['streaming, blocked'] = Math.round(await p.evaluate(() => (window as any).long)) }
{ const a = await work(); for (let i = 0; i < 10; i++) { w.hub.svc.poke(owner); await sleep(150) } await sleep(400); out['10 state updates, work'] = Math.round(await work() - a) }
await timed('open usage', `document.querySelector('.gauges').click()`, `!!document.querySelector('.account')`); await p.keyboard.press('Escape')
const s = JSON.stringify(await w.admin.state()); out['state, KB'] = Math.round(s.length / 1024); { const t0 = performance.now(); for (let i = 0; i < 20; i++) await w.admin.state(); out['state request'] = +((performance.now() - t0) / 20).toFixed(1) }
{ const t0 = Date.now(); await p.goto(w.origin + '/s/' + big[0]); await p.waitForFunction((x) => [...document.querySelectorAll('.md')].at(-1)?.textContent?.includes(x), `Finished ${TURNS + 999}`); out['load the page on a long session'] = Date.now() - t0 }
out['elements on the page'] = await p.evaluate(() => document.querySelectorAll('*').length)
console.table(out)
await b.close(); await w.close(); process.exit(0)
