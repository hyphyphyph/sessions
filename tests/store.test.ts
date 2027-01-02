import { afterAll, expect, test } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'

const dir = mkdtempSync(join(tmpdir(), 'sessions-store-')); process.env.SESSIONS_DATA_DIR = dir
afterAll(() => rmSync(dir, { recursive: true, force: true }))

test('opening the database waits for another process that has it', async () => {
  const { Store } = await import('../packages/daemon/store.ts'); (new Store() as any).db.close()
  const w = new Worker(`const { DatabaseSync } = require('node:sqlite'), d = new DatabaseSync(${JSON.stringify(join(dir, 'daemon.db'))}); d.exec("pragma busy_timeout=5000; pragma locking_mode=exclusive; begin exclusive; insert into hints values ('r','x'); commit"); require('node:worker_threads').parentPort.postMessage(1); setTimeout(() => d.close(), 500)`, { eval: true })
  const over = new Promise((ok) => w.once('exit', ok)); await new Promise((ok, no) => { w.once('message', ok); w.once('error', no) })
  expect(new Store().running()).toEqual([]); await over
})
