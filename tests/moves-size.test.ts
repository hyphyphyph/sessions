// Large boxes that move, and boxes of images with less in them.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { World } from './fixture.ts'
import { able, IMAGE, podman } from './machine.ts'
import { names, pair, type Pair } from './moving.ts'

describe.skipIf(!able)('moves of other boxes', () => {
  let w: World, x: Pair, again: Pair['again'], begin: Pair['begin'], prep: Pair['prep'], commit: Pair['commit'], go: Pair['go']
  beforeAll(async () => { x = await pair(); ({ w, again, begin, prep, commit, go } = x) }, 300_000)
  beforeEach(() => { for (const g of Object.values(x.gates)) g.reset() })
  afterAll(() => x?.close(), 60_000)

  test('a few hundred megabytes need little memory', async () => {
    const id = await begin('!run head -c 400000000 /dev/urandom > big'), pids = names.map((n) => w.machines[n]!.proc!.pid!), high = (p: number) => Number(readFileSync(`/proc/${p}/status`, 'utf8').match(/VmHWM:\s+(\d+)/)![1]) / 1000, rss = (p: number) => Number(readFileSync(`/proc/${p}/status`, 'utf8').match(/VmRSS:\s+(\d+)/)![1]) / 1000
    const h = await prep(id, 'brainrock'); for (const p of pids) writeFileSync(`/proc/${p}/clear_refs`, '5'); const before = pids.map(rss), mine = () => { return process.memoryUsage().external / 1e6 }, base = mine(); let most = 0; const t = setInterval(() => { most = Math.max(most, mine() - base) }, 20)
    const t0 = Date.now(); expect((await commit(h)).status).toBe(200); clearInterval(t); const grew = pids.map((p, i) => Math.round(high(p) - before[i]!)); console.log(`400 MB in ${Date.now() - t0} ms; daemons grew by ${grew.join(' and ')} MB, the hub by ${Math.round(most)} MB`)
    for (const n of grew) expect(n).toBeLessThan(120); expect(most).toBeLessThan(120)
  }, 180_000)

  test('images with a small tar, and with none', async () => {
    const small = 'docker.io/library/alpine:3', none = 'localhost/jibjarb-test-notar:1', d = mkdtempSync(join(tmpdir(), 'sessions-img-'))
    try { podman('pull', '-q', small); writeFileSync(join(d, 'Containerfile'), `FROM ${small}\nRUN rm /bin/tar\n`); podman('build', '-t', none, '-f', join(d, 'Containerfile'), d) } finally { rmSync(d, { recursive: true, force: true }) }
    try {
      for (const n of names) await again(n, { SESSIONS_BOX_IMAGE: small })
      const id = await begin('!run echo x > kept.txt; printf y > "a*[b]"; ln -s a l; chmod 700 kept.txt; mkdir -p .cache/x; echo z > .cache/x/z'), h = await go(id, 'brainrock', 'personal', '!run cat kept.txt "a*[b]"; readlink l; ls -A'); expect(h.blockers).toEqual([]); expect(h.box.left).toEqual(['.cache'])
      expect(JSON.stringify(await w.admin.events(id))).toContain('"output":"x\\nya\\na*[b]\\nkept.txt\\nl\\n"'); expect(await w.admin.text(id)).toContain('turn 2. Carried over.')
      for (const n of names) await again(n, { SESSIONS_BOX_IMAGE: none }); const two = await begin('!say x'); expect((await prep(two, 'brainrock')).blockers).toEqual(['The image of this box has no tar, which is needed to move it. Add tar to the image.'])
    } finally { for (const n of names) await again(n, { SESSIONS_BOX_IMAGE: IMAGE }); podman('rmi', '-f', none) }
  }, 180_000)
})
