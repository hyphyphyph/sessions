import * as menu from '@zag-js/menu'
import { normalizeProps, useMachine } from '@zag-js/solid'
import { createMemo, createSignal, createUniqueId, For, Show } from 'solid-js'
import { Portal } from 'solid-js/web'
import type { BoxRepo, MachineView, ProjectView, ThreadSummary } from '../protocol/index.ts'
import { api } from './api.ts'
import { n } from './branches.tsx'
import { boxState, inside, nameOf, noBoxes, reposWrong } from './repos.ts'
import { Copy, Err, Icon, Sheet, tell } from './ui.tsx'

const work = (r: BoxRepo) => [r.changed && n(r.changed, 'changed file'), r.ahead && n(r.ahead, 'unpushed commit')].filter(Boolean).join(' · ')

/** Says what is missing, with the command to run if there is one. */
export function BoxTrouble(p: { m: MachineView; children?: any }) {
  const parts = () => { const why = noBoxes(p.m) ?? '', x = why.match(/^(.*\brun:)\s*(\S.*)$/s); return x ? { text: x[1]!, cmd: x[2]! } : { text: why, cmd: '' } }
  return <Show when={noBoxes(p.m)}><div class="notice warn" role="status" aria-label={`Boxes on ${p.m.name}`}><Icon n="hand" /><div class="grow stack tight"><div><b>Boxes are not ready on {p.m.name}.</b> {parts().text}</div><Show when={parts().cmd}><div class="codebox"><pre>{parts().cmd}</pre><Copy text={parts().cmd} label="Copy command" /></div></Show>{p.children}</div></div></Show>
}

/** Only complains once the user is done writing. */
export function Repos(p: { value: string; onChange: (v: string) => void }) {
  const [left, setLeft] = createSignal(false)
  return <div class="stack tight"><label class="f">Repositories, one on each line<textarea class="edit short" aria-label="Repositories" spellcheck={false} autocapitalize="off" rows={3} placeholder="git@github.com:you/app.git" value={p.value} onBlur={() => setLeft(true)} onInput={(e) => { setLeft(false); p.onChange(e.target.value) }} /></label>
    <Err m={left() ? reposWrong(p.value) : ''} /><small>Each new box gets its own copy of them. Without any, a box starts empty.</small></div>
}
/** The public half of the SSH key that the boxes of a project use. */
export function PublicKey(p: { project: ProjectView }) {
  const [key, setKey] = createSignal(''), [err, setErr] = createSignal(''), load = () => { setErr(''); api<{ publicKey: string }>('GET', `/api/projects/${p.project.id}/key`).then((r) => setKey(r.publicKey.trim()), (e) => setErr(e.message)) }
  load()
  return <div class="stack tight"><Show when={key()} fallback={<Show when={err()} fallback={<small role="status">Reading the key…</small>}><div class="row"><Err m={err()} /><button type="button" class="line push" onClick={load}>Try again</button></div></Show>}><div class="codebox key"><pre aria-label="Public SSH key">{key()}</pre><Copy text={key()} label="Copy the key" /></div></Show>
    <small>Private repositories need this key, and an address that starts with git@ or ssh://. At GitHub, add it in the repository under Settings, Deploy keys. Allow write access if sessions should push. A deploy key works for one repository. For several, add it to your account under Settings, SSH and GPG keys.</small></div>
}

/** In the header: the repositories in the box, as they are now. */
export function BoxAt(p: { t: ThreadSummary; m?: MachineView; onOpen: () => void }) {
  const s = () => boxState(p.t, p.m), l = () => s()?.repos ?? [], one = () => l().length === 1 ? l()[0] : undefined, many = (f: (r: BoxRepo) => number) => l().filter((r) => f(r)).length
  const state = () => { const r = one(), c = r ? r.changed : many((r) => r.changed), a = r ? r.ahead : many((r) => r.ahead); return [c && `${c} changed`, a && `${a} unpushed`, s() && !s()!.running && 'stopped'].filter(Boolean).join(' · ') }
  return <button class="on-branch in-box" onClick={p.onOpen} title="What is in the box of this session"><Icon n="box" /><span class="sr">Box: </span>
    <Show when={one()} fallback={<span class="clip">{l().length ? `${l().length} repositories` : s() ? 'Empty box' : 'Box'}</span>}>{(r) => <><span class="clip desk">{nameOf(r())}</span><span class="desk turn-icon"><Icon n="branch" /></span><span class="clip">{r().branch ?? 'No branch'}</span></>}</Show><Show when={state()}><span class="state">· {state()}</span></Show></button>
}
const Rows = (p: { repos: BoxRepo[] }) => <ul class="projects repos"><For each={p.repos}>{(r) => <li class="branch"><Icon n="branch" /><div class="grow"><b class="clip" title={r.path}>{nameOf(r)}</b><small class="clip mut">{r.branch ?? 'No branch'}{inside(r.path) === nameOf(r) ? '' : ` · ${inside(r.path)}`}</small></div><small class={work(r) ? 'warn-t' : 'mut'}>{work(r) || 'All pushed'}</small></li>}</For></ul>
/** Ends what runs in a box. */
export const stopBox = (t: ThreadSummary) => api('POST', `/api/threads/${t.id}/box/stop`, {}).then(() => tell('The box is stopped. The next message starts it again.'))
export function BoxSheet(p: { t: ThreadSummary; m?: MachineView; onDiff: () => void; onClose: () => void }) {
  const s = () => boxState(p.t, p.m), [err, setErr] = createSignal('')
  return <Sheet title="Box of this session" onClose={p.onClose}><div class="stack real"><p class="mut">A box on {p.t.label.machine}, apart from the machine and from other sessions.</p>
    <Show when={s()?.repos.length} fallback={<p>{s() ? 'There are no repositories in it.' : 'The box is made or started with the next message.'}</p>}><Rows repos={s()!.repos} /></Show>
    <p class="mut">{[s() && !s()!.running ? 'It is stopped. The next message starts it again.' : s()?.ports.length ? `Programs in it listen on port ${[...s()!.ports].sort((a, b) => a - b).join(', ')}.` : '', p.m?.online ? '' : `${p.t.label.machine} is offline, so this may have changed.`].filter(Boolean).join(' ')}</p><Err m={err()} />
    <div class="actions"><Show when={s()?.running}><button class="line" disabled={!!p.t.run || !p.m?.online} title={p.t.run ? 'Stop the turn first' : undefined} onClick={() => stopBox(p.t).then(p.onClose, (e) => setErr(e.message))}>Stop the box</button></Show><button class="primary" disabled={!p.m?.online} onClick={p.onDiff}>Show changes</button></div></div></Sheet>
}
/** What goes with the box when it is deleted. */
export const Lost = (p: { repos: BoxRepo[] }) => <div class="real"><Rows repos={p.repos} /></div>

/** Opens what listens in the box, in a tab of its own. */
export function Previews(p: { t: ThreadSummary; m?: MachineView }) {
  const ports = createMemo(() => { const s = boxState(p.t, p.m); return p.t.preview && p.m?.online && s?.running ? [...s.ports].sort((a, b) => a - b) : [] }), url = (port: number | string) => p.t.preview!.replaceAll('{port}', String(port))
  const Face = () => <><Icon n="globe" /><span class="desk">Open preview</span></>
  return <Show when={ports().length}><Show when={ports().length > 1} fallback={<a class="btn quiet preview" href={url(ports()[0]!)} target="_blank" rel="noopener" aria-label="Open preview" title={`Port ${ports()[0]}, in a new tab`}><Face /></a>}><Ports ports={ports()} open={(x) => window.open(url(x), '_blank', 'noopener')}><Face /></Ports></Show></Show>
}
function Ports(p: { ports: number[]; open: (port: string) => void; children: any }) {
  const id = createUniqueId(), service = useMachine(menu.machine, () => ({ id, 'aria-label': 'Previews', positioning: { placement: 'bottom-end' as const, gutter: 6 }, onSelect: (e: { value: string }) => p.open(e.value) })), m = createMemo(() => menu.connect(service, normalizeProps))
  return <><button {...m().getTriggerProps()} class="quiet preview" aria-label="Open preview" title="Opens in a new tab">{p.children}<span class="desk turn-icon"><Icon n="chevd" /></span></button>
    <Show when={m().open}><Portal><div {...m().getPositionerProps()} class="over"><div {...m().getContentProps()} class="pop sheetlet levels ports"><h2 class="phone-only">Open preview</h2><For each={p.ports}>{(x) => <div {...m().getItemProps({ value: String(x) })} class="level"><Icon n="globe" /><span class="grow"><b>Port {x}</b></span></div>}</For></div></div></Portal></Show></>
}
