import { useEffect, useMemo, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import './style.css'
import type { MachineView, Target, ThreadSummary } from '../protocol/index.ts'
import { actionId, api, local, useHub, type State } from './api.ts'
import { cap, Err, Icon, Sheet } from './ui.tsx'
import { RunStatus, Transcript } from './thread.tsx'
import { DiffSheet, Enroll, Machines, MoveSheet, profileText } from './sheets.tsx'

const themes = ['system', 'light', 'dark'] as const
const applyTheme = (t: string) => { if (t && t !== 'system') document.documentElement.dataset.theme = t; else delete document.documentElement.dataset.theme }
applyTheme(local.get('theme'))
const pathId = () => location.pathname.match(/^\/s\/([0-9a-f-]{36})$/)?.[1] ?? null

function App() {
  const h = useHub(), s = h.state
  const [id, setId] = useState<string | null>(pathId), [fresh, setFresh] = useState(false), [sheet, setSheet] = useState<'' | 'machines' | 'enroll' | 'move' | 'diff' | 'thread' | 'user'>(''), [drawer, setDrawer] = useState(false), [folded, setFolded] = useState(local.get('folded') === '1')
  const go = (n: string | null, replace = false) => { setId(n); setFresh(!n); setDrawer(false); history[replace ? 'replaceState' : 'pushState'](null, '', n ? '/s/' + n : '/'); if (n) local.set('last', n) }
  useEffect(() => { const f = () => { setId(pathId()); setFresh(!pathId()) }; addEventListener('popstate', f); return () => removeEventListener('popstate', f) }, [])
  // Returning users land in the conversation they had open, or the most recent one.
  useEffect(() => { if (s && !id && !fresh && s.threads.length) { const last = local.get('last'); go((s.threads.find((t) => t.id === last) ?? s.threads.find((t) => !t.archived) ?? s.threads[0]!).id, true) } }, [s, id, fresh])
  useEffect(() => { if (h.auth === 'in') h.view(id) }, [id, h.auth, h.view])
  const t = s?.threads.find((x) => x.id === id)
  useEffect(() => { document.title = t ? `${t.waiting ? '● ' : ''}${t.title} · Sessions` : 'Sessions' }, [t])
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if (document.querySelector('dialog[open]')) return
      if (e.key === 'Escape') setDrawer(false)
      if (e.altKey && (e.key === 'ArrowDown' || e.key === 'ArrowUp') && s) { const l = s.threads.filter((x) => !x.archived), i = l.findIndex((x) => x.id === id), n = l[i + (e.key === 'ArrowDown' ? 1 : -1)]; if (n) { e.preventDefault(); go(n.id) } }
      if ((e.metaKey || e.ctrlKey) && e.key === 'k') { e.preventDefault(); setFolded(false); setTimeout(() => document.querySelector<HTMLInputElement>('.search')?.focus()) }
    }
    addEventListener('keydown', k); return () => removeEventListener('keydown', k)
  }, [s, id])

  if (h.auth === 'loading') return <div className="app"><p className="center mut">Loading…</p></div>
  if (h.auth === 'unreachable') return <div className="app"><div className="center"><h2>The hub cannot be reached</h2><p className="mut">Check your connection. Work already running continues on its machine.</p><button className="primary" onClick={() => location.reload()}>Try again</button></div></div>
  if (h.auth === 'out' || !s) return <div className="app"><div className="center"><span className="mark" style={{ width: 42, height: 42 }}><Icon n="logo" /></span><h2>Sign in to Sessions</h2><p className="mut">{location.host}</p>{location.search.includes('error=signin') && <Err m="Sign-in did not complete. Try again." />}<a className="btn primary" href="/auth/login">Sign in with your organization</a></div></div>

  const usable = s.machines.filter((m) => m.granted && !m.revoked), lost = !!id && (h.removed === id || !t), m = t && s.machines.find((x) => x.id === t.target.machineId)
  const menu = <button className="icon phone-only" aria-label="Open sessions" onClick={() => setDrawer(true)}><Icon n="menu" /></button>
  const unfold = <button className="icon unfold desk" aria-label="Show sidebar" onClick={() => { setFolded(false); local.set('folded', '') }}><Icon n="panel" /></button>
  return <div className={'app' + (drawer ? ' drawer' : '') + (folded ? ' folded' : '')}>
    {drawer && <div className="scrim" onClick={() => setDrawer(false)} />}
    <Sidebar s={s} id={id} go={go} open={(x) => { setDrawer(false); setSheet(x) }} fold={() => { setFolded(true); local.set('folded', '1') }} drawer={drawer} />
    <section className="main">
      {lost && !fresh ? <><header className="top row">{menu}{unfold}</header><div className="center"><h2>This session is not available</h2><p className="mut">It was removed, or you no longer have access to a machine it used.</p><button className="primary" onClick={() => go(s.threads[0]?.id ?? null)}>Return to sessions</button></div></>
        : t ? <>
          <header className="top row">{menu}{unfold}<div className="grow"><h1 className="clip" style={{ fontSize: 14 }}>{t.title}</h1><small className="clip" style={{ display: 'block' }}>{t.project}{t.branch ? ` · ${t.branch}` : ''} · {t.label.machine}</small></div>
            {t.label.simulated && <span className="tag warn-t">Simulated</span>}
            <button className="desk" onClick={() => setSheet('machines')}><span className={'dot ' + (m?.online ? 'on' : 'bad')} />{t.label.machine}</button>
            <button aria-label="Show changes" onClick={() => setSheet('diff')}><Icon n="diff" /><span className="desk">Changes</span></button>
            <button className="line desk" onClick={() => setSheet('move')}><Icon n="swap" />Continue on</button>
            <button className="icon" aria-label="Session options" onClick={() => setSheet('thread')}><Icon n="more" /></button></header>
          <Transcript key={t.id} t={t} log={h.log} online={!!m?.online && h.link === 'on'} onMove={() => setSheet('move')} />
          <footer><RunStatus t={t} online={!!m?.online} linked={h.link === 'on'} lastSeen={m?.lastSeen ?? null} lastEvent={h.log.events.at(-1)?.at} /><Composer key={t.id + t.target.profileId + t.target.machineId} t={t} m={m} ready={h.link === 'on' && h.log.ready && !!m?.online} onMove={() => setSheet('move')} /></footer>
        </> : usable.length ? <NewSession s={s} ms={usable} linked={h.link === 'on'} head={<>{menu}{unfold}</>} onCreated={async (n) => { await h.refresh(); go(n) }} />
          : <><header className="top row">{menu}{unfold}<b>Sessions</b></header><div className="center"><h2>No machine assigned</h2>{s.me.isAdmin ? <><p className="mut">Connect a Linux machine to run Claude Code or Codex on it.</p><button className="primary" onClick={() => setSheet('enroll')}>Add machine</button></> : <p>Ask {s.contact} to give you access to a machine. It will appear here on its own.</p>}</div></>}
    </section>
    {sheet === 'machines' && <Machines s={s} onBack={() => setSheet('')} onAdd={() => setSheet('enroll')} />}
    {sheet === 'enroll' && <Enroll onClose={() => setSheet('machines')} />}
    {sheet === 'move' && t && <MoveSheet t={t} machines={s.machines} draft={local.get('draft:' + t.id)} onClose={() => setSheet('')} onDone={(sent) => { if (sent) local.set('draft:' + t.id, ''); setSheet('') }} />}
    {sheet === 'diff' && t && <DiffSheet t={t} onClose={() => setSheet('')} />}
    {sheet === 'thread' && t && <ThreadMenu t={t} onClose={() => setSheet('')} onMove={() => setSheet('move')} />}
    {sheet === 'user' && <UserMenu s={s} onClose={() => setSheet('')} signedOut={h.signedOut} />}
  </div>
}

function Sidebar({ s, id, go, open, fold, drawer }: { s: State; id: string | null; go: (id: string | null) => void; open: (x: 'machines' | 'user') => void; fold: () => void; drawer: boolean }) {
  const [q, setQ] = useState(''), [hits, setHits] = useState<ThreadSummary[] | null>(null), [old, setOld] = useState(false), ref = useRef<HTMLElement>(null)
  useEffect(() => { if (drawer) ref.current?.querySelector('button')?.focus() }, [drawer])
  useEffect(() => { if (!q.trim()) return setHits(null); const x = setTimeout(() => api('GET', '/api/state?q=' + encodeURIComponent(q.trim())).then((r) => setHits(r.threads), () => {}), 200); return () => clearTimeout(x) }, [q, s])
  const groups = useMemo(() => {
    const l = hits ?? s.threads.filter((t) => old || !t.archived), out = new Map<string, ThreadSummary[]>()
    for (const t of l) { const k = t.pinned && !hits ? 'Pinned' : t.project; out.set(k, [...(out.get(k) ?? []), t]) }
    return [...out].sort((a, b) => a[0] === 'Pinned' ? -1 : b[0] === 'Pinned' ? 1 : 0)
  }, [hits, s, old])
  const machine = new Map(s.machines.map((m) => [m.id, m])), on = s.machines.filter((m) => m.online).length
  return <aside ref={ref} aria-label="Sessions">
    <div className="row brand"><span className="mark"><Icon n="logo" /></span>Sessions<button className="icon push desk" aria-label="Hide sidebar" onClick={fold}><Icon n="panel" /></button></div>
    <button className="line" onClick={() => go(null)}><Icon n="plus" />New session</button>
    <input className="search" type="search" placeholder="Search" aria-label="Search sessions" value={q} onChange={(e) => setQ(e.target.value)} />
    <nav className="list" aria-label="Session list">{groups.map(([g, l]) => <div key={g}><div className="label"><Icon n={g === 'Pinned' ? 'pin' : 'folder'} /><span className="clip">{g}</span></div>
      {l.map((t) => { const off = !machine.get(t.target.machineId)?.online, st = t.waiting ? 'Needs approval' : t.run ? (off ? 'Offline' : 'Running') : off ? 'Offline' : t.label.machine
        return <button key={t.id} className="item" aria-current={t.id === id ? 'page' : undefined} onClick={() => go(t.id)} title={`${t.title} · ${t.label.machine}`}>{t.waiting ? <span className="warn-t"><Icon n="hand" /></span> : <span className={'dot ' + (t.run ? (off ? 'bad' : 'on pulse') : ['failed', 'interrupted', 'rejected', 'quarantined'].includes(t.lastStatus ?? '') ? 'bad' : '')} />}<span className="clip">{t.title}</span><span className={'meta clip' + (t.waiting ? ' warn-t' : '')}>{st}</span></button> })}</div>)}
      {!groups.length && <p className="mut pad">{hits ? 'No matches.' : 'No sessions yet.'}</p>}
      {!hits && s.threads.some((t) => t.archived) && <button className="item mut" onClick={() => setOld(!old)}>{old ? 'Hide archived' : 'Show archived'}</button>}</nav>
    <button className="item" onClick={() => open('machines')}><Icon n="host" />Machines<span className="meta">{on} online</span></button>
    <button className="item" onClick={() => open('user')}><span className="tag">{s.me.name.split(/\s+/).map((w) => w[0]).slice(0, 2).join('').toUpperCase()}</span><span className="clip">{s.me.name}</span></button>
  </aside>
}

const enter = (e: React.KeyboardEvent, f: () => void) => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && matchMedia('(pointer:fine)').matches) { e.preventDefault(); f() } }

function Composer({ t, m, ready, onMove }: { t: ThreadSummary; m?: MachineView; ready: boolean; onMove: () => void }) {
  const key = 'draft:' + t.id, [text, setText] = useState(() => local.get(key)), [model, setModel] = useState(t.target.model ?? ''), [busy, setBusy] = useState(false), [err, setErr] = useState(''), act = useRef('')
  const p = m?.inventory?.profiles.find((x) => x.id === t.target.profileId), blocked = p && p.status !== 'ready' && p.status !== 'checking' ? `${p.label} is not ready. ${p.fix ?? ''}` : ''
  const edit = (v: string) => { setText(v); local.set(key, v); act.current = '' }
  const send = async () => {
    if (!text.trim() || busy || !ready || t.run) return
    setBusy(true); setErr('')
    act.current ||= actionId() // the same id is reused if this exact message is retried
    try { await api('POST', `/api/threads/${t.id}/messages`, { text, model: model || null, actionId: act.current }); edit('') } catch (e: any) { setErr(e.message) } finally { setBusy(false) }
  }
  const stop = async () => { setBusy(true); setErr(''); try { const r = await api('POST', `/api/threads/${t.id}/stop`, {}); if (!r.stopped) setErr('The machine is offline. The stop request will be delivered when it returns.') } catch (e: any) { setErr(e.message) } finally { setBusy(false) } }
  return <div className="composer"><textarea rows={1} aria-label="Message" placeholder={`Message ${cap(t.label.adapter)}…`} value={text} onChange={(e) => edit(e.target.value)} onKeyDown={(e) => enter(e, send)} />
    <Err m={err || blocked} />
    <div className="row controls" style={{ gap: 4 }}><button className="target" onClick={onMove} aria-label={`Destination: ${cap(t.label.adapter)}, ${t.label.profile}, ${t.label.machine}. Change`} style={{ minWidth: 0 }}><span className="clip">{cap(t.label.adapter)} · {t.label.profile} · {t.label.machine}</span><span aria-hidden>⌄</span></button>
      <select aria-label="Model" value={model} onChange={(e) => setModel(e.target.value)}><option value="">Default model</option>{p?.models.map((x) => <option key={x}>{x}</option>)}</select>
      {t.run ? <button className="line push" onClick={stop} disabled={busy}><Icon n="stop" />Stop</button> : <button className="primary push" onClick={send} disabled={busy || !ready || !text.trim() || !!blocked}><Icon n="arrow" />Send</button>}</div>
  </div>
}

function NewSession({ s, ms, linked, head, onCreated }: { s: State; ms: MachineView[]; linked: boolean; head: React.ReactNode; onCreated: (id: string) => Promise<void> }) {
  const last = (k: string): Partial<Target> => { try { return JSON.parse(local.get('target:' + k) || '{}') } catch { return {} } }
  const [mid, setMid] = useState(() => { const l = last('any').machineId; return ms.find((m) => m.id === l && m.online)?.id ?? ms.find((m) => m.online)?.id ?? ms[0]!.id })
  const m = ms.find((x) => x.id === mid) ?? ms[0]!, cs = m.inventory?.checkouts ?? [], ps = m.inventory?.profiles ?? []
  const [cid, setCid] = useState(last('any').checkoutId ?? ''), c = cs.find((x) => x.id === cid) ?? cs[0]
  const [pid, setPid] = useState(''), remembered = last(c?.projectId ?? ''), p = ps.find((x) => x.id === pid) ?? ps.find((x) => x.id === remembered.profileId && x.status === 'ready') ?? ps.find((x) => x.status === 'ready') ?? ps[0]
  const [model, setModel] = useState<string | null>(null), chosen = model ?? (p?.models.includes(remembered.model ?? '') ? remembered.model! : '')
  const [text, setText] = useState(() => local.get('draft:new')), [busy, setBusy] = useState(false), [err, setErr] = useState(''), act = useRef('')
  const ready = linked && m.online && !!c && p?.status === 'ready', edit = (v: string) => { setText(v); local.set('draft:new', v); act.current = '' }
  const send = async () => {
    if (!ready || busy || !text.trim()) return
    setBusy(true); setErr(''); act.current ||= actionId()
    const target: Target = { machineId: m.id, checkoutId: c!.id, profileId: p!.id, model: chosen || null }
    try { const r = await api('POST', '/api/threads', { target, text, actionId: act.current }); local.set('target:any', JSON.stringify(target)); local.set('target:' + c!.projectId, JSON.stringify(target)); edit(''); await onCreated(r.id) } catch (e: any) { setErr(e.message); setBusy(false) }
  }
  return <><header className="top row">{head}<h1 style={{ fontSize: 14 }}>New session</h1></header><div className="scroll"><div className="content stack" style={{ maxWidth: 620 }}>
    <label className="f">Machine<select value={m.id} onChange={(e) => { setMid(e.target.value); setPid(''); setModel(null) }}>{ms.map((x) => <option key={x.id} value={x.id}>{x.name}{x.online ? '' : ' · offline'}</option>)}</select></label>
    <label className="f">Project<select value={c?.id ?? ''} onChange={(e) => { setCid(e.target.value); setModel(null) }}>{cs.map((x) => <option key={x.id} value={x.id}>{x.project}{x.branch ? ` · ${x.branch}` : ''}{x.worktree ? ' · worktree' : ''} · {x.path}</option>)}</select></label>
    <label className="f">Login<select value={p?.id ?? ''} onChange={(e) => { setPid(e.target.value); setModel(null) }}>{ps.map((x) => <option key={x.id} value={x.id}>{profileText(x)}</option>)}</select></label>
    <label className="f">Model<select value={chosen} onChange={(e) => setModel(e.target.value)}><option value="">Default</option>{p?.models.map((x) => <option key={x}>{x}</option>)}</select></label>
    <div className="composer"><textarea rows={3} autoFocus={matchMedia('(pointer:fine)').matches} aria-label="Message" placeholder="What should be done?" value={text} onChange={(e) => edit(e.target.value)} onKeyDown={(e) => enter(e, send)} />
      <div className="row"><small className="clip">{c ? `${m.name}:${c.path}` : ''}</small><button className="primary push" disabled={!ready || busy || !text.trim()} onClick={send}><Icon n="arrow" />{busy ? 'Starting…' : 'Send'}</button></div></div>
    <Err m={err || (!m.online ? `${m.name} is offline.` : !cs.length ? `No project is registered on ${m.name}. There, run: sessions project add <path>` : !ps.length ? `No login is configured on ${m.name}. There, run: sessions profile add <id> --adapter claude` : p?.fix ?? '')} />
  </div></div></>
}

function ThreadMenu({ t, onClose, onMove }: { t: ThreadSummary; onClose: () => void; onMove: () => void }) {
  const [title, setTitle] = useState(t.title), [err, setErr] = useState('')
  const patch = (b: object) => api('PATCH', `/api/threads/${t.id}`, b).then(onClose, (e) => setErr(e.message))
  return <Sheet title="Session options" onClose={onClose}><form className="row" onSubmit={(e) => { e.preventDefault(); void patch({ title }) }}><input type="text" aria-label="Title" maxLength={120} value={title} onChange={(e) => setTitle(e.target.value)} /><button className="line">Rename</button></form><Err m={err} />
    <div className="menu"><button onClick={onMove}><Icon n="swap" />Continue on…</button><button onClick={() => patch({ pinned: !t.pinned })}><Icon n="pin" />{t.pinned ? 'Unpin' : 'Pin'}</button><button onClick={() => patch({ archived: !t.archived })}><Icon n="folder" />{t.archived ? 'Unarchive' : 'Archive'}</button><a className="btn" href={`/api/threads/${t.id}/export`} download><Icon n="down" />Export as Markdown</a></div></Sheet>
}
function UserMenu({ s, onClose, signedOut }: { s: State; onClose: () => void; signedOut: () => void }) {
  const [th, setTh] = useState(local.get('theme') || 'system')
  return <Sheet title={s.me.name} onClose={onClose}><p className="mut">{s.me.email} · {s.me.isAdmin ? 'Administrator' : 'Operator'}</p>
    <label className="f">Theme<select value={th} onChange={(e) => { setTh(e.target.value); local.set('theme', e.target.value); applyTheme(e.target.value) }}>{themes.map((x) => <option key={x} value={x}>{cap(x)}</option>)}</select></label>
    <small>This hub stores your conversations and its operator can read them. Provider logins never leave your machines.</small>
    <div className="actions"><button className="line" onClick={() => api('POST', '/auth/logout', {}).then((r) => { signedOut(); location.href = r.url })}>Sign out</button></div></Sheet>
}

createRoot(document.getElementById('root')!).render(<App />)
if ('serviceWorker' in navigator && import.meta.env.PROD) navigator.serviceWorker.register('/sw.js').catch(() => {})
