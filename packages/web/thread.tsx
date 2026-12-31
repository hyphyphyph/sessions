import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import Markdown, { defaultUrlTransform } from 'react-markdown'
import gfm from 'remark-gfm'
import highlight from 'rehype-highlight'
import { imageRef, type Attachment, type FileDiff, type ThreadSummary } from '../protocol/index.ts'
import { api, ago, local, type Log } from './api.ts'
import { answerText, changed, duration, group, kind, summarize, turns, type Ask as AskItem, type Block, type Tool, type Turn } from './turns.ts'
import { cap, Copy, Diff, Err, Icon, labelText, Sheet } from './ui.tsx'

type OnImage = (a: Attachment) => void
function Shot({ a, alt, onImage }: { a: Attachment; alt?: string; onImage: OnImage }) {
  const [gone, setGone] = useState(false)
  if (gone) return <span className="mut">[image: {alt || a.name}]</span>
  return <button type="button" className="shot" title={alt || a.name} aria-label={`Open ${alt || a.name}`} onClick={() => onImage({ ...a, name: alt || a.name })}><img src={`/api/attachments/${a.id}`} alt={alt || a.name} loading="lazy" onError={() => setGone(true)} /></button>
}
const DATA_IMAGE = /^data:image\/(png|jpeg|webp|gif);base64,/i
// Images only ever come from the hub or the message itself, so opening a conversation contacts no other server.
const Md = memo(function Md({ text, images, onImage }: { text: string; images?: Record<string, Attachment>; onImage?: OnImage }) {
  return <div className="md"><Markdown remarkPlugins={[gfm]} rehypePlugins={[[highlight, { detect: false }]]} urlTransform={(u, k) => k === 'src' ? u : defaultUrlTransform(u)} components={{
    a: ({ href, children }) => <a href={href} target="_blank" rel="noreferrer noopener">{children}</a>, 
    img: ({ alt, src }) => { const s = typeof src === 'string' ? src : '', a = images?.[imageRef(s)]
      return a && onImage ? <Shot a={a} alt={alt} onImage={onImage} /> : DATA_IMAGE.test(s) ? <img className="shot" src={s} alt={alt ?? ''} /> : <span className="mut" title={s.slice(0, 300)}>[image: {alt || s.slice(0, 100)}]</span> },
    table: ({ children }) => <div className="table" tabIndex={0}><table>{children}</table></div>,
    pre: ({ children, node }) => { const c: any = node?.children[0], flat = (n: any): string => n.value ?? n.children?.map(flat).join('') ?? '', lang = c?.properties?.className?.map(String).find((x: string) => x.startsWith('language-'))?.slice(9)
      return <div className="codebox"><div className="codehead"><span>{lang ?? 'text'}</span><Copy label="Copy code" text={c ? flat(c) : ''} /></div><pre tabIndex={0}>{children}</pre></div> },
  }}>{text}</Markdown></div>
}, (a, b) => a.text === b.text && Object.values(a.images ?? {}).map((x) => x.id).join() === Object.values(b.images ?? {}).map((x) => x.id).join())

const ICONS = { command: 'cmd', read: 'file', edit: 'edit', search: 'search', web: 'globe', agent: 'agent', other: 'tool' } as const
const status = (t: Tool, live: boolean) => !t.done ? (!live ? 'not finished' : t.waiting ? 'waiting' : 'running') : t.done.status === 'declined' ? 'declined' : t.done.exitCode != null ? `exit ${t.done.exitCode}` : t.done.status === 'failed' ? 'failed' : ''
const isBad = (t: Tool) => !!t.done && t.done.status !== 'completed'
function ToolRow({ t, live }: { t: Tool; live: boolean }) {
  const k = kind(t.name), s = [t.approved && 'allowed once', status(t, live)].filter(Boolean).join(' · '), out = t.done?.output?.trim(), cmd = k === 'command'
  return <><details className="tool" open={isBad(t) && t.done!.status === 'failed' && cmd}><summary><Icon n={ICONS[k]} /><span className="clip">{!cmd && <b>{t.name} </b>}<span className="mono">{t.summary}</span></span>{s && <span className={'amt ' + (isBad(t) ? 'del-t' : t.waiting ? 'warn-t' : '')}>{!t.done && live && !t.waiting && <span className="dot on pulse" />} {s}</span>}</summary>
    <div className="term"><div className="codehead"><span>{cmd ? 'Command' : t.name}</span><Copy label="Copy output" text={out || t.summary} /></div><pre tabIndex={0}><span className="cmdline">{cmd ? '$ ' : ''}{t.summary}</span>{out ? '\n' + out : t.done ? <span className="mut">{'\n'}(no output)</span> : ''}</pre></div></details>{t.said && t.done?.status === 'declined' && <div className="said">You said “{t.said}”</div>}</>
}
function Tools({ tools, live, last, onImage }: { tools: Tool[]; live: boolean; last: boolean; onImage: OnImage }) {
  const shots = tools.flatMap((t) => t.images ?? [])
  const bad = tools.filter(isBad).length, busy = live && tools.some((t) => !t.done), [open, setOpen] = useState<boolean | null>(null), show = open ?? (tools.length < 3 || (live && last)), files = tools.flatMap((t) => (t.done?.files ?? []).map((f, i) => [t.id + i, f, t.approved] as const))
  const few = tools.length < 3, asDiff = (t: Tool) => kind(t.name) === 'edit' && t.done?.status === 'completed' && !!t.done.files?.length
  const shown = few ? tools.filter((t) => !asDiff(t)) : tools, rows = live && last && open === null && shown.length > 5 ? shown.slice(-5) : shown // a lone edit is already described by its diff
  return <div className="activity">{tools.length > 2 && <button className="sum" aria-expanded={show} onClick={() => setOpen(!show)}><span className={'chev' + (show ? ' down' : '')}><Icon n="chev" /></span>{busy ? <span className="dot on pulse" /> : null}<span className="clip">{summarize(tools)}</span>{bad > 0 && <span className="del-t">{bad} not successful</span>}</button>}
    {show && rows.length > 0 && <div className={tools.length > 2 ? 'rows' : ''}>{rows.length < shown.length && <small className="mut pad-s">{shown.length - rows.length} earlier</small>}{rows.map((t) => <ToolRow key={t.id} t={t} live={live} />)}</div>}
    {shots.length > 0 && <div className={'shots' + (shots.length > 1 ? ' many' : '')}>{shots.map((a) => <Shot key={a.id} a={a} onImage={onImage} />)}</div>}
    {files.map(([k, f, approved]) => <Diff key={k} f={f} note={few && approved ? 'allowed once' : ''} open={f.diff.length < 3000 && files.length < 5} />)}</div>
}

function Ask({ a, machine, live, online, agent }: { a: AskItem; machine: string; live: boolean; online: boolean; agent: string }) {
  const [busy, setBusy] = useState(''), [err, setErr] = useState(''), [say, setSay] = useState(''), [reply, setReply] = useState(false), [pick, setPick] = useState<Record<string, string[]>>({}), [other, setOther] = useState<Record<string, string>>({})
  const qs = a.b.questions, plan = a.b.tool === 'Plan', expired = a.b.expiresAt < Date.now()
  if (a.decision || !live) {
    const d = a.decision ?? 'cancelled'
    if (plan && a.decision) return <details className="box plan-card"><summary><Icon n={d === 'allow' ? 'check' : 'x'} /><b>{d === 'allow' ? 'Plan approved' : 'Plan not approved'}</b>{a.reply && <span className="clip mut">{a.reply}</span>}</summary><div className="pad"><Md text={a.b.command} /></div></details>
    if (qs) return <div className="answered">{qs.map((q) => <div key={q.question}>{q.question}</div>)}<b>{d === 'allow' ? a.reply : d === 'expired' ? 'Expired without an answer' : 'Skipped'}</b></div>
    return <div className="row mut decided"><Icon n={d === 'allow' ? 'check' : 'x'} /><span className="clip">{d === 'allow' ? 'Allowed once' : d === 'deny' ? 'Denied' : d === 'expired' ? 'Request expired' : 'Request cancelled'} · <span className="mono">{a.b.command.split('\n')[0]}</span>{a.reply && ` · “${a.reply}”`}</span></div>
  }
  const go = async (decision: 'allow' | 'deny', extra: object = {}) => { setBusy(decision); setErr(''); try { await api('POST', `/api/approvals/${a.b.approvalId}`, { decision, ...extra }) } catch (e: any) { setErr(e.message); setBusy('') } }
  const off = !!busy || !online || expired, answers = qs && Object.fromEntries(qs.map((q) => [q.question, [...(pick[q.question] ?? []), ...(other[q.question]?.trim() ? [other[q.question]!.trim()] : [])].join(', ')]))
  const problem = <Err m={err || (!online ? `${machine} is offline. You can answer when it reconnects.` : expired ? 'This request has expired.' : '')} />
  if (qs) return <div className="box pad approve" role="group" aria-label="Question">
    {qs.map((q) => <fieldset key={q.question}><legend>{q.question}</legend>{q.options.map((x) => { const on = pick[q.question]?.includes(x.label) ?? false
      return <label key={x.label} className={'choice' + (on ? ' on' : '')}><input type={q.multiSelect ? 'checkbox' : 'radio'} name={a.id + q.question} checked={on} onChange={() => { setPick({ ...pick, [q.question]: q.multiSelect ? (on ? pick[q.question]!.filter((y) => y !== x.label) : [...(pick[q.question] ?? []), x.label]) : [x.label] }); if (!q.multiSelect) setOther({ ...other, [q.question]: '' }) }} /><span><b>{x.label}</b>{x.description && <small>{x.description}</small>}</span></label> })}
      <input type="text" aria-label={`Other answer: ${q.question}`} placeholder="Something else" value={other[q.question] ?? ''} onChange={(e) => { setOther({ ...other, [q.question]: e.target.value }); if (!q.multiSelect && e.target.value) setPick({ ...pick, [q.question]: [] }) }} /></fieldset>)}
    {problem}<div className="row go"><button className="line push" disabled={off} onClick={() => go('deny')}>Skip</button><button className="primary" disabled={off || Object.values(answers!).some((x) => !x)} onClick={() => go('allow', { answers })}>{busy === 'allow' ? 'Sending…' : 'Answer'}</button></div></div>
  return <div className={'box pad approve' + (plan ? ' plan-card' : '')} role="group" aria-label="Approval needed">
    <div className="row"><span className="warn-t"><Icon n={plan ? 'list' : 'hand'} /></span><b>{plan ? 'Approve this plan?' : kind(a.b.tool) === 'command' ? 'Allow this command?' : `Allow ${a.b.tool}?`}</b></div>
    {!plan && <small className="row" style={{ marginTop: 4 }}><b>{machine}</b><span className="path" title={a.b.cwd}><bdi>{a.b.cwd}</bdi></span></small>}
    {plan ? <div className="plan-body"><Md text={a.b.command} /></div> : <pre tabIndex={0}>{kind(a.b.tool) === 'edit' ? a.b.command.split('\n').map((l, i) => <span key={i} className={i && l[0] === '+' ? 'add ln' : i && l[0] === '-' ? 'del ln' : 'ln'}>{l || ' '}</span>) : a.b.command}</pre>}
    {a.b.reason && <p className="mut" style={{ fontSize: 13, marginBottom: 10 }}>{a.b.reason}</p>}{plan && <small>Approving starts the work. This session's permission setting then applies.</small>}{problem}
    {reply && <form className="row reply" onSubmit={(e) => { e.preventDefault(); if (say.trim()) void go('deny', { message: say.trim() }) }}><input type="text" autoFocus aria-label={`Tell ${agent} what to do instead`} placeholder={`Tell ${agent} what to do instead`} value={say} onChange={(e) => setSay(e.target.value)} /><button className="line" disabled={off || !say.trim()}>Send</button></form>}
    <div className="row go">{a.b.canReply && !reply && <button className="push" disabled={off} onClick={() => setReply(true)}>{plan ? 'Request changes' : 'Deny with a note'}</button>}<button className={'line' + (a.b.canReply && !reply ? '' : ' push')} disabled={off} onClick={() => go('deny')}>{busy === 'deny' ? 'Denying…' : 'Deny'}</button><button className="primary" disabled={off} onClick={() => go('allow')}>{busy === 'allow' ? 'Allowing…' : plan ? 'Approve plan' : 'Allow once'}</button></div>
  </div>
}

function UserMessage({ t, onReuse, onImage }: { t: Turn; onReuse: (s: string) => void; onImage: (a: Attachment) => void }) {
  const u = t.user!, long = u.text.length > 1400 || u.text.split('\n').length > 18, [all, setAll] = useState(false)
  return <div className="user"><div className="bubble">{u.attachments?.length ? <div className="thumbs">{u.attachments.map((a) => <button key={a.id} aria-label={`Open ${a.name}`} onClick={() => onImage(a)}><img src={`/api/attachments/${a.id}`} alt={a.name} loading="lazy" /></button>)}</div> : null}
    {u.text && <div className={long && !all ? 'clamp' : ''}>{u.text}</div>}{long && <button className="more" aria-expanded={all} onClick={() => setAll(!all)}>{all ? 'Show less' : 'Show all'}</button>}</div>
    <div className="meta-row">{u.text && <><Copy text={u.text} label="Copy message" /><button className="copy" aria-label="Edit and send again" title="Edit and send again" onClick={() => onReuse(u.text)}><Icon n="edit" /></button></>}<time dateTime={new Date(t.at).toISOString()} title={new Date(t.at).toLocaleString()}>{new Date(t.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</time>{u.mode === 'plan' && <span className="tag">Plan</span>}{u.effort && <span className="tag">{cap(u.effort)} effort</span>}</div></div>
}
function Steps({ p, live }: { p: NonNullable<Turn['plan']>; live: boolean }) {
  const done = p.steps.filter((s) => s.status === 'done').length
  return <details className="box steps" open={live}><summary><Icon n="list" /><b>Steps</b><span className="amt">{done} of {p.steps.length} done</span></summary><ol>{p.steps.map((s, i) => <li key={i} className={s.status}><Icon n={s.status === 'done' ? 'check' : s.status === 'active' ? 'chev' : 'circle'} /><span>{s.text}<span className="sr"> ({s.status})</span></span></li>)}</ol></details>
}
const tokens = (n: number) => n < 1000 ? `${n}` : n < 1e6 ? `${Math.round(n / 1000)}k` : `${(n / 1e6).toFixed(1)}M`

type TurnProps = { t: Turn; rev: number; who: string; head: boolean; live: boolean; last: boolean; online: boolean; machine: string; onReuse: (s: string) => void; onMove: () => void; onDiff: () => void; onImage: (a: Attachment) => void }
const TurnView = memo(function TurnView({ t, who, head, live, last, online, machine, onReuse, onMove, onDiff, onImage }: TurnProps) {
  const list = group(t.items), files = changed(t.items), agent = who.split(' · ')[0]!, text = answerText(t), e = t.end
  if (t.boundary) return <Boundary b={t.boundary} />
  return <section className="turn" aria-label={t.user ? `Turn: ${t.user.text.slice(0, 60)}` : 'Activity'}>
    {t.user && <UserMessage t={t} onReuse={onReuse} onImage={onImage} />}
    {head && (list.length > 0 || t.plan || live) && <div className="who row"><b>{agent}</b><small className="clip">{who.split(' · ').slice(1).join(' · ')}{t.model ? ` · ${t.model}` : ''}</small></div>}
    {t.plan && <Steps p={t.plan} live={live} />}
    {list.map((b: Block, i) => b.k === 'text' ? <Md key={b.id} text={b.text} images={b.images} onImage={onImage} /> : b.k === 'tools' ? <Tools key={b.id} tools={b.tools} live={live} last={i === list.length - 1} onImage={onImage} /> : b.k === 'ask' ? <Ask key={b.id} a={b} machine={machine} live={live} online={online} agent={agent} />
      : <div key={b.id} className={'notice ' + b.b.level} role={b.b.level === 'error' && last ? 'alert' : undefined}><Icon n={b.b.level === 'info' ? 'fold' : 'hand'} /><div><div>{b.b.message}</div>{b.b.resetsAt && <div className="mut">Resets {new Date(b.b.resetsAt).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' })}</div>}{b.b.recovery && <div className="mut">{b.b.recovery}</div>}{b.b.code === 'limit' && last && <button className="line" style={{ marginTop: 8 }} onClick={onMove}><Icon n="swap" />Switch login</button>}</div></div>)}
    {live && !list.some((b) => b.k === 'ask' && !b.decision) && <div className="working" aria-hidden><span className="dot on pulse" />{list.length ? 'Working' : 'Starting'}</div>}
    {e && e.status !== 'completed' && <div className={'notice ' + (e.status === 'cancelled' ? '' : 'error')}><Icon n={e.status === 'cancelled' ? 'stop' : 'hand'} /><div className="grow">{e.status === 'cancelled' ? 'Stopped.' : e.status === 'interrupted' ? 'Interrupted.' : 'The turn failed.'} {e.error}</div>{last && t.user?.text && <button className="line" onClick={() => onReuse(t.user!.text)}><Icon n="retry" />Edit and retry</button>}</div>}
    {e && <div className={'foot' + (last ? ' last' : '')}>{files.length > 0 && <button onClick={onDiff} title={files.map((f) => f.path).join('\n')}><Icon n="diff" />{files.length} file{files.length > 1 ? 's' : ''} <span className="add-t">+{files.reduce((n, f) => n + f.additions, 0)}</span> <span className="del-t">−{files.reduce((n, f) => n + f.deletions, 0)}</span></button>}
      <small>{e.durationMs != null && duration(e.durationMs)}{last && e.usage?.contextTokens && e.usage.contextWindow ? <span className={e.usage.contextTokens / e.usage.contextWindow > 0.8 ? 'warn-t' : ''}> · {tokens(e.usage.contextTokens)} of {tokens(e.usage.contextWindow)} context</span> : ''}</small>{text && <Copy text={text} label="Copy response" />}</div>}
  </section>
}, (a, b) => a.rev === b.rev && a.who === b.who && a.head === b.head && a.live === b.live && a.last === b.last && a.machine === b.machine && (a.online === b.online || !b.live) && a.onReuse === b.onReuse)

const day = (n: number) => { const d = new Date(n), x = new Date(), y = new Date(Date.now() - 864e5); return d.toDateString() === x.toDateString() ? 'Today' : d.toDateString() === y.toDateString() ? 'Yesterday' : d.toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric' }) }
export const seenKey = (id: string) => 'seen:' + id

export function Transcript({ t, log, online, onMove, onReuse, onQuote, onDiff }: { t: ThreadSummary; log: Log; online: boolean; onMove: () => void; onReuse: (s: string) => void; onQuote: (s: string) => void; onDiff: () => void }) {
  const all = useMemo(() => turns(log.events), [log.events]), box = useRef<HTMLDivElement>(null), stick = useRef(true), hold = useRef<number | null>(null)
  const [away, setAway] = useState(false), [max, setMax] = useState(40), [img, setImg] = useState<Attachment | null>(null), [quote, setQuote] = useState<{ x: number; y: number; text: string } | null>(null), [askOff, setAskOff] = useState(false)
  const [unread] = useState(() => Number(local.get(seenKey(t.id))) || 0), opened = useRef(0)
  if (!opened.current && log.ready && log.events.length) opened.current = log.events.at(-1)!.seq // what existed when the thread was opened
  const bottom = () => { const e = box.current; if (e) e.scrollTop = e.scrollHeight }
  const pending = !!t.run && t.waiting
  const scan = () => { const x = box.current; if (!x) return; const a = x.querySelector('.approve')?.getBoundingClientRect(), r = x.getBoundingClientRect(); setAskOff(!!a && (a.top > r.bottom - 60 || a.bottom < r.top + 60)) }
  useLayoutEffect(() => { const e = box.current!; if (hold.current != null) { e.scrollTop = e.scrollHeight - hold.current; hold.current = null } else if (stick.current) bottom(); scan() }, [all, max, pending])
  useEffect(() => { const e = box.current!, o = new ResizeObserver(() => { if (stick.current) bottom() }); o.observe(e); o.observe(e.firstElementChild!); return () => o.disconnect() }, [])
  useEffect(() => {
    const seen = () => { const s = log.events.at(-1)?.seq; if (s && document.visibilityState === 'visible') local.set(seenKey(t.id), String(s)) }
    seen(); document.addEventListener('visibilitychange', seen); return () => document.removeEventListener('visibilitychange', seen)
  }, [log.events, t.id])
  useEffect(() => {
    const f = () => {
      const s = getSelection(), n = s?.anchorNode && s.focusNode, c = box.current
      if (!n || s.isCollapsed || !c?.contains(s.anchorNode) || !c.contains(s.focusNode) || !s.toString().trim()) return setQuote(null)
      const r = s.getRangeAt(0).getBoundingClientRect(), b = c.parentElement!.getBoundingClientRect()
      setQuote({ x: Math.min(Math.max(r.left + r.width / 2 - b.left, 60), b.width - 60), y: Math.max(r.top - b.top - 44, 8), text: s.toString().trim() })
    }
    document.addEventListener('selectionchange', f); return () => document.removeEventListener('selectionchange', f)
  }, [])
  const jump = (dir: 1 | -1) => {
    const x = box.current!, top = x.getBoundingClientRect().top, us = [...x.querySelectorAll<HTMLElement>('.user')], at = us.map((u) => u.getBoundingClientRect().top - top)
    const i = dir < 0 ? at.findLastIndex((y) => y < -4) : at.findIndex((y) => y > 30)
    if (i >= 0) { stick.current = false; x.scrollTop += at[i]! - 14 } else if (dir > 0) { stick.current = true; bottom() }
  }
  const shown = all.slice(-max), lastTurn = all.at(-1)
  // Which agent wrote each turn, taken from the boundaries, so old turns keep their original label.
  const first = all.find((x) => x.boundary)?.boundary
  let who = labelText(first ? first.from : t.label), prevDay = day(Date.now()), prevWho = '', prevModel: string | null | undefined, marked = !unread || unread >= opened.current
  for (const x of all.slice(0, -max)) if (x.boundary) who = labelText(x.boundary.to)
  return <><div className="scroll" ref={box} onScroll={(e) => { const x = e.currentTarget, near = x.scrollHeight - x.scrollTop - x.clientHeight < 60; stick.current = near; setAway(!near); setQuote(null); scan() }}>
    <div className="content" role="log" aria-label="Conversation" aria-live="off">
      {all.length > max && <button className="line" style={{ width: '100%' }} onClick={() => { const e = box.current!; stick.current = false; hold.current = e.scrollHeight - e.scrollTop; setMax(max + 40) }}>Show {Math.min(40, all.length - max)} earlier turns</button>}
      {!all.length && (log.ready ? <p className="mut">No activity yet.</p> : <div className="skeleton" role="status"><span className="sr">Loading conversation</span><i /><i /><i /></div>)}
      {shown.map((x) => {
        if (x.boundary) who = labelText(x.boundary.to)
        const d = day(x.at), sep = d !== prevDay ? <div className="day"><span>{d}</span></div> : null; prevDay = d
        const fresh = !marked && x.rev > unread && x.rev <= opened.current; if (fresh) marked = true
        const last = x === lastTurn, model = x.model ?? prevModel, head = !x.boundary && (who !== prevWho || model !== prevModel) // named again only when it changes
        if (!x.boundary && (x.items.length || x.plan)) { prevWho = who; prevModel = model }
        return <div key={x.id}>{sep}{fresh && <div className="day new"><span>New since your last visit</span></div>}<TurnView t={x} rev={x.rev} who={who} head={head} live={last && !!t.run && !x.end} last={last} online={online} machine={t.label.machine} onReuse={onReuse} onMove={onMove} onDiff={onDiff} onImage={setImg} /></div>
      })}
    </div></div>
    {quote && <button className="quote line" style={{ left: quote.x, top: quote.y }} onMouseDown={(e) => { e.preventDefault(); onQuote(quote.text.split('\n').map((l) => '> ' + l).join('\n') + '\n\n'); getSelection()?.removeAllRanges() }}><Icon n="quote" />Quote</button>}
    <div style={{ position: 'relative' }}><div className="float">{pending && askOff ? <button className="need" onClick={() => box.current!.querySelector('.approve')?.scrollIntoView({ block: 'center' })}><Icon n="hand" />{t.label.adapter === 'claude' ? 'Claude' : 'Codex'} needs your answer</button>
      : away && <><button className="icon" aria-label="Previous message" onClick={() => jump(-1)}><Icon n="up" /></button><button className="icon" aria-label="Next message" onClick={() => jump(1)}><Icon n="chevd" /></button><button onClick={() => { stick.current = true; bottom(); setAway(false) }}><Icon n="down" />Jump to latest</button></>}</div></div>
    {img && <Sheet title={img.name} onClose={() => setImg(null)} wide><img className="full" src={`/api/attachments/${img.id}`} alt={img.name} /></Sheet>}</>
}
function Boundary({ b }: { b: NonNullable<Turn['boundary']> }) {
  return <details className="boundary"><summary><span className="clip">{labelText(b.from)} → {labelText(b.to)}</span><Icon n="chevd" /></summary>
    <p className="mut">{b.provenance}{b.files ? ` ${b.files} changed file(s) moved.` : ''}</p>{b.context && <pre tabIndex={0} style={{ marginTop: 8 }}>{b.context}</pre>}</details>
}

export function RunStatus({ t, online, linked, lastSeen, lastEvent }: { t: ThreadSummary; online: boolean; linked: boolean; lastSeen: number | null; lastEvent?: number }) {
  const [, tick] = useState(0)
  useEffect(() => { if (!t.run && linked && online) return; const i = setInterval(() => tick((n) => n + 1), 1000); return () => clearInterval(i) }, [!!t.run, linked, online])
  const time = t.run ? duration(Date.now() - t.run.startedAt) : ''
  let c = '', m = ''
  if (!linked) { c = 'bad'; m = `Reconnecting to the hub.${lastEvent ? ` Last confirmed activity ${ago(lastEvent)}.` : ''}` }
  else if (!online) { c = 'bad'; m = `${t.label.machine} is offline. Last contact ${ago(lastSeen)}.${t.run ? ' The state of this turn is unknown until it returns.' : ''}` }
  else if (t.run?.status === 'unknown') { c = 'wait'; m = 'Checking what happened on the machine.' }
  else if (t.waiting) { c = 'wait'; m = `Waiting for you · ${time}` }
  else if (t.run) { c = 'on pulse'; m = `${cap(t.label.adapter)} is working · ${time}${lastEvent && Date.now() - lastEvent > 10_000 ? ` · last activity ${duration(Date.now() - lastEvent)} ago` : ''}` }
  else if (t.contextPending) { c = 'on'; m = 'The reviewed context goes with your next message.' }
  return m ? <div className="status row" role="status"><span className={'dot ' + c} /><span>{m}</span></div> : null
}
export type { FileDiff }
