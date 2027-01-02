import type { Glance, ThreadSummary } from '../protocol/index.ts'
import type { Db } from './db.ts'

/** Finished sessions that are looked at, and all sessions at most. */
const DONE = 12, MOST = 60
/** What finished turns came to, by run. They do not change any more. */
const known = new Map<string, Glance>(), KNOWN = 1000

/** What the sessions shown on the home page ask, do now or have done: those at work, and the last finished ones. Read from the events of their last turn. */
export async function glances(db: Db, threads: ThreadSummary[]): Promise<Glance[]> {
  const here = threads.filter((t) => !t.archived), want = [...here.filter((t) => t.run), ...here.filter((t) => !t.run && !t.parentId).slice(0, DONE)].slice(0, MOST), busy = new Set(want.filter((t) => t.run).map((t) => t.id))
  if (!want.length) return []
  const runs = await db.rows<{ thread: string; run: string }>('select x.id as thread, r.id as run from unnest($1::uuid[]) x(id) cross join lateral (select id from runs where thread_id=x.id order by generation desc limit 1) r', [want.map((t) => t.id)])
  const out = new Map<string, Glance>(), fresh = runs.filter((r) => { const k = busy.has(r.thread) ? undefined : known.get(r.run); if (k) out.set(r.run, k); return !k })
  for (const r of fresh) out.set(r.run, { id: r.thread, ask: null, said: '', now: null, step: null, files: 0, additions: 0, deletions: 0 })
  // Without the output of tools and the text of diffs, which can be large.
  const rows = fresh.length ? await db.rows(`select e.run_id as run, e.at, e.body->>'type' as type, e.body->>'item' as item, e.body->>'delta' as delta, e.body->>'name' as name, e.body->>'summary' as summary, e.body->>'about' as about, e.body->>'approvalId' as approval,
      case when e.body->>'type' in ('approval_requested','plan') then e.body end as body, case when jsonb_typeof(e.body->'files')='array' then (select jsonb_agg(f-'diff') from jsonb_array_elements(e.body->'files') f) end as files
    from events e where e.run_id=any($1) and e.body->>'type' in ('text','tool_started','tool_finished','approval_requested','approval_resolved','plan') and not (e.body->>'type' in ('text','tool_started') and e.body ? 'parent') order by e.thread_id, e.seq`, [fresh.map((r) => r.run)]) : []
  const at = new Map<string, { item: string; tools: Map<string, NonNullable<Glance['now']>>; paths: Set<string> }>()
  for (const e of rows) {
    const g = out.get(e.run)!, s = at.get(e.run) ?? { item: '', tools: new Map(), paths: new Set() }; at.set(e.run, s)
    if (e.type === 'text') { g.said = s.item === e.item ? g.said + e.delta : e.delta; s.item = e.item }
    else if (e.type === 'tool_started') s.tools.set(e.item, { name: e.name, summary: String(e.summary ?? '').slice(0, 2000), about: e.about ?? undefined, at: Number(e.at) })
    else if (e.type === 'tool_finished') { s.tools.delete(e.item); for (const f of e.files ?? []) { s.paths.add(f.path); g.additions += f.additions; g.deletions += f.deletions } }
    else if (e.type === 'approval_requested') g.ask = e.body
    else if (e.type === 'approval_resolved') { if (g.ask?.approvalId === e.approval) g.ask = null }
    else if (e.type === 'plan') { const l = e.body.steps as { text: string; status: string }[], n = l.filter((x) => x.status === 'done').length; g.step = l.length && n < l.length ? { n: n + 1, of: l.length, text: (l.find((x) => x.status === 'active') ?? l.find((x) => x.status !== 'done'))!.text } : null }
  }
  for (const r of fresh) {
    const g = out.get(r.run)!, s = at.get(r.run); g.said = g.said.trim(); g.said = busy.has(r.thread) ? g.said.slice(-4000) : g.said.slice(0, 4000); g.files = s?.paths.size ?? 0
    if (busy.has(r.thread)) g.now = [...s?.tools.values() ?? []].at(-1) ?? null
    else { g.ask = g.step = null; known.set(r.run, g); if (known.size > KNOWN) known.delete(known.keys().next().value!) }
  }
  return [...out.values()]
}
