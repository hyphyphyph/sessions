import { A, useSearchParams } from '@solidjs/router'
import { createEffect, createMemo, createSignal, For, on, onCleanup, Show } from 'solid-js'
import { createStore, reconcile } from 'solid-js/store'
import type { MachineView, WorktreeList, WorktreeView } from '../protocol/index.ts'
import { ago, api } from './api.ts'
import { LASTING, n, Undo, type Done } from './branches.tsx'
import { tilde } from './sheets.tsx'
import { Check, Err, Icon, Select, Sheet } from './ui.tsx'

/** What a worktree is called. Those made here are in a folder of their own, which has the name they started with. */
export const treeName = (path: string, name?: string) => name ?? path.match(/\/worktrees\/([^/]+)\/[^/]+$/)?.[1] ?? path.split('/').at(-1)!
type Row = WorktreeView & { key: string; machineId: string; machine: string }
/** Nothing would be lost with it. */
const spent = (t: Row) => !t.loses && t.merged !== 'no' && !t.changed && !t.why
/** Sessions that are not archived. */
const open = (t: Row) => t.sessions.filter((s) => !s.archived)
/** Someone may still need it. An open session does not count once its work is merged, but does as long as it has not committed any. */
const used = (t: Row) => t.others > 0 || open(t).length > 0 && !(spent(t) && t.worked)
/** Safe to delete and not needed any more. A lasting branch is often there for good, and so is a worktree someone made by hand. */
const ready = (t: Row) => spent(t) && !used(t) && !t.isBase && !(t.branch && LASTING.test(t.branch)) && (!!t.name || t.sessions.some((s) => s.made))
const title = (t: Row) => treeName(t.path, t.name), label = (t: Row) => t.branch ?? `No branch, at ${t.head.slice(0, 8)}`
const folder = (repo: string) => repo.replace(/\/\.git$/, '')

const state = (t: Row) => ready(t) ? 'Can be deleted' : t.changed ? n(t.changed, 'uncommitted change') : t.isBase ? 'Default branch' : t.merged !== 'no' ? used(t) && !t.worked ? 'No commits yet' : 'Merged' : t.ahead ? n(t.ahead, 'commit') + ' not merged' : 'Not merged'

/** The worktrees JibJarb has to do with, on all machines: those of each project, what they are for, and cleaning them up. */
export function Worktrees(p: { machines: MachineView[] }) {
  const [params] = useSearchParams(), [lists, setLists] = createStore<Record<string, { l?: WorktreeList; err?: string; busy?: boolean }>>({})
  const [only, setOnly] = createSignal(''), [q, setQ] = createSignal(''), [del, setDel] = createSignal<Row[] | null>(null), [done, setDone] = createSignal<Done[]>([]), [named, setNamed] = createSignal<Row | null>(null), [tidy, setTidy] = createSignal(false)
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
  const rows = createMemo(() => { const w = q().trim().toLowerCase(); return all().filter((t) => [title(t), label(t), t.project, t.of?.name ?? '', t.machine, t.path, ...t.sessions.map((s) => s.title)].some((x) => x.toLowerCase().includes(w))) })
  const order = (t: Row) => ready(t) ? 2 : used(t) ? 0 : 1, idle = () => rows().filter(ready), deletable = () => rows().filter((t) => !t.why)
  const groups = createMemo(() => [...Map.groupBy(rows(), (t) => t.of?.id ?? t.project)].map(([key, l]) => ({ key, name: l[0]!.of?.name ?? l[0]!.project, list: l.sort((a, b) => order(a) - order(b) || b.at - a.at) })).sort((a, b) => a.name.localeCompare(b.name)))
  const hidden = () => shown().reduce((sum, m) => sum + (able().includes(m.id) ? lists[m.id]?.l?.hidden ?? 0 : 0), 0)
  const detail = (t: Row) => [label(t), many() ? t.machine : '', t.missing ? 'its folder is gone' : '', t.why ?? '', t.at ? ago(t.at) : ''].filter(Boolean).join(' · ')
  let found = false
  const Item = (r: { t: Row }) => { const t = r.t, here = () => !!params.session && t.sessions.some((s) => s.id === params.session), s = () => open(t)[0] ?? t.sessions[0]
    return <li class="branch" classList={{ here: here() }} aria-current={here() ? 'true' : undefined} ref={(e) => { if (here() && !found) { found = true; queueMicrotask(() => e.scrollIntoView({ block: 'center' })) } }}>
      <div class="grow"><b class="clip" title={title(t)}>{title(t)}</b><small class="clip mut" title={`${tilde(t.path)}\n${t.subject}`}>{detail(t)}</small></div>
      <span class="state" classList={{ ready: ready(t) }} title={t.merged === 'content' ? `Squashed or rebased: ${t.base} already has these changes` : undefined}>{state(t)}</span>
      <span class="where"><Show when={s()} fallback={<span class="tag">{t.others ? 'Used by someone else' : 'No session'}</span>}>{(s) => <A class="tag" href={'/s/' + s().id} title={s().made ? `Made by the agent of “${s().title}”` : `Open “${s().title}”`}><Show when={s().archived}><Icon n="archive" /></Show><span class="clip">{s().title}</span></A>}</Show></span>
      <Show when={t.name}><button class="icon" aria-label={`Rename the worktree ${title(t)}`} title="Rename" onClick={() => setNamed(t)}><Icon n="edit" /></button></Show>
      <Show when={!t.why} fallback={<span class="spare" />}><button class="icon" aria-label={`Delete the worktree ${title(t)}`} title="Delete" onClick={() => { setTidy(false); setDel([t]) }}><Icon n="trash" /></button></Show></li> }
  const silent = () => shown().filter((m) => !able().includes(m.id)), ask = () => { for (const m of shown()) if (able().includes(m.id)) void load(m.id, true) }
  return <><div class="scroll"><div class="content start trees"><div class="row"><h2>Worktrees</h2><button class="quiet push" disabled={busy() || !able().length} onClick={ask}><Icon n="retry" />{busy() ? 'Checking…' : 'Check again'}</button><Show when={deletable().length}><button class="line" onClick={() => { setTidy(true); setDel(deletable()) }}><Icon n="trash" />Clean up{idle().length ? ` ${idle().length}` : ''}…</button></Show></div>
    <p class="mut">Copies of your projects that sessions work in, each on a branch of its own.</p>
    <For each={shown()}>{(m) => <Show when={able().includes(m.id)}><Err m={lists[m.id]?.err && `${m.name}: ${lists[m.id]!.err}`} /><For each={lists[m.id]?.l?.errors}>{(e) => <Err m={`${m.name}: ${e}`} />}</For></Show>}</For>
    <For each={silent()}>{(m) => <p class="mut silent" role="status">{m.online ? `The daemon on ${m.name} has to update before its worktrees can be shown.` : `${m.name} is offline, so its worktrees are not shown.`}</p>}</For>
    <Undo done={done()} where="on the machine" />
    <div class="branches"><Show when={many() || all().length > 8}><div class="filters"><label class="search"><Icon n="search" /><input type="text" aria-label="Search worktrees" placeholder="Search worktrees" value={q()} onInput={(e) => setQ(e.target.value)} /></label>
      <Show when={many()}><Select label="Machine" value={only()} onChange={setOnly} items={[{ value: '', label: 'All machines' }, ...p.machines.map((m) => ({ value: m.id, label: m.name }))]} /></Show></div></Show>
      <Show when={rows().length} fallback={<p class="mut">{busy() && !all().length ? 'Loading…' : q() ? 'No worktree matches.' : able().length ? 'No worktrees. A session gets one when you choose New worktree for it.' : ''}</p>}>
        <For each={groups()}>{(g) => <section aria-label={g.name}><h3>{g.name}<span>{g.list.length}</span></h3><ul class="projects"><For each={g.list}>{(t) => <Item t={t} />}</For></ul></section>}</For></Show>
      <For each={shown()}>{(m) => <Show when={lists[m.id]?.l?.more}>{(x) => <p class="mut">{x()} more on {m.name} not shown.</p>}</Show>}</For>
      <Show when={hidden()}><p class="mut">{n(hidden(), 'other worktree')} that JibJarb did not make {hidden() === 1 ? 'is' : 'are'} not shown.</p></Show></div></div></div>
    <Show when={named()} keyed>{(t) => <Rename t={t} onClose={() => setNamed(null)} onDone={() => { setNamed(null); void load(t.machineId, false) }} />}</Show>
    <Show when={del()} keyed>{(l) => <DeleteTrees list={l} bulk={tidy()} many={many()} onClose={() => setDel(null)} onDone={(d, ids) => { if (d.length) setDone(d); for (const id of ids) void load(id, false) }} />}</Show></>
}

function Rename(p: { t: Row; onClose: () => void; onDone: () => void }) {
  const [name, setName] = createSignal(title(p.t)), [busy, setBusy] = createSignal(false), [err, setErr] = createSignal('')
  const save = async (e: Event) => { e.preventDefault(); setBusy(true); setErr(''); try { await api('POST', `/api/machines/${p.t.machineId}/worktrees/rename`, { path: p.t.path, name: name().trim() }); p.onDone() } catch (e: any) { setErr(e.message); setBusy(false) } }
  return <Sheet title="Rename worktree" onClose={p.onClose}><form class="stack" onSubmit={save}>
    <label class="f">Name<input type="text" maxLength={60} value={name()} onInput={(e) => setName(e.target.value)} /></label>
    <p class="mut">Its folder and the branch {label(p.t)} keep their names, so that the agent can go on in it.</p>
    <Err m={err()} /><div class="actions"><button type="button" class="line" onClick={p.onClose}>Cancel</button><button class="primary" disabled={busy() || !name().trim()}>{busy() ? 'Saving…' : 'Save'}</button></div></form></Sheet>
}

/** Deletes one, or cleans up: then all are listed, and those that are not needed any more are checked. */
function DeleteTrees(p: { list: Row[]; bulk: boolean; /** There is more than one machine. */ many: boolean; onClose: () => void; onDone: (d: Done[], machines: Set<string>) => void }) {
  const [list, setList] = createSignal(p.list), bulk = p.bulk, one = p.list[0]!
  const stays = (t: Row) => t.isBase || !t.branch || bulk && (LASTING.test(t.branch) || t.merged === 'no')
  // When cleaning up, a branch that is not merged always stays, and with it its commits.
  const [off, setOff] = createSignal(new Set(bulk ? p.list.filter((t) => !ready(t)).map((t) => t.key) : [])), [too, setToo] = createSignal(bulk || !one.loses), [busy, setBusy] = createSignal(0), [err, setErr] = createSignal('')
  const chosen = () => list().filter((t) => !off().has(t.key)), branch = (t: Row) => too() && !stays(t), lost = () => !bulk && one.loses && (branch(one) || !one.branch)
  const flip = (key: string, on: boolean) => setOff((s) => { const x = new Set(s); if (on) x.delete(key); else x.add(key); return x })
  const all = (on: boolean) => setOff(new Set(on ? [] : list().map((t) => t.key)))
  const parts = () => [{ name: 'Not needed any more', about: 'Merged, and nothing is uncommitted.', list: list().filter(ready) }, { name: 'Not in use', about: 'No open session works in them, but look before you delete.', list: list().filter((t) => !ready(t) && !used(t)) }, { name: 'In use', about: 'An open session works in them.', list: list().filter(used) }].filter((g) => g.list.length)
  /** Commits that no branch would have any more. */
  const adrift = (t: Row) => t.loses && !t.branch, dirty = () => chosen().reduce((sum, t) => sum + t.changed, 0), kept = () => chosen().filter((t) => t.loses && t.branch).length, risky = () => lost() || dirty() > 0 || bulk && chosen().some(adrift)
  const go = async () => {
    setErr(''); const done: Done[] = [], gone = new Set<string>(), touched = new Set<string>(), bad: string[] = []
    // One failure does not stop the others; each is checked again on the machine.
    for (const [i, t] of chosen().entries()) { setBusy(i + 1); touched.add(t.machineId); try {
      const r = await api('POST', `/api/machines/${t.machineId}/worktrees/delete`, { repo: t.repo, path: t.path, branch: t.branch, head: t.head, changed: t.changed, withBranch: branch(t), force: t.changed > 0 || (bulk ? adrift(t) : lost()) })
      gone.add(t.key); if (branch(t)) done.push({ name: t.branch!, sha: t.head, repo: folder(t.repo), machine: p.many ? t.machine : undefined }); if (r.error) bad.push(r.error) } catch (e: any) { bad.push(e.message) } }
    setBusy(0); p.onDone(done, touched)
    if (bad.length) { setErr(bad.join('\n')); setList((l) => l.filter((t) => !gone.has(t.key))) } else p.onClose()
  }
  const theirs = () => chosen().flatMap(open).filter((s) => !s.made), others = () => chosen().some((t) => t.others)
  return <Sheet title={bulk ? 'Clean up worktrees' : 'Delete worktree'} onClose={p.onClose}><div class="stack">
    <Show when={bulk} fallback={<p style={{ 'overflow-wrap': 'anywhere' }}><b>{title(one)}</b><br /><small>{label(one)}</small><br /><small>{tilde(one.path)} on {one.machine}</small></p>}><div class="row"><span class="mut" role="status">{chosen().length} of {list().length} checked</span><button class="quiet push" disabled={!!busy() || !off().size} onClick={() => all(true)}>Check all</button><button class="quiet" disabled={!!busy() || !chosen().length} onClick={() => all(false)}>Uncheck all</button></div>
      <div class="deleting"><For each={parts()}>{(g) => <section aria-label={g.name}><h3>{g.name}</h3><p class="mut">{g.about}</p><For each={g.list}>{(t) => <Check checked={!off().has(t.key)} disabled={!!busy()} onChange={(v) => flip(t.key, v)}><span class="clip" title={`${label(t)}\n${tilde(t.path)}`}>{title(t)}</span><small class="mut push clip">{[ready(t) ? '' : state(t), t.of?.name ?? t.project, p.many ? t.machine : ''].filter(Boolean).join(' · ')}</small></Check>}</For></section>}</For></div></Show>
    <Show when={(bulk ? chosen() : list()).some((t) => !stays(t))}><Check checked={too()} disabled={!!busy()} onChange={setToo}>{bulk ? 'Delete their merged branches too' : 'Delete the branch too'}</Check></Show>
    <p class="mut">Everything in the {chosen().length === 1 ? 'folder' : 'folders'} is deleted, also ignored files such as .env.{one.loses && !lost() && !bulk ? ' The branch keeps its commits.' : ''}{bulk && kept() ? ' Branches that are not merged stay, with their commits.' : ''}</p>
    <Show when={theirs().length}><p class="mut">{theirs().length === 1 ? `The session “${theirs()[0]!.title}” is archived. If you write to it again, it goes on in a new worktree.` : `${theirs().length} open sessions are archived. One you write to again goes on in a new worktree.`}</p></Show>
    <Show when={others()}><p class="warn-t" role="alert">Someone else has an open session in {bulk ? 'one of them' : 'it'}.</p></Show>
    <Show when={lost()}><p class="warn-t" role="alert">Not merged. {one.ahead ? n(one.ahead, 'commit') : 'Its commits'} would be left without a branch, and Git removes such commits after a while.</p></Show>
    <Show when={bulk && chosen().some(adrift)}><p class="warn-t" role="alert">Some commits would be left without a branch, and Git removes such commits after a while.</p></Show>
    <Show when={dirty()}><p class="warn-t" role="alert">{n(dirty(), 'uncommitted change')} will be lost for good.</p></Show>
    <Err m={err()} /><div class="actions"><button class="line" onClick={p.onClose}>{err() ? 'Close' : 'Cancel'}</button><button class="danger" disabled={!!busy() || !chosen().length} onClick={() => void go()}>{busy() ? bulk ? `Deleting ${busy()} of ${chosen().length}…` : 'Deleting…' : `Delete${bulk ? ` ${chosen().length}` : ''}${risky() ? ' anyway' : ''}`}</button></div></div></Sheet>
}
