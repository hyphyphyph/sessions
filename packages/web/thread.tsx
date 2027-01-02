import { A } from '@solidjs/router'
import { createComputed, createEffect, createMemo, createSignal, For, Index, Match, on, onCleanup, onMount, Show, Switch, untrack } from 'solid-js'
import { createStore, reconcile, unwrap } from 'solid-js/store'
import { isImage, type Attachment, type FileDiff, type ThreadSummary } from '../protocol/index.ts'
import { api, ago, earlier, local, log, now } from './api.ts'
import { Md } from './markdown.tsx'
import { KEY, offer, type Action } from './palette.tsx'
import { FileLabel, named, Shot, type OnImage } from './shot.tsx'
import { answerText, changed, current, duration, gist, group, kind, progress, summarize, turns, written, type Ask as AskItem, type Block, type Mark, type Progress, type Tool, type Turn } from './turns.ts'
import { broad, cap, Check, Copy, Diff, Err, Fold, Icon, labelText, modelName, Radios, Sheet, tell } from './ui.tsx'

const ICONS = { command: 'cmd', read: 'file', edit: 'edit', search: 'search', web: 'globe', agent: 'agent', other: 'tool' } as const
const status = (t: Tool, live: boolean) => !t.done ? (!live ? 'not finished' : t.waiting ? 'waiting' : 'running') : t.done.status === 'declined' ? 'declined' : t.done.exitCode != null ? `exit ${t.done.exitCode}` : t.done.status === 'failed' ? 'failed' : ''
/** The tools its subagents used. */
const within = (t: Tool): Tool[] => (t.kids ?? []).flatMap((i) => i.k === 'tool' ? [i, ...within(i)] : [])
const isBad = (t: Tool) => !!t.done && t.done.status !== 'completed'
/** What a subagent did, and what it answered. */
function AgentRow(p: { t: Tool; live: boolean }) {
  const kids = () => p.t.kids!, tools = createMemo(() => kids().filter((i) => i.k === 'tool')), now = () => { const x = tools().at(-1); return p.live && !p.t.done && x ? x.summary : '' }, out = () => p.t.done?.output?.trim()
  return <Fold class="tool" open={isBad(p.t)} summary={<><Icon n="agent" /><span class="clip"><b>{p.t.name} </b><span class="mono">{p.t.summary}</span><Show when={now()}><span class="mut"> › {now()}</span></Show></span><span class={'amt ' + (isBad(p.t) ? 'del-t' : '')}><Show when={!p.t.done && p.live}><span class="dot on pulse" /></Show>{[tools().length && `${tools().length} step${tools().length === 1 ? '' : 's'}`, status(p.t, p.live)].filter(Boolean).join(' · ')}</span></>}>
    <div class="inner"><For each={kids()}>{(i) => i.k === 'tool' ? i.kids ? <AgentRow t={i} live={p.live} /> : <ToolRow t={i} live={p.live} /> : i.k === 'text' ? <Md text={i.text} /> : null}</For>
      <Show when={out()}><Fold head="summary fold" summary={<><Icon n="chev" />What it reported</>}><Md text={out()!} /></Fold></Show></div></Fold>
}
function ToolRow(p: { t: Tool; live: boolean }) {
  const cmd = () => kind(p.t.name) === 'command', out = () => p.t.done?.output?.trim(), s = () => [p.t.approved && 'allowed once', status(p.t, p.live)].filter(Boolean).join(' · ')
  return <><Fold class="tool" open={isBad(p.t) && p.t.done!.status === 'failed' && cmd()} summary={<><Icon n={ICONS[kind(p.t.name)]} /><span class="clip"><Show when={!cmd()}><b>{p.t.name} </b></Show><span class="mono">{p.t.summary}</span></span><Show when={s()}><span class={'amt ' + (isBad(p.t) ? 'del-t' : p.t.waiting ? 'warn-t' : '')}><Show when={!p.t.done && p.live && !p.t.waiting}><span class="dot on pulse" /></Show> {s()}</span></Show></>}>
    <div class="term"><div class="codehead"><span>{cmd() ? 'Command' : p.t.name}</span><Copy label="Copy output" text={out() || p.t.summary} /></div><pre tabIndex={0}><span class="cmdline">{cmd() ? '$ ' : ''}{p.t.summary}</span>{out() ? '\n' + out() : p.t.done ? <span class="mut">{'\n'}(no output)</span> : ''}</pre></div></Fold>
    <Show when={p.t.said && p.t.done?.status === 'declined'}><div class="said">You said “{p.t.said}”</div></Show></>
}
function Tools(p: { tools: Tool[]; live: boolean; last: boolean; /** The steps are beside the text, so they are not listed in it too. */ beside: boolean; onImage: OnImage }) {
  const [open, setOpen] = createSignal<boolean | null>(null), few = () => p.tools.length < 3, show = () => few() || (open() ?? (p.live && p.last && !p.beside))
  const shots = createMemo(() => p.tools.flatMap((t) => [t, ...within(t)]).flatMap((t) => t.images ?? [])), bad = () => p.tools.filter(isBad).length
  const asDiff = (t: Tool) => kind(t.name) === 'edit' && t.done?.status === 'completed' && !!t.done.files?.length
  const listed = createMemo(() => few() ? p.tools.filter((t) => !asDiff(t)) : p.tools) // a lone edit is already described by its diff
  const rows = createMemo(() => p.live && p.last && open() === null && listed().length > 5 ? listed().slice(-5) : listed())
  const files = createMemo(() => p.tools.flatMap((t) => [t, ...within(t)]).flatMap((t) => t.done?.files ?? [])), approved = (f: FileDiff) => few() && p.tools.some((t) => t.approved && t.done?.files?.includes(f))
  return <div class="activity">
    <Fold bare={few()} open={show()} onOpen={setOpen} head="sum" body={few() ? '' : 'rows'} summary={<><span class="chev"><Icon n="chev" /></span><Show when={p.live && p.tools.some((t) => !t.done)}><span class="dot on pulse" /></Show><span class="clip">{summarize(p.tools)}</span><Show when={bad()}><span class="del-t">{bad()} not successful</span></Show></>}>
      <Show when={rows().length < listed().length}><small class="mut pad-s">{listed().length - rows().length} earlier</small></Show><For each={rows()}>{(t) => <Show when={t.kids} fallback={<ToolRow t={t} live={p.live} />}><AgentRow t={t} live={p.live} /></Show>}</For></Fold>
    <Show when={shots().length}><div class={'shots' + (shots().length > 1 ? ' many' : '')}><For each={shots()}>{(a) => <Shot a={a} onImage={p.onImage} />}</For></div></Show>
    <For each={files()}>{(f) => <Diff f={f} note={approved(f) ? 'allowed once' : ''} open={f.diff.length < 3000 && files().length < 5} />}</For></div>
}

function Decided(p: { a: AskItem }) {
  const d = () => p.a.decision ?? 'cancelled'
  return <Switch fallback={<div class="row mut decided"><Icon n={d() === 'allow' ? 'check' : 'x'} /><span class="clip">{d() === 'allow' ? 'Allowed once' : d() === 'deny' ? 'Denied' : d() === 'expired' ? 'Request expired' : 'Request cancelled'} · <span class="mono">{p.a.b.command.split('\n')[0]}</span>{p.a.reply && ` · “${p.a.reply}”`}</span></div>}>
    <Match when={p.a.b.tool === 'Plan' && p.a.decision}><Fold class="box plan-card" summary={<><Icon n={d() === 'allow' ? 'check' : 'x'} /><b>{d() === 'allow' ? 'Plan approved' : 'Plan not approved'}</b><Show when={p.a.reply}><span class="clip mut">{p.a.reply}</span></Show></>}><div class="pad"><Md text={p.a.b.command} /></div></Fold></Match>
    <Match when={p.a.b.questions}><div class="answered"><For each={p.a.b.questions}>{(q) => <div>{q.question}</div>}</For><b>{d() === 'allow' ? p.a.reply : d() === 'expired' ? 'Expired without an answer' : 'Skipped'}</b></div></Match>
  </Switch>
}
/** The session whose open request should be shown and focused, once it is there. */
const [sought, seek] = createSignal<string | null>(null)
export { seek }
export function Ask(p: { thread: string; a: AskItem; machine: string; live: boolean; online: boolean; agent: string }) {
  const [busy, setBusy] = createSignal(''), [err, setErr] = createSignal(''), [say, setSay] = createSignal(''), [reply, setReply] = createSignal(false), [pick, setPick] = createStore<Record<string, string[]>>({}), [other, setOther] = createStore<Record<string, string>>({})
  const b = p.a.b, qs = b.questions, plan = b.tool === 'Plan', expired = () => b.expiresAt < now()
  const go = async (decision: 'allow' | 'deny', extra: object = {}) => { setBusy(decision); setErr(''); try { await api('POST', `/api/approvals/${b.approvalId}`, { decision, ...extra }) } catch (e: any) { setErr(e.message); setBusy('') } }
  const off = () => !!busy() || !p.online || expired(), answers = () => Object.fromEntries((qs ?? []).map((q) => [q.question, [...(pick[q.question] ?? []), ...(other[q.question]?.trim() ? [other[q.question]!.trim()] : [])].join(', ')]))
  const problem = () => <Err m={err() || (!p.online ? `${p.machine} is offline. You can answer when it reconnects.` : expired() ? 'This request has expired.' : '')} />
  const text = (x: { label: string; description?: string }) => <><b>{x.label}</b><Show when={x.description}><small>{x.description}</small></Show></>
  // Looking at it comes first, so that answering is always a choice of its own.
  const only = qs?.length === 1 && !qs[0]!.multiSelect ? qs[0]! : null, line = b.command.split('\n')[0]!
  offer(0, () => {
    if (p.a.decision || !p.live) return []
    const id = (x: string) => `${x}:${b.approvalId}`, look: Action = { id: id('look'), label: qs ? 'Go to the question' : 'Go to the request', hint: only?.question ?? (plan || qs ? '' : line), icon: 'hand', run: () => seek(p.thread) }
    return off() ? [look] : [look, ...(only ? only.options.map((x, i): Action => ({ id: id('pick' + i), label: `Answer: ${x.label}`, hint: x.description, icon: 'check', run: () => void go('allow', { answers: { [only.question]: x.label } }) })) : []),
      ...(qs ? [] : [{ id: id('allow'), label: plan ? 'Approve plan' : 'Allow once', hint: plan ? '' : line, icon: 'check', run: () => void go('allow') } as Action]),
      ...(b.canReply && !qs ? [{ id: id('reply'), label: plan ? 'Request changes' : 'Deny with a note', icon: 'pen', run: () => setReply(true) } as Action] : []), { id: id('deny'), label: qs ? 'Skip the question' : 'Deny', icon: 'x', run: () => void go('deny') }]
  })
  return <Show when={!p.a.decision && p.live} fallback={<Decided a={p.a} />}><Show when={!qs} fallback={
    <div class="box pad approve" role="group" tabIndex={-1} aria-label="Question">
      <For each={qs}>{(q) => { const picked = () => pick[q.question] ?? []
        return <div class="question">
          <Show when={q.multiSelect} fallback={<Radios mark label={q.question} item="choice" value={picked()[0] ?? null} items={q.options.map((x) => ({ ...x, value: x.label }))} onChange={(v) => { setPick(q.question, [v]); setOther(q.question, '') }}>{text}</Radios>}>
            <div role="group" aria-label={q.question}><div class="legend">{q.question}</div><For each={q.options}>{(x) => <Check class={'choice' + (picked().includes(x.label) ? ' on' : '')} checked={picked().includes(x.label)} onChange={(v) => setPick(q.question, v ? [...picked(), x.label] : picked().filter((y) => y !== x.label))}><span>{text(x)}</span></Check>}</For></div></Show>
          <input type="text" aria-label={`Other answer: ${q.question}`} placeholder="Something else" value={other[q.question] ?? ''} onInput={(e) => { setOther(q.question, e.target.value); if (!q.multiSelect && e.target.value) setPick(q.question, []) }} /></div> }}</For>
      {problem()}<div class="row go"><button class="line push" disabled={off()} onClick={() => go('deny')}>Skip</button><button class="primary" disabled={off() || Object.values(answers()).some((x) => !x)} onClick={() => go('allow', { answers: answers() })}>{busy() === 'allow' ? 'Sending…' : 'Answer'}</button></div></div>}>
    <div class={'box pad approve' + (plan ? ' plan-card' : '')} role="group" tabIndex={-1} aria-label="Approval needed">
      <div class="row"><span class="warn-t"><Icon n={plan ? 'list' : 'hand'} /></span><b>{plan ? 'Approve this plan?' : kind(b.tool) === 'command' ? 'Allow this command?' : b.tool === 'Sub-sessions' ? 'Start these sub-sessions?' : `Allow ${b.tool}?`}</b></div>
      <Show when={plan} fallback={<><small class="row" style={{ 'margin-top': '4px' }}><b>{p.machine}</b><span class="path" title={b.cwd}><bdi>{b.cwd}</bdi></span></small>
        <pre tabIndex={0}>{kind(b.tool) === 'edit' ? b.command.split('\n').map((l, i) => <span class={i && l[0] === '+' ? 'add ln' : i && l[0] === '-' ? 'del ln' : 'ln'}>{l || ' '}</span>) : b.command}</pre></>}><div class="plan-body"><Md text={b.command} /></div></Show>
      <Show when={b.reason}><p class="mut" style={{ 'font-size': '13px', 'margin-bottom': '10px' }}>{b.reason}</p></Show><Show when={plan}><small>Approving starts the work. This session's permission setting then applies.</small></Show>{problem()}
      <Show when={reply()}><form class="row reply" onSubmit={(e) => { e.preventDefault(); if (say().trim()) void go('deny', { message: say().trim() }) }}><input type="text" ref={(e) => onMount(() => e.focus())} aria-label={`Tell ${p.agent} what to do instead`} placeholder={`Tell ${p.agent} what to do instead`} value={say()} onInput={(e) => setSay(e.target.value)} /><button class="line" disabled={off() || !say().trim()}>Send</button></form></Show>
      <div class="row go"><Show when={b.canReply && !reply()}><button class="push" disabled={off()} onClick={() => setReply(true)}>{plan ? 'Request changes' : 'Deny with a note'}</button></Show><button class={'line' + (b.canReply && !reply() ? '' : ' push')} disabled={off()} onClick={() => go('deny')}>{busy() === 'deny' ? 'Denying…' : 'Deny'}</button><button class="primary" disabled={off()} onClick={() => go('allow')}>{busy() === 'allow' ? 'Allowing…' : plan ? 'Approve plan' : 'Allow once'}</button></div>
    </div></Show></Show>
}

function UserMessage(p: { t: Row; onFold: () => void; onReuse: (s: string) => void; onImage: OnImage }) {
  const u = p.t.user!, long = u.text.length > 1400 || u.text.split('\n').length > 18, [all, setAll] = createSignal(false), at = new Date(p.t.at)
  if (u.from === 'subs' || u.from === 'restart') return <Fold class="box results" summary={<><Icon n={u.from === 'subs' ? 'branch' : 'retry'} /><b>{u.from === 'subs' ? 'Results of the sub-sessions' : 'Continued after a restart'}</b><span class="amt">{at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span></>}><div class="pad"><Md text={u.text} /></div></Fold>
  const [head, rest] = heading(u.text)
  return <div class="user"><div class="request"><Show when={head}><h2>{head}</h2></Show><Show when={rest}><div class={'rest' + (long && !all() ? ' clamp' : '')}>{rest}</div></Show><Show when={long}><button class="more" aria-expanded={all()} onClick={() => setAll(!all())}>{all() ? 'Show less' : 'Show all'}</button></Show>
    <Show when={u.attachments?.length}><div class="thumbs"><For each={u.attachments}>{(a) => <Show when={isImage(a)} fallback={<a class="file" href={`/api/attachments/${a.id}`} download={a.name} title={`Download ${a.name}`}><FileLabel a={a} /></a>}><button aria-label={`Open ${a.name}`} onClick={() => p.onImage(a)}><img src={`/api/attachments/${a.id}`} alt={a.name} loading="lazy" /></button></Show>}</For></div></Show></div>
    <div class="meta-row"><Show when={p.t.past}><button class="quiet" onClick={p.onFold}><Icon n="fold" />Fold</button></Show><time dateTime={at.toISOString()} title={at.toLocaleString()}>{at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</time><Show when={u.from === 'parent'}><span class="tag">From the parent session</span></Show><Show when={u.mode === 'plan'}><span class="tag">Plan</span></Show><Show when={u.effort}><span class="tag">{cap(u.effort!)} effort</span></Show><Show when={u.text}><Copy text={u.text} label="Copy message" /><button class="copy" aria-label="Edit and send again" title="Edit and send again" onClick={() => p.onReuse(u.text)}><Icon n="edit" /></button></Show></div></div>
}
/** The first line of a request is its heading, or the first sentence if that line is long. The rest is the text below it. */
function heading(text: string): [string, string] {
  const line = text.split('\n')[0]!, h = line.length <= 110 ? line : line.match(/^.{12,110}?[.?!](?=\s)/)?.[0] ?? ''
  return [h.replace(/^#+\s+/, '').trim(), text.slice(h.length).trim()]
}
/** A finished request, folded to what was asked, how the answer begins and what was done. */
function Past(p: { t: Row; onOpen: () => void }) {
  const t = p.t, sum = (k: 'additions' | 'deletions') => t.files.reduce((n, f) => n + f[k], 0)
  return <button class="past" aria-expanded="false" title="Show the answer and the steps" onClick={p.onOpen}><span class="asked-for"><b class="request clip">{heading(t.user!.text)[0] || brief(t)}</b><span class="clip">{t.gist || 'No answer'}</span></span>
    <span class="note"><span class="clip"><Show when={t.files.length} fallback={t.did}>Changed {t.files.length} file{t.files.length > 1 ? 's' : ''} <span class="add-t">+{sum('additions')}</span> <span class="del-t">−{sum('deletions')}</span></Show></span><span><Show when={t.end && t.end.status !== 'completed'}><span class="del-t">{t.end!.status === 'cancelled' ? 'Stopped' : t.end!.status === 'interrupted' ? 'Interrupted' : 'Failed'} </span></Show>{t.took >= 1000 ? duration(t.took) : ''}</span></span></button>
}
function Steps(p: { p: NonNullable<Turn['plan']>; live: boolean }) {
  return <Fold class="box steps" open={p.live} summary={<><Icon n="list" /><b>Steps</b><span class="amt">{p.p.steps.filter((s) => s.status === 'done').length} of {p.p.steps.length} done</span></>}><ol><Index each={p.p.steps}>{(s) => <li class={s().status}><Icon n={s().status === 'done' ? 'check' : s().status === 'active' ? 'chev' : 'circle'} /><span>{s().text}<span class="sr"> ({s().status})</span></span></li>}</Index></ol></Fold>
}
/** What was done, is done and comes next for the current request. Beside it where there is room, and in a sheet where there is not. */
function Track(p: { p: Progress; onDiff: () => void }) {
  const [every, setEvery] = createSignal(false), [clock, tick] = createSignal(Date.now()), x = () => p.p, MOST = 9
  createEffect(() => { if (!x().live) return; tick(Date.now()); const i = setInterval(() => tick(Date.now()), 1000); onCleanup(() => clearInterval(i)) })
  const hidden = () => x().planned || every() ? 0 : Math.max(0, x().marks.length - MOST), idle = () => x().live && !x().planned && !x().marks.some((m) => m.status === 'active' || m.status === 'waiting')
  const took = (m: Mark) => { const to = m.endAt ?? (m.status === 'active' ? clock() : undefined), ms = m.at && to ? to - m.at : 0; return ms >= 1000 ? duration(ms) : '' }, more = () => x().files.slice(5)
  const Lines = (q: { a: number; d: number }) => <span class="amt"><span class="add-t">+{q.a}</span> <span class="del-t">−{q.d}</span></span>
  return <><div class="row"><b>{x().title}</b><Show when={x().endAt || x().live}><span class="push mut">{duration((x().endAt ?? clock()) - x().at)}</span></Show></div>
    <Show when={x().planned}><Segments p={x()} /></Show>
    <Show when={hidden()}><button class="quiet" onClick={() => setEvery(true)}>{hidden()} earlier</button></Show>
    <ol><For each={x().marks.slice(hidden())}>{(m) => <li class={m.status}><span class="mark"><Show when={m.status === 'active'} fallback={<Icon n={m.status === 'done' ? 'check' : m.status === 'bad' ? 'x' : m.status === 'waiting' ? 'hand' : 'circle'} />}><span class="now pulse" /></Show></span>
      <span class={m.code ? 'mono clip' : x().planned ? '' : 'clip'} title={x().planned ? undefined : m.text}>{m.text}<span class="sr"> ({m.status === 'bad' ? 'not successful' : m.status})</span></span><span class="push">{took(m)}</span>
      <Show when={m.status === 'active' && x().term}>{(r) => <pre tabIndex={0}><span class="cmdline">$ {r().cmd}</span>{r().out && '\n' + r().out}</pre>}</Show></li>}</For>
      <Show when={idle()}><li class="active"><span class="mark"><span class="now pulse" /></span><span>Working</span></li></Show></ol>
    <Show when={x().files.length}><div class="touched"><div class="row"><b>{x().files.length} file{x().files.length > 1 ? 's' : ''} changed</b><button class="link push" onClick={p.onDiff}>Look at them</button></div>
      <For each={x().files.slice(0, 5)}>{(f) => <div class="row mono"><span class="path" title={f.path}><bdi>{f.path}</bdi></span><Lines a={f.additions} d={f.deletions} /></div>}</For><Show when={more().length}><div class="row mono"><span>{more().length} more</span><Lines a={more().reduce((n, f) => n + f.additions, 0)} d={more().reduce((n, f) => n + f.deletions, 0)} /></div></Show></div></Show></>
}
const Segments = (p: { p: Progress }) => <div class="segs" aria-hidden="true"><For each={p.p.marks}>{(m) => <i class={m.status} />}</For></div>
const tokens = (n: number) => n < 1000 ? `${n}` : n < 1e6 ? `${Math.round(n / 1000)}k` : `${(n / 1e6).toFixed(1)}M`

type TurnProps = { thread: string; t: Row; onFold: () => void; onSteps?: () => void; online: boolean; machine: string; onReuse: (s: string) => void; onMove: () => void; onDiff: () => void; onImage: OnImage }
function TurnView(p: TurnProps) {
  const t = p.t, agent = () => t.who.split(' · ')[0]!, live = () => t.live, end = () => t.end!, count = (k: 'additions' | 'deletions') => t.files.reduce((n, f) => n + f[k], 0)
  return <section class="turn" aria-label={t.user ? `Turn: ${t.user.text.slice(0, 60)}` : 'Activity'}>
    <Show when={t.user && !t.cut}><UserMessage t={t} onFold={p.onFold} onReuse={p.onReuse} onImage={p.onImage} /></Show>
    <Show when={t.head && !t.cut && (t.blocks.length > 0 || t.plan || live())}><div class="who row"><b>{agent()}</b><small class="clip">{t.who.split(' · ').slice(1).join(' · ')}{t.model ? ` · ${modelName(t.model)}` : ''}</small></div></Show>
    <Show when={t.plan && !t.cut && t.past}><Steps p={t.plan!} live={live()} /></Show>
    <For each={t.blocks}>{(b, i) => b.k === 'text' ? <Md text={b.text} images={b.images} onImage={p.onImage} /> : b.k === 'tools' ? <Tools tools={b.tools} live={live()} last={i() === t.blocks.length - 1} beside={broad() && !t.past} onImage={p.onImage} /> : b.k === 'ask' ? <Ask thread={p.thread} a={b} machine={p.machine} live={live()} online={p.online} agent={agent()} />
      : <div class={'notice ' + b.b.level} role={b.b.level === 'error' && t.last ? 'alert' : undefined}><Icon n={b.b.level === 'info' ? 'fold' : 'hand'} /><div><div>{b.b.message}</div><Show when={b.b.resetsAt}><div class="mut">Resets {new Date(b.b.resetsAt!).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' })}</div></Show><Show when={b.b.recovery}><div class="mut">{b.b.recovery}</div></Show><Show when={b.b.code === 'limit' && t.last}><button class="line" style={{ 'margin-top': '8px' }} onClick={p.onMove}><Icon n="swap" />Switch login</button></Show><Show when={t.last && b.b.message.includes('could not be cloned')}><A class="btn line" style={{ 'margin-top': '8px' }} href="/settings/git">Git access</A></Show></div></div>}</For>
    <Show when={live() && !(broad() && t.blocks.some((b) => b.k === 'tools')) && !t.blocks.some((b) => b.k === 'ask' && !b.decision)}><div class="working" aria-hidden="true"><span class="dot on pulse" />{t.blocks.length ? 'Working' : 'Starting'}</div></Show>
    <Show when={t.end && t.end.status !== 'completed'}><div class={'notice ' + (end().status === 'cancelled' ? '' : 'error')}><Icon n={end().status === 'cancelled' ? 'stop' : 'hand'} /><div class="grow">{end().status === 'cancelled' ? 'Stopped.' : end().status === 'interrupted' ? 'Interrupted.' : 'The turn failed.'} {end().error}</div><Show when={t.last && t.user?.text && !['subs', 'restart'].includes(t.user.from ?? '')}><button class="line" onClick={() => p.onReuse(t.user!.text)}><Icon n="retry" />Edit and retry</button></Show></div></Show>
    <Show when={t.end}><div class={'foot' + (t.last ? ' last' : '')}><Show when={t.files.length}><button onClick={p.onDiff} title={t.files.map((f) => f.path).join('\n')}><Icon n="diff" />{t.files.length} file{t.files.length > 1 ? 's' : ''} <span class="add-t">+{count('additions')}</span> <span class="del-t">−{count('deletions')}</span></button></Show><Show when={t.last && p.onSteps}><button onClick={p.onSteps}><Icon n="list" />Steps</button></Show>
      <small>{end().durationMs != null && duration(end().durationMs!)}<Show when={t.last && end().usage?.contextTokens && end().usage?.contextWindow}><span class={end().usage!.contextTokens! / end().usage!.contextWindow! > 0.8 ? 'warn-t' : ''}> · {tokens(end().usage!.contextTokens!)} of {tokens(end().usage!.contextWindow!)} context</span></Show></small><Show when={t.text}><Copy text={t.text} label="Copy response" /></Show></div></Show>
  </section>
}

const day = (n: number) => { const d = new Date(n), x = new Date(), y = new Date(Date.now() - 864e5); return d.toDateString() === x.toDateString() ? 'Today' : d.toDateString() === y.toDateString() ? 'Yesterday' : d.toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric' }) }
/** How much is drawn before anything can be seen, and in each step after that, in `weight`. Turns drawn at most while the reader is at the end. */
const FIRST = 2600, STEP = 4000, MOST = 80, FOLDED = 150
/** About how much room something takes, in characters of text. */
const weight = (b: Block) => 200 + (b.k === 'text' ? b.text.length : b.k === 'tools' ? changed(b.tools).length * 400 : 600)
/** From where on turns are drawn. Turns of agents can be very long, so the first one may be drawn without its first `cut` blocks. */
type Place = { i: number; cut: number }
/** Which turns are folded. Those of one request fold together, into the one it begins with: its `heads`. */
type Folds = { now: number; heads: number[]; shut: (i: number) => boolean }
function folds(l: Turn[], open: Set<string>): Folds {
  const now = current(l), heads: number[] = []; l.forEach((x, i) => heads.push(!i || x.boundary || l[i - 1]!.boundary || written(x) ? i : heads[i - 1]!))
  return { now, heads, shut: (i) => i < now && !l[i]!.boundary && !!l[heads[i]!]!.user && !open.has(l[heads[i]!]!.id) }
}
/** Goes back from a place until there is `room` more to see. */
function back(l: Turn[], { i, cut }: Place, room: number, f: Folds): Place {
  while (room > 0 && (cut > 0 || i > 0)) {
    if (!cut) { const x = l[--i]!; if (f.shut(i)) { if (f.heads[i] === i) room -= FOLDED; continue } cut = group(x.items).length; if (x.user) room -= 200; continue }
    const b = group(l[i]!.items); while (cut > 0 && room > 0) room -= weight(b[--cut]!)
  }
  return { i, cut }
}
export const seenKey = (id: string) => 'seen:' + id

/** A turn as it is shown: `who` wrote it, `head` names them again, `day` and `fresh` put a line above it. */
type Row = Omit<Turn, 'items'> & { blocks: Block[]; files: ReturnType<typeof changed>; text: string; /** How many blocks are left out at its beginning. */ cut: number; who: string; head: boolean; day: string; fresh: boolean; last: boolean; live: boolean; /** Of a finished request: folded to one line, or opened again. */ past: '' | 'shut' | 'open'; gist: string; /** What was done, and for how long. */ did: string; took: number }
/** Rows in `old` that are still right are returned as they are, which lets `reconcile` skip them. */
function view(all: Turn[], t: ThreadSummary, start: Place, unread: number, opened: number, old: Row[], f: Folds): Row[] {
  const had = new Map(old.map((x) => [x.id, x]))
  // Which agent wrote each turn, taken from the boundaries, so old turns keep their original label.
  const first = all.find((x) => x.boundary)?.boundary
  let who = labelText(first ? first.from : t.label), prevDay = day(Date.now()), prevWho = '', prevModel: string | null | undefined, marked = !unread || unread >= opened
  // Every turn is walked, also those not drawn: what is above a turn must not change how it looks, or it would move when they appear.
  return all.flatMap(({ items, ...x }, i) => {
    if (x.boundary) who = labelText(x.boundary.to)
    const shut = f.shut(i); if (shut && f.heads[i] !== i) return [] // the one it is folded into speaks for it
    const unit = shut ? all.filter((_, n) => f.heads[n] === i) : [], rev = Math.max(x.rev, ...unit.map((u) => u.rev)), past = shut ? 'shut' : i < f.now && !x.boundary ? 'open' : ''
    const d = day(x.at), sep = d !== prevDay ? d : ''; prevDay = d
    const fresh = !marked && rev > unread && rev <= opened; if (fresh) marked = true
    const last = x.id === all.at(-1)!.id, model = x.model ?? prevModel, head = !x.boundary && (who !== prevWho || model !== prevModel) // named again only when it changes
    if (!x.boundary && (items.length || x.plan)) { prevWho = who; prevModel = model }
    if (i < start.i) return []
    const cut = i === start.i && !shut ? start.cut : 0
    const live = last && !!t.run && !t.run.background && !x.end, o = had.get(x.id)
    if (o && o.cut === cut && o.rev === rev && o.who === who && o.head === head && o.day === sep && o.fresh === fresh && o.last === last && o.live === live && o.past === past) return o
    const done = shut ? unit.flatMap((u) => u.items) : items, tools = shut ? done.filter((y) => y.k === 'tool') : [], end = shut ? unit.at(-1)!.end : x.end
    return { ...x, rev, end, cut, blocks: shut ? [] : group(items).slice(cut), files: changed(done), text: shut ? '' : answerText({ items }), who, head, day: sep, fresh, last, live, past, gist: shut ? gist(done) : '', did: tools.length ? summarize(tools) : '', took: unit.reduce((n, u) => n + (u.end?.durationMs ?? 0), 0) }
  })
}

/** A message in one line. */
const brief = (x: Pick<Turn, 'user'>) => x.user!.text.replace(/\s+/g, ' ').trim().slice(0, 300) || named(x.user!.attachments ?? [])
export function Transcript(p: { t: ThreadSummary; online: boolean; onMove: () => void; onReuse: (s: string) => void; onQuote: (s: string) => void; onDiff: () => void }) {
  const t = p.t, unread = Number(local.get(seenKey(t.id))) || 0, all = createMemo(() => turns(log(t.id).events))
  const [away, setAway] = createSignal(false), [from, setFrom] = createSignal<{ seq: number; cut: number } | null>(null), [img, setImg] = createSignal<Attachment | null>(null), [quote, setQuote] = createSignal<{ x: number; y: number; text: string } | null>(null), [askOff, setAskOff] = createSignal(false), [unfolded, setUnfolded] = createSignal(new Set<string>()), [stepsOpen, setStepsOpen] = createSignal(false)
  const opened = createMemo<number>((was) => was || (log(t.id).ready && log(t.id).events.at(-1)?.seq) || 0, 0) // what existed when the thread was opened
  const fold = (id: string, on: boolean) => { stick = false; const l = new Set(unfolded()); if (on) l.delete(id); else l.add(id); setUnfolded(l); requestAnimationFrame(() => requestAnimationFrame(() => { stick = box.scrollHeight - box.scrollTop - box.clientHeight < 60 })) }
  // A request folds when the next one begins, but not under someone who is reading its answer.
  let stick = true, nowAt: string[] = []
  createComputed(() => { const l = all(), ids = l.slice(current(l)).filter(written).map((x) => x.id); if (nowAt.length && ids[0] !== nowAt[0] && !stick) setUnfolded((was) => new Set([...was, ...nowAt])); nowAt = ids })
  const places = createMemo(() => folds(all(), unfolded()))
  // Only the last turns are drawn at first. More follow before the reader gets to them, from here or from the hub.
  const start = createMemo((): Place => { const l = all(), f = from(); if (!f) return back(l, { i: l.length, cut: 0 }, FIRST, places()); const i = l.findIndex((x) => x.seq >= f.seq); return i < 0 ? { i: l.length, cut: 0 } : { i, cut: l[i]!.seq === f.seq && !places().shut(i) ? f.cut : 0 } }, undefined, { equals: (a, b) => a.i === b.i && a.cut === b.cut })
  const max = () => all().length - start().i, hidden = () => start().i > 0 || start().cut > 0, older = () => hidden() || log(t.id).more, at = (x: Place) => ({ seq: all()[x.i]?.seq ?? 0, cut: x.cut })
  createComputed(() => { if (from() === null && log(t.id).ready) setFrom(untrack(() => at(start()))) })
  const grow = () => {
    if (!log(t.id).ready) return
    if (hidden()) {
      // The turn at the top of the view keeps its place. The height of the page would not do: turns out of sight only have an estimated one.
      const top = box.getBoundingClientRect().top, below = (x: Element) => x.getBoundingClientRect().bottom > top, turn = stick ? undefined : [...box.querySelectorAll('[data-turn]')].find(below), e = turn && ([...turn.querySelectorAll('.turn > *')].find((x) => !x.matches('.who') && below(x)) ?? turn.lastElementChild ?? turn)
      hold = e ? { e, y: e.getBoundingClientRect().top, top: box.querySelector('[data-turn]')! } : null; setFrom(at(back(all(), start(), STEP, places()))) }
    else if (log(t.id).more) void earlier(t.id).catch(() => {})
  }
  // Patched in place by id, so new events change only what they touch and everything opened or typed below stays.
  const [rows, setRows] = createStore<{ list: Row[] }>({ list: [] })
  createComputed(() => setRows('list', reconcile(view(all(), t, start(), unread, opened(), unwrap(rows).list, places()))))

  const [now, setNow] = createStore<{ p: Progress | null }>({ p: null })
  createComputed(() => { const l = all().slice(current(all())); setNow('p', reconcile(progress(l, !!t.run && !t.run.background && !l.at(-1)?.end))) })
  /** Where the current request begins among what is drawn, for the card beside it. */
  const nowRow = createMemo(() => { const id = all()[places().now]?.id, i = rows.list.findIndex((x) => x.id === id); return i < 0 ? 0 : i })

  let box!: HTMLDivElement, hold: { e: Element; y: number; /** The first turn so far, which may only now be drawn in full. */ top: Element } | null = null
  const bottom = () => { box.scrollTop = box.scrollHeight }, pending = createMemo(() => !!t.run && t.waiting)
  const scan = () => { const a = box.querySelector('.approve')?.getBoundingClientRect(), r = box.getBoundingClientRect(); setAskOff(!!a && (a.top > r.bottom - 60 || a.bottom < r.top + 60)); setAbout(reading(r)) }
  /** The message that what is in view answers, if no message is in view. It may not be drawn. */
  const [about, setAbout] = createSignal<Turn | null>(null, { equals: (a, b) => a?.id === b?.id })
  const reading = (r: DOMRect) => {
    if ([...box.querySelectorAll('.request')].some((e) => { const b = e.getBoundingClientRect(); return b.bottom > r.top + 12 && b.top < r.bottom - 12 })) return null
    const first = [...box.querySelectorAll<HTMLElement>('[data-turn]')].find((e) => e.getBoundingClientRect().bottom > r.top + 12), l = all(), i = first ? l.findIndex((x) => x.id === first.dataset.turn) : -1
    return i < 0 ? null : l[l.findLastIndex((x, n) => n <= i && written(x))] ?? null
  }
  /** Shows a message, after drawing everything from there on if need be. */
  const show = (x: Turn) => {
    const i = all().findIndex((y) => y.id === x.id); if (i < 0) return
    stick = false; hold = null; if (i < start().i || (i === start().i && start().cut)) setFrom(at({ i, cut: 0 }))
    // Turns get their real height only once they are in view, so the place is set again until it is right.
    let n = 0; const place = () => { const e = box.querySelector(`[data-turn="${x.id}"] .request`); if (!e || stick) return; box.scrollTop += e.getBoundingClientRect().top - box.getBoundingClientRect().top - 14; if (n++ < 3) requestAnimationFrame(place) }
    place()
  }
  createEffect(on([all, start, pending], () => {
    if (hold) {
      // The new turns are laid out in full once, so that their real height counts and is remembered.
      const l = [...box.querySelectorAll<HTMLElement>('[data-turn]')], fresh = l.slice(0, l.indexOf(hold.top as HTMLElement) + 1).flatMap((x) => [...x.querySelectorAll<HTMLElement>('.turn')])
      for (const x of fresh) x.style.contentVisibility = 'visible'
      requestAnimationFrame(() => requestAnimationFrame(() => { for (const x of fresh) x.style.contentVisibility = '' }))
      box.scrollTop += hold.e.getBoundingClientRect().top - hold.y; hold = null
    }
    else if (stick) { if (max() > MOST) setFrom(at(back(all(), { i: all().length, cut: 0 }, FIRST, places()))); bottom() } // a page left open does not grow for ever
    scan(); near()
  }))
  createEffect(on([all, pending, sought], () => {
    if (sought() !== t.id || !log(t.id).ready) return
    const e = box.querySelector<HTMLElement>('.approve')
    if (e) { seek(null); e.scrollIntoView({ block: e.clientHeight > box.clientHeight ? 'start' : 'center' }); (e.querySelector<HTMLElement>('.question input') ?? e).focus({ preventScroll: true }) }
    else if (!pending()) seek(null) // answered meanwhile
  }))
  offer(1, () => {
    const x = all().findLast((x) => !x.boundary), done = x?.end, copy = all().findLast((x) => x.end && answerText(x)), list: Action[] = []
    if (done && done.status !== 'completed' && x.user?.text && !['subs', 'restart'].includes(x.user.from ?? '') && !t.run) list.push({ id: 'retry', label: 'Edit and retry', hint: x.user.text.slice(0, 80), icon: 'retry', run: () => p.onReuse(x.user!.text) })
    if (copy) list.push({ id: 'copy', label: 'Copy the last answer', icon: 'copy', run: () => void navigator.clipboard.writeText(answerText(copy)).then(() => tell('Copied.'), () => tell('This browser did not allow copying.')) })
    const mine = about(); if (mine) list.push({ id: 'asked', label: mine.user!.from === 'parent' ? 'Go to the task' : 'Go to your message', hint: brief(mine).slice(0, 80), icon: 'up', run: () => show(mine) })
    if (away()) list.push({ id: 'latest', label: 'Jump to latest', icon: 'down', run: latest })
    return list
  })
  // After the page has been painted, so that each step is short.
  let soon = 0
  const near = () => { if (!soon && older() && box.scrollTop < 1.5 * box.clientHeight) soon = requestAnimationFrame(() => { soon = window.setTimeout(() => { soon = 0; if (box.isConnected && box.scrollTop < 1.5 * box.clientHeight) grow() }) }) }
  const seen = () => { const s = log(t.id).events.at(-1)?.seq; if (s && document.visibilityState === 'visible') local.set(seenKey(t.id), String(s)) }
  createEffect(seen)
  const select = () => {
    const s = getSelection(), n = s?.anchorNode && s.focusNode
    if (!n || s.isCollapsed || !box.contains(s.anchorNode) || !box.contains(s.focusNode) || !s.toString().trim()) return setQuote(null)
    const r = s.getRangeAt(0).getBoundingClientRect(), b = box.parentElement!.getBoundingClientRect()
    setQuote({ x: Math.min(Math.max(r.left + r.width / 2 - b.left, 60), b.width - 60), y: Math.max(r.top - b.top - 44, 8), text: s.toString().trim() })
  }
  onMount(() => {
    const o = new ResizeObserver(() => { box.style.setProperty('--view', box.clientHeight + 'px'); if (stick) bottom() }); o.observe(box); o.observe(box.firstElementChild!)
    document.addEventListener('visibilitychange', seen); document.addEventListener('selectionchange', select)
    onCleanup(() => { o.disconnect(); document.removeEventListener('visibilitychange', seen); document.removeEventListener('selectionchange', select) })
  })
  const latest = () => { stick = true; bottom(); setAway(false) }
  const jump = (dir: 1 | -1) => {
    const top = box.getBoundingClientRect().top, us = [...box.querySelectorAll<HTMLElement>('.request')], at = us.map((u) => u.getBoundingClientRect().top - top)
    const i = dir < 0 ? at.findLastIndex((y) => y < -4) : at.findIndex((y) => y > 30)
    if (i >= 0) { stick = false; box.scrollTop += at[i]! - 14 } else if (dir > 0) { stick = true; bottom() } else if (about()) show(about()!) // it is not drawn yet
    else if (older()) { stick = false; box.scrollTop = 0 }
  }
  return <><div style={{ position: 'relative' }}><Show when={about()} keyed>{(x) => <button class="about" title={x.user!.text.slice(0, 600)} aria-label={`Go to ${x.user!.from === 'parent' ? 'the task' : 'your message'}: ${brief(x)}`} onClick={() => show(x)}><span><b>{x.user!.from === 'parent' ? 'Task' : 'You'}</b><span class="clip">{brief(x)}</span><Icon n="up" /></span></button>}</Show></div><div class="scroll" ref={box} onScroll={() => { const end = box.scrollHeight - box.scrollTop - box.clientHeight < 60; stick = end; setAway(!end); setQuote(null); scan(); near() }}>
    <div class="content" role="log" aria-label="Conversation" aria-live="off">
      <Show when={older()}><button class="line" style={{ width: '100%' }} onClick={() => { stick = false; grow() }}>Show earlier turns</button></Show>
      <Show when={!all().length}><Show when={log(t.id).ready} fallback={<div class="skeleton" role="status"><span class="sr">Loading conversation</span><i /><i /><i /></div>}><p class="mut">No activity yet.</p></Show></Show>
      <div class="flow" style={{ 'grid-template-rows': rows.list.length ? `repeat(${rows.list.length}, auto) 1fr` : undefined }}><For each={rows.list}>{(x) => <div data-turn={x.id} classList={{ folded: x.past === 'shut' }}><Show when={x.day}><div class="day"><span>{x.day}</span></div></Show><Show when={x.fresh}><div class="day new"><span>New since your last visit</span></div></Show>
        {x.boundary ? <Boundary b={x.boundary} /> : <Show when={x.past !== 'shut'} fallback={<Past t={x} onOpen={() => fold(x.id, false)} />}><TurnView thread={t.id} t={x} online={p.online} machine={t.label.machine} onFold={() => fold(x.id, true)} onSteps={!broad() && now.p ? () => setStepsOpen(true) : undefined} onReuse={p.onReuse} onMove={p.onMove} onDiff={p.onDiff} onImage={setImg} /></Show>}</div>}</For>
        <Show when={broad() && now.p}>{(x) => <section class="track" aria-label="Steps" style={{ 'grid-row': `${nowRow() + 1} / ${rows.list.length + 2}` }}><Track p={x()} onDiff={p.onDiff} /></section>}</Show></div>
    </div></div>
    <Show when={quote()}><button class="quote line" style={{ left: quote()!.x + 'px', top: quote()!.y + 'px' }} onMouseDown={(e) => { e.preventDefault(); p.onQuote(quote()!.text.split('\n').map((l) => '> ' + l).join('\n') + '\n\n'); getSelection()?.removeAllRanges() }}><Icon n="quote" />Quote</button></Show>
    <div style={{ position: 'relative' }}><div class="float"><Switch>
      <Match when={pending() && askOff()}><button class="need" title={`Show it (${KEY.waiting})`} onClick={() => seek(t.id)}><Icon n="hand" />{t.label.adapter === 'claude' ? 'Claude' : 'Codex'} needs your answer</button></Match>
      <Match when={away()}><button class="icon" aria-label="Previous message" onClick={() => jump(-1)}><Icon n="up" /></button><button class="icon" aria-label="Next message" onClick={() => jump(1)}><Icon n="chevd" /></button><button onClick={latest}><Icon n="down" />Jump to latest</button></Match></Switch></div></div>
    <Show when={!broad() && now.p?.live && now.p}>{(x) => <button class="peek" aria-label={`${x().title}. Show the steps`} onClick={() => setStepsOpen(true)}><Icon n="list" /><b>{x().title}</b><Show when={x().planned} fallback={<span class="clip">{x().marks.at(-1)?.text}</span>}><Segments p={x()} /></Show><Icon n="up" /></button>}</Show>
    <Show when={stepsOpen() && !broad() && now.p}>{(x) => <Sheet title="Steps" onClose={() => setStepsOpen(false)}><div class="track"><Track p={x()} onDiff={() => { setStepsOpen(false); p.onDiff() }} /></div></Sheet>}</Show>
    <Show when={img()}><Sheet title={img()!.name} onClose={() => setImg(null)} wide><img class="full" src={`/api/attachments/${img()!.id}`} alt={img()!.name} /></Sheet></Show></>
}
function Boundary(p: { b: NonNullable<Turn['boundary']> }) {
  return <Fold class="boundary" summary={<><span class="clip">{labelText(p.b.from)} → {labelText(p.b.to)}</span><Icon n="chevd" /></>}>
    <p class="mut">{p.b.provenance}{p.b.files ? ` ${p.b.files} changed file(s) moved.` : ''}</p><Show when={p.b.context}><pre tabIndex={0} style={{ 'margin-top': '8px' }}>{p.b.context}</pre></Show></Fold>
}

export function RunStatus(p: { t: ThreadSummary; online: boolean; linked: boolean; lastSeen: number | null; lastEvent?: number; doing?: { what: string; since: number } | null; onStop: () => void }) {
  const [clock, tick] = createSignal(Date.now()), t = p.t, time = () => t.run ? duration(clock() - t.run.startedAt) : ''
  createEffect(() => { if (!t.run && p.linked && p.online) return; tick(Date.now()); const i = setInterval(() => tick(Date.now()), 1000); onCleanup(() => clearInterval(i)) })
  const line = createMemo((): [string, string] => {
    if (!p.linked) return ['bad', `Reconnecting to the hub.${p.lastEvent ? ` Last confirmed activity ${ago(p.lastEvent)}.` : ''}`]
    if (!p.online) return ['bad', `${t.label.machine} is offline. Last contact ${ago(p.lastSeen)}.${t.run ? ' The state of this turn is unknown until it returns.' : ''}`]
    if (t.run?.status === 'unknown') return ['wait', 'Checking what happened on the machine.']
    if (t.resumes) return ['wait', 'A restart cut this turn short. It goes on by itself in a moment.']
    if (t.waiting) return ['wait', `Waiting for you · ${time()}`]
    if (t.run?.background) return ['on', `Running in the background: ${t.run.background.join(' · ')}. You can write meanwhile.`]
    if (t.run) return ['on pulse', `${cap(t.label.adapter)} is working · ${time()}${p.doing ? ` · ${p.doing.what}${clock() - p.doing.since > 5000 ? ` for ${duration(clock() - p.doing.since)}` : ''}` : p.lastEvent && clock() - p.lastEvent > 60_000 ? ` · nothing new for ${duration(clock() - p.lastEvent)}` : ''}`]
    return t.contextPending ? ['on', 'The reviewed context goes with your next message.'] : ['', '']
  })
  return <Show when={line()[1]}><div class="status row" role="status"><span class={'dot ' + line()[0]} /><span class="clip" title={line()[1]}>{line()[1]}</span><Show when={p.online && t.run?.background}><button class="quiet push" title="Ends what runs in the background" onClick={p.onStop}>Stop it</button></Show></div></Show>
}
