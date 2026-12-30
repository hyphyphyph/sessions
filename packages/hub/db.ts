import pg from 'pg'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

pg.types.setTypeParser(1184, (v) => new Date(v).getTime()) // timestamptz -> epoch ms
export type Q = Pick<pg.PoolClient, 'query'>

export class Db {
  pool: pg.Pool
  constructor(url: string) {
    this.pool = new pg.Pool({ connectionString: url, max: 15 })
    this.pool.on('error', (e) => console.error('postgres pool:', e.message))
  }
  async rows<T = any>(sql: string, args: unknown[] = [], q: Q = this.pool): Promise<T[]> { return (await q.query(sql, args)).rows as T[] }
  async one<T = any>(sql: string, args: unknown[] = [], q: Q = this.pool): Promise<T | undefined> { return (await this.rows<T>(sql, args, q))[0] }
  async tx<T>(fn: (q: Q) => Promise<T>): Promise<T> {
    const c = await this.pool.connect()
    try {
      await c.query('begin')
      const r = await fn(c)
      await c.query('commit')
      return r
    } catch (e) { await c.query('rollback').catch(() => {}); throw e } finally { c.release() }
  }
  async migrate(dir: string) {
    await this.tx(async (q) => {
      await q.query('select pg_advisory_xact_lock(727401)')
      await q.query('create table if not exists migrations (name text primary key, at timestamptz default now())')
      const done = new Set((await this.rows<{ name: string }>('select name from migrations', [], q)).map((r) => r.name))
      for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
        if (done.has(f)) continue
        await q.query(readFileSync(join(dir, f), 'utf8'))
        await q.query('insert into migrations(name) values ($1)', [f])
        console.log('migrated', f)
      }
    })
  }
}
