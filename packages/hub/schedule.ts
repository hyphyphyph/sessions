import type { ScheduleRule } from '../protocol/index.ts'

const formats = new Map<string, Intl.DateTimeFormat>()
/** Milliseconds the clock in a zone is ahead of UTC at a moment. */
function offset(zone: string, t: number) {
  let f = formats.get(zone); if (!f) formats.set(zone, f = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' }))
  const p = Object.fromEntries(f.formatToParts(t).map((x) => [x.type, Number(x.value)])) as Record<string, number>
  return Date.UTC(p.year!, p.month! - 1, p.day!, p.hour!, p.minute!, p.second!) - Math.floor(t / 1000) * 1000
}
export const validZone = (zone: string) => { try { new Intl.DateTimeFormat('en-US', { timeZone: zone }); return true } catch { return false } }
/** When clocks go back the first of the two moments counts; when they go forward a skipped time runs an hour later. */
function moment(zone: string, wall: number) {
  const a = wall - offset(zone, wall - 86_400_000), b = wall - offset(zone, wall + 86_400_000), right = [a, b].filter((t) => t + offset(zone, t) === wall)
  return right.length ? Math.min(...right) : a
}
/** The first time after `after` that a rule gives, on the clock of its zone. */
export function nextRun(rule: ScheduleRule, zone: string, after: number): number {
  const local = new Date(after + offset(zone, after)), day = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate())
  for (let d = 0; d < 9; d++) {
    const date = day + d * 86_400_000, at = (h: number, m: number) => moment(zone, date + (h * 60 + m) * 60_000)
    const times = rule.kind === 'hours' ? Array.from({ length: 24 / rule.every }, (_, i) => at(i * rule.every, rule.minute)) : rule.days.includes(new Date(date).getUTCDay()) ? [at(Number(rule.time.slice(0, 2)), Number(rule.time.slice(3)))] : []
    const next = times.filter((t) => t > after).sort((a, b) => a - b)[0]; if (next) return next
  }
  throw new Error('This schedule never runs.')
}
