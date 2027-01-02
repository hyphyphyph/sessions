import { DatabaseSync } from 'node:sqlite'
import { chmodSync, mkdirSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import type { DaemonEvent } from '../protocol/index.ts'
import { DATA_DIR } from './config.ts'
import { procId } from './env.ts'
import { friendly } from './names.ts'

export type RunRow = { id: string; thread: string; generation: number; checkout: string; status: string; started: number }
export type WorktreeRow = { id: string; project: string; projectId: string; label: string; path: string; repo: string; branch: string; digest: string; used: number; /** What is still to do before the first turn: the folder to copy from, the files and the command, as JSON. */ setup: string | null }
/** A turn in whose repository new branches and worktrees are looked for. */
export type LookRow = { run: string; thread: string; repo: string }
/** A branch or worktree that appeared while a session worked. Without a thread it is not clear which one. */
export type MadeRow = { repo: string; kind: 'tree' | 'branch'; /** The path or the branch. */ name: string; thread: string; /** What the worktree has checked out. */ branch: string | null }
/** A session's box. `spec` is what it was made with last, `cloned` the folder of each repository and whether it is there, `ready` whether the setup command has run, `state` the repositories as they were seen last. All but `ready` as JSON. */
export type BoxRow = { thread: string; spec: string; cloned: string; ready: number; state: string }
/** The process that carries out a turn. `pid` and `start` are missing until it has taken its `spec`. */
export type TurnRow = { run: string; path: string; sock: string; unit: string | null; pid: number | null; start: string | null; spec: string | null }
/** Local journal: runs are recorded before launch and events before sending, so a crash on either side is reconcilable.
 *  The daemon and the process of each turn have it open at once, and those may be of an older version: only ever add to the tables. */
export class Store {
  db: DatabaseSync
  constructor() {
    mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 })
    const f = join(DATA_DIR, 'daemon.db')
    this.db = new DatabaseSync(f); chmodSync(f, 0o600)
    // Waiting comes first: after a process was killed, whoever opens this next has it for a moment, and a turn that did not wait would be lost.
    this.db.exec(`pragma busy_timeout=10000; pragma journal_mode=wal; pragma synchronous=normal;
      create table if not exists outbox (n integer primary key autoincrement, json text not null);
      create table if not exists runs (id text primary key, thread text not null, generation integer not null, checkout text not null, status text not null, started integer not null);
      create table if not exists generations (thread text primary key, generation integer not null);
      create table if not exists worktrees (id text primary key, project text not null, projectId text not null, label text not null, path text not null, repo text not null, branch text not null, digest text not null, used integer not null default 0);
      create table if not exists turns (run text primary key, path text not null, sock text not null, unit text, pid integer, start text, spec text);
      create table if not exists carried (native text not null, profile text not null, primary key (native, profile));
      create table if not exists names (id text primary key, folder text not null unique, name text not null);
      create table if not exists looks (run text primary key, thread text not null, repo text not null);
      create table if not exists hints (run text not null, text text not null);
      create table if not exists seen (repo text primary key, json text not null);
      create table if not exists made (repo text not null, kind text not null, name text not null, thread text not null, branch text, primary key (repo, kind, name));
      create table if not exists boxes (thread text primary key, spec text not null, cloned text not null default '{}', ready integer not null default 0, state text not null default '[]');
      create table if not exists builder (one integer primary key check (one=1), pid integer not null, start text not null);`)
    if (!this.db.prepare(`select 1 from pragma_table_info('worktrees') where name='setup'`).get()) this.db.exec('alter table worktrees add column setup text')
    for (const w of this.worktrees()) this.take(w.id, basename(dirname(w.path)), friendly()) // made before they had names
  }
  tidy() { this.db.prepare(`delete from runs where status<>'running' and started < ?`).run(Date.now() - 30 * 864e5); this.db.exec(`delete from turns where run not in (select id from runs where status='running')`) }
  put(e: Omit<DaemonEvent, 'n'>) { this.db.prepare('insert into outbox(json) values (?)').run(JSON.stringify(e)) }
  /** Stops early once the batch is large, so images never add up to more than one frame may hold. */
  peek(after: number, limit = 100): DaemonEvent[] {
    const out: DaemonEvent[] = []; let size = 0
    for (const r of this.db.prepare('select n, json from outbox where n>? order by n limit ?').iterate(after, limit) as Iterable<any>) { if (out.length && (size += r.json.length) > 12_000_000) break; out.push({ ...JSON.parse(r.json), n: r.n }) }
    return out
  }
  ack(n: number) { this.db.prepare('delete from outbox where n<=?').run(n) }
  /** The last one written so far. */
  last() { return (this.db.prepare('select max(n) as n from outbox').get() as any).n as number ?? 0 }
  run(id: string) { return this.db.prepare('select * from runs where id=?').get(id) as RunRow | undefined }
  running() { return this.db.prepare(`select * from runs where status='running'`).all() as RunRow[] }
  isRunning(id: string) { return this.run(id)?.status === 'running' }
  /** The folders turns are working in. */
  paths() { return (this.db.prepare(`select path from turns join runs on id=run where status='running'`).all() as { path: string }[]).map((x) => x.path) }
  turn(id: string) { return this.db.prepare('select * from turns where run=?').get(id) as TurnRow | undefined }
  /** Gives a turn to this process. Only the first one that asks gets it. */
  claim(id: string, pid: number, start: string): string | null {
    const spec = this.turn(id)?.spec; if (!spec) return null
    return this.db.prepare('update turns set pid=?, start=?, spec=null where run=? and spec is not null').run(pid, start, id).changes ? spec : null
  }
  drop(id: string) { this.db.prepare('delete from turns where run=?').run(id) }
  /** Records a turn and how to find its process, before there is one. Returns false if this generation is stale. */
  begin(r: Omit<RunRow, 'status' | 'started'>, t: Omit<TurnRow, 'run' | 'pid' | 'start'>) {
    const g = this.db.prepare('select generation from generations where thread=?').get(r.thread) as any
    if (g && r.generation <= g.generation) return false
    this.db.exec('begin immediate')
    try {
      this.db.prepare('insert into generations values (?,?) on conflict(thread) do update set generation=excluded.generation').run(r.thread, r.generation)
      this.db.prepare(`insert into runs values (?,?,?,?,'running',?)`).run(r.id, r.thread, r.generation, r.checkout, Date.now())
      this.db.prepare('insert into turns(run,path,sock,unit,spec) values (?,?,?,?,?)').run(r.id, t.path, t.sock, t.unit, t.spec)
      this.db.exec('commit')
    } catch (e) { this.db.exec('rollback'); throw e }
    return true
  }
  /** Once only: the daemon may have given up on a turn whose process still wanted to end it. */
  finish(id: string, status: string, final: Omit<DaemonEvent, 'n'>): boolean {
    this.db.exec('begin immediate')
    try {
      const first = this.db.prepare(`update runs set status=? where id=? and status='running'`).run(status, id).changes > 0; if (first) this.put(final)
      this.db.exec('commit'); return first
    } catch (e) { this.db.exec('rollback'); throw e }
  }
  /** The user chose to go on with this conversation on another login than the one it began with. */
  carry(native: string, profile: string) { this.db.prepare('insert or ignore into carried values (?,?)').run(native, profile) }
  carried(native: string, profile: string) { return !!this.db.prepare('select 1 from carried where native=? and profile=?').get(native, profile) }
  /** Keeps a folder and a name for a worktree, also after it is deleted. False if another one has the folder. */
  take(id: string, folder: string, name: string) { return this.db.prepare('insert or ignore into names values (?,?,?)').run(id, folder, name).changes > 0 }
  named(id: string) { return this.db.prepare('select folder, name from names where id=?').get(id) as { folder: string; name: string } | undefined }
  folder(name: string) { return !!this.db.prepare('select 1 from names where folder=?').get(name) }
  rename(id: string, name: string) { this.db.prepare('update names set name=? where id=?').run(name, id) }
  looks() { return this.db.prepare('select * from looks').all() as LookRow[] }
  look(run: string, thread: string, repo: string) { this.db.prepare('insert or ignore into looks values (?,?,?)').run(run, thread, repo) }
  looked(run: string) { this.db.prepare('delete from looks where run=?').run(run); this.db.prepare('delete from hints where run=?').run(run) }
  /** Written by the process of the turn: what its commands say about Git. */
  hint(run: string, text: string) { this.db.prepare('insert into hints values (?,?)').run(run, text) }
  hints(run: string) { return (this.db.prepare('select text from hints where run=?').all(run) as { text: string }[]).map((x) => x.text).join('\n') }
  /** The branches and worktrees a repository had when it was looked at last. */
  seen(repo: string) { const r = this.db.prepare('select json from seen where repo=?').get(repo) as { json: string } | undefined; return r ? JSON.parse(r.json) as string[] : null }
  saw(repo: string, keys: string[]) { this.db.prepare('insert into seen values (?,?) on conflict(repo) do update set json=excluded.json').run(repo, JSON.stringify(keys)) }
  made() { return this.db.prepare('select * from made order by rowid').all() as MadeRow[] }
  make(m: MadeRow) { this.db.prepare('insert into made(repo,kind,name,thread,branch) values (?,?,?,?,?) on conflict(repo,kind,name) do update set thread=excluded.thread, branch=excluded.branch').run(m.repo, m.kind, m.name, m.thread, m.branch) }
  unmake(m: MadeRow) { this.db.prepare('delete from made where repo=? and kind=? and name=?').run(m.repo, m.kind, m.name) }
  boxes() { return this.db.prepare('select * from boxes').all() as BoxRow[] }
  box(thread: string) { return this.db.prepare('select * from boxes where thread=?').get(thread) as BoxRow | undefined }
  keepBox(thread: string, spec: string) { this.db.prepare('insert into boxes(thread,spec) values (?,?) on conflict(thread) do update set spec=excluded.spec').run(thread, spec) }
  /** One that came from another machine. Its setup command runs again, because what that made may have stayed behind. */
  putBox(b: Omit<BoxRow, 'ready'>) { this.db.prepare('insert or replace into boxes(thread,spec,cloned,ready,state) values (?,?,?,0,?)').run(b.thread, b.spec, b.cloned, b.state) }
  setBox(thread: string, k: 'cloned' | 'ready' | 'state', v: string | number) { this.db.prepare(`update boxes set ${k}=? where thread=?`).run(v, thread) }
  dropBox(thread: string) { this.db.prepare('delete from boxes where thread=?').run(thread) }
  /** Only one process at a time gets an image. One that has ended without giving this back does not count. */
  build(): boolean {
    const start = procId(process.pid)!; this.db.exec('begin immediate')
    try {
      const had = this.db.prepare('select pid, start from builder').get() as { pid: number; start: string } | undefined, free = !had || procId(had.pid) !== had.start
      if (free) this.db.prepare('insert or replace into builder values (1,?,?)').run(process.pid, start)
      this.db.exec('commit'); return free
    } catch (e) { this.db.exec('rollback'); throw e }
  }
  built() { this.db.prepare('delete from builder where pid=?').run(process.pid) }
  worktrees() { return this.db.prepare('select * from worktrees').all() as WorktreeRow[] }
}
