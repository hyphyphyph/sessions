import type { Element, ElementContent, Root, RootContent } from 'hast'
import gfm from 'remark-gfm'
import parse from 'remark-parse'
import rehype from 'remark-rehype'
import highlight from 'rehype-highlight'
import { createRenderEffect, createRoot, createSignal, getOwner, onCleanup, Show, untrack, type JSX } from 'solid-js'
import { unified } from 'unified'
import { imageRef, type Attachment } from '../protocol/index.ts'
import { Copy } from './ui.tsx'
import { Shot, type OnImage } from './shot.tsx'

type Node = RootContent | ElementContent
type Images = { images?: Record<string, Attachment>; onImage?: OnImage }
// HTML in the text is kept as a `raw` node, which is shown as text and never parsed.
const markdown = unified().use(parse).use(gfm).use(rehype, { allowDangerousHtml: true }).use(highlight, { detect: false })
const parsed = (text: string) => markdown.runSync(markdown.parse(text)) as Root
/** What was shown lately, for going back to a session. Trees are only read, never changed. */
const known = new Map<string, Root>(), KNOWN = 400
function remember(text: string, t: Root) { known.delete(text); known.set(text, t); if (known.size > KNOWN) known.delete(known.keys().next().value!) }

const DATA_IMAGE = /^data:image\/(png|jpeg|webp|gif);base64,/i
/** Relative addresses and a few known protocols. Anything else, such as javascript:, is dropped. */
export function safeUrl(u: string) { const m = u.match(/^([^/?#]*?):/); return !m || /^(https?|ircs?|mailto|xmpp)$/i.test(m[1]!) ? u : '' }
const OURS = { a: { target: '_blank', rel: 'noreferrer noopener' } } as Record<string, Record<string, string>>
function attributes(n: Element) {
  const out: Record<string, string> = { ...OURS[n.tagName] }
  for (const [k, v] of Object.entries(n.properties ?? {})) {
    if (v == null || v === false || /^on/i.test(k)) continue
    const name = k === 'className' ? 'class' : /^(aria|data)[A-Z]/.test(k) ? k.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase()) : k.toLowerCase()
    out[name] = v === true ? '' : k === 'href' || k === 'src' ? safeUrl(String(v)) : Array.isArray(v) ? v.join(' ') : String(v)
  }
  return out
}
const flat = (n: any): string => n?.value ?? n?.children?.map(flat).join('') ?? ''
const language = (pre: Element) => ((pre.children[0] as Element | undefined)?.properties?.className as string[] | undefined)?.map(String).find((x) => x.startsWith('language-'))?.slice(9) ?? 'text'

/** A syntax node on the page. `into` holds the children where that is not `el` itself; `set` updates a component. */
type Live = { kind: string; el: ChildNode; into?: HTMLElement; attrs?: Record<string, string>; kids: Live[]; set?: (n: Element) => void; dispose?: () => void }
const kind = (n: Node) => n.type === 'element' ? n.tagName : n.type === 'text' || n.type === 'raw' ? '#text' : '#none'
const drop = (l: Live) => { l.dispose?.(); l.kids.forEach(drop) }

/**
 * Markdown as DOM. A growing answer adds to the page instead of replacing it, so selections, scroll positions and
 * loaded images stay. The nodes are patched directly: with a component for each, a long conversation took five times the memory.
 */
export function Md(p: { text: string } & Images) {
  const box = <div class="md" /> as HTMLElement, owner = getOwner()
  let live: Live[] = []
  /** Solid components inside the text: the head of a code block, and images. */
  const mount = (n: Element, view: (n: () => Element) => JSX.Element) => createRoot((dispose) => { const [node, set] = createSignal(n, { equals: false }); return { el: view(node) as HTMLElement, set, dispose } }, owner)
  const make = (n: Node): Live => {
    const k = kind(n)
    if (n.type !== 'element') return { kind: k, el: document.createTextNode(''), kids: [] }
    if (k === 'img') return { kind: k, kids: [], ...mount(n, (n) => <span><Picture src={String(n().properties.src ?? '')} alt={String(n().properties.alt ?? '')} images={p.images} onImage={p.onImage} /></span>) }
    if (k === 'pre') { const into = <pre tabIndex={0} /> as HTMLElement; return { kind: k, into, kids: [], ...mount(n, (n) => <div class="codebox"><div class="codehead"><span>{language(n())}</span><Copy label="Copy code" text={flat(n().children[0])} /></div>{into}</div>) } }
    if (k === 'table') { const into = document.createElement(k); return { kind: k, into, el: <div class="table" tabIndex={0}>{into}</div> as HTMLElement, kids: [] } }
    return { kind: k, el: document.createElement(k), kids: [] }
  }
  const update = (l: Live, n: Node) => {
    if (l.el instanceof Text) { // Growing text is added to: replacing all of it would drop a selection inside it.
      const t = 'value' in n && l.kind === '#text' ? n.value : '', was = l.el.data
      if (!t.startsWith(was)) l.el.data = t; else if (t.length > was.length) l.el.appendData(t.slice(was.length))
    } else if (n.type === 'element') {
      l.set?.(n); if (l.kind === 'img') return
      const e = l.into ?? l.el as HTMLElement
      if (l.kind !== 'pre') { const was = l.attrs ?? {}, now = l.attrs = attributes(n); for (const k in was) if (!(k in now)) e.removeAttribute(k); for (const k in now) if (was[k] !== now[k]) e.setAttribute(k, now[k]!) }
      l.kids = patch(e, l.kids, n.children)
    }
  }
  const patch = (parent: HTMLElement, old: Live[], next: Node[]): Live[] => {
    const out = next.map((n, i) => {
      const o = old[i]; if (o?.kind === kind(n)) { update(o, n); return o }
      const l = make(n); update(l, n); if (o) { drop(o); o.el.replaceWith(l.el) } else parent.append(l.el)
      return l
    })
    for (const o of old.slice(next.length)) { drop(o); o.el.remove() }
    return out
  }
  // Kept when it is taken off the page, so that a growing answer does not leave all its stages behind.
  let last: { text: string; tree: Root } | null = null
  createRenderEffect(() => { const text = p.text, t = known.get(text) ?? parsed(text); last = { text, tree: t }; untrack(() => { live = patch(box, live, t.children as Node[]) }) })
  onCleanup(() => { live.forEach(drop); if (last) remember(last.text, last.tree) })
  return box
}
// Images only ever come from the hub or the message itself, so opening a conversation contacts no other server.
function Picture(p: { src: string; alt: string } & Images) {
  const a = () => p.onImage && p.images?.[imageRef(p.src)]
  return <Show when={a()} keyed fallback={<Show when={DATA_IMAGE.test(p.src)} fallback={<span class="mut" title={p.src.slice(0, 300)}>[image: {p.alt || p.src.slice(0, 100)}]</span>}><img class="shot" src={p.src} alt={p.alt} /></Show>}>
    {(a) => <Shot a={a} alt={p.alt} onImage={p.onImage!} />}</Show>
}
