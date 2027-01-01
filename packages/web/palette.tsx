import * as combobox from '@zag-js/combobox'
import { normalizeProps, useMachine } from '@zag-js/solid'
import { createEffect, createMemo, createSignal, createUniqueId, For, onCleanup, Show } from 'solid-js'
import type { ThreadSummary } from '../protocol/index.ts'
import { ago, api, hub, local } from './api.ts'
import { cap, Icon, Sheet, type IconName } from './ui.tsx'

export type Action = { id: string; label: string; icon: IconName; /** Only listed once something is typed. */ quiet?: boolean; run: () => void }
type Row = { value: string; group: string; label: string; hint: string; icon?: IconName; dot?: string; run: () => void }
export const mod = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl+'

/** Finds sessions by title at once and by content through the hub, and runs commands. */
export function Palette(p: { actions: Action[]; go: (id: string) => void; onClose: () => void }) {
  const [q, setQ] = createSignal(''), [hits, setHits] = createSignal<{ q: string; l: ThreadSummary[] }>({ q: '', l: [] }), [pick, setPick] = createSignal<string | null>(null), w = createMemo(() => q().trim().toLowerCase())
  createEffect(() => {
    const x = w(); if (x.length < 2) return
    let live = true; const t = setTimeout(() => api('GET', '/api/state?q=' + encodeURIComponent(x)).then((r) => { if (live) setHits({ q: x, l: r.threads }) }, () => { if (live) setHits({ q: x, l: [] }) }), 160)
    onCleanup(() => { live = false; clearTimeout(t) })
  })
  const rows = createMemo(() => {
    const row = (t: ThreadSummary, group: string): Row => ({ value: t.id, group, label: t.title, hint: `${t.project ?? 'No project'} · ${t.label.machine} · ${t.waiting ? 'needs you' : t.run ? 'running' : ago(t.updatedAt)}`, dot: t.waiting ? 'wait' : t.run ? 'on' : '', run: () => p.go(t.id) })
    const all = hub.state?.threads ?? [], named = all.filter((t) => w() ? `${t.title} ${t.project ?? 'No project'} ${t.label.machine} ${t.label.profile} ${t.label.adapter}`.toLowerCase().includes(w()) : !t.archived).slice(0, w() ? 20 : 8), ids = new Set(named.map((t) => t.id))
    return [...named.map((t) => row(t, 'Sessions')), ...(w().length > 1 && hits().q === w() ? hits().l.filter((t) => !ids.has(t.id)).map((t) => row(t, 'Found in the conversation')) : []),
      ...p.actions.filter((a) => (w() || !a.quiet) && a.label.toLowerCase().includes(w())).map((a): Row => ({ value: 'do:' + a.id, group: 'Commands', label: a.label, hint: '', icon: a.icon, run: a.run }))]
  })
  const groups = createMemo(() => [...Map.groupBy(rows(), (r) => r.group)])
  // Something is always picked, so Enter works at once. The first row, until another is chosen.
  const at = () => rows().some((r) => r.value === pick()) ? pick() : rows()[0]?.value ?? null
  const id = createUniqueId(), items = createMemo(() => combobox.collection({ items: rows() }))
  const service = useMachine(combobox.machine as combobox.Machine<Row>, () => ({
    id, collection: items(), open: true, disableLayer: true, value: [], inputValue: q(), highlightedValue: at(), selectionBehavior: 'clear' as const, autoFocus: true, placeholder: 'Search sessions and commands',
    onInputValueChange: (e: { inputValue: string; reason?: string }) => { if (e.reason === 'input-change') { setPick(null); setQ(e.inputValue) } }, onHighlightChange: (e: { highlightedValue: string | null }) => { if (e.highlightedValue) setPick(e.highlightedValue) },
    onValueChange: (e: { value: string[] }) => { const r = rows().find((r) => r.value === e.value[0]); if (r) { p.onClose(); r.run() } },
  })), box = createMemo(() => combobox.connect(service, normalizeProps))
  return <Sheet title="Search" onClose={p.onClose} bare><div {...box().getRootProps()}><input {...box().getInputProps()} class="find" aria-label="Search sessions and commands" />
    <div {...box().getContentProps()} class="found" aria-label="Results"><For each={groups()}>{([g, l]) => <div {...box().getItemGroupProps({ id: g })}><div {...box().getItemGroupLabelProps({ htmlFor: g })} class="label">{g}</div>
      <For each={l}>{(r) => <div {...box().getItemProps({ item: r, persistFocus: true })}><Show when={r.icon} fallback={<Show when={r.dot}><span class={'dot ' + r.dot} /></Show>}><Icon n={r.icon!} /></Show><span class="clip">{r.label}</span><Show when={r.hint}><small class="clip push">{r.hint}</small></Show></div>}</For></div>}</For>
      <Show when={!rows().length}><p class="mut pad" role="status">{w().length > 1 && hits().q !== w() ? 'Searching…' : 'Nothing found.'}</p></Show></div></div></Sheet>
}

const KEYS: [string, [string, string][]][] = [
  ['Anywhere', [[mod + 'K', 'Search sessions and commands'], ['Alt+↑ ↓', 'Previous or next session'], ['?', 'Show these shortcuts']]],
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
      const now = t.waiting ? 'waiting' : t.run ? 'running' : 'idle', before = was.get(t.id); was.set(t.id, now)
      if (!before || before === now || now === 'running' || !document.hidden || !notifying()) continue
      const body = now === 'waiting' ? `${cap(t.label.adapter)} needs your answer on ${t.label.machine}` : t.lastStatus === 'completed' ? `Finished on ${t.label.machine}` : `Stopped on ${t.label.machine}: ${t.lastStatus}`
      void navigator.serviceWorker.getRegistration().then((r) => r?.showNotification(t.title, { body, tag: t.id, icon: '/icon-192.png', data: '/s/' + t.id })).catch(() => {})
    }
  })
}
