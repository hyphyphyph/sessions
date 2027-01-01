import { A, Route, Router, useLocation, useNavigate, useParams, type RouteSectionProps } from '@solidjs/router'
import * as collapsible from '@zag-js/collapsible'
import * as dialog from '@zag-js/dialog'
import * as listbox from '@zag-js/listbox'
import { normalizeProps, useMachine } from '@zag-js/solid'
import { batch, createComputed, createEffect, createMemo, createSignal, createUniqueId, ErrorBoundary, For, lazy, Match, on, onCleanup, onMount, Show, Suspense, Switch, untrack, type JSX } from 'solid-js'
import { render } from 'solid-js/web'
import './style.css'
import { HOME } from '../protocol/index.ts'
import type { Checkout, Folder, MachineView, Permission, ProjectView, Target, ThreadSummary, WorktreeLook } from '../protocol/index.ts'
import { ago, api, auth, connectHub, hub, linked, local, log, preload, refresh, removed, signedOut, type State } from './api.ts'
import { SubSessions } from './subs.tsx'
import { Composer, Destination, Queued, type ComposerHandle, type Option, type Payload } from './composer.tsx'
import { canNotify, commandOf, KEY, notifying, offer, offered, onShiftTwice, Palette, setNotify, Shortcuts, visited, watchNotices, type Action } from './palette.tsx'
import { Branches, n } from './branches.tsx'
import { treeName, Worktrees } from './worktrees.tsx'
import { Schedules } from './schedules.tsx'
import { accounts, Gauges, loginColor, Swatch, tightest, UsageSheet } from './usage.tsx'
import { DiffSheet, Enroll, Machines, MoveSheet, ProjectSheet, tilde } from './sheets.tsx'
import { RunStatus, seek, seenKey, Transcript } from './thread.tsx'
import { cap, Check, Err, Icon, Radios, Select, Sheet, sheetOpen, tell, Told, UpdateNote, type Choice } from './ui.tsx'

const themes = ['system', 'light', 'dark'] as const
const applyTheme = (t: string) => { if (t && t !== 'system') document.documentElement.dataset.theme = t; else delete document.documentElement.dataset.theme }
applyTheme(local.get('theme'))

/** Whose changes are shown, if not those of the folder the session works in. */
const [diffOf, setDiffOf] = createSignal<string>()
const [sheet, setSheet] = createSignal<'' | 'machines' | 'usage' | 'enroll' | 'move' | 'diff' | 'real' | 'thread' | 'user' | 'find' | 'recent' | 'here' | 'keys'>(''), [edited, setEdited] = createSignal(''), [drawer, setDrawer] = createSignal(false), [folded, setFolded] = createSignal(local.get('folded') === '1')
const close = () => setSheet('')
const ID = /^[0-9a-f-]{36}$/, threads = () => hub.state?.threads ?? [], projects = () => hub.state?.projects ?? []
/** The open thread's id, and the thread itself unless it is gone or not ours. */
function useThread() { const params = useParams(), at = useLocation(), id = () => at.pathname.startsWith('/s/') ? params.id ?? null : null; return { id, t: createMemo(() => threads().find((x) => x.id === id())) } }
function useGo() { const navigate = useNavigate(); return (to: string, replace = false) => { setDrawer(false); navigate(to, { replace }) } }

/** Opens a session from the keyboard: writing can go on there at once. */
let arriving = ''
function useOpen() { const go = useGo(), { id } = useThread(); return (to: string) => { if (to === id()) return write(); arriving = to; go('/s/' + to) } }
const write = () => document.querySelector<HTMLElement>('.composer textarea')?.focus()
/** A menu or dialog that Esc closes. */
const layered = () => !!document.querySelector(['dialog', 'popover', 'menu', 'select'].map((x) => `[data-scope=${x}][data-part=content][data-state=open]`).join())

/** The sessions whose sub-sessions are shown in the sidebar. Only the user opens and closes them, always all at once. */
const [spread, setSpread] = createSignal(new Set(local.get('spread').split(' ').filter(Boolean)))
const spreads = (id: string, on: boolean) => { const l = new Set([...spread()].filter((x) => x !== id && threads().some((t) => t.id === x))); if (on) l.add(id); setSpread(l); local.set('spread', [...l].join(' ')) }
/** The session it is listed under, unless it is pinned or only one of the two is archived. */
const above = (t: ThreadSummary) => { const up = t.parentId && !t.pinned ? threads().find((x) => x.id === t.parentId) : undefined; return up && up.archived === t.archived ? up : undefined }

/** What people see before they sign in. The text follows ISO 24495-1, plain language: what JibJarb is, then what to do next. */
const Welcome = () => <div class="app"><main class="welcome">
  <img src="/logo.svg" alt="" width="96" height="96" />
  <h1>JibJarb</h1>
  <p>JibJarb lets you manage agents across all your machines from one place. Start a session on one agent, switch it to another, or move it to a different machine, from either your computer or your phone.</p>
  <Show when={location.search.includes('error=signin')}><Err m="Sign-in did not complete. Try again." /></Show>
  <a class="btn primary" href="/auth/login">Sign in</a>
  <small class="mut">No account? Ask whoever runs {location.host}.</small>
</main></div>

/** What every page shares: the connection, the sidebar, shortcuts and dialogs. */
function App(p: RouteSectionProps) {
  const go = useGo(), visit = useOpen(), { id, t } = useThread()
  connectHub(id); watchNotices()
  createEffect(() => { const x = id(); if (x) { local.set('last', x); untrack(() => visited(x)) } })
  createEffect(() => { const waiting = threads().filter((x) => x.waiting).length; document.title = `${waiting ? `(${waiting}) ` : ''}${t() ? t()!.title + ' · ' : ''}JibJarb` })
  onMount(() => {
    const opened = (e: MessageEvent) => { const n = String(e.data?.open ?? '').match(/^\/s\/([0-9a-f-]{36})$/)?.[1]; if (n) go('/s/' + n) }
    const show = (x: 'find' | 'recent' | 'here' | 'keys') => { setDrawer(false); setSheet(x) }
    const step = (by: number) => { const l = threads().filter((x) => { const up = above(x); return !x.archived && (!up || spread().has(up.id) || x.id === id()) }), n = l[l.findIndex((x) => x.id === id()) + by]; if (n) visit(n.id); return !!n }
    /** From one session that waits for an answer to the next, and around. */
    const waiting = () => { const l = threads().filter((x) => x.waiting), i = l.findIndex((x) => x.id === id()), n = l[(i + 1) % l.length]; if (!n) return tell('Nothing needs you.'); seek(n.id); if (n.id !== id()) go('/s/' + n.id) }
    // Menus close themselves on Esc, before this hears of it. Only an Esc that had nothing to close goes back to writing.
    let closing = false
    const first = (e: KeyboardEvent) => { closing = e.key === 'Escape' && layered() }
    const key = (e: KeyboardEvent) => {
      const c = commandOf(e); if (!c || sheetOpen() || auth() !== 'in' || e.defaultPrevented) return
      if (c === 'write') { if (!closing) write(); return }
      if (c === 'next' || c === 'previous') { if (step(c === 'next' ? 1 : -1)) e.preventDefault(); return }
      e.preventDefault(); if (e.repeat) return
      if (c === 'waiting') waiting(); else show(c === 'here' && !offered().length ? 'find' : c)
    }
    navigator.serviceWorker?.addEventListener('message', opened); addEventListener('keydown', first, true); addEventListener('keydown', key)
    onShiftTwice(() => { if (!sheetOpen() && auth() === 'in') show('find') })
    onCleanup(() => { navigator.serviceWorker?.removeEventListener('message', opened); removeEventListener('keydown', first, true); removeEventListener('keydown', key) })
  })
  return <Switch fallback={<div class="app"><p class="center mut">Loading…</p></div>}>
    <Match when={auth() === 'unreachable'}><div class="app"><div class="center"><h2>The hub cannot be reached</h2><p class="mut">Check your connection. Work already running continues on its machine.</p><button class="primary" onClick={() => location.reload()}>Try again</button></div></div></Match>
    <Match when={auth() === 'out'}><Welcome /></Match>
    <Match when={hub.state} keyed>{(s) => <Main s={s} t={t()}>{p.children}</Main>}</Match>
  </Switch>
}

const usable = () => hub.state?.machines.filter((m) => m.granted && !m.revoked) ?? []
function Main(p: { s: State; t?: ThreadSummary; children: JSX.Element }) {
  const go = useGo(), visit = useOpen()
  const actions = (): Action[] => [
    { id: 'recent', label: 'Recent sessions', icon: 'clock', key: KEY.recent, run: () => setSheet('recent') }, ...(offered().length ? [{ id: 'here', label: 'What you can do here', icon: 'bolt' as const, key: KEY.here, run: () => setSheet('here') }] : []),
    { id: 'new', label: 'New session', icon: 'plus', run: () => go('/new') }, { id: 'project', label: 'New project', icon: 'folder', run: () => go('/new-project') }, { id: 'free', label: 'New session without a project', icon: 'host', quiet: true, run: () => go('/new/home') },
    ...projects().map((x) => ({ id: 'in:' + x.id, label: `New session in ${x.name}`, icon: 'plus' as const, quiet: true, run: () => go('/p/' + x.id) })),
    ...projects().map((x) => ({ id: 'br:' + x.id, label: `Branches of ${x.name}`, icon: 'branch' as const, quiet: true, run: () => go(`/p/${x.id}/branches`) })),
    ...usable().filter((m) => m.inventory?.terminal).map((m) => ({ id: 'term:' + m.id, label: `Terminal on ${m.name}`, icon: 'term' as const, quiet: usable().length > 1, run: () => go(`/m/${m.id}/terminal`) })),
    ...(p.t ? [{ id: 'move', label: 'Continue on another login or machine', icon: 'swap' as const, run: () => setSheet('move') }, ...(p.t.projectId ? [{ id: 'diff', label: 'Show changes', icon: 'diff' as const, run: () => { setDiffOf(undefined); setSheet('diff') } }] : []), { id: 'opts', label: 'Session options', icon: 'more' as const, run: () => setSheet('thread') }] : []),
    { id: 'worktrees', label: 'Worktrees', icon: 'branch', run: () => go('/worktrees') }, { id: 'schedules', label: 'Schedules', icon: 'clock', run: () => go('/schedules') }, { id: 'usage', label: 'Usage', icon: 'gauge', run: () => setSheet('usage') }, { id: 'machines', label: 'Machines', icon: 'host', run: () => setSheet('machines') }, { id: 'user', label: 'Settings', icon: 'tune', run: () => setSheet('user') }, { id: 'keys', label: 'Keyboard shortcuts', icon: 'cmd', key: KEY.keys, run: () => setSheet('keys') },
  ]
  return <div class={'app' + (drawer() ? ' drawer' : '') + (folded() ? ' folded' : '')}>
    <Sidebar s={p.s} many={usable().length > 1} />
    <section class="main">{p.children}</section><Told />
    <Switch>
      <Match when={sheet() === 'machines'}><Machines s={p.s} onBack={close} onAdd={() => setSheet('enroll')} onTerminal={(id) => { close(); go(`/m/${id}/terminal`) }} /></Match>
      <Match when={sheet() === 'usage'}><UsageSheet onClose={close} /></Match>
      <Match when={sheet() === 'enroll'}><Enroll onClose={() => setSheet('machines')} /></Match>
      <Match when={sheet() === 'move' && p.t} keyed>{(t) => <MoveSheet t={t} draft={local.get('draft:' + t.id)} onClose={close} onDone={(sent) => { if (sent) local.set('draft:' + t.id, ''); close() }} />}</Match>
      <Match when={sheet() === 'diff' && p.t} keyed>{(t) => <DiffSheet t={t} tree={diffOf()} onClose={close} />}</Match>
      <Match when={sheet() === 'real' && p.t} keyed>{(t) => <Reality t={t} m={p.s.machines.find((m) => m.id === t.target.machineId)} onDiff={(tree) => { setDiffOf(tree); setSheet('diff') }} onClose={close} />}</Match>
      <Match when={sheet() === 'thread' && p.t} keyed>{(t) => <ThreadMenu t={t} onClose={close} onMove={() => setSheet('move')} onDeleted={() => { close(); go('/new', true) }} />}</Match>
      <Match when={projects().find((x) => x.id === edited())} keyed>{(x) => <ProjectSheet p={x} ms={usable()} onClose={() => setEdited('')} onRemoved={() => { setEdited(''); if (location.pathname.startsWith('/p/' + x.id)) go('/new', true) }} />}</Match>
      <Match when={sheet() === 'user'}><UserMenu s={p.s} onClose={close} onKeys={() => setSheet('keys')} /></Match>
      <Match when={sheet() === 'find'}><Palette kind="find" actions={actions()} go={visit} onClose={close} /></Match>
      <Match when={sheet() === 'recent'}><Palette kind="recent" actions={[]} at={p.t?.id} go={visit} onClose={close} /></Match>
      <Match when={sheet() === 'here'}><Palette kind="here" actions={offered()} go={visit} onClose={close} /></Match>
      <Match when={sheet() === 'keys'}><Shortcuts onClose={close} /></Match>
    </Switch>
  </div>
}

// ---- pages
const Nav = () => <><button class="icon phone-only" aria-label="Open sessions" onClick={() => setDrawer(true)}><Icon n="menu" /></button><button class="icon unfold desk" aria-label="Show sidebar" onClick={() => { setFolded(false); local.set('folded', '') }}><Icon n="panel" /></button></>
/** Returning users land in the conversation they had open, or the most recent one. */
function Home() {
  const go = useGo()
  createEffect(() => { const l = threads(); if (l.length) { const last = local.get('last'); go('/s/' + (l.find((t) => t.id === last) ?? l.find((t) => !t.archived) ?? l[0]!).id, true) } })
  return <Show when={!threads().length}><New /></Show>
}
/** What starting something needs: a machine. */
function Usable(p: { children: JSX.Element }) {
  const s = () => hub.state!
  return <Show when={usable().length} fallback={<><header class="top row"><Nav /><b>JibJarb</b></header><div class="center"><h2>No machine assigned</h2><Show when={s().me.isAdmin} fallback={<p>Ask {s().contact} to give you access to a machine. It will appear here on its own.</p>}><p class="mut">Connect a Linux machine to run Claude Code or Codex on it.</p><button class="primary" onClick={() => setSheet('enroll')}>Add machine</button></Show></div></>}>{p.children}</Show>
}
const New = () => <Usable><NewSession /></Usable>
const NewFree = () => <Usable><NewSession free /></Usable>
const NewProject = () => <Usable><StartProject /></Usable>
const Gone = () => <><header class="top row"><Nav /></header><div class="center"><h2>This project is not available</h2><p class="mut">It was removed, or you no longer have access to its machine.</p><A class="btn primary" href="/new">New session</A></div></>
/** One click from the sidebar: a new session with everything the project already knows. */
function InProject() {
  const go = useGo(), params = useParams(), x = createMemo(() => projects().find((x) => x.id === params.id))
  offer(0, () => x() ? [{ id: 'branches', label: `Branches of ${x()!.name}`, icon: 'branch', run: () => go(`/p/${x()!.id}/branches`) }, { id: 'settings', label: 'Project settings', icon: 'cog', run: () => setEdited(x()!.id) }] : [])
  return <Show when={x()} keyed fallback={<Gone />}>{(x) => <Usable><NewSession project={x} /></Usable>}</Show>
}
function ProjectBranches() {
  const params = useParams(), x = createMemo(() => projects().find((x) => x.id === params.id)), m = createMemo(() => usable().find((m) => m.id === x()?.machineId))
  return <Show when={x()} keyed fallback={<Gone />}>{(x) => <><Title>{x.name}</Title><Branches p={x} machine={m()} /></>}</Show>
}
// Its library is large, so it is only fetched when a terminal is opened.
const Terminal = lazy(() => import('./terminal.tsx'))
function OnMachine() {
  const params = useParams(), m = createMemo(() => usable().find((m) => m.id === params.id)), mid = createMemo(() => m()?.id)
  return <Show when={mid()} keyed fallback={<><header class="top row"><Nav /></header><div class="center"><h2>This machine is not available</h2><p class="mut">It was removed, or you no longer have access to it.</p></div></>}>{(_) => <ErrorBoundary fallback={<><Title>Terminal</Title><div class="center"><p>The terminal could not be loaded.</p><button class="primary" onClick={() => location.reload()}>Try again</button></div></>}><Suspense fallback={<><Title>Terminal</Title><p class="center mut">Loading…</p></>}><Terminal m={m()!} nav={<Nav />} /></Suspense></ErrorBoundary>}</Show>
}
function Open() {
  const { id, t } = useThread()
  return <Show when={removed() !== id() && t()} keyed fallback={<><header class="top row"><Nav /></header><div class="center"><h2>This session is not available</h2><p class="mut">It was removed, or you no longer have access to a machine it used.</p><A class="btn primary" href={threads()[0] ? '/s/' + threads()[0]!.id : '/new'}>Return to sessions</A></div></>}>
    {(t) => <Thread s={hub.state!} t={t} nav={<Nav />} />}</Show>
}

/** Beside the conversation on desktop. On phones the same element is a dialog that slides over it. */
function Sidebar(p: { s: State; many: boolean }) {
  const go = useGo(), [old, setOld] = createSignal(false)
  const service = useMachine(dialog.machine, () => ({ id: 'sidebar', open: drawer(), 'aria-label': 'Sessions', preventScroll: false, onOpenChange: (e: { open: boolean }) => setDrawer(e.open) })), box = createMemo(() => dialog.connect(service, normalizeProps))
  const content = createMemo(() => { const x = box().getContentProps(); return box().open ? x : { id: x.id, 'aria-label': 'Sessions' } })
  // Sub-sessions are under the one that started them, unless they are pinned or kept apart from it.
  const under = createMemo(() => { const at = new Map(p.s.threads.map((t) => [t.id, t])); return Map.groupBy(p.s.threads, (t) => { const up = t.parentId && !t.pinned ? at.get(t.parentId) : null; return up && up.archived === t.archived ? up.id : '' }) }), top = () => under().get('') ?? []
  const nested = (t: ThreadSummary) => { const l = under().get(t.id) ?? []; return l.length ? t.subs.flatMap((s) => l.filter((x) => x.id === s.threadId)) : l }
  const groups = createMemo(() => { const m = Map.groupBy(top().filter((t) => !t.archived), (t) => t.pinned ? 'Pinned' : t.projectId ?? HOME), gone = top().filter((t) => t.archived); if (old() && gone.length) m.set('Archived', gone); return m })
  // Projects by their latest activity, and among them, as null, the sessions without one. One whose sessions are all archived steps aside; one without any stays, ready to be used.
  const live = createMemo(() => { const l = new Map<string, number>(); for (const t of p.s.threads) if (!t.archived) { const k = t.projectId ?? HOME; l.set(k, Math.max(l.get(k) ?? 0, t.updatedAt)) } return l })
  const order = createMemo(() => { const at = (x: ProjectView | null) => Math.max(live().get(x?.id ?? HOME) ?? 0, x?.empty ? x.createdAt : 0); return [...p.s.projects.filter((x) => x.empty || live().has(x.id)), ...(live().has(HOME) ? [null] : [])].sort((a, b) => at(b) - at(a)) })
  const open = (x: 'machines' | 'usage' | 'user' | 'find') => { setDrawer(false); setSheet(x) }
  const List = (g: { of: string }) => <For each={groups().get(g.of)}>{(t) => { const kids = createMemo(() => nested(t)); return <div class="family"><Item t={t} s={p.s} many={p.many} kids={kids()} /><Show when={kids().length}><Kids of={t} n={kids().length}><For each={kids()}>{(x) => <Item t={x} s={p.s} many={p.many} up={t} />}</For></Kids></Show></div> }}</For>
  // With a mouse, a page opens when the button goes down, and resting on a session fetches it. The click that follows has nothing left to do.
  let went: Element | null = null, rest = 0
  const link = (e: Event) => (e.target as Element).closest<HTMLAnchorElement>('a[href]')
  const quick = (el: HTMLElement) => {
    el.addEventListener('pointerdown', (e) => { went = null; const a = link(e); if (!a || e.pointerType !== 'mouse' || e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return; went = a; go(a.getAttribute('href')!) })
    el.addEventListener('mousedown', (e) => { if (went) e.preventDefault() }) // the new page decides where the focus goes
    el.addEventListener('click', (e) => { if (went && link(e) === went) e.preventDefault(); went = null })
    el.addEventListener('pointerover', (e) => { clearTimeout(rest); const id = link(e)?.pathname.match(/^\/s\/(.+)/)?.[1]; if (id) rest = window.setTimeout(() => void preload(id), 50) })
    el.addEventListener('pointerleave', () => clearTimeout(rest)); onCleanup(() => clearTimeout(rest))
  }
  return <><Show when={drawer()}><div {...box().getBackdropProps()} class="scrim" /></Show><aside {...content()} ref={quick}>
    <div class="row brand"><img src="/favicon.svg" alt="" width="22" height="22" />JibJarb<button class="icon push desk" aria-label="Hide sidebar" title="Hide sidebar" onClick={() => { setFolded(true); local.set('folded', '1') }}><Icon n="panel" /></button></div>
    <A class="btn item" href="/new" onClick={() => setDrawer(false)}><Icon n="plus" />New session</A>
    <A class="btn item" href="/new-project" onClick={() => setDrawer(false)}><Icon n="folder" />New project</A>
    <button class="item" title={`Search (${KEY.find}, or Shift twice)`} onClick={() => open('find')}><Icon n="search" />Search<kbd class="meta desk">{KEY.find}</kbd></button>
    <nav class="list" aria-label="Session list"><Show when={groups().has('Pinned')}><div class="label"><span class="clip">Pinned</span></div><List of="Pinned" /></Show>
      <For each={order()}>{(x) => !x ? <div role="group" aria-label="No project"><div class="label project"><span class="clip">No project</span><A class="btn icon" end href="/new/home" aria-label="Start a session without a project" title="New session without a project" onClick={() => setDrawer(false)}><Icon n="plus" /></A></div><List of={HOME} /></div> : <div role="group" aria-label={x.name}><div class="label project"><span class="clip" title={x.path || x.name}>{x.name}</span><A class="btn icon more" href={`/p/${x.id}/branches`} aria-label={`Branches of ${x.name}`} title="Branches" onClick={() => setDrawer(false)}><Icon n="branch" /></A><button class="icon more" aria-label={`Settings of ${x.name}`} title="Project settings" onClick={() => { setDrawer(false); setEdited(x.id) }}><Icon n="cog" /></button><A class="btn icon" end href={'/p/' + x.id} aria-label={`Start a session in ${x.name}`} title={`New session in ${x.name}`} onClick={() => setDrawer(false)}><Icon n="plus" /></A></div>
        <Show when={x.empty}><p class="mut none">No sessions yet.</p></Show><List of={x.id} /></div>}</For>
      <Show when={groups().has('Archived')}><div class="label"><span class="clip">Archived</span></div><List of="Archived" /></Show>
      <Show when={!groups().size && !order().length}><p class="mut none">No sessions yet.</p></Show>
      <Show when={p.s.threads.some((t) => t.archived)}><button class="item mut" onClick={() => setOld(!old())}>{old() ? 'Hide archived' : 'Show archived'}</button></Show></nav>
    <A class="btn item" href="/worktrees" onClick={() => setDrawer(false)}><Icon n="branch" />Worktrees</A>
    <A class="btn item" href="/schedules" onClick={() => setDrawer(false)}><Icon n="clock" />Schedules<Show when={p.s.schedules.filter((x) => x.enabled).length}>{(n) => <span class="meta">{n()} active</span>}</Show></A>
    <Show when={accounts().length}><button class="item" onClick={() => open('usage')}><Icon n="gauge" />Usage</button><Gauges onOpen={() => open('usage')} /></Show>
    <button class="item" onClick={() => open('machines')}><Icon n="host" />Machines<span class="meta">{p.s.machines.filter((m) => m.online).length} online</span></button>
    <button class="item" onClick={() => open('user')}><Icon n="agent" /><span class="clip">{p.s.me.name}</span></button>
  </aside></>
}
/** How many sub-sessions a session has, which shows and hides them. */
function Kids(p: { of: ThreadSummary; n: number; children: JSX.Element }) {
  const id = createUniqueId(), service = useMachine(collapsible.machine, () => ({ id, open: spread().has(p.of.id), onOpenChange: (e: { open: boolean }) => spreads(p.of.id, e.open) })), fold = createMemo(() => collapsible.connect(service, normalizeProps))
  return <div {...fold().getRootProps()} class="kids"><button {...fold().getTriggerProps()} class="count" aria-label={`${p.n} sub-session${p.n === 1 ? '' : 's'} of ${p.of.title}`} title={fold().open ? 'Hide sub-sessions' : 'Show sub-sessions'}>{p.n}<Icon n="chev" /></button><div {...fold().getContentProps()}><Show when={fold().visible}>{p.children}</Show></div></div>
}
/** A session in the sidebar. `up` is the one it is listed under; `kids` are those under it, for which it speaks while they are hidden. */
function Item(p: { t: ThreadSummary; s: State; many: boolean; up?: ThreadSummary; kids?: ThreadSummary[] }) {
  const t = p.t, off = () => !p.s.machines.find((m) => m.id === t.target.machineId)?.online, bad = () => ['failed', 'interrupted', 'rejected', 'quarantined'].includes(t.lastStatus ?? '') && !t.run && !t.resumes, params = useParams(), here = () => t.id === params.id
  const hidden = () => spread().has(t.id) ? [] : p.kids ?? [], waiting = () => t.waiting || hidden().some((x) => x.waiting), working = () => hidden().filter((x) => x.run).length, within = () => hidden().some((x) => x.id === params.id)
  const st = () => waiting() ? 'Needs you' : t.run ? (off() ? 'Offline' : t.run.agents.length ? n(t.run.agents.length, 'agent') : t.run.background ? 'Background' : 'Running') : working() ? off() ? 'Offline' : `${working()} working` : t.resumes ? 'Continues' : bad() ? 'Failed' : off() ? 'Offline' : p.many ? t.label.machine : ago(t.updatedAt).replace(' ago', '').replace('just now', 'now')
  const unread = createMemo(() => !here() && t.seq > (Number(local.get(seenKey(t.id))) || Infinity)), dot = () => waiting() ? 'wait' : t.run || working() ? (off() ? 'bad' : t.run?.background ? 'on' : 'on pulse') : unread() && !p.up ? 'on' : ''
  const archive = () => { const archived = !t.archived; void api('PATCH', `/api/threads/${t.id}`, { archived }).then(() => tell(!archived ? 'Back in the list.' : 'Archived. “Show archived” brings it back.'), (e) => tell(e.message)) }
  const Dot = () => <Show when={dot()}><span class={'dot ' + dot()} /></Show>
  return <div class="entry"><A class={'btn item' + (p.up ? ' sub' : '') + (unread() ? ' unread' : '') + (within() ? ' within' : '')} href={'/s/' + t.id} onClick={() => setDrawer(false)} title={`${t.title}\n${t.worktree ? `Worktree on ${branchNow(t, p.s.machines.find((m) => m.id === t.target.machineId)) ?? 'no branch'}\n` : ''}${cap(t.label.adapter)} · ${t.label.profile}\n${t.label.machine} · ${ago(t.updatedAt)}${waiting() ? `\n${KEY.waiting} goes to the next one that needs you` : ''}`}>
      {/* A sub-session only says what is out of the ordinary: another login than its parent, and that it works, waits or failed. */}
      <Show when={p.up?.target.profileId !== t.target.profileId || p.up?.target.machineId !== t.target.machineId}><Swatch color={loginColor(t.target.machineId, t.target.profileId)} /></Show><Show when={!p.up}><Dot /></Show><Show when={t.scheduled}><Icon n="clock" /></Show><Show when={t.worktree && !p.up}><Icon n="branch" /></Show><span class="clip">{t.title}<Show when={unread()}><span class="sr"> (new activity)</span></Show></span>
      <span class={'meta clip' + (waiting() ? ' warn-t' : bad() && !working() ? ' del-t' : '')}><Show when={p.up && !t.waiting && !bad()} fallback={st()}><Dot /><Show when={t.run}><span class="sr">{st()}</span></Show></Show></span></A>
    {/* Its sub-sessions go along with it. What works stays in sight. On touch screens this is in the menu of the session. */}
    <Show when={!t.run && !p.kids?.some((x) => x.run)}><button class="icon" aria-label={`${t.archived ? 'Unarchive' : 'Archive'} ${t.title}`} title={t.archived ? 'Unarchive' : 'Archive'} onClick={archive}><Icon n={t.archived ? 'unarchive' : 'archive'} /></button></Show></div>
}

/** What the machine says now counts: an agent can switch branches. */
const checkoutOf = (t: ThreadSummary, m?: MachineView) => m?.inventory?.checkouts.find((c) => c.id === t.target.checkoutId)
const branchNow = (t: ThreadSummary, m?: MachineView) => { const c = checkoutOf(t, m); return c ? c.branch ?? null : t.branch }
/** What the agent made by itself and is still there. The branch it is on is shown anyway. */
const madeBy = (t: ThreadSummary, m?: MachineView) => { const l = m?.inventory?.made?.filter((x) => x.thread === t.id) ?? [], now = branchNow(t, m); return { trees: l.filter((x) => x.path), branches: l.filter((x) => !x.path && x.branch !== now) } }
/** The branch and the folder a session works in, and what else its agent has started or made. */
function Where(p: { t: ThreadSummary; m?: MachineView }) {
  const c = createMemo(() => checkoutOf(p.t, p.m)), branch = () => branchNow(p.t, p.m), other = () => p.t.branch !== branch(), made = createMemo(() => madeBy(p.t, p.m)), agents = () => p.t.run?.agents.length ?? 0
  const more = () => [agents() && n(agents(), 'agent'), made().trees.length && '+' + n(made().trees.length, 'worktree'), made().branches.length && `+${made().branches.length} branch${made().branches.length === 1 ? '' : 'es'}`].filter(Boolean).join(' · ')
  return <span class="where-at"><Show when={p.t.projectId}><button class="on-branch" classList={{ other: other() }} onClick={() => setSheet('real')} title={(branch() ? `Branch ${branch()}` : 'No branch is checked out') + (other() ? `\nThe session began on ${p.t.branch ?? 'no branch'}` : '')}><Icon n="branch" /><span class="sr">Branch </span><span class="clip">{branch() ?? 'No branch'}</span></button>
    <Show when={p.t.worktree} fallback={<span class="on-branch" title={p.t.path}><Icon n="folder" /><span class="clip">Project folder</span></span>}><A class="on-branch" href={'/worktrees?session=' + p.t.id} title={`${p.t.path}\nShow all worktrees`} aria-label={`Worktree ${treeName(p.t.path, c()?.name)}. Show all worktrees`}><Icon n="folder" /><span class="clip">{treeName(p.t.path, c()?.name)}</span></A></Show></Show>
    <Show when={more()}><button class="on-branch more" onClick={() => setSheet('real')} title="What the agent has started and made">{<Icon n={agents() ? 'agent' : 'plus'} />}<span class="clip">{more()}</span></button></Show></span>
}
/** What is really there, as Claude Code and Git report it, whatever was asked for. */
function Reality(p: { t: ThreadSummary; m?: MachineView; onDiff: (tree: string) => void; onClose: () => void }) {
  const t = p.t, c = () => checkoutOf(t, p.m), branch = () => branchNow(t, p.m), made = createMemo(() => madeBy(t, p.m)), agents = () => t.run?.agents ?? [], looks = () => !!p.m?.inventory?.made
  return <Sheet title="Agents, worktrees and branches" onClose={p.onClose}><div class="stack real">
    <Show when={t.projectId}><section aria-label="This session"><h3>This session</h3><ul class="projects"><li class="branch"><Icon n="branch" /><div class="grow"><b class="clip">{branch() ?? 'No branch'}</b><small class="clip mut" title={t.path}>{tilde(t.path)}</small><Show when={branch() !== t.branch}><small class="mut">Began on {t.branch ?? 'no branch'}{c() ? '' : ', and its folder is gone'}</small></Show></div></li></ul></section></Show>
    <Show when={agents().length}><section aria-label="Agents working now"><h3>Agents working now<span>{agents().length}</span></h3><ul class="projects"><For each={agents()}>{(a) => <li class="branch"><Icon n="agent" /><div class="grow"><b class="clip" title={a.name}>{a.name}</b><Show when={a.kind}><small class="clip mut">{a.kind}</small></Show></div><span class="dot on pulse" /></li>}</For></ul></section></Show>
    <Show when={made().trees.length}><section aria-label="Worktrees it made"><h3>Worktrees it made<span>{made().trees.length}</span></h3><ul class="projects"><For each={made().trees}>{(x) => <li class="branch"><Icon n="folder" /><div class="grow"><b class="clip">{treeName(x.path!)}</b><small class="clip mut">{x.branch ?? 'No branch'}</small><small class="clip mut" title={x.path!}>{tilde(x.path!)}</small></div><button class="quiet" aria-label={`Show changes in ${treeName(x.path!)}`} disabled={!p.m?.online} onClick={() => p.onDiff(x.path!)}>Changes</button></li>}</For></ul></section></Show>
    <Show when={made().branches.length}><section aria-label="Branches it made"><h3>Branches it made<span>{made().branches.length}</span></h3><ul class="projects"><For each={made().branches}>{(x) => <li class="branch"><Icon n="branch" /><div class="grow"><b class="clip" title={x.branch!}>{x.branch}</b></div></li>}</For></ul></section></Show>
    <Show when={t.projectId}><p class="mut">{!looks() ? `The daemon on ${t.label.machine} has to update before it can tell what agents make.` : made().trees.length || made().branches.length ? 'These appeared while the session worked and are still there.' : 'No other worktrees or branches appeared while this session worked.'}{looks() && !p.m?.online ? ` ${t.label.machine} is offline, so this may have changed.` : ''}</p>
      <div class="actions"><A class="btn line" href={'/worktrees?session=' + t.id} onClick={p.onClose}>All worktrees</A></div></Show></div></Sheet>
}
function Thread(p: { s: State; t: ThreadSummary; nav: JSX.Element }) {
  const t = p.t, m = createMemo(() => p.s.machines.find((x) => x.id === t.target.machineId)), online = () => !!m()?.online, move = () => setSheet('move'), diff = () => { setDiffOf(undefined); setSheet('diff') }
  const up = createMemo(() => t.parentId ? p.s.threads.find((x) => x.id === t.parentId) : undefined)
  let comp: ComposerHandle | undefined
  const last = () => log(t.id).events.at(-1)?.at, reuse = (x: string) => comp?.insert(x, true)
  return <><header class="top session"><div class="row">{p.nav}<h1 class="clip grow" title={t.title}>{t.title}</h1>
      <Show when={t.label.simulated}><span class="tag warn-t">Simulated</span></Show>
      <Show when={t.projectId}><button class="quiet" aria-label="Show changes" onClick={diff}><span class="phone-only"><Icon n="diff" /></span><span class="desk">Changes</span></button></Show>
      <button class="quiet desk" onClick={move}>Continue on</button>
      <button class="icon" aria-label="Session options" onClick={() => setSheet('thread')}><Icon n="more" /></button></div>
      <div class="row at"><small class="clip"><Show when={up()}>{(u) => <><A href={'/s/' + u().id} title="The session that started this one">{u().title}</A> › </>}</Show>{t.project ?? 'No project'} · {t.label.machine}</small><Where t={t} m={m()} /></div></header>
    <Transcript t={t} online={online() && linked()} onMove={move} onReuse={reuse} onQuote={(x) => comp?.insert(x)} onDiff={diff} />
    <footer><UpdateNote m={m()} /><Show when={t.subs.length}><SubSessions t={t} /></Show><RunStatus t={t} online={online()} linked={linked()} lastSeen={m()?.lastSeen ?? null} lastEvent={last()} onStop={() => void api('POST', `/api/threads/${t.id}/stop`, {}).catch((e) => tell(e.message))} /><Queued t={t} onEdit={reuse} />
      {/* Another login or machine has other models and defaults, so it gets a new composer. */}
      <Show when={t.target.profileId + ' ' + t.target.machineId} keyed>{(_) => <ThreadComposer handle={(h) => { comp = h; if (arriving === t.id) { arriving = ''; setTimeout(h.focus) } }} t={t} m={m()} onMove={move} onDiff={diff} />}</Show></footer></>
}
function ThreadComposer(p: { handle: (h: ComposerHandle) => void; t: ThreadSummary; m?: MachineView; onMove: () => void; onDiff: () => void }) {
  const go = useGo(), t = p.t, x = () => p.m?.inventory?.profiles.find((x) => x.id === t.target.profileId), history = createMemo(() => log(t.id).events.flatMap((e) => e.body.type === 'user_message' && e.body.text && !e.body.from ? [e.body.text] : []))
  const commands: Option[] = [...(t.projectId ? [{ id: 'changes', label: 'Show changes', icon: 'diff' as const, run: p.onDiff }] : []), { id: 'continue', label: 'Continue on…', hint: 'Another login or machine', icon: 'swap', run: p.onMove }, { id: 'export', label: 'Export as Markdown', icon: 'down', run: () => { location.href = `/api/threads/${t.id}/export` } }]
  const stop = async () => { const r = await api('POST', `/api/threads/${t.id}/stop`, {}); if (!r.stopped) throw new Error('The machine is offline. The stop request will be delivered when it returns.') }
  offer(2, () => [...(t.run ? [{ id: 'stop', label: `Stop ${cap(t.label.adapter)}`, icon: 'stop' as const, run: () => void stop().catch((e) => tell(e.message)) }] : []),
    ...(t.parentId && threads().some((x) => x.id === t.parentId) ? [{ id: 'parent', label: 'Go to the parent session', icon: 'up' as const, run: () => go('/s/' + t.parentId) }] : []),
    ...(t.projectId ? [{ id: 'diff', label: 'Show changes', icon: 'diff' as const, run: p.onDiff }, { id: 'in', label: `New session in ${t.project}`, icon: 'plus' as const, run: () => go('/p/' + t.projectId) }, { id: 'branches', label: `Branches of ${t.project}`, icon: 'branch' as const, run: () => go(`/p/${t.projectId}/branches`) }] : []),
    { id: 'move', label: 'Continue on another login or machine', icon: 'swap', run: p.onMove }, { id: 'opts', label: 'Session options', icon: 'more', run: () => setSheet('thread') }])
  /** Its worktree was deleted. The next message makes it again. */ const gone = () => t.worktree && !t.tidied && !!p.m?.online && !!p.m.inventory && !p.m.inventory.checkouts.some((c) => c.id === t.target.checkoutId)
  const blocked = () => { const y = x(); return y && y.status !== 'ready' && y.status !== 'checking' ? `${y.label} is not ready. ${y.fix ?? ''}` : '' }
  return <Composer id={t.id} handle={p.handle} placeholder={`Message ${cap(t.label.adapter)}${gone() ? ' in a new worktree' : ''}`} profile={x()} initialModel={t.target.model} files={t.projectId && !gone() ? t.target : null} ready={linked() && log(t.id).ready && !!p.m?.online} running={!!t.run && !t.run.background} history={history()} commands={commands} compact={t.label.adapter === 'claude' && !t.run && history().length > 0}
    blocked={blocked()} permission={t.permission} onPermission={(permission) => api('PUT', `/api/threads/${t.id}/permission`, { permission })} onSend={(b) => t.run ? api('PUT', `/api/threads/${t.id}/queue`, b) : api('POST', `/api/threads/${t.id}/messages`, b)}
    onStop={stop}
    target={<button class="target" onClick={p.onMove} title={t.path} aria-label={`Destination: ${cap(t.label.adapter)}, ${t.label.profile}, ${t.label.machine}. Change`}><span class={'dot ' + (!linked() ? '' : p.m?.online ? 'on' : 'bad')} /><Swatch color={loginColor(t.target.machineId, t.target.profileId)} /><span class="clip">{cap(t.label.adapter)}<i>{t.label.profile}</i><i>{t.label.machine}</i></span><Icon n="chevd" /></button>} />
}

const before = (): Partial<Target> => { try { return JSON.parse(local.get('target:any') || '{}') } catch { return {} } }
/** The machine used last, unless it is offline and another is not. */
const likely = (id?: string | null) => (usable().find((m) => m.id === id && m.online) ?? usable().find((m) => m.online) ?? usable()[0]!).id
/** Folders on a machine that hold a project, the last used first. The machine is asked to look again. */
function useFolders(m: () => MachineView) {
  const recent = createMemo(() => { const l = new Map<string, number>(); for (const t of threads()) if (t.target.machineId === m().id) l.set(t.target.checkoutId, Math.max(l.get(t.target.checkoutId) ?? 0, t.updatedAt)); return l })
  const used = (c: Checkout) => Math.max(recent().get(c.id) ?? 0, c.activeAt ?? 0), cs = createMemo(() => [...m().inventory?.checkouts ?? []].sort((a, b) => Number(a.worktree) - Number(b.worktree) || used(b) - used(a) || a.project.localeCompare(b.project))) // a worktree belongs to a session, so none is chosen by itself
  createEffect(on(createMemo(() => m().online && m().inventory?.folder ? m().id : ''), (id) => { if (id) api('POST', `/api/machines/${id}/projects/scan`, {}).catch(() => {}) }))
  return { used, cs }
}
const Title = (p: { children: JSX.Element }) => <header class="top row"><Nav /><h1 style={{ 'font-size': '14px' }}>{p.children}</h1></header>

const WORKS_IN = [{ value: 'folder', name: 'Project folder' }, { value: 'tree', name: 'New worktree' }] as const
/** A session that has not started: where it works above, write below as in any session. In a project its defaults are filled in, and changes count for this session only. */
function NewSession(p: { project?: ProjectView; /** Starts without a project. Another can still be chosen. */ free?: boolean }) {
  const go = useGo(), home = p.project, last = before(), own = home && usable().find((m) => m.id === home.machineId)
  const [mid, setMid] = createSignal(own?.id ?? likely(last.machineId)), [cid, setCid] = createSignal(p.free ? HOME : (home ?? last).checkoutId ?? ''), [pid, setPid] = createSignal(''), [browse, setBrowse] = createSignal(false)
  const m = () => usable().find((x) => x.id === mid()) ?? usable()[0]!, ps = () => m().inventory?.profiles ?? [], { cs, used } = useFolders(m)
  // The choice is kept by id: the list may reorder, but the message must not end up in another project. For the same reason a project without a folder here does not get just any.
  const root = () => home ? undefined : m().inventory?.home, free = () => cid() === HOME
  createComputed(() => { if (!free() && !cs().some((c) => c.id === cid())) setCid((home ? cs().find((c) => c.id === home.checkoutId && m().id === home.machineId) ?? cs().find((c) => c.projectId === home.key && !c.worktree) : cs()[0])?.id ?? (root() ? HOME : '')) })
  const c = () => free() ? root() ? { id: HOME, project: '', path: root()!, branch: null } : undefined : cs().find((x) => x.id === cid()), defaults = () => home ?? projects().find((x) => x.machineId === m().id && x.checkoutId === cid()), there = () => defaults()?.machineId === m().id ? defaults() : undefined
  // A project's own login is used even when it is not ready: that is shown, never worked around.
  const x = () => ps().find((x) => x.id === (pid() || there()?.profileId)) ?? ps().find((x) => x.status === 'ready') ?? ps()[0], usual = () => there()?.profileId === x()?.id || !there()?.profileId ? there() : undefined
  const ready = () => linked() && m().online && !!c() && x()?.status === 'ready'
  // Never remembered, and dropped when another machine or login is chosen.
  const at = () => m().id + ':' + x()?.id, [chosen, setChosen] = createSignal<{ at: string; permission: Permission } | null>(null), permission = () => chosen()?.at === at() ? chosen()!.permission : usual()?.permission ?? null
  const problem = () => !m().online ? `${m().name} is offline.` : !ps().length ? `No login is configured on ${m().name}. There, run: jibjarb profile add <id> --adapter claude` : home && !c() ? `${home.name} has no folder on ${m().name}. Choose one above.` : free() && !c() ? `The daemon on ${m().name} has to update before it can work without a project.` : cannot() || (x()?.fix ?? '')
  const moved = () => !!home && !!c() && (m().id !== home.machineId || cid() !== home.checkoutId)
  // New defaults from the settings show at once.
  createEffect(on(createMemo(() => home && `${home.machineId} ${home.checkoutId} ${home.profileId}`), () => batch(() => { const to = usable().find((m) => m.id === home!.machineId); if (to) setMid(to.id); setPid(''); setCid(home!.checkoutId) }), { defer: true }))
  // ---- a worktree of its own. What was chosen counts for the folder it was chosen for.
  const spot = () => `${m().id} ${cid()}`, [apart, setApart] = createSignal<{ at: string; on: boolean; from?: string } | null>(null), [seen, setSeen] = createSignal<{ at: string; l?: WorktreeLook; err?: string } | null>(null), [called, setCalled] = createSignal('')
  const folder = () => cs().find((x) => x.id === cid()), able = () => !free() && !!c() && !!m().inventory?.worktrees, mine = () => apart()?.at === spot() ? apart()! : null
  const tree = createMemo(() => able() && (mine()?.on ?? (!!(home ?? defaults())?.worktree && !folder()?.worktree))), look = () => seen()?.at === spot() ? seen()! : null
  createEffect(on(createMemo(() => tree() && m().online ? spot() : ''), (at) => { if (at) api<WorktreeLook>('GET', `/api/machines/${m().id}/worktree?checkout=${encodeURIComponent(cid())}`).then((l) => setSeen({ at, l }), (e) => setSeen({ at, err: e.message })) }))
  const from = () => mine()?.from ?? look()?.l?.branch ?? null, busy = () => threads().find((t) => t.run && t.target.machineId === m().id && t.target.checkoutId === cid()), cannot = () => tree() ? look()?.err ?? look()?.l?.why ?? '' : ''
  const Place = () => <Show when={able()}><div class="apart">
    <Radios class="segment" label="Works in" value={tree() ? 'tree' : 'folder'} items={WORKS_IN} onChange={(v) => setApart({ at: spot(), on: v === 'tree', from: mine()?.from })}>{(x) => x.name}</Radios>
    <Show when={tree()} fallback={<Show when={busy()}>{(t) => <small class="warn-t" role="status">“{t().title}” is working in this folder. Wait for it, or use a new worktree.</small>}</Show>}>
      <Show when={look()?.l?.branches.length}><Select label="Start from" value={from() ?? ''} onChange={(from) => setApart({ at: spot(), on: true, from })} items={[...(look()!.l!.branch ? [] : [{ value: '', label: 'The current commit' }]), ...look()!.l!.branches.map((b) => ({ value: b, label: b }))]} /></Show>
      <Show when={m().inventory?.named}><label class="f">Worktree name<input type="text" maxLength={60} placeholder="Chosen for you, such as brisk-otter" value={called()} onInput={(e) => setCalled(e.target.value)} /></label></Show>
      <small class="mut">A copy of the files on a branch of its own.{(home ?? defaults())?.setup ? ' The project’s setup command runs first.' : ''}<Show when={look()?.l?.changed}>{(n) => <span class="warn-t"> {n()} uncommitted {n() === 1 ? 'change' : 'changes'} in the folder {n() === 1 ? 'is' : 'are'} not in it.</span>}</Show></small></Show></div></Show>
  let comp: ComposerHandle | undefined
  // Not on phones, where it would raise the keyboard over the list, and not from under an open dialog.
  const write = () => { if (matchMedia('(pointer:fine)').matches && !sheetOpen()) comp?.focus() }
  onMount(write)
  const pick = (id: string) => { setCid(id); setBrowse(false); write() }
  const send = async (b: Payload) => {
    const target: Target = { machineId: m().id, checkoutId: c()!.id, profileId: x()!.id, model: b.model }, r = await api('POST', '/api/threads', { ...b, target, permission: permission(), projectId: home?.id, worktree: tree() ? { from: from() || null, name: called().trim() || undefined } : null })
    local.set('target:any', JSON.stringify(target)); void refresh().then(() => go('/s/' + r.id))
  }
  // Made once, because choosing here replaces the composer and the menu has to stay open.
  const where = <Destination parts={[...(x() ? [cap(x()!.adapter), x()!.label] : ['No login']), m().name]} dot={!linked() ? '' : m().online ? 'on' : 'bad'} color={x() && loginColor(m().id, x()!.id)} places={[
    { name: 'Machine', value: m().id, items: usable().map((x) => ({ value: x.id, label: x.name, note: x.online ? undefined : 'offline' })), onChange: (v) => batch(() => { setMid(v); setPid('') }) },
    { name: 'Login', value: x()?.id ?? '', items: ps().map((x) => ({ value: x.id, label: `${cap(x.adapter)} · ${x.label}`, color: loginColor(m().id, x.id), used: x.status === 'ready' ? tightest(x.limits)?.percent : undefined, note: x.status === 'ready' ? x.simulated ? 'simulated' : undefined : x.status.replace('_', ' ') })), onChange: setPid }]} />
  const list = () => <Projects list={cs()} value={cid()} used={used} machine={m()} onPick={pick} home={root()} />
  return <><Title>New session</Title>
    <div class="scroll"><div class="content start"><Show when={home} fallback={<><h2>What are we working on?</h2><p class="mut">Choose a project on {m().name}, start a new one, or go without.</p>{list()}<Place /></>}>
      <div class="row"><h2 class="clip">{home!.name}</h2><button class="quiet push" aria-label="Project settings" onClick={() => setEdited(home!.id)}><Icon n="cog" />Project settings</button></div><p class="mut">Starts with the project’s defaults. What you change here is for this session only.</p>
      <Show when={browse()} fallback={<div class="projects"><div class="place"><span class="tile"><Icon n="folder" /></span><div class="grow"><b class="clip">{c() ? tilde(c()!.path) : 'No folder chosen'}</b><small class="clip">{[moved() ? 'Only for this session' : '', c()?.branch, m().name].filter(Boolean).join(' · ')}</small></div>
        <Show when={moved()}><button class="quiet" onClick={() => batch(() => { setPid(''); if (own) setMid(own.id); setCid(home!.checkoutId) })}>Reset</button></Show><button class="line" onClick={() => setBrowse(true)}>Change folder</button></div></div>}>{list()}</Show><Place /></Show></div></div>
    <footer><UpdateNote m={m()} />
      <Show when={`${cid()} ${x()?.id} ${m().id}`} keyed>{(_) => <Composer id={home ? 'new:' + home.id : 'new'} once handle={(h) => { comp = h }} placeholder={free() ? `What should be done on ${m().name}?` : c() ? `What should be done in ${home?.name ?? c()!.project}?` : 'What should be done?'} profile={x()} initialModel={usual()?.model} files={c() && !free() ? { machineId: m().id, checkoutId: c()!.id } : null} ready={ready()} blocked={problem()} target={where}
        permission={permission()} onPermission={(permission) => setChosen({ at: at(), permission })} onSend={send} />}</Show></footer></>
}
/** Makes a project out of a repository that is already there, or of a new folder. */
function StartProject() {
  const go = useGo(), [mid, setMid] = createSignal(likely(before().machineId)), [err, setErr] = createSignal(''), m = () => usable().find((x) => x.id === mid()) ?? usable()[0]!, { cs, used } = useFolders(m)
  const add = async (checkoutId: string) => { setErr(''); try { const { id } = await api<{ id: string }>('POST', '/api/projects', { machineId: m().id, checkoutId }); await refresh(); go('/p/' + id) } catch (e: any) { setErr(e.message) } }
  return <><Title>New project</Title><div class="scroll"><div class="content start"><h2>Open a repository</h2><p class="mut">Choose one that is already on {m().name}, or create a new one.</p>
    <Show when={usable().length > 1}><div class="on-machine"><Select label="Machine" value={m().id} onChange={setMid} items={usable().map((x) => ({ value: x.id, label: x.name + (x.online ? '' : ' · offline') }))} /></div></Show>
    <Err m={err() || (m().online ? '' : `${m().name} is offline.`)} /><Show when={m().id} keyed>{(_) => <Projects list={cs()} value="" used={used} machine={m()} adding onPick={(id) => void add(id)} />}</Show></div></div></>
}
/** The machine's projects, the last used first, and a way to start another. */
function Projects(p: { list: Checkout[]; value: string; used: (c: Checkout) => number; machine: MachineView; /** To add one to the sidebar. */ adding?: boolean; /** The home directory, if a session may work there without a project. */ home?: string; onPick: (id: string) => void }) {
  const [q, setQ] = createSignal(''), [name, setName] = createSignal<string | null>(null), [into, setInto] = createSignal(''), [busy, setBusy] = createSignal(false), [err, setErr] = createSignal('')
  const folder = () => p.machine.inventory?.folder, rel = (c: Checkout) => folder() && c.path.startsWith(folder() + '/') ? c.path.slice(folder()!.length + 1) : c.path
  const found = createMemo(() => { const w = q().trim().toLowerCase(); return p.list.filter((c) => (w || !c.worktree || c.id === p.value) && `${c.project} ${rel(c)} ${c.branch ?? ''}`.toLowerCase().includes(w)) }), item = (c: Checkout): Choice => ({ value: c.id, label: c.project })
  createEffect(on(createMemo(() => p.machine.id), () => { setQ(''); setName(null); setErr('') }, { defer: true }))
  const id = createUniqueId(), items = createMemo(() => listbox.collection({ items: found().map(item) }))
  const service = useMachine(listbox.machine as listbox.Machine<Choice>, () => ({ id, collection: items(), value: p.value ? [p.value] : [], onSelect: (e: { value: string }) => p.onPick(e.value) })), box = createMemo(() => listbox.connect(service, normalizeProps))
  const create = async () => {
    setBusy(true); setErr('')
    try { const r = await api<{ checkoutId: string }>('POST', `/api/machines/${p.machine.id}/projects`, { name: name()!.trim(), in: into() }); local.set('place:' + p.machine.id, '/' + into()); if (!p.adding) await api('POST', '/api/projects', { machineId: p.machine.id, checkoutId: r.checkoutId }); await refresh(); batch(() => { setQ(''); setName(null) }); p.onPick(r.checkoutId) } catch (e: any) { setErr(e.message) } finally { setBusy(false) }
  }
  // The chosen project stays in sight, also when others move ahead of it.
  let rows: HTMLDivElement | undefined
  createEffect(on(createMemo(() => name() === null && !q() ? p.value + found().map((c) => c.id) : ''), (k) => { if (k) queueMicrotask(() => rows?.querySelector('[aria-selected=true]')?.scrollIntoView({ block: 'nearest' })) }))
  /** Where the last project was made here, or else where most of them are. */
  const usual = () => {
    const last = local.get('place:' + p.machine.id); if (last) return last.slice(1) // with a slash before it, as the projects folder itself is empty
    const n = new Map<string, number>(); for (const c of p.list) { const r = rel(c); if (!c.worktree && !r.startsWith('/')) { const at = r.split('/').slice(0, -1).join('/'); if (!/(^|\/)\./.test(at)) n.set(at, (n.get(at) ?? 0) + 1) } }
    return [...n].sort((a, b) => b[1] - a[1])[0]?.[0] ?? ''
  }
  const stop = () => { setName(null); setErr('') }, start = () => { setInto(usual()); setName(found().length ? '' : q().trim()) }, can = () => !!folder() && p.machine.online
  return <div {...box().getRootProps()} class="projects"><Show when={name() === null} fallback={
    <form onSubmit={(e) => { e.preventDefault(); if (name()!.trim() && !busy()) void create() }} onKeyDown={(e) => { if (e.key === 'Escape') stop() }}>
      <div class="bar"><button type="button" class="icon" aria-label="Back to projects" onClick={stop}><Icon n="back" /></button><b>New project</b></div>
      <div class="fields"><label class="named"><span class="legend">Name</span><input ref={(e) => onMount(() => e.focus())} type="text" aria-label="Project name" placeholder="my-project" maxLength={100} value={name()!} onInput={(e) => setName(e.target.value)} /></label>
        <Folders machine={p.machine.id} root={folder()!} value={into()} onChange={setInto} /></div>
      <div class="bar end"><small class="path" title={`${folder()}/${into() && into() + '/'}${name()!.trim()}`}><bdi>{tilde(folder()!)}/{into() && into() + '/'}<b>{name()!.trim() || '…'}</b> on {p.machine.name}</bdi></small><button class="primary" disabled={!name()!.trim() || busy()}>{busy() ? 'Creating…' : 'Create project'}</button></div>
      <Err m={err()} /></form>}>
    <Show when={p.home}>{(h) => <button type="button" class="no-project" aria-pressed={p.value === HOME} onClick={() => p.onPick(HOME)}><span class="tile"><Icon n="host" /></span><b>No project</b><small class="clip">Works in {tilde(h()) === '~' ? 'the home directory' : h()} on {p.machine.name}</small><span class="picked push"><Show when={p.value === HOME}><Icon n="check" /></Show></span></button>}</Show>
    <Show when={p.list.length} fallback={<div class="empty"><Icon n="folder" /><p class="mut">{p.machine.inventory ? `No Git repositories were found${folder() ? ` in ${tilde(folder()!) === '~' ? 'the home directory' : tilde(folder()!)}` : ''} on ${p.machine.name}.` : `${p.machine.name} has not connected yet.`}</p><Show when={can()}><button class="primary" onClick={start}><Icon n="plus" />{p.adding ? 'Create new' : 'New project'}</button></Show></div>}>
      <div class="bar"><label class="search"><Icon n="search" /><input ref={(e) => onMount(() => { if (p.adding && matchMedia('(pointer:fine)').matches) e.focus() })} {...box().getInputProps({ autoHighlight: true })} type="text" aria-label="Search projects" placeholder="Search projects" value={q()} onInput={(e) => setQ(e.target.value)} /></label>
        <Show when={can()}><button class="line" onClick={start}><Icon n="plus" />{p.adding ? 'Create new' : 'New project'}</button></Show></div>
      <div {...box().getContentProps()} ref={rows} aria-label="Projects" class="options-list"><For each={found()}>{(c) => <div {...box().getItemProps({ item: item(c) })} title={c.path}><span class="tile" aria-hidden="true">{[...c.project][0]!.toUpperCase()}</span><b class="clip">{c.project}</b><Show when={rel(c).toLowerCase() !== c.project.toLowerCase()}><small class="path"><bdi>{rel(c)}</bdi></small></Show>
        <span class="push facts-line"><Show when={c.worktree}><small class="tag">worktree</small></Show><Show when={c.branch}><small class="on-branch"><Icon n="branch" /><span class="clip">{c.branch}</span></small></Show><small class="when">{p.used(c) ? ago(p.used(c)).replace(' ago', '').replace('just now', 'now') : ''}</small></span><span class="picked"><Show when={c.id === p.value}><Icon n="check" /></Show></span></div>}</For></div>
      <Show when={!found().length}><p class="mut nothing" role="status">No project matches.</p></Show></Show></Show></div>
}
/** Where a new project goes. One folder is shown at a time, and the one that is open is the choice. Typing finds a folder in it, or makes one. `value` is the path below `root`. */
function Folders(p: { machine: string; root: string; value: string; onChange: (path: string) => void }) {
  const id = createUniqueId(), NEW = '/', [open, setOpen] = createSignal(false), [q, setQ] = createSignal(''), [err, setErr] = createSignal(''), [busy, setBusy] = createSignal(false), [seen, setSeen] = createSignal<Record<string, Folder[]>>({})
  const top = () => tilde(p.root), parts = () => p.value.split('/').filter(Boolean), inside = (name: string) => (p.value ? p.value + '/' : '') + name
  // What was seen before is shown at once, and read again.
  const load = (path: string) => api<{ folders: Folder[] }>('GET', `/api/machines/${p.machine}/folders?path=${encodeURIComponent(path)}`).then((r) => { setSeen((l) => ({ ...l, [path]: r.folders })) })
  let first = true
  createEffect(on(() => p.value, (path) => { const start = first; first = false; setErr(''); load(path).catch((e) => { if (start && path) p.onChange('') /* the usual place is gone */; else if (path === p.value) setErr(e.message) }) }))
  const here = () => seen()[p.value], projects = () => here()?.filter((f) => f.repo).length ?? 0, typed = () => q().trim()
  const rows = createMemo((): Choice[] => { const w = typed(), l = here() ?? []; return [...l.filter((f) => !f.repo && f.name.toLowerCase().includes(w.toLowerCase())).map((f) => ({ value: inside(f.name), label: f.name })), ...(w && here() && !l.some((f) => f.name === w) ? [{ value: NEW, label: w }] : [])] })
  // Marked only while typing or by the arrow keys, so that Enter never goes somewhere unasked.
  const [mark, setMark] = createSignal<string | null>(null)
  // It stays while the folder is only read again.
  let asked = ''
  createEffect(on(rows, (l) => { const w = typed(), same = w === asked; asked = w; if (!same || !l.some((r) => r.value === mark())) setMark(w ? l[0]?.value ?? null : null) }))
  let find: HTMLInputElement | undefined, button: HTMLButtonElement | undefined, moved = false
  const write = () => { if (matchMedia('(pointer:fine)').matches) find?.focus() }
  const to = (path: string) => { moved = true; batch(() => { setQ(''); setErr(''); setMark(null); p.onChange(path) }); write() }
  const make = async () => {
    const name = typed(), path = inside(name), at = p.value; if (busy()) return
    setBusy(true); setErr('')
    try { await api('POST', `/api/machines/${p.machine}/folders`, { name, in: at }); setSeen((l) => ({ ...l, [path]: [] })); void load(at).catch(() => {}); to(path) } catch (e: any) { setErr(e.message) } finally { setBusy(false) }
  }
  const service = useMachine(listbox.machine as listbox.Machine<Choice>, () => ({ id, collection: listbox.collection({ items: rows() }), value: [], highlightedValue: mark(), onHighlightChange: (e: { highlightedValue: string | null }) => setMark(e.highlightedValue), onSelect: (e: { value: string }) => e.value === NEW ? void make() : to(e.value) })), box = createMemo(() => listbox.connect(service, normalizeProps))
  const close = () => { batch(() => { setOpen(false); setQ(''); setErr('') }); button?.focus() }
  // Part of the project's form, so Enter and Escape must not reach it. Enter with nothing marked means: here.
  const key = (e: KeyboardEvent) => {
    if (e.key === 'Escape') { e.stopPropagation(); close() }
    if (e.target !== find) return
    if (e.key === 'Enter') { e.preventDefault(); if (!moved && !typed() && !rows().some((r) => r.value === mark())) close() }
    if (e.key === 'Backspace' && !q() && p.value && !e.repeat) { e.preventDefault(); to(parts().slice(0, -1).join('/')) }
  }
  // Zag would focus the list on a press. That can scroll it away from under the finger, and the box is where the keys work.
  const still = (el: HTMLElement) => {
    el.addEventListener('mousedown', (e) => { if ((e.target as Element).closest('[role=option]')) { e.preventDefault(); e.stopPropagation() } }, true)
    el.addEventListener('keydown', () => { moved = false }, true) // whether this key goes into a folder is known once the list has handled it
  }
  return <div class="named"><span class="legend">Location</span><Show when={open()} fallback={<button ref={button} type="button" class="spot" aria-label={`Location: ${[top(), ...parts()].join('/')}. Change`} onClick={() => { setOpen(true); write() }}><Icon n="folder" /><span class="path"><bdi>{[top(), ...parts()].join('/')}</bdi></span><span class="push mut">Change</span></button>}>
    <div {...box().getRootProps()} ref={still} class="browse" role="group" aria-label="Location" onKeyDown={key}>
      <div class="crumbs"><Icon n="folder" /><button type="button" aria-current={p.value ? undefined : 'location'} onClick={() => to('')}>{top()}</button><For each={parts()}>{(x, i) => <><i aria-hidden="true">/</i><button type="button" aria-current={i() === parts().length - 1 ? 'location' : undefined} onClick={() => to(parts().slice(0, i() + 1).join('/'))}>{x}</button></>}</For><button type="button" class="line push" onClick={close}>Use this folder</button></div>
      <label class="search"><Icon n="search" /><input ref={find} {...box().getInputProps()} type="text" aria-label="Find or create a folder" placeholder="Find or create a folder" autocomplete="off" maxLength={100} value={q()} onInput={(e) => { setErr(''); setQ(e.target.value) }} /></label>
      <div {...box().getContentProps()} aria-label="Folders" class="options-list">{/* By path, so that reading the folder again does not replace a row under the pointer. */}<For each={rows().map((r) => r.value)}>{(value) => { const r = { value, get label() { return value === NEW ? typed() : value.split('/').at(-1)! } }; return <div {...box().getItemProps({ item: r })}><Icon n={r.value === NEW ? 'plus' : 'folder'} /><Show when={r.value === NEW} fallback={<><span class="clip">{r.label}</span><span class="push turn-icon"><Icon n="chev" /></span></>}><span class="clip">{busy() ? 'Creating' : 'New folder'} <b>{r.label}</b></span></Show></div> }}</For></div>
      <Show when={!typed() && here()}><small class="mut note">{[rows().length ? '' : 'No folders inside.', projects() ? `${projects()} ${projects() === 1 ? 'project is' : 'projects are'} in this folder.` : ''].filter(Boolean).join(' ')}</small></Show><Err m={err()} /></div></Show></div>
}

function ThreadMenu(p: { t: ThreadSummary; onClose: () => void; onMove: () => void; onDeleted: () => void }) {
  const t = p.t, [title, setTitle] = createSignal(t.title), [err, setErr] = createSignal(''), [sure, setSure] = createSignal(false)
  const patch = (b: object) => api('PATCH', `/api/threads/${t.id}`, b).then(p.onClose, (e) => setErr(e.message))
  const facts = () => [['Machine', t.label.machine], ['Folder', t.path], ['Branch', t.branch], ['Login', `${cap(t.label.adapter)} · ${t.label.profile}`], ['Last activity', new Date(t.updatedAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })]].filter((x): x is [string, string] => !!x[1])
  return <Sheet title="Session" onClose={p.onClose}><form class="row" onSubmit={(e) => { e.preventDefault(); void patch({ title: title() }) }}><input type="text" aria-label="Title" maxLength={120} value={title()} onInput={(e) => setTitle(e.target.value)} /><button class="line" disabled={!title().trim() || title() === t.title}>Rename</button></form>
    <dl class="facts"><For each={facts()}>{([k, v]) => <div><dt>{k}</dt><dd title={v}>{v}</dd></div>}</For></dl><Err m={err()} />
    <Show when={sure()} fallback={<div class="menu"><button onClick={p.onMove}><Icon n="swap" />Continue on…</button><button onClick={() => patch({ pinned: !t.pinned })}><Icon n="pin" />{t.pinned ? 'Unpin' : 'Pin'}</button><button onClick={() => patch({ archived: !t.archived })}><Icon n={t.archived ? 'unarchive' : 'archive'} />{t.archived ? 'Unarchive' : 'Archive'}</button><a class="btn" href={`/api/threads/${t.id}/export`} download=""><Icon n="down" />Export as Markdown</a><button class="danger" disabled={!!t.run} title={t.run ? 'Stop the turn first' : undefined} onClick={() => { setErr(''); setSure(true) }}><Icon n="trash" />Delete…</button></div>}>
      <div class="stack"><p>Delete this session for good? Its messages and images are removed from the hub. Files on {t.label.machine} are not touched.{t.subs.length ? ' Its sub-sessions stay as ordinary sessions, and nothing more of them is merged.' : ''}</p><div class="actions"><button class="line" ref={(e) => onMount(() => e.focus())} onClick={() => setSure(false)}>Keep</button><button class="line danger" onClick={() => api('DELETE', `/api/threads/${t.id}`).then(p.onDeleted, (e) => { setErr(e.message); setSure(false) })}>Delete session</button></div></div></Show></Sheet>
}
function UserMenu(p: { s: State; onClose: () => void; onKeys: () => void }) {
  const [th, setTh] = createSignal(local.get('theme') || 'system'), [note, setNote] = createSignal(notifying()), [no, setNo] = createSignal(false)
  return <Sheet title="Settings" onClose={p.onClose}><p class="mut">{[p.s.me.name, p.s.me.email, p.s.me.isAdmin ? 'Administrator' : 'Operator'].filter(Boolean).join(' · ')}</p>
    <Select label="Theme" value={th()} onChange={(v) => { setTh(v); local.set('theme', v); applyTheme(v) }} items={themes.map((x) => ({ value: x, label: cap(x) }))} />
    <Show when={canNotify}><div><Check checked={note()} onChange={(on) => { setNote(on); void setNotify(on).then((r) => { setNote(r); setNo(on && !r) }) }}>Notify me when a session needs me or finishes</Check><small>In this browser, while JibJarb is open in a background tab.</small><Show when={no()}><Err m="This browser blocked notifications. Allow them in its site settings." /></Show></div></Show>
    <div class="menu desk"><button onClick={p.onKeys}><Icon n="cmd" />Keyboard shortcuts</button></div>
    <small>This hub stores your conversations and its operator can read them. Provider logins never leave your machines.</small>
    <div class="actions"><button class="line" onClick={() => api('POST', '/auth/logout', {}).then((r) => { signedOut(); location.href = r.url })}>Sign out</button></div></Sheet>
}

// Only links made with <A> are the router's: signing in and exports are pages of the hub itself.
render(() => <Router root={App} explicitLinks><Route path="/" component={Home} /><Route path="/new" component={New} /><Route path="/new/home" component={NewFree} /><Route path="/new-project" component={NewProject} /><Route path="/p/:id" component={InProject} matchFilters={{ id: ID }} /><Route path="/p/:id/branches" component={ProjectBranches} matchFilters={{ id: ID }} /><Route path="/schedules" component={() => <Usable><Title>Schedules</Title><Schedules projects={projects()} schedules={hub.state!.schedules} machines={usable()} /></Usable>} /><Route path="/worktrees" component={() => <Usable><Title>Worktrees</Title><Worktrees machines={usable()} /></Usable>} /><Route path="/m/:id/terminal" component={OnMachine} matchFilters={{ id: ID }} /><Route path="/s/:id" component={Open} matchFilters={{ id: ID }} /><Route path="*" component={Home} /></Router>, document.getElementById('root')!)
if ('serviceWorker' in navigator && import.meta.env.PROD) navigator.serviceWorker.register('/sw.js').catch(() => {})
