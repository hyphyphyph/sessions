import type { Attachment, EventBody, FileDiff, ThreadEvent } from '../protocol/index.ts'
type Of<T extends EventBody['type']> = Extract<EventBody, { type: T }>
export type Tool = { k: 'tool'; id: string; name: string; summary: string; /** What the agent said it is for. */ about?: string; waiting: boolean; /** When it was started, and when it ended. */ at: number; endAt?: number; approved?: boolean; said?: string | null; images?: Attachment[]; done?: Of<'tool_finished'>; /** What a subagent did. */ kids?: Item[] }
export type Ask = { k: 'ask'; id: string; b: Of<'approval_requested'>; decision?: string; reply?: string | null; tool?: Tool }
export type Item = { k: 'text'; id: string; text: string; images?: Record<string, Attachment> } | Tool | Ask | { k: 'notice'; id: string; b: Of<'notice'> }
/** The steps the agent has written down. When each was worked on is only known if it was seen to begin. */
export type Plan = { steps: (Of<'plan'>['steps'][number] & { at?: number; endAt?: number })[] }
export type Turn = { id: string; rev: number; seq: number; at: number; user?: Of<'user_message'>; items: Item[]; plan?: Plan; end?: Of<'run_finished'>; endAt?: number; boundary?: Of<'boundary'>; model?: string | null }

/** Folds the event log into turns. `rev` is the last event that touched a turn, so a turn with the same `rev` is unchanged. */
export function turns(events: ThreadEvent[]): Turn[] {
  const out: Turn[] = [], by = new Map<string, { turn: Turn; item: Item }>()
  const open = (e: ThreadEvent) => { const t: Turn = { id: e.id, rev: e.seq, seq: e.seq, at: e.at, items: [] }; out.push(t); return t }
  for (const e of events) {
    const b = e.body, r = e.runId ?? ''
    if (b.type === 'user_message') { open(e).user = b; continue }
    if (b.type === 'boundary') { open(e).boundary = b; continue }
    const t = out.at(-1)?.boundary || !out.length ? open(e) : out.at(-1)!
    t.rev = e.seq
    // Finds an item by key and marks its turn: a late result may belong to an earlier one.
    const hit = (key: string) => { const x = by.get(key); if (x) x.turn.rev = e.seq; return x?.item }
    const add = (key: string | null, item: Item, parent?: string) => { const up = parent ? hit(r + 'x' + parent) : undefined; (up?.k === 'tool' ? up.kids ??= [] : t.items).push(item); if (key) by.set(key, { turn: t, item }) }
    if (b.type === 'text') { const x = hit(r + 't' + b.item); if (x?.k === 'text' && (b.parent || t.items.at(-1) === x)) x.text += b.delta; else add(r + 't' + b.item, { k: 'text', id: e.id, text: b.delta }, b.parent) }
    else if (b.type === 'run_started') t.model = b.model
    else if (b.type === 'tool_started') { if (!by.has(r + 'x' + b.item)) add(r + 'x' + b.item, { k: 'tool', id: e.id, name: named(b.name), summary: b.summary, about: b.about, waiting: false, at: e.at }, b.parent) }
    else if (b.type === 'tool_finished') { const x = hit(r + 'x' + b.item); if (x?.k === 'tool') { x.done = b; x.endAt = e.at } }
    else if (b.type === 'image') { const x = hit(r + (b.src ? 't' : 'x') + b.item); if (x?.k === 'text') (x.images ??= {})[b.src!] = b.file; else if (x?.k === 'tool') (x.images ??= []).push(b.file) }
    else if (b.type === 'approval_requested') { const x = hit(r + 'x' + b.item); if (x?.k === 'tool') x.waiting = true; add('a' + b.approvalId, { k: 'ask', id: e.id, b, tool: x?.k === 'tool' ? x : undefined }) }
    else if (b.type === 'approval_resolved') { const x = hit('a' + b.approvalId); if (x?.k === 'ask') { x.decision = b.decision; x.reply = b.reply; if (x.tool) { x.tool.waiting = false; x.tool.approved = b.decision === 'allow'; x.tool.said = b.decision === 'deny' ? b.reply : null } } }
    else if (b.type === 'plan') t.plan = { steps: b.steps.map((s) => { const was = t.plan?.steps.find((x) => x.text === s.text); return { ...s, at: s.status === 'pending' ? undefined : was?.at ?? (s.status === 'active' ? e.at : undefined), endAt: s.status === 'done' ? was?.endAt ?? e.at : undefined } }) } // plans replace each other
    else if (b.type === 'notice') add(null, { k: 'notice', id: e.id, b })
    else if (b.type === 'run_finished') { t.end = b; t.endAt = e.at; for (const x of t.items) if (x.k === 'ask' && !x.decision) x.decision = 'cancelled' }
  }
  return out
}

/** The tools for sub-sessions have a different name in each agent. */
const named = (name: string) => { const x = name.match(/(start|list|message)_subsessions?$/)?.[1]; return x ? { start: 'Start sub-sessions', list: 'Look at sub-sessions', message: 'Message a sub-session' }[x]! : name }
export type Kind = 'command' | 'read' | 'edit' | 'search' | 'web' | 'agent' | 'other'
export function kind(name: string): Kind {
  if (/^(Bash|Command)$/.test(name)) return 'command'
  if (/^(Read|NotebookRead)$/.test(name)) return 'read'
  if (/^(Edit|Write|NotebookEdit|File change)$/.test(name)) return 'edit'
  if (/^(Grep|Glob|LS|ToolSearch)$/.test(name)) return 'search'
  if (/^(WebFetch|WebSearch|Web search)$/.test(name)) return 'web'
  return /^(Task|Agent)$/.test(name) ? 'agent' : 'other'
}
/** What the agent itself is doing since when, as far as it has said. Nothing comes while a tool runs, and little while it thinks. */
export function doing(events: ThreadEvent[]): { tool: Of<'tool_started'>; since: number } | null {
  const over = new Set<string>()
  for (let i = events.length - 1; i >= 0; i--) {
    const { body: b, at } = events[i]!
    if (b.type === 'run_started' || b.type === 'run_finished') return null
    if (b.type === 'tool_finished') over.add(b.item)
    else if (b.type === 'tool_started' && !b.parent && !over.has(b.item)) return { tool: b, since: at }
  }
  return null
}
const WORDS: Record<Kind, [string, string, string]> = { command: ['Ran', 'command', 'commands'], read: ['read', 'file', 'files'], edit: ['edited', 'file', 'files'], search: ['ran', 'search', 'searches'], web: ['made', 'web request', 'web requests'], agent: ['used', 'subagent', 'subagents'], other: ['used', 'other tool', 'other tools'] }
export const count = (n: number, what: string) => `${n} ${what}${n === 1 ? '' : 's'}`
export function summarize(tools: Tool[]) {
  const n = new Map<Kind, number>()
  for (const t of tools) n.set(kind(t.name), (n.get(kind(t.name)) ?? 0) + 1)
  const s = [...n].map(([k, c]) => `${WORDS[k][0].toLowerCase()} ${c} ${WORDS[k][c === 1 ? 1 : 2]}`).join(', ')
  return s[0]!.toUpperCase() + s.slice(1)
}
/** Consecutive tool calls become one activity block. Questions and undecided requests stay on their own. */
export type Block = Exclude<Item, Tool> | { k: 'tools'; id: string; tools: Tool[] }
export function group(items: Item[]): Block[] {
  const out: Block[] = []
  for (const i of items) {
    if (i.k === 'ask' && i.tool && (i.decision === 'allow' || (i.decision === 'deny' && i.tool.done?.status === 'declined'))) continue // the tool row itself says what was decided
    const last = out.at(-1)
    if (i.k !== 'tool') out.push(i)
    else if (last?.k === 'tools') last.tools.push(i)
    else out.push({ k: 'tools', id: i.id, tools: [i] })
  }
  return out
}
export function changed(items: Item[]) {
  const m = new Map<string, Omit<FileDiff, 'diff'>>()
  const all = (l: Item[]): Item[] => l.flatMap((i) => i.k === 'tool' && i.kids ? [i, ...all(i.kids)] : [i])
  for (const i of all(items)) if (i.k === 'tool') for (const f of i.done?.files ?? []) { const p = m.get(f.path) ?? { path: f.path, additions: 0, deletions: 0 }; m.set(f.path, { path: f.path, additions: p.additions + f.additions, deletions: p.deletions + f.deletions }) }
  return [...m.values()]
}
export const answerText = (t: Pick<Turn, 'items'>) => t.items.flatMap((i) => i.k === 'text' ? [i.text] : []).join('\n\n').trim()
export const duration = (ms: number) => { const s = Math.max(0, Math.round(ms / 1000)); return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${Math.floor(s / 3600)}h ${Math.floor(s / 60) % 60}m` }

/** Whether a turn begins with a message someone wrote, and not one from the hub. */
export const written = (x: Turn) => !!x.user && x.user.from !== 'subs' && x.user.from !== 'restart'
/** Where the current request begins. What the hub added to it belongs to it, and so does a message sent before the agent was done. */
export function current(l: Turn[]) {
  let i = l.length - 1
  while (i > 0 && l[i]!.boundary) i--
  while (i > 0 && !l[i - 1]!.boundary && (!written(l[i]!) || !l[i - 1]!.end)) i--
  return Math.max(0, i)
}
