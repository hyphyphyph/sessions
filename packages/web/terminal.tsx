import { FitAddon } from '@xterm/addon-fit'
import { Terminal as Xterm, type ITheme } from '@xterm/xterm'
import '@xterm/xterm/css/xterm.css'
import { createEffect, createSignal, For, on, onCleanup, onMount, Show, type JSX } from 'solid-js'
import type { MachineView, ThreadSummary } from '../protocol/index.ts'
import { linked, onTerminal, tellHub } from './api.ts'
import { A } from '@solidjs/router'
import { tell } from './ui.tsx'

const NAMES = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white', 'brightBlack', 'brightRed', 'brightGreen', 'brightYellow', 'brightBlue', 'brightMagenta', 'brightCyan', 'brightWhite'] as const
const DARK = '#3b414d #e06c75 #a1c181 #dec184 #74ade8 #c792dd #6eb4bf #dce0e5 #7f8896 #ee8f97 #b9d79b #ecd49d #94c3f2 #d8abe9 #8fcbd4 #ffffff'.split(' ')
const LIGHT = '#242529 #b0322b #3f7433 #855600 #3a55bd #93309a #1f7480 #6a6b72 #55565b #c8433b #3f8a4c #96500f #4562d0 #a743ae #2a8794 #242529'.split(' ')
function theme(): ITheme {
  const s = getComputedStyle(document.documentElement), v = (n: string) => s.getPropertyValue(n).trim(), colors = s.colorScheme.includes('light') ? LIGHT : DARK
  return { background: v('--bg'), foreground: v('--text'), cursor: v('--acc'), cursorAccent: v('--bg'), selectionBackground: v('--acc') + '55', ...Object.fromEntries(NAMES.map((n, i) => [n, colors[i]!])) }
}
/** Small enough for one frame, and never through the middle of a character. */
function* pieces(s: string) { for (let i = 0; i < s.length;) { let to = Math.min(i + 8000, s.length); if (to < s.length && /[\uD800-\uDBFF]/.test(s[to - 1]!)) to--; yield s.slice(i, to); i = to } }

type Is = { at: 'opening' | 'open' | 'offline' | 'taken' } | { at: 'ended'; code: number | null } | { at: 'error'; why: string }
/** The user's shell on a machine, or in the box of a session. It goes on when this page is left, and is shown again on coming back. */
export default function Terminal(p: { m: MachineView; t?: ThreadSummary; nav: JSX.Element }) {
  const id = p.m.id, here = { machineId: id, threadId: p.t?.id }, [is, setIs] = createSignal<Is>({ at: 'opening' }), [sure, setSure] = createSignal(false), [ctrl, setCtrl] = createSignal(false)
  let box!: HTMLDivElement, x!: Xterm, had = false, replaying = 0
  const size = () => ({ cols: Math.max(2, x.cols), rows: Math.max(1, x.rows) }), up = () => linked() && p.m.online
  const open = () => { setIs({ at: 'opening' }); setSure(false); tellHub({ t: 'term_open', ...here, ...size() }) }
  const type = (s: string) => { if (is().at === 'open') for (const data of pieces(s)) tellHub({ t: 'term_in', ...here, data }) }
  const key = (s: string) => { type(s); x.focus() }, arrow = (c: string) => key((x.modes.applicationCursorKeysMode ? '\x1bO' : '\x1b[') + c)
  onMount(() => {
    x = new Xterm({ fontFamily: 'ui-monospace, Consolas, Menlo, monospace', fontSize: 13, lineHeight: 1.2, scrollback: 5000, theme: theme(), minimumContrastRatio: 4.5 })
    const fit = new FitAddon(); x.loadAddon(fit); x.open(box); fit.fit()
    x.textarea?.setAttribute('aria-label', p.t ? 'Terminal in the box of this session' : `Terminal on ${p.m.name}`)
    // The shell's own shortcuts come first here. Shift twice still opens the search.
    box.addEventListener('keydown', (e) => e.stopPropagation())
    x.attachCustomKeyEventHandler((e) => {
      if (!e.ctrlKey || !e.shiftKey || e.code !== 'KeyC') return true
      e.preventDefault(); if (e.type === 'keydown' && x.hasSelection()) navigator.clipboard?.writeText(x.getSelection()).catch(() => tell('This browser did not allow copying.')); return false
    })
    // Drawing old output again must not answer questions that programs asked then.
    x.onData((d) => { if (replaying) return; if (ctrl() && /^[a-z@[\\\]^_ ]$/i.test(d)) { setCtrl(false); d = String.fromCharCode(d.toUpperCase().charCodeAt(0) & 31) } type(d) })
    let sizing = 0; x.onResize(() => { clearTimeout(sizing); sizing = window.setTimeout(() => { if (is().at === 'open') tellHub({ t: 'term_size', ...here, ...size() }) }, 80) })
    const watch = new ResizeObserver(() => fit.fit()); watch.observe(box)
    const paint = () => { x.options.theme = theme() }, looks = new MutationObserver(paint), light = matchMedia('(prefers-color-scheme:light)')
    looks.observe(document.documentElement, { attributeFilter: ['data-theme'] }); light.addEventListener('change', paint)
    const off = onTerminal((m) => {
      if (m.machineId !== id || m.threadId !== here.threadId) return
      if (m.t === 'term') {
        const n = m.data.length, seen = () => { if (n) tellHub({ t: 'term_seen', ...here, n }) }
        if (!m.reset) return x.write(m.data, seen)
        const note = m.fresh && had ? '\x1b[2mThe terminal before this one has ended. This is a new one.\x1b[0m\r\n' : m.fresh && p.t ? '\x1b[2mYou are in the box of this session. Your Git logins are only here while the agent works.\x1b[0m\r\n' : ''
        had = true; replaying++; x.write('\x1bc' + note + m.data, () => { replaying--; seen() }); setIs({ at: 'open' }); x.focus()
      } else if (m.t === 'term_end') { had = false; setIs({ at: 'ended', code: m.code }) }
      else setIs(m.why === 'error' ? { at: 'error', why: m.message ?? 'The terminal could not be opened.' } : { at: m.why })
    })
    // A finger scrolls back through the output. A program that fills the screen, such as less, is told of it like of a wheel.
    let y: number | null = null
    box.addEventListener('touchstart', (e) => { y = e.touches.length === 1 ? e.touches[0]!.clientY : null }, { passive: true })
    box.addEventListener('touchmove', (e) => {
      if (y === null || e.touches.length !== 1) return
      e.preventDefault(); const t = e.touches[0]!, line = box.clientHeight / x.rows, n = Math.trunc((y - t.clientY) / line); if (!n) return
      y -= n * line; if (x.buffer.active.type === 'normal' && x.modes.mouseTrackingMode === 'none') return x.scrollLines(n)
      for (let i = 0; i < Math.abs(n); i++) x.element?.querySelector('.xterm-screen')?.dispatchEvent(new WheelEvent('wheel', { deltaY: Math.sign(n), deltaMode: 1, clientX: t.clientX, clientY: t.clientY, bubbles: true, cancelable: true }))
    }, { passive: false })
    // Above the keyboard of a phone, also where that covers the page instead of making it smaller.
    const view = window.visualViewport, above = () => { if (!view || view.scale !== 1) return; document.documentElement.style.setProperty('--seen', `${Math.round(view.height)}px`); window.scrollTo(0, 0) }
    if (view && matchMedia('(pointer:coarse)').matches) { above(); view.addEventListener('resize', above); onCleanup(() => { view.removeEventListener('resize', above); document.documentElement.style.removeProperty('--seen') }) }
    // Opened once the machine can be reached, and again whenever it comes back.
    createEffect(on(up, (now) => { if (now) { if (['opening', 'offline'].includes(is().at)) open() } else if (['opening', 'open'].includes(is().at)) setIs({ at: 'offline' }) }))
    // The machine may be back before this page heard that it was away.
    createEffect(() => { if (is().at === 'offline' && up()) { const t = setTimeout(open, 1000); onCleanup(() => clearTimeout(t)) } })
    onCleanup(() => { off(); tellHub({ t: 'term_leave', ...here }); clearTimeout(sizing); watch.disconnect(); looks.disconnect(); light.removeEventListener('change', paint); x.dispose() })
  })
  const paste = () => navigator.clipboard.readText().then((s) => { x.paste(s); x.focus() }, () => tell('This browser did not allow pasting.'))
  /** What is selected, or else all that is on the screen: a finger cannot select here. */
  const copy = () => { const b = x.buffer.active, all = () => Array.from({ length: x.rows }, (_, i) => b.getLine(b.viewportY + i)).map((l, i) => (i && !l?.isWrapped ? '\n' : '') + (l?.translateToString(true) ?? '')).join('').trimEnd(), some = x.getSelection()
    navigator.clipboard.writeText(some || all()).then(() => tell(some ? 'Copied.' : 'The text on the screen is copied.'), () => tell('This browser did not allow copying.')) }
  /** What the shell said on ending. From 128 on it was a signal, such as from closing it here. */
  const failed = () => { const i = is(); return i.at === 'ended' && i.code && i.code < 128 ? i.code : 0 }
  const Over = (o: { text: string; button?: string }) => <div class="over-term" role="status"><p>{o.text}</p><Show when={o.button}><button class="primary" ref={(e) => onMount(() => e.focus())} onClick={open}>{o.button}</button></Show></div>
  const Key = (k: { name: string; label?: string; on?: boolean; do: () => void }) => <button type="button" class={k.on ? 'on' : ''} aria-label={k.label} aria-pressed={k.on} onPointerDown={(e) => e.preventDefault()} onClick={k.do}>{k.name}</button>
  return <><header class="top row">{p.nav}<div class="grow"><h1 class="clip" style={{ 'font-size': '14px' }}>Terminal</h1><small class="clip" style={{ display: 'block' }}><Show when={!p.t} fallback={`Box of “${p.t!.title}” on ${p.m.name}`}>{p.m.inventory ? `${p.m.inventory.osUser} on ` : ''}{p.m.name}<Show when={p.m.inventory?.terminal?.sudo === false}><span title="The daemon's service is set up so that nothing it starts can become root."> · without sudo</span></Show></Show></small></div>
      <Show when={p.t}>{(t) => <A class="btn quiet" href={'/s/' + t().id}>Back to session</A>}</Show>
      <Show when={is().at === 'open'}><button class="quiet" onClick={() => { if (!sure()) return setSure(true); setSure(false); tellHub({ t: 'term_close', ...here }) }} onBlur={() => setSure(false)}>{sure() ? 'Confirm: end it and its programs' : 'End terminal'}</button></Show></header>
    <div class="console"><div class="tty" ref={box} />
      <Show when={is().at === 'opening' && !had}><Over text={p.t ? 'Opening… A box that was stopped is started first.' : 'Opening…'} /></Show>
      <Show when={is().at === 'offline'}><Over text={p.m.online && linked() ? 'Connecting again…' : linked() ? `${p.m.name} is offline. The terminal comes back when the machine does.` : 'No connection to the hub. The terminal keeps running.'} /></Show>
      <Show when={is().at === 'taken'}><Over text="The terminal was opened in another window." button="Use it here" /></Show>
      <Show when={is().at === 'ended'}><Over text={`The terminal has ended${failed() ? ` with code ${failed()}` : ''}.`} button="New terminal" /></Show>
      <Show when={is().at === 'error'}>{(_) => <Over text={(is() as { why: string }).why} button="Try again" />}</Show></div>
    <div class="term-keys" role="toolbar" aria-label="Keys"><Key name="Esc" do={() => key('\x1b')} /><Key name="Tab" do={() => key('\t')} /><Key name="Ctrl" on={ctrl()} do={() => { setCtrl(!ctrl()); x.focus() }} />
      <For each={[['←', 'Left', 'D'], ['↑', 'Up', 'A'], ['↓', 'Down', 'B'], ['→', 'Right', 'C']]}>{([name, label, c]) => <Key name={name!} label={label} do={() => arrow(c!)} />}</For><Key name="Paste" do={paste} /><Key name="Copy" do={copy} /></div></>
}
