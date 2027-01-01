import { A, useSearchParams } from '@solidjs/router'
import { createEffect, createMemo, createSignal, For, on, onCleanup, Show } from 'solid-js'
import { createStore, reconcile } from 'solid-js/store'
import type { MachineView, WorktreeList, WorktreeView } from '../protocol/index.ts'
import { ago, api } from './api.ts'
import { LASTING, n, Undo, type Done } from './branches.tsx'
import { tilde } from './sheets.tsx'
import { Check, Err, Icon, Select, Sheet } from './ui.tsx'

/** What tells a worktree apart: those made here are in a folder of their own, which has the name. */
export const treeName = (path: string) => path.match(/\/worktrees\/([^/]+)\/[^/]+$/)?.[1] ?? path.split('/').at(-1)!
type Row = WorktreeView & { key: string; machineId: string; machine: string }
/** A session that is not archived works in it. */
const used = (t: Row) => t.others > 0 || t.sessions.some((s) => !s.archived)
/** Nothing would be lost with it. */
const spent = (t: Row) => !t.loses && t.merged !== 'no' && !t.changed && !t.why
const label = (t: Row) => t.branch ?? `No branch, at ${t.head.slice(0, 8)}`
const folder = (repo: string) => repo.replace(/\/\.git$/, '')

/** The worktrees on all machines: which are merged, which are still used, and cleaning them up. */
export function Worktrees(p: { machines: MachineView[] }) {
  const [params] = useSearchParams(), [lists, setLists] = createStore<Record<string, { l?: WorktreeList; err?: string; busy?: boolean }>>({})
  const [only, setOnly] = createSignal(''), [q, setQ] = createSignal(''), [del, setDel] = createSignal<Row[] | null>(null), [done, setDone] = createSignal<Done[]>([])
  const turns = new Map<string, number>(); let over = false; onCleanup(() => { over = true })
  const load = async (id: string, fetch: boolean) => {
    const mine = (turns.get(id) ?? 0) + 1, last = () => !over && turns.get(id) === mine; turns.set(id, mine); setLists(id, (x) => ({ ...x, busy: true, err: undefined }))
    try { const l = await api<WorktreeList>('POST', `/api/machines/${id}/worktrees`, { fetch }); if (last()) setLists(id, 'l', reconcile(l, { key: 'path' })) } catch (e: any) { if (last()) setLists(id, 'err', e.message) } finally { if (last()) setLists(id, 'busy', false) }
    return last()
  }
  const able = createMemo(() => p.machines.filter((m) => m.online && m.inventory?.trees).map((m) => m.id), [], { equals: (a, b) => a.join() === b.join() })
  // What the clones know is there at once; the remotes may take a while. A machine that comes back is asked then.
  createEffect(on(able, (now, before) => { for (const id of now) if (!before?.includes(id)) void load(id, false).then((ok) => { if (ok && lists[id]?.l?.trees.length) void load(id, true) }) }))
  const shown = () => p.machines.filter((m) => !only() || m.id === only()), busy = () => able().some((id) => lists[id]?.busy), many = () => p.machines.length > 1
  const all = createMemo(() => shown().flatMap((m) => (able().includes(m.id) ? lists[m.id]?.l?.trees ?? [] : []).map((t): Row => ({ ...t, key: `${m.id} ${t.path}`, machineId: m.id, machine: m.name }))).sort((a, b) => b.at - a.at))
  const rows = createMemo(() => { const w = q().trim().toLowerCase(); return all().filter((t) => [label(t), t.project, t.machine, t.path, ...t.sessions.map((s) => s.title)].some((x) => x.toLowerCase().includes(w))) })
  const ready = () => rows().filter((t) => spent(t) && !used(t)), rest = () => rows().filter((t) => !spent(t) && !used(t)), working = () => rows().filter(used), can = () => rows().filter(spent)
  const state = (t: Row) => t.isBase ? 'Default branch' : t.merged === 'content' ? 'Changes merged' : t.merged === 'yes' ? t.behind ? 'Merged' : `Same as ${t.base}` : 'Not merged'
  const detail = (t: Row) => [t.project, many() ? t.machine : '', t.changed ? n(t.changed, 'uncommitted change') : '', t.merged === 'no' && t.ahead ? n(t.ahead, 'commit') + ' ahead' : '', t.missing ? 'its folder is gone' : '', t.why ?? '', t.at ? ago(t.at) : ''].filter(Boolean).join(' · ')
  let found = false
  const Item = (r: { t: Row }) => { const t = r.t, here = () => !!params.session && t.sessions.some((s) => s.id === params.session), s = () => t.sessions.find((s) => !s.archived) ?? t.sessions[0]
    return <li class="branch" classList={{ here: here() }} aria-current={here() ? 'true' : undefined} ref={(e) => { if (here() && !found) { found = true; queueMicrotask(() => e.scrollIntoView({ block: 'center' })) } }}>
      <div class="grow"><b class="clip" title={label(t)}>{label(t)}</b><small class="clip mut" title={t.subject}>{detail(t)}</small><small class="clip mut" title={t.path}>{tilde(t.path)}</small></div>
      <span class="state" title={t.merged === 'content' ? `Squashed or rebased: ${t.base} already has these changes` : undefined}>{state(t)}</span>
      <span class="where"><Show when={s()} fallback={<span class="tag">{t.others ? 'Used by someone else' : 'No session'}</span>}>{(s) => <A class="tag" href={'/s/' + s().id} title={`Open “${s().title}”`}><Show when={s().archived}><Icon n="archive" /></Show><span class="clip">{s().title}</span></A>}</Show></span>
      <Show when={!t.why} fallback={<span class="spare" />}><button class="icon" aria-label={`Delete the worktree ${label(t)}`} title="Delete" onClick={() => setDel([t])}><Icon n="trash" /></button></Show></li> }
  const Group = (g: { name: string; about: string; list: Row[] }) => <Show when={g.list.length}><section aria-label={g.name}><h3>{g.name}<span>{g.list.length}</span></h3><p class="mut about-group">{g.about}</p><ul class="projects"><For each={g.list}>{(t) => <Item t={t} />}</For></ul></section></Show>
  const silent = () => shown().filter((m) => !able().includes(m.id)), ask = () => { for (const m of shown()) if (able().includes(m.id)) void load(m.id, true) }
  return <><div class="scroll"><div class="content start trees"><div class="row"><h2>Worktrees</h2><button class="quiet push" disabled={busy() || !able().length} onClick={ask}><Icon n="retry" />{busy() ? 'Checking…' : 'Check again'}</button><Show when={can().length}><button class="line" onClick={() => setDel(can())}><Icon n="trash" />Clean up…</button></Show></div>
    <p class="mut">Copies of a project’s files, each on a branch of its own{many() ? ', on all your machines' : ''}.</p>
    <For each={shown()}>{(m) => <Show when={able().includes(m.id)}><Err m={lists[m.id]?.err && `${m.name}: ${lists[m.id]!.err}`} /><For each={lists[m.id]?.l?.errors}>{(e) => <Err m={`${m.name}: ${e}`} />}</For></Show>}</For>
    <For each={silent()}>{(m) => <p class="mut silent" role="status">{m.online ? `The daemon on ${m.name} has to update before its worktrees can be shown.` : `${m.name} is offline, so its worktrees are not shown.`}</p>}</For>
    <Undo done={done()} where="on the machine" />
    <div class="branches"><Show when={many() || all().length > 8}><div class="filters"><label class="search"><Icon n="search" /><input type="text" aria-label="Search worktrees" placeholder="Search worktrees" value={q()} onInput={(e) => setQ(e.target.value)} /></label>
      <Show when={many()}><Select label="Machine" value={only()} onChange={setOnly} items={[{ value: '', label: 'All machines' }, ...p.machines.map((m) => ({ value: m.id, label: m.name }))]} /></Show></div></Show>
      <Show when={rows().length} fallback={<p class="mut">{busy() && !all().length ? 'Loading…' : q() ? 'No worktree matches.' : able().length ? 'No worktrees. A session gets one when you choose New worktree for it.' : ''}</p>}>
        <Group name="Ready to clean up" about="Merged, nothing uncommitted, and no open session uses them." list={ready()} />
        <Group name="Unused, with something left" about="No open session uses them, but look before you delete." list={rest()} />
        <Group name="In use" about="A session that is not archived works in them." list={working()} /></Show>
      <For each={shown()}>{(m) => <Show when={lists[m.id]?.l?.more}>{(x) => <p class="mut">{x()} more on {m.name} not shown.</p>}</Show>}</For></div></div></div>
    <Show when={del()} keyed>{(l) => <DeleteTrees list={l} many={many()} onClose={() => setDel(null)} onDone={(d, ids) => { if (d.length) setDone(d); for (const id of ids) void load(id, false) }} />}</Show></>
}

function DeleteTrees(p: { list: Row[]; /** There is more than one machine. */ many: boolean; onClose: () => void; onDone: (d: Done[], machines: Set<string>) => void }) {
  const [list, setList] = createSignal(p.list), bulk = p.list.length > 1, one = p.list[0]!
  const stays = (t: Row) => t.isBase || !t.branch || bulk && LASTING.test(t.branch)
  // One that a session still uses, or that has a lasting branch, is only deleted when chosen, and commits only when asked for.
  const [off, setOff] = createSignal(new Set(bulk ? p.list.filter((t) => used(t) || stays(t)).map((t) => t.key) : [])), [too, setToo] = createSignal(bulk || !one.loses), [busy, setBusy] = createSignal(0), [err, setErr] = createSignal('')
  const chosen = () => list().filter((t) => !off().has(t.key)), branch = (t: Row) => too() && !stays(t), lost = () => !bulk && one.loses && (branch(one) || !one.branch)
  const flip = (key: string, on: boolean) => setOff((s) => { const x = new Set(s); if (on) x.delete(key); else x.add(key); return x })
  const go = async () => {
    setErr(''); const done: Done[] = [], gone = new Set<string>(), touched = new Set<string>(), bad: string[] = []
    // One failure does not stop the others; each is checked again on the machine.
    for (const [i, t] of chosen().entries()) { setBusy(i + 1); touched.add(t.machineId); try {
      const r = await api('POST', `/api/machines/${t.machineId}/worktrees/delete`, { repo: t.repo, path: t.path, branch: t.branch, head: t.head, changed: t.changed, withBranch: branch(t), force: !bulk && (lost() || t.changed > 0) })
      gone.add(t.key); if (branch(t)) done.push({ name: t.branch!, sha: t.head, repo: folder(t.repo), machine: p.many ? t.machine : undefined }); if (r.error) bad.push(r.error) } catch (e: any) { bad.push(e.message) } }
    setBusy(0); p.onDone(done, touched)
    if (bad.length) { setErr(bad.join('\n')); setList((l) => l.filter((t) => !gone.has(t.key))) } else p.onClose()
  }
  const open = () => chosen().filter(used)
  return <Sheet title={bulk ? 'Clean up worktrees' : 'Delete worktree'} onClose={p.onClose}><div class="stack">
    <Show when={bulk} fallback={<p style={{ 'overflow-wrap': 'anywhere' }}><b>{label(one)}</b><br /><small>{tilde(one.path)} on {one.machine}</small></p>}><p class="mut">All of these are merged and have nothing uncommitted.</p>
      <div class="deleting"><For each={list()}>{(t) => <Check checked={!off().has(t.key)} disabled={!!busy()} onChange={(v) => flip(t.key, v)}><span class="clip" title={t.path}>{label(t)}</span><small class="mut push clip">{[used(t) ? 'in use' : '', t.project, p.many ? t.machine : ''].filter(Boolean).join(' · ')}</small></Check>}</For></div></Show>
    <Show when={list().some((t) => !stays(t))}><Check checked={too()} disabled={!!busy()} onChange={setToo}>{bulk ? 'Delete their branches too' : 'Delete the branch too'}</Check></Show>
    <p class="mut">Everything in the {chosen().length === 1 ? 'folder' : 'folders'} is deleted, also ignored files such as .env.{one.loses && !lost() && !bulk ? ' The branch keeps its commits.' : ''}</p>
    <Show when={open().length}><p class="warn-t" role="alert">{open().length === 1 ? open()[0]!.sessions.find((s) => !s.archived) ? `The session “${open()[0]!.sessions.find((s) => !s.archived)!.title}” stays readable, but cannot go on.` : 'The session of someone else stays readable, but cannot go on.' : 'The sessions that still use them stay readable, but cannot go on.'}</p></Show>
    <Show when={lost()}><p class="warn-t" role="alert">Not merged. {one.ahead ? n(one.ahead, 'commit') : 'Its commits'} would be left without a branch, and Git removes such commits after a while.</p></Show>
    <Show when={!bulk && one.changed}><p class="warn-t" role="alert">{n(one.changed, 'uncommitted change')} will be lost for good.</p></Show>
    <Err m={err()} /><div class="actions"><button class="line" onClick={p.onClose}>{err() ? 'Close' : 'Cancel'}</button><button class="danger" disabled={!!busy() || !chosen().length} onClick={() => void go()}>{busy() ? bulk ? `Deleting ${busy()} of ${chosen().length}…` : 'Deleting…' : bulk ? `Delete ${chosen().length}` : lost() || one.changed ? 'Delete anyway' : 'Delete'}</button></div></div></Sheet>
}
