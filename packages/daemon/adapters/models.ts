import type { ModelInfo, Profile } from '../../protocol/index.ts'
import { clean } from '../redact.ts'

type Offer = Pick<Profile, 'models' | 'efforts' | 'modelInfo' | 'defaultModel'>
const text = (x: unknown, max: number) => typeof x === 'string' ? clean(x).trim().slice(0, max) : ''
const ids = (x: unknown) => typeof x === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:\[\]/-]{0,79}$/.test(x)
const levels = (x: unknown): string[] => Array.isArray(x) ? [...new Set(x.filter((e) => typeof e === 'string' && /^[a-z]{1,20}$/.test(e)))].slice(0, 10) as string[] : []
function offer(all: ModelInfo[], fallback?: ModelInfo): Offer {
  const list = [...new Map(all.map((m) => [m.id, m])).values()].slice(0, 60)
  return { models: list.map((m) => m.id), efforts: [...new Set([...fallback?.efforts ?? [], ...list.flatMap((m) => m.efforts)])].slice(0, 10), modelInfo: list, ...(fallback ? { defaultModel: fallback } : {}) }
}
/** What `supportedModels()` of the Claude Agent SDK returns. Its "default" row says what runs when no model is chosen. */
export function fromClaude(rows: any[]): Offer {
  const all = rows.filter((m) => ids(m?.value)).map((m): ModelInfo => ({ id: m.value, name: text(m.displayName, 80) || m.value, about: text(m.description, 200) || undefined, resolved: ids(m.resolvedModel) ? m.resolvedModel : undefined, efforts: m.supportsEffort ? levels(m.supportedEffortLevels) : [], older: m.overflow === true || undefined }))
  const list = all.filter((m) => m.id !== 'default'), d = all.find((m) => m.id === 'default')
  return offer(list, d && { ...d, name: list.find((m) => m.resolved && m.resolved === d.resolved)?.name ?? d.resolved ?? d.name })
}
/** What `model/list` of the Codex app server returns. A model set in the login's own configuration comes before the list's default. */
export function fromCodex(rows: any[], configured?: unknown): Offer {
  const shown = rows.filter((m) => !m?.hidden && ids(m?.model ?? m?.id)), of = (m: any): ModelInfo => ({ id: m.model ?? m.id, name: text(m.displayName, 80) || (m.model ?? m.id), about: text(m.description, 200) || undefined, efforts: levels(m.supportedReasoningEfforts?.map?.((x: any) => x?.reasoningEffort)) })
  const list = shown.map(of), own = ids(configured) ? configured as string : undefined, main = shown.find((m) => m.isDefault)
  return offer(list, own ? list.find((m) => m.id === own) ?? { id: own, name: own, efforts: [...new Set(list.flatMap((m) => m.efforts))].slice(0, 10) } : main && of(main))
}
