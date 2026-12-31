import { createHash } from 'node:crypto'
import type { Limits, LimitWindow } from '../../protocol/index.ts'
import { clean } from '../redact.ts'

const percent = (x: unknown) => typeof x === 'number' && Number.isFinite(x) ? Math.min(100, Math.max(0, x)) : null
const text = (x: unknown) => typeof x === 'string' ? clean(x).trim().slice(0, 60) : ''
const when = (x: unknown) => { const t = typeof x === 'number' ? x * 1000 : typeof x === 'string' ? Date.parse(x) : NaN; return Number.isFinite(t) && t > 0 ? t : null }
/** Recognizes one account on several machines without saying whose it is. */
export const accountKey = (...of: unknown[]) => of[0] ? createHash('sha256').update(JSON.stringify(of)).digest('hex').slice(0, 16) : undefined
const found = (l: (LimitWindow | null)[]) => l.filter((x) => x !== null).slice(0, 12)

/** What `/usage` of Claude Code knows. The call is experimental, so nothing about its answer is taken for granted. Null when it says nothing usable. */
export function limitsFromClaude(r: any, account?: string, at = Date.now()): Limits | null {
  const l = r?.rate_limits, plan = text(r?.subscription_type) || undefined
  if (r?.rate_limits_available === false) return { at, account, plan, windows: [], unlimited: true }
  if (!l || typeof l !== 'object') return null
  const one = (label: string, x: any, model?: true): LimitWindow | null => { const p = percent(x?.utilization); return p === null ? null : { label, percent: p, resetsAt: when(x.resets_at), model } }
  const scoped = Array.isArray(l.model_scoped) ? l.model_scoped.map((x: any) => one(`Week, ${text(x?.display_name) || 'one model'}`, x, true)) : []
  const windows = found([one('5 hours', l.five_hour), one('Week', l.seven_day), one('Week, Opus', l.seven_day_opus, true), one('Week, Sonnet', l.seven_day_sonnet, true), ...scoped, l.extra_usage?.is_enabled ? one('Extra usage', l.extra_usage, true) : null])
  return windows.length ? { at, account, plan, windows } : null
}
/** What `account/rateLimits/read` of the Codex app server returns. */
export function limitsFromCodex(r: any, account?: string, at = Date.now()): Limits | null {
  const main = r?.rateLimits, others = Object.values(r?.rateLimitsByLimitId ?? {}).filter((x: any) => x && x.limitId !== main?.limitId) as any[]
  const span = (m: unknown) => m === 10080 ? 'Week' : m === 1440 ? 'Day' : typeof m === 'number' && m > 0 ? m % 1440 === 0 ? `${m / 1440} days` : m >= 60 ? `${Math.round(m / 60)} hours` : `${m} minutes` : 'Limit'
  const of = (x: any, model?: true) => [x?.primary, x?.secondary].map((w): LimitWindow | null => { const p = percent(w?.usedPercent); return p === null ? null : { label: span(w.windowDurationMins) + (model ? `, ${text(x.limitName) || text(x.limitId) || 'one model'}` : ''), percent: p, resetsAt: when(w.resetsAt), model } })
  const windows = found([...of(main), ...others.flatMap((x) => of(x, true))])
  return windows.length ? { at, account, plan: text(main?.planType) || undefined, windows } : null
}
