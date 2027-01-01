import * as combobox from '@zag-js/combobox'
import { normalizeProps, useMachine } from '@zag-js/solid'
import { createEffect, createMemo, createSignal, createUniqueId, For, onCleanup, Show } from 'solid-js'
import type { ThreadSummary } from '../protocol/index.ts'
import { ago, api, hub, local } from './api.ts'
import { cap, Icon, Sheet, type IconName } from './ui.tsx'

export type Action = { id: string; label: string; icon: IconName; /** Only listed once something is typed. */ quiet?: boolean; hint?: string; key?: string; run: () => void }
type Row = { value: string; group: string; /** The name of the project, when the group is one. */ project?: string; label: string; hint: string; key?: string; icon?: IconName; dot?: string; run: () => void }
const mac = /Mac|iPhone|iPad/.test(navigator.platform)
export const mod = mac ? '⌘' : 'Ctrl+'
/** The shortcuts by name, as they are shown in tooltips, in the search and in the list of shortcuts. */
export const KEY = { find: mod + 'K', twice: 'Shift Shift', recent: mod + 'E', waiting: 'F2', here: mac ? '⌥Enter' : 'Alt+Enter', step: mac ? '⌥↑ ↓' : 'Alt+↑ ↓', write: 'Esc', keys: '?' }
export type Command = Exclude<keyof typeof KEY, 'twice' | 'step'> | 'next' | 'previous'
/** Which command a key press stands for. */
export function commandOf(e: KeyboardEvent): Command | null {
  const plain = !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey, m = (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey, k = e.key.toLowerCase()
  if (e.isComposing) return null
  if (m && k === 'k') return 'find'
  if (k === 'e' && !e.altKey && !e.shiftKey && (mac ? e.metaKey && !e.ctrlKey : e.ctrlKey)) return 'recent' // on a Mac, Ctrl+E is the end of the line
  if (plain && e.key === 'F2') return 'waiting'
  if (plain && e.key === 'Escape') return 'write'
  if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) return e.key === 'Enter' ? 'here' : e.key === 'ArrowDown' ? 'next' : e.key === 'ArrowUp' ? 'previous' : null
  return e.key === '?' && !(e.target as HTMLElement).closest('input,textarea,select') ? 'keys' : null
}
/** Calls back when Shift is tapped twice, with nothing else pressed or clicked between. */
export function onShiftTwice(run: () => void) {
  let down = false, last = -Infinity
  const press = (e: KeyboardEvent) => { down = e.key === 'Shift' && !e.ctrlKey && !e.altKey && !e.metaKey && (down || !e.repeat); if (!down) last = -Infinity }
  const release = (e: KeyboardEvent) => { if (e.key !== 'Shift' || !down) return; down = false; if (e.timeStamp - last < 400) { last = -Infinity; run() } else last = e.timeStamp }
  const click = () => { down = false; last = -Infinity }
  addEventListener('keydown', press, true); addEventListener('keyup', release, true); addEventListener('pointerdown', click, true); addEventListener('blur', click)
  onCleanup(() => { removeEventListener('keydown', press, true); removeEventListener('keyup', release, true); removeEventListener('pointerdown', click, true); removeEventListener('blur', click) })
}

// ---- what can be done here: each part of the page offers its own actions while it is there
const [offers, setOffers] = createSignal<{ order: number; list: () => Action[] }[]>([])
/** Lower `order` comes first. */
export function offer(order: number, list: () => Action[]) {
  const x = { order, list }; setOffers((l) => [...l, x].sort((a, b) => a.order - b.order)); onCleanup(() => setOffers((l) => l.filter((y) => y !== x)))
}
export const offered = () => offers().flatMap((x) => x.list())

// ---- sessions in the order they were last opened in this browser
const [visits, setVisits] = createSignal<string[]>((local.get('visits') || '').split(' ').filter(Boolean))
export const visited = (id: string) => { const l = [id, ...visits().filter((x) => x !== id)].slice(0, 40); setVisits(l); local.set('visits', l.join(' ')) }
function recent(all: ThreadSummary[]) { const at = new Map(visits().map((id, i) => [id, i])); return all.toSorted((a, b) => (at.get(a.id) ?? 99) - (at.get(b.id) ?? 99)) }

const KINDS = { find: ['Search', 'Search sessions and commands'], recent: ['Recent sessions', 'Recent sessions'], here: ['Actions', 'What do you want to do?'] } as const
/**
 * `find` looks for sessions by title at once and by content through the hub, and runs commands. `recent` lists sessions as they were
 * last opened, under their projects, with the previous one picked. `here` lists what can be done on this page.
 */
export function Palette(p: { kind: keyof typeof KINDS; actions: Action[]; /** The session on the page. */ at?: string; go: (id: string) => void; onClose: () => void }) {
  const [title, hint] = KINDS[p.kind], here = p.kind === 'here'
  const [q, setQ] = createSignal(''), [hits, setHits] = createSignal<{ q: string; l: ThreadSummary[] }>({ q: '', l: [] }), [pick, setPick] = createSignal<string | null>(null), w = createMemo(() => q().trim().toLowerCase())
  createEffect(() => {
    const x = w(); if (x.length < 2 || here) return
    let live = true; const t = setTimeout(() => api('GET', '/api/state?q=' + encodeURIComponent(x)).then((r) => { if (live) setHits({ q: x, l: r.threads }) }, () => { if (live) setHits({ q: x, l: [] }) }), 160)
    onCleanup(() => { live = false; clearTimeout(t) })
  })
  /** By when they were last opened, which the groups do not show. */
  const latest = createMemo(() => p.kind === 'recent' ? recent(hub.state?.threads ?? []) : [])
  const rows = createMemo(() => {
    const row = (t: ThreadSummary, group: string, project?: string): Row => ({ value: t.id, group, project, label: t.title, hint: `${project ? '' : `${t.project ?? 'No project'} · `}${t.label.machine} · ${t.waiting ? 'needs you' : t.run ? 'running' : ago(t.updatedAt)}`, dot: t.waiting ? 'wait' : t.run ? 'on' : '', run: () => p.go(t.id) })
    const all = here ? [] : p.kind === 'recent' ? latest() : hub.state?.threads ?? [], named = all.filter((t) => w() ? `${t.title} ${t.project ?? 'No project'} ${t.label.machine} ${t.label.profile} ${t.label.adapter}`.toLowerCase().includes(w()) : !t.archived).slice(0, w() ? 20 : p.kind === 'recent' ? 12 : 8), ids = new Set(named.map((t) => t.id))
    // The project used last comes first. The rows are in the order they are shown, which the arrow keys follow.
    const sessions = p.kind === 'recent' ? [...Map.groupBy(named, (t) => t.projectId ?? '')].flatMap(([id, l]) => l.map((t) => row(t, 'in:' + id, t.project ?? 'No project'))) : named.map((t) => row(t, 'Sessions'))
    return [...sessions, ...(w().length > 1 && !here && hits().q === w() ? hits().l.filter((t) => !ids.has(t.id)).map((t) => row(t, 'Found in the conversation')) : []),
      ...(p.kind === 'recent' ? [] : p.actions).filter((a) => (w() || !a.quiet) && a.label.toLowerCase().includes(w())).map((a): Row => ({ value: 'do:' + a.id, group: here ? 'Here' : 'Commands', label: a.label, hint: a.hint ?? '', key: a.key, icon: a.icon, run: a.run }))]
  })
  const groups = createMemo(() => [...Map.groupBy(rows(), (r) => r.group)])
  // Something is always picked, so Enter works at once. The first row, until another is chosen.
  const order = createMemo(() => { const l = new Set(rows().map((r) => r.value)); return latest().filter((t) => l.has(t.id)).map((t) => t.id) })
  const at = () => rows().some((r) => r.value === pick()) ? pick() : (p.kind === 'recent' && !w() ? order()[0] === p.at && order()[1] || order()[0] : rows()[0]?.value) ?? null
  // A key that is still held from opening this must not choose anything. The key that opened the recent sessions goes on to the next one.
  const keys = (e: KeyboardEvent) => {
    if (e.key === 'Enter' && e.repeat) { e.preventDefault(); e.stopPropagation() }
    else if (p.kind === 'recent' && commandOf(e) === 'recent') { e.preventDefault(); e.stopPropagation(); const l = order(), i = l.indexOf(at() ?? ''); if (l.length) setPick(l[(i + 1) % l.length]!) }
  }
  const id = createUniqueId(), items = createMemo(() => combobox.collection({ items: rows() }))
  const service = useMachine(combobox.machine as combobox.Machine<Row>, () => ({
    id, collection: items(), open: true, disableLayer: true, value: [], inputValue: q(), highlightedValue: at(), selectionBehavior: 'clear' as const, autoFocus: true, placeholder: hint,
    onInputValueChange: (e: { inputValue: string; reason?: string }) => { if (e.reason === 'input-change') { setPick(null); setQ(e.inputValue) } }, onHighlightChange: (e: { highlightedValue: string | null }) => { if (e.highlightedValue) setPick(e.highlightedValue) },
    onValueChange: (e: { value: string[] }) => { const r = rows().find((r) => r.value === e.value[0]); if (r) { p.onClose(); setTimeout(r.run) } }, // closing gives the focus back first, and then the action may move it
  })), box = createMemo(() => combobox.connect(service, normalizeProps))
  return <Sheet title={title} onClose={p.onClose} bare><div {...box().getRootProps()} ref={(e) => e.addEventListener('keydown', keys, true)}><input {...box().getInputProps()} class="find" aria-label={hint} />
    <div {...box().getContentProps()} class="found" aria-label="Results"><For each={groups()}>{([g, l]) => <div {...box().getItemGroupProps({ id: g })}><div {...box().getItemGroupLabelProps({ htmlFor: g })} class="label" classList={{ 'of-project': !!l[0]!.project }}><Show when={l[0]!.project} fallback={g}>{(name) => <><Icon n={g === 'in:' ? 'host' : 'folder'} /><span class="clip">{name()}</span></>}</Show></div>
      <For each={l}>{(r) => <div {...box().getItemProps({ item: r, persistFocus: true })}><Show when={r.icon} fallback={<Show when={r.dot}><span class={'dot ' + r.dot} /></Show>}><Icon n={r.icon!} /></Show><span class="clip">{r.label}</span><Show when={r.hint}><small class="clip push">{r.hint}</small></Show><Show when={r.key}><kbd class="push">{r.key}</kbd></Show></div>}</For></div>}</For>
      <Show when={!rows().length}><p class="mut pad" role="status">{w().length > 1 && !here && hits().q !== w() ? 'Searching…' : 'Nothing found.'}</p></Show></div></div></Sheet>
}

const KEYS: [string, [string, string][]][] = [
  ['Anywhere', [[`${KEY.twice}  or  ${KEY.find}`, 'Search sessions and commands'], [KEY.recent, 'Recent sessions. Enter goes back to the previous one'], [KEY.waiting, 'Next session that needs you'], [KEY.here, 'What you can do here: allow, answer, retry, copy'], [KEY.step, 'Previous or next session'], [KEY.write, 'Close what is open, or back to writing'], [KEY.keys, 'Show these shortcuts']]],
  ['In a terminal', [[KEY.twice, 'Search sessions and commands. All other keys go to the terminal'], ['Ctrl+Shift+C', 'Copy the selection']]],
  ['Writing', [['Enter', 'Send, or queue while a turn runs'], ['Shift+Enter', 'New line'], ['Shift+Tab', 'Plan first'], ['@', 'Mention a file'], ['/', 'Commands'], ['↑', 'Earlier prompts, in an empty box']]],
]
export function Shortcuts(p: { onClose: () => void }) {
  return <Sheet title="Keyboard shortcuts" onClose={p.onClose}><For each={KEYS}>{([g, l]) => <dl class="facts" aria-label={g}><For each={l}>{([k, v]) => <div><dt>{v}</dt><dd><kbd>{k}</kbd></dd></div>}</For></dl>}</For></Sheet>
}

// ---- notifications: opt-in, per browser, only while the app is open somewhere
export const canNotify = 'Notification' in window && 'serviceWorker' in navigator
export const notifying = () => canNotify && Notification.permission === 'granted' && local.get('notify') === '1'
export async function setNotify(on: boolean) { if (on && Notification.permission !== 'granted' && await Notification.requestPermission() !== 'granted') return false; local.set('notify', on ? '1' : ''); return on }
/** Tells the user when a session starts waiting or finishes while this tab is in the background. */
export function watchNotices() {
  const was = new Map<string, string>()
  createEffect(() => {
    for (const t of hub.state?.threads ?? []) {
      const now = t.waiting ? 'waiting' : t.resumes || (t.run && !t.run.background) ? 'running' : 'idle', before = was.get(t.id); was.set(t.id, now)
      if (!before || before === now || now === 'running' || !document.hidden || !notifying()) continue
      const body = now === 'waiting' ? `${cap(t.label.adapter)} needs your answer on ${t.label.machine}` : t.run?.background ? `Answered on ${t.label.machine}` : t.lastStatus === 'completed' ? `Finished on ${t.label.machine}` : `Stopped on ${t.label.machine}: ${t.lastStatus}`
      void navigator.serviceWorker.getRegistration().then((r) => r?.showNotification(t.title, { body, tag: t.id, icon: '/logo-192.png', data: '/s/' + t.id })).catch(() => {})
    }
  })
}
