import { A } from '@solidjs/router'
import { batch, createMemo, createSignal, For, onCleanup, onMount, Show } from 'solid-js'
import { createStore, reconcile } from 'solid-js/store'
import { losesWork, type BranchList, type BranchView, type MachineView, type ProjectView } from '../protocol/index.ts'
import { ago, api, hub } from './api.ts'
import { tilde } from './sheets.tsx'
import { Check, Copy, Err, Icon, Sheet } from './ui.tsx'

export const n = (x: number, what: string) => `${x} ${what}${x === 1 ? '' : 's'}`
const isMerged = (b: BranchView) => b.local?.merged !== 'no' && b.remote?.merged !== 'no'
/** Often merged into the default branch and still needed, so never suggested for deletion. */
export const LASTING = /^(main|master|trunk|dev|develop|development|staging|stable|production|prod|gh-pages|release([/-].*)?)$/
/** The copy on the machine can go: nothing has it checked out, or only a worktree that goes with it. */
const free = (b: BranchView) => !!b.local && (!b.usedIn || !!b.tree && !b.tree.why)
export type Done = { name: string; sha: string; /** Needed when they are not all in the folder the page is about. */ repo?: string; machine?: string }
/** The commits to go back to: one, unless both copies are deleted and each has something the other lacks. */
const tips = (b: BranchView, w: { local: boolean; remote: boolean }) => w.local && w.remote ? !b.unpulled ? [b.local!.sha] : b.unpushed ? [b.local!.sha, b.remote!.sha] : [b.remote!.sha] : [(w.local ? b.local : b.remote)!.sha]

const quoted = (s: string) => `'${s.replaceAll("'", "'\\''")}'`
/** What was deleted, and the commands that bring the branches back. */
export const Undo = (p: { done: Done[]; where: string }) => <Show when={p.done.length}><div class="undo" role="status"><span>Deleted {new Set(p.done.map((d) => d.name)).size === 1 ? p.done[0]!.name : `${new Set(p.done.map((d) => d.name)).size} branches`}. To bring back, run this {p.where}:</span><For each={p.done}>{(d) => <div class="row"><code class="grow">git branch {d.name} {d.sha.slice(0, 12)}</code><Show when={d.machine}><small>{d.machine}</small></Show><Copy text={`git ${d.repo ? `-C ${quoted(d.repo)} ` : ''}branch ${quoted(d.name)} ${d.sha}`} /></div>}</For></div></Show>

/** The branches of a project here and on its remote, what is merged, and deleting them. */
export function Branches(p: { p: ProjectView; machine?: MachineView }) {
  const [s, setS] = createStore<{ l: BranchList | null }>({ l: null }), [busy, setBusy] = createSignal(false), [err, setErr] = createSignal(''), [asked, setAsked] = createSignal(0), [q, setQ] = createSignal(''), [del, setDel] = createSignal<BranchView[] | null>(null), [done, setDone] = createSignal<Done[]>([])
  let turn = 0; onCleanup(() => { turn = -1 })
  const load = async (fetch: boolean) => {
    if (turn < 0) return
    const mine = ++turn; setBusy(true); setErr('')
    try { const l = await api<BranchList>('POST', `/api/projects/${p.p.id}/branches`, { fetch }); if (mine === turn) batch(() => { setS('l', reconcile(l, { key: 'name' })); if (fetch && !l.error) setAsked(Date.now()) }) } catch (e: any) { if (mine === turn) setErr(e.message) } finally { if (mine === turn) setBusy(false) }
  }
  // What the clone knows is there at once; the remote may take a while.
  onMount(async () => { await load(false); if (turn === 1 && s.l?.remote) void load(true) })
  const machine = () => p.machine?.name ?? 'the machine', remote = () => s.l?.remote ?? 'the remote', rows = createMemo(() => (s.l?.branches ?? []).filter((b) => b.name.toLowerCase().includes(q().trim().toLowerCase())))
  const open = () => rows().filter((b) => !b.base && !isMerged(b)), merged = () => rows().filter((b) => !b.base && isMerged(b)), ready = () => merged().filter((b) => !b.usedIn || free(b) && !b.tree!.changed)
  const state = (b: BranchView) => b.base ? 'Default branch' : isMerged(b) ? (b.local ?? b.remote)!.merged === 'content' ? 'Changes merged' : b.ahead || b.behind ? 'Merged' : `Same as ${s.l!.base}` : [b.ahead ? `${b.ahead} ahead` : '', b.behind ? `${b.behind} behind` : ''].filter(Boolean).join(', ')
  const detail = (b: BranchView) => [b.unpushed ? `${b.unpushed} not pushed` : '', b.unpulled ? `${b.unpulled} not pulled` : '', b.tree?.changed ? n(b.tree.changed, 'uncommitted change') : '', b.tree?.why ?? '', b.usedIn ? `checked out in ${tilde(b.usedIn)}` : '', b.subject, ago(b.at)].filter(Boolean).join(' · ')
  /** The session that works in a folder. */
  const session = (path: string) => hub.state?.threads.find((t) => t.target.machineId === p.p.machineId && t.path === path)
  const Row = (r: { b: BranchView }) => <li class="branch"><div class="grow"><b class="clip" title={r.b.name}>{r.b.name}</b><small class="clip mut" title={`${r.b.subject}\n${r.b.author}`}>{detail(r.b)}</small></div>
    <span class="state" title={r.b.local?.merged === 'content' || r.b.remote?.merged === 'content' ? `Squashed or rebased: ${s.l!.base} already has these changes` : undefined}>{state(r.b)}</span>
    <span class="where"><Show when={r.b.usedIn && r.b.usedIn !== p.p.path}><Show when={session(r.b.usedIn!)} fallback={<span class="tag">Worktree</span>}>{(t) => <A class="tag" href={'/s/' + t().id} title={`Open “${t().title}”`}>Worktree</A>}</Show></Show><Show when={r.b.local}><span class="tag">Local</span></Show><Show when={r.b.remote}><span class="tag">{remote()}</span></Show></span>
    <Show when={!r.b.base && (r.b.remote || free(r.b))} fallback={<span class="spare" />}><button class="icon" aria-label={`Delete ${r.b.name}`} title="Delete" onClick={() => setDel([r.b])}><Icon n="trash" /></button></Show></li>
  const Group = (g: { name: string; list: BranchView[]; all?: BranchView[] }) => <Show when={g.list.length}><section aria-label={g.name}><h3>{g.name}<span>{g.list.length}</span><Show when={g.all?.length}><button class="quiet push" onClick={() => setDel(g.all!)}><Icon n="trash" />Delete merged…</button></Show></h3><ul class="projects">{<For each={g.list}>{(b) => <Row b={b} />}</For>}</ul></section></Show>
  return <><div class="scroll"><div class="content start"><div class="row"><h2>Branches</h2><button class="quiet push" disabled={busy()} onClick={() => void load(true)}><Icon n="retry" />{busy() ? 'Checking…' : 'Check again'}</button></div>
    <p class="mut">{tilde(p.p.path)} on {machine()}{s.l?.base ? `, compared with ${s.l.base}` : ''}.{s.l && !s.l.remote ? ' It has no remote.' : asked() ? ` ${remote()} checked ${ago(asked())}.` : ''}</p>
    <Err m={err()} /><Err m={s.l?.error ? `${remote()} could not be reached, so its branches may be out of date: ${s.l.error}` : ''} />
    <Undo done={done()} where="in the folder" />
    <div class="branches"><Show when={(s.l?.branches.length ?? 0) > 8}><label class="search"><Icon n="search" /><input type="text" aria-label="Search branches" placeholder="Search branches" value={q()} onInput={(e) => setQ(e.target.value)} /></label></Show>
      <Show when={s.l} fallback={<Show when={busy()}><p class="mut">Loading…</p></Show>}><Show when={rows().length} fallback={<p class="mut">{q() ? 'No branch matches.' : 'No branches yet. The first commit creates one.'}</p>}>
        <Group name="Default" list={rows().filter((b) => b.base)} /><Group name="Not merged" list={open()} /><Group name="Merged" list={merged()} all={ready()} /></Show>
        <Show when={s.l!.more}><p class="mut">{s.l!.more} older {s.l!.more === 1 ? 'branch' : 'branches'} not shown.</p></Show></Show></div></div></div>
    <Show when={del()} keyed>{(l) => <DeleteBranches list={l} id={p.p.id} machine={machine()} remote={remote()} session={(path) => session(path)?.title} onClose={() => setDel(null)} onDone={(d) => { if (d.length) setDone(d); void load(false) }} />}</Show></>
}

function DeleteBranches(p: { list: BranchView[]; id: string; machine: string; remote: string; /** The title of the session that works in a folder. */ session: (path: string) => string | undefined; onClose: () => void; onDone: (d: Done[]) => void }) {
  const many = p.list.length > 1, one = p.list[0]!
  const [off, setOff] = createSignal(new Set(many ? p.list.filter((b) => LASTING.test(b.name)).map((b) => b.name) : [])), chosen = () => p.list.filter((b) => !off().has(b.name))
  // Others may use the remote, so deleting there is always chosen on purpose, unless there is nothing else to delete.
  const [here, setHere] = createSignal(p.list.some(free)), [there, setThere] = createSignal(!p.list.some(free)), [busy, setBusy] = createSignal(false), [err, setErr] = createSignal('')
  const parts = (b: BranchView) => ({ local: here() && free(b), remote: there() && !!b.remote }), work = () => chosen().filter((b) => parts(b).local || parts(b).remote), lost = () => work().filter((b) => losesWork(b, parts(b).local, parts(b).remote))
  const trees = () => work().filter((b) => parts(b).local && b.tree), changed = () => trees().reduce((a, b) => a + b.tree!.changed, 0)
  const flip = (name: string, on: boolean) => setOff((s) => { const x = new Set(s); if (on) x.delete(name); else x.add(name); return x })
  const go = async () => {
    setBusy(true); setErr(''); const done: Done[] = [], bad: string[] = []
    // One failure does not stop the others; each is checked again on the machine.
    for (const b of work()) { const w = parts(b); try { const r = await api('POST', `/api/projects/${p.id}/branches/delete`, { name: b.name, local: w.local ? b.local!.sha : null, remote: w.remote ? b.remote!.sha : null, force: !many && (lost().length > 0 || changed() > 0), worktree: w.local && b.tree ? { path: b.usedIn, changed: b.tree.changed } : null }); done.push(...tips(b, w).map((sha) => ({ name: b.name, sha }))); if (r.error) bad.push(r.error) } catch (e: any) { bad.push(e.message) } }
    if (done.length || bad.length) p.onDone(done)
    if (bad.length) { setErr(bad.join('\n')); setOff(new Set([...off(), ...done.map((d) => d.name)])); setBusy(false) } else p.onClose()
  }
  return <Sheet title={many ? 'Delete merged branches' : `Delete ${one.name}`} onClose={p.onClose}><div class="stack">
    <Show when={many}><div class="deleting"><For each={p.list}>{(b) => <Check checked={!off().has(b.name)} disabled={busy()} onChange={(v) => flip(b.name, v)}><span class="clip">{b.name}</span><small class="mut push">{[b.local && (b.tree ? 'local + worktree' : 'local'), b.remote && p.remote].filter(Boolean).join(' + ')}</small></Check>}</For></div></Show>
    <div><Show when={p.list.some((b) => b.local)}><Check checked={here()} disabled={busy() || !p.list.some(free)} onChange={setHere}>On {p.machine}<Show when={!many && one.usedIn}><small class="mut">{free(one) ? 'with its worktree' : one.tree?.why ?? 'checked out'}</small></Show></Check></Show>
      <Show when={p.list.some((b) => b.remote)}><Check checked={there()} disabled={busy()} onChange={setThere}>On {p.remote}, for everyone who uses it</Check></Show></div>
    <Show when={lost().length} fallback={<p class="mut">{many || isMerged(one) ? 'The changes are already in the default branch.' : work().length ? one.kept && parts(one).local ? 'Another branch or tag keeps its commits.' : 'The other copy keeps all commits.' : 'Choose where to delete it.'}</p>}><p class="warn-t" role="alert">Not merged. {n(one.ahead, 'commit')} would be left without a branch, and Git removes such commits after a while.</p></Show>
    <Show when={trees().length}><p class="mut" style={{ 'overflow-wrap': 'anywhere' }}>{many ? `${n(trees().length, 'worktree')} will be deleted too, with everything in ${trees().length === 1 ? 'it' : 'them'}, such as .env files. Their sessions are archived.` : <>The worktree {tilde(one.usedIn!)} is deleted with everything in it, such as .env files.{p.session(one.usedIn!) ? ` The session “${p.session(one.usedIn!)}” is archived.` : ''}</>}</p></Show>
    <Show when={changed()}><p class="warn-t" role="alert">{n(changed(), 'uncommitted change')} in the worktree will be lost for good.</p></Show>
    <Err m={err()} /><div class="actions"><button class="line" onClick={p.onClose}>Cancel</button><button class="danger" disabled={busy() || !work().length} onClick={() => void go()}>{busy() ? 'Deleting…' : lost().length || changed() ? 'Delete anyway' : many ? `Delete ${work().length}` : 'Delete'}</button></div></div></Sheet>
}
