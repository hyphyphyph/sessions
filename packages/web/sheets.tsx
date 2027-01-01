import { batch, createEffect, createMemo, createSignal, For, Index, Match, on, onCleanup, Show, Switch } from 'solid-js'
import { HOME } from '../protocol/index.ts'
import type { FileDiff, HandoffPreview, MachineView, ProjectView, ThreadSummary } from '../protocol/index.ts'
import { actionId, ago, api, hub, type State } from './api.ts'
import { LEVELS } from './composer.tsx'
import { cap, Check, Copy, Diff, Err, Fold, Icon, modelChoices, Radios, Select, Sheet, UpdateNote } from './ui.tsx'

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

export function MoveSheet(p: { t: ThreadSummary; draft: string; onClose: () => void; onDone: (sent: boolean) => void }) {
  const t = p.t, free = t.target.checkoutId === HOME, usable = () => hub.state?.machines.filter((m) => m.granted && !m.revoked) ?? [], [sel, setSel] = createSignal(suggest(t, usable())), [model, setModel] = createSignal('')
  const [pv, setPv] = createSignal<HandoffPreview | null>(null), [ctx, setCtx] = createSignal(''), [files, setFiles] = createSignal<string[]>([]), [text, setText] = createSignal(p.draft || 'Continue from the current state. Verify what is still unverified, then finish the task.')
  const [err, setErr] = createSignal(''), [busy, setBusy] = createSignal(false), [nonce, setNonce] = createSignal(0), [stopping, setStopping] = createSignal(false), act = actionId()
  const m = () => usable().find((x) => x.id === sel().m), profiles = () => m()?.inventory?.profiles ?? [], login = () => profiles().find((x) => x.id === sel().p)
  const running = createMemo(() => !!t.run), same = createMemo(() => sel().m === t.target.machineId && sel().p === t.target.profileId)
  createEffect(on([sel, model, running, nonce, same], ([to, model, running, , same]) => {
    setPv(null)
    if (running || !to.p || same) return
    let live = true; setErr(''); onCleanup(() => { live = false })
    api<HandoffPreview>('POST', `/api/threads/${t.id}/handoffs`, { machineId: to.m, profileId: to.p, model: model || null }).then((r) => { if (live) batch(() => { setCtx(r.context); setFiles([]); setPv(r) }) }, (e) => { if (live) setErr(e.message) })
  }))
  const close = () => { const x = pv(); if (x) api('POST', `/api/handoffs/${x.id}/cancel`, {}).catch(() => {}); p.onClose() }
  const commit = async () => {
    setBusy(true); setErr('')
    try { await api('POST', `/api/handoffs/${pv()!.id}/commit`, { confirm: true, context: ctx(), untracked: files(), text: text(), actionId: act }); p.onDone(!!text().trim()) } catch (e: any) { setErr(e.message); setBusy(false) }
  }
  const stop = () => { setStopping(true); api('POST', `/api/threads/${t.id}/stop`, {}).then((r) => { if (!r.stopped) { setErr('The machine is offline, so the turn cannot be confirmed as stopped.'); setStopping(false) } }, (e) => { setErr(e.message); setStopping(false) }) }
  return <Sheet title="Continue on" onClose={close}><Show when={!running()} fallback={
    <div class="stack"><p>A turn is still running on {t.label.machine}. {free ? 'The session moves' : 'Files move'} only when it has stopped.</p>
      <div class="actions"><button class="line" onClick={close}>Wait for turn</button><button class="primary" disabled={stopping()} onClick={stop}>{stopping() ? 'Waiting for it to stop…' : 'Stop and continue'}</button></div><Err m={err()} /></div>}>
    <div class="stack">
      <Select label="Machine" value={sel().m} disabled={busy()} items={usable().map((x) => ({ value: x.id, label: `${x.name}${x.id === t.target.machineId ? ' (current)' : ''}${x.online ? '' : ' · offline'}` }))} onChange={(v) => { const l = usable().find((x) => x.id === v)?.inventory?.profiles; batch(() => { setModel(''); setSel({ m: v, p: l?.find((x) => x.status === 'ready' && x.adapter === t.label.adapter)?.id ?? l?.[0]?.id ?? '' }) }) }} />
      <Select label="Login" value={sel().p} disabled={busy()} items={profiles().map((x) => ({ value: x.id, label: profileText(x) + (sel().m === t.target.machineId && x.id === t.target.profileId ? ' · current' : '') }))} onChange={(v) => batch(() => { setModel(''); setSel({ ...sel(), p: v }) })} />
      <Select label="Model" value={model()} disabled={busy()} items={modelChoices(login())} onChange={setModel} />
    </div>
    <Show when={same()}><p class="mut">This is the current destination. Choose another login or machine.</p></Show>
    <Show when={!same() && !pv() && !err()}><p class="mut" role="status">{free ? 'Checking the destination…' : 'Checking files and destination…'}</p></Show>
    <Show when={pv()} keyed>{(pv) => { const insp = pv.inspection
      return <>
        <div class="box pad stack" style={{ margin: 0 }}>
          <Show when={pv.blockers.length} fallback={<div class="row ok"><Icon n="check" /><b>{free ? pv.sameHost ? 'Stays in the home directory' : 'Continues in the home directory there. Files stay where they are.' : pv.sameHost ? 'Keeps the current checkout' : `Matching base ${insp?.head?.slice(0, 8)}, new worktree`}</b></div>}><For each={pv.blockers}>{(b) => <div class="row err" style={{ 'align-items': 'start' }}><Icon n="hand" /><span>{b}</span></div>}</For></Show>
          <Show when={!pv.sameHost && !free} fallback={<small class="path" title={pv.destination}><bdi>{pv.destination}</bdi></small>}><Show when={insp} keyed>{(insp) => <>
            <small>{insp.files.length} changed file{insp.files.length === 1 ? '' : 's'}, {size(insp.patchBytes)}. Staged and unstaged state is preserved. Ignored files and credentials stay behind.</small>
            <For each={insp.files}>{(f) => <div class="row mono"><span class="path" title={f.path}><bdi>{f.path}</bdi></span><span class="amt">{f.staged ? 'staged ' : ''}<span class="add-t">+{f.additions ?? 'bin'}</span> <span class="del-t">−{f.deletions ?? 'bin'}</span></span></div>}</For>
            <Show when={insp.untracked.length}><div><small>Untracked files. Select the ones to include:</small><For each={insp.untracked}>{(u) => <Check disabled={!!u.blocked || busy()} checked={files().includes(u.path)} onChange={(v) => setFiles(v ? [...files(), u.path] : files().filter((x) => x !== u.path))}><span class="path mono" title={u.path}><bdi>{u.path}</bdi></span><small class="amt">{u.blocked ? `stays: ${u.blocked}` : size(u.size)}</small></Check>}</For></div></Show></>}</Show></Show>
        </div>
        <Show when={pv.crosses.length}><div class="notice warn" style={{ margin: 0 }}><Icon n="hand" /><div><For each={pv.crosses}>{(c) => <div>{cap(c)}.</div>}</For></div></div></Show>
        <Show when={pv.mode !== 'native'} fallback={<p>The whole conversation comes along.</p>}><Fold class="box" style={{ margin: 0 }} summary={<>Review and edit context <small class="amt">{ctx().length.toLocaleString()} characters</small></>}><div class="pad stack"><textarea class="edit" aria-label="Context to send" value={ctx()} maxLength={24000} disabled={busy()} onInput={(e) => setCtx(e.target.value)} /><small>Left out: {pv.omitted.join('. ')}.</small></div></Fold></Show>
        <label class="f">Next instruction<textarea class="edit" style={{ 'min-height': '70px', 'font-family': 'inherit' }} value={text()} disabled={busy()} onInput={(e) => setText(e.target.value)} /></label></> }}</Show>
    <Err m={err()} />
    <div class="actions"><button class="line" onClick={close}>Cancel</button><Show when={err() || pv()?.blockers.length}><button class="line" disabled={busy()} onClick={() => setNonce(nonce() + 1)}>Check again</button></Show><button class="primary" disabled={!pv() || !!pv()!.blockers.length || busy()} onClick={commit}>{busy() ? 'Moving…' : login() ? `Continue on ${cap(login()!.adapter)} · ${login()!.label}` : 'Continue'}</button></div>
  </Show></Sheet>
}

export function DiffSheet(p: { t: ThreadSummary; /** A worktree its agent made, instead of where the session works. */ tree?: string; onClose: () => void }) {
  const [d, setD] = createSignal<any>(null), [err, setErr] = createSignal('')
  api('GET', `/api/threads/${p.t.id}/diff${p.tree ? '?tree=' + encodeURIComponent(p.tree) : ''}`).then(setD, (e) => setErr(e.message))
  return <Sheet title="Changes" onClose={p.onClose} side><small class="path" title={p.tree ?? p.t.path}><bdi>{p.t.label.machine}:{p.tree ?? p.t.path}</bdi></small><Err m={err()} />
    <Show when={d()} fallback={<Show when={!err()}><p class="mut">Reading the checkout…</p></Show>}><Show when={!d().files.length}><p class="mut">{d().head ? 'No uncommitted changes.' : 'No Git history to compare with.'}</p></Show>
      <div><For each={d().files}>{(f: FileDiff) => <Diff f={f} open={d().files.length < 6} />}</For></div><Show when={d().truncated}><p class="mut">Some of this diff is too large to show here.</p></Show></Show></Sheet>
}

/** The home directory is written the way people know it. */
export const tilde = (path: string) => path.replace(/^(\/(home|Users)\/[^/]+|\/root)(?=\/|$)/, '~')
/** What new sessions in a project start with. */
export function ProjectSheet(p: { p: ProjectView; ms: MachineView[]; onClose: () => void; onRemoved: () => void }) {
  const x = p.p, [name, setName] = createSignal(x.name), [mid, setMid] = createSignal(x.machineId), [cid, setCid] = createSignal(x.checkoutId), [pid, setPid] = createSignal(x.profileId ?? ''), [model, setModel] = createSignal(x.model ?? ''), [level, setLevel] = createSignal<string>(x.permission ?? ''), [tree, setTree] = createSignal(x.worktree), [setup, setSetup] = createSignal(x.setup), [copy, setCopy] = createSignal(x.copy), [many, setMany] = createSignal(String(x.parallel)), [err, setErr] = createSignal(''), [busy, setBusy] = createSignal(false)
  const m = () => p.ms.find((m) => m.id === mid()), folders = () => m()?.inventory?.checkouts ?? [], login = () => m()?.inventory?.profiles.find((l) => l.id === pid())
  const here = () => mid() === x.machineId, gone = () => here() && !folders().some((c) => c.id === x.checkoutId) // still the default until another is chosen
  const machine = (v: string) => batch(() => { setMid(v); setPid(''); setModel(''); setCid(here() ? x.checkoutId : folders().find((c) => c.projectId === x.key && !c.worktree)?.id ?? '') })
  const act = async (f: () => Promise<unknown>, then: () => void) => { setBusy(true); setErr(''); try { await f(); then() } catch (e: any) { setErr(e.message) } finally { setBusy(false) } }
  return <Sheet title="Project settings" onClose={p.onClose}><form class="stack" onSubmit={(e) => { e.preventDefault(); void act(() => api('PUT', `/api/projects/${x.id}`, { name: name().trim(), machineId: mid(), checkoutId: cid(), profileId: pid() || null, model: model() || null, permission: level() || null, worktree: tree(), setup: setup(), copy: copy(), parallel: Number(many()) }), p.onClose) }}>
    <label class="f">Name<input type="text" aria-label="Project name" maxLength={100} value={name()} onInput={(e) => setName(e.target.value)} /></label>
    <p class="mut">New sessions start with these. Each can use something else, and existing sessions keep what they have.</p>
    <Select label="Machine" value={mid()} onChange={machine} items={[...(m() ? [] : [{ value: mid(), label: 'Not available to you' }]), ...p.ms.map((m) => ({ value: m.id, label: m.name + (m.online ? '' : ' · offline') }))]} />
    <Select label="Folder" value={cid()} onChange={setCid} items={[...(gone() ? [{ value: x.checkoutId, label: `${tilde(x.path)} · not found` }] : []), ...folders().filter((c) => !c.worktree || c.id === cid()).map((c) => ({ value: c.id, label: tilde(c.path) }))]} />
    <Select label="Login" value={pid()} onChange={(v) => batch(() => { setPid(v); setModel('') })} items={[{ value: '', label: 'Any that is ready' }, ...(x.profileId && here() && !m()?.inventory?.profiles.some((l) => l.id === x.profileId) ? [{ value: x.profileId, label: `${x.profileId} · not found` }] : []), ...(m()?.inventory?.profiles ?? []).map((l) => ({ value: l.id, label: profileText(l) }))]} />
    <Show when={login()?.models.length}><Select label="Model" value={model()} onChange={setModel} items={modelChoices(login())} /></Show>
    <Select label="Permissions" value={level()} onChange={setLevel} items={[{ value: '', label: 'The login’s default' }, ...LEVELS.map((l) => ({ value: l.id, label: `${l.label} · ${l.about}` }))]} />
    <Show when={level() === 'all'}><small class="warn-t">Every new session here will run commands without asking.</small></Show>
    <Select label="Sessions work in" value={tree() ? 'tree' : 'folder'} onChange={(v) => setTree(v === 'tree')} items={[{ value: 'folder', label: 'The project folder, one at a time' }, { value: 'tree', label: 'A new worktree each, side by side' }]} />
    <Select label="Sub-sessions at the same time" value={many()} onChange={setMany} items={[...new Set([1, 2, 3, 4, 6, 8, 10, 15, 20, x.parallel])].sort((a, b) => a - b).map((n) => ({ value: String(n), label: n === 4 ? '4 · usual' : String(n) }))} />
    <label class="f">Setup command for new worktrees<input type="text" class="mono" aria-label="Setup command for new worktrees" placeholder="pnpm install" maxLength={4000} value={setup()} onInput={(e) => setSetup(e.target.value)} /></label>
    <label class="f">Ignored files to copy into them, one on each line<textarea class="edit short" aria-label="Files to copy into new worktrees" placeholder=".env" value={copy()} onInput={(e) => setCopy(e.target.value)} /></label>
    <small>A worktree has what is committed, so installed packages and files such as .env are missing. The command runs without asking, once in each new worktree.</small><Err m={err()} />
    <div class="actions"><Show when={x.empty}><button type="button" class="danger" disabled={busy()} title="The folder on the machine stays" onClick={() => void act(() => api('DELETE', `/api/projects/${x.id}`), p.onRemoved)}>Remove project</button></Show><button class="primary push" disabled={busy() || !name().trim() || !cid()}>Save</button></div></form></Sheet>
}

export function Machines(p: { s: State; onBack: () => void; onAdd: () => void; onTerminal: (id: string) => void }) {
  const [acc, setAcc] = createSignal<MachineView | null>(null), [checking, setChecking] = createSignal(''), [err, setErr] = createSignal('')
  const check = (id: string) => { setChecking(id); setErr(''); api('POST', `/api/machines/${id}/check`, {}).catch((e) => setErr(e.message)).finally(() => setChecking('')) }
  return <Sheet title="Machines" onClose={p.onBack} side>
    <Show when={p.s.me.isAdmin}><button class="line" style={{ 'justify-self': 'start' }} onClick={p.onAdd}><Icon n="plus" />Add machine</button></Show><Err m={err()} />
    <Show when={!p.s.machines.length}><p>{p.s.me.isAdmin ? 'No machines yet. Add one to start.' : `No machine is assigned to you. Ask ${p.s.contact} for access.`}</p></Show>
    <div><For each={p.s.machines}>{(m) => <div class="machine">
      <div class="row wrap"><span class={'dot ' + (m.online ? 'on' : '')} /><b>{m.name}</b><small>{m.revoked ? 'Disconnected' : m.online ? 'Online' : `Offline · last seen ${ago(m.lastSeen)}`}</small><span class="push row" style={{ gap: '4px' }}><Show when={m.online && m.granted && m.inventory?.terminal}><button class="quiet" onClick={() => p.onTerminal(m.id)}><Icon n="term" />Terminal</button></Show><Show when={m.online}><button class="quiet" disabled={checking() === m.id} onClick={() => check(m.id)}>{checking() === m.id ? 'Checking…' : 'Check'}</button></Show><Show when={p.s.me.isAdmin && !m.revoked}><button class="quiet" onClick={() => setAcc(m)}>Access</button></Show></span></div>
      <small>{m.inventory ? `Runs as ${m.inventory.osUser} on ${m.inventory.hostname} · daemon ${m.inventory.daemonVersion}` : 'Has not connected yet'} · {m.fingerprint}</small>
      <UpdateNote m={m} />
      <Show when={!m.granted}><small>You administer this machine but cannot run work on it.</small></Show>
      <div class="tags"><For each={m.inventory?.profiles}>{(x) => <span class="tag"><span class={'dot ' + (x.status === 'ready' ? 'on' : x.status === 'checking' ? '' : 'bad')} />{profileText(x)}<Show when={x.version && x.version !== 'simulated'}><small>{x.version}</small></Show></span>}</For></div>
      <For each={m.inventory?.profiles.filter((x) => x.fix)}>{(x) => <div class="row"><small class="warn-t">{x.label}: {x.fix}</small><Show when={x.fix?.includes('Run: ')}><Copy text={x.fix!.split('Run: ').at(-1)!} label="Copy command" /></Show></div>}</For>
      <Show when={m.inventory && m.granted && !m.revoked}><Fold head="summary fold" open={!m.inventory!.profiles.length} summary={<><Icon n="plus" />Add a login</>}><AddLogin m={m} onTerminal={m.online && m.inventory?.terminal ? () => p.onTerminal(m.id) : undefined} /></Fold></Show>
      <Show when={m.inventory && m.granted}><Fold head="summary fold" summary={<><Icon n="chev" />{m.inventory!.checkouts.length} project folder{m.inventory!.checkouts.length === 1 ? '' : 's'}</>}><For each={m.inventory!.checkouts}>{(c) => <div class="row"><small class="path mono" title={c.path}><bdi>{c.path}</bdi></small><small class="amt clip">{c.branch}</small></div>}</For></Fold></Show>
    </div>}</For></div>
    <Show when={acc()} keyed>{(m) => <Access m={m} onClose={() => setAcc(null)} />}</Show>
  </Sheet>
}
const AGENTS = [{ value: 'claude', name: 'Claude Code' }, { value: 'codex', name: 'Codex' }] as const
/** Signing in happens on the machine, so that the credentials never pass through the hub. This writes the commands for it. */
function AddLogin(p: { m: MachineView; onTerminal?: () => void }) {
  const had = () => p.m.inventory!.profiles, [agent, setAgent] = createSignal('claude'), [name, setName] = createSignal(['personal', 'work'].find((x) => !had().some((l) => l.id === x)) ?? '')
  const id = () => name().trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''), taken = () => had().find((l) => l.id === id()), label = () => name().trim()
  const cmd = () => `jibjarb profile add ${id()} --adapter ${agent()}${[id(), cap(id())].includes(label()) ? '' : ` --label '${label().replaceAll("'", "'\\''")}'`} && jibjarb login ${id()}`
  return <div class="stack add-login"><small>A machine can have several logins, also for the same agent, such as a personal and a work account. Each session chooses one.</small>
    <Radios class="segment" label="Agent" value={agent()} items={AGENTS} onChange={setAgent}>{(x) => x.name}</Radios>
    <label class="f">Name<input type="text" aria-label="Name of the login" placeholder="work" maxLength={60} value={name()} onInput={(e) => setName(e.target.value)} /></label>
    <Show when={id()}><Show when={!taken()} fallback={<small class="warn-t" role="status">There is a login with this name already. Choose another.</small>}>
      <small>Run this on {p.m.name} as {p.m.inventory!.osUser}, and follow the sign-in. The login then appears here by itself.</small><div class="codebox"><pre>{cmd()}</pre><Copy text={cmd()} label="Copy command" /></div></Show></Show>
    <Show when={p.onTerminal}><button class="line" style={{ 'justify-self': 'start' }} onClick={p.onTerminal}><Icon n="term" />Open a terminal there</button></Show>
    <small>{agent() === 'claude' ? 'Claude Code' : 'Codex'} has to be installed on the machine. To use an account that is signed in there already, add <code>--dir {agent() === 'claude' ? '~/.claude' : '~/.codex'}</code> to the first command and leave out the second. To remove a login, run <code>jibjarb profile remove</code> and its name.</small></div>
}
function Access(p: { m: MachineView; onClose: () => void }) {
  const [a, setA] = createSignal<any>(null), [g, setG] = createSignal(''), [err, setErr] = createSignal(''), [sure, setSure] = createSignal(false)
  const load = () => api('GET', `/api/machines/${p.m.id}/access`).then(setA, (e) => setErr(e.message))
  void load()
  const set = (b: any) => api('POST', `/api/machines/${p.m.id}/access`, b).then(load, (e) => setErr(e.message))
  return <Sheet title={`${p.m.name} access`} onClose={p.onClose}>
    <p class="mut">Anyone with access can run code as {p.m.inventory?.osUser ?? 'the daemon’s user'} on this machine. Logins and folders do not isolate people who share it.</p><Err m={err()} />
    <div class="stack"><Index each={a()?.users as any[]}>{(u) => <div class="row"><div class="grow"><div class="clip">{u().name}</div><small class="clip">{u().effective ? (u().direct ? 'Operator' : 'Operator through a group') : 'No access'}{u().isAdmin ? ' · Administrator' : ''}</small></div><button class="line" onClick={() => set({ userId: u().id, allow: !u().direct })}>{u().direct ? 'Revoke' : 'Grant'}</button></div>}</Index></div>
    <h3>Groups</h3><For each={a()?.groups as string[]}>{(n) => <div class="row"><span class="clip mono">{n}</span><button class="line push" onClick={() => set({ group: n, allow: false })}>Remove</button></div>}</For>
    <form class="row" onSubmit={(e) => { e.preventDefault(); if (g().trim()) void set({ group: g().trim(), allow: true }).then(() => setG('')) }}><input type="text" aria-label="Group claim value" placeholder="Group from your identity provider" value={g()} onInput={(e) => setG(e.target.value)} /><button class="line">Allow group</button></form>
    <div class="actions"><button class="danger" onClick={() => sure() ? api('DELETE', `/api/machines/${p.m.id}`).then(p.onClose, (e) => setErr(e.message)) : setSure(true)}>{sure() ? 'Confirm: disconnect and stop its work' : 'Disconnect machine'}</button></div>
  </Sheet>
}
export function Enroll(p: { onClose: () => void }) {
  const [code, setCode] = createSignal(''), [f, setF] = createSignal<any>(null), [err, setErr] = createSignal(''), [ok, setOk] = createSignal(false)
  const install = `curl -fsSL ${location.origin}/download/install.sh | sh`, cmd = `jibjarb enroll ${location.origin}`
  return <Sheet title="Add a machine" onClose={p.onClose}><Switch>
    <Match when={ok()}><p><b>{f().name}</b> is enrolled and assigned to you. On that machine, add a login, then start the daemon:</p><pre>{`jibjarb profile add personal --adapter claude\nsessions login personal\nsystemctl --user enable --now jibjarb`}</pre><div class="actions"><button class="primary" onClick={p.onClose}>Done</button></div></Match>
    <Match when={!f()}><form class="stack" onSubmit={(e) => { e.preventDefault(); setErr(''); api('POST', '/api/enrollments/lookup', { code: code() }).then(setF, (x) => setErr(x.message)) }}>
      <p>On the Linux machine, install the daemon and request access:</p><div class="codebox"><pre>{install}{'\n'}{cmd}</pre><Copy text={install + '\n' + cmd} /></div>
      <label class="f">Code shown in that terminal<input type="text" class="mono" autofocus autocomplete="off" autocapitalize="characters" placeholder="ABCD 2345" value={code()} onInput={(e) => setCode(e.target.value)} /></label><Err m={err()} />
      <div class="actions"><button type="button" class="line" onClick={p.onClose}>Cancel</button><button class="primary" disabled={code().replace(/[\s-]/g, '').length !== 8}>Continue</button></div></form></Match>
    <Match when={f()}><p>Approve only if the terminal shows the same name and fingerprint.</p><div class="box pad" style={{ margin: 0 }}><h3>{f().name}</h3><span class="mono">{f().fingerprint}</span></div><Err m={err()} />
      <div class="actions"><button class="line" onClick={p.onClose}>Cancel</button><button class="primary" onClick={() => api('POST', '/api/enrollments/approve', { code: code(), fingerprint: f().fingerprint }).then(() => setOk(true), (e) => setErr(e.message))}>Approve machine</button></div></Match></Switch></Sheet>
}
