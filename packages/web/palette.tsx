import { useEffect, useMemo, useState } from 'react'
import type { ThreadSummary } from '../protocol/index.ts'
import { ago, api, local, type State } from './api.ts'
import { cap, Icon, Sheet } from './ui.tsx'

export type Action = { id: string; label: string; icon: Parameters<typeof Icon>[0]['n']; run: () => void }
type Row = { key: string; group: string; label: string; hint: string; icon?: Action['icon']; dot?: string; run: () => void }
export const mod = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl+'

/** Finds sessions by title at once and by content through the hub, and runs commands. */
export function Palette({ s, actions, go, onClose }: { s: State; actions: Action[]; go: (id: string) => void; onClose: () => void }) {
  const [q, setQ] = useState(''), [hits, setHits] = useState<{ q: string; l: ThreadSummary[] }>({ q: '', l: [] }), [pick, setPick] = useState(0), w = q.trim().toLowerCase()
  useEffect(() => { if (w.length < 2) return; let live = true; const x = setTimeout(() => api('GET', '/api/state?q=' + encodeURIComponent(w)).then((r) => { if (live) setHits({ q: w, l: r.threads }) }, () => { if (live) setHits({ q: w, l: [] }) }), 160); return () => { live = false; clearTimeout(x) } }, [w])
  const rows = useMemo(() => {
    const row = (t: ThreadSummary, group: string): Row => ({ key: t.id, group, label: t.title, hint: `${t.project} · ${t.label.machine} · ${t.waiting ? 'needs you' : t.run ? 'running' : ago(t.updatedAt)}`, dot: t.waiting ? 'wait' : t.run ? 'on' : '', run: () => go(t.id) })
    const named = s.threads.filter((t) => w ? `${t.title} ${t.project} ${t.label.machine} ${t.label.profile} ${t.label.adapter}`.toLowerCase().includes(w) : !t.archived).slice(0, w ? 20 : 8), ids = new Set(named.map((t) => t.id))
    return [...named.map((t) => row(t, 'Sessions')), ...(w.length > 1 && hits.q === w ? hits.l.filter((t) => !ids.has(t.id)).map((t) => row(t, 'Found in the conversation')) : []),
      ...actions.filter((a) => a.label.toLowerCase().includes(w)).map((a): Row => ({ key: a.id, group: 'Commands', label: a.label, hint: '', icon: a.icon, run: a.run }))]
  }, [s, w, hits, actions, go])
  const at = Math.min(pick, rows.length - 1), choose = (r?: Row) => { if (r) { onClose(); r.run() } }
  return <Sheet title="Search" onClose={onClose} bare><input className="find" type="text" role="combobox" autoFocus autoComplete="off" aria-label="Search sessions and commands" aria-expanded="true" aria-controls="found" aria-activedescendant={rows.length ? 'found' + at : undefined} placeholder="Search sessions and commands" value={q}
    onChange={(e) => { setQ(e.target.value); setPick(0) }} onKeyDown={(e) => {
      if (e.nativeEvent.isComposing || !rows.length) return
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); setPick((at + (e.key === 'ArrowDown' ? 1 : rows.length - 1)) % rows.length) } else if (e.key === 'Enter') { e.preventDefault(); choose(rows[at]) }
    }} />
    <div className="found" id="found" role="listbox" aria-label="Results">{rows.map((r, i) => <div key={r.group + r.key} role="presentation">{r.group !== rows[i - 1]?.group && <div className="label" role="presentation">{r.group}</div>}
      <div id={'found' + i} role="option" aria-selected={i === at} ref={(e) => { if (i === at) e?.scrollIntoView({ block: 'nearest' }) }} onMouseMove={() => { if (i !== at) setPick(i) }} onClick={() => choose(r)}>{r.icon ? <Icon n={r.icon} /> : r.dot ? <span className={'dot ' + r.dot} /> : null}<span className="clip">{r.label}</span>{r.hint && <small className="clip push">{r.hint}</small>}</div></div>)}
      {!rows.length && <p className="mut pad" role="status">{w.length > 1 && hits.q !== w ? 'Searching…' : 'Nothing found.'}</p>}</div></Sheet>
}

const KEYS: [string, [string, string][]][] = [
  ['Anywhere', [[mod + 'K', 'Search sessions and commands'], ['Alt+↑ ↓', 'Previous or next session'], ['?', 'Show these shortcuts']]],
  ['Writing', [['Enter', 'Send, or queue while a turn runs'], ['Shift+Enter', 'New line'], ['Shift+Tab', 'Plan first'], ['@', 'Mention a file'], ['/', 'Commands'], ['↑', 'Earlier prompts, in an empty box']]],
]
export function Shortcuts({ onClose }: { onClose: () => void }) {
  return <Sheet title="Keyboard shortcuts" onClose={onClose}>{KEYS.map(([g, l]) => <dl className="facts" key={g} aria-label={g}>{l.map(([k, v]) => <div key={k}><dt>{v}</dt><dd><kbd>{k}</kbd></dd></div>)}</dl>)}</Sheet>
}

// ---- notifications: opt-in, per browser, only while the app is open somewhere
export const canNotify = 'Notification' in window && 'serviceWorker' in navigator
export const notifying = () => canNotify && Notification.permission === 'granted' && local.get('notify') === '1'
export async function setNotify(on: boolean) { if (on && Notification.permission !== 'granted' && await Notification.requestPermission() !== 'granted') return false; local.set('notify', on ? '1' : ''); return on }
/** Tells the user when a session starts waiting or finishes while this tab is in the background. */
export function useNotices(threads: ThreadSummary[] | undefined) {
  const [was] = useState(() => new Map<string, string>())
  useEffect(() => {
    for (const t of threads ?? []) {
      const now = t.waiting ? 'waiting' : t.run ? 'running' : 'idle', before = was.get(t.id); was.set(t.id, now)
      if (!before || before === now || now === 'running' || !document.hidden || !notifying()) continue
      const body = now === 'waiting' ? `${cap(t.label.adapter)} needs your answer on ${t.label.machine}` : t.lastStatus === 'completed' ? `Finished on ${t.label.machine}` : `Stopped on ${t.label.machine}: ${t.lastStatus}`
      void navigator.serviceWorker.getRegistration().then((r) => r?.showNotification(t.title, { body, tag: t.id, icon: '/icon-192.png', data: '/s/' + t.id })).catch(() => {})
    }
  }, [threads, was])
}
