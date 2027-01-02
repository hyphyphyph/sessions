import { batch, createEffect, createSignal, on, onCleanup } from 'solid-js'
import { createStore, reconcile } from 'solid-js/store'
import type { Attachment, FromBrowser, MachineView, ProjectView, ScheduleView, ThreadEvent, ThreadSummary, ToBrowser } from '../protocol/index.ts'

export type State = { me: { id: string; name: string; email: string | null; isAdmin: boolean; csrf: string; /** The logins chosen before, the last one first. */ logins: string[] }; contact: string; threads: ThreadSummary[]; projects: ProjectView[]; schedules: ScheduleView[]; machines: MachineView[] }
let csrf = ''
export class ApiError extends Error { constructor(public status: number, m: string, /** All the hub said. */ public data: any = {}) { super(m) } }
export async function api<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  let r: Response
  try { r = await fetch(path, { method, headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), 'x-csrf-token': csrf }, body: body === undefined ? undefined : JSON.stringify(body) }) }
  catch { throw new ApiError(0, 'The hub cannot be reached. Your draft is safe here.') }
  const j = await r.json().catch(() => ({}))
  if (!r.ok) throw new ApiError(r.status, j.error ?? `The hub answered ${r.status}.`, j)
  return j
}
export async function upload(f: File): Promise<Attachment> {
  let r: Response
  try { r = await fetch('/api/attachments?name=' + encodeURIComponent(f.name), { method: 'POST', headers: { 'content-type': f.type || 'application/octet-stream', 'x-csrf-token': csrf }, body: f }) } catch { throw new ApiError(0, 'The hub cannot be reached. The file was not attached.') }
  const j = await r.json().catch(() => ({}))
  if (!r.ok) throw new ApiError(r.status, j.error ?? 'The file could not be attached.')
  return j
}
const PREFIX = 'sessions:'
export const local = {
  get: (k: string) => localStorage.getItem(PREFIX + k) ?? '',
  set: (k: string, v: string) => { v ? localStorage.setItem(PREFIX + k, v) : localStorage.removeItem(PREFIX + k) },
  clear: () => { for (const k of Object.keys(localStorage)) if (k.startsWith(PREFIX) && k !== PREFIX + 'theme') localStorage.removeItem(k) },
}

/** `more`: older events are still on the hub. */
export type Log = { events: ThreadEvent[]; ready: boolean; more: boolean }
const EMPTY: Log = { events: [], ready: false, more: false }

// One hub connection per page, so its state lives here rather than in a component. `hub.state` is patched in
// place by id: an object such as a thread keeps its identity across refreshes and only changed fields update.
const [hub, setHub] = createStore<{ state: State | null }>({ state: null })
const [auth, setAuth] = createSignal<'loading' | 'in' | 'out' | 'unreachable'>('loading'), [linked, setLinked] = createSignal(false)
const [shown, setShown] = createSignal<Log & { id: string | null }>({ ...EMPTY, id: null }), [removed, setRemoved] = createSignal<string | null>(null)
export { hub, auth, linked, removed }
/** The log of the open thread. Empty while another one is still the one being shown. */
export const log = (id: string): Log => shown().id === id ? shown() : EMPTY

const logs = new Map<string, Log>()
let ws: WebSocket | null = null, open: string | null = null, again = false, loading: Promise<void> | null = null

export const signedOut = () => batch(() => { logs.clear(); local.clear(); setHub('state', null); setShown({ ...EMPTY, id: null }); setAuth('out') })
/** Resolves once the state is at least as new as this call, also when a refresh was already under way. */
export function refresh() { if (loading) again = true; else loading = load(); return loading! }
async function load() {
  try {
    do {
      again = false
      const s = await api<State>('GET', '/api/state')
      csrf = s.me.csrf
      if (local.get('user') !== s.me.id) { local.clear(); local.set('user', s.me.id) }
      const ids = new Set(s.threads.map((t) => t.id))
      for (const id of logs.keys()) if (!ids.has(id)) logs.delete(id)
      batch(() => { setHub('state', reconcile(s)); setAuth('in') })
    } while (again)
  } catch (e: any) { if (e.status === 401) signedOut(); else setAuth((a) => a === 'loading' ? 'unreachable' : a) } finally { loading = null }
}

/** For terminals, which are not part of the state. */
export const tellHub = (m: FromBrowser) => { if (ws?.readyState === 1) ws.send(JSON.stringify(m)) }
type TermMessage = Extract<ToBrowser, { machineId: string }>
const terminals = new Set<(m: TermMessage) => void>()
export const onTerminal = (f: (m: TermMessage) => void) => { terminals.add(f); return () => { terminals.delete(f) } }

const subscribe = (id: string) => { if (ws?.readyState === 1) ws.send(JSON.stringify({ t: 'subscribe', threadId: id, after: logs.get(id)?.events.at(-1)?.seq ?? 0, recent: true })) }
function view(id: string | null) {
  if (open && open !== id && ws?.readyState === 1) ws.send(JSON.stringify({ t: 'unsubscribe', threadId: open }))
  open = id; clearTimeout(drawing); drawing = 0
  batch(() => { setRemoved(null); setShown({ ...((id && logs.get(id)) || EMPTY), ready: false, id }) })
  if (id) subscribe(id)
}
function receive(m: ToBrowser) {
  if ('machineId' in m) terminals.forEach((f) => f(m))
  else if (m.t === 'state') void refresh()
  else if (m.t === 'signed_out') signedOut()
  else if (m.t === 'removed') {
    logs.delete(m.threadId); for (const k of ['draft:', 'opts:', 'seen:']) local.set(k + m.threadId, '')
    if (open === m.threadId) batch(() => { setShown({ ...EMPTY, id: open }); setRemoved(m.threadId) })
    void refresh()
  } else {
    const l = logs.get(m.threadId) ?? EMPTY, last = l.events.at(-1)?.seq ?? 0
    const add = m.events.filter((x) => x.seq > last) // replay after a reconnect may overlap
    const n = { events: add.length ? [...l.events, ...add] : l.events, ready: l.ready || !!m.caughtUp, more: l.more || !!m.more }
    logs.set(m.threadId, n)
    // While catching up nothing is drawn until all of it is here. After that, quick successions are drawn together.
    if (open === m.threadId) { if (m.caughtUp) show(); else if (shown().ready && !drawing) drawing = window.setTimeout(show, Math.max(0, 50 - (performance.now() - drawn))) }
  }
}
let drawing = 0, drawn = 0
function show() {
  clearTimeout(drawing); drawing = 0; drawn = performance.now()
  const l = open && logs.get(open); if (l) setShown({ ...l, ready: true, id: open })
}
const asked = new Set<string>()
/** Fetches the part before what is here. */
export async function earlier(id: string) {
  const first = logs.get(id)?.events[0]?.seq
  if (!first || !logs.get(id)!.more || asked.has(id)) return
  asked.add(id)
  try {
    const r = await api<{ events: ThreadEvent[]; more: boolean }>('GET', `/api/threads/${id}/events?before=${first}`), l = logs.get(id)
    if (l?.events[0]?.seq !== first) return
    logs.set(id, { ...l, events: [...r.events, ...l.events], more: r.more && r.events.length > 0 })
    if (open === id) setShown((p) => ({ ...logs.get(id)!, ready: p.ready, id }))
  } finally { asked.delete(id) }
}
/** Fetches the recent part of a thread that is likely to be opened next, so that it is here by then. */
export async function preload(id: string) {
  if (logs.has(id) || asked.has(id) || auth() !== 'in') return
  asked.add(id)
  try { const r = await api<{ events: ThreadEvent[]; more: boolean }>('GET', `/api/threads/${id}/events?before=${2 ** 31 - 1}`); if (!logs.has(id) && auth() === 'in') logs.set(id, { ...r, ready: false }) } catch { /* opening it says what is wrong */ } finally { asked.delete(id) }
}
/** Loads the state and keeps the live connection for as long as the owner exists and the user is signed in. `id` is the thread to follow. */
export function connectHub(id: () => string | null) {
  void refresh()
  createEffect(() => { if (auth() === 'in') view(id()) })
  createEffect(on(auth, (a) => {
    if (a !== 'in') return
    let stop = false, wait = 400, timer = 0
    const connect = () => {
      const s = ws = new WebSocket(location.origin.replace(/^http/, 'ws') + '/api/live')
      s.onopen = () => { wait = 400; setLinked(true); void refresh(); if (open) subscribe(open) }
      s.onmessage = (e) => receive(JSON.parse(e.data))
      s.onclose = () => { if (ws !== s) return; batch(() => { setLinked(false); setShown((l) => ({ ...l, ready: false })) }); if (!stop) { timer = window.setTimeout(connect, wait); wait = Math.min(wait * 2, 15_000); void refresh() } }
    }
    connect()
    // The sessions used last are fetched while nothing else happens, one after the other, so that opening one needs no waiting.
    const ahead = window.setTimeout(async () => { for (const t of (hub.state?.threads ?? []).filter((t) => !t.archived).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 8)) { if (stop) return; await new Promise<void>((r) => 'requestIdleCallback' in window ? requestIdleCallback(() => r(), { timeout: 2000 }) : setTimeout(r, 200)); await preload(t.id) } }, 1000)
    const wake = () => { if (document.visibilityState === 'visible' && ws && ws.readyState > 1) { clearTimeout(timer); connect() } }
    document.addEventListener('visibilitychange', wake); window.addEventListener('online', wake)
    onCleanup(() => { stop = true; clearTimeout(timer); clearTimeout(ahead); document.removeEventListener('visibilitychange', wake); window.removeEventListener('online', wake); const s = ws; ws = null; setLinked(false); s?.close() })
  }))
}

export const actionId = () => 'a-' + (crypto.randomUUID?.() ?? Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join(''))
const [clock, setClock] = createSignal(0)
setInterval(() => setClock((n) => n + 1), 20_000)
/** The current time. Text that reads it is refreshed as time passes. */
export const now = () => { clock(); return Date.now() }
export function ago(t: number | null) {
  if (!t) return 'never'
  const s = Math.max(0, (now() - t) / 1000)
  return s < 60 ? 'just now' : s < 3600 ? `${Math.floor(s / 60)}m ago` : s < 86400 ? `${Math.floor(s / 3600)}h ago` : `${Math.floor(s / 86400)}d ago`
}
