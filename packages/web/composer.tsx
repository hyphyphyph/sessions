import * as fileUpload from '@zag-js/file-upload'
import * as menu from '@zag-js/menu'
import * as popover from '@zag-js/popover'
import { normalizeProps, useMachine } from '@zag-js/solid'
import { createEffect, createMemo, createSignal, createUniqueId, For, on, onCleanup, Show, type JSX } from 'solid-js'
import { Portal } from 'solid-js/web'
import { effortsOf, isImage, LIMITS, type Attachment, type Mode, type Pending, type Permission, type Profile, type ThreadSummary } from '../protocol/index.ts'
import { actionId, api, local, upload } from './api.ts'
import { mod } from './palette.tsx'
import { FileLabel, named } from './shot.tsx'
import { cap, Err, Icon, modelChoices, Radios, type IconName } from './ui.tsx'
import { Swatch } from './usage.tsx'

export type Payload = { text: string; attachments: string[]; model: string | null; effort: string | null; mode: Mode; actionId: string }
export type ComposerHandle = { insert(text: string, replace?: boolean): void; focus(): void }
export type Option = { id: string; label: string; hint?: string; icon?: IconName; run?: () => void }
type Saved = { files?: Attachment[]; model?: string; effort?: string; mode?: Mode }
const read = (k: string): Saved => { try { return JSON.parse(local.get(k) || '{}') } catch { return {} } }
const fine = () => matchMedia('(pointer:fine)').matches
export const LEVELS = [
  { id: 'ask', label: 'Ask', short: 'Ask', icon: 'shield', about: 'Checks before commands and edits' },
  { id: 'edits', label: 'Allow edits', short: 'Edits', icon: 'pen', about: 'Edits files freely, asks for most commands' },
  { id: 'all', label: 'Allow everything', short: 'All', icon: 'bolt', about: 'Runs any command without asking' },
] as const
const hasFiles = (e: DragEvent) => [...e.dataTransfer?.items ?? []].some((i) => i.kind === 'file')

/** What the session may do without asking. A menu above the button, or a bottom sheet on phones (see style.css). */
function Permissions(p: { value: Permission; onChange: (v: Permission) => void }) {
  const id = createUniqueId(), level = () => LEVELS.find((x) => x.id === p.value)!
  const service = useMachine(menu.machine, () => ({ id, positioning: { placement: 'top-start' as const, gutter: 8 }, onSelect: (e: { value: string }) => p.onChange(e.value as Permission) })), m = createMemo(() => menu.connect(service, normalizeProps))
  createEffect(on(createMemo(() => m().open), (open) => { if (open) m().setHighlightedValue(p.value) }, { defer: true }))
  return <div class="anchor"><button {...m().getTriggerProps()} class={'ctl permit ' + p.value} aria-label={`Permissions: ${level().label}`} title="What this session may do without asking"><Icon n={level().icon} /><span class="clip whole">{level().label}</span><span class="clip brief">{level().short}</span></button>
    <Show when={m().open}><Portal><div {...m().getPositionerProps()} class="over"><div {...m().getContentProps()} class="pop sheetlet levels">
      <For each={LEVELS}>{(x) => <div {...m().getOptionItemProps({ type: 'radio', value: x.id, checked: x.id === p.value })} class={'level ' + x.id}><Icon n={x.icon} /><span class="grow"><b>{x.label}</b><small>{x.about}</small></span><Show when={x.id === p.value}><Icon n="check" /></Show></div>}</For></div></div></Portal></Show></div>
}

const level = (e: string) => e === 'xhigh' ? 'Extra high' : cap(e)
/** The models of a login, the default first, and the effort levels of the chosen one. */
function Tuning(p: { profile: Profile; model: string; effort: string; onModel: (v: string) => void; onEffort: (v: string) => void }) {
  const id = createUniqueId(), [more, setMore] = createSignal(false); let box: HTMLDivElement | undefined
  const service = useMachine(popover.machine, () => ({ id, positioning: { placement: 'top-end' as const, gutter: 8 }, initialFocusEl: () => box?.querySelector<HTMLElement>('input:checked') ?? null, onOpenChange: (e: { open: boolean }) => { if (e.open) setMore(false) } })), pop = createMemo(() => popover.connect(service, normalizeProps))
  const all = createMemo(() => modelChoices(p.profile)), older = () => all().filter((m) => m.older), shown = createMemo(() => all().filter((m) => !m.older || more() || m.value === p.model)), efforts = createMemo(() => effortsOf(p.profile, p.model))
  const name = () => { const x = all().find((m) => m.value === p.model); return x?.value ? x.label : x?.usual ?? 'Default model' }
  return <div class="anchor end"><button {...pop().getTriggerProps()} class="ctl tuner" aria-label={`Model and effort: ${name()}${p.model ? '' : ' (default)'}, ${p.effort ? level(p.effort).toLowerCase() : 'default'} effort`} title="Model and effort"><span class="clip">{name()}<Show when={p.effort}><i>{level(p.effort)}</i></Show></span><Icon n="chevd" /></button>
    <Show when={pop().open}><Portal><div {...pop().getPositionerProps()} class="over"><div {...pop().getContentProps()} ref={box} class="pop sheetlet wider" onKeyDown={(e) => { if (e.key === 'Enter' && (e.target as HTMLElement).tagName === 'INPUT') { e.preventDefault(); pop().setOpen(false) } }}>
      <h2 {...pop().getTitleProps()} class="phone-only">Model and effort</h2>
      <div class="tune models"><Show when={p.profile.models.length}><Radios label="Model" value={p.model} items={shown()} onChange={p.onModel}>{(x, on) => <><span class="what"><b class="clip">{x.label}</b><Show when={!x.older && x.about}><small class="clip">{x.about}</small></Show></span><Show when={on()}><Icon n="check" /></Show></>}</Radios></Show>
        <Show when={older().some((m) => m.value !== p.model)}><button class="quiet" aria-expanded={more()} onClick={() => setMore(!more())}><Icon n={more() ? 'chevd' : 'chev'} />{more() ? 'Hide older models' : 'Older models'}</button></Show></div>
      <Show when={efforts().length} fallback={<Show when={p.profile.efforts.length}><p class="mut none">This model has no effort setting.</p></Show>}><Radios class="tune chips" label="Effort" value={p.effort} items={['', ...efforts()].map((value) => ({ value }))} onChange={p.onEffort}>{(x) => <>{x.value ? level(x.value) : 'Default'}</>}</Radios></Show>
      <button class="primary phone-only" onClick={() => pop().setOpen(false)}>Done</button></div></div></Portal></Show></div>
}

export type Place = { name: string; value: string; items: { value: string; label: string; note?: string; /** Percent of its limit. */ used?: number; color?: string }[]; onChange: (v: string) => void }
/** Where a new session will run: the line under the composer, which opens a menu to change it. */
export function Destination(p: { /** What is chosen with it, if not where the session runs. */ of?: string; parts: string[]; dot?: string; color?: string; places: Place[] }) {
  const id = createUniqueId(); let box: HTMLDivElement | undefined
  const service = useMachine(popover.machine, () => ({ id, positioning: { placement: 'top-start' as const, gutter: 8 }, initialFocusEl: () => box?.querySelector<HTMLElement>('input:checked') ?? null })), pop = createMemo(() => popover.connect(service, normalizeProps))
  return <><button {...pop().getTriggerProps()} class="target" aria-label={`${p.of ?? 'Destination'}: ${p.parts.join(', ')}. Change`}><Show when={p.dot !== undefined}><span class={'dot ' + p.dot} /></Show><Show when={p.color}>{(c) => <Swatch color={c()} />}</Show><span class="clip">{p.parts[0]}<For each={p.parts.slice(1)}>{(x) => <i>{x}</i>}</For></span><Icon n="chevd" /></button>
    <Show when={pop().open}><Portal><div {...pop().getPositionerProps()} class="over"><div {...pop().getContentProps()} ref={box} class="pop sheetlet places" onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); pop().setOpen(false) } }}>
      <h2 {...pop().getTitleProps()} class="phone-only">{p.of ?? 'Where it runs'}</h2>
      <div class="tune"><For each={p.places}>{(g) => <Radios label={g.name} value={g.value} items={g.items} onChange={g.onChange}>{(x, on) => <><Show when={x.color}>{(c) => <Swatch color={c()} />}</Show><span class="clip" title={x.label}>{x.label}<Show when={x.note}><small> · {x.note}</small></Show></span><Show when={x.used !== undefined}><small class={'used' + (x.used! >= 90 ? ' warn-t' : '')} title="Used of its plan limit">{Math.floor(x.used!)}%<span class="sr"> used</span></small></Show><Show when={on()}><Icon n="check" /></Show></>}</Radios>}</For></div>
      <button class="primary phone-only" onClick={() => pop().setOpen(false)}>Done</button></div></div></Portal></Show></>
}

export function Composer(p: {
  id: string; handle?: (h: ComposerHandle) => void; placeholder: string; profile?: Profile; initialModel?: string | null; target: JSX.Element; files: { machineId: string; checkoutId: string } | null
  ready: boolean; running?: boolean; blocked?: string; history?: string[]; commands?: Option[]; compact?: boolean; /** Used for one message, so its choices are not kept for the next. */ once?: boolean; rows?: number; permission?: Permission | null; onPermission: (p: Permission) => unknown; onSend: (m: Payload) => Promise<unknown>; onStop?: () => Promise<unknown>
}) {
  const key = 'draft:' + p.id, okey = 'opts:' + p.id, menuId = 'menu-' + p.id, saved = read(okey)
  let box!: HTMLTextAreaElement, frame!: HTMLDivElement, act = '', hist = -1
  const [text, setText] = createSignal(local.get(key)), [o, setO] = createSignal<Saved>(saved)
  const [err, setErr] = createSignal(''), [busy, setBusy] = createSignal(false), [up, setUp] = createSignal(0), [tall, setTall] = createSignal(false), [want, setWant] = createSignal<Permission | null>(null)
  const [list, setList] = createSignal<{ kind: '@' | '/'; from: number; q: string } | null>(null), [found, setFound] = createSignal<string[] | null>(null), [pick, setPick] = createSignal(0)
  const files = () => o().files ?? [], models = () => p.profile?.models ?? [], efforts = () => p.profile ? effortsOf(p.profile, model()) : [], plan = () => o().mode === 'plan'
  const wanted = () => o().model ?? p.initialModel ?? '', model = () => models().includes(wanted()) ? wanted() : '', effort = () => efforts().includes(o().effort ?? '') ? o().effort! : ''
  // Shown at once; the saved value takes over when it arrives.
  const permission = () => want() ?? p.permission ?? p.profile?.permission ?? 'ask'
  createEffect(on(createMemo(() => p.permission), () => setWant(null)))
  const permit = async (v: Permission) => {
    setErr('')
    if (v === permission()) return
    setWant(v)
    try { await p.onPermission(v) } catch (e: any) { setWant(null); setErr(e.message) }
  }
  const change = (v: string) => { setText(v); local.set(key, v); act = '' }
  const set = (n: Saved) => { act = ''; local.set(okey, JSON.stringify(setO({ ...o(), ...n }))) }
  const put = (v: string, at: number) => { change(v); box.focus(); box.setSelectionRange(at, at) }
  p.handle?.({ insert(t, replace) { const v = replace ? t : (box.value.trim() ? box.value.trimEnd() + '\n\n' : '') + t; put(v, v.length) }, focus: () => box.focus() })
  createEffect(on(text, () => { if (CSS.supports('field-sizing', 'content')) return; box.style.height = 'auto'; box.style.height = box.scrollHeight + 'px' }))

  // ---- @ and / menus. Zag's popover places and closes them. What they offer follows the caret inside a longer text, which no Zag machine covers.
  const locate = (v: string, at: number) => {
    const head = v.slice(0, at), f = head.match(/(?:^|\s)@([^\s@]*)$/), c = head.match(/^\/([a-z]*)$/i)
    setPick(0); setList(f && p.files ? { kind: '@', from: at - f[1]!.length - 1, q: f[1]! } : c ? { kind: '/', from: 0, q: c[1]! } : null)
  }
  createEffect(() => {
    const l = list(), at = p.files
    if (l?.kind !== '@' || !at) return void setFound(null)
    let live = true
    const t = setTimeout(() => api<{ files: string[] }>('GET', `/api/machines/${at.machineId}/files?checkout=${encodeURIComponent(at.checkoutId)}&q=${encodeURIComponent(l.q)}`).then((r) => { if (live) setFound(r.files) }, () => { if (live) setFound([]) }), 90)
    onCleanup(() => { live = false; clearTimeout(t) })
  })
  const commands = (): Option[] => [
    { id: 'plan', label: plan() ? 'Leave plan mode' : 'Plan first', hint: 'Propose before changing anything', icon: 'list', run: () => set({ mode: plan() ? 'default' : 'plan' }) },
    { id: 'attach', label: 'Attach files', hint: 'Images, documents, anything', icon: 'clip', run: () => drops().openFilePicker() },
    ...(p.files ? [{ id: 'file', label: 'Mention a file', hint: '@', icon: 'file' as const }] : []),
    ...(p.compact ? [{ id: 'compact', label: 'Compact context', hint: 'Sends /compact to Claude', icon: 'fold' as const }] : []), ...(p.commands ?? []),
  ]
  const options = createMemo((): Option[] => { const l = list(); return !l ? [] : l.kind === '@' ? (found() ?? []).map((f) => ({ id: f, label: f.slice(f.lastIndexOf('/') + 1), hint: f.includes('/') ? f.slice(0, f.lastIndexOf('/')) : '', icon: 'file' })) : commands().filter((c) => (c.id + ' ' + c.label).toLowerCase().includes(l.q.toLowerCase())) })
  const shown = createMemo(() => !!list() && (options().length > 0 || list()!.kind === '@'))
  // Typing goes on in the text box, so the popover never takes the focus. `portalled` would only redirect Tab into it.
  const listId = createUniqueId(), listService = useMachine(popover.machine, () => ({ id: listId, ids: { content: menuId }, open: shown(), autoFocus: false, restoreFocus: false, portalled: false, positioning: { placement: 'top' as const, gutter: 8, sameWidth: true, getAnchorElement: () => frame }, onOpenChange: (e: { open: boolean }) => { if (!e.open) setList(null) } })), pop = createMemo(() => popover.connect(listService, normalizeProps))
  const choose = (x: Option) => {
    const l = list()!, rest = text().slice(box.selectionStart), before = text().slice(0, l.from)
    setList(null)
    if (l.kind === '@') { const m = /\s/.test(x.id) ? `@"${x.id}" ` : `@${x.id} `; return put(before + m + rest.replace(/^ /, ''), before.length + m.length) }
    if (x.id === 'compact') return put('/compact', 8)
    if (x.id === 'file') { put('@' + rest, 1); return void setList({ kind: '@', from: 0, q: '' }) }
    put(rest, 0); x.run?.()
  }

  // ---- attachments
  const attach = async (list: File[]) => {
    setErr('')
    for (const f of list) {
      if (files().length >= LIMITS.images) { setErr(`Up to ${LIMITS.images} files per message.`); break }
      if (f.size > LIMITS.attachBytes) { setErr(`${f.name} is larger than 10 MB.`); continue }
      if (!await f.slice(0, 1).arrayBuffer().then(() => true, () => false)) { setErr(`${f.name} cannot be read. Folders cannot be attached.`); continue }
      setUp((n) => n + 1)
      try { const a = await upload(f); set({ files: [...files(), a] }) } catch (e: any) { setErr(e.message) } finally { setUp((n) => n - 1) }
    }
  }
  const drop = (a: Attachment) => { set({ files: files().filter((f) => f.id !== a.id) }); api('DELETE', `/api/attachments/${a.id}`).catch(() => {}) }
  // The machine collects picked, pasted and dropped files. They are checked and uploaded here at once, so it never keeps any.
  const dropId = createUniqueId(), dropService = useMachine(fileUpload.machine, () => ({ id: dropId, maxFiles: Number.MAX_SAFE_INTEGER, preventDocumentDrop: false /* it would block dragged text everywhere */, onFileChange: (e: { acceptedFiles: File[]; rejectedFiles: { file: File }[] }) => { const l = [...e.acceptedFiles, ...e.rejectedFiles.map((x) => x.file)]; if (l.length) { drops().clearFiles(); drops().clearRejectedFiles(); void attach(l) } } }))
  const drops = createMemo(() => fileUpload.connect(dropService, normalizeProps))
  // Only files are its business: dragged text still lands in the text box.
  const zone = createMemo(() => { const { role, 'aria-label': _, onDragOver, onDrop, ...rest } = drops().getDropzoneProps({ disableClick: true }) as Record<string, any>; return { ...rest, onDragOver: (e: DragEvent) => { if (hasFiles(e)) onDragOver(e) }, onDrop: (e: DragEvent) => { if (hasFiles(e)) onDrop(e) } } })

  const filled = () => !!text().trim() || files().length > 0, can = () => p.ready && !busy() && !up() && !p.blocked && filled()
  const send = async () => {
    if (!can()) return
    setBusy(true); setErr(''); setList(null)
    const id = act ||= actionId(), was = { text: text(), files: files(), mode: o().mode ?? 'default' } // the same id is reused if this exact message is retried
    const sent = p.onSend({ text: was.text, attachments: was.files.map((f) => f.id), model: model() || null, effort: effort() || null, mode: was.mode, actionId: id })
    // The box is empty at once. What was in it stays saved until the hub has it, and comes back if it does not get there.
    const empty = () => { change(''); if (p.once) local.set(okey, ''); else set({ files: [], mode: 'default' }); setTall(false); hist = -1 }
    if (!p.once) { empty(); local.set(key, was.text) }
    try { await sent; if (p.once) empty(); else if (!text()) local.set(key, '') } catch (e: any) {
      if (!p.once) { const more = text(), same = !more && !files().length; change([was.text, more].filter(Boolean).join('\n\n')); set({ files: [...was.files, ...files()], mode: was.mode }); if (same) act = id }
      setErr(e.message)
    } finally { setBusy(false) }
  }
  const keys = (e: KeyboardEvent) => {
    if (e.isComposing) return
    const l = options(), n = l.length
    if (list() && n) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); return void setPick((pick() + (e.key === 'ArrowDown' ? 1 : n - 1)) % n) }
      if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); return choose(l[Math.min(pick(), n - 1)]!) }
    }
    if (e.key === 'Tab' && e.shiftKey && !list()) { e.preventDefault(); return set({ mode: plan() ? 'default' : 'plan' }) }
    if (e.key === 'Enter' && !e.altKey && ((!e.shiftKey && fine() && !tall()) || e.metaKey || e.ctrlKey)) { e.preventDefault(); return void send() }
    const h = p.history ?? [], at = box.selectionStart, recalled = hist >= 0 && text() === h[h.length - 1 - hist]
    if (h.length && ((e.key === 'ArrowUp' && at === 0 && (!text() || recalled)) || (e.key === 'ArrowDown' && recalled && (at === 0 || at === text().length)))) {
      const n = hist + (e.key === 'ArrowUp' ? 1 : -1); if (n >= h.length) return
      e.preventDefault(); hist = n; const v = n < 0 ? '' : h[h.length - 1 - n]!; put(v, e.key === 'ArrowUp' ? 0 : v.length)
    }
  }
  const long = () => tall() || text().split('\n').length > 5
  return <div class="compose"><div {...zone()} ref={frame} class={'composer' + (long() ? ' long' : '') + (drops().dragging ? ' drag' : '') + (plan() ? ' planning' : '')}>
    <Show when={pop().open}><Portal><div {...pop().getPositionerProps()}><div {...pop().getContentProps()} class="pop suggest" role="listbox" aria-label={list()?.kind === '@' ? 'Files' : 'Commands'} onMouseDown={(e) => e.preventDefault()}>
      <For each={options()}>{(x, i) => <div id={menuId + i()} role="option" aria-selected={i() === pick()} ref={(e) => createEffect(() => { if (i() === pick()) e.scrollIntoView({ block: 'nearest' }) })} onMouseMove={() => setPick(i())} onMouseDown={() => choose(x)}><Icon n={x.icon ?? 'cmd'} /><span class="opt">{x.label}</span><small class="path"><bdi>{x.hint}</bdi></small></div>}</For>
      <Show when={!options().length}><p class="mut">{found() ? 'No matching files.' : 'Searching files…'}</p></Show></div></div></Portal></Show>
    <Show when={files().length || up()}><div class="thumbs"><For each={files()}>{(f) => <figure class={isImage(f) ? '' : 'file'} title={f.name}><Show when={isImage(f)} fallback={<FileLabel a={f} />}><img src={`/api/attachments/${f.id}`} alt={f.name} /></Show><button aria-label={`Remove ${f.name}`} onClick={() => drop(f)}><Icon n="x" /></button></figure>}</For><Show when={up()}><figure class="loading" role="status">Uploading…</figure></Show></div></Show>
    <textarea ref={box} class={tall() ? 'tall' : ''} rows={p.rows ?? 1} style={p.rows ? { 'min-height': `${p.rows * 1.55 + 0.5}em` } : undefined} aria-label="Message" placeholder={plan() ? 'What should be planned?' : p.placeholder} value={text()} role="combobox" aria-expanded={shown()} aria-controls={menuId} aria-autocomplete="list" aria-activedescendant={list() && options().length ? menuId + pick() : undefined}
      onInput={(e) => { change(e.target.value); locate(e.target.value, e.target.selectionStart) }} onKeyDown={keys} onPaste={(e) => { if (e.clipboardData?.files.length) { e.preventDefault(); drops().setClipboardFiles(e.clipboardData) } }} />
    <Err m={err() || p.blocked} /><Show when={text().length > LIMITS.prompt * 0.8}><small class={text().length > LIMITS.prompt ? 'err' : 'mut'}>{text().length.toLocaleString()} of {LIMITS.prompt.toLocaleString()} characters</small></Show>
    <Show when={long()}><button class="icon corner desk" aria-label={tall() ? 'Shrink editor' : 'Expand editor'} title={tall() ? 'Shrink editor' : 'Expand editor'} aria-pressed={tall()} onClick={() => { setTall(!tall()); box.focus() }}><Icon n={tall() ? 'fold' : 'expand'} /></button></Show>
    <input {...drops().getHiddenInputProps()} />
    <div class="controls">
      <button {...drops().getTriggerProps()} class="ctl" aria-label="Attach files" title="Attach files"><Icon n="clip" /></button>
      <button class={'ctl plan-btn' + (plan() ? ' on' : '')} aria-label="Plan" aria-pressed={plan()} title="Plan first (Shift+Tab)" onClick={() => set({ mode: plan() ? 'default' : 'plan' })}><Icon n="list" /><span>Plan</span></button>
      <Show when={p.profile?.permission}><Permissions value={permission()} onChange={(v) => void permit(v)} /></Show>
      <span class="push" />
      <Show when={models().length + efforts().length ? p.profile : undefined}>{(x) => <Tuning profile={x()} model={model()} effort={effort()} onModel={(model) => set({ model })} onEffort={(effort) => set({ effort })} />}</Show>
      <Show when={p.running && p.onStop}><button class="act stop" aria-label="Stop" title="Stop" onClick={() => { setErr(''); p.onStop!().catch((e) => setErr(e.message)) }}><Icon n="stop" /></button></Show>
      <Show when={!p.running || filled()}><button class="act primary" aria-label="Send" title="Send" onClick={send} disabled={!can()} aria-busy={busy()}><Icon n="arrow" /></button></Show></div>
    <Show when={drops().dragging}><div class="dropzone"><span class="row"><Icon n="clip" />Drop files to attach</span></div></Show>
  </div>
  <div class="under">{p.target}<span class={'keys desk' + (text().trim() ? ' on' : '')} aria-hidden="true"><kbd>{tall() ? mod + '↵' : '↵'}</kbd> send<kbd>{tall() ? '↵' : '⇧↵'}</kbd> new line</span></div></div>
}

/** Follow-ups the agent has not read. */
export function Queued(p: { t: ThreadSummary; onEdit: (text: string) => void }) {
  const [err, setErr] = createSignal(''), go = (m: string, path: string) => { setErr(''); return api(m, `/api/threads/${p.t.id}/queue/${path}`, m === 'DELETE' ? undefined : {}).catch((e) => { setErr(e.message); throw e }) }
  const about = (q: Pending) => (q.paused ? `Not sent. ${q.paused}` : q.given ? `${cap(p.t.label.adapter)} reads this at its next step` : 'Sends when this turn completes') + (q.text && q.attachments.length ? ` · ${named(q.attachments)}` : '')
  return <><For each={p.t.pending}>{(q, i) => <div class={'queued' + (q.paused ? ' paused' : '')} role="group" aria-label="Follow-up"><Icon n={q.paused ? 'hand' : 'clock'} /><div class="grow"><div class="clip">{q.text || named(q.attachments)}</div><small>{about(q)}</small></div>
    <Show when={q.paused && !i()}><button class="line" disabled={!!p.t.run} onClick={() => void go('POST', 'send').catch(() => {})}>{p.t.pending.length > 1 ? 'Send all' : 'Send now'}</button></Show>
    <Show when={!q.given}><Show when={!q.attachments.length}><button aria-label="Edit follow-up" class="icon" onClick={() => { const { text } = q; void go('DELETE', encodeURIComponent(q.id)).then(() => p.onEdit(text), () => {}) }}><Icon n="edit" /></button></Show><button aria-label="Discard follow-up" class="icon" onClick={() => void go('DELETE', encodeURIComponent(q.id)).catch(() => {})}><Icon n="x" /></button></Show></div>}</For><Err m={err()} /></>
}
