// How boxes reach Git repositories: the page for it, choosing repositories, and the key of a project.
import { useLocation, useNavigate } from '@solidjs/router'
import * as combobox from '@zag-js/combobox'
import { normalizeProps, useMachine } from '@zag-js/solid'
import { batch, createEffect, createMemo, createSignal, createUniqueId, For, on, onCleanup, onMount, Show, type JSX } from 'solid-js'
import { createStore, reconcile } from 'solid-js/store'
import { RepoUrl } from '../protocol/index.ts'
import type { ForgeView, GitHubRepo, GitView, ProjectView } from '../protocol/index.ts'
import { ago, api, hub, refresh } from './api.ts'
import { forgeName, gitHubName, hostOf, reposIn, reposWrong } from './repos.ts'
import { Copy, Err, Fold, Icon, Radios, tell } from './ui.tsx'

export const GIT = '/settings/git'
// Kept with whose it is, so that the next person to sign in here never sees it.
const [seen, setSeen] = createSignal<{ of: string; v?: GitView; err?: string } | null>(null), me = () => hub.state?.me.id ?? '', mine = () => { const x = seen(); return x?.of === me() ? x : null }
/** Undefined until the hub has answered. */
const git = () => mine()?.v, known = () => !!mine()
async function loadGit() { const of = me(); try { const v = await api<GitView>('GET', '/api/git'); setSeen({ of, v }) } catch (e: any) { setSeen((x) => ({ of, v: x?.of === of ? x.v : undefined, err: e.message })) } }
/** Runs when the user comes back from another tab, such as GitHub's. Browsers tell of that in two ways, often both. */
function onReturn(f: () => void) {
  let last = 0; const back = () => { if (document.visibilityState === 'visible' && performance.now() - last > 300) { last = performance.now(); f() } }
  addEventListener('focus', back); document.addEventListener('visibilitychange', back); onCleanup(() => { removeEventListener('focus', back); document.removeEventListener('visibilitychange', back) })
}
/** A host where the user connects an account, which then lists its repositories. */
type Source = {
  id: string; name: string; /** Who the user is there. Null is not connected. */ account: () => string | null; problem: () => string | null
  /** What a repository is called there, in lower case, if the address is one of this host. */ nameOf: (url: string) => string | null; repos: (q: string) => Promise<GitHubRepo[]>
  /** Where the user chooses what JibJarb may use. */ choose: () => string | null; /** Whether its repositories are reached without adding the key by hand. */ open: (p: ProjectView) => boolean; /** How to connect it, or null for those who cannot do anything about it. */ offer: () => { href: string; text: string } | null
}
const gitHost = () => { try { return new URL(git()!.github.installUrl!).hostname } catch { return 'github.com' } }
const GITHUB: Source = {
  id: 'github', name: 'GitHub', open: () => true, account: () => git()?.github.login ?? null, problem: () => git()?.github.problem ?? null, choose: () => git()?.github.installUrl ?? null, nameOf: (u) => gitHubName(u, gitHost()),
  repos: (q) => api<{ repos: GitHubRepo[] }>('GET', '/api/git/github/repos' + (q ? '?q=' + encodeURIComponent(q) : '')).then((r) => r.repos),
  offer: () => !git() || git()!.github.login ? null : git()!.github.app ? { href: '/auth/github', text: 'Connect it' } : hub.state?.me.isAdmin ? { href: GIT, text: 'Set it up' } : null,
}
const FORGE = { gitlab: 'GitLab', forgejo: 'Forgejo', gitea: 'Gitea' }, short = (url: string) => url.replace(/^https?:\/\//, '')
/** One object for each host, as lists on the page compare them. */
const made = new Map<string, Source>()
function sourceFor(v: ForgeView): Source {
  const had = made.get(v.id); if (had) return had
  const now = () => git()?.hosts.find((h) => h.id === v.id), x: Source = { id: v.id, name: short(v.url), account: () => now()?.login ?? null, problem: () => now()?.problem ?? null, choose: () => null, offer: () => null, open: (p) => !!now()?.keyed && !p.ownKey, nameOf: (u) => forgeName(u, v.url, now()?.ssh ?? null),
    repos: (q) => api<{ repos: GitHubRepo[] }>('GET', `/api/git/hosts/${v.id}/repos` + (q ? '?q=' + encodeURIComponent(q) : '')).then((r) => r.repos) }
  made.set(v.id, x); return x
}
/** Everywhere repositories can be chosen from. */
const sources = (): Source[] => [GITHUB, ...(git()?.hosts ?? []).map(sourceFor)], connected = () => sources().filter((x) => x.account())
/** `at` is the host and the name there, as two hosts can have a repository of the same name. */
type Repo = GitHubRepo & { at: string }
/** The same for an address, if it is at a host that is connected. */
const placeOf = (url: string) => { for (const x of connected()) { const n = x.nameOf(url); if (n) return `${x.id}:${n}` } return null }, sourceOf = (at: string): Source | undefined => sources().find((x) => at.startsWith(x.id + ':'))!
function useGit() { void loadGit(); onReturn(() => void loadGit()) }
/** What JibJarb may use at the hosts in `from`, and which of `places` are not among it. A host may not list all at once, so each of those is asked for by its name. */
function useShared(places: () => string[], from: () => Source[] = connected) {
  const [s, set] = createStore<{ l: Repo[] | null; missing: string[]; err: string }>({ l: null, missing: [], err: '' }); let turn = 0
  const ask = async (x: Source, q: string) => (await x.repos(q)).map((r): Repo => ({ ...r, at: `${x.id}:${r.name.toLowerCase()}` })), get = (at: string | null) => at ? s.l?.find((r) => r.at === at) : undefined
  // The same objects stay, so that a row under the pointer is not replaced.
  const keep = (l: Repo[]) => set('l', reconcile([...new Map(l.map((r) => [r.at, r])).values()].sort((a, b) => b.updatedAt - a.updatedAt), { key: 'at' }))
  /** One host that does not answer hides nothing of the others, nor what was known of it. */
  const load = async () => {
    const my = ++turn, all = await Promise.all(from().map(async (x) => { try { const l = await ask(x, ''), rest = await Promise.all(places().filter((at) => sourceOf(at) === x && !l.some((r) => r.at === at)).map(async (at) => ({ at, r: (await ask(x, at.slice(x.id.length + 1))).find((r) => r.at === at) }))); return { l: [...l, ...rest.flatMap((y) => y.r ?? [])], missing: rest.filter((y) => !y.r).map((y) => y.at), err: '' } } catch (e: any) { return { l: null, missing: [], err: e.message as string, x } } }))
    if (my !== turn || !all.length) return
    batch(() => { if (s.l || all.some((y) => y.l)) keep(all.flatMap((y) => y.l ?? (s.l ?? []).filter((r) => sourceOf(r.at) === y.x))); set({ missing: all.flatMap((y) => y.missing), err: all.find((y) => y.err)?.err ?? '' }) })
  }
  createEffect(on(createMemo(() => from().map((x) => `${x.id} ${x.account()}`).join()), () => void load())); createEffect(on(createMemo(() => places().join(' ')), () => { if (s.l && places().some((at) => !get(at) && !s.missing.includes(at))) void load() }, { defer: true }))
  onReturn(() => void load()); onCleanup(() => { turn++ })
  return { s, load, get, missing: () => places().filter((at) => s.missing.includes(at)), /** Looks for more than what is here. */ find: async (q: string) => { const l = await Promise.all(from().map((x) => ask(x, x.nameOf(q) ?? q).catch(() => []))); keep([...(s.l ?? []), ...l.flat()]) } }
}

const Out = (p: { href: string; class?: string; children: JSX.Element }) => <a class={p.class} href={p.href} target="_blank" rel="noopener" title="Opens in a new tab">{p.children}</a>
/** In a new tab, so that what was filled in here is still there. */
const Offer = () => <For each={sources()}>{(x) => <Show when={x.offer()}>{(o) => <small>On {x.name}? <Out class="link" href={o().href}>{o().text}</Out> and choose from a list.</small>}</Show>}</For>
/** What a repository is called, with what matters before choosing it. */
const Named = (p: { r: GitHubRepo }) => <><span class="clip"><span class="mut">{p.r.name.split('/')[0]}/</span><b>{p.r.name.split('/').slice(1).join('/')}</b></span><Show when={p.r.private}><small class="tag">private</small></Show><Show when={!p.r.push}><small class="tag">read only</small></Show></>

// ---- choosing the repositories of a project
/** `value` has one address on each line, as they are typed without any host connected. */
export function Repos(p: { value: string; onChange: (v: string) => void }) {
  useGit()
  return <div class="stack tight"><Show when={known()} fallback={<div class="f">Repositories<div class="waits" /></div>}><Show when={connected().length} fallback={<ByHand {...p} />}><Pick {...p} /></Show></Show><small>Each new box gets its own copy of them. Without any, a box starts empty.</small></div>
}
/** Only complains once the user is done writing. */
function ByHand(p: { value: string; onChange: (v: string) => void }) {
  const [left, setLeft] = createSignal(false)
  return <><label class="f">Repositories, one on each line<textarea class="edit short" aria-label="Repositories" spellcheck={false} autocapitalize="off" rows={3} placeholder="git@github.com:you/app.git" value={p.value} onBlur={() => setLeft(true)} onInput={(e) => { setLeft(false); p.onChange(e.target.value) }} /></label><Err m={left() ? reposWrong(p.value) : ''} /><Offer /><Show when={git()}><small>On GitLab, Forgejo or Gitea? <Out class="link" href={GIT}>Connect the host</Out> too.</small></Show></>
}
type Row = { value: string; label: string; repo?: Repo }
const ADD = '+ ' // no host is called that
function Pick(p: { value: string; onChange: (v: string) => void }) {
  const id = createUniqueId(), [q, setQ] = createSignal(''), [left, setLeft] = createSignal(false), [mark, setMark] = createSignal<string | null>(null), [looking, setLooking] = createSignal(false)
  const urls = createMemo(() => reposIn(p.value)), places = createMemo(() => [...new Set(urls().flatMap((u) => placeOf(u) ?? []))]), shared = useShared(places), set = (l: string[]) => p.onChange([...new Set(l)].join('\n'))
  const typed = () => q().trim(), address = () => RepoUrl.safeParse(typed()).success
  const rows = createMemo((): Row[] => { const at = placeOf(typed()), w = typed().toLowerCase(), l = (shared.s.l ?? []).filter((r) => at ? r.at.startsWith(at) : r.name.toLowerCase().includes(w)).slice(0, 100); return [...l.map((repo) => ({ value: repo.at, label: repo.name, repo })), ...(address() && !l.some((r) => r.at === at) ? [{ value: ADD + typed(), label: typed() }] : [])] })
  createEffect(on(typed, (w) => { setMark(w ? rows()[0]?.value ?? null : null); if (!w) return setLooking(false); setLooking(true); let live = true; const t = setTimeout(() => shared.find(w).finally(() => { if (live) { setLooking(false); setMark((m) => rows().some((r) => r.value === m) ? m : rows()[0]?.value ?? null) } }), 200); onCleanup(() => { live = false; clearTimeout(t) }) }, { defer: true }))
  const chosen = createMemo(() => (shared.s.l ?? []).filter((r) => places().includes(r.at)).map((r) => r.at))
  const toggle = (v: string) => { if (v.startsWith(ADD)) { setQ(''); return set([...urls(), v.slice(ADD.length)]) } const r = shared.get(v); if (r) set(places().includes(v) ? urls().filter((u) => placeOf(u) !== v) : [...urls(), r.url]) }
  const service = useMachine(combobox.machine as combobox.Machine<Row>, () => ({
    id, collection: combobox.collection({ items: rows() }), multiple: true, closeOnSelect: false, openOnClick: true, value: chosen(), inputValue: q(), highlightedValue: mark(), placeholder: `Search ${connected().map((x) => x.name).join(', ')}, or paste any address`, positioning: { strategy: 'fixed' as const, sameWidth: true, gutter: 4 },
    onInputValueChange: (e: { inputValue: string; reason?: string }) => { if (e.reason === 'input-change') { setLeft(false); setQ(e.inputValue) } }, onHighlightChange: (e: { highlightedValue: string | null }) => setMark(e.highlightedValue),
    onValueChange: (e: { value: string[] }) => { const was = chosen(), x = e.value.find((v) => !was.includes(v)) ?? was.find((v) => !e.value.includes(v)); if (x) toggle(x) },
  })), box = createMemo(() => combobox.connect(service, normalizeProps))
  /** Enter chooses, and never sends the form around it. */
  const input = () => { const x = box().getInputProps() as any; return { ...x, onKeyDown: (e: KeyboardEvent) => { x.onKeyDown?.(e); if (e.key === 'Enter') e.preventDefault() } } }
  /** An address that was typed counts without choosing it, and what was only searched for does not. */
  const leave = (e: FocusEvent) => { if ((e.relatedTarget as Element | null)?.closest?.('.sources')) return /* a finger on the list */; box().setOpen(false); if (address()) { const at = placeOf(typed()); if (!at || !places().includes(at)) toggle(at && shared.get(at) ? at : ADD + typed()); setQ('') } else if (rows().length || !typed()) setQ(''); setLeft(true) }
  const paste = (e: ClipboardEvent) => { const t = e.clipboardData?.getData('text') ?? ''; if (reposIn(t).length > 1) { e.preventDefault(); set([...urls(), ...reposIn(t)]) } }
  return <><div {...box().getRootProps()} class="f"><label {...box().getLabelProps()}>Repositories</label>
    <div {...box().getControlProps()} class="search"><Icon n="search" /><input {...input()} onPaste={paste} on:focusout={leave} /></div>
    <Show when={box().open}><div {...box().getPositionerProps()}><div {...box().getContentProps()} class="options sources">
      <For each={rows().map((r) => r.value)}>{(v) => { const r = (): Row => rows().find((r) => r.value === v) ?? { value: v, label: v }; return <div {...box().getItemProps({ item: r() })}><Show when={r().repo} fallback={<><Icon n="plus" /><span class="clip">Add <b>{r().label}</b></span></>}>{(repo) => <><Named r={repo()} /><small class="push when">{ago(repo().updatedAt).replace(' ago', '').replace('just now', 'now')}</small><span class="picked"><Show when={chosen().includes(v)}><Icon n="check" /></Show></span></>}</Show></div> }}</For>
      <Show when={!rows().length}><p class="mut" role="status">{shared.s.err || (!shared.s.l || looking() ? 'Searching…' : typed() ? 'Nothing found. Any address of a Git repository works too.' : 'JibJarb may not use any repository yet.')}</p></Show></div></div></Show></div>
    <Show when={urls().length}><ul class="projects chosen" aria-label="Chosen"><For each={urls()}>{(u) => { const at = () => placeOf(u), r = () => shared.get(at()); return <li><div class="row"><Show when={r()} fallback={<span class="clip" title={u}>{u.replace(/^https:\/\//, '')}</span>}>{(r) => <Named r={r()} />}</Show><button type="button" class="icon push" aria-label={`Remove ${r()?.name ?? u}`} title="Remove" onClick={() => set(urls().filter((x) => x !== u))}><Icon n="x" /></button></div>
      <Show when={at() && shared.missing().includes(at()!)}><NotShared at={sourceOf(at()!)} /></Show></li> }}</For></ul></Show>
    <For each={connected()}>{(x) => <Show when={x.choose()}>{(u) => <small>One is missing? <Out class="link" href={u()}>Choose what JibJarb may use</Out></small>}</Show>}</For><Err m={reposWrong(p.value) || (left() && typed() ? reposWrong(q()) : '') || (connected().find((x) => x.problem())?.problem() ?? '')} /></>
}
/** It may still work: a public one can be read, and an SSH address goes on with the key. */
const NotShared = (p: { at?: Source }) => <Show when={p.at}>{(x) => <small class="warn-t"><Show when={x().choose()} fallback={<>Your account at {x().name} does not list this one.</>}>{(u) => <>JibJarb may not use this one at {x().name} yet. <Out class="link" href={u()}>Add it there</Out></>}</Show></small>}</Show>

// ---- keys
const Key = (p: { text: string }) => <div class="codebox key"><pre aria-label="Public SSH key">{p.text}</pre><Copy text={p.text} label="Copy the key" /></div>
/** Asks before something that cannot be taken back. What keeps things as they are has the focus. */
const Ask = (p: { children: JSX.Element; yes: string; no?: string; busy?: boolean; bad?: boolean; onYes: () => void; onNo: () => void }) => <div class="stack tight asks" role="group" aria-label="Are you sure?"><p>{p.children}</p><div class="row wrap"><button type="button" class="line" ref={(e) => onMount(() => e.focus())} onClick={p.onNo}>{p.no ?? 'Keep it'}</button><button type="button" class={p.bad === false ? 'line' : 'line danger'} disabled={p.busy} onClick={p.onYes}>{p.yes}</button></div></div>
type Uses = { publicKey: string; own: boolean }
/** The key that the boxes of a project use. */
function useKey(p: ProjectView) {
  const [key, setKey] = createSignal<Uses | null>(null), [err, setErr] = createSignal(''), load = () => { setErr(''); return api<Uses>('GET', `/api/projects/${p.id}/key`).then((r) => setKey({ publicKey: r.publicKey.trim(), own: !!r.own }), (e) => { setErr(e.message) }) }
  void load(); return { key, err, setErr, load, /** From a machine that only knows the keys it made itself. */ old: () => !!key()?.own && !p.ownKey }
}
const machineOf = (p: ProjectView) => hub.state?.machines.find((m) => m.id === p.machineId)?.name ?? 'The machine'
const Reading = (p: { err: string; again: () => void; what: string }) => <Show when={p.err} fallback={<small role="status">{p.what}</small>}><div class="row"><Err m={p.err} /><button type="button" class="line push" onClick={p.again}>Try again</button></div></Show>

/** In the project settings. */
export function ProjectKey(p: { project: ProjectView }) {
  const x = p.project, k = useKey(x), [ask, setAsk] = createSignal(false), [busy, setBusy] = createSignal(false)
  const change = async (own: boolean) => { setBusy(true); k.setErr(''); try { await api(own ? 'POST' : 'DELETE', `/api/projects/${x.id}/key`, own ? {} : undefined); setAsk(false); await refresh(); await k.load() } catch (e: any) { k.setErr(e.message) } finally { setBusy(false) } }
  const Switch = (q: { label: string }) => <div><button type="button" class="line" onClick={() => setAsk(true)}>{q.label}</button></div>
  return <section class="stack tight" aria-label="SSH key"><div class="f">SSH key</div><Show when={k.key()} fallback={<Reading err={k.err()} again={() => void k.load()} what="Reading the key…" />}>{(key) => <>
    <Show when={key().own} fallback={<><p>Uses your key, the same for all projects. <Out class="link" href={GIT}>Git access</Out></p>
      <Show when={ask()} fallback={<><small>With a key of its own, its boxes reach only what you add that key to.</small><Switch label="Use a key of its own…" /></>}><Ask yes="Make a key for this project" no="Stay with mine" bad={false} busy={busy()} onYes={() => void change(true)} onNo={() => setAsk(false)}>Its boxes then no longer get your key. They cannot reach anything over SSH until you have added the new one.</Ask></Show></>}>
      <Key text={key().publicKey} /><Show when={!k.old()} fallback={<small>{machineOf(x)} still uses a key of its own. Add this one where your repositories are, until the daemon there is updated. Then your key works there too.</small>}>
        <Show when={ask()} fallback={<><small>Only this project uses it, in place of yours, so its boxes reach only what you add it to. In one repository, add it as a deploy key, with write access to push.</small><Switch label="Use my key instead…" /></>}><Ask yes="Use my key" no="Keep its own" busy={busy()} onYes={() => void change(false)} onNo={() => setAsk(false)}>The key of this project is deleted, and its boxes reach all that your key reaches.</Ask></Show></Show></Show><Err m={k.err()} /></>}</Show></section>
}
/** What its repositories still need, while a project has no sessions. Nothing if all of it is set up. */
export function FirstAccess(p: { project: ProjectView }) {
  useGit(); const shared = useShared(createMemo(() => [...new Set(p.project.repos.flatMap((u) => placeOf(u) ?? []))])), ssh = createMemo(() => p.project.repos.filter((u) => { const at = placeOf(u); return !u.startsWith('https://') && !(at && sourceOf(at)?.open(p.project)) }))
  const need = createMemo(() => known() && ssh().length > 0), offers = () => sources().some((x) => x.offer() && p.project.repos.some((u) => x.nameOf(u)))
  return <Show when={need() || shared.missing().length || offers()}><div class="stack tight"><b>Before the first session</b>
    <For each={shared.missing()}>{(at) => <div><b class="name">{shared.get(at)?.name ?? at.slice(at.indexOf(':') + 1)}</b> <NotShared at={sourceOf(at)} /></div>}</For><Show when={need()}><FirstKey project={p.project} hosts={[...new Set(ssh().map(hostOf))]} /></Show><Show when={offers()}><Offer /></Show></div></Show>
}
function FirstKey(p: { project: ProjectView; hosts: string[] }) {
  const k = useKey(p.project), where = () => p.hosts.join(' and ')
  return <Show when={k.key()} fallback={<Reading err={k.err()} again={() => void k.load()} what="Reading the key…" />}>{(key) => <><Key text={key().publicKey} /><small>{k.old() ? `The key of ${machineOf(p.project)}, until the daemon there is updated. Add it at ${where()}.` : key().own ? `The key of this project. Add it at ${where()}.` : `Your SSH key. Add it to your account at ${where()} once, and all your projects can use it.`}</small></>}</Show>
}

// ---- the page
const DONE: Record<string, string> = { app: 'GitHub is set up. Now connect your account.', connected: 'GitHub is connected.', installed: 'Your choice of repositories is saved.' }
const FAILED: Record<string, string> = { denied: 'GitHub was not connected, because it was declined there.', signin: 'You were signed out meanwhile. Try again.', expired: 'That took too long, or it was started in another browser. Try again.', github: 'GitHub did not answer as expected. Try again in a moment.', app: 'GitHub is not set up correctly here. An administrator has to look at it.' }
/** Never shows the text of the address itself, which anybody could have written. */
function resultOf(search: string) { const q = new URLSearchParams(search), done = q.get('done'), bad = q.get('error'); return bad !== null ? { ok: false, text: FAILED[bad] ?? 'That did not work at GitHub. Try again.' } : done !== null ? { ok: true, text: DONE[done] ?? 'Done.' } : null }
/** The hosts on the page, each with how its account is connected. */
const HOSTS: { id: string; name: string; Account: (p: { git: GitView }) => JSX.Element }[] = [{ id: GITHUB.id, name: GITHUB.name, Account: (p) => <GitHub g={p.git.github} /> }, { id: 'forges', name: 'GitLab, Forgejo and Gitea', Account: (p) => <Forges l={p.git.hosts} /> }]
export function GitAccess() {
  useGit(); const at = useLocation(), go = useNavigate(), [said, setSaid] = createSignal(resultOf(at.search))
  createEffect(on(() => at.search, (s) => { if (!s) return; setSaid(resultOf(s)); go(at.pathname, { replace: true }) })) // once, and not again when the page is loaded again
  return <div class="scroll"><div class="content access"><p class="mut">Set up once, this works for all your projects, in the boxes of every machine.</p>
    <Show when={said()}>{(s) => <div class={'notice ' + (s().ok ? 'good' : 'error')} role={s().ok ? 'status' : 'alert'}><Icon n={s().ok ? 'check' : 'hand'} /><div class="grow">{s().text}</div><button class="icon" aria-label="Dismiss" onClick={() => setSaid(null)}><Icon n="x" /></button></div>}</Show>
    <Show when={git()} fallback={<Reading err={mine()?.err ?? ''} again={() => void loadGit()} what="Reading your Git access…" />}>{(g) => <><For each={HOSTS}>{(h) => <section aria-labelledby={'at-' + h.id}><h2 id={'at-' + h.id}>{h.name}</h2><h.Account git={g()} /></section>}</For><OwnKey value={g().publicKey} hosts={g().hosts.length > 0} /></>}</Show></div></div>
}
function GitHub(p: { g: GitView['github'] }) {
  const admin = () => !!hub.state?.me.isAdmin, [err, setErr] = createSignal(''), [ask, setAsk] = createSignal<'' | 'user' | 'app'>(''), [busy, setBusy] = createSignal(false)
  const drop = async (path: string, text: string) => { setBusy(true); setErr(''); try { await api('DELETE', path); await loadGit(); setAsk(''); tell(text) } catch (e: any) { setErr(e.message) } finally { setBusy(false) } }
  return <><Show when={p.g.problem}><div class="notice warn" role="alert"><Icon n="hand" /><div class="grow stack tight"><div>{p.g.problem}</div><Show when={p.g.app}><div><a class="btn line" href="/auth/github">Connect again</a></div></Show></div></div></Show>
    <Show when={p.g.app} fallback={<Show when={admin()} fallback={<p>An administrator has to set up GitHub once for everyone. Ask {hub.state?.contact}.</p>}><SetUp /></Show>}>
      <Show when={p.g.login} fallback={<Show when={!p.g.problem}><p>Choose the repositories JibJarb may use. Sessions can then clone, push and open pull requests.</p><div><a class="btn primary" href="/auth/github">Connect GitHub</a></div></Show>}>{(name) => <>
        <Show when={ask() === 'user'} fallback={<div class="row"><Show when={!p.g.problem}><span class="ok"><Icon n="check" /></span></Show><span class="clip">Connected as <b>{name()}</b></span><button class="quiet push" onClick={() => setAsk('user')}>Disconnect…</button></div>}><Ask yes="Disconnect" busy={busy()} onYes={() => void drop('/api/git/github', 'GitHub is disconnected.')} onNo={() => setAsk('')}>Sessions can then no longer reach your repositories through GitHub. You can connect again at any time.</Ask></Show>
        <Allowed from={GITHUB} /></>}</Show>
      <Show when={admin()}><Fold head="summary fold" summary={<><Icon n="chev" />For administrators</>}><Show when={ask() === 'app'} fallback={<div class="stack tight"><small>JibJarb is set up at GitHub for everyone here. Remove that only to set it up anew.</small><div><button class="line danger" onClick={() => setAsk('app')}>Remove the setup…</button></div></div>}><Ask yes="Remove for everyone" busy={busy()} onYes={() => void drop('/api/git/github/app', 'The setup is removed.')} onNo={() => setAsk('')}>GitHub stops working for everyone here, until it is set up again and each person has connected again.</Ask></Show></Fold></Show></Show><Err m={err()} /></>
}
/** The repositories JibJarb may use, as the host says now. */
function Allowed(p: { from: Source }) {
  const { s, load } = useShared(() => [], () => p.from.account() ? [p.from] : []), Choose = (q: { class: string }) => <Show when={p.from.choose()}>{(u) => <Out class={'btn ' + q.class} href={u()}>Choose repositories</Out>}</Show>
  return <Show when={s.l} fallback={<Reading err={s.err} again={() => void load()} what="Reading your repositories…" />}>{(l) => <Show when={l().length} fallback={<div class="projects"><div class="empty"><p class="mut">JibJarb may not use any repository yet.</p><Choose class="primary" /></div></div>}>
    <div class="projects"><div class="bar"><b class="clip">{l().length} {l().length === 1 ? 'repository' : 'repositories'} allowed</b><span class="push"><Choose class="line" /></span></div><ul class="allowed" tabIndex={0} aria-label={`Repositories JibJarb may use at ${p.from.name}`}><For each={l()}>{(r) => <li><Named r={r} /><small class="push when">{ago(r.updatedAt).replace(' ago', '').replace('just now', 'now')}</small></li>}</For></ul></div><Err m={s.err} /></Show>}</Show>
}
const OWNERS = [{ value: 'me', name: 'My account' }, { value: 'org', name: 'An organization' }] as const
/** GitHub makes the app from what is sent along, which only works as a form of this tab. */
function SetUp() {
  const [open, setOpen] = createSignal(false), [who, setWho] = createSignal('me'), [org, setOrg] = createSignal(''), [err, setErr] = createSignal(''), [busy, setBusy] = createSignal(false)
  const send = async () => {
    setBusy(true); setErr('')
    try { const r = await api<{ url: string; manifest: unknown }>('POST', '/api/git/github/app', who() === 'org' ? { organization: org().trim() } : {}), f = document.createElement('form'), i = document.createElement('input'); f.method = 'post'; f.action = r.url; i.type = 'hidden'; i.name = 'manifest'; i.value = typeof r.manifest === 'string' ? r.manifest : JSON.stringify(r.manifest); f.append(i); document.body.append(f); f.submit(); f.remove() } catch (e: any) { setErr(e.message) } finally { setBusy(false) }
  }
  return <Show when={open()} fallback={<><p>JibJarb has to be set up at GitHub once. After that, everyone here only has to connect.</p><div><button class="primary" onClick={() => setOpen(true)}>Set up GitHub</button></div></>}>
    <form class="stack" onSubmit={(e) => { e.preventDefault(); void send() }}><div class="stack tight"><Radios class="segment" label="Register it for" value={who()} items={OWNERS} onChange={setWho}>{(x) => x.name}</Radios><small>Who owns it at GitHub. Everyone here can use it either way.</small></div>
      <Show when={who() === 'org'}><label class="f">Name of the organization<input type="text" ref={(e) => onMount(() => e.focus())} placeholder="acme" autocapitalize="off" autocomplete="off" spellcheck={false} maxLength={100} value={org()} onInput={(e) => setOrg(e.target.value)} /></label></Show><Err m={err()} />
      <div class="row"><button type="button" class="line" onClick={() => setOpen(false)}>Cancel</button><button class="primary" disabled={busy() || who() === 'org' && !org().trim()}>Continue at GitHub</button></div></form></Show>
}
// ---- GitLab, Forgejo and Gitea
/** Where a token is made there. Before it is connected, the name of the host has to tell what it is. */
function tokenPage(entered: string) {
  let u: URL; try { u = new URL(/^https?:\/\//i.test(entered.trim()) ? entered.trim() : 'https://' + entered.trim()) } catch { return null }
  if (!/\.|^localhost$/.test(u.hostname)) return null
  return /gitlab/.test(u.hostname) ? u.origin + '/-/user_settings/personal_access_tokens?name=JibJarb&scopes=api' : /codeberg|gitea|forgejo/.test(u.hostname) ? u.origin + '/user/settings/applications' : null
}
function Forges(p: { l: ForgeView[] }) {
  const [form, setForm] = createSignal<string | null>(null)
  return <><Show when={p.l.length} fallback={<Show when={form() === null}><p>Connect an account at gitlab.com, codeberg.org or a server of your own. JibJarb adds your SSH key there and lists your repositories.</p></Show>}><For each={p.l.map((v) => v.id)}>{(id) => <Show when={p.l.find((v) => v.id === id)}>{(v) => <Forge v={v()} again={() => setForm(v().url)} />}</Show>}</For></Show>
    <Show when={form() !== null} fallback={<div><button class={p.l.length ? 'line' : 'primary'} onClick={() => setForm('')}>{p.l.length ? 'Connect another' : 'Connect a host'}</button></div>}><AddForge url={form()!} done={() => setForm(null)} /></Show></>
}
function AddForge(p: { url: string; done: () => void }) {
  const [url, setUrl] = createSignal(p.url), [token, setToken] = createSignal(''), [err, setErr] = createSignal(''), [busy, setBusy] = createSignal(false); let first!: HTMLInputElement, second!: HTMLInputElement
  createEffect(on(() => p.url, (u) => { setUrl(u); (u ? second : first).focus() }, { defer: true })); onMount(() => (p.url ? second : first).focus())
  const send = async () => { setBusy(true); setErr(''); try { await api('POST', '/api/git/hosts', { url: url().trim(), token: token().trim() }); await loadGit(); tell('The host is connected.'); p.done() } catch (e: any) { setErr(e.message) } finally { setBusy(false) } }
  return <form class="stack" aria-label="Connect a host" onSubmit={(e) => { e.preventDefault(); void send() }}>
    <label class="f">Address<input type="text" inputMode="url" ref={first} placeholder="https://gitlab.com" autocapitalize="off" autocomplete="off" spellcheck={false} maxLength={300} value={url()} onInput={(e) => setUrl(e.target.value)} /></label>
    <div class="stack tight"><label class="f">Access token<input type="password" ref={second} autocomplete="off" maxLength={2000} value={token()} onInput={(e) => setToken(e.target.value)} /></label>
      <Show when={tokenPage(url())}>{(u) => <small><Out class="link" href={u()}>Make a token there</Out></small>}</Show>
      <small><b>GitLab:</b> with <code>api</code>. Or only <code>read_api</code>, and you add the SSH key there yourself.</small><small><b>Forgejo and Gitea:</b> with <code>user</code> read and write, and <code>repository</code> read.</small><small>It stays on the server of JibJarb. Sessions never see it.</small></div><Err m={err()} />
    <div class="row"><button type="button" class="line" onClick={p.done}>Cancel</button><button class="primary" disabled={busy() || !url().trim() || !token().trim()}>{busy() ? 'Connecting…' : 'Connect'}</button></div></form>
}
function Forge(p: { v: ForgeView; again: () => void }) {
  const [ask, setAsk] = createSignal(false), [busy, setBusy] = createSignal(false), [err, setErr] = createSignal(''), name = () => short(p.v.url), at = '/api/git/hosts/' + p.v.id, days = () => p.v.endsAt === null ? null : Math.ceil((p.v.endsAt - Date.now()) / 86_400_000)
  const go = async (f: () => Promise<unknown>, text: string) => { setBusy(true); setErr(''); try { await f(); await loadGit(); tell(text) } catch (e: any) { setErr(e.message) } finally { setBusy(false) } }
  return <div class="stack tight" role="group" aria-label={name()}>
    <Show when={ask()} fallback={<div class="row"><Show when={!p.v.problem && p.v.keyed}><span class="ok"><Icon n="check" /></span></Show><span class="clip"><b>{name()}</b> <span class="mut">{FORGE[p.v.kind]}, as {p.v.login}</span></span><button class="quiet push" aria-label={`Disconnect ${name()}…`} onClick={() => setAsk(true)}>Disconnect…</button></div>}>
      <Ask yes="Disconnect" busy={busy()} onYes={() => void go(() => api('DELETE', at), name() + ' is disconnected.')} onNo={() => setAsk(false)}>Your SSH key is taken out of your account at {name()}, so sessions can no longer reach your repositories there. Delete the token there too.</Ask></Show>
    <Show when={p.v.problem} fallback={<><Show when={!p.v.keyed}><div class="notice warn"><Icon n="hand" /><div class="grow stack tight"><div>Your SSH key is not added there by JibJarb. Sessions need it to clone and push. Add the key below by hand, or connect again with a token that may add keys.</div><div class="row wrap"><button class="line" disabled={busy()} onClick={() => void go(() => api('POST', at + '/key', {}), 'Your key is added.')}>Try to add it</button><button class="line" onClick={p.again}>Connect again</button></div></div></div></Show>
      <Show when={days() !== null && days()! <= 14}><div class="row wrap"><small class="warn-t">The token ends {days()! <= 1 ? 'within a day' : `in ${days()} days`}.</small><button class="line" onClick={p.again}>Use a new one</button></div></Show></>}>{(t) => <div class="notice warn" role="alert"><Icon n="hand" /><div class="grow stack tight"><div>{t()}</div><div><button class="line" onClick={p.again}>Connect again</button></div></div></div>}</Show><Err m={err()} /></div>
}
function OwnKey(p: { value: string; hosts: boolean }) {
  const [ask, setAsk] = createSignal(false), [busy, setBusy] = createSignal(false), [err, setErr] = createSignal(''), [fresh, setFresh] = createSignal(false)
  const make = async () => { setBusy(true); setErr(''); try { await api('POST', '/api/git/key', {}); await loadGit(); batch(() => { setAsk(false); setFresh(true) }) } catch (e: any) { setErr(e.message) } finally { setBusy(false) } }
  return <section aria-labelledby="own-key"><h2 id="own-key">SSH key for every other host</h2>
    <Show when={p.value.trim()} fallback={<><p>Your key can no longer be read. Make a new one, and add it where the old one was.</p><div><button class="primary" disabled={busy()} onClick={() => void make()}>Make a new key</button></div></>}>
      <p>{p.hosts ? 'Hosts you connected above get it by themselves. Add it to your account anywhere else, such as Tangled or your own server.' : 'Add it to your account at any host you do not connect above, such as Tangled or your own server.'}</p><Key text={p.value.trim()} /><Show when={fresh()}><small class="ok" role="status">This is your new key. Add it everywhere {p.hosts ? 'else ' : ''}the old one was.</small></Show>
      <Show when={ask()} fallback={<div><button class="line" onClick={() => setAsk(true)}>Make a new key…</button></div>}><Ask yes="Make a new key" busy={busy()} onYes={() => void make()} onNo={() => setAsk(false)}>The old key stops working at once. {p.hosts ? 'Hosts you connected above get the new one. Everywhere else, you have to add it yourself.' : 'You then have to add the new one everywhere the old one was.'}</Ask></Show></Show><Err m={err()} /></section>
}
