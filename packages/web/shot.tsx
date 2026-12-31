import { createSignal, Show } from 'solid-js'
import type { Attachment } from '../protocol/index.ts'

export type OnImage = (a: Attachment) => void
/** An image from the agent, opened larger on click. */
export function Shot(p: { a: Attachment; alt?: string; onImage: OnImage }) {
  const [gone, setGone] = createSignal(false), name = () => p.alt || p.a.name
  return <Show when={!gone()} fallback={<span class="mut">[image: {name()}]</span>}>
    <button type="button" class="shot" title={name()} aria-label={`Open ${name()}`} onClick={() => p.onImage({ ...p.a, name: name() })}><img src={`/api/attachments/${p.a.id}`} alt={name()} loading="lazy" onError={() => setGone(true)} /></button></Show>
}
