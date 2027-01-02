import { A } from '@solidjs/router'
import * as toggle from '@zag-js/toggle-group'
import { normalizeProps, useMachine } from '@zag-js/solid'
import { batch, createMemo, createSignal, createUniqueId, For, Show } from 'solid-js'
import type { MachineView, ProjectView, ScheduleEdit, ScheduleRule, ScheduleRun, ScheduleTarget, ScheduleView } from '../protocol/index.ts'
import { api, refresh } from './api.ts'
import { LEVELS } from './composer.tsx'
import { noBoxes } from './repos.ts'
import { profileText, tilde } from './sheets.tsx'
import { Check, Err, Fold, Icon, modelChoices, Select, Sheet } from './ui.tsx'

const WEEK = [1, 2, 3, 4, 5, 6, 0], day = (d: number, weekday: 'short' | 'long' = 'short') => new Date(Date.UTC(2026, 1, 1 + d)).toLocaleDateString([], { weekday, timeZone: 'UTC' })
const two = (n: number) => String(n).padStart(2, '0'), here = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
export const ruleText = (r: ScheduleRule) => r.kind === 'hours' ? `Every ${r.every === 1 ? 'hour' : `${r.every} hours`} at :${two(r.minute)}`
  : `${r.days.length === 7 ? 'Every day' : r.days.length === 5 && [1, 2, 3, 4, 5].every((d) => r.days.includes(d)) ? 'Weekdays' : WEEK.filter((d) => r.days.includes(d)).map((d) => day(d)).join(', ')} at ${r.time}`
const moment = (t: number) => new Date(t).toLocaleString([], { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
const result = (r: ScheduleRun): [string, string] => r.status === 'pending' ? ['', `Waiting to start${r.error ? `: ${r.error}` : ''}`] : r.status === 'failed' ? ['bad', `Did not run. ${r.error ?? ''}`] : !r.threadId ? ['', 'Session deleted'] : r.outcome === 'completed' ? ['on', 'Completed'] : ['dispatching', 'running', 'unknown'].includes(r.outcome ?? '') ? ['on pulse', 'Running'] : ['bad', r.outcome === 'cancelled' ? 'Stopped' : 'Failed']

/** Prompts that start sessions by themselves. */
export function Schedules(p: { projects: ProjectView[]; schedules: ScheduleView[]; machines: MachineView[] }) {
  const [edit, setEdit] = createSignal<ScheduleView | 'new' | null>(null), [err, setErr] = createSignal(''), [busy, setBusy] = createSignal('')
  const name = (id: string) => p.machines.find((m) => m.id === id)?.name ?? 'a machine you cannot use'
  const act = async (id: string, f: () => Promise<unknown>) => { setBusy(id); setErr(''); try { await f(); await refresh() } catch (e: any) { setErr(e.message) } finally { setBusy('') } }
  const Ran = (r: { r: ScheduleRun }) => <div class="ran"><span class={'dot ' + result(r.r)[0]} /><time>{moment(r.r.at)}</time><span class="clip grow" title={result(r.r)[1]}>{name(r.r.machineId)} · {result(r.r)[1]}</span><Show when={r.r.threadId}><A class="link" href={'/s/' + r.r.threadId}>Open</A></Show></div>
  return <><div class="scroll"><div class="content start"><div class="row"><h2>Schedules</h2><button class="primary push" onClick={() => setEdit('new')}><Icon n="plus" />New schedule</button></div>
    <p class="mut">Prompts that run by themselves, each time in a new session.</p><Err m={err()} />
    <div class="schedules"><Show when={p.schedules.length} fallback={<p class="mut">No schedules yet.</p>}>
      <For each={p.schedules.map((s) => s.id)}>{(id) => { const s = createMemo((old?: ScheduleView) => p.schedules.find((x) => x.id === id) ?? old!), latest = () => s().runs.filter((r) => r.at === s().runs[0]?.at), earlier = () => s().runs.slice(latest().length)
        return <section class={'schedule' + (s().enabled ? '' : ' off')} aria-label={s().name}><div class="row"><div class="name"><b class="clip">{s().name}</b><small class="mut clip">{s().project ?? 'No project,'} on {s().targets.map((t) => name(t.machineId)).join(', ')}</small></div>
          <div class="buttons"><button class="quiet" disabled={busy() === id} onClick={() => void act(id, () => api('POST', `/api/schedules/${id}/run`, {}))}>Run now</button><button class="quiet" disabled={busy() === id} onClick={() => { const { id: _, project, nextAt, runs, ...x } = s(); void act(id, () => api('PUT', `/api/schedules/${id}`, { ...x, enabled: !x.enabled })) }}>{s().enabled ? 'Pause' : 'Resume'}</button><button class="icon" aria-label={`Edit ${s().name}`} title="Edit" onClick={() => setEdit(s())}><Icon n="cog" /></button></div></div>
          <div class="timing"><small>{ruleText(s().rule)}{s().zone !== here ? ` (${s().zone})` : ''} · {s().enabled ? `next ${moment(s().nextAt)}` : 'paused'}</small></div>
          <Show when={latest().length}><div><For each={latest()}>{(r) => <Ran r={r} />}</For><Show when={earlier().length}><Fold head="summary fold" summary={<><Icon n="chev" />Earlier runs</>}><For each={earlier()}>{(r) => <Ran r={r} />}</For></Fold></Show></div></Show></section> }}</For></Show></div></div></div>
    <Show when={edit()} keyed>{(s) => <ScheduleSheet s={s === 'new' ? undefined : s} projects={p.projects} machines={p.machines} onClose={() => setEdit(null)} />}</Show></>
}

function Days(p: { value: number[]; onChange: (v: number[]) => void }) {
  const id = createUniqueId(), service = useMachine(toggle.machine, () => ({ id, multiple: true, deselectable: true, value: p.value.map(String), onValueChange: (e: { value: string[] }) => p.onChange(e.value.map(Number)) })), g = createMemo(() => toggle.connect(service, normalizeProps))
  return <div {...g().getRootProps()} class="week" aria-label="Days"><For each={WEEK}>{(d) => <button type="button" {...g().getItemProps({ value: String(d) })} aria-label={day(d, 'long')}>{day(d)}</button>}</For></div>
}

function ScheduleSheet(p: { s?: ScheduleView; projects: ProjectView[]; machines: MachineView[]; onClose: () => void }) {
  const s = p.s, [name, setName] = createSignal(s?.name ?? ''), [pid, setPid] = createSignal(s ? s.projectId ?? '' : p.projects[0]?.id ?? ''), [prompt, setPrompt] = createSignal(s?.prompt ?? ''), [level, setLevel] = createSignal<string>(s?.permission ?? ''), [tidy, setTidy] = createSignal(s?.tidy ?? true), [zone, setZone] = createSignal(s?.zone ?? here)
  const d = s?.rule.kind === 'days' ? s.rule : undefined, h = s?.rule.kind === 'hours' ? s.rule : undefined, [kind, setKind] = createSignal<string>(s?.rule.kind ?? 'days'), [days, setDays] = createSignal(d?.days ?? [1, 2, 3, 4, 5]), [time, setTime] = createSignal(d?.time ?? '09:00'), [every, setEvery] = createSignal(String(h?.every ?? 1)), [minute, setMinute] = createSignal(String(h?.minute ?? 0))
  const project = () => p.projects.find((x) => x.id === pid()), /** Where it works on a machine: the home directory without a project. */ folder = (m: MachineView) => project()?.place === 'box' ? m.id === project()!.machineId && !noBoxes(m) ? 'In a new box' : undefined : !m.direct ? undefined : !pid() ? m.inventory?.home : m.inventory?.checkouts.find((c) => m.id === project()?.machineId ? c.id === project()!.checkoutId : c.projectId === project()?.key && !c.worktree)?.path
  const able = createMemo(() => p.machines.filter((m) => folder(m))), first = (): ScheduleTarget[] => { const m = able().find((m) => m.id === project()?.machineId) ?? able()[0]; return m ? [{ machineId: m.id, profileId: null, model: null }] : [] }
  const [targets, setTargets] = createSignal<ScheduleTarget[]>(s ? [...s.targets] : first()), chosen = () => targets().filter((t) => able().some((m) => m.id === t.machineId)), [err, setErr] = createSignal(''), [busy, setBusy] = createSignal(false), [sure, setSure] = createSignal(false)
  const change = (id: string, x: Partial<ScheduleTarget>) => setTargets((l) => l.map((t) => t.machineId === id ? { ...t, ...x } : t)), flip = (id: string, on: boolean) => setTargets((l) => on ? [...l.filter((t) => t.machineId !== id), { machineId: id, profileId: null, model: null }] : l.filter((t) => t.machineId !== id))
  const inherited = () => level() || project()?.permission || 'ask'
  const act = async (f: () => Promise<unknown>) => { setBusy(true); setErr(''); try { await f(); await refresh(); p.onClose() } catch (e: any) { setErr(e.message); setBusy(false) } }
  const save = () => act(() => { const b: ScheduleEdit = { projectId: pid() || null, name: name().trim(), prompt: prompt().trim(), rule: kind() === 'days' ? { kind: 'days', days: days(), time: time() } : { kind: 'hours', every: Number(every()) as 1, minute: Number(minute()) }, zone: zone(), targets: chosen(), permission: (level() || null) as ScheduleEdit['permission'], tidy: tidy(), enabled: s?.enabled ?? true }; return s ? api('PUT', `/api/schedules/${s.id}`, b) : api('POST', '/api/schedules', b) })
  const minutes = [...new Set([0, 15, 30, 45, h?.minute ?? 0])].sort((a, b) => a - b)
  return <Sheet title={s ? 'Edit schedule' : 'New schedule'} onClose={p.onClose}><form class="stack" onSubmit={(e) => { e.preventDefault(); void save() }}>
    <label class="f">Name<input type="text" maxLength={100} placeholder="Morning check" value={name()} onInput={(e) => setName(e.target.value)} /></label>
    <label class="f">Prompt<textarea class="edit prompt" maxLength={20000} placeholder="What should be done each time?" value={prompt()} onInput={(e) => setPrompt(e.target.value)} /></label>
    <Select label="Repeats" value={kind()} onChange={setKind} items={[{ value: 'days', label: 'On certain days' }, { value: 'hours', label: 'Every few hours' }]} />
    <Show when={kind() === 'days'} fallback={<div class="pair"><Select label="Every" value={every()} onChange={setEvery} items={[1, 2, 3, 4, 6, 8, 12].map((n) => ({ value: String(n), label: n === 1 ? 'Hour' : `${n} hours` }))} /><Select label="Minute" value={minute()} onChange={setMinute} items={minutes.map((m) => ({ value: String(m), label: ':' + two(m) }))} /></div>}>
      <Days value={days()} onChange={setDays} /><label class="f">Time<input type="time" required value={time()} onInput={(e) => setTime(e.target.value)} /></label></Show>
    <small class="mut">{zone()} time.<Show when={zone() !== here}> <button type="button" class="link" onClick={() => setZone(here)}>Use {here}</button></Show></small>
    <Select label="Project" value={pid()} onChange={(v) => batch(() => { setPid(v); setTargets(first()) })} items={[{ value: '', label: 'No project · works in the home directory' }, ...p.projects.map((x) => ({ value: x.id, label: x.name }))]} />
    <Show when={able().length} fallback={<p class="warn-t">{project()?.place === 'box' ? 'Boxes are not ready on the machine of this project.' : pid() ? 'This project has no folder on a machine you can use.' : p.machines.every((m) => !m.direct) ? 'You may only use boxes on your machines. Choose a project that runs in boxes.' : 'The daemons on your machines have to update before they can work without a project.'}</p>}><div class="stack"><For each={able()}>{(m) => { const t = () => targets().find((t) => t.machineId === m.id), login = () => m.inventory?.profiles.find((l) => l.id === t()?.profileId)
      return <div class="on-each"><Check checked={!!t()} onChange={(v) => flip(m.id, v)}><span>{m.name}</span><small class="mut clip">{tilde(folder(m)!)}</small></Check>
        <Show when={t()}><div class="pair"><Select label="Login" value={t()!.profileId ?? ''} onChange={(v) => change(m.id, { profileId: v || null, model: null })} items={[{ value: '', label: m.id === project()?.machineId && project()?.profileId ? 'The project’s' : 'The one chosen last' }, ...(m.inventory?.profiles ?? []).map((l) => ({ value: l.id, label: profileText(l) }))]} />
          <Show when={login()?.models.length}><Select label="Model" value={t()!.model ?? ''} onChange={(v) => change(m.id, { model: v || null })} items={modelChoices(login())} /></Show></div></Show></div> }}</For></div></Show>
    <Select label="Permissions" value={level()} onChange={setLevel} items={[{ value: '', label: pid() ? 'The project’s default' : 'The login’s default' }, ...LEVELS.map((l) => ({ value: l.id, label: `${l.label} · ${l.about}` }))]} />
    <Show when={inherited() === 'all'} fallback={<small class="mut">If it needs your approval while you are away, it waits a while and then goes on without it.</small>}><small class="warn-t">It will run commands without asking, also while nobody is watching.</small></Show>
    <Check checked={tidy()} onChange={setTidy}>Archive the previous session when a new one starts</Check>
    <Err m={err()} /><div class="actions"><Show when={s}><button type="button" class="danger" disabled={busy()} onClick={() => sure() ? void act(() => api('DELETE', `/api/schedules/${s!.id}`)) : setSure(true)}>{sure() ? 'Confirm: delete' : 'Delete'}</button></Show><button class="primary push" disabled={busy() || !name().trim() || !prompt().trim() || !chosen().length || (kind() === 'days' && (!days().length || !time()))}>Save</button></div></form></Sheet>
}
