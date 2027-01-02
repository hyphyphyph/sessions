// A box on its way to another machine, and everything that can go wrong meanwhile.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest'
import { sleep, until, type World } from './fixture.ts'
import { able } from './machine.ts'
import { HALF, names, pair, type Pair } from './moving.ts'

describe.skipIf(!able)('moves that break', () => {
  let w: World, x: Pair, gates: Pair['gates'], down: Pair['down'], online: Pair['online'], again: Pair['again'], begin: Pair['begin'], done: Pair['done'], prep: Pair['prep'], commit: Pair['commit'], at: Pair['at'], unmoved: Pair['unmoved']
  beforeAll(async () => { x = await pair(); ({ w, gates, down, online, again, begin, done, prep, commit, at, unmoved } = x) }, 300_000)
  beforeEach(() => { for (const g of Object.values(x.gates)) g.reset() })
  afterAll(() => x?.close(), 60_000)

  const large = '!write kept.txt x\n!run head -c 40000000 /dev/urandom > big'
  test('a connection that is cut on either side', async () => {
    const id = await begin(large); let turn = 1
    for (const n of names) { gates[n]!.arm('cut'); const r = await commit(await prep(id, 'brainrock')); expect(r).toMatchObject({ status: 409, body: { error: 'The connection was lost while the box was on its way. The session is still on snotrock.' } }); gates[n]!.reset(); await unmoved(id, ++turn) }
  }, 120_000)
  test('a box that arrives changed, or stops on its way', async () => {
    const id = await begin(large); gates.brainrock!.arm('flip'); expect((await commit(await prep(id, 'brainrock'))).body.error).toBe('What arrived is not what was sent. Try again. The session is still on snotrock.'); await unmoved(id, 2)
    const s = w.hub.svc.moves; s.silence = 2000; for (const n of names) { gates[n]!.arm('hold'); expect((await commit(await prep(id, 'brainrock'))).body.error).toContain('The box stopped moving on its way.'); gates[n]!.reset() } s.silence = 120_000; await unmoved(id, 3)
  }, 120_000)
  test('a move that is cancelled, and then made after all', async () => {
    const id = await begin(large.replace('40000000', '120000000')); gates.brainrock!.arm('hold'); const h = await prep(id, 'brainrock'), going = commit(h); await until('under way', () => gates.brainrock!.bytes > HALF)
    await sleep(1000); expect(gates.snotrock!.bytes).toBeLessThan(90_000_000); /* the source waits for the target, apart from what the connections in between hold */ expect((await w.admin.say(id, 'x')).status).toBe(409); expect((await w.admin.req('DELETE', `/api/threads/${id}?force=1`)).status).toBe(409); expect((await w.admin.req('POST', `/api/threads/${id}/box/stop`, {})).status).toBe(409)
    await w.admin.ok('POST', `/api/handoffs/${h.id}/cancel`, {}); expect((await going).body.error).toBe('The handoff was cancelled. The session is still on snotrock.'); gates.brainrock!.reset(); await unmoved(id, 2);
    expect((await commit(await prep(id, 'brainrock'), '!say there')).status).toBe(200); await done(id); expect(await at(id)).toBe('brainrock')
  }, 120_000)

  test('a daemon that is killed in the middle leaves nothing behind', async () => {
    const id = await begin('!write kept.txt x\n!run head -c 40000000 /dev/urandom > big'); let turn = 1
    for (const n of names) {
      gates.brainrock!.arm('hold'); const going = commit(await prep(id, 'brainrock')); await until('under way', () => gates.brainrock!.bytes > HALF); await down(n, 'SIGKILL'); gates.brainrock!.reset()
      expect(await going).toMatchObject({ status: 409, body: { error: expect.stringContaining('The session is still on snotrock.') } }); await online(n, false); await w.run(n); await unmoved(id, ++turn)
    }
    // So does a hub that restarts.
    gates.brainrock!.arm('hold'); const going = commit(await prep(id, 'brainrock')).catch(() => null); await until('under way', () => gates.brainrock!.bytes > HALF); await w.restartHub(); gates.brainrock!.reset(); await going; for (const n of names) await online(n, true); await unmoved(id, ++turn)
  }, 240_000)

})
