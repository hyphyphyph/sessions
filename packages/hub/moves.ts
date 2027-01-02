import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { pipeline } from 'node:stream/promises'
import { MOVE_BROKEN, type BoxSpec, type Inventory } from '../protocol/index.ts'
import type { Db, Q } from './db.ts'
import { RemoteError, UncertainError, type Links } from './links.ts'
import { sha } from './util.ts'

const MINUTE = 60_000
/** A request to a machine has to end at some time, and when it does, the whole connection is given up. What goes wrong here is noticed long before. */
const LONG = 20 * 24 * 60 * MINUTE
type Open = { id: string; thread: string; source: string; target: string; /** The answer to the target, which waits for the box. */ to?: ServerResponse; from?: IncomingMessage; /** The target is ready. */ ready: () => void; /** All bytes have passed. */ passed: boolean; stop: (e: Error) => void; over?: Promise<unknown> }

/** Boxes on their way from one machine to another. The bytes only pass through: as fast as the slower side takes them, and never stored.
 *  The target begins, since it may have to get an image first. Once it asks for the box, the source is told to send it.
 *  A row in `moves` names a copy of a box that has to go: until `done_at` the one on the target, from then on the one on the source, once a turn has completed. It outlives the session, so a machine that was offline is told later. */
export class Moves {
  /** How long nothing may move, the source may take to begin, and the target to finish. */
  silence = 2 * MINUTE; begin = 75 * MINUTE; finish = 20 * MINUTE
  private open = new Map<string, Open>()
  constructor(private db: Db, private links: () => Links, private keeping: (machine: string) => Promise<void> | undefined) {}

  // ---------- one thing at a time for each session ----------
  private last = new Map<string, Promise<void>>()
  private lock<T>(thread: string, f: () => Promise<T>): Promise<T> {
    const next = (this.last.get(thread) ?? Promise.resolve()).then(f), over = next.then(() => {}, () => {}); this.last.set(thread, over)
    void over.then(() => { if (this.last.get(thread) === over) this.last.delete(thread) }); return next
  }

  // ---------- moving ----------
  /** Moves the box and then has `commit` make the target its place. If anything fails, also that, the session is as it was. */
  async go<T>(m: { thread: string; source: string; target: string; box: BoxSpec }, still: () => Promise<boolean>, commit: (done: (q: Q) => Promise<unknown>) => Promise<T>): Promise<T> {
    const id = randomUUID(); let settled: Promise<unknown> = Promise.resolve()
    try {
      return await this.lock(m.thread, async () => {
        await this.keeping(m.target) // it may be deleting boxes it was not told about
        await this.db.rows('insert into moves(id,thread_id,source,target) values ($1,$2,$3,$4)', [id, m.thread, m.source, m.target])
        const pass = this.pass(id, m, still); settled = pass.settled; await pass.done
        return commit(async (q) => {
          await q.query('update moves set done_at=now() where id=$1', [id])
          await q.query('delete from moves where thread_id=$1 and id<>$2 and case when done_at is null then target else source end = $3', [m.thread, id, m.target]) // replaced just now
        })
      })
    } catch (e) { void settled.then(() => this.tidy({ thread: m.thread })); throw e }
  }
  private pass(id: string, m: { thread: string; source: string; target: string; box: BoxSpec }, still: () => Promise<boolean>) {
    let ready = () => {}, stop: Open['stop'] = () => {}; const asked = new Promise<void>((ok) => { ready = ok }), stopped = new Promise<never>((_, no) => { stop = no }); stopped.catch(() => {})
    const o: Open = { id, thread: m.thread, source: m.source, target: m.target, ready, passed: false, stop: (e) => { stop(e); this.open.delete(id); o.to?.destroy(); o.from?.destroy() } }; this.open.set(id, o)
    const errors: Error[] = [], all: Promise<unknown>[] = [], note = <T>(p: Promise<T>) => { all.push(p.catch((e) => { errors.push(e) })); return p }
    const watch = this.watch(o)
    const done = (async () => {
      try {
        if (!(await still())) throw new RemoteError('The handoff was cancelled.') // before it could be told here
        const got = note(this.links().call(m.target, 'box.receive', { thread: m.thread, move: id, box: m.box }, LONG)); await Promise.race([asked, got, stopped]); if (!o.to) throw new RemoteError(MOVE_BROKEN)
        const sent = note(this.links().call(m.source, 'box.send', { thread: m.thread, move: id }, LONG)), [a, b] = await Promise.race([Promise.all([sent, got]), stopped])
        if (a.bytes !== b.bytes || a.sha256 !== b.sha256) throw new RemoteError('What arrived is not what was sent. Try again.')
      } catch (e: any) {
        o.stop(e); for (const x of [m.source, m.target]) if (this.links().online(x)) void this.links().call(x, 'box.drop', { move: id }).catch(() => {})
        await Promise.race([Promise.all(all), new Promise((ok) => setTimeout(ok, 30_000).unref())]) // so that the box can be used again at once
        // When one side fails, the other only sees the connection end. What was decided here, such as cancelling, counts before all.
        throw [e, ...errors].find((x) => !(x instanceof UncertainError) && x.message !== MOVE_BROKEN) ?? [e, ...errors].find((x) => x.message !== MOVE_BROKEN) ?? e
      } finally { clearInterval(watch); this.open.delete(id) }
    })()
    o.over = done.catch(() => {}); return { done, settled: done.catch(() => {}).then(() => Promise.all(all)) }
  }
  /** Looks at the connection itself, so that nothing has to be done for each part of the box. */
  private watch(o: Open) {
    let seen = -1, at = Date.now()
    return setInterval(() => {
      const n = o.passed ? -3 : o.from ? o.from.socket.bytesRead : o.to ? -2 : -1; if (n !== seen) { seen = n; at = Date.now() }
      if (Date.now() - at > (n === -3 ? this.finish : n < 0 ? this.begin : this.silence)) o.stop(new RemoteError(n === -3 ? 'The other machine did not finish unpacking the box.' : n < 0 ? 'The machines did not get ready to move the box.' : 'The box stopped moving on its way.'))
    }, 500)
  }
  /** Ends the move of a session, if one is under way. */
  async cancel(thread: string) { for (const o of [...this.open.values()]) if (o.thread === thread) { o.stop(new RemoteError('The handoff was cancelled.')); await o.over } }

  // ---------- the two requests ----------
  /** Before all other routes, as those read a body at once and limit how large it is. False if it is for them. */
  request(q: IncomingMessage, s: ServerResponse): boolean {
    const id = q.url?.match(/^\/api\/daemon\/moves\/([^/?]+)$/)?.[1]; if (!id) return false
    q.on('error', () => {}); s.on('error', () => {})
    this.answer(q, s, id).catch((e) => { console.error('moving a box:', e.message); this.say(s, 500, 'Something went wrong on the hub.') }); return true
  }
  private say(s: ServerResponse, status: number, error?: string) {
    if (s.headersSent) return void s.destroy()
    s.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', connection: 'close' }); s.end(JSON.stringify(error ? { error } : { ok: true }))
  }
  private async answer(q: IncomingMessage, s: ServerResponse, id: string) {
    const [machine, secret] = (q.headers.authorization?.match(/^Bearer (.+)$/)?.[1] ?? '').split('.')
    if (!machine || !secret || !(await this.db.one('select 1 from machines where id::text=$1 and credential_hash=$2 and revoked_at is null', [machine, sha(secret)]))) return this.say(s, 401, 'This machine is not known.')
    const o = this.open.get(id); if (!o || (q.method === 'PUT' ? o.source : q.method === 'GET' ? o.target : null) !== machine) return this.say(s, 404, 'This move is not under way.')
    if (q.method === 'GET') {
      if (o.to) return this.say(s, 409, 'This was asked for already.')
      o.to = s; s.on('close', () => { if (!s.writableFinished) o.stop(new RemoteError(MOVE_BROKEN)) }); if (s.destroyed) return o.stop(new RemoteError(MOVE_BROKEN))
      s.writeHead(200, { 'content-type': 'application/octet-stream', 'cache-control': 'no-store', connection: 'close' }); s.flushHeaders(); return o.ready()
    }
    if (o.from || !o.to) return this.say(s, 409, 'This was sent already, or too early.')
    o.from = q; try { await pipeline(q, o.to) } catch { return o.stop(new RemoteError(MOVE_BROKEN)) }
    o.passed = true; this.say(s, 200)
  }

  // ---------- what is left ----------
  /** Deletes copies nobody needs any more, by force: what is in them went along. Called when a turn ends, a machine connects, or a session is deleted. What cannot be done now stays noted. */
  async tidy(by: { thread: string } | { machine: string }): Promise<void> {
    const at = 'case when v.done_at is null then v.target else v.source end'
    const l = await this.db.rows(`select v.id, v.thread_id from moves v where ${'thread' in by ? 'v.thread_id' : at}=$1`, ['thread' in by ? by.thread : by.machine])
    await Promise.all(l.map((x) => this.lock(x.thread_id, async () => {
      if (this.open.has(x.id)) return
      const r = await this.db.one(`select ${at} as place, v.done_at, t.id as thread, s.machine_id as current, m.inventory, m.revoked_at, exists(select 1 from runs r where r.thread_id=v.thread_id and r.status='completed' and r.started_at>=v.done_at) as went,
        exists(select 1 from moves o where o.thread_id=v.thread_id and o.id<>v.id and o.done_at is not null and o.source=v.target) as kept
        from moves v join machines m on m.id=${at} left join threads t on t.id=v.thread_id left join segments s on s.id=t.segment_id where v.id=$1`, [x.id]); if (!r) return
      const forget = () => this.db.rows('delete from moves where id=$1', [x.id])
      if (r.thread && (r.current === r.place || (!r.done_at && r.kept))) return void await forget() // the session is there, or another row stands for that copy
      if (r.thread && r.done_at && !r.went) return
      if (!this.links().online(r.place) || !(r.inventory as Inventory | null)?.boxes?.ready) return
      await this.links().call(r.place, 'box.delete', { thread: x.thread_id, force: true }, 20 * MINUTE); await forget()
    }).catch((e) => console.error('a box that moved:', e.message))))
  }
}
