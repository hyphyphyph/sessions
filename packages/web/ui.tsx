import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { FileDiff, MachineView, TargetLabel } from '../protocol/index.ts'
import { api } from './api.ts'
const PATHS = {
  plus: 'M12 5v14M5 12h14', arrow: 'M12 19V5m-6 6 6-6 6 6', swap: 'M4 8h15l-4-4M20 16H5l4 4', host: 'M3 4h18v13H3zM8 21h8m-4-4v4', check: 'M4 12l5 5L20 6', folder: 'M3 6h7l2 3h9v11H3z', x: 'M6 6l12 12M6 18L18 6',
  menu: 'M4 6h16M4 12h16M4 18h16', logo: 'M4 6h16M4 12h12M4 18h7', cmd: 'M4 6l6 6-6 6m9 0h7', stop: 'M7 7h10v10H7z', down: 'M12 5v14m-6-6 6 6 6-6', more: 'M5 12h.01M12 12h.01M19 12h.01', pin: 'M9 4h6l-1 6 3 3H7l3-3zM12 13v7', diff: 'M12 4v10M7 9h10M7 20h10',
  search: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14M20 20l-4-4', hand: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18M12 8v5M12 16h.01', copy: 'M9 9h11v11H9zM15 9V4H4v11h5', panel: 'M3 5h18v14H3zM9 5v14',
  image: 'M4 5h16v14H4zM4 16l5-5 4 4 2-2 5 5M15 9h.01', file: 'M6 3h8l4 4v14H6zM14 3v4h4', list: 'M9 6h11M9 12h11M9 18h11M4 6h.01M4 12h.01M4 18h.01', tune: 'M4 8h9M17 8h3M4 16h3M11 16h9M15 6v4M9 14v4', expand: 'M9 4H4v5M15 20h5v-5M4 4l6 6M20 20l-6-6', fold: 'M4 10h6V4M20 14h-6v6M10 10L4 4M14 14l6 6', clock: 'M12 4a8 8 0 1 0 0 16 8 8 0 0 0 0-16M12 8v4l3 2',
  shield: 'M12 3l7 3v5c0 5-3 8-7 10-4-2-7-5-7-10V6z', pen: 'M4 20l1-4L16 5l3 3L8 19zM14 7l3 3', bolt: 'M13 3L5 14h6l-1 7 8-11h-6z',
  trash: 'M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v5M14 11v5',
  edit: 'M4 20h4L19 9l-4-4L4 16zM13 7l4 4', globe: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18M3 12h18M12 3c5 5 5 13 0 18M12 3c-5 5-5 13 0 18', agent: 'M12 4a4 4 0 1 0 0 8 4 4 0 0 0 0-8M5 20c0-8 14-8 14 0', tool: 'M12 4l8 4v8l-8 4-8-4V8zM12 12l8-4M12 12L4 8M12 12v8', chev: 'M9 6l6 6-6 6', chevd: 'M6 9l6 6 6-6', up: 'M6 15l6-6 6 6', circle: 'M12 6a6 6 0 1 0 0 12 6 6 0 0 0 0-12', retry: 'M4 12a8 8 0 1 0 3-6M4 4v5h5', quote: 'M5 17c3-1 4-3 4-6H5V7h5M14 17c3-1 4-3 4-6h-4V7h5',
}
export const Icon = ({ n }: { n: keyof typeof PATHS }) => <svg viewBox="0 0 24 24" aria-hidden="true"><path d={PATHS[n]} /></svg>
export const cap = (s: string) => s[0]!.toUpperCase() + s.slice(1)
export const labelText = (l: TargetLabel) => `${cap(l.adapter)} · ${l.profile} · ${l.machine}`

/** Shown wherever a machine is used while its client differs from the hub's. */
export function UpdateNote({ m }: { m?: MachineView }) {
  const [err, setErr] = useState(''), u = m?.update
  if (!m || !u) return null
  const cmd = `curl -fsSL ${location.origin}/download/install.sh | sh && systemctl --user restart sessions`
  return <div className={'notice ' + (u.state === 'failed' ? 'error' : 'warn')} role="status" aria-label={`${m.name} update`}><Icon n="down" /><div className="grow">
    {u.state === 'manual' ? <><b>{m.name} needs an update.</b> The hub is newer. When nothing is running there, run this on it:<div className="codebox"><pre>{cmd}</pre><Copy text={cmd} label="Copy update command" /></div></>
      : u.state === 'failed' ? <><b>{m.name} could not be updated.</b> It keeps running the old version. {u.error}</>
      : u.state === 'waiting' ? <><b>{m.name} has an update ready.</b> It restarts by itself once nothing is running there.</>
      : u.state === 'restarting' ? <><b>{m.name} is restarting to finish an update.</b> It should reconnect in a few seconds.</>
      : <><b>{m.name} is being updated</b> to match the hub. You can keep working.</>}<Err m={err} /></div>
    {u.state === 'failed' && <button className="line" onClick={() => { setErr(''); api('POST', `/api/machines/${m.id}/update`, {}).catch((e) => setErr(e.message)) }}>Try again</button>}</div>
}

export function Copy({ text, label = 'Copy' }: { text: string; label?: string }) {
  const [ok, set] = useState(false)
  return <button className="copy" aria-label={label} title={label} onClick={() => navigator.clipboard?.writeText(text).then(() => { set(true); setTimeout(() => set(false), 1200) })}><Icon n={ok ? 'check' : 'copy'} /></button>
}

const LINES = 400
/** Adds old and new line numbers from the hunk headers. */
function number(lines: string[]) {
  let a = 0, b = 0
  return lines.map((l) => { const h = l.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)/); if (h) { a = +h[1]!; b = +h[2]!; return ['', '', l] as const } if (!a && !b) return ['', '', l] as const; if (l[0] === '+') return ['', b++, l] as const; if (l[0] === '-') return [a++, '', l] as const; if (l[0] === '\\') return ['', '', l] as const; return [a++, b++, l] as const })
}
export const Diff = memo(function Diff({ f, open, note }: { f: FileDiff; open?: boolean; note?: string }) {
  const [all, setAll] = useState(false), [shownOpen, setOpen] = useState(!!open), lines = useMemo(() => shownOpen ? number(f.diff.split('\n')) : [], [f.diff, shownOpen]), shown = all ? lines : lines.slice(0, LINES)
  return <details className="box" open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
    <summary><Icon n="edit" /><span className="path" title={f.path}><bdi>{f.path}</bdi></span><span className="amt">{note && <span className="mut">{note} · </span>}<span className="add-t">+{f.additions}</span> <span className="del-t">−{f.deletions}</span></span></summary>
    {shownOpen && <pre className="diff" tabIndex={0} aria-label={`Changes in ${f.path}`}>{shown.map(([a, b, l], i) => <span key={i} className={l[0] === '+' ? 'add' : l[0] === '-' ? 'del' : l.startsWith('@@') ? 'hunk' : ''}><i data-n={a} /><i data-n={b} /><code>{l || ' '}</code></span>)}</pre>}
    {lines.length > shown.length && <button className="wide" onClick={() => setAll(true)}>Show {lines.length - shown.length} more lines</button>}
  </details>
})

/** Dialog on desktop, bottom sheet on phones. Traps and restores focus. */
export function Sheet({ title, onClose, children, side, wide, bare }: { title: string; onClose: () => void; children: ReactNode; side?: boolean; wide?: boolean; bare?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null), close = useRef(onClose)
  close.current = onClose
  useEffect(() => {
    const d = ref.current!, back = document.activeElement as HTMLElement | null
    d.showModal()
    return () => { d.close(); if (back?.isConnected) back.focus() }
  }, [])
  return <dialog ref={ref} className={side ? 'side' : wide ? 'wide' : bare ? 'bare' : ''} aria-label={title} onCancel={(e) => { e.preventDefault(); close.current() }} onMouseDown={(e) => { if (e.target === ref.current) close.current() }}>
    <div className="sheet">{!bare && <div className="row head"><h2 className="clip">{title}</h2><button className="push icon" aria-label="Close" onClick={onClose}><Icon n="x" /></button></div>}{children}</div>
  </dialog>
}
export const Err = ({ m }: { m: string }) => m ? <p className="err" role="alert">{m}</p> : null
