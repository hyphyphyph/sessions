import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import './style.css'
import type { MachineView, Permission, Target, ThreadEvent, ThreadSummary } from '../protocol/index.ts'
import { ago, api, local, useHub, type State } from './api.ts'
import { canNotify, mod, notifying, Palette, setNotify, Shortcuts, useNotices, type Action } from './palette.tsx'
import { cap, Err, Icon, Sheet, UpdateNote } from './ui.tsx'
import { RunStatus, seenKey, Transcript } from './thread.tsx'
import { Composer, Queued, type ComposerHandle } from './composer.tsx'
import { DiffSheet, Enroll, Machines, MoveSheet, profileText } from './sheets.tsx'

const themes = ['system', 'light', 'dark'] as const
const applyTheme = (t: string) => { if (t && t !== 'system') document.documentElement.dataset.theme = t; else delete document.documentElement.dataset.theme }
applyTheme(local.get('theme'))
const pathId = () => location.pathname.match(/^\/s\/([0-9a-f-]{36})$/)?.[1] ?? null

function App() {
  const h = useHub(), s = h.state
  const [id, setId] = useState<string | null>(pathId), [fresh, setFresh] = useState(false), [sheet, setSheet] = useState<'' | 'machines' | 'enroll' | 'move' | 'diff' | 'thread' | 'user' | 'find' | 'keys'>(''), [drawer, setDrawer] = useState(false), [folded, setFolded] = useState(local.get('folded') === '1')
  const go = (n: string | null, replace = false) => { setId(n); setFresh(!n); setDrawer(false); history[replace ? 'replaceState' : 'pushState'](null, '', n ? '/s/' + n : '/'); if (n) local.set('last', n) }
  useEffect(() => { const f = () => { setId(pathId()); setFresh(!pathId()) }; addEventListener('popstate', f); return () => removeEventListener('popstate', f) }, [])
  // Returning users land in the conversation they had open, or the most recent one.
  useEffect(() => { if (s && !id && !fresh && s.threads.length) { const last = local.get('last'); go((s.threads.find((t) => t.id === last) ?? s.threads.find((t) => !t.archived) ?? s.threads[0]!).id, true) } }, [s, id, fresh])
  useEffect(() => { if (h.auth === 'in') h.view(id) }, [id, h.auth, h.view])
  const t = s?.threads.find((x) => x.id === id)
  const waiting = s?.threads.filter((x) => x.waiting).length ?? 0
  useEffect(() => { document.title = `${waiting ? `(${waiting}) ` : ''}${t ? t.title + ' · ' : ''}Sessions` }, [t?.title, waiting])
  useNotices(s?.threads)
  useEffect(() => { const f = (e: MessageEvent) => { const n = String(e.data?.open ?? '').match(/^\/s\/([0-9a-f-]{36})$/)?.[1]; if (n) go(n) }; navigator.serviceWorker?.addEventListener('message', f); return () => navigator.serviceWorker?.removeEventListener('message', f) }, [])
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if (document.querySelector('dialog[open]')) return
      if (e.key === 'Escape') setDrawer(false)
      if (e.altKey && (e.key === 'ArrowDown' || e.key === 'ArrowUp') && s) { const l = s.threads.filter((x) => !x.archived), i = l.findIndex((x) => x.id === id), n = l[i + (e.key === 'ArrowDown' ? 1 : -1)]; if (n) { e.preventDefault(); go(n.id) } }
      if ((e.metaKey || e.ctrlKey) && e.key === 'k') { e.preventDefault(); setSheet('find') }
      if (e.key === '?' && !(e.target as HTMLElement).closest('input,textarea,select')) { e.preventDefault(); setSheet('keys') }
    }
    addEventListener('keydown', k); return () => removeEventListener('keydown', k)
  }, [s, id])

  const comp = useRef<ComposerHandle>(null), reuse = useCallback((x: string) => comp.current?.insert(x, true), []), quote = useCallback((x: string) => comp.current?.insert(x), []), move = useCallback(() => setSheet('move'), []), diff = useCallback(() => setSheet('diff'), [])

  if (h.auth === 'loading') return <div className="app"><p className="center mut">Loading…</p></div>
  if (h.auth === 'unreachable') return <div className="app"><div className="center"><h2>The hub cannot be reached</h2><p className="mut">Check your connection. Work already running continues on its machine.</p><button className="primary" onClick={() => location.reload()}>Try again</button></div></div>
  if (h.auth === 'out' || !s) return <div className="app"><div className="center"><span className="mark" style={{ width: 42, height: 42 }}><Icon n="logo" /></span><h2>Sign in to Sessions</h2><p className="mut">{location.host}</p>{location.search.includes('error=signin') && <Err m="Sign-in did not complete. Try again." />}<a className="btn primary" href="/auth/login">Sign in with your organization</a></div></div>

  const usable = s.machines.filter((m) => m.granted && !m.revoked), lost = !!id && (h.removed === id || !t), m = t && s.machines.find((x) => x.id === t.target.machineId)
  const actions: Action[] = [
    { id: 'new', label: 'New session', icon: 'plus', run: () => go(null) },
    ...(t ? [{ id: 'move', label: 'Continue on another login or machine', icon: 'swap' as const, run: move }, { id: 'diff', label: 'Show changes', icon: 'diff' as const, run: diff }, { id: 'opts', label: 'Session options', icon: 'more' as const, run: () => setSheet('thread') }] : []),
    { id: 'machines', label: 'Machines', icon: 'host', run: () => setSheet('machines') }, { id: 'user', label: 'Settings', icon: 'tune', run: () => setSheet('user') }, { id: 'keys', label: 'Keyboard shortcuts', icon: 'cmd', run: () => setSheet('keys') },
  ]
  const menu = <button className="icon phone-only" aria-label="Open sessions" onClick={() => setDrawer(true)}><Icon n="menu" /></button>
  const unfold = <button className="icon unfold desk" aria-label="Show sidebar" onClick={() => { setFolded(false); local.set('folded', '') }}><Icon n="panel" /></button>
  return <div className={'app' + (drawer ? ' drawer' : '') + (folded ? ' folded' : '')}>
    {drawer && <div className="scrim" onClick={() => setDrawer(false)} />}
    <Sidebar s={s} id={id} go={go} open={(x) => { setDrawer(false); setSheet(x) }} many={usable.length > 1} fold={() => { setFolded(true); local.set('folded', '1') }} drawer={drawer} />
    <section className="main">
      {lost && !fresh ? <><header className="top row">{menu}{unfold}</header><div className="center"><h2>This session is not available</h2><p className="mut">It was removed, or you no longer have access to a machine it used.</p><button className="primary" onClick={() => go(s.threads[0]?.id ?? null)}>Return to sessions</button></div></>
        : t ? <>
          <header className="top row">{menu}{unfold}<div className="grow"><h1 className="clip" style={{ fontSize: 14 }}>{t.title}</h1><small className="clip" style={{ display: 'block' }}>{t.project}{t.branch ? ` · ${t.branch}` : ''} · {t.label.machine}</small></div>
            {t.label.simulated && <span className="tag warn-t">Simulated</span>}
            <button className="quiet" aria-label="Show changes" onClick={() => setSheet('diff')}><span className="phone-only"><Icon n="diff" /></span><span className="desk">Changes</span></button>
            <button className="quiet desk" onClick={() => setSheet('move')}>Continue on</button>
            <button className="icon" aria-label="Session options" onClick={() => setSheet('thread')}><Icon n="more" /></button></header>
          <Transcript key={t.id} t={t} log={h.log} online={!!m?.online && h.link === 'on'} onMove={move} onReuse={reuse} onQuote={quote} onDiff={diff} />
          <footer><UpdateNote m={m} /><RunStatus t={t} online={!!m?.online} linked={h.link === 'on'} lastSeen={m?.lastSeen ?? null} lastEvent={h.log.events.at(-1)?.at} /><Queued t={t} onEdit={reuse} />
            <ThreadComposer key={t.id + t.target.profileId + t.target.machineId} ref={comp} t={t} m={m} events={h.log.events} ready={h.link === 'on' && h.log.ready && !!m?.online} linked={h.link === 'on'} onMove={move} onDiff={diff} /></footer>
        </> : usable.length ? <NewSession s={s} ms={usable} linked={h.link === 'on'} head={<>{menu}{unfold}</>} onCreated={async (n) => { await h.refresh(); go(n) }} />
          : <><header className="top row">{menu}{unfold}<b>Sessions</b></header><div className="center"><h2>No machine assigned</h2>{s.me.isAdmin ? <><p className="mut">Connect a Linux machine to run Claude Code or Codex on it.</p><button className="primary" onClick={() => setSheet('enroll')}>Add machine</button></> : <p>Ask {s.contact} to give you access to a machine. It will appear here on its own.</p>}</div></>}
    </section>
    {sheet === 'machines' && <Machines s={s} onBack={() => setSheet('')} onAdd={() => setSheet('enroll')} />}
    {sheet === 'enroll' && <Enroll onClose={() => setSheet('machines')} />}
    {sheet === 'move' && t && <MoveSheet t={t} machines={s.machines} draft={local.get('draft:' + t.id)} onClose={() => setSheet('')} onDone={(sent) => { if (sent) local.set('draft:' + t.id, ''); setSheet('') }} />}
    {sheet === 'diff' && t && <DiffSheet t={t} onClose={() => setSheet('')} />}
    {sheet === 'thread' && t && <ThreadMenu t={t} onClose={() => setSheet('')} onMove={() => setSheet('move')} onDeleted={() => { setSheet(''); go(null, true) }} />}
    {sheet === 'user' && <UserMenu s={s} onClose={() => setSheet('')} signedOut={h.signedOut} onKeys={() => setSheet('keys')} />}
    {sheet === 'find' && <Palette s={s} actions={actions} go={go} onClose={() => setSheet('')} />}
    {sheet === 'keys' && <Shortcuts onClose={() => setSheet('')} />}
  </div>
}

function Sidebar({ s, id, go, open, fold, drawer, many }: { s: State; id: string | null; go: (id: string | null) => void; open: (x: 'machines' | 'user' | 'find') => void; fold: () => void; drawer: boolean; many: boolean }) {
  const [old, setOld] = useState(false), ref = useRef<HTMLElement>(null)
  useEffect(() => { if (drawer) ref.current?.querySelector('button')?.focus() }, [drawer])
  const groups = useMemo(() => {
    const out = new Map<string, ThreadSummary[]>()
    for (const t of s.threads) if (!t.archived) { const k = t.pinned ? 'Pinned' : t.project; out.set(k, [...(out.get(k) ?? []), t]) }
    const l = [...out].sort((a, b) => a[0] === 'Pinned' ? -1 : b[0] === 'Pinned' ? 1 : 0), gone = s.threads.filter((t) => t.archived)
    return old && gone.length ? [...l, ['Archived', gone] as [string, ThreadSummary[]]] : l
  }, [s, old])
  const machine = new Map(s.machines.map((m) => [m.id, m])), on = s.machines.filter((m) => m.online).length
  return <aside ref={ref} aria-label="Sessions">
    <div className="row brand">Sessions<button className="icon push desk" aria-label="Hide sidebar" title="Hide sidebar" onClick={fold}><Icon n="panel" /></button></div>
    <button className="item" onClick={() => go(null)}><Icon n="plus" />New session</button>
    <button className="item" onClick={() => open('find')}><Icon n="search" />Search<kbd className="meta desk">{mod}K</kbd></button>
    <nav className="list" aria-label="Session list">{groups.map(([g, l]) => <div key={g}><div className="label"><span className="clip">{g}</span></div>
      {l.map((t) => { const off = !machine.get(t.target.machineId)?.online, bad = ['failed', 'interrupted', 'rejected', 'quarantined'].includes(t.lastStatus ?? '') && !t.run
        const st = t.waiting ? 'Needs you' : t.run ? (off ? 'Offline' : 'Running') : bad ? 'Failed' : off ? 'Offline' : many ? t.label.machine : ago(t.updatedAt).replace(' ago', '').replace('just now', 'now')
        const unread = t.id !== id && t.seq > (Number(local.get(seenKey(t.id))) || 0) && !!local.get(seenKey(t.id)), dot = t.waiting ? 'wait' : t.run ? (off ? 'bad' : 'on pulse') : unread ? 'on' : ''
        return <button key={t.id} className={'item' + (unread ? ' unread' : '')} aria-current={t.id === id ? 'page' : undefined} onClick={() => go(t.id)} title={`${t.title}\n${t.label.machine} · ${ago(t.updatedAt)}`}>{dot && <span className={'dot ' + dot} />}<span className="clip">{t.title}{unread && <span className="sr"> (new activity)</span>}</span><span className={'meta clip' + (t.waiting ? ' warn-t' : bad ? ' del-t' : '')}>{st}</span></button> })}</div>)}
      {!groups.length && <p className="mut none">No sessions yet.</p>}
      {s.threads.some((t) => t.archived) && <button className="item mut" onClick={() => setOld(!old)}>{old ? 'Hide archived' : 'Show archived'}</button>}</nav>
    <button className="item" onClick={() => open('machines')}><Icon n="host" />Machines<span className="meta">{on} online</span></button>
    <button className="item" onClick={() => open('user')}><Icon n="agent" /><span className="clip">{s.me.name}</span></button>
  </aside>
}

function ThreadComposer({ ref, t, m, events, ready, linked, onMove, onDiff }: { ref: React.Ref<ComposerHandle>; t: ThreadSummary; m?: MachineView; events: ThreadEvent[]; ready: boolean; linked: boolean; onMove: () => void; onDiff: () => void }) {
  const p = m?.inventory?.profiles.find((x) => x.id === t.target.profileId), history = useMemo(() => events.flatMap((e) => e.body.type === 'user_message' && e.body.text ? [e.body.text] : []), [events])
  const commands = useMemo(() => [{ id: 'changes', label: 'Show changes', icon: 'diff' as const, run: onDiff }, { id: 'continue', label: 'Continue on…', hint: 'Another login or machine', icon: 'swap' as const, run: onMove }, { id: 'export', label: 'Export as Markdown', icon: 'down' as const, run: () => { location.href = `/api/threads/${t.id}/export` } }], [t.id, onMove, onDiff])
  return <Composer id={t.id} ref={ref} placeholder={`Message ${cap(t.label.adapter)}`} profile={p} initialModel={t.target.model} files={t.target} ready={ready} running={!!t.run} history={history} commands={commands} compact={t.label.adapter === 'claude' && !t.run && history.length > 0}
    blocked={p && p.status !== 'ready' && p.status !== 'checking' ? `${p.label} is not ready. ${p.fix ?? ''}` : ''} permission={t.permission} onPermission={(permission) => api('PUT', `/api/threads/${t.id}/permission`, { permission })} onSend={(b) => t.run ? api('PUT', `/api/threads/${t.id}/queue`, b) : api('POST', `/api/threads/${t.id}/messages`, b)}
    onStop={async () => { const r = await api('POST', `/api/threads/${t.id}/stop`, {}); if (!r.stopped) throw new Error('The machine is offline. The stop request will be delivered when it returns.') }}
    target={<button className="target" onClick={onMove} title={t.path} aria-label={`Destination: ${cap(t.label.adapter)}, ${t.label.profile}, ${t.label.machine}. Change`}><span className={'dot ' + (!linked ? '' : m?.online ? 'on' : 'bad')} /><span className="clip">{cap(t.label.adapter)} · {t.label.profile} · {t.label.machine}</span><Icon n="chevd" /></button>} />
}

function NewSession({ s, ms, linked, head, onCreated }: { s: State; ms: MachineView[]; linked: boolean; head: React.ReactNode; onCreated: (id: string) => Promise<void> }) {
  const last = (k: string): Partial<Target> => { try { return JSON.parse(local.get('target:' + k) || '{}') } catch { return {} } }
  const [mid, setMid] = useState(() => { const l = last('any').machineId; return ms.find((m) => m.id === l && m.online)?.id ?? ms.find((m) => m.online)?.id ?? ms[0]!.id })
  const m = ms.find((x) => x.id === mid) ?? ms[0]!, cs = m.inventory?.checkouts ?? [], ps = m.inventory?.profiles ?? []
  const [cid, setCid] = useState(last('any').checkoutId ?? ''), c = cs.find((x) => x.id === cid) ?? cs[0]
  const [pid, setPid] = useState(''), remembered = last(c?.projectId ?? ''), p = ps.find((x) => x.id === pid) ?? ps.find((x) => x.id === remembered.profileId && x.status === 'ready') ?? ps.find((x) => x.status === 'ready') ?? ps[0]
  const ready = linked && m.online && !!c && p?.status === 'ready'
  // Never remembered, and dropped when another machine or login is chosen.
  const at = m.id + ':' + p?.id, [chosen, setChosen] = useState<{ at: string; permission: Permission } | null>(null), permission = chosen?.at === at ? chosen.permission : null
  return <><header className="top row">{head}<h1 style={{ fontSize: 14 }}>New session</h1></header><div className="scroll"><div className="content stack" style={{ maxWidth: 760 }}>
    <UpdateNote m={m} />
    <label className="f">Machine<select value={m.id} onChange={(e) => { setMid(e.target.value); setPid('') }}>{ms.map((x) => <option key={x.id} value={x.id}>{x.name}{x.online ? '' : ' · offline'}</option>)}</select></label>
    <label className="f">Project<select value={c?.id ?? ''} onChange={(e) => { setCid(e.target.value) }}>{cs.map((x) => <option key={x.id} value={x.id}>{x.project}{x.branch ? ` · ${x.branch}` : ''}{x.worktree ? ' · worktree' : ''} · {x.path}</option>)}</select></label>
    <label className="f">Login<select value={p?.id ?? ''} onChange={(e) => { setPid(e.target.value) }}>{ps.map((x) => <option key={x.id} value={x.id}>{profileText(x)}</option>)}</select></label>
    <Composer key={(c?.projectId ?? '') + (p?.id ?? '')} id="new" rows={3} placeholder="What should be done?" profile={p} initialModel={remembered.model} files={c ? { machineId: m.id, checkoutId: c.id } : null} ready={ready} target={<small className="path" title={c?.path}><bdi>{c ? `${m.name}:${c.path}` : ''}</bdi></small>}
      permission={permission} onPermission={(permission) => setChosen({ at, permission })} onSend={async (b) => { const target: Target = { machineId: m.id, checkoutId: c!.id, profileId: p!.id, model: b.model }; const r = await api('POST', '/api/threads', { ...b, target, permission }); local.set('target:any', JSON.stringify(target)); local.set('target:' + c!.projectId, JSON.stringify(target)); void onCreated(r.id) }} />
    <Err m={!m.online ? `${m.name} is offline.` : !cs.length ? `No project is registered on ${m.name}. There, run: sessions project add <path>` : !ps.length ? `No login is configured on ${m.name}. There, run: sessions profile add <id> --adapter claude` : p?.fix ?? ''} />
  </div></div></>
}

function ThreadMenu({ t, onClose, onMove, onDeleted }: { t: ThreadSummary; onClose: () => void; onMove: () => void; onDeleted: () => void }) {
  const [title, setTitle] = useState(t.title), [err, setErr] = useState(''), [sure, setSure] = useState(false)
  const patch = (b: object) => api('PATCH', `/api/threads/${t.id}`, b).then(onClose, (e) => setErr(e.message))
  const facts = [['Machine', t.label.machine], ['Folder', t.path], ['Branch', t.branch], ['Login', `${cap(t.label.adapter)} · ${t.label.profile}`], ['Last activity', new Date(t.updatedAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })]].filter((x): x is [string, string] => !!x[1])
  return <Sheet title="Session" onClose={onClose}><form className="row" onSubmit={(e) => { e.preventDefault(); void patch({ title }) }}><input type="text" aria-label="Title" maxLength={120} value={title} onChange={(e) => setTitle(e.target.value)} /><button className="line" disabled={!title.trim() || title === t.title}>Rename</button></form>
    <dl className="facts">{facts.map(([k, v]) => <div key={k}><dt>{k}</dt><dd title={v}>{v}</dd></div>)}</dl><Err m={err} />
    {sure ? <div className="stack"><p>Delete this session for good? Its messages and images are removed from the hub. Files on {t.label.machine} are not touched.</p><div className="actions"><button className="line" autoFocus onClick={() => setSure(false)}>Keep</button><button className="line danger" onClick={() => api('DELETE', `/api/threads/${t.id}`).then(onDeleted, (e) => { setErr(e.message); setSure(false) })}>Delete session</button></div></div>
      : <div className="menu"><button onClick={onMove}><Icon n="swap" />Continue on…</button><button onClick={() => patch({ pinned: !t.pinned })}><Icon n="pin" />{t.pinned ? 'Unpin' : 'Pin'}</button><button onClick={() => patch({ archived: !t.archived })}><Icon n="folder" />{t.archived ? 'Unarchive' : 'Archive'}</button><a className="btn" href={`/api/threads/${t.id}/export`} download><Icon n="down" />Export as Markdown</a><button className="danger" disabled={!!t.run} title={t.run ? 'Stop the turn first' : undefined} onClick={() => { setErr(''); setSure(true) }}><Icon n="trash" />Delete…</button></div>}</Sheet>
}
function UserMenu({ s, onClose, signedOut, onKeys }: { s: State; onClose: () => void; signedOut: () => void; onKeys: () => void }) {
  const [th, setTh] = useState(local.get('theme') || 'system'), [note, setNote] = useState(notifying), [no, setNo] = useState(false)
  return <Sheet title="Settings" onClose={onClose}><p className="mut">{[s.me.name, s.me.email, s.me.isAdmin ? 'Administrator' : 'Operator'].filter(Boolean).join(' · ')}</p>
    <label className="f">Theme<select value={th} onChange={(e) => { setTh(e.target.value); local.set('theme', e.target.value); applyTheme(e.target.value) }}>{themes.map((x) => <option key={x} value={x}>{cap(x)}</option>)}</select></label>
    {canNotify && <div><label className="chk"><input type="checkbox" checked={note} onChange={(e) => { const on = e.target.checked; setNote(on); void setNotify(on).then((r) => { setNote(r); setNo(on && !r) }) }} />Notify me when a session needs me or finishes</label><small>In this browser, while Sessions is open in a background tab.</small>{no && <Err m="This browser blocked notifications. Allow them in its site settings." />}</div>}
    <div className="menu desk"><button onClick={onKeys}><Icon n="cmd" />Keyboard shortcuts</button></div>
    <small>This hub stores your conversations and its operator can read them. Provider logins never leave your machines.</small>
    <div className="actions"><button className="line" onClick={() => api('POST', '/auth/logout', {}).then((r) => { signedOut(); location.href = r.url })}>Sign out</button></div></Sheet>
}

createRoot(document.getElementById('root')!).render(<App />)
if ('serviceWorker' in navigator && import.meta.env.PROD) navigator.serviceWorker.register('/sw.js').catch(() => {})
