import type { Attachment, EventBody, FileDiff, ThreadEvent } from '../protocol/index.ts'
type Of<T extends EventBody['type']> = Extract<EventBody, { type: T }>
export type Tool = { k: 'tool'; id: string; name: string; summary: string; waiting: boolean; /** When it was started, and when it ended. */ at: number; endAt?: number; approved?: boolean; said?: string | null; images?: Attachment[]; done?: Of<'tool_finished'>; /** What a subagent did. */ kids?: Item[] }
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
    else if (b.type === 'tool_started') { if (!by.has(r + 'x' + b.item)) add(r + 'x' + b.item, { k: 'tool', id: e.id, name: named(b.name), summary: b.summary, waiting: false, at: e.at }, b.parent) }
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
const DOING: Record<Kind, string> = { command: 'running a command', read: 'reading a file', edit: 'editing a file', search: 'searching', web: 'on the web', agent: 'waiting for a subagent', other: 'using a tool' }
/** What the agent itself is doing since when, as far as it has said. Nothing comes while a tool runs, and little while it thinks. */
export function doing(events: ThreadEvent[]): { what: string; since: number } | null {
  const over = new Set<string>()
  for (let i = events.length - 1; i >= 0; i--) {
    const { body: b, at } = events[i]!
    if (b.type === 'run_started' || b.type === 'run_finished') return null
    if (b.type === 'tool_finished') over.add(b.item)
    else if (b.type === 'tool_started' && !b.parent && !over.has(b.item)) return { what: DOING[kind(b.name)], since: at }
  }
  return null
}
const WORDS: Record<Kind, [string, string, string]> = { command: ['Ran', 'command', 'commands'], read: ['read', 'file', 'files'], edit: ['edited', 'file', 'files'], search: ['ran', 'search', 'searches'], web: ['made', 'web request', 'web requests'], agent: ['used', 'subagent', 'subagents'], other: ['used', 'other tool', 'other tools'] }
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
/** An answer in one line: how its last part begins, without the marks of Markdown. */
export function gist(items: Item[]) {
  const text = items.findLast((i) => i.k === 'text' && i.text.trim()), l = text?.k === 'text' ? text.text.trim().split('\n').map((x) => x.trim()) : [], plain = (x: string) => x.replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/^([-*>]|\d+\.|#+)\s+/, '').replace(/\*\*|__|`/g, '').trim()
  const first = l.find((x) => x && !/^(#|```|\||---|!\[)/.test(x)) ?? l.find((x) => /\w/.test(x)); return first ? plain(first).slice(0, 300) : ''
}

export type Mark = { id: string; text: string; /** The text is a command. */ code: boolean; status: 'done' | 'active' | 'waiting' | 'pending' | 'bad'; at?: number; endAt?: number }
export type Progress = { title: string; /** The agent has written a plan, so what comes next is known. */ planned: boolean; marks: Mark[]; at: number; endAt: number | null; live: boolean; /** What runs at the active step, or ran last. */ term: { cmd: string; out: string } | null; files: ReturnType<typeof changed> }
const count = (n: number) => `${n} step${n === 1 ? '' : 's'}`
/** What the agent did, does and will do for a request. Without a plan, the tools it used are the steps, and nothing is known of the rest. */
export function progress(l: Turn[], live: boolean): Progress | null {
  const first = l[0], last = l.at(-1); if (!first || !last) return null
  const items = l.flatMap((t) => t.items), tools = items.filter((i) => i.k === 'tool'), plan = l.findLast((t) => t.plan)?.plan, base = { at: first.at, endAt: live ? null : last.endAt ?? null, live, files: changed(items) }
  if (plan?.steps.length) {
    const n = plan.steps.length, done = plan.steps.filter((s) => s.status === 'done').length, x = tools.findLast((t) => kind(t.name) === 'command'), tail = (x?.done?.output ?? '').trim().split('\n').slice(-4).join('\n')
    return { ...base, planned: true, title: live && done < n ? `Step ${Math.min(n, done + 1)} of ${n}` : done === n ? `${count(n)} done` : `${done} of ${count(n)} done`, term: live && x && plan.steps.some((s) => s.status === 'active') ? { cmd: x.summary, out: tail } : null,
      marks: plan.steps.map((s, i) => ({ id: 'p' + i, text: s.text, code: false, status: s.status === 'active' && !live ? 'pending' : s.status, at: s.at, endAt: s.endAt })) }
  }
  const marks: (Mark & { tools: Tool[] })[] = []
  for (const t of tools) {
    const k = kind(t.name), status: Mark['status'] = t.done ? t.done.status === 'completed' ? 'done' : 'bad' : !live ? 'bad' : t.waiting ? 'waiting' : 'active', up = marks.at(-1)
    // Reading many files one after the other is one step.
    if (up && status === 'done' && up.status === 'done' && ['read', 'search', 'web', 'edit'].includes(k) && kind(up.tools[0]!.name) === k) { up.tools.push(t); up.text = summarize(up.tools); up.endAt = t.endAt; continue }
    marks.push({ id: t.id, tools: [t], text: k === 'command' ? t.summary.split('\n')[0]! : k === 'edit' || k === 'read' ? `${t.name} ${t.summary}` : t.summary || t.name, code: k === 'command', status, at: t.at, endAt: t.endAt })
  }
  if (!marks.length && !base.files.length) return null
  const now = marks.findLast((m) => m.status === 'active'), cmd = now?.code ? now.tools[0]!.summary : ''
  return { ...base, planned: false, title: count(marks.length), term: cmd.length > 44 || cmd.includes('\n') ? { cmd: cmd.slice(0, 600), out: '' } : null, marks: marks.map(({ tools: _, ...m }) => m) }
}
