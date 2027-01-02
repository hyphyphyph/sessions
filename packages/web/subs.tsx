import { A } from '@solidjs/router'
import { createEffect, createMemo, createSignal, For, on, onCleanup, Show } from 'solid-js'
import type { SubView, ThreadSummary } from '../protocol/index.ts'
import { api, hub } from './api.ts'
import { Ask, seek } from './thread.tsx'
import { turns, type Ask as AskItem } from './turns.ts'
import { cap, Err, Fold, Icon } from './ui.tsx'

const WORDS: Record<SubView['status'], string> = { queued: 'Waiting', running: 'Working', finished: 'Finished', merged: 'Merged', empty: 'No changes', conflict: 'Conflicts', left: 'Not merged', failed: 'Failed', stopped: 'Stopped' }
type Row = SubView & { t?: ThreadSummary; word: string; dot: string; busy: boolean }
/** The sessions this one has split its work into, and what each is doing, until it has their results. After that they are only in the sidebar. */
export function SubSessions(p: { t: ThreadSummary }) {
  const t = p.t, [err, setErr] = createSignal('')
  const rows = createMemo(() => { const all = new Map(hub.state!.threads.map((x) => [x.id, x])); return t.subs.map((s): Row => {
    const c = s.threadId ? all.get(s.threadId) : undefined, busy = !!c?.run || s.status === 'running'
    return { ...s, t: c, busy: busy || s.status === 'queued', word: c?.run && c.waiting ? 'Needs you' : busy ? c?.run?.background ? 'Background' : 'Working' : WORDS[s.status], dot: c?.run && c.waiting ? 'wait' : busy ? 'on pulse' : ['failed', 'conflict', 'left'].includes(s.status) ? 'bad' : '' }
  }).filter((r) => r.busy || !r.told) })
  const busy = () => rows().filter((r) => r.busy).length, asks = createMemo(() => rows().filter((r) => r.word === 'Needs you')), done = () => rows().length - busy()
  /** Finished, but this session was stopped or failed, so nothing goes on by itself. */
  const held = () => !t.run && !t.resumes && !busy() && !!t.lastStatus && t.lastStatus !== 'completed' && t.subs.some((s) => !s.told)
  const act = (f: Promise<any>) => { setErr(''); f.then((r) => { if (r.stopped === false) setErr('The machine is offline. The stop request will be delivered when it returns.') }, (e) => setErr(e.message)) }
  const stop = (id: string | null) => act(api('POST', `/api/threads/${t.id}/subs/stop`, { id }))
  return <Show when={rows().length}><div class="subs">
    {/* One line until the user opens it, whatever happens in them. */}
    <Fold class="box" summary={<><Icon n="chev" /><b>Sub-sessions</b><span class="amt">{asks().length ? <span class="warn-t">{asks().length} {asks().length === 1 ? 'needs' : 'need'} you · </span> : ''}{done()} of {rows().length} finished</span></>}>
      <ul aria-label="Sub-sessions"><For each={rows()}>{(r) => <li><span class={'dot ' + r.dot} /><Show when={r.t} fallback={<span class="clip">{r.name}</span>}><A class="clip" href={'/s/' + r.threadId} title={r.t!.title} onClick={() => { if (r.word === 'Needs you') seek(r.threadId!) }}>{r.t!.title}</A></Show>
        <Show when={r.note}><small class="clip why" title={r.note!}>{r.note}</small></Show><small class={'push' + (r.dot === 'bad' ? ' del-t' : r.dot === 'wait' ? ' warn-t' : '')}>{r.word}</small>
        <Show when={r.busy}><button class="icon" aria-label={`Stop ${r.name}`} title="Stop" onClick={() => stop(r.id)}><Icon n="stop" /></button></Show></li>}</For></ul>
      <Show when={busy() > 1}><button class="quiet" onClick={() => stop(null)}>Stop all</button></Show>
    </Fold><Show when={held()}><div class="row held"><small>This session was stopped or has failed, so the results are waiting.</small><button class="line push" onClick={() => act(api('POST', `/api/threads/${t.id}/subs/collect`, {}))}>Merge and continue</button></div></Show><Err m={err()} />
    <Show when={asks()[0]?.t} keyed>{(c) => <Asked t={c} />}</Show></div></Show>
}
/** What a sub-session waits for, to be answered without going there. */
function Asked(p: { t: ThreadSummary }) {
  const [ask, setAsk] = createSignal<AskItem | null>(null), m = () => hub.state!.machines.find((m) => m.id === p.t.target.machineId)
  createEffect(on(() => p.t.seq, (seq) => {
    let live = true; onCleanup(() => { live = false })
    api('GET', `/api/threads/${p.t.id}/events?after=${Math.max(0, seq - 300)}`).then((r) => { if (!live) return; const a = turns(r.events).at(-1)?.items.findLast((i) => i.k === 'ask' && !i.decision); setAsk((was) => a?.k === 'ask' ? was?.b.approvalId === a.b.approvalId ? was : a : null) }, () => {})
  }))
  return <Show when={ask()} keyed>{(a) => <div class="asked"><small class="mut">{p.t.title} asks:</small><Ask thread={p.t.id} a={a} machine={p.t.label.machine} live={!!p.t.run} online={!!m()?.online} agent={cap(p.t.label.adapter)} /></div>}</Show>
}
