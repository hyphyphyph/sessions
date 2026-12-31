import { A, Route, Router, useNavigate, useParams, type RouteSectionProps } from '@solidjs/router'
import * as dialog from '@zag-js/dialog'
import { normalizeProps, useMachine } from '@zag-js/solid'
import { createEffect, createMemo, createSignal, For, Match, onCleanup, onMount, Show, Switch, type JSX } from 'solid-js'
import { render } from 'solid-js/web'
import './style.css'
import type { MachineView, Permission, Target, ThreadSummary } from '../protocol/index.ts'
import { ago, api, auth, connectHub, hub, linked, local, log, refresh, removed, signedOut, type State } from './api.ts'
import { Composer, Queued, type ComposerHandle, type Option } from './composer.tsx'
import { canNotify, mod, notifying, Palette, setNotify, Shortcuts, watchNotices, type Action } from './palette.tsx'
import { DiffSheet, Enroll, Machines, MoveSheet, profileText } from './sheets.tsx'
import { RunStatus, seenKey, Transcript } from './thread.tsx'
import { cap, Check, Err, Icon, Select, Sheet, sheetOpen, UpdateNote } from './ui.tsx'

const themes = ['system', 'light', 'dark'] as const
const applyTheme = (t: string) => { if (t && t !== 'system') document.documentElement.dataset.theme = t; else delete document.documentElement.dataset.theme }
applyTheme(local.get('theme'))

const [sheet, setSheet] = createSignal<'' | 'machines' | 'enroll' | 'move' | 'diff' | 'thread' | 'user' | 'find' | 'keys'>(''), [drawer, setDrawer] = createSignal(false), [folded, setFolded] = createSignal(local.get('folded') === '1')
const close = () => setSheet('')
const ID = /^[0-9a-f-]{36}$/, threads = () => hub.state?.threads ?? []
/** The open thread's id, and the thread itself unless it is gone or not ours. */
function useThread() { const params = useParams(), id = () => params.id ?? null; return { id, t: createMemo(() => threads().find((x) => x.id === id())) } }
function useGo() { const navigate = useNavigate(); return (to: string, replace = false) => { setDrawer(false); navigate(to, { replace }) } }

/** What every page shares: the connection, the sidebar, shortcuts and dialogs. */
function App(p: RouteSectionProps) {
  const go = useGo(), { id, t } = useThread()
  connectHub(id); watchNotices()
  createEffect(() => { const x = id(); if (x) local.set('last', x) })
  createEffect(() => { const waiting = threads().filter((x) => x.waiting).length; document.title = `${waiting ? `(${waiting}) ` : ''}${t() ? t()!.title + ' · ' : ''}Sessions` })
  onMount(() => {
    const opened = (e: MessageEvent) => { const n = String(e.data?.open ?? '').match(/^\/s\/([0-9a-f-]{36})$/)?.[1]; if (n) go('/s/' + n) }
    const key = (e: KeyboardEvent) => {
      if (sheetOpen() || auth() !== 'in') return
      if (e.altKey && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) { const l = threads().filter((x) => !x.archived), i = l.findIndex((x) => x.id === id()), n = l[i + (e.key === 'ArrowDown' ? 1 : -1)]; if (n) { e.preventDefault(); go('/s/' + n.id) } }
      if ((e.metaKey || e.ctrlKey) && e.key === 'k') { e.preventDefault(); setDrawer(false); setSheet('find') }
      if (e.key === '?' && !(e.target as HTMLElement).closest('input,textarea,select')) { e.preventDefault(); setDrawer(false); setSheet('keys') }
    }
    navigator.serviceWorker?.addEventListener('message', opened); addEventListener('keydown', key)
    onCleanup(() => { navigator.serviceWorker?.removeEventListener('message', opened); removeEventListener('keydown', key) })
  })
  return <Switch fallback={<div class="app"><p class="center mut">Loading…</p></div>}>
    <Match when={auth() === 'unreachable'}><div class="app"><div class="center"><h2>The hub cannot be reached</h2><p class="mut">Check your connection. Work already running continues on its machine.</p><button class="primary" onClick={() => location.reload()}>Try again</button></div></div></Match>
    <Match when={auth() === 'out'}><div class="app"><div class="center"><span class="mark" style={{ width: '42px', height: '42px' }}><Icon n="logo" /></span><h2>Sign in to Sessions</h2><p class="mut">{location.host}</p><Show when={location.search.includes('error=signin')}><Err m="Sign-in did not complete. Try again." /></Show><a class="btn primary" href="/auth/login">Sign in with your organization</a></div></div></Match>
    <Match when={hub.state} keyed>{(s) => <Main s={s} t={t()}>{p.children}</Main>}</Match>
  </Switch>
}

const usable = () => hub.state?.machines.filter((m) => m.granted && !m.revoked) ?? []
function Main(p: { s: State; t?: ThreadSummary; children: JSX.Element }) {
  const go = useGo()
  const actions = (): Action[] => [
    { id: 'new', label: 'New session', icon: 'plus', run: () => go('/new') },
    ...(p.t ? [{ id: 'move', label: 'Continue on another login or machine', icon: 'swap' as const, run: () => setSheet('move') }, { id: 'diff', label: 'Show changes', icon: 'diff' as const, run: () => setSheet('diff') }, { id: 'opts', label: 'Session options', icon: 'more' as const, run: () => setSheet('thread') }] : []),
    { id: 'machines', label: 'Machines', icon: 'host', run: () => setSheet('machines') }, { id: 'user', label: 'Settings', icon: 'tune', run: () => setSheet('user') }, { id: 'keys', label: 'Keyboard shortcuts', icon: 'cmd', run: () => setSheet('keys') },
  ]
  return <div class={'app' + (drawer() ? ' drawer' : '') + (folded() ? ' folded' : '')}>
    <Sidebar s={p.s} many={usable().length > 1} />
    <section class="main">{p.children}</section>
    <Switch>
      <Match when={sheet() === 'machines'}><Machines s={p.s} onBack={close} onAdd={() => setSheet('enroll')} /></Match>
      <Match when={sheet() === 'enroll'}><Enroll onClose={() => setSheet('machines')} /></Match>
      <Match when={sheet() === 'move' && p.t} keyed>{(t) => <MoveSheet t={t} draft={local.get('draft:' + t.id)} onClose={close} onDone={(sent) => { if (sent) local.set('draft:' + t.id, ''); close() }} />}</Match>
      <Match when={sheet() === 'diff' && p.t} keyed>{(t) => <DiffSheet t={t} onClose={close} />}</Match>
      <Match when={sheet() === 'thread' && p.t} keyed>{(t) => <ThreadMenu t={t} onClose={close} onMove={() => setSheet('move')} onDeleted={() => { close(); go('/new', true) }} />}</Match>
      <Match when={sheet() === 'user'}><UserMenu s={p.s} onClose={close} onKeys={() => setSheet('keys')} /></Match>
      <Match when={sheet() === 'find'}><Palette actions={actions()} go={(id) => go('/s/' + id)} onClose={close} /></Match>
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
function New() {
  const go = useGo(), s = () => hub.state!
  return <Show when={usable().length} fallback={<><header class="top row"><Nav /><b>Sessions</b></header><div class="center"><h2>No machine assigned</h2><Show when={s().me.isAdmin} fallback={<p>Ask {s().contact} to give you access to a machine. It will appear here on its own.</p>}><p class="mut">Connect a Linux machine to run Claude Code or Codex on it.</p><button class="primary" onClick={() => setSheet('enroll')}>Add machine</button></Show></div></>}>
    <NewSession ms={usable()} head={<Nav />} onCreated={async (n) => { await refresh(); go('/s/' + n) }} /></Show>
}
function Open() {
  const { id, t } = useThread()
  return <Show when={removed() !== id() && t()} keyed fallback={<><header class="top row"><Nav /></header><div class="center"><h2>This session is not available</h2><p class="mut">It was removed, or you no longer have access to a machine it used.</p><A class="btn primary" href={threads()[0] ? '/s/' + threads()[0]!.id : '/new'}>Return to sessions</A></div></>}>
    {(t) => <Thread s={hub.state!} t={t} nav={<Nav />} />}</Show>
}

/** Beside the conversation on desktop. On phones the same element is a dialog that slides over it. */
function Sidebar(p: { s: State; many: boolean }) {
  const [old, setOld] = createSignal(false)
  const service = useMachine(dialog.machine, () => ({ id: 'sidebar', open: drawer(), 'aria-label': 'Sessions', preventScroll: false, onOpenChange: (e: { open: boolean }) => setDrawer(e.open) })), box = createMemo(() => dialog.connect(service, normalizeProps))
  const content = createMemo(() => { const x = box().getContentProps(); return box().open ? x : { id: x.id, 'aria-label': 'Sessions' } })
  const groups = createMemo(() => { const m = Map.groupBy(p.s.threads.filter((t) => !t.archived), (t) => t.pinned ? 'Pinned' : t.project), gone = p.s.threads.filter((t) => t.archived); if (old() && gone.length) m.set('Archived', gone); return m })
  const names = () => [...groups().keys()].sort((a, b) => a === 'Pinned' ? -1 : b === 'Pinned' ? 1 : 0), open = (x: 'machines' | 'user' | 'find') => { setDrawer(false); setSheet(x) }
  return <><Show when={drawer()}><div {...box().getBackdropProps()} class="scrim" /></Show><aside {...content()}>
    <div class="row brand">Sessions<button class="icon push desk" aria-label="Hide sidebar" title="Hide sidebar" onClick={() => { setFolded(true); local.set('folded', '1') }}><Icon n="panel" /></button></div>
    <A class="btn item" href="/new" onClick={() => setDrawer(false)}><Icon n="plus" />New session</A>
    <button class="item" onClick={() => open('find')}><Icon n="search" />Search<kbd class="meta desk">{mod}K</kbd></button>
    <nav class="list" aria-label="Session list"><For each={names()}>{(g) => <div><div class="label"><span class="clip">{g}</span></div><For each={groups().get(g)}>{(t) => <Item t={t} s={p.s} many={p.many} />}</For></div>}</For>
      <Show when={!groups().size}><p class="mut none">No sessions yet.</p></Show>
      <Show when={p.s.threads.some((t) => t.archived)}><button class="item mut" onClick={() => setOld(!old())}>{old() ? 'Hide archived' : 'Show archived'}</button></Show></nav>
    <button class="item" onClick={() => open('machines')}><Icon n="host" />Machines<span class="meta">{p.s.machines.filter((m) => m.online).length} online</span></button>
    <button class="item" onClick={() => open('user')}><Icon n="agent" /><span class="clip">{p.s.me.name}</span></button>
  </aside></>
}
function Item(p: { t: ThreadSummary; s: State; many: boolean }) {
  const t = p.t, off = () => !p.s.machines.find((m) => m.id === t.target.machineId)?.online, bad = () => ['failed', 'interrupted', 'rejected', 'quarantined'].includes(t.lastStatus ?? '') && !t.run, params = useParams(), here = () => t.id === params.id
  const st = () => t.waiting ? 'Needs you' : t.run ? (off() ? 'Offline' : 'Running') : bad() ? 'Failed' : off() ? 'Offline' : p.many ? t.label.machine : ago(t.updatedAt).replace(' ago', '').replace('just now', 'now')
  const unread = createMemo(() => !here() && t.seq > (Number(local.get(seenKey(t.id))) || Infinity)), dot = () => t.waiting ? 'wait' : t.run ? (off() ? 'bad' : 'on pulse') : unread() ? 'on' : ''
  return <A class={'btn item' + (unread() ? ' unread' : '')} href={'/s/' + t.id} onClick={() => setDrawer(false)} title={`${t.title}\n${t.label.machine} · ${ago(t.updatedAt)}`}><Show when={dot()}><span class={'dot ' + dot()} /></Show><span class="clip">{t.title}<Show when={unread()}><span class="sr"> (new activity)</span></Show></span><span class={'meta clip' + (t.waiting ? ' warn-t' : bad() ? ' del-t' : '')}>{st()}</span></A>
}

function Thread(p: { s: State; t: ThreadSummary; nav: JSX.Element }) {
  const t = p.t, m = createMemo(() => p.s.machines.find((x) => x.id === t.target.machineId)), online = () => !!m()?.online, move = () => setSheet('move'), diff = () => setSheet('diff')
  let comp: ComposerHandle | undefined
  const last = () => log(t.id).events.at(-1)?.at, reuse = (x: string) => comp?.insert(x, true)
  return <><header class="top row">{p.nav}<div class="grow"><h1 class="clip" style={{ 'font-size': '14px' }}>{t.title}</h1><small class="clip" style={{ display: 'block' }}>{t.project}{t.branch ? ` · ${t.branch}` : ''} · {t.label.machine}</small></div>
      <Show when={t.label.simulated}><span class="tag warn-t">Simulated</span></Show>
      <button class="quiet" aria-label="Show changes" onClick={diff}><span class="phone-only"><Icon n="diff" /></span><span class="desk">Changes</span></button>
      <button class="quiet desk" onClick={move}>Continue on</button>
      <button class="icon" aria-label="Session options" onClick={() => setSheet('thread')}><Icon n="more" /></button></header>
    <Transcript t={t} online={online() && linked()} onMove={move} onReuse={reuse} onQuote={(x) => comp?.insert(x)} onDiff={diff} />
    <footer><UpdateNote m={m()} /><RunStatus t={t} online={online()} linked={linked()} lastSeen={m()?.lastSeen ?? null} lastEvent={last()} /><Queued t={t} onEdit={reuse} />
      {/* Another login or machine has other models and defaults, so it gets a new composer. */}
      <Show when={t.target.profileId + ' ' + t.target.machineId} keyed>{(_) => <ThreadComposer handle={(h) => { comp = h }} t={t} m={m()} onMove={move} onDiff={diff} />}</Show></footer></>
}
function ThreadComposer(p: { handle: (h: ComposerHandle) => void; t: ThreadSummary; m?: MachineView; onMove: () => void; onDiff: () => void }) {
  const t = p.t, x = () => p.m?.inventory?.profiles.find((x) => x.id === t.target.profileId), history = createMemo(() => log(t.id).events.flatMap((e) => e.body.type === 'user_message' && e.body.text ? [e.body.text] : []))
  const commands: Option[] = [{ id: 'changes', label: 'Show changes', icon: 'diff', run: p.onDiff }, { id: 'continue', label: 'Continue on…', hint: 'Another login or machine', icon: 'swap', run: p.onMove }, { id: 'export', label: 'Export as Markdown', icon: 'down', run: () => { location.href = `/api/threads/${t.id}/export` } }]
  const blocked = () => { const y = x(); return y && y.status !== 'ready' && y.status !== 'checking' ? `${y.label} is not ready. ${y.fix ?? ''}` : '' }
  return <Composer id={t.id} handle={p.handle} placeholder={`Message ${cap(t.label.adapter)}`} profile={x()} initialModel={t.target.model} files={t.target} ready={linked() && log(t.id).ready && !!p.m?.online} running={!!t.run} history={history()} commands={commands} compact={t.label.adapter === 'claude' && !t.run && history().length > 0}
    blocked={blocked()} permission={t.permission} onPermission={(permission) => api('PUT', `/api/threads/${t.id}/permission`, { permission })} onSend={(b) => t.run ? api('PUT', `/api/threads/${t.id}/queue`, b) : api('POST', `/api/threads/${t.id}/messages`, b)}
    onStop={async () => { const r = await api('POST', `/api/threads/${t.id}/stop`, {}); if (!r.stopped) throw new Error('The machine is offline. The stop request will be delivered when it returns.') }}
    target={<button class="target" onClick={p.onMove} title={t.path} aria-label={`Destination: ${cap(t.label.adapter)}, ${t.label.profile}, ${t.label.machine}. Change`}><span class={'dot ' + (!linked() ? '' : p.m?.online ? 'on' : 'bad')} /><span class="clip">{cap(t.label.adapter)}<i>{t.label.profile}</i><i>{t.label.machine}</i></span><Icon n="chevd" /></button>} />
}

function NewSession(p: { ms: MachineView[]; head: JSX.Element; onCreated: (id: string) => Promise<void> }) {
  const last = (k: string): Partial<Target> => { try { return JSON.parse(local.get('target:' + k) || '{}') } catch { return {} } }, before = last('any')
  const [mid, setMid] = createSignal(p.ms.find((m) => m.id === before.machineId && m.online)?.id ?? p.ms.find((m) => m.online)?.id ?? p.ms[0]!.id), [cid, setCid] = createSignal(before.checkoutId ?? ''), [pid, setPid] = createSignal('')
  const m = () => p.ms.find((x) => x.id === mid()) ?? p.ms[0]!, cs = () => m().inventory?.checkouts ?? [], ps = () => m().inventory?.profiles ?? []
  const c = () => cs().find((x) => x.id === cid()) ?? cs()[0], remembered = createMemo(() => last(c()?.projectId ?? ''))
  const x = () => ps().find((x) => x.id === pid()) ?? ps().find((x) => x.id === remembered().profileId && x.status === 'ready') ?? ps().find((x) => x.status === 'ready') ?? ps()[0]
  const ready = () => linked() && m().online && !!c() && x()?.status === 'ready'
  // Never remembered, and dropped when another machine or login is chosen.
  const at = () => m().id + ':' + x()?.id, [chosen, setChosen] = createSignal<{ at: string; permission: Permission } | null>(null), permission = () => chosen()?.at === at() ? chosen()!.permission : null
  return <><header class="top row">{p.head}<h1 style={{ 'font-size': '14px' }}>New session</h1></header><div class="scroll"><div class="content stack" style={{ 'max-width': '760px' }}>
    <UpdateNote m={m()} />
    <Select label="Machine" value={m().id} onChange={(v) => { setMid(v); setPid('') }} items={p.ms.map((x) => ({ value: x.id, label: x.name + (x.online ? '' : ' · offline') }))} />
    <Select label="Project" value={c()?.id ?? ''} onChange={setCid} items={cs().map((x) => ({ value: x.id, label: `${x.project}${x.branch ? ` · ${x.branch}` : ''}${x.worktree ? ' · worktree' : ''} · ${x.path}` }))} />
    <Select label="Login" value={x()?.id ?? ''} onChange={setPid} items={ps().map((x) => ({ value: x.id, label: profileText(x) }))} />
    <Show when={`${c()?.projectId} ${x()?.id}`} keyed>{(_) => <Composer id="new" rows={3} placeholder="What should be done?" profile={x()} initialModel={remembered().model} files={c() ? { machineId: m().id, checkoutId: c()!.id } : null} ready={ready()} target={null}
      permission={permission()} onPermission={(permission) => setChosen({ at: at(), permission })} onSend={async (b) => { const target: Target = { machineId: m().id, checkoutId: c()!.id, profileId: x()!.id, model: b.model }, project = c()!.projectId, r = await api('POST', '/api/threads', { ...b, target, permission: permission() }); local.set('target:any', JSON.stringify(target)); local.set('target:' + project, JSON.stringify(target)); void p.onCreated(r.id) }} />}</Show>
    <Err m={!m().online ? `${m().name} is offline.` : !cs().length ? `No project is registered on ${m().name}. There, run: sessions project add <path>` : !ps().length ? `No login is configured on ${m().name}. There, run: sessions profile add <id> --adapter claude` : x()?.fix ?? ''} />
  </div></div></>
}

function ThreadMenu(p: { t: ThreadSummary; onClose: () => void; onMove: () => void; onDeleted: () => void }) {
  const t = p.t, [title, setTitle] = createSignal(t.title), [err, setErr] = createSignal(''), [sure, setSure] = createSignal(false)
  const patch = (b: object) => api('PATCH', `/api/threads/${t.id}`, b).then(p.onClose, (e) => setErr(e.message))
  const facts = () => [['Machine', t.label.machine], ['Folder', t.path], ['Branch', t.branch], ['Login', `${cap(t.label.adapter)} · ${t.label.profile}`], ['Last activity', new Date(t.updatedAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })]].filter((x): x is [string, string] => !!x[1])
  return <Sheet title="Session" onClose={p.onClose}><form class="row" onSubmit={(e) => { e.preventDefault(); void patch({ title: title() }) }}><input type="text" aria-label="Title" maxLength={120} value={title()} onInput={(e) => setTitle(e.target.value)} /><button class="line" disabled={!title().trim() || title() === t.title}>Rename</button></form>
    <dl class="facts"><For each={facts()}>{([k, v]) => <div><dt>{k}</dt><dd title={v}>{v}</dd></div>}</For></dl><Err m={err()} />
    <Show when={sure()} fallback={<div class="menu"><button onClick={p.onMove}><Icon n="swap" />Continue on…</button><button onClick={() => patch({ pinned: !t.pinned })}><Icon n="pin" />{t.pinned ? 'Unpin' : 'Pin'}</button><button onClick={() => patch({ archived: !t.archived })}><Icon n="folder" />{t.archived ? 'Unarchive' : 'Archive'}</button><a class="btn" href={`/api/threads/${t.id}/export`} download=""><Icon n="down" />Export as Markdown</a><button class="danger" disabled={!!t.run} title={t.run ? 'Stop the turn first' : undefined} onClick={() => { setErr(''); setSure(true) }}><Icon n="trash" />Delete…</button></div>}>
      <div class="stack"><p>Delete this session for good? Its messages and images are removed from the hub. Files on {t.label.machine} are not touched.</p><div class="actions"><button class="line" ref={(e) => onMount(() => e.focus())} onClick={() => setSure(false)}>Keep</button><button class="line danger" onClick={() => api('DELETE', `/api/threads/${t.id}`).then(p.onDeleted, (e) => { setErr(e.message); setSure(false) })}>Delete session</button></div></div></Show></Sheet>
}
function UserMenu(p: { s: State; onClose: () => void; onKeys: () => void }) {
  const [th, setTh] = createSignal(local.get('theme') || 'system'), [note, setNote] = createSignal(notifying()), [no, setNo] = createSignal(false)
  return <Sheet title="Settings" onClose={p.onClose}><p class="mut">{[p.s.me.name, p.s.me.email, p.s.me.isAdmin ? 'Administrator' : 'Operator'].filter(Boolean).join(' · ')}</p>
    <Select label="Theme" value={th()} onChange={(v) => { setTh(v); local.set('theme', v); applyTheme(v) }} items={themes.map((x) => ({ value: x, label: cap(x) }))} />
    <Show when={canNotify}><div><Check checked={note()} onChange={(on) => { setNote(on); void setNotify(on).then((r) => { setNote(r); setNo(on && !r) }) }}>Notify me when a session needs me or finishes</Check><small>In this browser, while Sessions is open in a background tab.</small><Show when={no()}><Err m="This browser blocked notifications. Allow them in its site settings." /></Show></div></Show>
    <div class="menu desk"><button onClick={p.onKeys}><Icon n="cmd" />Keyboard shortcuts</button></div>
    <small>This hub stores your conversations and its operator can read them. Provider logins never leave your machines.</small>
    <div class="actions"><button class="line" onClick={() => api('POST', '/auth/logout', {}).then((r) => { signedOut(); location.href = r.url })}>Sign out</button></div></Sheet>
}

// Only links made with <A> are the router's: signing in and exports are pages of the hub itself.
render(() => <Router root={App} explicitLinks><Route path="/" component={Home} /><Route path="/new" component={New} /><Route path="/s/:id" component={Open} matchFilters={{ id: ID }} /><Route path="*" component={Home} /></Router>, document.getElementById('root')!)
if ('serviceWorker' in navigator && import.meta.env.PROD) navigator.serviceWorker.register('/sw.js').catch(() => {})
