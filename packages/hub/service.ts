import { randomUUID } from 'node:crypto'
import type { WebSocket } from 'ws'
import { BOX, BOX_HOME, boxOf, effortsOf, HOME, ImageName, imageType, inBox, isImage, lastLogin, LIMITS, RepoUrl, shellOf, type Attachment, type BoxRepo, type BoxSpec, type ImageType, type Pending, type Checkout, type Mode, type Permission, type Profile } from '../protocol/index.ts'
import type { BranchDelete, DaemonEvent, EventBody, FromBrowser, HandoffPreview, Inspection, Inventory, MachineView, Made, ProjectView, RunOutcome, ScheduleEdit, ScheduleRun, ScheduleTarget, ScheduleView, Target, TargetLabel, ThreadEvent, ThreadSummary, ToBrowser, ToHub, WorktreeDelete, WorktreeList, WorktreeView } from '../protocol/index.ts'
import type { Config } from './config.ts'
import { GitAccess } from './access.ts'
import { Previews } from './previews.ts'
import type { Db, Q } from './db.ts'
import { Links, RemoteError, UncertainError } from './links.ts'
import { nextRun, validZone } from './schedule.ts'
import { buildContext } from './context.ts'
import { Moves } from './moves.ts'
import { NOTE, Subs } from './subs.ts'
import { Restarts } from './restarts.ts'
import { fail, sha } from './util.ts'
import type { User } from './auth.ts'

const ACTIVE = `('dispatching','running','unknown')`
/** A thread is visible to its owner only while they hold access to every machine it ever used. */
const VISIBLE = `t.owner=$1 and not exists (select 1 from thread_machines tm where tm.thread_id=t.id
  and not exists (select 1 from machine_access a where a.user_id=$1 and a.machine_id=tm.machine_id))`

/** Everything the composer sends. Attachments are uploaded first and claimed when the message is committed. */
export type Draft = { text: string; actionId: string; model?: string | null; mode: Mode; effort?: string | null; attachments: string[]; /** Written by the hub. */ from?: 'subs' | 'parent' | 'restart'; /** The sub-sessions whose results are in it. */ subs?: string[] }
const FIXED = 'a project starts its sessions in it'
/** How long a scheduled run waits for an offline machine or a busy folder. */
const PATIENCE = 3_600_000
const boxed = (checkoutId: string) => checkoutId === BOX || inBox(checkoutId) !== null
/** A folder the machine reports, its home directory, or a box, which is there as soon as it is needed. */
const placeOf = (inv: Inventory | null, id: string): Checkout | undefined => boxed(id) ? { id, projectId: id, project: 'Box', path: BOX_HOME, worktree: false } : id !== HOME ? inv?.checkouts.find((x) => x.id === id) : inv?.home ? { id: HOME, projectId: HOME, project: 'Home', path: inv.home, worktree: false } : undefined
const written = (m: Draft, files: Attachment[]): EventBody => ({ type: 'user_message', text: m.text, ...(files.length ? { attachments: files } : {}), ...(m.mode === 'plan' ? { mode: m.mode } : {}), ...(m.effort ? { effort: m.effort } : {}), ...(m.from ? { from: m.from } : {}) })
const gb = (n: number) => n < 1e9 ? `${Math.ceil(n / 1e6)} MB` : `${(n / 1e9).toFixed(1)} GB`
const setupFor = (p?: ProjectView) => ({ command: p?.setup ?? '', copy: [...new Set((p?.copy ?? '').split('\n').map((l) => l.trim()).filter(Boolean))].slice(0, 50) })
const noHome = (machine: string) => `Update the daemon on ${machine} to work without a project.`
/** Why sessions cannot run in boxes on a machine, or null if they can. */
const noBoxes = (m: { name: string; inventory: Inventory | null }) => { const b = m.inventory?.boxes; return !b ? `Update the daemon on ${m.name} to run sessions in boxes.` : b.ready ? null : `${m.name} cannot run sessions in boxes. ${b.why ?? ''}`.trim() }
/** Why a login cannot be used in the boxes of a project, or null if it can. */
const barred = (logins: string[] | null | undefined, l: { id: string; label: string }) => logins && !logins.includes(l.id) ? `${l.label} is not among the logins of this project. Choose another login, or add it to the project.` : null
/** The same for all ways to write the address of one repository. */
const repoKey = (u: string) => { const m = u.match(/^\w+:\/\/(?:[^@/]+@)?([^/]+)\/+(.*)$/) ?? u.match(/^(?:[^@:/]+@)?([^:/]+):\/*(.*)$/); return m ? `${m[1]!.toLowerCase()}/${m[2]!.replace(/\/+$/, '').replace(/\.git$/, '')}` : u }
function checkRepos(l: string[]) {
  if (l.length > 30) return fail(400, 'A project can have up to 30 repositories.')
  const seen = new Set<string>()
  return l.map((raw) => {
    const r = RepoUrl.safeParse(raw); if (!r.success) return fail(400, `"${raw.trim().slice(0, 200)}" is not an address of a Git repository. Use one like https://github.com/name/repo or git@github.com:name/repo, without a password in it.`)
    const k = repoKey(r.data); if (seen.has(k)) return fail(400, `${r.data} is in the list twice.`)
    seen.add(k); return r.data
  })
}
function checkImage(image: string | null | undefined) {
  if (!image?.trim()) return null
  const r = ImageName.safeParse(image); return r.success ? r.data : fail(400, `"${image.trim().slice(0, 200)}" is not the name of a container image. Use one like docker.io/library/node:26.`)
}
export type ProjectEdit = Pick<ProjectView, 'name' | 'machineId' | 'checkoutId' | 'profileId' | 'model' | 'permission'> & /** Left as they are by a page from before worktrees. */ Partial<Pick<ProjectView, 'worktree' | 'setup' | 'copy' | 'parallel' | 'place' | 'repos' | 'image' | 'logins'>>
type Client = { ws: WebSocket; user: User; subs: Map<string, { busy: boolean; buffer: ThreadEvent[] }> }

export class Service {
  links: Links
  subs: Subs
  restarts: Restarts
  previews: Previews
  access: GitAccess
  moves: Moves
  clients = new Set<Client>()
  constructor(private cfg: Config, public db: Db) {
    this.previews = new Previews(cfg, db, () => this.links); this.access = new GitAccess(cfg, db); this.moves = new Moves(db, () => this.links, (id) => this.keeping.get(id))
    this.subs = new Subs(this, db); this.restarts = new Restarts(this, db)
    this.links = new Links({
      inventory: async (id, inv, back) => {
        await db.rows(`update machines set inventory=$2, last_seen=now()${back ? ', gone_at=last_seen, back_at=now()' : ''} where id=$1`, [id, inv]); this.pokeMachine(id)
        if (!back) { void this.restarts.go(id).catch((e) => console.error('after a restart:', e.message)); void this.keepBoxes(id); void this.moves.tidy({ machine: id }) } // a login or the boxes may have become ready
      },
      connected: async (id) => { this.kept.delete(id); await this.keepTerminals(); await this.reconcileMachine(id); await this.keeping.get(id); this.swept.delete(id); await this.keepBoxes(id); await this.moves.tidy({ machine: id }) },
      disconnected: async (id) => {
        await db.rows('update machines set last_seen=now() where id=$1', [id])
        if (!this.links.online(id)) await db.rows(`update runs set status='unknown' where machine_id=$1 and status in ('dispatching','running')`, [id]) // otherwise it is back already, and was asked
        for (const [k, t] of this.terms) if (t.machineId === id) { this.terms.delete(k); this.send(t.c, { t: 'term_gone', machineId: id, threadId: t.threadId, why: 'offline' }) }
        this.previews.gone(id); this.pokeMachine(id)
      },
      terminal: (id, m) => this.fromTerminal(id, m),
      pipe: (id, m) => this.previews.fromMachine(id, m),
      ask: (id, m) => void (m.ask.tool === 'access' ? this.access.ask(id, m.runId) : this.subs.ask(id, m.runId, m.ask)).then((text) => ({ ok: true, text }), (e) => { if (!e.status) console.error('sub-sessions:', e.message); return { ok: false, text: e.status ? e.message : 'Something went wrong on the hub.' } }).then((a) => this.links.tell(id, { t: 'answer', id: m.id, ...a })),
      events: (id, ev) => this.ingest(id, ev),
    }, cfg.RPC_TIMEOUT_MS)
  }

  async boot() {
    // Nothing is known about runs until their daemon reports back.
    await this.db.rows(`update runs set status='unknown' where status in ('dispatching','running')`)
    await this.db.rows(`update handoffs set status='failed', error='The hub restarted during preparation.' where status in ('preparing','transferring')`)
  }

  // ---------- access ----------
  async canUse(user: string, machine: string, q?: Q) { return !!(await this.db.one('select 1 from machine_access where user_id=$1 and machine_id=$2', [user, machine], q)) }
  /** Whether someone may run things directly on a machine, and not only in boxes. */
  async direct(user: string, machine: string, q?: Q) { return !!(await this.db.one('select 1 from direct_access where user_id=$1 and machine_id=$2', [user, machine], q)) }
  /** Before anything starts or goes on directly on a machine. */
  async mustDirect(user: string, machine: string, q?: Q) {
    if (await this.direct(user, machine, q)) return
    const m = await this.db.one('select m.name from machines m join machine_access a on a.machine_id=m.id where a.user_id=$1 and m.id=$2', [user, machine], q)
    return m ? fail(403, `You may use ${m.name} only for sessions in boxes. An administrator can allow you to work directly on it.`) : fail(404, 'That machine is not available to you.')
  }
  async thread(user: string, id: string, q?: Q, lock = false) {
    const t = await this.db.one(`select t.* from threads t where ${VISIBLE} and t.id=$2 ${lock ? 'for update of t' : ''}`, [user, id], q)
    return t ?? fail(404, 'This session does not exist or is no longer available to you.')
  }
  audit(actor: string | null, action: string, target: string, detail: unknown = null, q?: Q) {
    return this.db.rows('insert into audit(actor,action,target,detail) values ($1,$2,$3,$4)', [actor, action, target, detail], q)
  }

  /** Applied after every grant or identity change, and on a timer for grants that expire. */
  async enforce(userId?: string) {
    // Gone with the access, so that getting access again does not bring it back. A group that only has to be confirmed again still counts.
    await this.db.rows(`delete from direct_runs d where ($1::uuid is null or d.user_id=$1) and not exists (select 1 from direct_grants g where g.user_id=d.user_id and g.machine_id=d.machine_id)
      and not exists (select 1 from user_groups ug join group_grants gg using (group_name) where ug.user_id=d.user_id and gg.machine_id=d.machine_id)`, [userId ?? null])
    const lost = await this.db.rows(`select r.id, r.machine_id, r.generation, r.thread_id, r.owner from runs r where r.status in ${ACTIVE} and not r.cancel_requested and ($1::uuid is null or r.owner=$1)
      and (exists (select 1 from thread_machines tm where tm.thread_id=r.thread_id and not exists (select 1 from machine_access a where a.user_id=r.owner and a.machine_id=tm.machine_id))
        or (r.checkout_id not like 'box:%' and not exists (select 1 from direct_access a where a.user_id=r.owner and a.machine_id=r.machine_id)))`, [userId ?? null])
    for (const r of lost) {
      await this.db.rows('update runs set cancel_requested=true where id=$1', [r.id])
      await this.db.rows(`update approvals set status='revoked' where run_id=$1 and status='pending'`, [r.id])
      await this.audit(null, 'run.stopped_on_revocation', r.id, { machine: r.machine_id })
      this.links.call(r.machine_id, 'run.cancel', { runId: r.id, generation: r.generation }).catch(() => {}) // retried on reconnect through cancel_requested
    }
    const ended = await this.db.rows(`update handoffs h set status='cancelled', error='Access changed.' where status in ('preparing','ready','transferring') and ($1::uuid is null or owner=$1)
      and (not exists (select 1 from machine_access a where a.user_id=h.owner and a.machine_id=(h.target->>'machineId')::uuid)
        or (h.target->>'checkoutId' not like 'box:%' and not exists (select 1 from direct_access a where a.user_id=h.owner and a.machine_id=(h.target->>'machineId')::uuid))
        or exists (select 1 from thread_machines tm where tm.thread_id=h.thread_id and not exists (select 1 from machine_access a where a.user_id=h.owner and a.machine_id=tm.machine_id))) returning thread_id`, [userId ?? null]); for (const h of ended) void this.moves.cancel(h.thread_id)
    for (const c of this.clients) {
      if (userId && c.user.id !== userId) continue
      for (const id of [...c.subs.keys()]) {
        if (!(await this.db.one(`select 1 from threads t where ${VISIBLE} and t.id=$2`, [c.user.id, id]))) { c.subs.delete(id); this.send(c, { t: 'removed', threadId: id }) }
      }
      if (userId) this.send(c, { t: 'state' })
    }
    await this.keepTerminals()
  }

  // ---------- terminals ----------
  /** Who is looking at which terminal. Each person has one on a machine and one in the box of each of their sessions, shown in one place at a time. `owner` names it there. */
  private terms = new Map<string, { machineId: string; threadId?: string; owner: string; c: Client }>()
  /** Whose terminals each machine was last told to keep. */
  private kept = new Map<string, string>()
  /** Ends terminals of people who may not work directly on the machine, and those in boxes of sessions they may not see, also ones nobody is looking at, and after the hub or the machine was away. */
  private async keepTerminals() {
    const rows = await this.db.rows(`select m.id, array(select a.user_id::text from direct_access a where a.machine_id=m.id order by 1) as owners,
      array(select t.owner||':'||t.id from threads t join segments s on s.id=t.segment_id where s.machine_id=m.id and s.checkout_id like 'box:%' and ${VISIBLE.replace('t.owner=$1 and ', '').replaceAll('$1', 't.owner')} order by t.updated_at desc limit 5000) as shells
      from machines m where m.id=any($1) and (m.inventory->'terminal' is not null or m.inventory->'boxes'->'shell' is not null)`, [this.links.ready()])
    for (const r of rows) {
      const owners = [...r.owners, ...r.shells.sort()], now = owners.join(); if (this.kept.get(r.id) === now) continue
      this.kept.set(r.id, now)
      this.links.call(r.id, 'terminal.keep', { owners }).catch(() => { if (this.kept.get(r.id) === now) this.kept.delete(r.id) })
    }
  }
  private fromTerminal(machineId: string, m: Extract<ToHub, { owner: string }>) {
    const k = machineId + ' ' + m.owner, t = this.terms.get(k); if (!t) return
    if (m.t === 'term') return this.send(t.c, { t: 'term', machineId, threadId: t.threadId, data: m.data, reset: m.reset, fresh: m.fresh })
    this.terms.delete(k); this.send(t.c, { t: 'term_end', machineId, threadId: t.threadId, code: m.code })
  }
  async terminal(c: Client, m: Extract<FromBrowser, { machineId: string }>) {
    const { machineId, threadId } = m, owner = threadId ? shellOf(c.user.id, threadId) : c.user.id, k = machineId + ' ' + owner, here = { machineId, threadId }
    if (m.t !== 'term_open') {
      if (this.terms.get(k)?.c !== c) return // shown elsewhere by now, or access has ended
      if (m.t === 'term_leave') this.terms.delete(k)
      const { machineId: _, threadId: __, ...rest } = m; return this.links.tell(machineId, { ...rest, owner })
    }
    const gone = (message: string) => this.send(c, { t: 'term_gone', ...here, why: 'error', message })
    const r = await this.db.one('select m.name, m.inventory from machines m join machine_access a on a.machine_id=m.id where a.user_id=$1 and m.id=$2 and m.revoked_at is null', [c.user.id, machineId])
    if (!r) return gone('That machine is not available to you.')
    /** Whoever has the session may use its box, as they can have its agent run anything there. */
    const mine = async () => threadId ? !!(await this.db.one(`select 1 from threads t join segments s on s.id=t.segment_id where ${VISIBLE} and t.id=$2 and s.machine_id=$3 and s.checkout_id like 'box:%'`, [c.user.id, threadId, machineId])) : this.direct(c.user.id, machineId)
    if (!(await mine())) return gone(threadId ? 'This session has no box on that machine.' : 'You may use this machine only for sessions in boxes.')
    if (threadId && await this.db.one(`select 1 from handoffs where thread_id=$1 and status='transferring'`, [threadId])) return gone('This session is moving. Try again when that has finished.')
    if (!this.links.online(machineId)) return this.send(c, { t: 'term_gone', ...here, why: 'offline' })
    const inv = r.inventory as Inventory | null, why = threadId && inv?.boxes ? noBoxes(r as any) : null; if (why) return gone(why)
    if (threadId ? !inv?.boxes?.shell : !inv?.terminal) return gone('This machine cannot open a terminal. Its daemon may need an update.')
    if (c.ws.readyState !== 1) return
    const had = this.terms.get(k); if (had && had.c !== c) this.send(had.c, { t: 'term_gone', ...here, why: 'taken' })
    const look = { ...here, owner, c }; this.terms.set(k, look)
    try {
      const { created } = threadId ? await this.links.call(machineId, 'terminal.box', { owner, thread: threadId, cols: m.cols, rows: m.rows }, 10 * 60_000) : await this.links.call(machineId, 'terminal.open', { owner, cols: m.cols, rows: m.rows })
      if (this.terms.get(k) !== look && !this.terms.has(k)) this.links.tell(machineId, { t: 'term_leave', owner }) // the page went away while the box started
      if (created) await this.audit(c.user.id, 'terminal.opened', machineId, threadId ? { thread: threadId } : null)
      if (!(await mine())) { this.kept.delete(machineId); await this.keepTerminals() } // access ended while it opened
    } catch (e: any) { if (this.terms.get(k) === look) { this.terms.delete(k); this.send(c, this.links.online(machineId) ? { t: 'term_gone', ...here, why: 'error', message: e.message } : { t: 'term_gone', ...here, why: 'offline' }) } }
  }
  /** The browser is gone. The shells go on. */
  leaveTerminals(c: Client) { for (const [k, t] of this.terms) if (t.c === c) { this.terms.delete(k); this.links.tell(t.machineId, { t: 'term_leave', owner: t.owner }) } }

  // ---------- browser fan-out ----------
  send(c: Client, m: ToBrowser) {
    if (c.ws.bufferedAmount > 8_000_000) return c.ws.close(4408, 'slow client') // it will reconnect with its cursor
    if (c.ws.readyState === 1) c.ws.send(JSON.stringify(m))
  }
  private publish(owner: string, threadId: string, events: ThreadEvent[]) {
    for (const c of this.clients) {
      const s = c.user.id === owner ? c.subs.get(threadId) : undefined
      if (s?.busy) s.buffer.push(...events)
      else if (s) this.send(c, { t: 'events', threadId, events })
    }
  }
  poke(owner: string) { for (const c of this.clients) if (c.user.id === owner) this.send(c, { t: 'state' }) }
  private pokeMachine(id: string) {
    void this.db.rows('select user_id from machine_access where machine_id=$1 union select id from users where is_admin', [id]).then((r) => r.forEach((u) => this.poke(u.user_id))).catch(() => {})
  }
  /** Where the recent part of a thread starts, always at a message: a few turns, and more while they are short. Zero is the beginning. */
  private async recent(threadId: string, before: number) {
    const starts = (await this.db.rows<{ seq: number }>(`select seq from events where thread_id=$1 and seq<$2 and body->>'type'='user_message' order by seq desc limit 30`, [threadId, before])).map((r) => r.seq)
    const at = starts.findIndex((s, i) => i >= 3 && before - s > 800), n = at < 0 ? starts.length - 1 : at - 1
    return at < 0 && starts.length < 30 ? 0 : starts[n]!
  }
  /** The part before `before`, for someone who scrolls up. */
  async earlier(threadId: string, before: number) {
    const from = await this.recent(threadId, before)
    return { events: await this.db.rows<ThreadEvent>('select id, seq, run_id as "runId", at, body from events where thread_id=$1 and seq>=$2 and seq<$3 order by seq', [threadId, from, before]), more: from > 1 }
  }
  async subscribe(c: Client, threadId: string, after: number, recent = false) {
    const sub = { busy: true, buffer: [] as ThreadEvent[] }
    c.subs.set(threadId, sub)
    try { await this.thread(c.user.id, threadId) } catch { c.subs.delete(threadId); return this.send(c, { t: 'removed', threadId }) }
    let at = after, more = false
    if (recent && !after) { const { seq } = (await this.db.one('select seq from threads where id=$1', [threadId]))!; const from = await this.recent(threadId, seq + 1); more = from > 1; at = Math.max(0, from - 1) }
    for (;;) {
      const ev = await this.events(threadId, at, 500)
      if (c.subs.get(threadId) !== sub) return
      if (ev.length) { this.send(c, { t: 'events', threadId, events: ev }); at = ev.at(-1)!.seq }
      if (ev.length < 500) break
    }
    this.send(c, { t: 'events', threadId, events: sub.buffer.filter((e) => e.seq > at), caughtUp: true, more })
    sub.busy = false
  }
  async events(threadId: string, after = 0, limit = 100_000): Promise<ThreadEvent[]> {
    return this.db.rows('select id, seq, run_id as "runId", at, body from events where thread_id=$1 and seq>$2 order by seq limit $3', [threadId, after, limit])
  }

  // ---------- durable events ----------
  private async append(q: Q, threadId: string, runId: string | null, body: EventBody, id: string = randomUUID(), at = Date.now()): Promise<ThreadEvent | null> {
    if (await this.db.one('select 1 from events where id=$1', [id], q)) return null
    const { seq } = (await this.db.one('update threads set seq=seq+1, updated_at=now() where id=$1 returning seq', [threadId], q))!
    await q.query('insert into events values ($1,$2,$3,$4,to_timestamp($5/1000.0),$6)', [threadId, seq, id, runId, at, body])
    return { id, seq, runId, at, body }
  }

  private async ingest(machineId: string, batch: DaemonEvent[]) {
    type Out = { owner: string; events: ThreadEvent[]; state: boolean; /** It can take follow-ups now. */ takes?: boolean }
    const byThread = new Map<string, Out>()
    await this.db.tx(async (q) => {
      for (const e of batch) {
        const t = await this.db.one('select id, owner, generation from threads where id=$1 for update', [e.threadId], q)
        const r = t && await this.db.one('select * from runs where id=$1 and thread_id=$2 and machine_id=$3 and generation=$4', [e.runId, e.threadId, machineId, e.generation], q)
        // Fence: only the run that owns the current generation may write, and never after it was closed.
        if (!t || !r || t.generation !== e.generation || !['dispatching', 'running', 'unknown'].includes(r.status)) continue
        let body: EventBody, data: Buffer | undefined
        if (e.body.type === 'image') {
          const { data: raw, name, ...rest } = e.body; data = Buffer.from(raw, 'base64')
          const mime = imageType(data); if (!mime) continue
          body = { ...rest, file: { id: randomUUID(), name: name.replace(/[^\w. -]/g, '_').slice(0, 120) || 'image', mime, size: data.length } }
        } else body = e.body
        if (body.type === 'background') {
          await q.query('update runs set background=$2 where id=$1', [r.id, body.tasks && JSON.stringify(body.tasks)])
          const out: Out = byThread.get(t.id) ?? { owner: t.owner, events: [], state: false }; byThread.set(t.id, out); out.state = true; if (body.tasks) out.takes = true; continue
        }
        if (body.type === 'agents') {
          await q.query('update runs set agents=$2 where id=$1', [r.id, JSON.stringify(body.agents)])
          const out: Out = byThread.get(t.id) ?? { owner: t.owner, events: [], state: false }; byThread.set(t.id, out); out.state = true; continue
        }
        if (body.type === 'said') {
          const had = await this.db.one(`delete from queued where thread_id=$1 and message->>'actionId'=$2 returning message`, [t.id, body.actionId], q)
          if (had) await q.query('update segments set model=$2 where id=$1', [r.segment_id, had.message.model ?? null])
          await q.query('update runs set background=null where id=$1', [r.id]); body = written({ ...(had?.message ?? { mode: 'default' }), text: body.text }, had?.message.files ?? [])
        }
        const saved = await this.append(q, e.threadId, e.runId, body, e.id, e.at)
        if (!saved) continue
        if (body.type === 'image') await q.query('insert into attachments(id,owner,thread_id,name,mime,size,data) values ($1,$2,$3,$4,$5,$6,$7)', [body.file.id, t.owner, t.id, body.file.name, body.file.mime, body.file.size, data])
        const out: Out = byThread.get(t.id) ?? { owner: t.owner, events: [], state: false }
        byThread.set(t.id, out); out.events.push(saved)
        const b = e.body
        if (b.type === 'said') out.state = true
        if (b.type === 'text' || b.type === 'image') continue
        if (b.type === 'run_started') {
          await q.query(`update runs set status='running' where id=$1`, [r.id])
          if (b.nativeId) await q.query('update segments set native_id=$2, pending_context=null where id=$1', [r.segment_id, b.nativeId])
          out.state = out.takes = true
        } else if (b.type === 'approval_requested') {
          await q.query(`insert into approvals(id,run_id,thread_id,generation,status,expires_at) values ($1,$2,$3,$4,$5,to_timestamp($6/1000.0)) on conflict do nothing`,
            [b.approvalId, r.id, t.id, e.generation, r.cancel_requested ? 'revoked' : 'pending', b.expiresAt])
          out.state = true
        } else if (b.type === 'approval_resolved') { await q.query('update approvals set status=$2 where id=$1 and run_id=$3', [b.approvalId, b.decision, r.id]); out.state = true }
        else if (b.type === 'run_finished') { await this.closeRun(q, r.id, b.status); if (b.status === 'interrupted') await this.restarts.cut(q, r); if (b.nativeId) await q.query('update segments set native_id=$2, pending_context=null where id=$1', [r.segment_id, b.nativeId]); out.state = true }
      }
    })
    for (const [id, o] of byThread) {
      this.publish(o.owner, id, o.events); if (o.state) this.poke(o.owner)
      if (o.events.some((e) => e.body.type === 'run_finished')) this.ended(id)
      else if (o.takes) void this.drain(id).catch((e) => console.error('queue:', e.message))
    }
  }
  private async closeRun(q: Q, id: string, status: string) {
    await q.query('update runs set status=$2, finished_at=now() where id=$1', [id, status])
    await q.query(`update approvals set status='cancelled' where run_id=$1 and status in ('pending','deciding')`, [id])
  }
  /** Hub-side conclusion for a run whose daemon can no longer (or never did) report it. */
  private async conclude(runId: string, runStatus: string, outcome: RunOutcome, notice?: { code: string; message: string; recovery?: string }) {
    const r = await this.db.tx(async (q) => {
      const x = await this.db.one('select t.id, t.owner from runs r join threads t on t.id=r.thread_id where r.id=$1 for update of t', [runId], q)
      if (!x || !(await this.db.one(`select 1 from runs where id=$1 and status in ${ACTIVE}`, [runId], q))) return
      const ev: (ThreadEvent | null)[] = []
      if (notice) ev.push(await this.append(q, x.id, runId, { type: 'notice', level: 'error', ...notice }))
      ev.push(await this.append(q, x.id, runId, { type: 'run_finished', status: outcome }))
      await this.closeRun(q, runId, runStatus)
      return { ...x, ev: ev.filter((e) => e !== null) }
    })
    if (r) { this.publish(r.owner, r.id, r.ev); this.poke(r.owner); this.ended(r.id) }
  }
  private ended(id: string) { void this.moves.tidy({ thread: id }); void this.restarts.go().then(() => this.drain(id)).catch((e) => console.error('queue:', e.message)).then(() => this.subs.ended(id)).catch((e) => console.error('sub-sessions:', e.message)) }

  private async reconcileMachine(machineId: string) {
    this.pokeMachine(machineId)
    const runs = await this.db.rows(`select id, generation, cancel_requested from runs where machine_id=$1 and status in ${ACTIVE}`, [machineId])
    if (runs.length) {
      const st = await this.links.call(machineId, 'runs.status', { runIds: runs.map((r) => r.id) })
      for (const r of runs) {
        const s = st[r.id] ?? 'missing'
        if (s === 'running') {
          await this.db.rows(`update runs set status='running' where id=$1 and status in ${ACTIVE}`, [r.id])
          if (r.cancel_requested) await this.links.call(machineId, 'run.cancel', { runId: r.id, generation: r.generation }).catch(() => {})
        } else if (s === 'missing') await this.conclude(r.id, 'rejected', 'interrupted', { code: 'not_received', message: 'This turn never reached the machine. Nothing ran.', recovery: 'Send the message again.' })
        else await this.conclude(r.id, s, s) // events were replayed first, so this only fires if the final one was lost
      }
    }
    this.pokeMachine(machineId)
  }

  // ---------- views ----------
  private updateOf(online: boolean, inv: Inventory | null): MachineView['update'] {
    if (!inv || !this.links.build || inv.build === this.links.build || !(online || inv.update?.state === 'restarting')) return null
    return inv.update ?? { state: inv.selfUpdate ? 'installing' : 'manual' }
  }
  async machines(user: User): Promise<MachineView[]> {
    const rows = await this.db.rows(`select m.*, exists(select 1 from machine_access a where a.user_id=$1 and a.machine_id=m.id) as granted, exists(select 1 from direct_access d where d.user_id=$1 and d.machine_id=m.id) as direct from machines m
      where ($2 and m.revoked_at is null) or exists(select 1 from machine_access a where a.user_id=$1 and a.machine_id=m.id) order by m.name`, [user.id, user.isAdmin])
    // Which session made something is shown only to its owner.
    const made = [...new Set(rows.flatMap((m) => { const i = m.granted ? m.inventory as Inventory | null : null; return [...i?.made ?? [], ...i?.boxes?.list ?? []].map((x) => x.thread) }))], own = new Set(made.length ? (await this.db.rows('select id from threads where owner=$1 and id::text=any($2)', [user.id, made])).map((x) => x.id) : [])
    const only = (i: Inventory): Inventory => ({ ...i, ...(i.made ? { made: i.made.filter((x: Made) => own.has(x.thread)) } : {}), ...(i.boxes ? { boxes: { ...i.boxes, list: i.boxes.list.filter((x) => own.has(x.thread)) } } : {}) })
    return rows.map((m) => ({
      id: m.id, name: m.name, online: this.links.online(m.id), revoked: !!m.revoked_at, lastSeen: m.last_seen, fingerprint: m.fingerprint, granted: m.granted, direct: m.direct, update: this.updateOf(this.links.online(m.id), m.inventory),
      inventory: !m.inventory ? null : m.granted ? only(m.inventory) : { ...only(m.inventory), checkouts: [], profiles: m.inventory.profiles.map(({ limits: _, ...p }: Profile) => p) },
    }))
  }
  async threads(user: string, search = '', id?: string): Promise<ThreadSummary[]> {
    const rows = await this.db.rows(`select t.*, p.name as project, s.machine_id, s.checkout_id, s.profile_id, s.profile_label, s.adapter, s.simulated, s.model, s.permission, s.path, s.branch, s.worktree, s.pending_context is not null as ctx, m.name as machine,
        (select json_agg(json_build_object('id',qd.message->'actionId','text',qd.message->'text','attachments',qd.message->'files','paused',qd.paused,'given',coalesce(qd.given=r.id,false)) order by qd.id) from queued qd where qd.thread_id=t.id) as pending,
        r.id as run_id, r.status as run_status, r.resume, r.started_at, r.background, r.agents, exists(select 1 from approvals a where a.thread_id=t.id and a.status='pending' and a.expires_at>now()) as waiting, exists(select 1 from schedule_runs sr where sr.thread_id=t.id) as scheduled, me.parent_id, me.clean,
        (select json_agg(json_build_object('id',x.id,'name',x.name,'threadId',x.thread_id,'status',x.status,'note',x.note,'told',x.told) order by x.position) from subs x where x.parent_id=t.id) as subs
      from threads t left join projects p on p.id=t.parent join segments s on s.id=t.segment_id join machines m on m.id=s.machine_id
      left join subs me on me.thread_id=t.id
      left join lateral (select * from runs where thread_id=t.id order by generation desc limit 1) r on true
      where ${VISIBLE} and ($3::uuid is null or t.id=$3) and ($2='' or t.title ilike $2 or p.name ilike $2 or exists(select 1 from events e where e.thread_id=t.id and e.body->>'type'='user_message' and e.body->>'text' ilike $2))
      order by t.updated_at desc limit 500`, [user, search && '%' + search.replace(/[\\%_]/g, '\\$&') + '%', id ?? null])
    return rows.map((t) => {
      const active = ['dispatching', 'running', 'unknown'].includes(t.run_status)
      return {
        id: t.id, title: t.title, project: t.project, projectId: t.parent, pinned: t.pinned, archived: t.archived, updatedAt: t.updated_at, path: t.path, branch: t.branch, worktree: t.worktree, box: !!inBox(t.checkout_id), preview: inBox(t.checkout_id) ? this.previews.address(t.id) : null, permission: t.permission,
        target: { machineId: t.machine_id, checkoutId: t.checkout_id, profileId: t.profile_id, model: t.model },
        label: { machine: t.machine, adapter: t.adapter, profile: t.profile_label, model: t.model, simulated: t.simulated },
        run: active ? { id: t.run_id, status: t.run_status, startedAt: t.started_at, background: t.background, agents: t.agents ?? [] } : null, waiting: active && t.waiting, lastStatus: t.run_status, contextPending: t.ctx, seq: t.seq, resumes: t.resume ?? false, scheduled: t.scheduled, parentId: t.parent_id, subs: t.subs ?? [], tidied: !!t.clean,
        pending: (t.pending ?? []).map((x: Pending) => ({ ...x, given: active && x.given })),
      }
    })
  }

  // ---------- projects ----------
  /** Listed while its machine, or a session in it, is available to the user. */
  async projects(user: string): Promise<ProjectView[]> {
    const rows = await this.db.rows(`select * from (select p.*, exists(select 1 from machine_access a where a.user_id=$1 and a.machine_id=p.machine_id) as granted,
        exists(select 1 from threads t where t.parent=p.id and ${VISIBLE}) as seen, not exists(select 1 from threads t where t.parent=p.id) as empty, exists(select 1 from ssh_keys k where k.project_id=p.id) as own_key from projects p where p.owner=$1) x where granted or seen order by name`, [user])
    return rows.map((p) => ({ id: p.id, name: p.name, key: p.key, createdAt: p.created_at, machineId: p.machine_id, checkoutId: p.checkout_id, path: p.granted ? p.path : '', profileId: p.profile_id, model: p.model, permission: p.permission, worktree: p.worktree, setup: p.setup, copy: p.copy, parallel: p.parallel, empty: p.empty, place: p.place, repos: p.repos, image: p.image, ownKey: p.own_key, logins: p.logins }))
  }
  /** The logins this user chose, the last one first. */
  async chosenLogins(user: string): Promise<string[]> { return (await this.db.one('select logins from users where id=$1', [user]))?.logins ?? [] }
  async choseLogin(user: string, login: string, q?: Q) { await this.db.rows('update users set logins=(array_prepend($2::text, array_remove(logins,$2::text)))[1:20] where id=$1', [user, login], q); this.poke(user) }
  private async project(user: string, id: string) { return (await this.projects(user)).find((p) => p.id === id) ?? fail(404, 'This project does not exist or is no longer available to you.') }
  /** The project a folder belongs to: the one that has it as its default, or one for the same repository on another machine. Otherwise a new one. Without `start` the user asked for a project in this very folder. */
  private async projectFor(q: Q, user: string, machineId: string, c: Checkout, start: { model?: string | null } | null) {
    const mine = await this.db.one('update projects set key=$4 where owner=$1 and machine_id=$2 and checkout_id=$3 returning id', [user, machineId, c.id, c.projectId], q) // the key changes with the first commit
      ?? (start && await this.db.one('select id from projects where owner=$1 and key=$2 and (machine_id<>$3 or $4) order by name=$5 desc, created_at limit 1', [user, c.projectId, machineId, c.worktree, c.project], q))
      ?? await this.db.one(`insert into projects(owner,name,key,machine_id,checkout_id,path,model) values ($1,$2,$3,$4,$5,$6,$7)
        on conflict (owner,machine_id,checkout_id) do update set key=excluded.key returning id`, [user, c.project, c.projectId, machineId, c.id, c.path, start?.model ?? null], q)
    return mine!.id as string
  }
  private async machine(user: string, id: string) { return await this.db.one('select m.* from machines m join machine_access a on a.machine_id=m.id where a.user_id=$1 and m.id=$2 and m.revoked_at is null', [user, id]) ?? fail(404, 'That machine is not available to you.') }
  private async folder(user: string, machineId: string, checkoutId: string) {
    const inv = (await this.machine(user, machineId)).inventory as Inventory | null
    return { inv, c: inv?.checkouts.find((x) => x.id === checkoutId) ?? fail(409, 'That folder is no longer among the projects of the machine.') }
  }
  async addProject(user: User, machineId: string, checkoutId: string) {
    const { c } = await this.folder(user.id, machineId, checkoutId); await this.mustDirect(user.id, machineId)
    const id = await this.db.tx((q) => this.projectFor(q, user.id, machineId, c, null))
    this.poke(user.id); return id
  }
  /** One whose sessions run in boxes. It has no folder on the machine. */
  async addBoxProject(user: User, b: { machineId: string; name: string; repos: string[]; image?: string | null }) {
    const m = await this.machine(user.id, b.machineId), why = noBoxes(m as any), repos = checkRepos(b.repos), image = checkImage(b.image), id = randomUUID(); if (why) return fail(409, why)
    await this.db.tx(async (q) => {
      await q.query(`insert into projects(id,owner,name,key,machine_id,checkout_id,path,place,repos,image) values ($1,$2,$3,$4,$5,$4,'','box',$6,$7)`, [id, user.id, b.name, boxOf(id), m.id, JSON.stringify(repos), image])
      await this.audit(user.id, 'project.created', id, { name: b.name, machine: m.id, place: 'box', repos, image }, q)
    })
    this.poke(user.id); return id
  }
  async editProject(user: User, id: string, b: ProjectEdit) {
    const old = await this.project(user.id, id), place = b.place ?? old.place, box = place === 'box', checkoutId = box ? boxOf(id) : b.checkoutId, same = b.machineId === old.machineId && checkoutId === old.checkoutId
    if (!box && boxed(checkoutId)) return fail(400, 'Choose a folder for this project.')
    const at = async () => { if (!box) return this.folder(user.id, b.machineId, checkoutId); const inv = (await this.machine(user.id, b.machineId)).inventory as Inventory | null; return { inv, c: placeOf(inv, checkoutId)! } }
    // A folder that is gone may stay the default while other things change, but it cannot be chosen.
    const f = same && !(await this.canUse(user.id, b.machineId)) ? null : same ? await at().catch(() => null) : await at()
    if (!same && !box) await this.mustDirect(user.id, b.machineId)
    if (!same && box) { const why = noBoxes(await this.machine(user.id, b.machineId) as any); if (why) return fail(409, why) }
    const p = b.profileId ? f?.inv?.profiles.find((x) => x.id === b.profileId) : undefined
    if (f && b.profileId && !p) return fail(409, 'That login is no longer configured on the machine.')
    if (b.model && f && !(p ? [p] : f.inv?.profiles ?? []).some((x) => x.models.includes(b.model!))) return fail(400, p ? 'That model is not offered by this login.' : 'That model is not offered by any login on the machine.')
    if (p) this.checkPermission(p, b.permission)
    const now = { place, repos: b.repos ? checkRepos(b.repos) : old.repos, image: b.image === undefined ? old.image : checkImage(b.image), logins: b.logins ? [...new Set(b.logins)] : b.logins === undefined ? old.logins : null }
    const changed = (['place', 'repos', 'image', 'logins'] as const).filter((k) => JSON.stringify(now[k]) !== JSON.stringify(old[k]))
    // The same id can be another login elsewhere, or none.
    if (now.logins && f && (changed.includes('logins') || (box && !same)) && !now.logins.every((l) => f.inv?.profiles.some((x) => x.id === l))) return fail(409, 'Not all logins of this project are configured on the machine. Choose again which ones its boxes get.')
    if (box && p) { const why = barred(now.logins, p); if (why) return fail(409, why) }
    await this.db.tx(async (q) => {
      await q.query(`update projects set name=$2, machine_id=$3, checkout_id=$4, path=coalesce($5,path), key=coalesce($6,key), profile_id=$7, model=$8, permission=$9, worktree=coalesce($10,worktree), setup=coalesce($11,setup), copy=coalesce($12,copy), parallel=coalesce($13,parallel),
          folder_key=case when $14='machine' then null when place='machine' then key else folder_key end, place=$14, repos=$15, image=$16, logins=$17 where id=$1`,
        [id, b.name, b.machineId, checkoutId, box ? '' : f?.c.path ?? null, f?.c.projectId ?? null, b.profileId, b.model, b.permission, b.worktree ?? null, b.setup ?? null, b.copy ?? null, b.parallel ?? null, place, JSON.stringify(now.repos), now.image, now.logins && JSON.stringify(now.logins)])
      for (const k of changed) await this.audit(user.id, 'project.' + k, id, { [k]: now[k] }, q)
      if (b.permission !== old.permission) await this.audit(user.id, 'project.permission', id, { permission: b.permission }, q)
      if (b.setup !== undefined && b.setup !== old.setup) await this.audit(user.id, 'project.setup', id, { setup: b.setup }, q)
    }).catch((e) => e.code === '23505' ? fail(409, 'Another project already has that folder.') : Promise.reject(e))
    this.poke(user.id)
  }
  /** The public half of the SSH key with which its boxes get the repositories. `own`: only for this project. */
  async projectKey(user: User, id: string): Promise<{ publicKey: string; own: boolean }> {
    const p = await this.project(user.id, id), m = await this.db.one('select m.* from machines m join machine_access a on a.machine_id=m.id where a.user_id=$1 and m.id=$2 and m.revoked_at is null', [user.id, p.machineId]), inv = m?.inventory as Inventory | null | undefined
    if (!inv || inv.access) return this.access.projectKey(user.id, p.id)
    // A daemon from before keys were on the hub only uses those it makes itself, one for each project.
    if (!this.links.online(m.id)) return fail(409, `${m.name} is offline. The key is made there.`)
    const why = noBoxes(m as any); if (why) return fail(409, why)
    const r = await this.remote(this.links.call(m.id, 'box.key', { key: boxOf(p.id) }, 60_000))
    await this.machine(user.id, p.machineId) // access can be removed while the machine is answering
    return { publicKey: r.publicKey, own: true }
  }
  /** Gives a project a key of its own, a new one each time. Its boxes then do not get the one of the user. */
  async ownKey(user: User, id: string) { await this.project(user.id, id); const publicKey = await this.access.newKey(user.id, id); this.poke(user.id); return { publicKey, own: true } }
  async dropKey(user: User, id: string) { await this.project(user.id, id); await this.access.dropKey(user.id, id); this.poke(user.id) }
  /** Only the entry on the hub. The folder on the machine stays. */
  async removeProject(user: User, id: string) {
    await this.project(user.id, id)
    if (!(await this.db.one('delete from projects p where id=$1 and not exists (select 1 from threads t where t.parent=p.id) and not exists (select 1 from schedules s where s.project=p.id) returning id', [id]))) return fail(409, 'This project still has sessions or schedules. Delete them first.')
    this.poke(user.id)
  }

  private async repo(user: User, id: string) {
    const p = await this.project(user.id, id); if (p.place === 'box') return fail(409, 'This project has no folder on the machine. Its repositories are in the boxes of its sessions.')
    const { inv } = await this.folder(user.id, p.machineId, p.checkoutId); await this.mustDirect(user.id, p.machineId)
    if (!this.links.online(p.machineId)) return fail(409, 'The machine is offline.')
    if (!inv?.branches) return fail(409, 'Update the daemon on this machine to see branches.')
    return p
  }
  async branches(user: User, id: string, fetch: boolean) {
    const p = await this.repo(user, id), r = await this.remote(this.links.call(p.machineId, 'branches.list', { checkoutId: p.checkoutId, fetch }, 120_000))
    await this.repo(user, id) // access can be removed while the machine is answering
    return r
  }
  async deleteBranch(user: User, id: string, b: BranchDelete) {
    const p = await this.repo(user, id), r = await this.remote(this.links.call(p.machineId, 'branches.delete', { checkoutId: p.checkoutId, ...b }, 120_000))
    await this.audit(user.id, 'branch.deleted', id, { ...b, error: r.error })
    if (b.local && b.worktree) { const inv = (await this.db.one('select inventory from machines where id=$1', [p.machineId]))?.inventory as Inventory | null; if (!inv?.checkouts.some((c) => c.path === b.worktree!.path)) await this.retire(user, p.machineId, b.worktree.path) }
    return r
  }

  // ---------- worktrees ----------
  private async withTrees(user: User, id: string) {
    const m = await this.db.one('select m.name, m.inventory from machines m join machine_access a on a.machine_id=m.id where a.user_id=$1 and m.id=$2 and m.revoked_at is null', [user.id, id])
    if (!m) return fail(404, 'That machine is not available to you.')
    await this.mustDirect(user.id, id)
    if (!this.links.online(id)) return fail(409, `${m.name} is offline.`)
    if (!(m.inventory as Inventory | null)?.trees) return fail(409, `Update the daemon on ${m.name} to see its worktrees.`)
  }
  /** The projects that start their sessions in one of these folders, whoever they belong to. */
  private async startsIn(machineId: string, paths: string[]) { return new Set((await this.db.rows('select path from projects where machine_id=$1 and path=any($2)', [machineId, paths])).map((p) => p.path as string)) }
  /** The worktrees on a machine that JibJarb or its agents made, that sessions work in or that projects start in. What else there is, is only counted. */
  async worktrees(user: User, id: string, fetch: boolean): Promise<WorktreeList> {
    await this.withTrees(user, id)
    const known = (await this.db.rows('select path from segments where machine_id=$1 and path is not null union select path from projects where machine_id=$1 and path is not null limit 20000', [id])).map((x) => x.path as string)
    const r = await this.remote(this.links.call(id, 'worktrees.list', { fetch, known }, 180_000))
    await this.withTrees(user, id) // access can be removed while the machine is answering
    const paths = r.trees.map((t) => t.path), fixed = await this.startsIn(id, paths)
    const inv = (await this.db.one('select inventory from machines where id=$1', [id]))?.inventory as Inventory | null, made = inv?.made?.filter((m) => m.path) ?? [], projects = await this.projects(user.id)
    const makers = made.length ? await this.db.rows(`select t.id, t.title, t.archived, t.parent, (${VISIBLE}) as mine from threads t join segments s on s.id=t.segment_id where t.id::text=any($2)`, [user.id, made.map((m) => m.thread)]) : []
    const rows = await this.db.rows(`select t.id, t.title, t.archived, t.parent, s.path, (${VISIBLE}) as mine from threads t join segments s on s.id=t.segment_id where s.machine_id=$2 and s.path=any($3) order by t.updated_at desc`, [user.id, id, paths]), at = Map.groupBy(rows, (x) => x.path as string)
    const trees = r.trees.flatMap((t): WorktreeView[] => {
      const l = at.get(t.path) ?? [], by = made.filter((m) => m.path === t.path); l.push(...by.flatMap((m) => makers.filter((x) => x.id === m.thread && !l.some((y) => y.id === x.id)).map((x) => ({ ...x, made: true }))))
      if (!t.name && !l.length && !by.length && !fixed.has(t.path)) return [] // from an older daemon, which lists all
      const mine = l.filter((x) => x.mine), key = inv?.checkouts.find((c) => c.path === t.path)?.projectId, of = projects.find((p) => mine.some((x) => x.parent === p.id)) ?? projects.find((p) => key && p.key === key)
      return [{ ...t, why: t.why ?? (fixed.has(t.path) ? FIXED : null), sessions: mine.map((x) => ({ id: x.id, title: x.title, archived: x.archived, made: x.made })), others: l.filter((x) => !x.mine && !x.archived).length, of: of && { id: of.id, name: of.name } }]
    })
    return { ...r, trees, hidden: (r.hidden ?? 0) + r.trees.length - trees.length }
  }
  async deleteWorktree(user: User, id: string, b: WorktreeDelete) {
    await this.withTrees(user, id); if ((await this.startsIn(id, [b.path])).size) return fail(409, `This worktree cannot be deleted: ${FIXED}.`)
    const r = await this.remote(this.links.call(id, 'worktrees.delete', b, 120_000))
    await this.audit(user.id, 'worktree.deleted', id, { ...b, error: r.error })
    await this.retire(user, id, b.path)
    return r
  }
  async renameWorktree(user: User, id: string, path: string, name: string) {
    await this.withTrees(user, id); await this.remote(this.links.call(id, 'worktrees.rename', { path, name }))
    await this.audit(user.id, 'worktree.renamed', id, { path, name })
  }
  /** Archives the user's sessions that worked in a deleted worktree. */
  private async retire(user: User, machineId: string, path: string) {
    await this.db.rows('update threads t set archived=true from segments s where s.id=t.segment_id and t.owner=$1 and s.machine_id=$2 and s.path=$3', [user.id, machineId, path]); this.poke(user.id)
  }
  /** A session whose worktree was deleted gets it back: from its branch if that was kept, or else from what the project folder has now. */
  private async revive(user: string, threadId: string) {
    const s = await this.db.one('select s.*, t.title, t.parent, m.inventory from threads t join segments s on s.id=t.segment_id join machines m on m.id=s.machine_id join machine_access a on a.machine_id=m.id and a.user_id=$2 where t.id=$1 and s.worktree and m.revoked_at is null', [threadId, user])
    const inv = s?.inventory as Inventory | null; if (!s || !inv?.worktrees || inv.checkouts.some((c) => c.id === s.checkout_id) || !this.links.online(s.machine_id)) return
    const p = (await this.projects(user)).find((p) => p.id === s.parent), key = p?.place === 'box' ? (await this.db.one('select folder_key from projects where id=$1', [p.id]))?.folder_key : p?.key // it may be for boxes by now
    const c = p && inv.checkouts.find((c) => p.place === 'machine' && p.machineId === s.machine_id ? c.id === p.checkoutId : !c.worktree && c.projectId === key)
    if (!c) return // said when the message is sent
    const l = await this.remote(this.links.call(s.machine_id, 'worktree.look', { checkoutId: c.id }, 90_000)); if (l.why) return fail(409, l.why)
    await this.remote(this.links.call(s.machine_id, 'worktree.create', { id: s.checkout_id, checkoutId: c.id, name: s.title.slice(0, 200), again: true, from: l.branches.includes(s.branch) ? s.branch : null, setup: setupFor(p) }, 330_000))
    const now = ((await this.db.one('select inventory from machines where id=$1', [s.machine_id]))!.inventory as Inventory).checkouts.find((c) => c.id === s.checkout_id)
    await this.db.rows('update segments set branch=$2, path=coalesce($3,path) where id=$1', [s.id, now?.branch ?? null, now?.path ?? null])
  }

  // ---------- schedules ----------
  async schedules(user: string): Promise<ScheduleView[]> {
    const rows = await this.db.rows(`select s.*, p.name as project_name, coalesce((select json_agg(x) from (select r.id, r.at, r.machine_id, r.status, t.id as thread_id, r.error, (select status from runs where thread_id=t.id order by generation desc limit 1) as outcome
        from schedule_runs r left join threads t on t.id=r.thread_id and ${VISIBLE} where r.schedule_id=s.id order by r.at desc, r.machine_id limit 20) x), '[]') as runs from schedules s left join projects p on p.id=s.project where s.owner=$1 order by s.name, s.id`, [user])
    return rows.map((s) => ({ id: s.id, projectId: s.project, project: s.project_name, name: s.name, prompt: s.prompt, rule: s.rule, zone: s.zone, targets: s.targets, permission: s.permission, tidy: s.tidy, enabled: s.enabled, nextAt: s.next_at,
      runs: s.runs.map((r: any): ScheduleRun => ({ id: r.id, at: Date.parse(r.at), machineId: r.machine_id, status: r.status, threadId: r.thread_id, error: r.error, outcome: r.outcome })) }))
  }
  /** Where a schedule works on a machine: a new box, the project's folder, or the clone of the same repository there. Without a project, the home directory. */
  private async placeFor(user: string, p: ProjectView | null, machineId: string) {
    const m = await this.db.one('select m.* from machines m join machine_access a on a.machine_id=m.id where a.user_id=$1 and m.id=$2 and m.revoked_at is null', [user, machineId])
    if (!m) return fail(404, 'The machine is not available to you.')
    const box = p?.place === 'box'; if (!box) await this.mustDirect(user, machineId); else { const why = noBoxes(m as any); if (why) return fail(409, why) }
    const inv = m.inventory as Inventory | null, own = p?.machineId === machineId, c = !p ? placeOf(inv, HOME) : box ? placeOf(inv, BOX) : inv?.checkouts.find((x) => own ? x.id === p.checkoutId : x.projectId === p.key && !x.worktree)
    return { m, own, profiles: inv?.profiles ?? [], logins: box ? p.logins : null, c: c ?? fail(409, p ? `${p.name} has no folder on ${m.name}.` : noHome(m.name)) }
  }
  async saveSchedule(user: User, id: string | null, b: ScheduleEdit) {
    const p = b.projectId ? await this.project(user.id, b.projectId) : null, old = id ? await this.db.one('select * from schedules where id=$1 and owner=$2', [id, user.id]) ?? fail(404, 'This schedule no longer exists.') : null
    if (!validZone(b.zone)) return fail(400, 'Unknown time zone.')
    if (new Set(b.targets.map((t) => t.machineId)).size !== b.targets.length) return fail(400, 'Each machine can be chosen once.')
    // A schedule can always be paused, also when one of its machines is gone.
    if (b.enabled) for (const t of b.targets) {
      const { m, profiles, logins } = await this.placeFor(user.id, p, t.machineId), l = profiles.find((x) => x.id === t.profileId), why = l && barred(logins, l); if (why) return fail(409, why)
      if (t.profileId && !l) return fail(409, `That login is no longer configured on ${m.name}.`)
      if (t.model && !l?.models.includes(t.model)) return fail(400, 'That model is not offered by this login.')
      if (l) this.checkPermission(l, b.permission)
    }
    const v = [user.id, p?.id ?? null, b.name, b.prompt, JSON.stringify(b.rule), b.zone, JSON.stringify(b.targets), b.permission, b.tidy, b.enabled, new Date(nextRun(b.rule, b.zone, Date.now()))]
    const saved = await this.db.tx(async (q) => {
      // Counted under a lock, so two requests at once cannot pass the limit together.
      await q.query('select id from users where id=$1 for update', [user.id])
      if (!id && (await this.db.one('select count(*)::int as n from schedules where owner=$1', [user.id], q)).n >= 50) return fail(409, 'You have 50 schedules. Delete one first.')
      const s = id ? await this.db.one('update schedules set project=$2, name=$3, prompt=$4, rule=$5, zone=$6, targets=$7, permission=$8, tidy=$9, enabled=$10, next_at=$11 where id=$12 and owner=$1 returning id', [...v, id], q) : await this.db.one('insert into schedules(owner,project,name,prompt,rule,zone,targets,permission,tidy,enabled,next_at) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) returning id', v, q)
      if (!s) return fail(404, 'This schedule no longer exists.')
      if (old) await q.query(`update schedule_runs set status='failed', error='The schedule was changed before this could start.' where schedule_id=$1 and status='pending'`, [id])
      await this.audit(user.id, id ? 'schedule.changed' : 'schedule.created', s.id, { name: b.name, project: p?.id ?? null, machines: b.targets.map((t) => t.machineId), permission: b.permission, enabled: b.enabled }, q)
      return s.id as string
    })
    this.poke(user.id); return saved
  }
  async removeSchedule(user: User, id: string) {
    if (!(await this.db.one('delete from schedules where id=$1 and owner=$2 returning id', [id, user.id]))) return fail(404, 'This schedule no longer exists.')
    await this.audit(user.id, 'schedule.deleted', id); this.poke(user.id)
  }
  async runSchedule(user: User, id: string) {
    const s = await this.db.one('select * from schedules where id=$1 and owner=$2', [id, user.id]) ?? fail(404, 'This schedule no longer exists.')
    await this.db.tx((q) => this.plan(q, s, new Date())); this.poke(user.id)
    void this.startPlanned().catch((e) => console.error('schedules:', e.message))
  }
  /** One that could not start yet gives way to the next. */
  private async plan(q: Q, s: any, at: Date) {
    await q.query(`update schedule_runs set status='failed', error=coalesce(error,'It could not start')||' The next run was due.' where schedule_id=$1 and status='pending'`, [s.id])
    for (const t of s.targets as ScheduleTarget[]) await q.query('insert into schedule_runs(schedule_id,at,machine_id,target) values ($1,$2,$3,$4) on conflict do nothing', [s.id, at, t.machineId, JSON.stringify(t)])
  }
  /** Starts what is due. The next time is stored together with the planned runs, so a restart neither repeats nor forgets one. */
  async runSchedules() {
    await this.db.tx(async (q) => {
      for (const s of await this.db.rows('select * from schedules where enabled and next_at<=now() for update skip locked', [], q)) { await this.plan(q, s, new Date(s.next_at)); await q.query('update schedules set next_at=$2 where id=$1', [s.id, new Date(nextRun(s.rule, s.zone, Date.now()))]) }
    })
    await this.startPlanned()
    await this.db.rows(`delete from schedule_runs where at < now() - interval '90 days'`)
  }
  private starting?: Promise<void>
  private startPlanned(): Promise<void> {
    const next = (this.starting ?? Promise.resolve()).then(async () => { await Promise.all((await this.db.rows(`select r.*, s.owner, s.project, s.name, s.prompt, s.permission, s.tidy from schedule_runs r join schedules s on s.id=r.schedule_id where r.status='pending' order by r.at limit 50`)).map((r) => this.startRun(r))) })
    this.starting = next.catch(() => {}); return next
  }
  private async startRun(r: any) {
    const set = (status: string, error: string | null, thread: string | null = null) => this.db.rows(`update schedule_runs set status=$2, error=$3, thread_id=$4 where id=$1 and ((status='pending' and ($2<>'pending' or error is distinct from $3)) or $2='started') returning id`, [r.id, status, error, thread]).then((x) => { if (x.length) this.poke(r.owner) })
    try {
      // Too late is worse than not at all: a morning report should not appear in the evening.
      if (r.at < Date.now() - PATIENCE) return await set('failed', r.error ?? 'The hub was not running at that time.')
      const t = r.target as ScheduleTarget, p = r.project ? await this.project(r.owner, r.project) : null, { own, profiles, logins, c, m } = await this.placeFor(r.owner, p, t.machineId)
      const wanted = t.profileId ?? (own ? p!.profileId : null), able = profiles.filter((x) => x.status === 'ready' && !barred(logins, x)), l = wanted ? profiles.find((x) => x.id === wanted) : lastLogin(able, await this.chosenLogins(r.owner)) ?? able[0]
      if (!l) return await set('pending', wanted ? `That login is no longer configured on ${m.name}.` : `No login is ready on ${m.name}.`)
      const usual = own && (!p!.profileId || p!.profileId === l.id) ? p! : null, model = t.model ?? (usual?.model && l.models.includes(usual.model) ? usual.model : null)
      const thread = await this.create({ id: r.owner }, { machineId: t.machineId, checkoutId: c.id, profileId: l.id, model }, { text: r.prompt, actionId: 'schedule-' + r.id, model, mode: 'default', attachments: [] }, r.permission ?? usual?.permission ?? null, p?.id, r.name)
      await set('started', null, thread)
      if (r.tidy) await this.db.rows(`update threads t set archived=true where t.owner=$1 and t.id<>$2 and not t.pinned and not t.archived and t.id in (select thread_id from schedule_runs where schedule_id=$3 and machine_id=$4)
        and (select count(*) from runs x where x.thread_id=t.id)=1 and not exists (select 1 from queued q where q.thread_id=t.id) and exists (select 1 from runs x where x.thread_id=t.id and x.status='completed')`, [r.owner, thread, r.schedule_id, t.machineId])
      this.poke(r.owner)
    } catch (e: any) {
      if (!e.status) console.error('schedule:', e.message)
      // Offline, busy or not ready may pass. Anything else will not.
      await set([409, 502, 503].includes(e.status) ? 'pending' : 'failed', e.status ? e.message : 'The hub could not start it.')
    }
  }

  // ---------- sending ----------
  private async resolveTarget(user: string, target: Target, needReady = true, q?: Q, effort?: string | null) {
    const m = await this.db.one('select m.* from machines m join machine_access a on a.machine_id=m.id where a.user_id=$1 and m.id=$2 and m.revoked_at is null', [user, target.machineId], q)
    if (!m) return fail(404, 'That machine is not available to you.')
    const box = boxed(target.checkoutId); if (needReady && !box) await this.mustDirect(user, m.id, q)
    const inv = m.inventory as Inventory | null, p = inv?.profiles.find((x) => x.id === target.profileId), c = placeOf(inv, target.checkoutId)
    if (!p) return fail(409, 'That login is no longer configured on the machine.')
    if (!c) return fail(409, target.checkoutId === HOME ? noHome(m.name) : 'The folder of this session is no longer on the machine. If it was a worktree, it was deleted, perhaps with its branch.')
    if (needReady && !this.links.online(m.id)) return fail(409, `${m.name} is offline. Nothing was sent.`)
    if (needReady && box) { const why = noBoxes(m as any); if (why) return fail(409, why) }
    if (needReady && p.status !== 'ready') return fail(409, `${p.label} on ${m.name} is not ready. ${p.fix ?? ''}`.trim())
    if (target.model && !p.models.includes(target.model)) return fail(400, 'That model is not offered by this login.')
    if (effort && !effortsOf(p, target.model).includes(effort)) return fail(400, 'That effort level is not offered by this model.')
    return { m, p, c, label: { machine: m.name, adapter: p.adapter, profile: p.label, model: target.model ?? null, simulated: p.simulated } satisfies TargetLabel }
  }
  /** What the box of a session is made with, as its project says now. */
  private async boxSpec(q: Q, owner: string, project: string | null, login: { id: string; label: string }): Promise<BoxSpec> {
    const p = project ? await this.db.one('select id, repos, image, setup, logins from projects where id=$1', [project], q) : null, why = barred(p?.logins, login); if (why) return fail(403, why)
    return { repos: p?.repos ?? [], image: p?.image ?? null, setup: p?.setup ?? '', logins: p?.logins ?? null, key: p ? boxOf(p.id) : 'free-' + owner }
  }
  private checkPermission(p: Profile, permission: Permission | null | undefined) {
    if (permission && !p.permission) return fail(400, 'Update the daemon on that machine to set permissions.')
  }
  private async addSegment(q: Q, threadId: string, r: Awaited<ReturnType<Service['resolveTarget']>>, model: string | null | undefined, context: string | null, permission: Permission | null = null) {
    const s = (await this.db.one(`insert into segments(thread_id,machine_id,checkout_id,path,branch,adapter,profile_id,profile_label,simulated,model,pending_context,permission,worktree) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) returning id`,
      [threadId, r.m.id, r.c.id, r.c.path, r.c.branch ?? null, r.p.adapter, r.p.id, r.p.label, r.p.simulated, model ?? null, context, permission, r.c.worktree], q))!
    await q.query('insert into thread_machines values ($1,$2) on conflict do nothing', [threadId, r.m.id])
    await q.query('update threads set segment_id=$2 where id=$1', [threadId, s.id])
    return s.id as string
  }

  async create(user: { id: string }, target: Target, msg: Draft, permission: Permission | null = null, projectId?: string | null, name?: string, /** Works in a new worktree of the folder, from a branch or from what the folder is at. */ tree?: { from: string | null; /** What to call it. */ name?: string } | null, /** The sub-session that this becomes. */ sub?: string) {
    const again = await this.db.one('select thread_id from runs where owner=$1 and client_action_id=$2', [user.id, msg.actionId])
    if (again) return again.thread_id as string
    const box = target.checkoutId === BOX
    if (!box && boxed(target.checkoutId)) return fail(400, 'A new session cannot use the box of another one.')
    if (box && sub) return fail(400, 'Sub-sessions cannot run in boxes yet.')
    if (box && tree) return fail(400, 'A session in a box cannot start in a worktree. It has its own copy of the repositories.')
    const base = await this.resolveTarget(user.id, target, true, undefined, msg.effort)
    this.checkPermission(base.p, permission)
    if (projectId) await this.project(user.id, projectId)
    const first = msg.text.trim() ? null : await this.db.one('select name, mime from attachments where id=$1 and owner=$2', [msg.attachments[0] ?? null, user.id])
    const line = first && !isImage(first) ? first.name as string : msg.text.trim().split('\n')[0]!, title = name ?? ((line.length > 80 ? line.slice(0, 79).trimEnd() + '…' : line) || 'Image')
    const made = tree ? await this.addWorktree(user.id, base, target, msg.actionId, title, tree, projectId) : null
    const run = await this.guard(async () => { const r = made ? await this.resolveTarget(user.id, { ...target, checkoutId: made }, true, undefined, msg.effort) : base; return this.db.tx(async (q) => {
      const t = (await this.db.one('insert into threads(owner,title,parent) values ($1,$2,$3) returning id', [user.id, title, target.checkoutId === HOME ? null : box ? projectId ?? null : projectId ?? await this.projectFor(q, user.id, base.m.id, base.c, target)], q))!
      if (sub && !(await this.db.one(`update subs set thread_id=$2, status='running', note=null where id=$1 and status='queued' returning id`, [sub, t.id], q))) return fail(409, 'This was stopped before it started.')
      await this.addSegment(q, t.id, box ? { ...r, c: { ...r.c, id: boxOf(t.id) } } : r, target.model, null, permission)
      if (target.checkoutId === HOME) await this.audit(user.id, 'system.started', t.id, { machine: base.m.id }, q)
      if (permission) await this.audit(user.id, 'permission', t.id, { permission }, q)
      const run = await this.beginRun(q, user.id, t.id, msg)
      return run.duplicate ? fail(409, 'This message was already sent.') : run // without leaving an empty session behind
    }) }).catch(async (e) => {
      // The same message was sent twice at once: both get the session that the first one has started.
      const same = await this.db.one('select thread_id from runs where owner=$1 and client_action_id=$2', [user.id, msg.actionId]); if (same) return { duplicate: true as const, threadId: same.thread_id as string }
      if (made) await this.links.call(base.m.id, 'handoff.discard', { handoffId: made }).catch(() => {})
      throw e
    })
    if (!run.duplicate) await this.dispatch(run)
    return run.threadId
  }
  /** The id comes from the message, so sending it again after a lost answer finds the worktree that was made. */
  private async addWorktree(user: string, base: Awaited<ReturnType<Service['resolveTarget']>>, target: Target, actionId: string, name: string, tree: { from: string | null; name?: string }, projectId?: string | null) {
    if (base.c.id === HOME) return fail(400, 'Only projects can have worktrees.')
    if (!(base.m.inventory as Inventory).worktrees) return fail(409, `Update the daemon on ${base.m.name} to start in a new worktree.`)
    const mine = await this.projects(user), p = mine.find((p) => projectId ? p.id === projectId : p.machineId === target.machineId && p.checkoutId === target.checkoutId) ?? mine.find((p) => p.key === base.c.projectId)
    return (await this.remote(this.links.call(base.m.id, 'worktree.create', { id: 'wt-' + sha(`${user} ${actionId}`).slice(0, 32), checkoutId: base.c.id, name: name.slice(0, 200), label: tree.name, from: tree.from, setup: setupFor(p) }, 330_000))).checkoutId
  }
  async setupOf(user: string, project: string | null) { return setupFor((await this.projects(user)).find((p) => p.id === project)) }
  async lookWorktree(user: User, machineId: string, checkoutId: string) {
    const { inv, c } = await this.folder(user.id, machineId, checkoutId); await this.mustDirect(user.id, machineId)
    if (!inv?.worktrees) return fail(409, 'Update the daemon on this machine to use worktrees.')
    const r = await this.remote(this.links.call(machineId, 'worktree.look', { checkoutId: c.id }, 90_000))
    await this.folder(user.id, machineId, checkoutId) // access can be removed while the machine is answering
    return r
  }

  async message(user: { id: string }, threadId: string, msg: Draft, queued = false) {
    await this.thread(user.id, threadId)
    if (await this.db.one('select 1 from runs where owner=$1 and client_action_id=$2', [user.id, msg.actionId])) return
    const at = () => this.db.one('select s.* from threads t join segments s on s.id=t.segment_id where t.id=$1', [threadId]), was = (await at())!
    if (!boxed(was.checkout_id)) { await this.mustDirect(user.id, was.machine_id); await this.subs.restore(user.id, threadId); await this.revive(user.id, threadId) }
    const s = (await at())!
    await this.resolveTarget(user.id, { machineId: s.machine_id, checkoutId: s.checkout_id, profileId: s.profile_id, model: msg.model }, true, undefined, msg.effort)
    const run = await this.guard(() => this.db.tx(async (q) => {
      await this.thread(user.id, threadId, q, true)
      await q.query('update segments set model=$2 where id=$1', [s.id, msg.model ?? null])
      // Taking the follow-up and starting its run are one transaction: it can neither be lost nor sent twice.
      if (queued && !(await this.db.one(`delete from queued where thread_id=$1 and message->>'actionId'=$2 returning 1`, [threadId, msg.actionId], q))) return { duplicate: true as const, threadId }
      return this.beginRun(q, user.id, threadId, msg, s.id)
    }))
    if (!run.duplicate) await this.dispatch(run)
  }
  /** Saved for later turns and, if one is running, applied to it now. */
  async setPermission(user: User, threadId: string, permission: Permission) {
    await this.db.tx(async (q) => {
      const t = await this.thread(user.id, threadId, q, true), s = (await this.db.one('select * from segments where id=$1', [t.segment_id], q))!
      this.checkPermission((await this.resolveTarget(user.id, { machineId: s.machine_id, checkoutId: s.checkout_id, profileId: s.profile_id }, false, q)).p, permission)
      await q.query('update segments set permission=$2 where id=$1', [s.id, permission])
      await this.audit(user.id, 'permission', threadId, { permission }, q)
    })
    this.poke(user.id)
    for (let i = 0; ; i++) {
      const r = await this.db.one(`select r.id, r.machine_id, r.generation, s.permission from runs r join segments s on s.id=r.segment_id where r.thread_id=$1 and r.status in ${ACTIVE}`, [threadId])
      if (!r) return
      try { await this.links.call(r.machine_id, 'run.permission', { runId: r.id, generation: r.generation, permission: r.permission }); return } catch (e: any) {
        // The turn may just be starting or ending. Look again before reporting a problem.
        if (!(e instanceof RemoteError) || !this.links.online(r.machine_id) || i >= 8) return fail(502, 'Saved for the next turn, but the machine did not confirm it for the turn that is running. Stop that turn if it matters.')
        await new Promise((ok) => setTimeout(ok, 250))
      }
    }
  }
  private async guard<T>(fn: () => Promise<T>): Promise<T> {
    try { return await fn() } catch (e: any) {
      if (e.constraint === 'one_writer_per_thread') return fail(409, 'A turn is already running in this session.')
      if (e.constraint === 'one_writer_per_checkout') return fail(409, 'Another session is working in this checkout. Wait for it, or start in a new worktree.')
      if (e.constraint === 'runs_owner_client_action_id_key') return fail(409, 'This message was already sent.')
      throw e
    }
  }
  private async beginRun(q: Q, owner: string, threadId: string, msg: Draft, expectSegment?: string) {
    const dup = await this.db.one('select id from runs where owner=$1 and client_action_id=$2', [owner, msg.actionId], q)
    if (dup) return { duplicate: true as const, threadId }
    const t = (await this.db.one('update threads set generation=generation+1, archived=false where id=$1 returning generation, segment_id, parent', [threadId], q))!
    if (this.deleting.has(threadId)) return fail(409, 'This session is being deleted.')
    if (expectSegment && t.segment_id !== expectSegment) return fail(409, 'The destination changed. Review it and send again.')
    if (await this.db.one(`select 1 from handoffs where thread_id=$1 and status='transferring'`, [threadId], q)) return fail(409, 'A handoff is in progress.')
    const s = (await this.db.one('select * from segments where id=$1', [t.segment_id], q))!, box = boxed(s.checkout_id) ? await this.boxSpec(q, owner, t.parent, { id: s.profile_id, label: s.profile_label }) : undefined
    const r = (await this.db.one(`insert into runs(thread_id,segment_id,machine_id,checkout_id,owner,generation,client_action_id,status) values ($1,$2,$3,$4,$5,$6,$7,'dispatching') returning id`,
      [threadId, s.id, s.machine_id, s.checkout_id, owner, t.generation, msg.actionId], q))!
    const files = await this.claim(q, owner, threadId, msg.attachments, s.machine_id)
    const ev = (await this.append(q, threadId, r.id, written(msg, files)))!
    if (msg.subs) await q.query('update subs set told=true, asked=false where id=any($1)', [msg.subs])
    return { duplicate: false as const, threadId, owner, ev, s, box, runId: r.id as string, generation: t.generation as number, msg, files }
  }
  private async dispatch(r: Extract<Awaited<ReturnType<Service['beginRun']>>, { duplicate: false }>) {
    this.publish(r.owner, r.threadId, [r.ev]); this.poke(r.owner)
    const s = r.s, m = (await this.db.one(`select m.inventory->'subs' as able, exists(select 1 from subs where thread_id=$2) as sub from machines m where m.id=$1`, [s.machine_id, r.threadId]))!
    const prompt = (s.pending_context ? `${s.pending_context}\n\n# Current instruction from the user\n\n${r.msg.text}` : r.msg.text) + (m.sub && r.generation === 1 ? '\n\n' + NOTE : '')
    try {
      const contents = await this.contents(r.files); if (r.box) await this.keeping.get(s.machine_id) // the machine may be deleting boxes it was not told about
      await this.links.call(s.machine_id, 'run.start', { runId: r.runId, threadId: r.threadId, generation: r.generation, checkoutId: s.checkout_id, profileId: s.profile_id, model: s.model, nativeId: s.native_id, prompt, mode: r.msg.mode, effort: r.msg.effort, permission: s.permission, ...contents, ...(m.able && !m.sub && r.msg.mode !== 'plan' && s.checkout_id !== HOME && !r.box ? { tools: true } : {}), ...(r.box ? { box: r.box } : {}) })
      await this.db.rows(`update runs set status='running' where id=$1 and status='dispatching'`, [r.runId])
      // A stop that came before the machine knew of the turn did nothing there.
      if (await this.db.one(`select 1 from runs where id=$1 and cancel_requested and status in ${ACTIVE}`, [r.runId])) await this.links.call(s.machine_id, 'run.cancel', { runId: r.runId, generation: r.generation }).catch(() => {})
      await this.enforce(r.owner) // access may have changed between the check and the launch
    } catch (e: any) {
      if (e instanceof UncertainError) await this.db.rows(`update runs set status='unknown' where id=$1 and status='dispatching'`, [r.runId]) // reconciled when the daemon returns
      else if (e instanceof RemoteError) { if (r.msg.subs) await this.db.rows('update subs set told=false where id=any($1)', [r.msg.subs]); await this.conclude(r.runId, 'rejected', 'failed', { code: 'rejected', message: e.message, recovery: 'Nothing ran. Fix the cause and send again.' }) }
      else throw e
    }
    this.poke(r.owner)
  }

  /** As the daemon gets them: images for the model itself, other files for the disk. */
  private async contents(files: Attachment[]) {
    const all = files.length ? (await this.db.rows('select name, mime, data from attachments where id = any($1) order by array_position($1, id)', [files.map((f) => f.id)])).map((f) => ({ name: f.name as string, mime: f.mime as string, data: f.data.toString('base64') as string })) : []
    const images = all.filter(isImage).map((f) => ({ ...f, mime: f.mime as ImageType })), rest = all.filter((f) => !isImage(f)).map(({ name, data }) => ({ name, data }))
    return { images, ...(rest.length ? { files: rest } : {}) }
  }
  private async claim(q: Q, owner: string, threadId: string, ids: string[], machineId: string): Promise<Attachment[]> {
    if (!ids.length) return []
    const got = await this.db.rows<Attachment>('update attachments set thread_id=$3 where id = any($1::uuid[]) and owner=$2 and (thread_id is null or thread_id=$3) returning id, name, mime, size', [ids, owner, threadId], q)
    if (got.length !== new Set(ids).size) return fail(409, 'An attached file is no longer available. Attach it again.')
    if (got.reduce((n, f) => n + f.size, 0) > LIMITS.attachTotal) return fail(413, 'The attachments of a message can be up to 12 MB together.')
    if (!got.every(isImage)) { const m = (await this.db.one(`select name, inventory->'files' as able from machines where id=$1`, [machineId], q))!; if (!m.able) return fail(409, `Update the daemon on ${m.name} to attach files other than images.`) }
    return ids.map((id) => got.find((g) => g.id === id)!)
  }

  // ---------- follow-ups ----------
  async queue(user: { id: string }, threadId: string, msg: Draft) {
    await this.db.tx(async (q) => {
      const t = await this.thread(user.id, threadId, q, true)
      if ((await this.db.one('select count(*)::int as n from queued where thread_id=$1', [threadId], q))!.n >= 20) return fail(409, 'Twenty messages are waiting already.')
      const s = (await this.db.one('select machine_id, checkout_id from segments where id=$1', [t.segment_id], q))!; if (!boxed(s.checkout_id)) await this.mustDirect(user.id, s.machine_id, q)
      const files = await this.claim(q, user.id, threadId, msg.attachments, s.machine_id)
      await q.query('insert into queued(thread_id,owner,segment_id,message) values ($1,$2,$3,$4) on conflict do nothing', [threadId, user.id, t.segment_id, { ...msg, files }])
    })
    // Most are with the agent at once, so they are not shown as waiting first.
    const sent = this.drain(threadId); sent.catch(() => {})
    await Promise.race([sent, new Promise((r) => setTimeout(r, 300))]); this.poke(user.id)
    await sent
  }
  async unqueue(user: User, threadId: string, actionId: string) {
    await this.thread(user.id, threadId)
    await this.db.rows(`delete from queued qd where thread_id=$1 and message->>'actionId'=$2 and not exists (select 1 from runs r where r.id=qd.given and r.status in ${ACTIVE})`, [threadId, actionId])
    if (await this.db.one(`select 1 from queued where thread_id=$1 and message->>'actionId'=$2`, [threadId, actionId])) return fail(409, 'The agent already has this message.')
    this.poke(user.id)
  }
  /** Explicit "send now" for those that were paused, on the current destination. The first one starts a turn, which then gets the others. */
  async sendQueued(user: User, threadId: string) {
    const t = await this.thread(user.id, threadId), r = await this.db.one('select message from queued where thread_id=$1 order by id limit 1', [threadId]); if (!r) return
    await this.message(user, threadId, r.message, true)
    await this.db.rows('update queued set paused=null, segment_id=$2 where thread_id=$1', [threadId, t.segment_id]); await this.drain(threadId)
  }
  private draining = new Map<string, Promise<void>>()
  /** Hands follow-ups to the turn that runs, or starts the next one with the first of them. One at a time per session, which keeps their order. */
  drain(threadId: string): Promise<void> {
    const p = (this.draining.get(threadId) ?? Promise.resolve()).catch(() => {}).then(() => this.drainNow(threadId))
    this.draining.set(threadId, p); const gone = () => { if (this.draining.get(threadId) === p) this.draining.delete(threadId) }; p.then(gone, gone)
    return p
  }
  private async drainNow(threadId: string): Promise<void> {
    const l = await this.db.rows(`select qd.*, t.segment_id as current, r.id as run, r.machine_id, r.checkout_id, r.generation, r.resume, r.cancel_requested, r.status as last from queued qd join threads t on t.id=qd.thread_id left join lateral (select * from runs where thread_id=t.id order by generation desc limit 1) r on true where qd.thread_id=$1 and paused is null order by qd.id`, [threadId]), r = l[0]
    if (!r || r.resume || ['dispatching', 'unknown'].includes(r.last)) return
    if (r.last === 'running') {
      if (r.cancel_requested) return
      await this.thread(r.owner, threadId); if (!boxed(r.checkout_id) && !(await this.direct(r.owner, r.machine_id))) return // about to be stopped
      // The daemon reports `said` once the agent has read one, which takes it out of here. Until then it stays, and if the turn ends first, it is treated like any other.
      for (const x of l) {
        if (x.given === r.run) continue
        if (x.segment_id !== r.current) return
        const m = x.message as Draft & { files: Attachment[] }
        try { await this.links.call(r.machine_id, 'run.say', { runId: r.run, generation: r.generation, actionId: m.actionId, text: m.text, model: m.model, mode: m.mode, effort: m.effort, ...await this.contents(m.files) }) } catch (e) {
          if (e instanceof RemoteError || e instanceof UncertainError) return // it cannot take one now: sent later, or after the turn
          throw e
        }
        if (await this.db.one('update queued set given=$2 where id=$1 returning 1', [x.id, r.run])) this.poke(r.owner)
      }
      return
    }
    let why = r.current !== r.segment_id ? 'The destination changed.' : r.last !== 'completed' ? 'The previous turn did not complete.' : ''
    if (!why) try { return await this.message({ id: r.owner }, threadId, r.message, true) } catch (e: any) { why = e.getResponse ? e.message : 'It could not be sent.' }
    await this.db.rows('update queued set paused=$2 where id=any($1)', [l.map((x) => x.id), why]); this.poke(r.owner)
  }
  async drainAll() { for (const r of await this.db.rows(`select distinct qd.thread_id from queued qd where paused is null and not exists (select 1 from runs r where r.thread_id=qd.thread_id and (r.status in ('dispatching','unknown') or (r.status='running' and r.id=qd.given)))`)) await this.drain(r.thread_id) }

  /** Has the machine look for projects again. Older daemons would drop the connection over an unknown request, so they are not asked. */
  async scanProjects(user: User, machineId: string) { if (await this.findsProjects(user, machineId)) await this.remote(this.links.call(machineId, 'projects.scan', {})) }
  async folders(user: User, machineId: string, path: string) {
    await this.mustDirect(user.id, machineId); if (!(await this.findsProjects(user, machineId))) return fail(409, 'Folders on this machine cannot be browsed. Update its daemon, or check its projects folder.')
    return this.remote(this.links.call(machineId, 'folders.list', { path }))
  }
  async createFolder(user: User, machineId: string, b: { name: string; in: string }) {
    await this.mustDirect(user.id, machineId); if (!(await this.findsProjects(user, machineId))) return fail(409, 'Folders cannot be created on this machine. Update its daemon, or check its projects folder.')
    await this.remote(this.links.call(machineId, 'folders.create', b))
    await this.audit(user.id, 'folder.created', machineId, b)
  }
  async createProject(user: User, machineId: string, b: { name: string; in: string }) {
    await this.mustDirect(user.id, machineId); if (!(await this.findsProjects(user, machineId))) return fail(409, 'Projects cannot be created on this machine. Update its daemon, or check its projects folder.')
    const r = await this.remote(this.links.call(machineId, 'projects.create', b))
    await this.audit(user.id, 'project.created', machineId, b)
    return r
  }
  private async findsProjects(user: User, machineId: string) {
    if (!(await this.canUse(user.id, machineId))) return fail(404, 'Not found.')
    return !!(await this.db.one('select inventory from machines where id=$1', [machineId]))?.inventory?.folder
  }
  async files(user: User, machineId: string, checkoutId: string, query: string) {
    if (!(await this.canUse(user.id, machineId))) return fail(404, 'Not found.')
    if (checkoutId === BOX) return { files: [] } // made with the first message
    if (!boxed(checkoutId)) await this.mustDirect(user.id, machineId)
    else if (!(await this.db.one(`select 1 from threads t join segments s on s.id=t.segment_id where ${VISIBLE} and s.machine_id=$2 and s.checkout_id=$3`, [user.id, machineId, checkoutId]))) return fail(404, 'Not found.')
    return this.remote(this.links.call(machineId, 'files.search', { checkoutId, query }))
  }

  /** Sessions whose box is being deleted. No turn starts in them meanwhile. */
  private deleting = new Set<string>()
  /** Removes the hub's record: messages, images and history. Files and native sessions on machines are not touched, except that a box goes along: now, or once its machine is back.
   * Returns what would be lost in the box instead, if there is something and it is not forced. */
  async remove(user: User, threadId: string, force = false): Promise<BoxRepo[] | null> {
    await this.thread(user.id, threadId)
    if (this.deleting.has(threadId)) return fail(409, 'This session is being deleted already.')
    const idle = async (q: Q) => {
      const t = await this.thread(user.id, threadId, q, true)
      if (await this.db.one(`select 1 from runs where thread_id=$1 and status in ${ACTIVE}`, [t.id], q)) return fail(409, 'A turn is still running. Stop it before deleting the session.')
      if (await this.db.one(`select 1 from handoffs where thread_id=$1 and status='transferring'`, [t.id], q)) return fail(409, 'This session is moving. Try again when that has finished.')
      return t
    }
    this.deleting.add(threadId)
    try {
      await this.db.tx(idle) // waits for a message that is just being sent, and then sees its turn
      const s = (await this.db.one('select s.machine_id, s.checkout_id, m.inventory from threads t join segments s on s.id=t.segment_id join machines m on m.id=s.machine_id where t.id=$1', [threadId]))!
      let box: 'deleted' | 'later' | null = boxed(s.checkout_id) ? 'later' : null
      if (box && this.links.online(s.machine_id) && (s.inventory as Inventory | null)?.boxes?.ready) {
        const r = await this.remote(this.links.call(s.machine_id, 'box.delete', { thread: threadId, force }, 120_000)).catch((e) => force && e.status === 502 ? null : Promise.reject(e))
        if (r && !r.gone && !force) return r.repos
        if (r?.gone) box = 'deleted'
      }
      await this.db.tx(async (q) => {
        const t = await idle(q)
        await q.query(`update subs set status='stopped', note='The user deleted it.' where thread_id=$1 and status not in ('merged','empty')`, [t.id])
        await this.db.rows('delete from threads where id=$1', [t.id], q)
        await this.audit(user.id, 'thread.deleted', t.id, box && { box, force }, q)
      })
      if (box === 'later') this.swept.delete(s.machine_id)
    } finally { this.deleting.delete(threadId) }
    void this.moves.tidy({ thread: threadId }) // where it was before
    for (const c of this.clients) if (c.user.id === user.id && c.subs.delete(threadId)) this.send(c, { t: 'removed', threadId })
    this.poke(user.id); return null
  }
  /** Machines that know which boxes to keep, and those being told. */
  private swept = new Set<string>(); private keeping = new Map<string, Promise<void>>()
  /** Has a machine delete the boxes of sessions that were deleted while it was away. What is missing in the list is deleted, so it is complete or not sent at all, and turns in new boxes wait until the machine is done. */
  private keepBoxes(id: string): Promise<void> {
    const now = this.keeping.get(id); if (now || this.swept.has(id)) return now ?? Promise.resolve()
    this.swept.add(id)
    const p = (async () => {
      if (!((await this.db.one('select inventory from machines where id=$1', [id]))?.inventory as Inventory | null)?.boxes?.ready) { this.swept.delete(id); return }
      // All sessions of all people. A machine that was disconnected and enrolled again still has the boxes from before under its old entry, so those are in it too.
      const most = 100_000, l = await this.db.rows(`select distinct s.thread_id from segments s join machines m on m.id=s.machine_id where s.checkout_id like 'box:%' and (m.id=$1 or m.revoked_at is not null) limit $2`, [id, most + 1])
      if (l.length > most) return console.error('boxes: too many sessions to tell a machine which boxes to keep')
      await this.links.call(id, 'box.keep', { threads: l.map((x) => x.thread_id) }, 600_000)
    })().catch((e) => console.error('boxes:', e.message)).finally(() => this.keeping.delete(id))
    this.keeping.set(id, p); return p
  }
  /** Ends what still runs in the box, such as servers. The next turn starts it again. */
  async stopBox(user: User, threadId: string) {
    const t = await this.thread(user.id, threadId), s = (await this.db.one('select s.machine_id, s.checkout_id, m.name, m.inventory from segments s join machines m on m.id=s.machine_id where s.id=$1', [t.segment_id]))!
    if (!boxed(s.checkout_id)) return fail(409, 'This session does not run in a box.')
    if (await this.db.one(`select 1 from runs where thread_id=$1 and status in ${ACTIVE}`, [t.id])) return fail(409, 'A turn is still running. Stop it first.')
    if (await this.db.one(`select 1 from handoffs where thread_id=$1 and status='transferring'`, [t.id])) return fail(409, 'This session is moving. Try again when that has finished.')
    if (!this.links.online(s.machine_id)) return fail(409, `${s.name} is offline.`)
    const why = noBoxes(s as any); if (why) return fail(409, why)
    await this.remote(this.links.call(s.machine_id, 'box.stop', { thread: t.id }, 60_000))
  }

  async stop(user: { id: string }, threadId: string) {
    await this.thread(user.id, threadId)
    const r = await this.db.one(`update runs set cancel_requested=true where thread_id=$1 and status in ${ACTIVE} returning *`, [threadId])
    if (!r) { for (const x of await this.db.rows('select r.* from runs r join threads t on t.id=r.thread_id and t.generation=r.generation where r.thread_id=$1 and r.resume', [threadId])) await this.restarts.leave(x); return { stopped: true } }
    try { await this.links.call(r.machine_id, 'run.cancel', { runId: r.id, generation: r.generation }) } catch { return { stopped: false } }
    return { stopped: true }
  }

  async decide(user: User, approvalId: string, decision: 'allow' | 'deny', extra: { message?: string | null; answers?: Record<string, string> | null } = {}) {
    const a = await this.db.one('select * from approvals where id=$1', [approvalId])
    if (!a) return fail(404, 'This request no longer exists.')
    await this.thread(user.id, a.thread_id)
    const r = await this.db.one('select r.*, t.generation as current from runs r join threads t on t.id=r.thread_id where r.id=$1', [a.run_id])
    if (!(await this.canUse(user.id, r.machine_id))) return fail(404, 'This request no longer exists.')
    if (!boxed(r.checkout_id)) await this.mustDirect(user.id, r.machine_id)
    if (r.current !== a.generation) return fail(410, 'This request belongs to an earlier turn.')
    if (!this.links.online(r.machine_id)) return fail(409, 'The machine is offline. The decision was not sent.')
    // First device wins.
    const won = await this.db.one(`update approvals set status='deciding', decided_by=$2 where id=$1 and status='pending' and expires_at>now() returning id`, [approvalId, user.id])
    if (!won) return fail(410, a.expires_at < Date.now() ? 'This request expired.' : 'This request was already answered.')
    this.poke(user.id)
    try { await this.links.call(r.machine_id, 'approval.resolve', { runId: r.id, generation: a.generation, approvalId, decision, ...extra }) } catch (e: any) {
      if (e instanceof RemoteError) { await this.db.rows(`update approvals set status='expired' where id=$1 and status='deciding'`, [approvalId]); this.poke(user.id); return fail(410, e.message) }
      return fail(502, 'The connection dropped while sending. The result will appear when the machine reconnects.')
    }
    await this.audit(user.id, 'approval.' + decision, approvalId, { run: r.id })
  }

  async remote<T>(p: Promise<T>): Promise<T> {
    try { return await p } catch (e: any) { if (e instanceof RemoteError || e instanceof UncertainError) return fail(502, e.message); throw e }
  }
  async diff(user: User, threadId: string, tree?: string) {
    await this.thread(user.id, threadId)
    const s = (await this.db.one('select s.* from threads t join segments s on s.id=t.segment_id where t.id=$1', [threadId]))!
    if (await this.db.one('select 1 from subs where thread_id=$1 and clean', [threadId])) return fail(409, 'Its worktree was deleted, because nothing in it was left to merge. The changes are in the session that started this one.')
    const inv = (await this.db.one('select inventory from machines where id=$1', [s.machine_id]))?.inventory as Inventory | null
    if (s.worktree && !tree && inv && !inv.checkouts.some((c) => c.id === s.checkout_id)) return fail(409, 'The worktree of this session was deleted. Your next message makes a new one.')
    if (tree && !inv?.made?.some((m) => m.thread === threadId && m.path === tree)) return fail(404, 'This worktree does not exist any more.')
    const d = await this.remote(this.links.call(s.machine_id, 'checkout.diff', { checkoutId: s.checkout_id, tree }))
    await this.thread(user.id, threadId) // access can be removed while the machine is answering
    return d
  }

  // ---------- handoff ----------
  async prepareHandoff(user: User, threadId: string, dest: { machineId: string; profileId: string; model?: string | null }): Promise<HandoffPreview> {
    const asked = new Date(), t = await this.thread(user.id, threadId)
    if (await this.db.one(`select 1 from runs where thread_id=$1 and status in ${ACTIVE}`, [threadId])) return fail(409, 'A turn is still running. Wait for it or stop it first.')
    const s = (await this.db.one('select s.*, m.name as machine, m.inventory from segments s join machines m on m.id=s.machine_id where s.id=$1', [t.segment_id]))!
    const m = await this.db.one('select m.* from machines m join machine_access a on a.machine_id=m.id where a.user_id=$1 and m.id=$2 and m.revoked_at is null', [user.id, dest.machineId])
    const p = (m?.inventory as Inventory | null)?.profiles.find((x) => x.id === dest.profileId)
    if (!m || !p) return fail(404, 'That destination is not available to you.')
    if (dest.model && !p.models.includes(dest.model)) return fail(400, 'That model is not offered by this login.')
    const sameHost = m.id === s.machine_id, free = s.checkout_id === HOME, box = boxed(s.checkout_id), goes = box && !sameHost, sameLogin = sameHost && p.id === s.profile_id
    if (!box) await this.mustDirect(user.id, m.id)
    const from: TargetLabel = { machine: s.machine, adapter: s.adapter, profile: s.profile_label, model: s.model, simulated: s.simulated }
    const to: TargetLabel = { machine: m.name, adapter: p.adapter, profile: p.label, model: dest.model ?? null, simulated: p.simulated }
    const blockers: string[] = []
    let insp: Inspection | null = null, size: HandoffPreview['box']
    const look = async (): Promise<string[]> => {
      const src = { name: s.machine as string, inventory: s.inventory as Inventory | null }, old = (x: typeof src) => x.inventory?.boxes && !x.inventory.moves ? `Update the daemon on ${x.name} to move sessions in boxes.` : ''
      const why = [this.links.online(s.machine_id) ? '' : `${s.machine} is offline, so the box cannot be moved.`, noBoxes(src) ?? '', old(src), old(m as any)]; if (blockers.length || why.some(Boolean) || noBoxes(m as any)) return why
      try {
        const [here, there] = await Promise.all([this.links.call(s.machine_id, 'box.look', { thread: t.id }, 20 * 60_000), this.links.call(m.id, 'box.look', {})]); size = { bytes: here.bytes, left: here.left }
        return there.free !== undefined && here.bytes * 1.05 > there.free ? [`${m.name} has not enough disk space: the box needs about ${gb(here.bytes)}, and ${gb(there.free)} are free.`] : []
      } catch (e: any) { if (e instanceof RemoteError || e instanceof UncertainError) return [e.message]; throw e }
    }
    if (p.status !== 'ready') blockers.push(`${p.label} on ${m.name} is not ready. ${p.fix ?? ''}`.trim())
    if (!this.links.online(m.id)) blockers.push(`${m.name} is offline.`)
    // On the same machine a box stays as it is, with all its files and logins, so there is nothing to look at.
    if (box) blockers.push(noBoxes(m as any) ?? '', barred((await this.db.one('select logins from projects where id=$1', [t.parent]))?.logins, p) ?? '', ...(goes ? await look() : []))
    // Without a project there are no files to move, so the machine it was on is not needed.
    else if (free && !sameHost) { if (!placeOf(m.inventory, HOME)) blockers.push(noHome(m.name)) }
    else if (!this.links.online(s.machine_id)) blockers.push(sameHost ? '' : `${s.machine} is offline, so its files cannot be verified or moved.`)
    else {
      insp = await this.remote(this.links.call(s.machine_id, 'handoff.inspect', { checkoutId: s.checkout_id }))
      if (!sameHost) {
        blockers.push(...insp.blockers)
        if (insp.head && this.links.online(m.id)) blockers.push(...(await this.remote(this.links.call(m.id, 'handoff.check', { projectId: insp.projectId, base: insp.head }))).blockers)
      }
    }
    // Another login of the same agent can go on with the conversation itself. Only where that is impossible does it get a summary.
    const carry = box ? s.native_id && p.adapter === s.adapter && p.simulated === s.simulated : sameHost && !sameLogin && s.native_id && p.adapter === s.adapter && m.inventory.carry && this.links.online(m.id) && (await this.remote(this.links.call(m.id, 'handoff.carry', { from: s.profile_id, to: p.id, nativeId: s.native_id, copy: false }))).possible
    const mode = (sameLogin && s.native_id) || carry ? 'native' : 'portable'
    const built = buildContext(await this.events(threadId), `${from.adapter} (${from.profile}) on ${from.machine}${free && !sameHost ? `, without a project. It continues on another machine, ${to.machine}, and no files came along` : ''}${goes ? `, in a box. The box has moved to another machine, ${to.machine}, with all its files. Folders that can be made again, such as node_modules, stayed behind` : box ? ', in a box. You work in the same box, with the same files' : ''}`, insp)
    await this.thread(user.id, threadId)
    const crosses = [...(from.adapter !== to.adapter ? [`provider: ${to.adapter === 'codex' ? 'OpenAI' : 'Anthropic'} will receive this context`] : from.profile !== to.profile ? [`account: ${to.profile} will receive ${mode === 'native' ? 'the whole conversation' : 'this context'}`] : []), ...(sameHost ? [] : [free ? `machine: ${to.machine} will receive this context, but no files` : goes ? `machine: the box moves to ${to.machine}, with all its files and the conversation` : `machine: files move to ${to.machine}`])]
    const preview: Omit<HandoffPreview, 'id'> = { mode, sameHost, from, to, blockers: blockers.filter(Boolean), context: mode === 'native' ? '' : built.context, omitted: mode === 'native' ? [] : built.omitted, inspection: insp, destination: sameHost || box ? s.path : free ? m.inventory.home ?? '' : 'New worktree', crosses, ...(size ? { box: size } : {}) }
    // Previews can overlap while the user changes the selection. One that was asked for earlier must not cancel a later one.
    await this.db.rows(`update handoffs set status='cancelled' where thread_id=$1 and status='ready' and created_at < $2`, [threadId, asked])
    const h = (await this.db.one(`insert into handoffs(thread_id,owner,segment_id,generation,target,mode,preview,status,created_at) values ($1,$2,$3,$4,$5,$6,$7,'ready',$8) returning id`,
      [threadId, user.id, s.id, t.generation, { ...dest, checkoutId: s.checkout_id }, mode, preview, asked]))!
    return { id: h.id, ...preview }
  }

  private async handoff(user: User, id: string) {
    const h = await this.db.one('select * from handoffs where id=$1 and owner=$2', [id, user.id])
    if (!h) return fail(404, 'This handoff no longer exists.')
    await this.thread(user.id, h.thread_id)
    return h
  }

  async commitHandoff(user: User, id: string, input: Draft & { context: string; untracked: string[] }) {
    const h = await this.handoff(user, id)
    if (h.status === 'done') return // idempotent retry
    const pv = h.preview as HandoffPreview, src = (await this.db.one('select * from segments where id=$1', [h.segment_id]))!
    if (pv.blockers.length) return fail(409, pv.blockers[0]!)
    if (!(await this.canUse(user.id, h.target.machineId))) return fail(404, 'That destination is not available to you.')
    const box = boxed(src.checkout_id); if (!box) await this.mustDirect(user.id, h.target.machineId)
    // Claim: one attempt at a time, only if the thread has not moved since the preview.
    const claimed = await this.db.tx(async (q) => {
      const t = await this.thread(user.id, h.thread_id, q, true)
      if (t.generation !== h.generation || t.segment_id !== h.segment_id || await this.db.one(`select 1 from runs where thread_id=$1 and status in ${ACTIVE}`, [t.id], q)) return false
      return !!(await this.db.one(`update handoffs set status='transferring', error=null where id=$1 and status in ('ready','failed') returning id`, [id], q))
    })
    if (!claimed) return fail(409, 'The session changed since this preview. Review it again.')
    this.poke(user.id)
    let checkoutId = src.checkout_id, prepared = false; const free = checkoutId === HOME
    try {
      if (!pv.sameHost && !free && !box) {
        const chosen = new Set(pv.inspection!.untracked.filter((f) => !f.blocked).map((f) => f.path))
        if (input.untracked.some((f) => !chosen.has(f))) throw new RemoteError('An untracked file in the selection was not part of the preview.')
        const bundle = await this.links.call(src.machine_id, 'handoff.export', { checkoutId: src.checkout_id, digest: pv.inspection!.digest, untracked: input.untracked }, 60_000)
        if ((await this.handoff(user, id)).status !== 'transferring') throw new RemoteError('The handoff was cancelled.')
        prepared = true
        checkoutId = (await this.links.call(h.target.machineId, 'handoff.prepare', { handoffId: id, bundle }, 60_000)).checkoutId
      } else if (pv.sameHost && !box) {
        const now = await this.links.call(src.machine_id, 'handoff.inspect', { checkoutId: src.checkout_id })
        if (now.digest !== pv.inspection?.digest) throw new RemoteError('Files changed since the preview. Review again.')
        if (h.mode === 'native' && src.profile_id !== h.target.profileId && !(await this.links.call(src.machine_id, 'handoff.carry', { from: src.profile_id, to: h.target.profileId, nativeId: src.native_id, copy: true }, 60_000)).possible) throw new RemoteError('The conversation is no longer on this machine. Review again.')
      }
      const target: Target = { machineId: h.target.machineId, profileId: h.target.profileId, model: h.target.model, checkoutId }
      const commit = (moved?: (q: Q) => Promise<unknown>) => this.db.tx(async (q) => {
        const t = await this.thread(user.id, h.thread_id, q, true)
        const r = await this.resolveTarget(user.id, target, true, q); if (box) await this.boxSpec(q, user.id, t.parent, r.p)
        if (!(await this.db.one(`update handoffs set status='done' where id=$1 and status='transferring' returning id`, [id], q))) throw new RemoteError('The handoff was cancelled.')
        const seg = await this.addSegment(q, t.id, r, target.model, h.mode === 'native' ? null : input.context, src.machine_id === target.machineId && src.profile_id === target.profileId ? src.permission : null)
        if (h.mode === 'native') await q.query('update segments set native_id=$2 where id=$1', [seg, src.native_id])
        await q.query('update handoffs set new_segment_id=$2 where id=$1', [id, seg]); await this.choseLogin(user.id, target.profileId, q); await moved?.(q)
        await this.audit(user.id, 'handoff', t.id, { from: pv.from, to: pv.to }, q)
        return this.append(q, t.id, null, {
          type: 'boundary', from: pv.from, to: pv.to, mode: h.mode, context: h.mode === 'native' ? '' : input.context,
          files: pv.sameHost || free || box ? 0 : pv.inspection!.files.length + input.untracked.length,
          provenance: h.mode === 'native' ? src.profile_id === h.target.profileId ? 'Resumed the exact native session.' : 'The whole conversation came along.' : `Context built from this session's history${input.context === pv.context ? '' : ' and edited by you'}. ${free ? pv.sameHost ? 'Same home directory.' : 'No files were moved.' : box ? pv.sameHost ? 'Same box.' : 'The box came along.' : pv.sameHost ? 'Same checkout.' : `Changes verified in a new worktree at ${pv.inspection!.head!.slice(0, 8)}.`}`,
        })
      })
      let ev: ThreadEvent | null
      if (box && !pv.sameHost) {
        const t = await this.thread(user.id, h.thread_id), spec = await this.boxSpec(this.db.pool, user.id, t.parent, { id: h.target.profileId, label: pv.to.profile })
        // The handoff can be cancelled until the last moment, as `commit` asks for that once more.
        ev = await this.moves.go({ thread: t.id, source: src.machine_id, target: target.machineId, box: spec }, async () => (await this.handoff(user, id)).status === 'transferring', commit)
        void this.links.call(src.machine_id, 'box.stop', { thread: t.id }, 60_000).catch(() => {}) // otherwise it ends by itself after a while
      } else ev = await commit()
      this.publish(user.id, h.thread_id, [ev!]); this.poke(user.id)
    } catch (e: any) {
      const cancelled = (await this.db.one(`update handoffs set status='failed', error=$2 where id=$1 and status='transferring' returning id`, [id, e.message])) === undefined
      // The source stays selected. Anything built on the target is removed (idempotent).
      if (prepared) this.links.call(h.target.machineId, 'handoff.discard', { handoffId: id }).catch(() => {})
      this.poke(user.id)
      if (e.getResponse) throw e
      return fail(409, `${cancelled ? 'The handoff was cancelled.' : e.message} The session is still on ${pv.from.machine}.`)
    }
    if (input.text.trim()) await this.message(user, h.thread_id, { ...input, model: h.target.model })
  }
  async cancelHandoff(user: User, id: string) {
    await this.handoff(user, id)
    const h = await this.db.one(`update handoffs set status='cancelled' where id=$1 and status in ('ready','transferring','failed') returning thread_id`, [id]); if (h) await this.moves.cancel(h.thread_id)
  }

  // ---------- administration ----------
  async disconnectMachine(admin: User, id: string) {
    const m = await this.db.one('update machines set revoked_at=now() where id=$1 and revoked_at is null returning name', [id])
    if (!m) return fail(404, 'Unknown machine.')
    this.links.drop(id, 4401, 'machine disconnected by administrator')
    await this.audit(admin.id, 'machine.disconnect', id)
    for (const r of await this.db.rows(`select id from runs where machine_id=$1 and status in ${ACTIVE}`, [id]))
      await this.conclude(r.id, 'quarantined', 'interrupted', { code: 'machine_removed', message: `${m.name} was disconnected by an administrator. Its final state is unverified.` })
    this.pokeMachine(id)
  }
}
export type { Client }
