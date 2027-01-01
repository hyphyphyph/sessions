import { createSignal, Show } from 'solid-js'
import { isImage, type Attachment } from '../protocol/index.ts'
import { Icon } from './ui.tsx'

export type OnImage = (a: Attachment) => void
/** An image from the agent, opened larger on click. */
export function Shot(p: { a: Attachment; alt?: string; onImage: OnImage }) {
  const [gone, setGone] = createSignal(false), name = () => p.alt || p.a.name
  return <Show when={!gone()} fallback={<span class="mut">[image: {name()}]</span>}>
    <button type="button" class="shot" title={name()} aria-label={`Open ${name()}`} onClick={() => p.onImage({ ...p.a, name: name() })}><img src={`/api/attachments/${p.a.id}`} alt={name()} loading="lazy" onError={() => setGone(true)} /></button></Show>
}
const bytes = (n: number) => n < 1000 ? `${n} B` : n < 1e6 ? `${Math.round(n / 1000)} KB` : `${(n / 1e6).toFixed(1)} MB`
/** An attached file that is not an image. */
export const FileLabel = (p: { a: Attachment }) => <><Icon n="file" /><span class="clip">{p.a.name}</span><small>{bytes(p.a.size)}</small></>
/** What a message without text is called. */
export const named = (l: Attachment[]) => l.length === 1 ? isImage(l[0]!) ? 'An image' : l[0]!.name : `${l.length} ${l.every(isImage) ? 'images' : 'files'}`
