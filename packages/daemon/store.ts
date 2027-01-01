import { DatabaseSync } from 'node:sqlite'
import { chmodSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { DaemonEvent } from '../protocol/index.ts'
import { DATA_DIR } from './config.ts'

export type RunRow = { id: string; thread: string; generation: number; checkout: string; status: string; started: number }
export type WorktreeRow = { id: string; project: string; projectId: string; label: string; path: string; repo: string; branch: string; digest: string; used: number; /** What is still to do before the first turn: the folder to copy from, the files and the command, as JSON. */ setup: string | null }
/** Local journal: runs are recorded before launch and events before sending, so a crash on either side is reconcilable. */
export class Store {
  db: DatabaseSync
  constructor() {
    mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 })
    const f = join(DATA_DIR, 'daemon.db')
    this.db = new DatabaseSync(f); chmodSync(f, 0o600)
    this.db.exec(`pragma journal_mode=wal; pragma synchronous=normal; pragma busy_timeout=3000;
      create table if not exists outbox (n integer primary key autoincrement, json text not null);
      create table if not exists runs (id text primary key, thread text not null, generation integer not null, checkout text not null, status text not null, started integer not null);
      create table if not exists generations (thread text primary key, generation integer not null);
      create table if not exists worktrees (id text primary key, project text not null, projectId text not null, label text not null, path text not null, repo text not null, branch text not null, digest text not null, used integer not null default 0);`)
    if (!this.db.prepare(`select 1 from pragma_table_info('worktrees') where name='setup'`).get()) this.db.exec('alter table worktrees add column setup text')
    this.db.prepare(`delete from runs where status<>'running' and started < ?`).run(Date.now() - 30 * 864e5)
  }
  put(e: Omit<DaemonEvent, 'n'>) { this.db.prepare('insert into outbox(json) values (?)').run(JSON.stringify(e)) }
  /** Stops early once the batch is large, so images never add up to more than one frame may hold. */
  peek(after: number, limit = 100): DaemonEvent[] {
    const out: DaemonEvent[] = []; let size = 0
    for (const r of this.db.prepare('select n, json from outbox where n>? order by n limit ?').iterate(after, limit) as Iterable<any>) { if (out.length && (size += r.json.length) > 12_000_000) break; out.push({ ...JSON.parse(r.json), n: r.n }) }
    return out
  }
  ack(n: number) { this.db.prepare('delete from outbox where n<=?').run(n) }
  run(id: string) { return this.db.prepare('select * from runs where id=?').get(id) as RunRow | undefined }
  running() { return this.db.prepare(`select * from runs where status='running'`).all() as RunRow[] }
  /** Returns false if this generation is stale. */
  begin(r: Omit<RunRow, 'status' | 'started'>) {
    const g = this.db.prepare('select generation from generations where thread=?').get(r.thread) as any
    if (g && r.generation <= g.generation) return false
    this.db.exec('begin')
    try {
      this.db.prepare('insert into generations values (?,?) on conflict(thread) do update set generation=excluded.generation').run(r.thread, r.generation)
      this.db.prepare(`insert into runs values (?,?,?,?,'running',?)`).run(r.id, r.thread, r.generation, r.checkout, Date.now())
      this.db.exec('commit')
    } catch (e) { this.db.exec('rollback'); throw e }
    return true
  }
  finish(id: string, status: string, final: Omit<DaemonEvent, 'n'>) {
    this.db.exec('begin')
    this.db.prepare('update runs set status=? where id=?').run(status, id); this.put(final)
    this.db.exec('commit')
  }
  worktrees() { return this.db.prepare('select * from worktrees').all() as WorktreeRow[] }
}
