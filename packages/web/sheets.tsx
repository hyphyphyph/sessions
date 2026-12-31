import { useEffect, useState } from 'react'
import type { HandoffPreview, MachineView, ThreadSummary } from '../protocol/index.ts'
import { actionId, ago, api, type State } from './api.ts'
import { cap, Copy, Diff, Err, Icon, Sheet, UpdateNote } from './ui.tsx'

const size = (n: number) => n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`
export const profileText = (p: { adapter: string; label: string; simulated: boolean; status: string }) => `${cap(p.adapter)} · ${p.label}${p.simulated ? ' (simulated)' : ''}${p.status === 'ready' ? '' : ' · ' + ({ signed_out: 'signed out', missing_cli: 'CLI missing', checking: 'checking', error: 'problem' } as any)[p.status]}`

/** Prefers a different ready login on the same machine: the common case is one selection plus confirmation. */
function suggest(t: ThreadSummary, ms: MachineView[]) {
  const here = ms.find((m) => m.id === t.target.machineId), alt = here?.online ? here.inventory?.profiles.filter((p) => p.id !== t.target.profileId && p.status === 'ready') : undefined
  const p = alt?.find((p) => p.adapter === t.label.adapter) ?? alt?.[0]
  if (p) return { m: here!.id, p: p.id }
  for (const m of ms) if (m.online && m.id !== here?.id) { const q = m.inventory?.profiles.find((p) => p.status === 'ready'); if (q) return { m: m.id, p: q.id } }
  return { m: here?.id ?? ms[0]?.id ?? '', p: t.target.profileId }
}

export function MoveSheet({ t, machines, draft, onClose, onDone }: { t: ThreadSummary; machines: MachineView[]; draft: string; onClose: () => void; onDone: (sent: boolean) => void }) {
  const usable = machines.filter((m) => m.granted && !m.revoked), [sel, setSel] = useState(() => suggest(t, usable)), [model, setModel] = useState('')
  const [pv, setPv] = useState<HandoffPreview | null>(null), [ctx, setCtx] = useState(''), [files, setFiles] = useState<string[]>([]), [text, setText] = useState(draft || 'Continue from the current state. Verify what is still unverified, then finish the task.')
  const [err, setErr] = useState(''), [busy, setBusy] = useState(false), [act] = useState(actionId), [nonce, setNonce] = useState(0), [stopping, setStopping] = useState(false)
  const m = usable.find((x) => x.id === sel.m), p = m?.inventory?.profiles.find((x) => x.id === sel.p), running = !!t.run
  const same = sel.m === t.target.machineId && sel.p === t.target.profileId
  useEffect(() => {
    if (running || !sel.p || same) return setPv(null)
    let live = true; setPv(null); setErr('')
    api<HandoffPreview>('POST', `/api/threads/${t.id}/handoffs`, { machineId: sel.m, profileId: sel.p, model: model || null }).then((r) => { if (!live) return; setPv(r); setCtx(r.context); setFiles([]) }, (e) => { if (live) setErr(e.message) })
    return () => { live = false }
  }, [sel.m, sel.p, model, running, nonce, t.id, same])
  const close = () => { if (pv) api('POST', `/api/handoffs/${pv.id}/cancel`, {}).catch(() => {}); onClose() }
  const commit = async () => {
    setBusy(true); setErr('')
    try { await api('POST', `/api/handoffs/${pv!.id}/commit`, { confirm: true, context: ctx, untracked: files, text, actionId: act }); onDone(!!text.trim()) } catch (e: any) { setErr(e.message); setBusy(false) }
  }
  const insp = pv?.inspection
  return <Sheet title="Continue on" onClose={close}>
    {running ? <div className="stack"><p>A turn is still running on {t.label.machine}. Files move only when it has stopped.</p>
      <div className="actions"><button className="line" onClick={close}>Wait for turn</button><button className="primary" disabled={stopping} onClick={() => { setStopping(true); api('POST', `/api/threads/${t.id}/stop`, {}).then((r) => { if (!r.stopped) { setErr('The machine is offline, so the turn cannot be confirmed as stopped.'); setStopping(false) } }, (e) => { setErr(e.message); setStopping(false) }) }}>{stopping ? 'Waiting for it to stop…' : 'Stop and continue'}</button></div><Err m={err} /></div> : <>
      <div className="stack">
        <label className="f">Machine<select value={sel.m} disabled={busy} onChange={(e) => { const n = usable.find((x) => x.id === e.target.value); setModel(''); setSel({ m: e.target.value, p: n?.inventory?.profiles.find((x) => x.status === 'ready' && x.adapter === t.label.adapter)?.id ?? n?.inventory?.profiles[0]?.id ?? '' }) }}>{usable.map((x) => <option key={x.id} value={x.id}>{x.name}{x.id === t.target.machineId ? ' (current)' : ''}{x.online ? '' : ' · offline'}</option>)}</select></label>
        <label className="f">Login<select value={sel.p} disabled={busy} onChange={(e) => { setModel(''); setSel({ ...sel, p: e.target.value }) }}>{m?.inventory?.profiles.map((x) => <option key={x.id} value={x.id}>{profileText(x)}{sel.m === t.target.machineId && x.id === t.target.profileId ? ' · current' : ''}</option>)}</select></label>
        <label className="f">Model<select value={model} disabled={busy} onChange={(e) => setModel(e.target.value)}><option value="">Default</option>{p?.models.map((x) => <option key={x}>{x}</option>)}</select></label>
      </div>
      {same && <p className="mut">This is the current destination. Choose another login or machine.</p>}
      {!same && !pv && !err && <p className="mut" role="status">Checking files and destination…</p>}
      {pv && <>
        <div className="box pad stack" style={{ margin: 0 }}>
          {pv.blockers.length ? pv.blockers.map((b) => <div key={b} className="row err" style={{ alignItems: 'start' }}><Icon n="hand" /><span>{b}</span></div>)
            : <div className="row ok"><Icon n="check" /><b>{pv.sameHost ? 'Keeps the current checkout' : `Matching base ${insp?.head?.slice(0, 8)}, new worktree`}</b></div>}
          {pv.sameHost ? <small className="path" title={pv.destination}><bdi>{pv.destination}</bdi></small> : insp && <>
            <small>{insp.files.length} changed file{insp.files.length === 1 ? '' : 's'}, {size(insp.patchBytes)}. Staged and unstaged state is preserved. Ignored files and credentials stay behind.</small>
            {insp.files.map((f, i) => <div key={i} className="row mono"><span className="path" title={f.path}><bdi>{f.path}</bdi></span><span className="amt">{f.staged ? 'staged ' : ''}<span className="add-t">+{f.additions ?? 'bin'}</span> <span className="del-t">−{f.deletions ?? 'bin'}</span></span></div>)}
            {insp.untracked.length > 0 && <div><small>Untracked files. Select the ones to include:</small>{insp.untracked.map((u) => <label key={u.path} className="chk"><input type="checkbox" disabled={!!u.blocked || busy} checked={files.includes(u.path)} onChange={(e) => setFiles(e.target.checked ? [...files, u.path] : files.filter((x) => x !== u.path))} /><span className="path mono" title={u.path}><bdi>{u.path}</bdi></span><small className="amt">{u.blocked ? `stays: ${u.blocked}` : size(u.size)}</small></label>)}</div>}
          </>}
        </div>
        {pv.crosses.length > 0 && <div className="notice warn" style={{ margin: 0 }}><Icon n="hand" /><div>{pv.crosses.map((c) => <div key={c}>{cap(c)}.</div>)}</div></div>}
        {pv.mode === 'native' ? <p>Resumes the exact native session.</p> : <details className="box" style={{ margin: 0 }}><summary>Review and edit context <small className="amt">{ctx.length.toLocaleString()} characters</small></summary><div className="pad stack"><textarea className="edit" aria-label="Context to send" value={ctx} maxLength={24000} disabled={busy} onChange={(e) => setCtx(e.target.value)} /><small>Left out: {pv.omitted.join('. ')}.</small></div></details>}
        <label className="f">Next instruction<textarea className="edit" style={{ minHeight: 70, fontFamily: 'inherit' }} value={text} disabled={busy} onChange={(e) => setText(e.target.value)} /></label>
      </>}
      <Err m={err} />
      <div className="actions"><button className="line" onClick={close}>Cancel</button>{err || pv?.blockers.length ? <button className="line" disabled={busy} onClick={() => setNonce(nonce + 1)}>Check again</button> : null}<button className="primary" disabled={!pv || !!pv.blockers.length || busy} onClick={commit}>{busy ? 'Moving…' : p ? `Continue on ${cap(p.adapter)} · ${p.label}` : 'Continue'}</button></div>
    </>}
  </Sheet>
}

export function DiffSheet({ t, onClose }: { t: ThreadSummary; onClose: () => void }) {
  const [d, setD] = useState<any>(null), [err, setErr] = useState('')
  useEffect(() => { api('GET', `/api/threads/${t.id}/diff`).then(setD, (e) => setErr(e.message)) }, [t.id])
  return <Sheet title="Changes" onClose={onClose} side><small className="path" title={t.path}><bdi>{t.label.machine}:{t.path}</bdi></small><Err m={err} />
    {!d && !err && <p className="mut">Reading the checkout…</p>}{d && !d.files.length && <p className="mut">{d.head ? 'No uncommitted changes.' : 'No Git history to compare with.'}</p>}
    {d && <div>{d.files.map((f: any) => <Diff key={f.path} f={f} open={d.files.length < 6} />)}</div>}{d?.truncated && <p className="mut">Some of this diff is too large to show here.</p>}</Sheet>
}

export function Machines({ s, onBack, onAdd }: { s: State; onBack: () => void; onAdd: () => void }) {
  const [acc, setAcc] = useState<MachineView | null>(null), [checking, setChecking] = useState(''), [err, setErr] = useState('')
  const check = (id: string) => { setChecking(id); setErr(''); api('POST', `/api/machines/${id}/check`, {}).catch((e) => setErr(e.message)).finally(() => setChecking('')) }
  return <Sheet title="Machines" onClose={onBack} side>
    {s.me.isAdmin && <button className="line" style={{ justifySelf: 'start' }} onClick={onAdd}><Icon n="plus" />Add machine</button>}<Err m={err} />
    {!s.machines.length && <p>{s.me.isAdmin ? 'No machines yet. Add one to start.' : `No machine is assigned to you. Ask ${s.contact} for access.`}</p>}
    <div>{s.machines.map((m) => <div className="machine" key={m.id}>
      <div className="row wrap"><span className={'dot ' + (m.online ? 'on' : '')} /><b>{m.name}</b><small>{m.revoked ? 'Disconnected' : m.online ? 'Online' : `Offline · last seen ${ago(m.lastSeen)}`}</small><span className="push row" style={{ gap: 4 }}>{m.online && <button className="quiet" disabled={checking === m.id} onClick={() => check(m.id)}>{checking === m.id ? 'Checking…' : 'Check'}</button>}{s.me.isAdmin && !m.revoked && <button className="quiet" onClick={() => setAcc(m)}>Access</button>}</span></div>
      <small>{m.inventory ? `Runs as ${m.inventory.osUser} on ${m.inventory.hostname} · daemon ${m.inventory.daemonVersion}` : 'Has not connected yet'} · {m.fingerprint}</small>
      <UpdateNote m={m} />
      {!m.granted && <small>You administer this machine but cannot run work on it.</small>}
      <div className="tags">{m.inventory?.profiles.map((p) => <span className="tag" key={p.id}><span className={'dot ' + (p.status === 'ready' ? 'on' : p.status === 'checking' ? '' : 'bad')} />{profileText(p)}{p.version && p.version !== 'simulated' ? <small>{p.version}</small> : null}</span>)}</div>
      {m.inventory?.profiles.filter((p) => p.fix).map((p) => <div key={p.id} className="row"><small className="warn-t">{p.label}: {p.fix}</small>{p.fix!.includes('Run: ') && <Copy text={p.fix!.split('Run: ').at(-1)!} label="Copy command" />}</div>)}
      {m.inventory && m.granted && <details><summary className="fold"><Icon n="chev" />{m.inventory.checkouts.length} project folder{m.inventory.checkouts.length === 1 ? '' : 's'}</summary>{m.inventory.checkouts.map((c) => <div key={c.id} className="row"><small className="path mono" title={c.path}><bdi>{c.path}</bdi></small><small className="amt clip">{c.branch}</small></div>)}</details>}
    </div>)}</div>
    {acc && <Access m={acc} onClose={() => setAcc(null)} />}
  </Sheet>
}
function Access({ m, onClose }: { m: MachineView; onClose: () => void }) {
  const [a, setA] = useState<any>(null), [g, setG] = useState(''), [err, setErr] = useState(''), [sure, setSure] = useState(false)
  const load = () => api('GET', `/api/machines/${m.id}/access`).then(setA, (e) => setErr(e.message))
  useEffect(() => { void load() }, [])
  const set = (b: any) => api('POST', `/api/machines/${m.id}/access`, b).then(load, (e) => setErr(e.message))
  return <Sheet title={`${m.name} access`} onClose={onClose}>
    <p className="mut">Anyone with access can run code as {m.inventory?.osUser ?? 'the daemon’s user'} on this machine. Logins and folders do not isolate people who share it.</p><Err m={err} />
    <div className="stack">{a?.users.map((u: any) => <div className="row" key={u.id}><div className="grow"><div className="clip">{u.name}</div><small className="clip">{u.effective ? (u.direct ? 'Operator' : 'Operator through a group') : 'No access'}{u.isAdmin ? ' · Administrator' : ''}</small></div><button className="line" onClick={() => set({ userId: u.id, allow: !u.direct })}>{u.direct ? 'Revoke' : 'Grant'}</button></div>)}</div>
    <h3>Groups</h3>{a?.groups.map((n: string) => <div className="row" key={n}><span className="clip mono">{n}</span><button className="line push" onClick={() => set({ group: n, allow: false })}>Remove</button></div>)}
    <form className="row" onSubmit={(e) => { e.preventDefault(); if (g.trim()) void set({ group: g.trim(), allow: true }).then(() => setG('')) }}><input type="text" aria-label="Group claim value" placeholder="Group from your identity provider" value={g} onChange={(e) => setG(e.target.value)} /><button className="line">Allow group</button></form>
    <div className="actions"><button className="danger" onClick={() => sure ? api('DELETE', `/api/machines/${m.id}`).then(onClose, (e) => setErr(e.message)) : setSure(true)}>{sure ? 'Confirm: disconnect and stop its work' : 'Disconnect machine'}</button></div>
  </Sheet>
}
export function Enroll({ onClose }: { onClose: () => void }) {
  const [code, setCode] = useState(''), [f, setF] = useState<any>(null), [err, setErr] = useState(''), [ok, setOk] = useState(false)
  const install = `curl -fsSL ${location.origin}/download/install.sh | sh`, cmd = `sessions enroll ${location.origin}`
  return <Sheet title="Add a machine" onClose={onClose}>{ok ? <><p><b>{f.name}</b> is enrolled and assigned to you. On that machine, add a login and a project, then start the daemon:</p><pre>{`sessions profile add personal --adapter claude\nsessions login personal\nsessions project add ~/your-project\nsystemctl --user enable --now sessions`}</pre><div className="actions"><button className="primary" onClick={onClose}>Done</button></div></>
    : !f ? <form className="stack" onSubmit={(e) => { e.preventDefault(); setErr(''); api('POST', '/api/enrollments/lookup', { code }).then(setF, (x) => setErr(x.message)) }}>
      <p>On the Linux machine, install the daemon and request access:</p><div className="codebox"><pre>{install}{'\n'}{cmd}</pre><Copy text={install + '\n' + cmd} /></div>
      <label className="f">Code shown in that terminal<input type="text" className="mono" autoFocus autoComplete="off" autoCapitalize="characters" placeholder="ABCD 2345" value={code} onChange={(e) => setCode(e.target.value)} /></label><Err m={err} />
      <div className="actions"><button type="button" className="line" onClick={onClose}>Cancel</button><button className="primary" disabled={code.replace(/[\s-]/g, '').length !== 8}>Continue</button></div></form>
      : <><p>Approve only if the terminal shows the same name and fingerprint.</p><div className="box pad" style={{ margin: 0 }}><h3>{f.name}</h3><span className="mono">{f.fingerprint}</span></div><Err m={err} />
        <div className="actions"><button className="line" onClick={onClose}>Cancel</button><button className="primary" onClick={() => api('POST', '/api/enrollments/approve', { code, fingerprint: f.fingerprint }).then(() => setOk(true), (e) => setErr(e.message))}>Approve machine</button></div></>}</Sheet>
}
