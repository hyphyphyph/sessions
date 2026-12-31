import { randomUUID } from 'node:crypto'
import type { WebSocket } from 'ws'
import { effortsOf, imageType, LIMITS, type Attachment, type Checkout, type Mode, type Permission, type Profile } from '../protocol/index.ts'
import type { DaemonEvent, EventBody, HandoffPreview, Inspection, Inventory, MachineView, ProjectView, RunOutcome, Target, TargetLabel, ThreadEvent, ThreadSummary, ToBrowser } from '../protocol/index.ts'
import type { Config } from './config.ts'
import type { Db, Q } from './db.ts'
import { Links, RemoteError, UncertainError } from './links.ts'
import { buildContext } from './context.ts'
import { fail } from './util.ts'
import type { User } from './auth.ts'

const ACTIVE = `('dispatching','running','unknown')`
/** A thread is visible to its owner only while they hold access to every machine it ever used. */
const VISIBLE = `t.owner=$1 and not exists (select 1 from thread_machines tm where tm.thread_id=t.id
  and not exists (select 1 from machine_access a where a.user_id=$1 and a.machine_id=tm.machine_id))`

/** Everything the composer sends. Attachments are uploaded first and claimed when the message is committed. */
export type Draft = { text: string; actionId: string; model?: string | null; mode: Mode; effort?: string | null; attachments: string[] }
export type ProjectEdit = Pick<ProjectView, 'name' | 'machineId' | 'checkoutId' | 'profileId' | 'model' | 'permission'>
type Client = { ws: WebSocket; user: User; subs: Map<string, { busy: boolean; buffer: ThreadEvent[] }> }

export class Service {
  links: Links
  clients = new Set<Client>()
  constructor(private cfg: Config, public db: Db) {
    this.links = new Links({
      inventory: async (id, inv) => { await db.rows('update machines set inventory=$2, last_seen=now() where id=$1', [id, inv]); this.pokeMachine(id) },
      connected: (id) => this.reconcileMachine(id),
      disconnected: async (id) => {
        await db.rows('update machines set last_seen=now() where id=$1', [id])
        await db.rows(`update runs set status='unknown' where machine_id=$1 and status in ('dispatching','running')`, [id])
        this.pokeMachine(id)
      },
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
  async thread(user: string, id: string, q?: Q, lock = false) {
    const t = await this.db.one(`select t.* from threads t where ${VISIBLE} and t.id=$2 ${lock ? 'for update of t' : ''}`, [user, id], q)
    return t ?? fail(404, 'This session does not exist or is no longer available to you.')
  }
  audit(actor: string | null, action: string, target: string, detail: unknown = null, q?: Q) {
    return this.db.rows('insert into audit(actor,action,target,detail) values ($1,$2,$3,$4)', [actor, action, target, detail], q)
  }

  /** Applied after every grant or identity change, and on a timer for grants that expire. */
  async enforce(userId?: string) {
    const lost = await this.db.rows(`select r.id, r.machine_id, r.generation, r.thread_id, r.owner from runs r where r.status in ${ACTIVE} and not r.cancel_requested and ($1::uuid is null or r.owner=$1)
      and exists (select 1 from thread_machines tm where tm.thread_id=r.thread_id and not exists (select 1 from machine_access a where a.user_id=r.owner and a.machine_id=tm.machine_id))`, [userId ?? null])
    for (const r of lost) {
      await this.db.rows('update runs set cancel_requested=true where id=$1', [r.id])
      await this.db.rows(`update approvals set status='revoked' where run_id=$1 and status='pending'`, [r.id])
      await this.audit(null, 'run.stopped_on_revocation', r.id, { machine: r.machine_id })
      this.links.call(r.machine_id, 'run.cancel', { runId: r.id, generation: r.generation }).catch(() => {}) // retried on reconnect through cancel_requested
    }
    await this.db.rows(`update handoffs h set status='cancelled', error='Access changed.' where status in ('preparing','ready','transferring') and ($1::uuid is null or owner=$1)
      and (not exists (select 1 from machine_access a where a.user_id=h.owner and a.machine_id=(h.target->>'machineId')::uuid)
        or exists (select 1 from thread_machines tm where tm.thread_id=h.thread_id and not exists (select 1 from machine_access a where a.user_id=h.owner and a.machine_id=tm.machine_id)))`, [userId ?? null])
    for (const c of this.clients) {
      if (userId && c.user.id !== userId) continue
      for (const id of [...c.subs.keys()]) {
        if (!(await this.db.one(`select 1 from threads t where ${VISIBLE} and t.id=$2`, [c.user.id, id]))) { c.subs.delete(id); this.send(c, { t: 'removed', threadId: id }) }
      }
      if (userId) this.send(c, { t: 'state' })
    }
  }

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
  async subscribe(c: Client, threadId: string, after: number) {
    const sub = { busy: true, buffer: [] as ThreadEvent[] }
    c.subs.set(threadId, sub)
    try { await this.thread(c.user.id, threadId) } catch { c.subs.delete(threadId); return this.send(c, { t: 'removed', threadId }) }
    let at = after
    for (;;) {
      const ev = await this.events(threadId, at, 500)
      if (c.subs.get(threadId) !== sub) return
      if (ev.length) { this.send(c, { t: 'events', threadId, events: ev }); at = ev.at(-1)!.seq }
      if (ev.length < 500) break
    }
    this.send(c, { t: 'events', threadId, events: sub.buffer.filter((e) => e.seq > at), caughtUp: true })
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
    type Out = { owner: string; events: ThreadEvent[]; state: boolean }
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
        const saved = await this.append(q, e.threadId, e.runId, body, e.id, e.at)
        if (!saved) continue
        if (body.type === 'image') await q.query('insert into attachments(id,owner,thread_id,name,mime,size,data) values ($1,$2,$3,$4,$5,$6,$7)', [body.file.id, t.owner, t.id, body.file.name, body.file.mime, body.file.size, data])
        const out: Out = byThread.get(t.id) ?? { owner: t.owner, events: [], state: false }
        byThread.set(t.id, out); out.events.push(saved)
        const b = e.body
        if (b.type === 'text' || b.type === 'image') continue
        if (b.type === 'run_started') {
          await q.query(`update runs set status='running' where id=$1`, [r.id])
          if (b.nativeId) await q.query('update segments set native_id=$2, pending_context=null where id=$1', [r.segment_id, b.nativeId])
          out.state = true
        } else if (b.type === 'approval_requested') {
          await q.query(`insert into approvals(id,run_id,thread_id,generation,status,expires_at) values ($1,$2,$3,$4,$5,to_timestamp($6/1000.0)) on conflict do nothing`,
            [b.approvalId, r.id, t.id, e.generation, r.cancel_requested ? 'revoked' : 'pending', b.expiresAt])
          out.state = true
        } else if (b.type === 'approval_resolved') { await q.query('update approvals set status=$2 where id=$1 and run_id=$3', [b.approvalId, b.decision, r.id]); out.state = true }
        else if (b.type === 'run_finished') { await this.closeRun(q, r.id, b.status); if (b.nativeId) await q.query('update segments set native_id=$2, pending_context=null where id=$1', [r.segment_id, b.nativeId]); out.state = true }
      }
    })
    for (const [id, o] of byThread) {
      this.publish(o.owner, id, o.events); if (o.state) this.poke(o.owner)
      if (o.events.some((e) => e.body.type === 'run_finished')) void this.drain(id).catch((e) => console.error('queue:', e.message))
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
    if (r) { this.publish(r.owner, r.id, r.ev); this.poke(r.owner); void this.drain(r.id).catch((e) => console.error('queue:', e.message)) }
  }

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
    const rows = await this.db.rows(`select m.*, exists(select 1 from machine_access a where a.user_id=$1 and a.machine_id=m.id) as granted from machines m
      where ($2 and m.revoked_at is null) or exists(select 1 from machine_access a where a.user_id=$1 and a.machine_id=m.id) order by m.name`, [user.id, user.isAdmin])
    return rows.map((m) => ({
      id: m.id, name: m.name, online: this.links.online(m.id), revoked: !!m.revoked_at, lastSeen: m.last_seen, fingerprint: m.fingerprint, granted: m.granted, update: this.updateOf(this.links.online(m.id), m.inventory),
      inventory: m.granted ? m.inventory : m.inventory && { ...m.inventory, checkouts: [], profiles: m.inventory.profiles.map(({ limits: _, ...p }: Profile) => p) },
    }))
  }
  async threads(user: string, search = '', id?: string): Promise<ThreadSummary[]> {
    const rows = await this.db.rows(`select t.*, p.name as project, s.machine_id, s.checkout_id, s.profile_id, s.profile_label, s.adapter, s.simulated, s.model, s.permission, s.path, s.branch, s.pending_context is not null as ctx, qd.message as queued, qd.paused, m.name as machine,
        r.id as run_id, r.status as run_status, r.started_at, exists(select 1 from approvals a where a.thread_id=t.id and a.status='pending' and a.expires_at>now()) as waiting
      from threads t join projects p on p.id=t.parent join segments s on s.id=t.segment_id join machines m on m.id=s.machine_id
      left join queued qd on qd.thread_id=t.id
      left join lateral (select * from runs where thread_id=t.id order by generation desc limit 1) r on true
      where ${VISIBLE} and ($3::uuid is null or t.id=$3) and ($2='' or t.title ilike $2 or p.name ilike $2 or exists(select 1 from events e where e.thread_id=t.id and e.body->>'type'='user_message' and e.body->>'text' ilike $2))
      order by t.updated_at desc limit 500`, [user, search && '%' + search.replace(/[\\%_]/g, '\\$&') + '%', id ?? null])
    return rows.map((t) => {
      const active = ['dispatching', 'running', 'unknown'].includes(t.run_status)
      return {
        id: t.id, title: t.title, project: t.project, projectId: t.parent, pinned: t.pinned, archived: t.archived, updatedAt: t.updated_at, path: t.path, branch: t.branch, permission: t.permission,
        target: { machineId: t.machine_id, checkoutId: t.checkout_id, profileId: t.profile_id, model: t.model },
        label: { machine: t.machine, adapter: t.adapter, profile: t.profile_label, model: t.model, simulated: t.simulated },
        run: active ? { id: t.run_id, status: t.run_status, startedAt: t.started_at } : null, waiting: active && t.waiting, lastStatus: t.run_status, contextPending: t.ctx, seq: t.seq,
        queued: t.queued && { text: t.queued.text, attachments: t.queued.files, paused: t.paused },
      }
    })
  }

  // ---------- projects ----------
  /** Listed while its machine, or a session in it, is available to the user. */
  async projects(user: string): Promise<ProjectView[]> {
    const rows = await this.db.rows(`select * from (select p.*, exists(select 1 from machine_access a where a.user_id=$1 and a.machine_id=p.machine_id) as granted,
        exists(select 1 from threads t where t.parent=p.id and ${VISIBLE}) as seen, not exists(select 1 from threads t where t.parent=p.id) as empty from projects p where p.owner=$1) x where granted or seen order by name`, [user])
    return rows.map((p) => ({ id: p.id, name: p.name, key: p.key, createdAt: p.created_at, machineId: p.machine_id, checkoutId: p.checkout_id, path: p.granted ? p.path : '', profileId: p.profile_id, model: p.model, permission: p.permission, empty: p.empty }))
  }
  private async project(user: string, id: string) { return (await this.projects(user)).find((p) => p.id === id) ?? fail(404, 'This project does not exist or is no longer available to you.') }
  /** The project a folder belongs to: the one that has it as its default, or one for the same repository on another machine. Otherwise a new one. Without `start` the user asked for a project in this very folder. */
  private async projectFor(q: Q, user: string, machineId: string, c: Checkout, start: { profileId?: string; model?: string | null } | null) {
    const mine = await this.db.one('update projects set key=$4 where owner=$1 and machine_id=$2 and checkout_id=$3 returning id', [user, machineId, c.id, c.projectId], q) // the key changes with the first commit
      ?? (start && await this.db.one('select id from projects where owner=$1 and key=$2 and (machine_id<>$3 or $4) order by name=$5 desc, created_at limit 1', [user, c.projectId, machineId, c.worktree, c.project], q))
      ?? await this.db.one(`insert into projects(owner,name,key,machine_id,checkout_id,path,profile_id,model) values ($1,$2,$3,$4,$5,$6,$7,$8)
        on conflict (owner,machine_id,checkout_id) do update set key=excluded.key returning id`, [user, c.project, c.projectId, machineId, c.id, c.path, start?.profileId ?? null, start?.model ?? null], q)
    return mine!.id as string
  }
  private async folder(user: string, machineId: string, checkoutId: string) {
    const m = await this.db.one('select m.* from machines m join machine_access a on a.machine_id=m.id where a.user_id=$1 and m.id=$2 and m.revoked_at is null', [user, machineId])
    if (!m) return fail(404, 'That machine is not available to you.')
    const inv = m.inventory as Inventory | null
    return { inv, c: inv?.checkouts.find((x) => x.id === checkoutId) ?? fail(409, 'That folder is no longer among the projects of the machine.') }
  }
  async addProject(user: User, machineId: string, checkoutId: string) {
    const { c } = await this.folder(user.id, machineId, checkoutId), id = await this.db.tx((q) => this.projectFor(q, user.id, machineId, c, null))
    this.poke(user.id); return id
  }
  async editProject(user: User, id: string, b: ProjectEdit) {
    const old = await this.project(user.id, id), same = b.machineId === old.machineId && b.checkoutId === old.checkoutId
    // A folder that is gone may stay the default while other things change, but it cannot be chosen.
    const f = same && !(await this.canUse(user.id, b.machineId)) ? null : same ? await this.folder(user.id, b.machineId, b.checkoutId).catch(() => null) : await this.folder(user.id, b.machineId, b.checkoutId)
    const p = b.profileId ? f?.inv?.profiles.find((x) => x.id === b.profileId) : undefined
    if (f && b.profileId && !p) return fail(409, 'That login is no longer configured on the machine.')
    if (b.model && (!b.profileId || (p && !p.models.includes(b.model)))) return fail(400, 'That model is not offered by this login.')
    if (p) this.checkPermission(p, b.permission)
    await this.db.rows('update projects set name=$2, machine_id=$3, checkout_id=$4, path=coalesce($5,path), key=coalesce($6,key), profile_id=$7, model=$8, permission=$9 where id=$1',
      [id, b.name, b.machineId, b.checkoutId, f?.c.path ?? null, f?.c.projectId ?? null, b.profileId, b.model, b.permission]).catch((e) => e.code === '23505' ? fail(409, 'Another project already has that folder.') : Promise.reject(e))
    if (b.permission !== old.permission) await this.audit(user.id, 'project.permission', id, { permission: b.permission })
    this.poke(user.id)
  }
  /** Only the entry on the hub. The folder on the machine stays. */
  async removeProject(user: User, id: string) {
    await this.project(user.id, id)
    if (!(await this.db.one('delete from projects p where id=$1 and not exists (select 1 from threads t where t.parent=p.id) returning id', [id]))) return fail(409, 'This project still has sessions. Delete them first.')
    this.poke(user.id)
  }

  private async repo(user: User, id: string) {
    const p = await this.project(user.id, id), { inv } = await this.folder(user.id, p.machineId, p.checkoutId)
    if (!this.links.online(p.machineId)) return fail(409, 'The machine is offline.')
    if (!inv?.branches) return fail(409, 'Update the daemon on this machine to see branches.')
    return p
  }
  async branches(user: User, id: string, fetch: boolean) {
    const p = await this.repo(user, id), r = await this.remote(this.links.call(p.machineId, 'branches.list', { checkoutId: p.checkoutId, fetch }, 120_000))
    await this.repo(user, id) // access can be removed while the machine is answering
    return r
  }
  async deleteBranch(user: User, id: string, b: { name: string; local: string | null; remote: string | null; force: boolean }) {
    const p = await this.repo(user, id), r = await this.remote(this.links.call(p.machineId, 'branches.delete', { checkoutId: p.checkoutId, ...b }, 120_000))
    await this.audit(user.id, 'branch.deleted', id, { ...b, error: r.error })
    return r
  }

  // ---------- sending ----------
  private async resolveTarget(user: string, target: Target, needReady = true, q?: Q, effort?: string | null) {
    const m = await this.db.one('select m.* from machines m join machine_access a on a.machine_id=m.id where a.user_id=$1 and m.id=$2 and m.revoked_at is null', [user, target.machineId], q)
    if (!m) return fail(404, 'That machine is not available to you.')
    const inv = m.inventory as Inventory | null, p = inv?.profiles.find((x) => x.id === target.profileId), c = inv?.checkouts.find((x) => x.id === target.checkoutId)
    if (!p) return fail(409, 'That login is no longer configured on the machine.')
    if (!c) return fail(409, 'That checkout is no longer registered on the machine.')
    if (needReady && !this.links.online(m.id)) return fail(409, `${m.name} is offline. Nothing was sent.`)
    if (needReady && p.status !== 'ready') return fail(409, `${p.label} on ${m.name} is not ready. ${p.fix ?? ''}`.trim())
    if (target.model && !p.models.includes(target.model)) return fail(400, 'That model is not offered by this login.')
    if (effort && !effortsOf(p, target.model).includes(effort)) return fail(400, 'That effort level is not offered by this model.')
    return { m, p, c, label: { machine: m.name, adapter: p.adapter, profile: p.label, model: target.model ?? null, simulated: p.simulated } satisfies TargetLabel }
  }
  private checkPermission(p: Profile, permission: Permission | null | undefined) {
    if (permission && !p.permission) return fail(400, 'Update the daemon on that machine to set permissions.')
  }
  private async addSegment(q: Q, threadId: string, r: Awaited<ReturnType<Service['resolveTarget']>>, model: string | null | undefined, context: string | null, permission: Permission | null = null) {
    const s = (await this.db.one(`insert into segments(thread_id,machine_id,checkout_id,path,branch,adapter,profile_id,profile_label,simulated,model,pending_context,permission) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) returning id`,
      [threadId, r.m.id, r.c.id, r.c.path, r.c.branch ?? null, r.p.adapter, r.p.id, r.p.label, r.p.simulated, model ?? null, context, permission], q))!
    await q.query('insert into thread_machines values ($1,$2) on conflict do nothing', [threadId, r.m.id])
    await q.query('update threads set segment_id=$2 where id=$1', [threadId, s.id])
    return s.id as string
  }

  async create(user: User, target: Target, msg: Draft, permission: Permission | null = null, projectId?: string | null) {
    const again = await this.db.one('select thread_id from runs where owner=$1 and client_action_id=$2', [user.id, msg.actionId])
    if (again) return again.thread_id as string
    const r = await this.resolveTarget(user.id, target, true, undefined, msg.effort)
    this.checkPermission(r.p, permission)
    if (projectId) await this.project(user.id, projectId)
    const run = await this.guard(() => this.db.tx(async (q) => {
      const line = msg.text.trim().split('\n')[0]!, title = (line.length > 80 ? line.slice(0, 79).trimEnd() + '…' : line) || 'Image'
      const t = (await this.db.one('insert into threads(owner,title,parent) values ($1,$2,$3) returning id', [user.id, title, projectId ?? await this.projectFor(q, user.id, r.m.id, r.c, target)], q))!
      await this.addSegment(q, t.id, r, target.model, null, permission)
      if (permission) await this.audit(user.id, 'permission', t.id, { permission }, q)
      return this.beginRun(q, user.id, t.id, msg)
    }))
    if (!run.duplicate) await this.dispatch(run)
    return run.threadId
  }

  async message(user: { id: string }, threadId: string, msg: Draft, queued = false) {
    await this.thread(user.id, threadId)
    if (await this.db.one('select 1 from runs where owner=$1 and client_action_id=$2', [user.id, msg.actionId])) return
    const s = (await this.db.one('select s.* from threads t join segments s on s.id=t.segment_id where t.id=$1', [threadId]))!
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
      if (e.constraint === 'one_writer_per_checkout') return fail(409, 'Another session is working in this checkout. Wait for it, or use a different worktree.')
      if (e.constraint === 'runs_owner_client_action_id_key') return fail(409, 'This message was already sent.')
      throw e
    }
  }
  private async beginRun(q: Q, owner: string, threadId: string, msg: Draft, expectSegment?: string) {
    const dup = await this.db.one('select id from runs where owner=$1 and client_action_id=$2', [owner, msg.actionId], q)
    if (dup) return { duplicate: true as const, threadId }
    const t = (await this.db.one('update threads set generation=generation+1, archived=false where id=$1 returning generation, segment_id', [threadId], q))!
    if (expectSegment && t.segment_id !== expectSegment) return fail(409, 'The destination changed. Review it and send again.')
    if (await this.db.one(`select 1 from handoffs where thread_id=$1 and status='transferring'`, [threadId], q)) return fail(409, 'A handoff is in progress.')
    const s = (await this.db.one('select * from segments where id=$1', [t.segment_id], q))!
    const r = (await this.db.one(`insert into runs(thread_id,segment_id,machine_id,checkout_id,owner,generation,client_action_id,status) values ($1,$2,$3,$4,$5,$6,$7,'dispatching') returning id`,
      [threadId, s.id, s.machine_id, s.checkout_id, owner, t.generation, msg.actionId], q))!
    const files = await this.claim(q, owner, threadId, msg.attachments)
    const ev = (await this.append(q, threadId, r.id, { type: 'user_message', text: msg.text, ...(files.length ? { attachments: files } : {}), ...(msg.mode === 'plan' ? { mode: msg.mode } : {}), ...(msg.effort ? { effort: msg.effort } : {}) }))!
    return { duplicate: false as const, threadId, owner, ev, s, runId: r.id as string, generation: t.generation as number, msg, files }
  }
  private async dispatch(r: Extract<Awaited<ReturnType<Service['beginRun']>>, { duplicate: false }>) {
    this.publish(r.owner, r.threadId, [r.ev]); this.poke(r.owner)
    const s = r.s, prompt = s.pending_context ? `${s.pending_context}\n\n# Current instruction from the user\n\n${r.msg.text}` : r.msg.text
    try {
      const images = r.files.length ? (await this.db.rows('select name, mime, data from attachments where id = any($1) order by array_position($1, id)', [r.files.map((f) => f.id)])).map((f) => ({ name: f.name, mime: f.mime, data: f.data.toString('base64') })) : []
      await this.links.call(s.machine_id, 'run.start', { runId: r.runId, threadId: r.threadId, generation: r.generation, checkoutId: s.checkout_id, profileId: s.profile_id, model: s.model, nativeId: s.native_id, prompt, mode: r.msg.mode, effort: r.msg.effort, permission: s.permission, images })
      await this.db.rows(`update runs set status='running' where id=$1 and status='dispatching'`, [r.runId])
      await this.enforce(r.owner) // access may have changed between the check and the launch
    } catch (e: any) {
      if (e instanceof UncertainError) await this.db.rows(`update runs set status='unknown' where id=$1 and status='dispatching'`, [r.runId]) // reconciled when the daemon returns
      else if (e instanceof RemoteError) await this.conclude(r.runId, 'rejected', 'failed', { code: 'rejected', message: e.message, recovery: 'Nothing ran. Fix the cause and send again.' })
      else throw e
    }
    this.poke(r.owner)
  }

  private async claim(q: Q, owner: string, threadId: string, ids: string[]): Promise<Attachment[]> {
    if (!ids.length) return []
    const got = await this.db.rows<Attachment>('update attachments set thread_id=$3 where id = any($1::uuid[]) and owner=$2 and (thread_id is null or thread_id=$3) returning id, name, mime, size', [ids, owner, threadId], q)
    if (got.length !== new Set(ids).size) return fail(409, 'An attached image is no longer available. Attach it again.')
    if (got.reduce((n, f) => n + f.size, 0) > LIMITS.imageTotal) return fail(413, 'The attached images are too large together.')
    return ids.map((id) => got.find((g) => g.id === id)!)
  }

  // ---------- queued follow-up ----------
  async queue(user: User, threadId: string, msg: Draft) {
    await this.db.tx(async (q) => {
      const t = await this.thread(user.id, threadId, q, true)
      const files = await this.claim(q, user.id, threadId, msg.attachments)
      await q.query('insert into queued(thread_id,owner,segment_id,message) values ($1,$2,$3,$4) on conflict (thread_id) do update set segment_id=$3, message=$4, paused=null, created_at=now()', [threadId, user.id, t.segment_id, { ...msg, files }])
    })
    this.poke(user.id)
    await this.drain(threadId) // the turn may have ended while the user was typing
  }
  async unqueue(user: User, threadId: string) { await this.thread(user.id, threadId); await this.db.rows('delete from queued where thread_id=$1', [threadId]); this.poke(user.id) }
  /** Explicit "send now", also used to resume a paused follow-up on the current destination. */
  async sendQueued(user: User, threadId: string) {
    await this.thread(user.id, threadId)
    const r = await this.db.one('select message from queued where thread_id=$1', [threadId])
    if (r) await this.message(user, threadId, r.message, true)
  }
  /** Sends the follow-up only after a completed turn on the destination it was written for. Anything else pauses it for the user. */
  async drain(threadId: string) {
    const r = await this.db.one(`select qd.*, t.segment_id as current, (select status from runs where thread_id=t.id order by generation desc limit 1) as last from queued qd join threads t on t.id=qd.thread_id where qd.thread_id=$1 and paused is null`, [threadId])
    if (!r || ['dispatching', 'running', 'unknown'].includes(r.last)) return
    let why = r.current !== r.segment_id ? 'The destination changed.' : r.last !== 'completed' ? 'The previous turn did not complete.' : ''
    if (!why) try { return await this.message({ id: r.owner }, threadId, r.message, true) } catch (e: any) { why = e.getResponse ? e.message : 'It could not be sent.' }
    await this.db.rows(`update queued set paused=$2 where thread_id=$1 and message->>'actionId'=$3`, [threadId, why, r.message.actionId]); this.poke(r.owner)
  }
  async drainAll() { for (const r of await this.db.rows(`select thread_id from queued qd where paused is null and not exists (select 1 from runs r where r.thread_id=qd.thread_id and r.status in ${ACTIVE})`)) await this.drain(r.thread_id) }

  /** Has the machine look for projects again. Older daemons would drop the connection over an unknown request, so they are not asked. */
  async scanProjects(user: User, machineId: string) { if (await this.findsProjects(user, machineId)) await this.remote(this.links.call(machineId, 'projects.scan', {})) }
  async folders(user: User, machineId: string, path: string) {
    if (!(await this.findsProjects(user, machineId))) return fail(409, 'Folders on this machine cannot be browsed. Update its daemon, or check its projects folder.')
    return this.remote(this.links.call(machineId, 'folders.list', { path }))
  }
  async createFolder(user: User, machineId: string, b: { name: string; in: string }) {
    if (!(await this.findsProjects(user, machineId))) return fail(409, 'Folders cannot be created on this machine. Update its daemon, or check its projects folder.')
    await this.remote(this.links.call(machineId, 'folders.create', b))
    await this.audit(user.id, 'folder.created', machineId, b)
  }
  async createProject(user: User, machineId: string, b: { name: string; in: string }) {
    if (!(await this.findsProjects(user, machineId))) return fail(409, 'Projects cannot be created on this machine. Update its daemon, or check its projects folder.')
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
    return this.remote(this.links.call(machineId, 'files.search', { checkoutId, query }))
  }

  /** Removes the hub's record: messages, images and history. Files and native sessions on machines are not touched. */
  async remove(user: User, threadId: string) {
    await this.db.tx(async (q) => {
      const t = await this.thread(user.id, threadId, q, true)
      if (await this.db.one(`select 1 from runs where thread_id=$1 and status in ${ACTIVE}`, [t.id], q)) return fail(409, 'A turn is still running. Stop it before deleting the session.')
      if (await this.db.one(`select 1 from handoffs where thread_id=$1 and status='transferring'`, [t.id], q)) return fail(409, 'This session is moving. Try again when that has finished.')
      await this.db.rows('delete from threads where id=$1', [t.id], q)
      await this.audit(user.id, 'thread.deleted', t.id, null, q)
    })
    for (const c of this.clients) if (c.user.id === user.id && c.subs.delete(threadId)) this.send(c, { t: 'removed', threadId })
    this.poke(user.id)
  }

  async stop(user: User, threadId: string) {
    await this.thread(user.id, threadId)
    const r = await this.db.one(`update runs set cancel_requested=true where thread_id=$1 and status in ${ACTIVE} returning *`, [threadId])
    if (!r) return { stopped: true }
    try { await this.links.call(r.machine_id, 'run.cancel', { runId: r.id, generation: r.generation }) } catch { return { stopped: false } }
    return { stopped: true }
  }

  async decide(user: User, approvalId: string, decision: 'allow' | 'deny', extra: { message?: string | null; answers?: Record<string, string> | null } = {}) {
    const a = await this.db.one('select * from approvals where id=$1', [approvalId])
    if (!a) return fail(404, 'This request no longer exists.')
    await this.thread(user.id, a.thread_id)
    const r = await this.db.one('select r.*, t.generation as current from runs r join threads t on t.id=r.thread_id where r.id=$1', [a.run_id])
    if (!(await this.canUse(user.id, r.machine_id))) return fail(404, 'This request no longer exists.')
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
  async diff(user: User, threadId: string) {
    await this.thread(user.id, threadId)
    const s = (await this.db.one('select s.* from threads t join segments s on s.id=t.segment_id where t.id=$1', [threadId]))!
    const d = await this.remote(this.links.call(s.machine_id, 'checkout.diff', { checkoutId: s.checkout_id }))
    await this.thread(user.id, threadId) // access can be removed while the machine is answering
    return d
  }

  // ---------- handoff ----------
  async prepareHandoff(user: User, threadId: string, dest: { machineId: string; profileId: string; model?: string | null }): Promise<HandoffPreview> {
    const asked = new Date(), t = await this.thread(user.id, threadId)
    if (await this.db.one(`select 1 from runs where thread_id=$1 and status in ${ACTIVE}`, [threadId])) return fail(409, 'A turn is still running. Wait for it or stop it first.')
    const s = (await this.db.one('select s.*, m.name as machine from segments s join machines m on m.id=s.machine_id where s.id=$1', [t.segment_id]))!
    const m = await this.db.one('select m.* from machines m join machine_access a on a.machine_id=m.id where a.user_id=$1 and m.id=$2 and m.revoked_at is null', [user.id, dest.machineId])
    const p = (m?.inventory as Inventory | null)?.profiles.find((x) => x.id === dest.profileId)
    if (!m || !p) return fail(404, 'That destination is not available to you.')
    if (dest.model && !p.models.includes(dest.model)) return fail(400, 'That model is not offered by this login.')
    const sameHost = m.id === s.machine_id, mode = sameHost && p.id === s.profile_id && s.native_id ? 'native' : 'portable'
    const from: TargetLabel = { machine: s.machine, adapter: s.adapter, profile: s.profile_label, model: s.model, simulated: s.simulated }
    const to: TargetLabel = { machine: m.name, adapter: p.adapter, profile: p.label, model: dest.model ?? null, simulated: p.simulated }
    const blockers: string[] = []
    let insp: Inspection | null = null
    if (p.status !== 'ready') blockers.push(`${p.label} on ${m.name} is not ready. ${p.fix ?? ''}`.trim())
    if (!this.links.online(m.id)) blockers.push(`${m.name} is offline.`)
    if (!this.links.online(s.machine_id)) blockers.push(sameHost ? '' : `${s.machine} is offline, so its files cannot be verified or moved.`)
    else {
      insp = await this.remote(this.links.call(s.machine_id, 'handoff.inspect', { checkoutId: s.checkout_id }))
      if (!sameHost) {
        blockers.push(...insp.blockers)
        if (insp.head && this.links.online(m.id)) blockers.push(...(await this.remote(this.links.call(m.id, 'handoff.check', { projectId: insp.projectId, base: insp.head }))).blockers)
      }
    }
    const built = buildContext(await this.events(threadId), `${from.adapter} (${from.profile}) on ${from.machine}`, insp)
    await this.thread(user.id, threadId)
    const crosses = [...(from.adapter !== to.adapter ? [`provider: ${to.adapter === 'codex' ? 'OpenAI' : 'Anthropic'} will receive this context`] : from.profile !== to.profile ? [`account: ${to.profile} will receive this context`] : []), ...(sameHost ? [] : [`machine: files move to ${to.machine}`])]
    const preview: Omit<HandoffPreview, 'id'> = { mode, sameHost, from, to, blockers: blockers.filter(Boolean), context: mode === 'native' ? '' : built.context, omitted: mode === 'native' ? [] : built.omitted, inspection: insp, destination: sameHost ? s.path : 'New worktree', crosses }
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
    // Claim: one attempt at a time, only if the thread has not moved since the preview.
    const claimed = await this.db.tx(async (q) => {
      const t = await this.thread(user.id, h.thread_id, q, true)
      if (t.generation !== h.generation || t.segment_id !== h.segment_id || await this.db.one(`select 1 from runs where thread_id=$1 and status in ${ACTIVE}`, [t.id], q)) return false
      return !!(await this.db.one(`update handoffs set status='transferring', error=null where id=$1 and status in ('ready','failed') returning id`, [id], q))
    })
    if (!claimed) return fail(409, 'The session changed since this preview. Review it again.')
    this.poke(user.id)
    let checkoutId = src.checkout_id, prepared = false
    try {
      if (!pv.sameHost) {
        const chosen = new Set(pv.inspection!.untracked.filter((f) => !f.blocked).map((f) => f.path))
        if (input.untracked.some((f) => !chosen.has(f))) throw new RemoteError('An untracked file in the selection was not part of the preview.')
        const bundle = await this.links.call(src.machine_id, 'handoff.export', { checkoutId: src.checkout_id, digest: pv.inspection!.digest, untracked: input.untracked }, 60_000)
        if ((await this.handoff(user, id)).status !== 'transferring') throw new RemoteError('The handoff was cancelled.')
        prepared = true
        checkoutId = (await this.links.call(h.target.machineId, 'handoff.prepare', { handoffId: id, bundle }, 60_000)).checkoutId
      } else {
        const now = await this.links.call(src.machine_id, 'handoff.inspect', { checkoutId: src.checkout_id })
        if (now.digest !== pv.inspection?.digest) throw new RemoteError('Files changed since the preview. Review again.')
      }
      const target: Target = { machineId: h.target.machineId, profileId: h.target.profileId, model: h.target.model, checkoutId }
      const ev = await this.db.tx(async (q) => {
        const t = await this.thread(user.id, h.thread_id, q, true)
        const r = await this.resolveTarget(user.id, target, true, q)
        if (!(await this.db.one(`update handoffs set status='done' where id=$1 and status='transferring' returning id`, [id], q))) throw new RemoteError('The handoff was cancelled.')
        const seg = await this.addSegment(q, t.id, r, target.model, h.mode === 'native' ? null : input.context, src.machine_id === target.machineId && src.profile_id === target.profileId ? src.permission : null)
        if (h.mode === 'native') await q.query('update segments set native_id=$2 where id=$1', [seg, src.native_id])
        await q.query('update handoffs set new_segment_id=$2 where id=$1', [id, seg])
        await this.audit(user.id, 'handoff', t.id, { from: pv.from, to: pv.to }, q)
        return this.append(q, t.id, null, {
          type: 'boundary', from: pv.from, to: pv.to, mode: h.mode, context: h.mode === 'native' ? '' : input.context,
          files: pv.sameHost ? 0 : pv.inspection!.files.length + input.untracked.length,
          provenance: h.mode === 'native' ? 'Resumed the exact native session.' : `Context built from this session's history${input.context === pv.context ? '' : ' and edited by you'}. ${pv.sameHost ? 'Same checkout.' : `Changes verified in a new worktree at ${pv.inspection!.head!.slice(0, 8)}.`}`,
        })
      })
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
    await this.db.rows(`update handoffs set status='cancelled' where id=$1 and status in ('ready','transferring','failed')`, [id])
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
