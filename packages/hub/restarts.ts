import type { Mode } from '../protocol/index.ts'
import type { Db, Q } from './db.ts'
import type { Service } from './service.ts'

/** After this time the user has probably moved on, so the session waits for them. */
const AGE = `interval '1 hour'`
/** The message with which a turn goes on. Its id tells that a turn was started by one. */
const ID = 'restart-'

/** Lets agents go on whose turn was cut short, because their machine restarted or the process of the turn was lost. Never after Stop, and only once in a row: whatever ended it twice would do so again. */
export class Restarts {
  constructor(private s: Service, private db: Db) {}

  /** Called while the end of a turn is being stored. */
  async cut(q: Q, run: any) {
    if (run.cancel_requested || run.client_action_id.startsWith(ID)) return
    await q.query(`update runs r set resume=true from machines m where r.id=$1 and m.id=r.machine_id and m.revoked_at is null and not (m.back_at is not null and r.started_at < m.back_at and m.back_at - m.gone_at > ${AGE})`, [run.id])
  }
  private going = new Set<string>()
  /** Starts what can go on now, of one machine or of all. The rest stays for the next time. */
  async go(machine: string | null = null) {
    const l = await this.db.rows(`select r.*, t.segment_id as current, s.model, r.finished_at < now() - ${AGE} as late from runs r join threads t on t.id=r.thread_id and t.generation=r.generation join segments s on s.id=r.segment_id where r.resume and ($1::uuid is null or r.machine_id=$1)`, [machine])
    await Promise.all(l.map(async (r) => {
      if (this.going.has(r.id)) return
      this.going.add(r.id)
      try {
        if (r.late || r.current !== r.segment_id) return await this.leave(r)
        if (!this.s.links.online(r.machine_id)) return
        const said = (await this.db.one(`select body from events where run_id=$1 and body->>'type'='user_message' order by seq limit 1`, [r.id]))?.body, began = !!(await this.db.one(`select 1 from events where run_id=$1 and body->>'type'='run_started' limit 1`, [r.id]))
        if (!began && said?.attachments?.length) return await this.leave(r) // the agent has not seen the attachments, and they cannot go along
        try { await this.s.message({ id: r.owner }, r.thread_id, { text: words(r.background, began ? null : said?.text ?? ''), actionId: ID + r.id, model: r.model, mode: (said?.mode ?? 'default') as Mode, effort: said?.effort, attachments: [], from: 'restart' }) } catch (e: any) {
          if (!e.status) throw e
          if (e.status !== 409) await this.leave(r) // 409: the machine, its login or the folder is not free yet
        }
      } catch (e: any) { console.error('after a restart:', e.message) } finally { this.going.delete(r.id) }
    }))
  }
  /** The user decides how it goes on. */
  async leave(r: { id: string; owner: string; thread_id: string }) { await this.db.rows('update runs set resume=false where id=$1', [r.id]); this.s.poke(r.owner); await this.s.subs.ended(r.thread_id) }
}

function words(background: string[] | null, unseen: string | null) {
  return ['This message is from JibJarb, not from the user. The machine, or the program that carried out your last turn, restarted, and the turn was cut short. Commands, background work and subagents that were running have been stopped.',
    unseen !== null ? `You may not have seen the message this turn was about:\n\n${unseen.replace(/^/gm, '> ')}\n\nCheck whether any of it was done already, then carry it out.`
      : background ? `You had already answered and were only waiting for: ${background.join(' · ')}. Start that again if it is still needed. If you had asked the user something, they have not answered yet: do not decide it for them, and keep waiting.`
        : 'Check what was finished and whether any file was left half written, then continue where you stopped. If you were waiting for the user to approve or decide something, ask them again.'].join('\n\n')
}
