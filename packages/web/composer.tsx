import { useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type Ref } from 'react'
import { IMAGE_TYPES, LIMITS, type Attachment, type Mode, type Permission, type Profile, type ThreadSummary } from '../protocol/index.ts'
import { actionId, api, local, upload } from './api.ts'
import { mod } from './palette.tsx'
import { cap, Err, Icon, Sheet } from './ui.tsx'

export type Payload = { text: string; attachments: string[]; model: string | null; effort: string | null; mode: Mode; actionId: string }
export type ComposerHandle = { insert(text: string, replace?: boolean): void; focus(): void }
type Option = { id: string; label: string; hint?: string; icon?: Parameters<typeof Icon>[0]['n']; run?: () => void }
type Saved = { files?: Attachment[]; model?: string; effort?: string; mode?: Mode }
const read = (k: string): Saved => { try { return JSON.parse(local.get(k) || '{}') } catch { return {} } }
export const fine = () => matchMedia('(pointer:fine)').matches
const LEVELS = [
  { id: 'ask', label: 'Ask', short: 'Ask', icon: 'shield', about: 'Checks before commands and edits' },
  { id: 'edits', label: 'Allow edits', short: 'Edits', icon: 'pen', about: 'Edits files freely, asks for most commands' },
  { id: 'all', label: 'Allow everything', short: 'All', icon: 'bolt', about: 'Runs any command without asking' },
] as const
const nice = (model: string) => /^[a-z]+$/.test(model) ? cap(model) : model
const narrow = () => matchMedia('(max-width:760px)').matches

export function Composer(p: {
  id: string; ref?: Ref<ComposerHandle>; placeholder: string; profile?: Profile; initialModel?: string | null; target: ReactNode; files: { machineId: string; checkoutId: string } | null
  ready: boolean; running?: boolean; blocked?: string; history?: string[]; commands?: Option[]; compact?: boolean; rows?: number; permission?: Permission | null; onPermission: (p: Permission) => unknown; onSend: (m: Payload) => Promise<unknown>; onStop?: () => Promise<unknown>
}) {
  const key = 'draft:' + p.id, okey = 'opts:' + p.id, box = useRef<HTMLTextAreaElement>(null), picker = useRef<HTMLInputElement>(null)
  const [text, setText] = useState(() => local.get(key)), [o, setO] = useState<Saved>(() => { const s = read(okey); return { ...s, model: s.model ?? p.initialModel ?? '' } })
  const [err, setErr] = useState(''), [busy, setBusy] = useState(false), [up, setUp] = useState(0), [drag, setDrag] = useState(false), [tall, setTall] = useState(false), [open, setOpen] = useState<'' | 'tune' | 'permit'>(''), [want, setWant] = useState<Permission | null>(null)
  const [menu, setMenu] = useState<{ kind: '@' | '/'; from: number; q: string } | null>(null), [found, setFound] = useState<string[] | null>(null), [pick, setPick] = useState(0)
  const act = useRef(''), hist = useRef(-1), files = o.files ?? [], models = p.profile?.models ?? [], efforts = p.profile?.efforts ?? [], plan = o.mode === 'plan'
  const model = models.includes(o.model ?? '') ? o.model! : '', effort = efforts.includes(o.effort ?? '') ? o.effort! : ''
  // Shown at once; the saved value takes over when it arrives.
  const permission = want ?? p.permission ?? p.profile?.permission ?? 'ask', level = LEVELS.find((x) => x.id === permission)!
  useEffect(() => setWant(null), [p.permission])
  const permit = async (v: Permission) => {
    close(); setErr('')
    if (v === permission) return
    setWant(v)
    try { await p.onPermission(v) } catch (e: any) { setWant(null); setErr(e.message) }
  }
  const change = (v: string) => { setText(v); local.set(key, v); act.current = '' }
  const set = (n: Saved) => { act.current = ''; setO((x) => { const y = { ...x, ...n }; local.set(okey, JSON.stringify(y)); return y }) }
  const [caret, setCaret] = useState<{ at: number } | null>(null)
  const put = (v: string, at: number) => { change(v); setCaret({ at }) }
  // In the same commit as the text: a later frame could move the caret under the next keystroke.
  useLayoutEffect(() => { if (caret) { box.current?.focus(); box.current?.setSelectionRange(caret.at, caret.at) } }, [caret])

  useImperativeHandle(p.ref, () => ({ insert(t, replace) { const v = replace ? t : (box.current!.value.trim() ? box.current!.value.trimEnd() + '\n\n' : '') + t; put(v, v.length) }, focus: () => box.current?.focus() }))
  useLayoutEffect(() => { const e = box.current!; if (CSS.supports('field-sizing', 'content')) return; e.style.height = 'auto'; e.style.height = e.scrollHeight + 'px' }, [text])

  // ---- @ and / menus
  const locate = (v: string, at: number) => {
    const head = v.slice(0, at), f = head.match(/(?:^|\s)@([^\s@]*)$/), c = head.match(/^\/([a-z]*)$/i)
    setPick(0); setMenu(f && p.files ? { kind: '@', from: at - f[1]!.length - 1, q: f[1]! } : c ? { kind: '/', from: 0, q: c[1]! } : null)
  }
  useEffect(() => {
    if (menu?.kind !== '@' || !p.files) return setFound(null)
    let live = true
    const t = setTimeout(() => api<{ files: string[] }>('GET', `/api/machines/${p.files!.machineId}/files?checkout=${encodeURIComponent(p.files!.checkoutId)}&q=${encodeURIComponent(menu.q)}`).then((r) => { if (live) setFound(r.files) }, () => { if (live) setFound([]) }), 90)
    return () => { live = false; clearTimeout(t) }
  }, [menu?.kind, menu?.q, p.files?.checkoutId, p.files?.machineId])
  const commands: Option[] = useMemo(() => [
    { id: 'plan', label: plan ? 'Leave plan mode' : 'Plan first', hint: 'Propose before changing anything', icon: 'list', run: () => set({ mode: plan ? 'default' : 'plan' }) },
    { id: 'image', label: 'Attach image', icon: 'image', run: () => picker.current?.click() },
    ...(p.files ? [{ id: 'file', label: 'Mention a file', hint: '@', icon: 'file' as const }] : []),
    ...(p.compact ? [{ id: 'compact', label: 'Compact context', hint: 'Sends /compact to Claude', icon: 'fold' as const }] : []), ...(p.commands ?? []),
  ], [plan, p.compact, p.commands, !!p.files])
  const options: Option[] = !menu ? [] : menu.kind === '@' ? (found ?? []).map((f) => ({ id: f, label: f.slice(f.lastIndexOf('/') + 1), hint: f.includes('/') ? f.slice(0, f.lastIndexOf('/')) : '', icon: 'file' })) : commands.filter((c) => (c.id + ' ' + c.label).toLowerCase().includes(menu.q.toLowerCase()))
  const choose = (x: Option) => {
    const at = box.current!.selectionStart, rest = text.slice(at), before = text.slice(0, menu!.from)
    setMenu(null)
    if (menu!.kind === '@') { const m = /\s/.test(x.id) ? `@"${x.id}" ` : `@${x.id} `; return put(before + m + rest.replace(/^ /, ''), before.length + m.length) }
    if (x.id === 'compact') return put('/compact', 8)
    if (x.id === 'file') { put('@' + rest, 1); return setMenu({ kind: '@', from: 0, q: '' }) }
    put(rest, 0); x.run?.()
  }

  // ---- images
  const attach = async (list: Iterable<File>) => {
    const imgs = [...list].filter((f) => f.type.startsWith('image/')); if (!imgs.length) return
    setErr('')
    let have = files
    for (const f of imgs) {
      if (have.length >= LIMITS.images) { setErr(`Up to ${LIMITS.images} images per message.`); break }
      if (!(IMAGE_TYPES as readonly string[]).includes(f.type)) { setErr('Attach a PNG, JPEG, WebP or GIF image.'); continue }
      if (f.size > LIMITS.imageBytes) { setErr(`${f.name} is larger than 4 MB.`); continue }
      setUp((n) => n + 1)
      try { have = [...have, await upload(f)]; set({ files: have }) } catch (e: any) { setErr(e.message) } finally { setUp((n) => n - 1) }
    }
  }
  const drop = (a: Attachment) => { set({ files: files.filter((f) => f.id !== a.id) }); api('DELETE', `/api/attachments/${a.id}`).catch(() => {}) }

  const can = p.ready && !busy && !up && !p.blocked && (!!text.trim() || files.length > 0)
  const send = async () => {
    if (!can) return
    setBusy(true); setErr(''); setMenu(null)
    act.current ||= actionId() // the same id is reused if this exact message is retried
    try { await p.onSend({ text, attachments: files.map((f) => f.id), model: model || null, effort: effort || null, mode: o.mode ?? 'default', actionId: act.current }); change(''); set({ files: [], mode: 'default' }); setTall(false); hist.current = -1 } catch (e: any) { setErr(e.message) } finally { setBusy(false) }
  }
  const keys = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return
    if (menu && options.length) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); return setPick((pick + (e.key === 'ArrowDown' ? 1 : options.length - 1)) % options.length) }
      if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); return choose(options[Math.min(pick, options.length - 1)]!) }
    }
    if (e.key === 'Escape' && menu) { e.preventDefault(); e.stopPropagation(); return setMenu(null) }
    if (e.key === 'Tab' && e.shiftKey && !menu) { e.preventDefault(); return set({ mode: plan ? 'default' : 'plan' }) }
    if (e.key === 'Enter' && ((!e.shiftKey && fine() && !tall) || e.metaKey || e.ctrlKey)) { e.preventDefault(); return void send() }
    const h = p.history ?? [], at = e.currentTarget.selectionStart, recalled = hist.current >= 0 && text === h[h.length - 1 - hist.current]
    if (h.length && ((e.key === 'ArrowUp' && at === 0 && (!text || recalled)) || (e.key === 'ArrowDown' && recalled && (at === 0 || at === text.length)))) {
      const n = hist.current + (e.key === 'ArrowUp' ? 1 : -1); if (n >= h.length) return
      e.preventDefault(); hist.current = n; const v = n < 0 ? '' : h[h.length - 1 - n]!; put(v, e.key === 'ArrowUp' ? 0 : v.length)
    }
  }
  const choices = (name: string, list: string[], value: string, on: (v: string) => void) => list.length > 0 && <fieldset><legend>{name}</legend>
    {['', ...list].map((x) => <label key={x} className={x === value ? 'on' : ''}><input type="radio" className="sr" name={name + p.id} checked={x === value} onChange={() => on(x)} /><span className="clip">{!x ? 'Default' : name === 'Effort' ? cap(x) : nice(x)}</span>{x === value && <Icon n="check" />}</label>)}</fieldset>
  const tuning = <div className="tune">{choices('Model', models, model, (v) => set({ model: v }))}{choices('Effort', efforts, effort, (v) => set({ effort: v }))}</div>
  const levels = <div className="levels" role="menu" aria-label="Permissions" onKeyDown={(e) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
    e.preventDefault(); const l = [...e.currentTarget.querySelectorAll('button')], at = l.indexOf(document.activeElement as HTMLButtonElement); l[(at + (e.key === 'ArrowDown' ? 1 : l.length - 1)) % l.length]!.focus()
  }}>{LEVELS.map((x) => <button key={x.id} role="menuitemradio" aria-checked={x.id === permission} className={x.id} onClick={() => void permit(x.id)}><Icon n={x.icon} /><span className="grow"><b>{x.label}</b><small>{x.about}</small></span>{x.id === permission && <Icon n="check" />}</button>)}</div>
  const pop = useRef<HTMLDivElement>(null), tuner = useRef<HTMLButtonElement>(null), guard = useRef<HTMLButtonElement>(null)
  const close = () => { (open === 'tune' ? tuner : guard).current?.focus(); setOpen('') }
  useEffect(() => {
    if (!open || narrow()) return
    const from = open === 'tune' ? tuner : guard, el = pop.current
    el?.querySelector<HTMLElement>('input:checked,[aria-checked=true]')?.focus()
    const out = (e: Event) => { if (!el?.contains(e.target as Node) && !from.current?.contains(e.target as Node)) setOpen('') }
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape' || (e.key === 'Enter' && open === 'tune')) { e.preventDefault(); setOpen(''); from.current?.focus() } else if (e.key === 'Tab') setOpen('') }
    document.addEventListener('pointerdown', out); el?.addEventListener('keydown', key); return () => { document.removeEventListener('pointerdown', out); el?.removeEventListener('keydown', key) }
  }, [open])
  const menuId = 'menu-' + p.id
  const long = tall || text.split('\n').length > 5
  return <div className="compose"><div className={'composer' + (long ? ' long' : '') + (drag ? ' drag' : '') + (plan ? ' planning' : '')} onDragOver={(e) => { if ([...e.dataTransfer.items].some((i) => i.kind === 'file')) { e.preventDefault(); setDrag(true) } }} onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setDrag(false) }} onDrop={(e) => { e.preventDefault(); setDrag(false); void attach(e.dataTransfer.files) }}>
    {menu && (options.length > 0 || menu.kind === '@') && <div className="pop" role="listbox" id={menuId} aria-label={menu.kind === '@' ? 'Files' : 'Commands'}>
      {options.map((x, i) => <div key={x.id} id={menuId + i} role="option" aria-selected={i === pick} ref={(e) => { if (i === pick) e?.scrollIntoView({ block: 'nearest' }) }} onMouseMove={() => { if (i !== pick) setPick(i) }} onMouseDown={(e) => { e.preventDefault(); choose(x) }}><Icon n={x.icon ?? 'cmd'} /><span className="opt">{x.label}</span><small className="path"><bdi>{x.hint}</bdi></small></div>)}
      {!options.length && <p className="mut">{found ? 'No matching files.' : 'Searching files…'}</p>}</div>}
    {(files.length > 0 || up > 0) && <div className="thumbs">{files.map((f) => <figure key={f.id}><img src={`/api/attachments/${f.id}`} alt={f.name} /><button aria-label={`Remove ${f.name}`} onClick={() => drop(f)}><Icon n="x" /></button></figure>)}{up > 0 && <figure className="loading" role="status">Uploading…</figure>}</div>}
    <textarea ref={box} className={tall ? 'tall' : ''} rows={p.rows ?? 1} style={p.rows ? { minHeight: `${p.rows * 1.55 + 0.5}em` } : undefined} aria-label="Message" placeholder={p.running ? 'Queue a follow-up' : plan ? 'What should be planned?' : p.placeholder} value={text} role="combobox" aria-expanded={!!menu} aria-controls={menuId} aria-autocomplete="list" aria-activedescendant={menu && options.length ? menuId + pick : undefined}
      onChange={(e) => { change(e.target.value); locate(e.target.value, e.target.selectionStart) }} onKeyDown={keys} onBlur={() => setMenu(null)} onPaste={(e) => { const f = [...e.clipboardData.files]; if (f.some((x) => x.type.startsWith('image/'))) { e.preventDefault(); void attach(f) } }} />
    <Err m={err || p.blocked || ''} />{text.length > LIMITS.prompt * 0.8 && <small className={text.length > LIMITS.prompt ? 'err' : 'mut'}>{text.length.toLocaleString()} of {LIMITS.prompt.toLocaleString()} characters</small>}
    {long && <button className="icon corner desk" aria-label={tall ? 'Shrink editor' : 'Expand editor'} title={tall ? 'Shrink editor' : 'Expand editor'} aria-pressed={tall} onClick={() => { setTall(!tall); box.current?.focus() }}><Icon n={tall ? 'fold' : 'expand'} /></button>}
    <div className="controls">
      <input ref={picker} type="file" hidden multiple accept={IMAGE_TYPES.join(',')} onChange={(e) => { void attach(e.target.files ?? []); e.target.value = '' }} />
      <button className="ctl" aria-label="Attach image" title="Attach image" onClick={() => picker.current?.click()}><Icon n="image" /></button>
      <button className={'ctl plan-btn' + (plan ? ' on' : '')} aria-label="Plan" aria-pressed={plan} title="Plan first (Shift+Tab)" onClick={() => set({ mode: plan ? 'default' : 'plan' })}><Icon n="list" /><span>Plan</span></button>
      {p.profile?.permission && <div className="anchor"><button ref={guard} className={'ctl permit ' + permission} aria-haspopup="menu" aria-expanded={open === 'permit'} aria-label={`Permissions: ${level.label}`} title="What this session may do without asking" onClick={() => setOpen(open === 'permit' ? '' : 'permit')}><Icon n={level.icon} /><span className="clip whole">{level.label}</span><span className="clip brief">{level.short}</span></button>
        {open === 'permit' && !narrow() && <div className="pop sheetlet" ref={pop}>{levels}</div>}</div>}
      <span className="push" />
      {models.length + efforts.length > 0 && <div className="anchor end"><button ref={tuner} className="ctl tuner" aria-expanded={open === 'tune'} aria-label={`Model and effort: ${model || 'default model'}, ${effort || 'default'} effort`} title="Model and effort" onClick={() => setOpen(open === 'tune' ? '' : 'tune')}><span className="clip">{model ? nice(model) : 'Default model'}{effort && <i>{cap(effort)}</i>}</span><Icon n="chevd" /></button>
        {open === 'tune' && !narrow() && <div className="pop sheetlet" ref={pop} role="dialog" aria-label="Model and effort">{tuning}</div>}</div>}
      {p.running && p.onStop && <button className="act stop" aria-label="Stop" title="Stop" onClick={() => { setErr(''); p.onStop!().catch((e) => setErr(e.message)) }}><Icon n="stop" /></button>}
      {(!p.running || text.trim() || files.length > 0) && <button className="act primary" aria-label={p.running ? 'Queue' : 'Send'} title={p.running ? 'Queue for after this turn' : 'Send'} onClick={send} disabled={!can} aria-busy={busy}><Icon n={p.running ? 'clock' : 'arrow'} /></button>}</div>
    {drag && <div className="dropzone"><span className="row"><Icon n="image" />Drop images to attach</span></div>}
    {open === 'tune' && narrow() && <Sheet title="Model and effort" onClose={() => setOpen('')}>{tuning}<div className="actions"><button className="primary" onClick={() => setOpen('')}>Done</button></div></Sheet>}
    {open === 'permit' && narrow() && <Sheet title="Permissions" onClose={() => setOpen('')}>{levels}</Sheet>}
  </div>
  <div className="under">{p.target}<span className={'keys desk' + (text.trim() ? ' on' : '')} aria-hidden="true"><kbd>{tall ? mod + '↵' : '↵'}</kbd> {p.running ? 'queue' : 'send'}<kbd>{tall ? '↵' : '⇧↵'}</kbd> new line</span></div></div>
}

export function Queued({ t, onEdit }: { t: ThreadSummary; onEdit: (text: string) => void }) {
  const [err, setErr] = useState(''), q = t.queued
  if (!q) return null
  const go = (m: string, p: string) => api(m, `/api/threads/${t.id}/queue${p}`, m === 'DELETE' ? undefined : {}).catch((e) => { setErr(e.message); throw e })
  return <div className={'queued' + (q.paused ? ' paused' : '')} role="group" aria-label="Queued follow-up"><Icon n={q.paused ? 'hand' : 'clock'} /><div className="grow"><div className="clip">{q.text || 'Image'}</div><small>{q.paused ? `Not sent. ${q.paused}` : 'Sends when this turn completes'}{q.attachments.length ? ` · ${q.attachments.length} image(s)` : ''}</small><Err m={err} /></div>
    {q.paused && <button className="line" disabled={!!t.run} onClick={() => void go('POST', '/send').catch(() => {})}>Send now</button>}
    {!q.attachments.length && <button aria-label="Edit follow-up" className="icon" onClick={() => void go('DELETE', '').then(() => onEdit(q.text), () => {})}><Icon n="edit" /></button>}<button aria-label="Discard follow-up" className="icon" onClick={() => void go('DELETE', '').catch(() => {})}><Icon n="x" /></button></div>
}
