import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import Markdown from 'react-markdown'
import gfm from 'remark-gfm'
import type { EventBody, FileDiff, ThreadEvent, ThreadSummary } from '../protocol/index.ts'
import { api, ago, type Log } from './api.ts'
import { cap, Copy, Diff, Err, Icon, labelText } from './ui.tsx'

type Tool = { k: 'tool'; id: string; name: string; summary: string; waiting?: boolean; done?: Extract<EventBody, { type: 'tool_finished' }> }
type Block =
  | { k: 'user'; id: string; text: string; at: number } | { k: 'text'; id: string; text: string; at: number } | Tool
  | { k: 'ask'; id: string; b: Extract<EventBody, { type: 'approval_requested' }>; decision?: string }
  | { k: 'notice'; id: string; b: Extract<EventBody, { type: 'notice' }> } | { k: 'boundary'; id: string; b: Extract<EventBody, { type: 'boundary' }> }
  | { k: 'end'; id: string; b: Extract<EventBody, { type: 'run_finished' }> }

export function blocks(events: ThreadEvent[]): Block[] {
  const out: Block[] = [], by = new Map<string, any>()
  const add = (key: string | null, b: Block) => { out.push(b); if (key) by.set(key, b) }
  for (const e of events) {
    const b = e.body, r = e.runId ?? ''
    if (b.type === 'user_message') add(null, { k: 'user', id: e.id, text: b.text, at: e.at })
    else if (b.type === 'text') { const x = by.get(r + 't' + b.item); if (x && out.at(-1) === x) x.text += b.delta; else add(r + 't' + b.item, { k: 'text', id: e.id, text: b.delta, at: e.at }) }
    else if (b.type === 'tool_started') { if (!by.has(r + 'x' + b.item)) add(r + 'x' + b.item, { k: 'tool', id: e.id, name: b.name, summary: b.summary }) }
    else if (b.type === 'tool_finished') { const x = by.get(r + 'x' + b.item); if (x) x.done = b }
    else if (b.type === 'approval_requested') { add('a' + b.approvalId, { k: 'ask', id: e.id, b }); const x = by.get(r + 'x' + b.item); if (x) x.waiting = true }
    else if (b.type === 'approval_resolved') { const x = by.get('a' + b.approvalId); if (x) { x.decision = b.decision; const y = by.get(r + 'x' + x.b.item); if (y) y.waiting = false } }
    else if (b.type === 'notice') add(null, { k: 'notice', id: e.id, b })
    else if (b.type === 'boundary') add(null, { k: 'boundary', id: e.id, b })
    else if (b.type === 'run_finished') { for (const x of out) if (x.k === 'ask' && !x.decision) x.decision = 'cancelled'; if (b.status !== 'completed') add(null, { k: 'end', id: e.id, b }) }
  }
  return out
}

const Md = memo(function Md({ text }: { text: string }) {
  return <div className="md"><Markdown remarkPlugins={[gfm]} components={{
    a: ({ href, children }) => <a href={href} target="_blank" rel="noreferrer noopener">{children}</a>, img: ({ alt }) => <span className="mut">[image: {alt}]</span>,
    pre: ({ children, node }) => <div className="codebox"><pre>{children}</pre><Copy label="Copy code" text={(node as any)?.children?.[0]?.children?.map((c: any) => c.value).join('') ?? ''} /></div>,
  }}>{text}</Markdown></div>
})
const ToolRow = memo(function ToolRow({ t, done, waiting, live }: { t: Tool; done: Tool['done']; waiting?: boolean; live: boolean }) {
  const files: FileDiff[] = done?.files ?? [], bad = done && done.status !== 'completed'
  const state = !done ? (!live ? 'not finished' : waiting ? 'waiting' : 'running') : done.status === 'declined' ? 'declined' : done.exitCode != null ? `exit ${done.exitCode}` : done.status === 'failed' ? 'failed' : ''
  return <>
    <details className="tool"><summary><Icon n={!done ? 'cmd' : bad ? 'x' : 'check'} /><span className="clip"><b>{t.name}</b> <span className="mono">{t.summary}</span></span><span className={'amt ' + (bad ? 'err' : '')}>{state}</span></summary>
      <div className="body"><div className="codebox"><pre tabIndex={0}>{t.summary}{done?.output ? '\n\n' + done.output : ''}</pre><Copy label="Copy output" text={done?.output || t.summary} /></div></div></details>
    {files.map((f, i) => <Diff key={i} f={f} open={f.diff.length < 3000} />)}
  </>
})

function Ask({ a, machine, live, online }: { a: Extract<Block, { k: 'ask' }>; machine: string; live: boolean; online: boolean }) {
  const [busy, setBusy] = useState(''), [err, setErr] = useState(''), expired = a.b.expiresAt < Date.now()
  if (a.decision || !live) {
    const d = a.decision ?? 'cancelled'
    return <div className="row mut" style={{ fontSize: 13, padding: '4px 6px' }}><Icon n={d === 'allow' ? 'check' : 'x'} /><span className="clip">{d === 'allow' ? 'Allowed once' : d === 'deny' ? 'Denied' : d === 'expired' ? 'Request expired' : 'Request cancelled'} · <span className="mono">{a.b.command.split('\n')[0]}</span></span></div>
  }
  const go = async (decision: 'allow' | 'deny') => { setBusy(decision); setErr(''); try { await api('POST', `/api/approvals/${a.b.approvalId}`, { decision }) } catch (e: any) { setErr(e.message); setBusy('') } }
  return <div className="box pad approve" role="group" aria-label="Approval needed">
    <div className="row"><span className="warn-t"><Icon n="hand" /></span><b>{a.b.tool === 'Bash' || a.b.tool === 'Command' ? 'Allow this command?' : `Allow ${a.b.tool}?`}</b></div>
    <small className="row" style={{ marginTop: 4 }}><b>{machine}</b><span className="path" title={a.b.cwd}><bdi>{a.b.cwd}</bdi></span></small>
    <pre tabIndex={0}>{a.b.command}</pre>{a.b.reason && <p className="mut" style={{ fontSize: 13, marginBottom: 10 }}>{a.b.reason}</p>}
    <Err m={err || (!online ? `${machine} is offline. You can answer when it reconnects.` : '')} />
    <div className="row go"><button className="line push" disabled={!!busy || !online || expired} onClick={() => go('deny')}>{busy === 'deny' ? 'Denying…' : 'Deny'}</button><button className="primary" disabled={!!busy || !online || expired} onClick={() => go('allow')}>{busy === 'allow' ? 'Allowing…' : 'Allow once'}</button></div>
  </div>
}

export function Transcript({ t, log, online, onMove }: { t: ThreadSummary; log: Log; online: boolean; onMove: () => void }) {
  const list = useMemo(() => blocks(log.events), [log.events]), box = useRef<HTMLDivElement>(null), stick = useRef(true), first = useRef(true)
  const [away, setAway] = useState(false), [max, setMax] = useState(250)
  const bottom = () => { const e = box.current; if (e) e.scrollTop = e.scrollHeight }
  useLayoutEffect(() => { if (stick.current) bottom(); if (list.length) first.current = false }, [list])
  useEffect(() => { const e = box.current!, o = new ResizeObserver(() => { if (stick.current) bottom() }); o.observe(e); o.observe(e.firstElementChild!); return () => o.disconnect() }, [])
  const shown = list.slice(-max)
  let speaker = ''
  // Which agent wrote each run, taken from the boundaries, so old turns keep their original label.
  const moves = list.filter((b) => b.k === 'boundary'), from = moves[0]?.k === 'boundary' ? labelText(moves[0].b.from) : labelText(t.label)
  let who = from
  for (const b of list.slice(0, -max)) if (b.k === 'boundary') who = labelText(b.b.to)
  return <><div className="scroll" ref={box} onScroll={(e) => { const x = e.currentTarget, near = x.scrollHeight - x.scrollTop - x.clientHeight < 60; stick.current = near; setAway(!near) }}>
    <div className="content" role="log" aria-label="Conversation" aria-live="off">
      {list.length > max && <button className="line" style={{ width: '100%' }} onClick={() => { stick.current = false; setMax(max + 500) }}>Show earlier activity</button>}
      {!list.length && <p className="mut">{log.ready ? 'No activity yet.' : 'Loading conversation…'}</p>}
      {shown.map((b) => {
        if (b.k === 'user') { speaker = ''; return <div key={b.id} className="bubble">{b.text}</div> }
        if (b.k === 'boundary') { who = labelText(b.b.to); speaker = ''; return <Boundary key={b.id} b={b.b} /> }
        const head = speaker !== who && (speaker = who) ? <div className="who row" key={b.id + 'h'}><b>{who.split(' · ')[0]}</b><small className="clip">{who.split(' · ').slice(1).join(' · ')}{'at' in b ? ' · ' + new Date(b.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : ''}</small></div> : null
        return <div key={b.id}>{head}{
          b.k === 'text' ? <Md text={b.text} /> : b.k === 'tool' ? <ToolRow t={b} done={b.done} waiting={b.waiting} live={!!t.run} />
            : b.k === 'ask' ? <Ask a={b} machine={t.label.machine} live={!!t.run} online={online} />
              : b.k === 'end' ? <div className={'notice ' + (b.b.status === 'cancelled' ? '' : 'error')}><Icon n={b.b.status === 'cancelled' ? 'stop' : 'hand'} /><div>{b.b.status === 'cancelled' ? 'Stopped.' : b.b.status === 'interrupted' ? 'Interrupted.' : 'The turn failed.'} {b.b.error}</div></div>
                : <div className={'notice ' + b.b.level} role={b.b.level === 'error' ? 'alert' : undefined}><Icon n="hand" /><div><div>{b.b.message}</div>{b.b.resetsAt && <div className="mut">Resets {new Date(b.b.resetsAt).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' })}</div>}{b.b.recovery && <div className="mut">{b.b.recovery}</div>}{b.b.code === 'limit' && <button className="line" style={{ marginTop: 8 }} onClick={onMove}><Icon n="swap" />Switch login</button>}</div></div>
        }</div>
      })}
    </div></div>
    <div style={{ position: 'relative' }}>{away && <button className="latest" onClick={() => { stick.current = true; bottom(); setAway(false) }}><Icon n="down" />Jump to latest</button>}</div></>
}
function Boundary({ b }: { b: Extract<EventBody, { type: 'boundary' }> }) {
  return <details className="boundary"><summary><Icon n="swap" /><span>{labelText(b.from)} → {labelText(b.to)}</span></summary>
    <p className="mut">{b.provenance}{b.files ? ` ${b.files} changed file(s) moved.` : ''}</p>{b.context && <pre tabIndex={0} style={{ marginTop: 8 }}>{b.context}</pre>}</details>
}

export function RunStatus({ t, online, linked, lastSeen, lastEvent }: { t: ThreadSummary; online: boolean; linked: boolean; lastSeen: number | null; lastEvent?: number }) {
  const [, tick] = useState(0)
  useEffect(() => { const i = setInterval(() => tick((n) => n + 1), 1000); return () => clearInterval(i) }, [])
  const s = t.run ? Math.max(0, Math.floor((Date.now() - t.run.startedAt) / 1000)) : 0, time = s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`
  let c = '', m = ''
  if (!linked) { c = 'bad'; m = `Reconnecting to the hub.${lastEvent ? ` Last confirmed activity ${ago(lastEvent)}.` : ''}` }
  else if (!online) { c = 'bad'; m = `${t.label.machine} is offline. Last contact ${ago(lastSeen)}.${t.run ? ' The state of this turn is unknown until it returns.' : ''}` }
  else if (t.run?.status === 'unknown') { c = 'wait'; m = 'Checking what happened on the machine.' }
  else if (t.waiting) { c = 'wait'; m = `Waiting for your approval · ${time}` }
  else if (t.run) { c = 'on pulse'; m = `${cap(t.label.adapter)} is working · ${time}${lastEvent && Date.now() - lastEvent > 10_000 ? ` · last activity ${Math.floor((Date.now() - lastEvent) / 1000)}s ago` : ''}` }
  else if (t.contextPending) { c = 'on'; m = 'The reviewed context goes with your next message.' }
  return <div className="status row" role="status">{m && <><span className={'dot ' + c} /><span className="clip">{m}</span></>}</div>
}
