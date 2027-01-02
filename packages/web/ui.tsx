import * as checkbox from '@zag-js/checkbox'
import * as clipboard from '@zag-js/clipboard'
import * as collapsible from '@zag-js/collapsible'
import * as dialog from '@zag-js/dialog'
import * as radio from '@zag-js/radio-group'
import * as select from '@zag-js/select'
import { normalizeProps, useMachine } from '@zag-js/solid'
import { createEffect, createMemo, createSignal, createUniqueId, For, Match, on, onCleanup, Show, Switch, type JSX } from 'solid-js'
import { Portal } from 'solid-js/web'
import type { FileDiff, MachineView, Profile, TargetLabel } from '../protocol/index.ts'
import { api, hub } from './api.ts'
const PATHS = {
  plus: 'M12 5v14M5 12h14', arrow: 'M12 19V5m-6 6 6-6 6 6', swap: 'M4 8h15l-4-4M20 16H5l4 4', host: 'M3 4h18v13H3zM8 21h8m-4-4v4', term: 'M3 4h18v16H3zM7 9l3 3-3 3m6 0h4', check: 'M4 12l5 5L20 6', folder: 'M3 6h7l2 3h9v11H3z', x: 'M6 6l12 12M6 18L18 6',
  menu: 'M4 6h16M4 12h16M4 18h16', cmd: 'M4 6l6 6-6 6m9 0h7', stop: 'M7 7h10v10H7z', down: 'M12 5v14m-6-6 6 6 6-6', more: 'M5 12h.01M12 12h.01M19 12h.01', pin: 'M9 4h6l-1 6 3 3H7l3-3zM12 13v7', diff: 'M12 4v10M7 9h10M7 20h10',
  search: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14M20 20l-4-4', hand: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18M12 8v5M12 16h.01', copy: 'M9 9h11v11H9zM15 9V4H4v11h5', panel: 'M3 5h18v14H3zM9 5v14',
  clip: 'M20 11l-8.5 8.5a5 5 0 0 1-7-7L13 4a3.3 3.3 0 0 1 4.7 4.7l-8.5 8.5a1.7 1.7 0 0 1-2.4-2.4L14 7.5', image: 'M4 5h16v14H4zM4 16l5-5 4 4 2-2 5 5M15 9h.01', file: 'M6 3h8l4 4v14H6zM14 3v4h4', list: 'M9 6h11M9 12h11M9 18h11M4 6h.01M4 12h.01M4 18h.01', tune: 'M4 8h9M17 8h3M4 16h3M11 16h9M15 6v4M9 14v4', expand: 'M9 4H4v5M15 20h5v-5M4 4l6 6M20 20l-6-6', fold: 'M4 10h6V4M20 14h-6v6M10 10L4 4M14 14l6 6', clock: 'M12 4a8 8 0 1 0 0 16 8 8 0 0 0 0-16M12 8v4l3 2',
  box: 'M4 8l8-4 8 4v8l-8 4-8-4zM4 8l8 4 8-4M12 12v8',
  shield: 'M12 3l7 3v5c0 5-3 8-7 10-4-2-7-5-7-10V6z', pen: 'M4 20l1-4L16 5l3 3L8 19zM14 7l3 3', bolt: 'M13 3L5 14h6l-1 7 8-11h-6z',
  home: 'M4 11l8-7 8 7v9H4zM10 20v-6h4v6', back: 'M19 12H5m6-6-6 6 6 6', branch: 'M7 9v6M7 5a2 2 0 1 0 0 4 2 2 0 0 0 0-4M7 15a2 2 0 1 0 0 4 2 2 0 0 0 0-4M17 5a2 2 0 1 0 0 4 2 2 0 0 0 0-4M17 9c0 4-10 2-10 6',
  gauge: 'M5 19a9 9 0 1 1 14 0M12 14l4-5',
  cog: 'M10.5 5.6L10.7 2.9L13.3 2.9L13.5 5.6L15.5 6.4L17.5 4.7L19.3 6.5L17.6 8.5L18.4 10.5L21.1 10.7L21.1 13.3L18.4 13.5L17.6 15.5L19.3 17.5L17.5 19.3L15.5 17.6L13.5 18.4L13.3 21.1L10.7 21.1L10.5 18.4L8.5 17.6L6.5 19.3L4.7 17.5L6.4 15.5L5.6 13.5L2.9 13.3L2.9 10.7L5.6 10.5L6.4 8.5L4.7 6.5L6.5 4.7L8.5 6.4zM12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6',
  archive: 'M3 4h18v5H3zM5 9v11h14V9M10 13h4', unarchive: 'M3 4h18v5H3zM5 9v11h14V9M12 18v-6m-3 3 3-3 3 3',
  flask: 'M9 3h6M10 3v6L5 18a2 2 0 0 0 2 3h10a2 2 0 0 0 2-3l-5-9V3M7.5 15h9', commit: 'M12 8.500a3.500 3.500 0 1 0 0 7 3.500 3.500 0 0 0 0-7M3 12h5M16 12h5', push: 'M12 20V8m-5 5 5-5 5 5M5 4h14',
  trash: 'M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v5M14 11v5',
  edit: 'M4 20h4L19 9l-4-4L4 16zM13 7l4 4', globe: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18M3 12h18M12 3c5 5 5 13 0 18M12 3c-5 5-5 13 0 18', agent: 'M12 4a4 4 0 1 0 0 8 4 4 0 0 0 0-8M5 20c0-8 14-8 14 0', tool: 'M12 4l8 4v8l-8 4-8-4V8zM12 12l8-4M12 12L4 8M12 12v8', chev: 'M9 6l6 6-6 6', chevd: 'M6 9l6 6 6-6', up: 'M6 15l6-6 6 6', circle: 'M12 6a6 6 0 1 0 0 12 6 6 0 0 0 0-12', retry: 'M4 12a8 8 0 1 0 3-6M4 4v5h5', quote: 'M5 17c3-1 4-3 4-6H5V7h5M14 17c3-1 4-3 4-6h-4V7h5',
}
export type IconName = keyof typeof PATHS
export const Icon = (p: { n: IconName }) => <svg viewBox="0 0 24 24" aria-hidden="true"><path d={PATHS[p.n]} /></svg>
export const cap = (s: string) => s[0]!.toUpperCase() + s.slice(1)
export const labelText = (l: TargetLabel) => `${cap(l.adapter)} · ${l.profile} · ${l.machine}`

/** Shown wherever a machine is used while its client differs from the hub's. */
export function UpdateNote(p: { m?: MachineView }) {
  const [err, setErr] = createSignal(''), cmd = `curl -fsSL ${location.origin}/download/install.sh | sh && systemctl --user restart jibjarb`
  const u = () => p.m!.update!, name = () => p.m!.name
  return <Show when={p.m?.update}><div class={'notice ' + (u().state === 'failed' ? 'error' : 'warn')} role="status" aria-label={`${name()} update`}><Icon n="down" /><div class="grow">
    <Switch fallback={<><b>{name()} is being updated</b> to match the hub. You can keep working.</>}>
      <Match when={u().state === 'manual'}><b>{name()} needs an update.</b> The hub is newer. When nothing is running there, run this on it:<div class="codebox"><pre>{cmd}</pre><Copy text={cmd} label="Copy update command" /></div></Match>
      <Match when={u().state === 'failed'}><b>{name()} could not be updated.</b> It keeps running the old version. {u().error}</Match>
      <Match when={u().state === 'waiting'}><b>{name()} has an update ready.</b> It restarts by itself once that cuts nothing short there, such as an open terminal.</Match>
      <Match when={u().state === 'restarting'}><b>{name()} is restarting to finish an update.</b> It should reconnect in a few seconds.</Match>
    </Switch><Err m={err()} /></div>
    <Show when={u().state === 'failed'}><button class="line" onClick={() => { setErr(''); api('POST', `/api/machines/${p.m!.id}/update`, {}).catch((e) => setErr(e.message)) }}>Try again</button></Show></div></Show>
}

export function Copy(p: { text: string; label?: string }) {
  const label = () => p.label ?? 'Copy', service = useMachine(clipboard.machine, () => ({ id: createUniqueId(), value: p.text, timeout: 1200, translations: { triggerLabel: label } }))
  const clip = createMemo(() => clipboard.connect(service, normalizeProps))
  return <button {...clip().getTriggerProps()} class="copy" title={label()}><Icon n={clip().copied ? 'check' : 'copy'} /></button>
}

/** A section that opens and closes. `open` sets the state whenever it changes; in between, the user decides. `bare` leaves out the heading. */
export function Fold(p: { summary: JSX.Element; children: JSX.Element; open?: boolean; onOpen?: (v: boolean) => void; bare?: boolean; class?: string; style?: JSX.CSSProperties; head?: string; body?: string }) {
  const id = createUniqueId(), [open, setOpen] = createSignal(!!p.open)
  createEffect(on(createMemo(() => !!p.open), (v) => setOpen(v), { defer: true })) // the memo matters: without it, any update to what `open` is read from would undo the user's choice
  const service = useMachine(collapsible.machine, () => ({ id, open: open(), onOpenChange: (e: { open: boolean }) => { setOpen(e.open); p.onOpen?.(e.open) } })), fold = createMemo(() => collapsible.connect(service, normalizeProps))
  return <div {...fold().getRootProps()} class={p.class} style={p.style}><Show when={!p.bare}><button {...fold().getTriggerProps()} class={p.head ?? 'summary'}>{p.summary}</button></Show><div {...fold().getContentProps()} class={p.body}><Show when={fold().visible}>{p.children}</Show></div></div>
}

export type Choice = { value: string; label: string }
export function Select(p: { label: string; value: string; items: Choice[]; onChange: (v: string) => void; disabled?: boolean }) {
  const id = createUniqueId(), items = createMemo(() => select.collection({ items: p.items }))
  const service = useMachine(select.machine as select.Machine<Choice>, () => ({ id, collection: items(), value: p.items.some((x) => x.value === p.value) ? [p.value] : [], disabled: p.disabled, positioning: { strategy: 'fixed' as const, sameWidth: true, gutter: 4 }, onValueChange: (e: { value: string[] }) => { if (e.value[0] !== undefined && e.value[0] !== p.value) p.onChange(e.value[0]) } }))
  const sel = createMemo(() => select.connect(service, normalizeProps))
  return <div {...sel().getRootProps()} class="f"><label {...sel().getLabelProps()}>{p.label}</label>
    <button {...sel().getTriggerProps()} class="select"><span class="clip">{p.items.find((x) => x.value === p.value)?.label ?? ''}</span><Icon n="chevd" /></button>
    <Show when={sel().open}><div {...sel().getPositionerProps()}><div {...sel().getContentProps()} class="options">
      <For each={p.items}>{(x) => <div {...sel().getItemProps({ item: x })}><span class="clip" title={x.label}>{x.label}</span><Show when={x.value === p.value}><Icon n="check" /></Show></div>}</For></div></div></Show></div>
}

const alias = (id: string) => /^[a-z]+$/.test(id) ? cap(id) : id
/** The models of a login by name, the default first. An older daemon only knows their ids. */
export const modelChoices = (p?: Profile) => {
  const usual = p?.defaultModel?.name
  return [{ value: '', label: usual ? `Default · ${usual}` : 'Default', usual, about: usual && 'Used unless you choose another', older: false }, ...(p?.models ?? []).map((id) => { const m = p!.modelInfo?.find((m) => m.id === id); return { value: id, label: m?.name ?? alias(id), usual: undefined, about: m?.about, older: !!m?.older } })]
}
/** The name of a model that ran, from what the machines report. */
export const modelName = (id: string) => { for (const m of hub.state?.machines ?? []) for (const p of m.inventory?.profiles ?? []) { const x = p.modelInfo?.find((x) => x.resolved === id || x.id === id); if (x) return x.name } return id }

/** One choice out of several. The children of an item draw it; `mark` adds the usual circle. */
export function Radios<T extends { value: string }>(p: { label: JSX.Element; value: string | null; items: readonly T[]; onChange: (v: string) => void; class?: string; item?: string; mark?: boolean; disabled?: boolean; children: (x: T, on: () => boolean) => JSX.Element }) {
  const id = createUniqueId(), service = useMachine(radio.machine, () => ({ id, value: p.value, disabled: p.disabled, onValueChange: (e: { value: string | null }) => { if (e.value !== null) p.onChange(e.value) } }))
  const group = createMemo(() => radio.connect(service, normalizeProps))
  return <div {...group().getRootProps()} class={p.class}><div {...group().getLabelProps()} class="legend">{p.label}</div>
    <For each={p.items}>{(x) => { const on = () => p.value === x.value
      return <label {...group().getItemProps({ value: x.value })} class={(p.item ?? '') + (on() ? ' on' : '')}><input {...group().getItemHiddenInputProps({ value: x.value })} /><Show when={p.mark}><span {...group().getItemControlProps({ value: x.value })} class="mark-box round" /></Show><span {...group().getItemTextProps({ value: x.value })} class="grow">{p.children(x, on)}</span></label> }}</For></div>
}

export function Check(p: { checked: boolean; onChange: (v: boolean) => void; disabled?: boolean; class?: string; children: JSX.Element }) {
  const id = createUniqueId(), service = useMachine(checkbox.machine, () => ({ id, checked: p.checked, disabled: p.disabled, onCheckedChange: (e: { checked: boolean | 'indeterminate' }) => p.onChange(e.checked === true) }))
  const box = createMemo(() => checkbox.connect(service, normalizeProps))
  return <label {...box().getRootProps()} class={p.class ?? 'chk'}><input {...box().getHiddenInputProps()} /><span {...box().getControlProps()} class="mark-box"><Show when={p.checked}><Icon n="check" /></Show></span><span {...box().getLabelProps()} class="grow row">{p.children}</span></label>
}

const LINES = 400
/** Adds old and new line numbers from the hunk headers. */
function number(lines: string[]) {
  let a = 0, b = 0
  return lines.map((l) => { const h = l.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)/); if (h) { a = +h[1]!; b = +h[2]!; return ['', '', l] as const } if (!a && !b) return ['', '', l] as const; if (l[0] === '+') return ['', b++, l] as const; if (l[0] === '-') return [a++, '', l] as const; if (l[0] === '\\') return ['', '', l] as const; return [a++, b++, l] as const })
}
function Lines(p: { f: FileDiff }) {
  const [all, setAll] = createSignal(false), lines = createMemo(() => number(p.f.diff.split('\n'))), rest = () => all() ? 0 : Math.max(0, lines().length - LINES)
  return <><pre class="diff" tabIndex={0} aria-label={`Changes in ${p.f.path}`}><For each={all() ? lines() : lines().slice(0, LINES)}>{([a, b, l]) => <span class={l[0] === '+' ? 'add' : l[0] === '-' ? 'del' : l.startsWith('@@') ? 'hunk' : ''}><i data-n={a} /><i data-n={b} /><code>{l || ' '}</code></span>}</For></pre>
    <Show when={rest()}><button class="wide" onClick={() => setAll(true)}>Show {rest()} more lines</button></Show></>
}
export function Diff(p: { f: FileDiff; open?: boolean; note?: string }) {
  return <Fold class="box" open={p.open} summary={<><Icon n="edit" /><span class="path" title={p.f.path}><bdi>{p.f.path}</bdi></span><span class="amt"><Show when={p.note}><span class="mut">{p.note} · </span></Show><span class="add-t">+{p.f.additions}</span> <span class="del-t">−{p.f.deletions}</span></span></>}><Lines f={p.f} /></Fold>
}

/** Dialog on desktop, bottom sheet on phones. Open while it is mounted; traps and restores focus. */
export function Sheet(p: { title: string; onClose: () => void; children: JSX.Element; side?: boolean; wide?: boolean; bare?: boolean }) {
  const id = createUniqueId(), service = useMachine(dialog.machine, () => ({ id, open: true, 'aria-label': p.title, preventScroll: false, onOpenChange: (e: { open: boolean }) => { if (!e.open) p.onClose() } }))
  const box = createMemo(() => dialog.connect(service, normalizeProps))
  return <Portal><div {...box().getBackdropProps()} class="backdrop" /><div {...box().getPositionerProps()} class={'dialog' + (p.side ? ' side' : p.wide ? ' wide' : p.bare ? ' bare' : '')}>
    <div {...box().getContentProps()} class="sheet"><Show when={!p.bare}><div class="row head"><h2 class="clip">{p.title}</h2><button {...box().getCloseTriggerProps()} class="push icon" aria-label="Close"><Icon n="x" /></button></div></Show>{p.children}</div>
  </div></Portal>
}
/** Whether the page has room for something beside the text. */
export const [broad, setBroad] = createSignal(false)
/** Watches how wide the page is, which also depends on the sidebar. */
export const measure = (e: HTMLElement) => { const o = new ResizeObserver(() => setBroad(e.clientWidth >= 960)); setBroad(e.clientWidth >= 960); o.observe(e); onCleanup(() => o.disconnect()) }
const [said, setSaid] = createSignal(''); let fade = 0
/** Says something for a moment at the bottom of the page. */
export const tell = (s: string) => { clearTimeout(fade); setSaid(s); fade = window.setTimeout(() => setSaid(''), 2500) }
export const Told = () => <div class="float told" role="status">{said()}</div>
export const sheetOpen = () => !!document.querySelector('.sheet[data-state=open]')
export const Err = (p: { m?: string }) => <Show when={p.m}><p class="err" role="alert">{p.m}</p></Show>
