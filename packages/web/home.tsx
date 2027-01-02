import { A } from '@solidjs/router'
import { createEffect, createMemo, createSignal, For, on, onCleanup, onMount, Show, type JSX } from 'solid-js'
import { createStore, reconcile } from 'solid-js/store'
import type { Glance, ThreadSummary } from '../protocol/index.ts'
import { ago, api, hub, now, type State } from './api.ts'
import { Md } from './markdown.tsx'
import { Ask, seek } from './thread.tsx'
import { kind, type Kind } from './turns.ts'
import { broad, cap, Err, Icon } from './ui.tsx'

const since = (at: number) => ago(at).replace(' ago', '').replace('just now', 'now'), plain = (title: string) => title.replace(/^#+\s+/, '')
const place = (t: ThreadSummary) => `${t.project ?? 'No project'} on ${t.label.machine}`
const DOES: Record<Kind, string> = { command: 'Running', read: 'Reading', edit: 'Editing', search: 'Searching', web: 'On the web:', agent: 'A subagent:', other: 'Using' }
const does = (g?: Glance) => g?.now ? `${DOES[kind(g.now.name)]} ${kind(g.now.name) === 'other' ? g.now.name : g.now.summary}` : ''
/** A day in words where there is one, and the time. */
function when(at: number) {
  const d = new Date(at), days = Math.round((new Date(d).setHours(0, 0, 0, 0) - new Date().setHours(0, 0, 0, 0)) / 864e5), time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  return `${days === 0 ? 'Today' : days === 1 ? 'Tomorrow' : d.toLocaleDateString([], days < 7 ? { weekday: 'long' } : { day: 'numeric', month: 'short' })}, ${time}`
}

/** Fits in the sentence that asks for it. */
const short = (s: string) => s.length < 90 && !s.includes('\n')
/** One question or request of a session, answered right here. What takes more than a button is shown as in the session. */
function Waits(p: { t: ThreadSummary; g?: Glance }) {
  const t = p.t, m = () => hub.state!.machines.find((m) => m.id === t.target.machineId), ask = createMemo(() => p.g?.ask ?? null, null, { equals: (a, b) => a?.approvalId === b?.approvalId })
  const only = () => { const q = ask()?.questions; return q?.length === 1 && !q[0]!.multiSelect && q[0]!.options.length <= 5 ? q[0]! : null }, simple = () => { const b = ask(); return !!b && !b.questions && b.tool !== 'Plan' && kind(b.tool) !== 'edit' }
  const [busy, setBusy] = createSignal(false), [err, setErr] = createSignal(''), [say, setSay] = createSignal<string | null>(null)
  const off = () => busy() || !m()?.online || (ask()?.expiresAt ?? 0) < now(), go = async (decision: 'allow' | 'deny', extra: object = {}) => { setBusy(true); setErr(''); try { await api('POST', `/api/approvals/${ask()!.approvalId}`, { decision, ...extra }) } catch (e: any) { setErr(e.message); setBusy(false) } }
  const answer = (x: string) => void go('allow', { answers: { [only()!.question]: x } }), before = () => p.g?.said.split(/\n{2,}/).at(-1) ?? ''
  const Open = () => <A class="btn" href={'/s/' + t.id} onClick={() => seek(t.id)}>Open the session</A>
  return <article aria-label={plain(t.title)}><small>{place(t)}<Show when={only()}> · {plain(t.title)}</Show></small><h2><A href={'/s/' + t.id} onClick={() => seek(t.id)}>{only()?.question ?? plain(t.title)}</A></h2>
    <Show when={before()}><Md text={before()} /></Show>
    <Show when={ask()} keyed fallback={<div class="choices"><Open /></div>}>{(b) => <Show when={only() || simple()} fallback={<Ask thread={t.id} a={{ k: 'ask', id: b.approvalId, b }} machine={t.label.machine} live={!!t.run} online={!!m()?.online} agent={cap(t.label.adapter)} />}>
      <Show when={only()} fallback={<><p>{cap(t.label.adapter)} wants to {kind(b.tool) === 'command' ? 'run' : `use ${b.tool}`}<Show when={short(b.command)}> <code>{b.command}</code></Show></p><Show when={!short(b.command)}><pre tabIndex={0}>{b.command}</pre></Show><Show when={b.reason}><p class="mut">{b.reason}</p></Show></>}>{(q) => <Show when={q().options.some((x) => x.description)}><dl><For each={q().options}>{(x) => <div><dt>{x.label}</dt><dd>{x.description}</dd></div>}</For></dl></Show>}</Show>
      <Err m={err() || (!m()?.online ? `${t.label.machine} is offline. You can answer when it reconnects.` : b.expiresAt < now() ? 'This request has expired.' : '')} />
      <Show when={say() !== null}><form class="row reply" onSubmit={(e) => { e.preventDefault(); if (say()!.trim()) answer(say()!.trim()) }}><input type="text" ref={(e) => onMount(() => e.focus())} aria-label="Your answer" placeholder="Your answer" value={say()!} onInput={(e) => setSay(e.target.value)} /><button class="line" disabled={off() || !say()!.trim()}>Send</button></form></Show>
      <div class="choices"><Show when={only()} fallback={<><button class="first" disabled={off()} onClick={() => go('allow')}>Allow once</button><button disabled={off()} onClick={() => go('deny')}>Deny</button><Open /></>}>{(q) => <><For each={q().options}>{(x, i) => <button class={i() ? '' : 'first'} disabled={off()} onClick={() => answer(x.label)}>{x.label}</button>}</For><Show when={say() === null}><button disabled={off()} onClick={() => setSay('')}>Write an answer</button></Show></>}</Show></div></Show>}</Show></article>
}

/** Where everything begins: what waits for the user, what works, and what has finished. `children` starts something new. */
export function Desk(p: { s: State; nav: JSX.Element; children: JSX.Element }) {
  const [look, setLook] = createStore<{ by: Record<string, Glance> }>({ by: {} }), [err, setErr] = createSignal(''), ts = () => p.s.threads.filter((t) => !t.archived)
  const kids = createMemo(() => Map.groupBy(ts().filter((t) => t.parentId && t.run), (t) => t.parentId!)), parents = createMemo(() => new Set(ts().map((t) => t.id)))
  const waits = createMemo(() => ts().filter((t) => t.waiting)), top = (t: ThreadSummary) => !t.parentId || !parents().has(t.parentId), works = createMemo(() => ts().filter((t) => top(t) && !t.waiting && (t.run || kids().has(t.id))))
  const idle = createMemo(() => ts().filter((t) => top(t) && !t.run && !kids().has(t.id)).sort((a, b) => b.updatedAt - a.updatedAt)), day = () => { now(); return new Date().setHours(0, 0, 0, 0) - 864e5 }
  const lately = createMemo(() => idle().filter((t) => t.updatedAt >= day()).slice(0, 12)), done = () => lately().length ? lately() : idle().slice(0, 5)
  let asking = false, again = false
  const fetch = async () => { if (asking) { again = true; return } asking = true; try { do { again = false; const r = await api<{ glances: Glance[] }>('GET', '/api/home'); setLook('by', reconcile(Object.fromEntries(r.glances.map((g) => [g.id, g])))); setErr('') } while (again) } catch (e: any) { setErr(e.message) } finally { asking = false } }
  createEffect(on(createMemo(() => ts().map((t) => `${t.id} ${t.run?.id ?? ''} ${t.waiting} ${t.updatedAt}`).join()), () => void fetch()))
  // What is being done changes without a word from the hub.
  const i = setInterval(() => { if (works().length && document.visibilityState === 'visible') void fetch() }, 4000); onCleanup(() => clearInterval(i))
  const result = (t: ThreadSummary) => { const g = look.by[t.id], s = t.lastStatus; return s === 'cancelled' ? 'Stopped' : s && s !== 'completed' ? 'Failed' : !g ? '' : g.files ? <>{g.files} file{g.files > 1 ? 's' : ''} <span class="add-t">+{g.additions}</span> <span class="del-t">−{g.deletions}</span></> : g.said ? 'Answered' : 'Done' }
  const next = createMemo(() => p.s.schedules.filter((x) => x.enabled).sort((a, b) => a.nextAt - b.nextAt)[0])
  const says = (t: ThreadSummary) => { const g = look.by[t.id], k = kids().get(t.id)?.length; return k ? `${k} sub-session${k > 1 ? 's' : ''} at work` : t.run?.background ? `In the background: ${t.run.background.join(' · ')}` : [g?.step && `Step ${g.step.n} of ${g.step.of}: ${g.step.text}`, !g?.step && does(g)].filter(Boolean).join('') || (t.run?.agents.length ? `${t.run.agents.length} subagent${t.run.agents.length > 1 ? 's' : ''} at work` : 'Thinking') }
  return <><header class="top row phone-only">{p.nav}<b>JibJarb</b></header><div class="scroll"><div class="content desk-page"><h1 class="sr">Home</h1>
    <section class="needs" aria-label="Waits for you"><h3>{waits().length ? `${waits().length} wait${waits().length === 1 ? 's' : ''} for you` : 'Nothing waits for you'}</h3><For each={waits()}>{(t) => <Waits t={t} g={look.by[t.id]} />}</For></section>
    <section class="works" aria-label="Working"><h3>{works().length ? `${works().length} ${works().length === 1 ? 'is' : 'are'} working` : 'Nothing is working'}</h3><For each={works()}>{(t) => <A href={'/s/' + t.id}><span class="row"><b class="clip">{plain(t.title)}</b><span class="push">{since(t.run?.startedAt ?? t.updatedAt)}</span></span><span class="clip">{place(t)}</span><span class="row does"><span class="now pulse" /><span class="clip" title={says(t)}>{says(t)}</span></span></A>}</For></section>
    <section class="done" aria-label="Finished"><Show when={done().length}><h3>{lately().length ? 'Finished since yesterday' : 'Finished before'}</h3><For each={done()}>{(t) => <A href={'/s/' + t.id}><span class="clip">{plain(t.title)}</span><small class="clip">{t.project ?? 'No project'}</small><small class={'clip' + (['failed', 'interrupted', 'rejected', 'quarantined'].includes(t.lastStatus ?? '') ? ' del-t' : '')}>{result(t)}</small><small>{since(t.updatedAt)}</small></A>}</For></Show><Err m={err()} /></section></div></div>
    <footer class="beside">{p.children}<Show when={broad() && next()}>{(x) => <A class="next" href="/schedules"><span class="clip">Next: {x().name}</span><span class="push">{when(x().nextAt)}</span></A>}</Show></footer></>
}
