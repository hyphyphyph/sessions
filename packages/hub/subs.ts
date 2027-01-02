import { inBox, type Inventory, type SubAsk } from '../protocol/index.ts'
import type { Db, Q } from './db.ts'
import { UncertainError } from './links.ts'
import type { Service } from './service.ts'
import { fail, token } from './util.ts'

const RUNNING = ['dispatching', 'running', 'unknown'], DONE = ['finished', 'merged', 'empty', 'conflict', 'left', 'failed', 'stopped'], MOST = 20
/** How long one that cannot start yet waits. */
const PATIENCE = 3_600_000
/** Goes with the first message of a sub-session, without being shown. */
export const NOTE = '(From JibJarb: you work in parallel with other agents, in a worktree and on a branch of your own. Do not commit, merge or push. When you finish, your changes are committed and merged for you. End with a short summary of what you did, what you checked and what is still open.)'
const clip = (s: string, n: number) => s.length > n ? s.slice(0, n) + ' […]' : s

/** Sessions that work in parallel for another one: starts them, merges what they did into the branch of the parent, removes their worktrees, and tells the parent. */
export class Subs {
  constructor(private s: Service, private db: Db) {}

  // ---------- what the agent asks for ----------
  async ask(machineId: string, runId: string, a: SubAsk): Promise<string> {
    const r = await this.db.one(`select r.*, t.segment_id as current, s.model, s.worktree, s.checkout_id as folder, coalesce(p.parallel,4) as parallel from runs r join threads t on t.id=r.thread_id and t.generation=r.generation join segments s on s.id=r.segment_id left join projects p on p.id=t.parent
      where r.id=$1 and r.machine_id=$2 and r.status in ('dispatching','running','unknown') and not r.cancel_requested`, [runId, machineId])
    if (!r) return fail(409, 'This turn is over.')
    const parent = r.thread_id as string, user = { id: r.owner as string }
    await this.s.thread(user.id, parent)
    if (inBox(r.folder) !== null) return fail(409, 'Sub-sessions cannot be used from a box yet.')
    await this.s.mustDirect(user.id, machineId)
    if (await this.db.one('select 1 from subs where thread_id=$1', [parent])) return fail(409, 'A sub-session cannot start or message others.')
    if (a.tool === 'list_subsessions') {
      const l = await this.list(parent); if (!l.length) return 'There are no sub-sessions.'
      return l.map((x) => `- ${x.name}: ${SAID[x.status as keyof typeof SAID]}${x.note ? ` (${x.note})` : ''}${x.branch && !x.clean && ['conflict', 'left'].includes(x.status) ? `, on branch ${x.branch}` : ''}`).join('\n') + '\n\nIf some are still working, finish your turn. You get a message when all are finished.'
    }
    if (a.tool === 'message_subsession') {
      const l = await this.list(parent), name = a.input.name.toLowerCase(), x = l.find((x) => x.name.toLowerCase() === name); if (!x) return fail(404, `There is no sub-session with that name. There are: ${l.map((x) => x.name).join(', ') || 'none'}.`)
      if (x.status === 'queued') {
        if (await this.db.one(`update subs set prompt=prompt||$2 where id=$1 and status='queued' returning id`, [x.id, '\n\n' + a.input.text])) return 'It has not started yet. The message was added to its task.'
        return fail(409, 'It is just starting. Send this again.')
      }
      if (!x.thread_id) return fail(409, 'The user deleted this sub-session.')
      const c = (await this.db.one('select s.model from threads t join segments s on s.id=t.segment_id where t.id=$1', [x.thread_id]))!, msg = { text: a.input.text, actionId: 'parent-' + token(12), model: c.model, mode: 'default' as const, attachments: [], from: 'parent' as const }
      await this.db.rows('update subs set asked=true where id=$1', [x.id])
      if (RUNNING.includes(x.run_status)) await this.s.queue(user, x.thread_id, msg)
      else try { await this.s.message(user, x.thread_id, msg) } catch (e) { await this.db.rows('update subs set asked=$2 where id=$1', [x.id, x.asked]); throw e }
      return 'Sent. You get a message when it is finished.'
    }
    const effort = (await this.effort(parent)) ?? null
    const names = await this.db.tx(async (q) => {
      await q.query('select 1 from threads where id=$1 for update', [parent])
      const had = await this.db.rows('select name, status from subs where parent_id=$1', [parent], q), taken = new Set(had.map((x) => x.name.toLowerCase())), out: string[] = []
      if (had.filter((x) => ['queued', 'running'].includes(x.status)).length + a.input.tasks.length > MOST) return fail(409, `One session can have ${MOST} sub-sessions at work or waiting. Start the others later.`)
      for (const t of a.input.tasks) {
        let name = t.name.replace(/\s+/g, ' '); for (let i = 2; taken.has(name.toLowerCase()); i++) name = `${t.name.replace(/\s+/g, ' ')} ${i}`
        taken.add(name.toLowerCase()); out.push(name)
        await q.query('insert into subs(parent_id,name,prompt,effort) values ($1,$2,$3,$4)', [parent, name, t.prompt, effort])
      }
      await this.s.audit(user.id, 'subsessions.started', parent, { names: out }, q)
      return out
    })
    this.s.poke(user.id); this.settle(parent)
    return `Started: ${names.join(', ')}. Up to ${r.parallel} work at the same time. ${r.worktree ? 'What they change is merged into your branch when all are finished.' : 'You work in the project folder itself, so nothing is merged there without the user.'} Finish your turn now and do not work on their tasks yourself. You get a message with the results.`
  }

  private list(parent: string, q?: Q) {
    return this.db.rows(`select x.*, r.status as run_status, r.generation, coalesce(r.resume,false) as resumes, exists(select 1 from queued qd where qd.thread_id=x.thread_id and qd.paused is null) as waits, s.machine_id, s.checkout_id, s.worktree
      from subs x left join threads t on t.id=x.thread_id left join segments s on s.id=t.segment_id left join lateral (select status, generation, resume from runs where thread_id=x.thread_id order by generation desc limit 1) r on true where x.parent_id=$1 order by x.position`, [parent], q)
  }
  private async effort(thread: string) { return (await this.db.one(`select body->>'effort' as effort from events where thread_id=$1 and body->>'type'='user_message' order by seq desc limit 1`, [thread]))?.effort as string | null | undefined }

  // ---------- what happens by itself ----------
  /** A turn has ended in a session that may be a parent or a sub-session. */
  async ended(thread: string) { for (const r of await this.db.rows('select distinct parent_id from subs where thread_id=$1 or parent_id=$1', [thread])) this.settle(r.parent_id) }
  /** Takes up what was waiting for a machine, or was cut short. */
  async sweep() {
    for (const r of await this.db.rows(`select distinct x.parent_id from subs x left join lateral (select status from runs where thread_id=x.thread_id order by generation desc limit 1) r on true
      where x.status='queued' or (x.status='running' and r.status not in ('dispatching','running','unknown')) or (not x.told and x.status not in ('queued','running')) or (x.status in ('merged','empty') and not x.clean and x.note is null)`)) this.settle(r.parent_id)
  }
  private going = new Map<string, { again: boolean; force: boolean }>()
  /** Does whatever can be done for one parent now. One at a time, and it may be asked for at any moment. */
  settle(parent: string, force = false) {
    const now = this.going.get(parent); if (now) { now.again = true; now.force ||= force; return }
    const me = { again: false, force }; this.going.set(parent, me)
    void (async () => {
      do { me.again = false; const f = me.force; me.force = false; await this.step(parent, f) } while (me.again)
    })().catch((e) => console.error('sub-sessions:', e.message)).finally(() => this.going.delete(parent))
  }
  private async step(id: string, force: boolean) {
    const t = await this.db.one(`select t.*, s.machine_id, s.checkout_id, s.profile_id, s.worktree, s.model, s.permission, coalesce(p.parallel,4) as parallel, m.inventory from threads t join segments s on s.id=t.segment_id join machines m on m.id=s.machine_id left join projects p on p.id=t.parent where t.id=$1`, [id])
    if (!t) return
    if (!(await this.s.thread(t.owner, id).catch(() => null)) || !(await this.s.direct(t.owner, t.machine_id))) return // access has ended, or what it may do there
    const user = { id: t.owner as string }, online = () => this.s.links.online(t.machine_id)
    const set = async (x: any, v: Record<string, unknown>) => { Object.assign(x, v); const k = Object.keys(v); await this.db.rows(`update subs set ${k.map((c, i) => `${c}=$${i + 2}`).join(', ')} where id=$1`, [x.id, ...k.map((c) => c === 'conflicts' ? JSON.stringify(v[c]) : v[c])]); this.s.poke(user.id) }

    for (const x of await this.list(id)) {
      if (!x.thread_id) continue
      if (RUNNING.includes(x.run_status) || x.waits || x.resumes) { if (x.status !== 'running') await set(x, { status: 'running', note: null }) }
      else if (x.generation > x.seen) await set(x, { status: x.run_status === 'completed' ? 'finished' : x.run_status === 'cancelled' ? 'stopped' : 'failed', note: null, seen: x.generation, told: false })
    }
    const waiting = (await this.list(id)).filter((x) => x.status === 'queued')
    for (const x of waiting) {
      if (!online() || (await this.list(id)).filter((y) => y.status === 'running').length >= t.parallel) break
      try {
        await this.s.create(user, { machineId: t.machine_id, checkoutId: t.checkout_id, profileId: t.profile_id, model: t.model }, { text: x.prompt, actionId: 'sub-' + x.id, model: t.model, mode: 'default', effort: x.effort, attachments: [], from: 'parent' }, t.permission, t.parent, x.name, { from: null, name: x.name.trim().slice(0, 60) || undefined }, x.id)
      } catch (e: any) {
        if (!(await this.db.one(`select 1 from subs where id=$1 and status='queued'`, [x.id]))) continue // stopped meanwhile
        const late = x.created_at < Date.now() - PATIENCE, pass = e.status === 409 || !online()
        if (pass && !late) { if (x.note !== e.message) await set(x, { note: e.message }); break }
        if (!e.status) console.error('sub-session:', e.message)
        await set(x, { status: 'failed', note: e.status ? e.message : 'The hub could not start it.' })
      }
    }

    let l = await this.list(id)
    // What the user did in a sub-session on their own only matters to the parent if it changed something.
    for (const x of l) if (!x.told && !x.asked && ['failed', 'stopped'].includes(x.status)) await set(x, { told: true })
    if (l.some((x) => x.asked && ['queued', 'running'].includes(x.status))) return
    const last = async () => { const r = await this.db.one('select status, resume from runs where thread_id=$1 order by generation desc limit 1', [id]); return r?.resume ? 'running' : r?.status }, free = async () => !RUNNING.includes(await last()) && !(await this.db.one('select 1 from queued where thread_id=$1 and paused is null', [id]))
    if (!online() || !(await free())) return

    // After a turn that was stopped or failed, nothing goes on by itself.
    const go = force || await last() === 'completed'
    if (go) for (const x of l.filter((x) => x.status === 'finished')) {
      if (x.machine_id !== t.machine_id || !x.worktree) { await set(x, { status: 'left', note: 'It was moved to another machine.' }); continue }
      try {
        const r = await this.s.links.call(t.machine_id, 'sub.merge', { child: x.checkout_id, into: t.checkout_id, merge: t.worktree, name: x.name }, 600_000)
        // The same commit as last time: this turn changed nothing.
        const again = r.head === x.head, before = x.head !== null
        if ((r.status === 'empty' || again) && !x.asked) { await set(x, { status: before ? 'merged' : 'empty', told: true }); continue }
        const note = [r.status === 'left' && !r.note && !t.worktree ? 'The parent works in the project folder, where nothing is merged without you.' : null, before && (again || r.status === 'empty') ? 'Nothing new since it was merged.' : null, r.note].filter(Boolean).join(' ') || null
        await set(x, { status: r.status === 'empty' && before ? 'merged' : r.status, note, branch: r.branch, files: r.files, conflicts: r.conflicts, ...(r.status === 'merged' ? { head: r.head } : {}) })
        if (r.status === 'merged') await this.s.audit(user.id, 'subsession.merged', x.thread_id, { into: id, head: r.head })
      } catch (e: any) {
        if (e instanceof UncertainError || !online() || !(await free()) || await this.db.one(`select 1 from runs where thread_id=$1 and status in ('dispatching','running','unknown')`, [x.thread_id])) return // later
        await set(x, { status: 'left', note: e.message })
      }
    }
    // Also those the parent has merged by itself by now.
    for (const x of l) {
      if (x.clean || !x.thread_id || !x.worktree || x.machine_id !== t.machine_id || !(['merged', 'empty'].includes(x.status) || (x.told && ['conflict', 'left'].includes(x.status)))) continue
      try {
        const r = await this.s.links.call(t.machine_id, 'sub.tidy', { child: x.checkout_id, into: t.checkout_id }, 600_000)
        if (r.gone) { await set(x, { clean: true, note: r.why, ...(['conflict', 'left'].includes(x.status) ? { status: 'merged' } : {}) }); await this.s.audit(user.id, 'worktree.deleted', x.thread_id, { branch: x.branch }) }
        else if (['merged', 'empty'].includes(x.status) && x.note !== r.why) await set(x, { note: r.why })
      } catch (e: any) { if (e instanceof UncertainError || !online()) return; if (['merged', 'empty'].includes(x.status) && await free()) await set(x, { note: e.message }) }
    }
    if (!go) return
    l = (await this.list(id)).filter((x) => !x.told && DONE.includes(x.status) && x.status !== 'finished'); if (!l.length) return
    // The user stopped all of them, so they decide what comes next.
    if (l.every((x) => x.status === 'stopped') && !force) { for (const x of l) await set(x, { told: true, asked: false }); return }
    const text = clip(await this.report(l, t.worktree), 90_000)
    try { await this.s.message(user, id, { text, actionId: 'results-' + token(12), model: t.model, mode: 'default', effort: await this.effort(id), attachments: [], from: 'subs', subs: l.map((x) => x.id) }) } catch (e: any) { if (!e.status) throw e } // the next sweep tries again
  }

  private async report(l: any[], worktree: boolean) {
    const parts: string[] = []
    for (const x of l) {
      const at = x.branch ? `branch \`${x.branch}\`` : 'its worktree'
      const how = x.status === 'merged' ? `Merged into your branch${x.files ? `, ${x.files} ${x.files === 1 ? 'file' : 'files'}` : ''}.` : x.status === 'empty' ? 'It changed no files.' : x.status === 'conflict' ? `NOT merged: conflicts in ${x.conflicts.slice(0, 20).join(', ')}. Its work is committed on ${at}.`
        : x.status === 'left' ? `NOT merged. Its work is on ${at}.` : x.status === 'stopped' ? 'Stopped or deleted by the user before it was finished. Nothing of it was merged.' : 'It failed. Nothing of it was merged.'
      parts.push(`## ${x.name}\n\n${how}${x.note ? ` ${x.note}` : ''}${x.thread_id ? `\n\n${clip(await this.answer(x.thread_id), 3000) || '(no answer)'}` : ''}`)
    }
    const conflict = l.some((x) => x.status === 'conflict'), merged = l.some((x) => x.status === 'merged'), left = l.some((x) => x.status === 'left')
    const next = [conflict ? 'Merge the branches with conflicts yourself, one after the other, with `git merge <branch>`. Keep what both sides intended, and commit.' : '', left ? (worktree ? 'Look at why the others were not merged, and merge them if that is safe.' : 'Tell the user what is ready, and ask before you merge anything into the project folder.') : '',
      merged || conflict ? 'Then check that everything works together, for example with the tests, and fix and commit what does not.' : '', 'Finally, tell the user what was done. Worktrees and branches that are merged are deleted for you.'].filter(Boolean).join(' ')
    return `The sub-sessions have finished. This message is from JibJarb, not from the user.\n\n${parts.join('\n\n')}\n\n## What to do now\n\n${next}`
  }
  /** What an agent wrote after its last action. */
  private async answer(thread: string) {
    const ev = await this.db.rows(`select body->>'type' as type, body->>'item' as item, body->>'delta' as delta from events where run_id=(select id from runs where thread_id=$1 order by generation desc limit 1) and body->>'type' in ('text','tool_started') and body->'parent' is null order by seq`, [thread])
    let out = '', item = ''; for (const e of ev) { if (e.type !== 'text') { out = ''; continue } if (out && e.item !== item) out += '\n\n'; item = e.item; out += e.delta }
    return out.trim()
  }

  // ---------- what the user does ----------
  /** One whose worktree was deleted gets it back for another turn, from what the parent has now. */
  async restore(user: string, thread: string) {
    const x = await this.db.one(`select x.*, s.id as segment, s.machine_id, s.checkout_id, ps.machine_id as pm, ps.checkout_id as pc, pt.parent as project from subs x join threads t on t.id=x.thread_id join segments s on s.id=t.segment_id join threads pt on pt.id=x.parent_id join segments ps on ps.id=pt.segment_id where x.thread_id=$1 and x.clean`, [thread])
    if (!x) return
    await this.s.thread(user, x.parent_id)
    if (x.pm !== x.machine_id) return fail(409, 'The session that started this one is on another machine now, so this one cannot go on.')
    if (!this.s.links.online(x.machine_id)) return fail(409, 'The machine is offline. Nothing was sent.')
    await this.s.remote(this.s.links.call(x.machine_id, 'worktree.create', { id: x.checkout_id, checkoutId: x.pc, name: x.name, again: true, from: null, setup: await this.s.setupOf(user, x.project) }, 330_000))
    const inv = (await this.db.one('select inventory from machines where id=$1', [x.machine_id]))!.inventory as Inventory, c = inv.checkouts.find((c) => c.id === x.checkout_id)
    await this.db.rows('update segments set branch=$2, path=coalesce($3,path) where id=$1', [x.segment, c?.branch ?? null, c?.path ?? null])
    await this.db.rows('update subs set clean=false where id=$1', [x.id])
  }
  async stop(user: { id: string }, parent: string, only: string | null) {
    await this.s.thread(user.id, parent)
    await this.db.rows(`update subs set status='stopped', note='It had not started.' where parent_id=$1 and status='queued' and ($2::uuid is null or id=$2)`, [parent, only])
    const l = (await this.list(parent)).filter((x) => x.thread_id && RUNNING.includes(x.run_status) && (!only || x.id === only))
    const r = await Promise.all(l.map((x) => this.s.stop(user, x.thread_id))); this.s.poke(user.id); this.settle(parent)
    return { stopped: r.every((x) => x.stopped) }
  }
  /** Goes on after the parent was stopped or has failed. */
  async collect(user: { id: string }, parent: string) {
    await this.s.thread(user.id, parent)
    if (await this.db.one(`select 1 from runs where thread_id=$1 and status in ('dispatching','running','unknown')`, [parent])) return fail(409, 'A turn is still running.')
    this.settle(parent, true)
  }
}
const SAID = { queued: 'waiting to start', running: 'working', finished: 'finished, not merged yet', merged: 'merged', empty: 'finished without changes', conflict: 'NOT merged because of conflicts', left: 'finished, NOT merged', failed: 'failed', stopped: 'stopped' }
