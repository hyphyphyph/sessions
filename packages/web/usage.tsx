import * as progress from '@zag-js/progress'
import { normalizeProps, useMachine } from '@zag-js/solid'
import { createMemo, createRoot, createSignal, createUniqueId, For, onMount, Show, type JSX } from 'solid-js'
import type { Limits, LimitWindow, Profile } from '../protocol/index.ts'
import { ago, api, hub, local, now } from './api.ts'
import { cap, Err, Icon, Sheet } from './ui.tsx'

/** A window that has ended since it was read says nothing about the present one. */
const ended = (w: LimitWindow) => !!w.resetsAt && w.resetsAt <= now()
/** The limit that will stop this login first. Those for one model only leave the others usable. */
export const tightest = (l?: Limits) => l?.windows.filter((w) => !w.model && !ended(w)).sort((a, b) => b.percent - a.percent)[0]
type Account = { key: string; name: string; machines: string[]; ids: string[]; /** Machine and login, as `machine:login`. */ logins: string[]; p: Profile; limits?: Limits }
/** Each account once, with every machine it is signed in on and the newest numbers. */
export const accounts = createRoot(() => createMemo(list))
function list(): Account[] {
  const all = new Map<string, Account & { labels: Set<string> }>()
  for (const m of hub.state?.machines ?? []) if (m.granted && !m.revoked) for (const p of m.inventory?.profiles ?? []) {
    const key = p.limits?.account ? `${p.adapter}:${p.limits.account}` : `${m.id}:${p.id}`, x = all.get(key) ?? { key, name: '', machines: [], ids: [], logins: [], p, limits: p.limits, labels: new Set<string>() }
    x.labels.add(p.label); x.logins.push(`${m.id}:${p.id}`); if (!x.ids.includes(m.id)) { x.ids.push(m.id); x.machines.push(m.name) }
    if ((p.limits?.at ?? 0) > (x.limits?.at ?? 0)) { x.limits = p.limits; x.p = p }
    x.name = `${cap(p.adapter)} · ${[...x.labels].join(', ')}`; all.set(key, x)
  }
  return [...all.values()].sort((a, b) => a.name.localeCompare(b.name))
}
const left = (t: number) => { const m = Math.max(1, Math.round((t - now()) / 60_000)); return m < 60 ? `${m} min` : m < 2880 ? `${Math.round(m / 60)} h` : `${Math.round(m / 1440)} days` }
const part = (w: LimitWindow) => ended(w) ? 0 : w.percent
function useBar(w: () => LimitWindow, of: () => string) {
  const id = createUniqueId(), service = useMachine(progress.machine, () => ({ id, value: part(w()), max: 100, translations: { value: () => `${of()}, ${w().label}: ${Math.floor(part(w()))}% used` } }))
  return { bar: createMemo(() => progress.connect(service, normalizeProps)), level: () => part(w()) ? '' : ' unused' }
}
function Limit(p: { w: LimitWindow; of: string; color: string }) {
  const { bar, level } = useBar(() => p.w, () => p.of)
  return <div {...bar().getRootProps()} class="limit"><div class="row"><span {...bar().getLabelProps()}>{p.w.label}</span><Show when={!ended(p.w) && p.w.percent >= 90}><small class="warn-t">{p.w.percent >= 100 ? 'Limit reached' : 'Nearly used up'}</small></Show><b class="push">{ended(p.w) ? 'Has reset' : `${Math.floor(p.w.percent)}% used`}</b></div>
    <div {...bar().getTrackProps()} class={'meter' + level()}><div {...bar().getRangeProps()} style={{ ...bar().getRangeProps().style as JSX.CSSProperties, background: p.color }} /></div>
    <Show when={p.w.resetsAt && !ended(p.w)}><small class="mut">Resets {new Date(p.w.resetsAt!).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' })}, in {left(p.w.resetsAt!)}</small></Show></div>
}

// ---- colors
/** Each account has one color, kept in this browser so that another account does not change it. Beyond the last one they are gray. */
const COLORS = 5
const slots = createRoot(() => createMemo((old: Record<string, number>) => {
  const all = accounts(), now = all.map((a) => a.key), m = { ...old }; let changed = false
  for (const { key: k, logins } of all) if (m[k] === undefined) {
    // Until a login has said which account it is, it counts as its own. It keeps that color.
    const before = logins.find((l) => m[l] !== undefined && !now.includes(l)); if (before) { m[k] = m[before]!; delete m[before]; changed = true; continue }
    const free = (taken: (x: string) => boolean) => Array.from({ length: COLORS }, (_, i) => i).find((i) => !Object.entries(m).some(([x, n]) => n === i && taken(x)))
    // Colors of accounts that are gone are only given away when no other is left.
    const n = free(() => true) ?? free((x) => now.includes(x)); if (n === undefined) continue
    for (const x of Object.keys(m)) if (m[x] === n) delete m[x]
    m[k] = n; changed = true
  }
  if (!changed) return old
  local.set('colors', JSON.stringify(m)); return m
}, stored()))
function stored(): Record<string, number> { try { return Object.fromEntries(Object.entries(JSON.parse(local.get('colors') || '{}')).filter((x): x is [string, number] => Number.isInteger(x[1]) && (x[1] as number) >= 0 && (x[1] as number) < COLORS)) } catch { return {} } }
const colorOf = (key?: string) => { const n = key === undefined ? undefined : slots()[key]; return n === undefined ? 'var(--mut)' : `var(--a${n + 1})` }
const owners = createRoot(() => createMemo(() => new Map(accounts().flatMap((a) => a.logins.map((l) => [l, a.key])))))
/** The color of the account behind a login. */
export const loginColor = (machine: string, login: string) => colorOf(owners().get(`${machine}:${login}`))
export const Swatch = (p: { color: string }) => <span class="swatch" style={{ background: p.color }} aria-hidden="true" />

/** One line: the limit that will stop this account first. Its name is in the tooltip. */
function Gauge(p: { a: Account; w: LimitWindow }) {
  const { bar, level } = useBar(() => p.w, () => p.a.name)
  return <div {...bar().getRootProps()} class="gauge" title={`${p.a.name}\n${p.w.label}: ${Math.floor(part(p.w))}% used${p.w.resetsAt && !ended(p.w) ? `, resets in ${left(p.w.resetsAt)}` : ''}`}><Swatch color={colorOf(p.a.key)} /><span {...bar().getLabelProps()} class="sr">{p.a.name}</span><div {...bar().getTrackProps()} class={'meter' + level()}><div {...bar().getRangeProps()} style={{ ...bar().getRangeProps().style as JSX.CSSProperties, background: colorOf(p.a.key) }} /></div><span class={'amount' + (part(p.w) >= 100 ? ' del-t' : part(p.w) >= 90 ? ' warn-t' : '')}>{Math.floor(part(p.w))}%</span></div>
}
/** Every account at a glance, for the sidebar. */
export function Gauges(p: { onOpen: () => void }) {
  // The button above does the same for the keyboard.
  return <div class="gauges" onClick={p.onOpen}><For each={accounts().map((a) => a.key)}>{(key) => { const a = createMemo((old?: Account) => accounts().find((x) => x.key === key) ?? old!), w = () => tightest(a().limits) ?? a().limits?.windows.find((w) => !w.model)
    return <Show when={a().p.status === 'ready' && w()} fallback={<div class="gauge" title={a().name}><Swatch color={colorOf(key)} /><span class="sr">{a().name}</span><span class="note">{a().p.status === 'checking' ? 'Checking' : a().p.status === 'signed_out' ? 'Signed out' : a().p.status !== 'ready' ? 'Not ready' : a().limits?.unlimited ? 'No limit' : 'Not known'}</span></div>}>{(w) => <Gauge a={a()} w={w()} />}</Show> }}</For></div>
}

/** How much of its plan each account has used, on all machines of the user. */
export function UsageSheet(p: { onClose: () => void }) {
  const [busy, setBusy] = createSignal(false), [err, setErr] = createSignal(''), online = () => (hub.state?.machines ?? []).filter((m) => m.online && m.granted && !m.revoked)
  const refresh = async () => { setBusy(true); setErr(''); const r = await Promise.allSettled(online().map((m) => api('POST', `/api/machines/${m.id}/check`, {}))); setErr(r.flatMap((x, i) => x.status === 'rejected' ? [`${online()[i]?.name ?? 'A machine'}: ${x.reason.message}`] : []).join('\n')); setBusy(false) }
  // Machines report every five minutes. Asked again on opening, unless that was a moment ago.
  onMount(() => { if (accounts().some((a) => a.p.status === 'ready' && (a.limits?.at ?? 0) < now() - 60_000)) void refresh() })
  const why = (a: Account) => a.p.status !== 'ready' ? a.p.fix ?? 'Not signed in.' : a.limits?.unlimited ? 'Billed by use, so there is no plan limit.' : hub.state?.machines.find((m) => m.id === a.ids[0])?.update ? 'Update the daemon on this machine to see usage.' : busy() ? 'Checking…' : 'This login does not say how much it has used.'
  return <Sheet title="Usage" onClose={p.onClose} side><div class="row"><small class="mut grow">How much of its plan limits each account has used, everywhere it is signed in.</small><button class="quiet" disabled={busy() || !online().length} onClick={() => void refresh()}><Icon n="retry" />{busy() ? 'Checking…' : 'Check again'}</button></div><Err m={err()} />
    <div><For each={accounts().map((a) => a.key)}>{(key) => { const a = createMemo((old?: Account) => accounts().find((x) => x.key === key) ?? old!)
      return <section class="account" aria-label={a().name}><div><div class="row"><Swatch color={colorOf(key)} /><b class="clip">{a().name}</b><Show when={a().limits?.plan}><span class="tag push">{cap(a().limits!.plan!)}</span></Show></div><small class="mut">{[a().p.simulated ? 'simulated' : '', a().machines.join(', '), a().limits ? `checked ${ago(a().limits!.at)}` : ''].filter(Boolean).join(' · ')}</small></div>
        <Show when={a().limits?.windows.length} fallback={<small>{why(a())}</small>}><For each={a().limits!.windows}>{(w) => <Limit w={w} of={a().name} color={colorOf(key)} />}</For></Show></section> }}</For></div></Sheet>
}
