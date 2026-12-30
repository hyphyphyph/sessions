import { memo, useEffect, useRef, useState, type ReactNode } from 'react'
import type { FileDiff, TargetLabel } from '../protocol/index.ts'
const PATHS = {
  plus: 'M12 5v14M5 12h14', arrow: 'M12 19V5m-6 6 6-6 6 6', swap: 'M4 8h15l-4-4M20 16H5l4 4', host: 'M3 4h18v13H3zM8 21h8m-4-4v4', check: 'M4 12l5 5L20 6', folder: 'M3 6h7l2 3h9v11H3z', x: 'M6 6l12 12M6 18L18 6',
  menu: 'M4 6h16M4 12h16M4 18h16', logo: 'M4 6h16M4 12h12M4 18h7', cmd: 'M4 6l6 6-6 6m9 0h7', stop: 'M7 7h10v10H7z', down: 'M12 5v14m-6-6 6 6 6-6', more: 'M5 12h.01M12 12h.01M19 12h.01', pin: 'M9 4h6l-1 6 3 3H7l3-3zM12 13v7', diff: 'M12 4v10M7 9h10M7 20h10',
  search: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14M20 20l-4-4', hand: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18M12 8v5M12 16h.01', copy: 'M9 9h11v11H9zM15 9V4H4v11h5', panel: 'M3 5h18v14H3zM9 5v14',
}
export const Icon = ({ n }: { n: keyof typeof PATHS }) => <svg viewBox="0 0 24 24" aria-hidden="true"><path d={PATHS[n]} /></svg>
export const cap = (s: string) => s[0]!.toUpperCase() + s.slice(1)
export const labelText = (l: TargetLabel) => `${cap(l.adapter)} · ${l.profile} · ${l.machine}`

export function Copy({ text, label = 'Copy' }: { text: string; label?: string }) {
  const [ok, set] = useState(false)
  return <button className="copy" aria-label={label} title={label} onClick={() => navigator.clipboard?.writeText(text).then(() => { set(true); setTimeout(() => set(false), 1200) })}><Icon n={ok ? 'check' : 'copy'} /></button>
}

const LINES = 400
export const Diff = memo(function Diff({ f, open }: { f: FileDiff; open?: boolean }) {
  const [all, setAll] = useState(false), lines = f.diff.split('\n'), shown = all ? lines : lines.slice(0, LINES)
  return <details className="box" open={open}>
    <summary><span className="path" title={f.path}><bdi>{f.path}</bdi></span><span className="amt"><span className="add-t">+{f.additions}</span> <span className="del-t">−{f.deletions}</span></span></summary>
    <pre className="diff" tabIndex={0} aria-label={`Changes in ${f.path}`}>{shown.map((l, i) => <span key={i} className={l[0] === '+' ? 'add' : l[0] === '-' ? 'del' : l.startsWith('@@') ? 'hunk' : ''}>{l || ' '}</span>)}</pre>
    {lines.length > shown.length && <button className="wide" onClick={() => setAll(true)}>Show {lines.length - shown.length} more lines</button>}
  </details>
})

/** Dialog on desktop, bottom sheet on phones. Traps and restores focus. */
export function Sheet({ title, onClose, children, side }: { title: string; onClose: () => void; children: ReactNode; side?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null), close = useRef(onClose)
  close.current = onClose
  useEffect(() => {
    const d = ref.current!, back = document.activeElement as HTMLElement | null
    d.showModal()
    return () => { d.close(); if (back?.isConnected) back.focus() }
  }, [])
  return <dialog ref={ref} className={side ? 'side' : ''} aria-label={title} onCancel={(e) => { e.preventDefault(); close.current() }} onMouseDown={(e) => { if (e.target === ref.current) close.current() }}>
    <div className="sheet"><div className="row head"><h2>{title}</h2><button className="push icon" aria-label="Close" onClick={onClose}><Icon n="x" /></button></div>{children}</div>
  </dialog>
}
export const Err = ({ m }: { m: string }) => m ? <p className="err" role="alert">{m}</p> : null
