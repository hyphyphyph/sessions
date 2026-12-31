import * as progress from '@zag-js/progress'
import { normalizeProps, useMachine } from '@zag-js/solid'
import { createMemo, createSignal, createUniqueId, For, onMount, Show } from 'solid-js'
import type { Limits, LimitWindow, Profile } from '../protocol/index.ts'
import { ago, api, hub, now } from './api.ts'
import { cap, Err, Icon, Sheet } from './ui.tsx'

/** A window that has ended since it was read says nothing about the present one. */
const ended = (w: LimitWindow) => !!w.resetsAt && w.resetsAt <= now()
/** The limit that will stop this login first. Those for one model only leave the others usable. */
export const tightest = (l?: Limits) => l?.windows.filter((w) => !w.model && !ended(w)).sort((a, b) => b.percent - a.percent)[0]
type Account = { key: string; name: string; machines: string[]; ids: string[]; p: Profile; limits?: Limits }
/** Each account once, with every machine it is signed in on and the newest numbers. */
export function accounts(): Account[] {
  const all = new Map<string, Account & { labels: Set<string> }>()
  for (const m of hub.state?.machines ?? []) if (m.granted && !m.revoked) for (const p of m.inventory?.profiles ?? []) {
    const key = p.limits?.account ? `${p.adapter}:${p.limits.account}` : `${m.id}:${p.id}`, x = all.get(key) ?? { key, name: '', machines: [], ids: [], p, limits: p.limits, labels: new Set<string>() }
    x.labels.add(p.label); if (!x.ids.includes(m.id)) { x.ids.push(m.id); x.machines.push(m.name) }
    if ((p.limits?.at ?? 0) > (x.limits?.at ?? 0)) { x.limits = p.limits; x.p = p }
    x.name = `${cap(p.adapter)} · ${[...x.labels].join(', ')}`; all.set(key, x)
  }
  return [...all.values()].sort((a, b) => a.name.localeCompare(b.name))
}
export const fullest = () => accounts().flatMap((a) => { const w = tightest(a.limits); return w ? [{ name: a.name, ...w }] : [] }).sort((a, b) => b.percent - a.percent)[0]

const left = (t: number) => { const m = Math.max(1, Math.round((t - now()) / 60_000)); return m < 60 ? `${m} min` : m < 2880 ? `${Math.round(m / 60)} h` : `${Math.round(m / 1440)} days` }
function Limit(p: { w: LimitWindow; of: string }) {
  const id = createUniqueId(), service = useMachine(progress.machine, () => ({ id, value: ended(p.w) ? 0 : p.w.percent, max: 100, translations: { value: () => `${p.of}, ${p.w.label}: ${Math.floor(p.w.percent)}% used` } })), bar = createMemo(() => progress.connect(service, normalizeProps))
  const level = () => ended(p.w) || !p.w.percent ? ' unused' : p.w.percent >= 100 ? ' reached' : p.w.percent >= 90 ? ' high' : ''
  return <div {...bar().getRootProps()} class="limit"><div class="row"><span {...bar().getLabelProps()}>{p.w.label}</span><Show when={!ended(p.w) && p.w.percent >= 90}><small class="warn-t">{p.w.percent >= 100 ? 'Limit reached' : 'Nearly used up'}</small></Show><b class="push">{ended(p.w) ? 'Has reset' : `${Math.floor(p.w.percent)}% used`}</b></div>
    <div {...bar().getTrackProps()} class={'meter' + level()}><div {...bar().getRangeProps()} /></div>
    <Show when={p.w.resetsAt && !ended(p.w)}><small class="mut">Resets {new Date(p.w.resetsAt!).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' })}, in {left(p.w.resetsAt!)}</small></Show></div>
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
      return <section class="account" aria-label={a().name}><div><div class="row"><b class="clip">{a().name}</b><Show when={a().limits?.plan}><span class="tag push">{cap(a().limits!.plan!)}</span></Show></div><small class="mut">{[a().p.simulated ? 'simulated' : '', a().machines.join(', '), a().limits ? `checked ${ago(a().limits!.at)}` : ''].filter(Boolean).join(' · ')}</small></div>
        <Show when={a().limits?.windows.length} fallback={<small>{why(a())}</small>}><For each={a().limits!.windows}>{(w) => <Limit w={w} of={a().name} />}</For></Show></section> }}</For></div></Sheet>
}
