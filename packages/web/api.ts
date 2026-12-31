import { useCallback, useEffect, useRef, useState } from 'react'
import type { Attachment, MachineView, ThreadEvent, ThreadSummary, ToBrowser } from '../protocol/index.ts'

export type State = { me: { id: string; name: string; email: string | null; isAdmin: boolean; csrf: string }; contact: string; threads: ThreadSummary[]; machines: MachineView[] }
let csrf = ''
export class ApiError extends Error { constructor(public status: number, m: string) { super(m) } }
export async function api<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  let r: Response
  try { r = await fetch(path, { method, headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), 'x-csrf-token': csrf }, body: body === undefined ? undefined : JSON.stringify(body) }) }
  catch { throw new ApiError(0, 'The hub cannot be reached. Your draft is safe here.') }
  const j = await r.json().catch(() => ({}))
  if (!r.ok) throw new ApiError(r.status, j.error ?? `The hub answered ${r.status}.`)
  return j
}
export async function upload(f: File): Promise<Attachment> {
  let r: Response
  try { r = await fetch('/api/attachments?name=' + encodeURIComponent(f.name || 'image'), { method: 'POST', headers: { 'content-type': f.type, 'x-csrf-token': csrf }, body: f }) } catch { throw new ApiError(0, 'The hub cannot be reached. The image was not attached.') }
  const j = await r.json().catch(() => ({}))
  if (!r.ok) throw new ApiError(r.status, j.error ?? 'The image could not be attached.')
  return j
}
const PREFIX = 'sessions:'
export const local = {
  get: (k: string) => localStorage.getItem(PREFIX + k) ?? '',
  set: (k: string, v: string) => { v ? localStorage.setItem(PREFIX + k, v) : localStorage.removeItem(PREFIX + k) },
  clear: () => { for (const k of Object.keys(localStorage)) if (k.startsWith(PREFIX) && k !== PREFIX + 'theme') localStorage.removeItem(k) },
}

export type Log = { events: ThreadEvent[]; ready: boolean }
export function useHub() {
  const [state, setState] = useState<State | null>(null), [auth, setAuth] = useState<'loading' | 'in' | 'out' | 'unreachable'>('loading')
  const [link, setLink] = useState<'on' | 'off'>('off'), [log, setLog] = useState<Log>({ events: [], ready: false }), [removed, setRemoved] = useState<string | null>(null)
  const logs = useRef(new Map<string, Log>()), ws = useRef<WebSocket | null>(null), open = useRef<string | null>(null), again = useRef(false), loading = useRef(false)

  const signedOut = useCallback(() => { logs.current.clear(); local.clear(); setState(null); setLog({ events: [], ready: false }); setAuth('out') }, [])
  const refresh = useCallback(async () => {
    if (loading.current) { again.current = true; return }
    loading.current = true
    try {
      do {
        again.current = false
        const s = await api<State>('GET', '/api/state')
        csrf = s.me.csrf
        if (local.get('user') !== s.me.id) { local.clear(); local.set('user', s.me.id) }
        const ids = new Set(s.threads.map((t) => t.id))
        for (const id of logs.current.keys()) if (!ids.has(id)) logs.current.delete(id)
        setState(s); setAuth('in')
      } while (again.current)
    } catch (e: any) { if (e.status === 401) signedOut(); else setAuth((a) => a === 'loading' ? 'unreachable' : a) } finally { loading.current = false }
  }, [signedOut])

  const subscribe = useCallback((id: string) => {
    const l = logs.current.get(id)
    if (ws.current?.readyState === 1) ws.current.send(JSON.stringify({ t: 'subscribe', threadId: id, after: l?.events.at(-1)?.seq ?? 0 }))
  }, [])
  const view = useCallback((id: string | null) => {
    if (open.current && open.current !== id && ws.current?.readyState === 1) ws.current.send(JSON.stringify({ t: 'unsubscribe', threadId: open.current }))
    open.current = id; setRemoved(null)
    const l = id ? logs.current.get(id) : undefined
    setLog(l ? { ...l, ready: false } : { events: [], ready: false })
    if (id) subscribe(id)
  }, [subscribe])

  useEffect(() => { void refresh() }, [refresh])
  useEffect(() => {
    if (auth !== 'in') return
    let stop = false, wait = 400, timer = 0
    const connect = () => {
      const s = ws.current = new WebSocket(location.origin.replace(/^http/, 'ws') + '/api/live')
      s.onopen = () => { wait = 400; setLink('on'); void refresh(); if (open.current) subscribe(open.current) }
      s.onmessage = (e) => {
        const m = JSON.parse(e.data) as ToBrowser
        if (m.t === 'state') void refresh()
        else if (m.t === 'signed_out') signedOut()
        else if (m.t === 'removed') { logs.current.delete(m.threadId); for (const k of ['draft:', 'opts:', 'seen:']) local.set(k + m.threadId, ''); if (open.current === m.threadId) { setLog({ events: [], ready: false }); setRemoved(m.threadId) } void refresh() }
        else {
          const l = logs.current.get(m.threadId) ?? { events: [], ready: false }, last = l.events.at(-1)?.seq ?? 0
          const add = m.events.filter((x) => x.seq > last) // replay after a reconnect may overlap
          const n = { events: add.length ? [...l.events, ...add] : l.events, ready: l.ready || !!m.caughtUp }
          logs.current.set(m.threadId, n)
          if (open.current === m.threadId) setLog((p) => ({ events: n.events, ready: p.ready || !!m.caughtUp }))
        }
      }
      s.onclose = () => { if (ws.current !== s) return; setLink('off'); setLog((l) => ({ ...l, ready: false })); if (!stop) { timer = window.setTimeout(connect, wait); wait = Math.min(wait * 2, 15_000); void refresh() } }
    }
    connect()
    const wake = () => { if (document.visibilityState === 'visible' && ws.current && ws.current.readyState > 1) { clearTimeout(timer); connect() } }
    document.addEventListener('visibilitychange', wake); window.addEventListener('online', wake)
    return () => { stop = true; clearTimeout(timer); document.removeEventListener('visibilitychange', wake); window.removeEventListener('online', wake); const s = ws.current; ws.current = null; s?.close() }
  }, [auth, refresh, subscribe, signedOut])
  return { state, auth, link, log, removed, view, refresh, signedOut }
}
export const actionId = () => 'a-' + (crypto.randomUUID?.() ?? Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join(''))
export function ago(t: number | null) {
  if (!t) return 'never'
  const s = Math.max(0, (Date.now() - t) / 1000)
  return s < 60 ? 'just now' : s < 3600 ? `${Math.floor(s / 60)}m ago` : s < 86400 ? `${Math.floor(s / 3600)}h ago` : `${Math.floor(s / 86400)}d ago`
}
