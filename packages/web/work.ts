import type { Attachment, FileDiff } from '../protocol/index.ts'
import { changed, count, kind, type Item, type Kind, type Tool, type Turn } from './turns.ts'

/** What a command is for. */
export type Purpose = 'test' | 'build' | 'check' | 'commit' | 'push' | 'look' | 'run'
const TOOLS: Record<string, Purpose> = {
  ...Object.fromEntries('vitest jest mocha ava pytest tox nose2 rspec phpunit ctest cypress'.split(' ').map((x) => [x, 'test'])),
  ...Object.fromEntries('tsc eslint biome prettier oxlint stylelint mypy ruff flake8 pylint pyright black shellcheck hadolint rubocop golangci-lint actionlint rustfmt gofmt'.split(' ').map((x) => [x, 'check'])),
  ...Object.fromEntries('webpack rollup esbuild tsup ninja cmake gcc g++ clang clang++ rustc javac xcodebuild'.split(' ').map((x) => [x, 'build'])),
  ...Object.fromEntries('ls cat head tail sed awk grep rg egrep fgrep ag find fd wc tree stat file du df pwd echo printf jq yq sort uniq cut tr diff cmp which type test [ sleep wait true false date ps env printenv uname whoami id read seq basename dirname realpath readlink less more strings xxd od column'.split(' ').map((x) => [x, 'look'])),
}
const RUNNERS = new Set('npm pnpm yarn bun deno cargo go dotnet mix swift zig flutter dart sbt gradle gradlew mvn mvnw make gmake just rake task composer vite next astro playwright node docker podman bazel turbo nx uv poetry rails hatch'.split(' '))
const named = (w: string): Purpose | null => /^(t|tests?|nextest|e2e)([:_-]|$)/.test(w) ? 'test' : /^(build|compile|bundle|assemble|package)([:_-]|$)/.test(w) ? 'build' : /^(check|lint|typecheck|type-check|clippy|vet|fmt|format)([:_-]|$)/.test(w) ? 'check' : null
/** What one simple command is for. Nothing for those that only prepare another, such as `cd`. */
function purpose(part: string): Purpose | null {
  let w = part.trim().replace(/^[({!\s]+/, '').split(/\s+/).filter(Boolean)
  for (;;) {
    if (/^\w+=/.test(w[0] ?? '')) w = w.slice(1)
    else if (/^(sudo|time|nice|nohup|command|exec|npx|bunx|pnpx|then|do|else|if|while)$/.test(w[0] ?? '')) { w = w.slice(1); while (w[0]?.startsWith('-')) w = w.slice(1) }
    else if (w[0] === 'timeout') { w = w.slice(1); while (w[0] && /^(-.*|\d.*)$/.test(w[0])) w = w.slice(1) }
    else if (/^(npm|pnpm|yarn|bun|uv|poetry|bundle|hatch)$/.test(w[0] ?? '') && /^(exec|dlx|x|run)$/.test(w[1] ?? '') && TOOLS[w[2] ?? '']) w = w.slice(2)
    else if (/^python[\d.]*$/.test(w[0] ?? '') && w[1] === '-m') w = w[2] === 'unittest' ? ['pytest'] : w.slice(2)
    else break
  }
  const name = (w[0] ?? '').split('/').at(-1)!, rest = w.slice(1)
  if (!name || /^(cd|pushd|popd|export|set|unset|source|\.|for|done|fi|esac|#.*|[)}\]]+)$/.test(name)) return null
  if (name === 'git') { const x = rest.filter((y, i) => !y.startsWith('-') && rest[i - 1] !== '-C' && rest[i - 1] !== '-c')[0] ?? ''; return x === 'commit' || x === 'push' ? x : /^(status|log|diff|show|branch|rev-parse|ls-files|blame|grep|remote|fetch|describe|reflog|shortlog|worktree)$/.test(x) ? 'look' : 'run' }
  if (RUNNERS.has(name)) {
    if (name === 'node') return rest.includes('--test') ? 'test' : 'run'
    // A value such as the folder after -C comes before the name of the task.
    const words = rest.filter((y) => !y.startsWith('-') && y !== 'run' && y !== 'run-script'), flags = rest[0]?.startsWith('-') ? 2 : 1
    if (/^(install|i|add|remove|ci|exec|dlx|ps|logs|images|inspect|create|init)$/.test(words[0] ?? '')) return 'run'
    for (const y of words.slice(0, flags)) { const p = named(y); if (p) return p }
    return /^(make|gmake)$/.test(name) && !words.length ? 'build' : 'run'
  }
  return Object.hasOwn(TOOLS, name) ? TOOLS[name]! : 'run'
}
const cache = new Map<string, { what: Purpose[]; sure: boolean }>()
/** What a command line is for. `sure`: how it ended says how that went, which a pipe or a command after it would hide. */
export function purposes(line: string): { what: Purpose[]; sure: boolean } {
  const had = cache.get(line); if (had) return had
  // Neither text that is written to a file nor quoted words are commands.
  const bare = line.replace(/<<-?\s*(['"]?)(\w+)\1([^\n]*)\n[\s\S]*?(\n\s*\2(?=\n|$)|$)/g, '$3').replace(/\\\n/g, ' ').replace(/'[^']*'|"(?:[^"\\]|\\[\s\S])*"/g, 'x').replace(/(^|\s)#[^\n]*/g, '$1').replace(/\d?>>?\s*(&\d|\S+)|<\s*\S+/g, ' ')
  const parts = bare.split(/(&&|\|\||[|;&\n])/), all: { p: Purpose; i: number }[] = []
  parts.forEach((x, i) => { const p = i % 2 ? null : purpose(x); if (p) all.push({ p, i }) })
  const told = [...new Set(all.filter((x) => x.p !== 'look' && x.p !== 'run').map((x) => x.p))], what: Purpose[] = told.length ? told : [all.some((x) => x.p === 'run') || !all.length ? 'run' : 'look']
  const last = all.findLast((x) => x.p === what[0]), after = last ? parts.slice(last.i + 1).filter((_, i) => i % 2 === 0) : [], r = { what, sure: what.length === 1 && !!last && after.every((x, i) => x === '&&' || (/^[;\n]$/.test(x) && !parts.slice(last.i + 2 + i * 2).join('').trim())) }
  if (cache.size > 2000) cache.clear(); cache.set(line, r); return r
}

type Did = Purpose | Exclude<Kind, 'command'> | 'shot'
const isShot = (t: Tool) => !!t.images?.length, took = (t: Tool) => /screen|shot|generate/i.test(t.name) || /screen-?shot|test-results|\/shots?\//i.test(t.summary)
const does = (t: Pick<Tool, 'name' | 'summary' | 'images'>): Did[] => { const k = kind(t.name); return t.images?.length ? ['shot'] : k === 'command' ? purposes(t.summary).what : [k] }
const NOW: Record<Did, string> = { test: 'Running the tests', build: 'Building the code', check: 'Checking the code', commit: 'Committing', push: 'Pushing', look: 'Looking around', run: 'Running a command', shot: 'Looking at an image', read: 'Reading a file', edit: 'Editing a file', search: 'Searching', web: 'On the web', agent: 'Waiting for a subagent', other: 'Using a tool' }
/** What a tool does now, in a few words: what it is for, or else what the agent said about it. */
export const naming = (t: { name: string; summary: string; about?: string }) => { const d = does(t)[0]!; return (d === 'run' || d === 'look') && t.about ? t.about : t.name === 'Setup' ? 'Setting up the worktree' : d === 'look' && /^\s*sleep\b/.test(t.summary) ? 'Waiting a moment' : NOW[d] }

/** How a command went. Null if that is not known: its output goes elsewhere, or it still runs in the background. */
function verdict(t: Tool): boolean | null {
  const out = t.done?.output ?? '', { what, sure } = purposes(t.summary); if (!t.done || /running in (the )?background/i.test(out.slice(0, 400))) return null
  if (sure && (t.done.exitCode != null || t.done.status === 'failed')) return t.done.status === 'completed' && !t.done.exitCode
  if (what.includes('test')) return /(^|[^\d.])[1-9]\d* (tests? )?fail(ed|ures?|ing)\b|test result: FAILED|^FAIL\b/m.test(out) ? false : /\b[1-9]\d* (tests? )?pass(ed|ing)\b|test result: ok/.test(out) ? true : null
  return null
}
export type Entry = { id: string; icon: 'edit' | 'image' | 'box' | 'flask' | 'check' | 'commit' | 'up' | 'agent' | 'globe' | 'cmd' | 'file' | 'list' | 'tool'; text: string; note: string; ok: boolean | null; files?: Omit<FileDiff, 'diff'>[]; images?: Attachment[] }
/** What the agent does now for a request, and all it has done, one entry for each kind of work. */
export type Work = { now: { id: string; text: string; code: string; at: number | null; waiting: boolean } | null; did: Entry[]; at: number; endAt: number | null; live: boolean }
const times = (n: number) => n === 1 ? '' : n === 2 ? ' twice' : ` ${n} times`
/** How often it failed on the way. */
function story(l: (boolean | null)[]) {
  const bad = l.filter((x) => x === false).length, last = l.at(-1); if (!bad || l.length < 2) return ''
  return last && l.slice(0, bad).every((x) => x === false) && l.slice(bad).every(Boolean) ? `Failed ${bad === 1 ? 'first' : bad === 2 ? 'twice' : bad + ' times'}, then passed` : `${bad} of ${l.length} failed`
}
/** `asks`: the session waits for the user, which need not be about a tool. */
export function work(l: Turn[], live: boolean, asks = false): Work | null {
  const first = l[0], last = l.at(-1); if (!first || !last) return null
  const items: Item[] = l.flatMap((t) => t.items), tools = items.filter((i) => i.k === 'tool'), plan = l.findLast((t) => t.plan)?.plan?.steps ?? [], files = changed(items), by = new Map<Did, Tool[]>()
  for (const t of tools) if (t.done && t.done.status !== 'declined') for (const d of does(t)) by.set(d, [...by.get(d) ?? [], t])
  const open = live ? tools.findLast((t) => !t.done) : undefined, of = (d: Did) => by.get(d) ?? [], did: Entry[] = [], add = (id: string, icon: Entry['icon'], text: string, more: Partial<Entry> = {}) => did.push({ id, icon, text, note: '', ok: null, ...more })
  if (plan.length) { const n = plan.filter((s) => s.status === 'done').length; add('plan', 'list', `Plan: ${n} of ${plan.length} done`, { note: n < plan.length ? (plan.find((s) => s.status === 'active') ?? plan.find((s) => s.status !== 'done'))!.text : '' }) }
  if (files.length) add('edit', 'edit', `Changed ${count(files.length, 'file')}`, { files })
  const shots = of('shot'), images = shots.flatMap((t) => t.images!); if (images.length) add('shot', 'image', `${shots.every(took) ? 'Took' : 'Looked at'} ${count(images.length, shots.every(took) ? 'screenshot' : 'image')}`, { images })
  const ran = (d: Did, icon: Entry['icon'], text: string) => { const x = of(d), v = x.map(verdict); if (x.length) add(d, icon, text + times(x.length), { ok: v.at(-1)!, note: story(v) }) }
  ran('build', 'box', 'Built the code'); ran('check', 'check', 'Checked the code'); ran('test', 'flask', 'Ran the tests')
  const sent = (d: Did, icon: Entry['icon'], text: string) => { const x = of(d).filter((t) => t.done!.status === 'completed'), bad = of(d).length - x.length; if (x.length) add(d, icon, text + times(x.length)); else if (bad) add(d, icon, text + times(bad), { ok: false }) }
  sent('commit', 'commit', 'Committed'); sent('push', 'up', 'Pushed')
  const agents = of('agent'); if (agents.length) add('agent', 'agent', `Used ${count(agents.length, 'subagent')}`, { note: agents.at(-1)!.summary })
  if (of('web').length) add('web', 'globe', `Looked on the web${times(of('web').length)}`, { note: of('web').at(-1)!.summary })
  const other = of('other'); if (other.length) add('other', 'tool', other.length === 1 ? `Used ${other[0]!.name}` : `Used ${count(other.length, 'other tool')}`, { note: other.length > 1 ? [...new Set(other.map((t) => t.name))].join(', ') : '' })
  const run = of('run'), said = run.findLast((t) => t.about)?.about ?? ''; if (run.length) add('run', 'cmd', run.length === 1 && said ? said : `Ran ${count(run.length, `${did.length ? 'other ' : ''}command`)}`, { note: run.length === 1 && said ? '' : said || run.at(-1)!.summary.split('\n')[0]! })
  const read = new Set(of('read').map((t) => t.summary)).size, look = of('look').length + of('search').length; if (read || look) add('read', 'file', read ? `Read ${count(read, 'file')}` : 'Looked around', { note: look ? `${read ? 'Looked around with ' : ''}${count(look, 'command')}` : '' })
  if (!did.length && !open) return null
  const code = open ? kind(open.name) === 'command' || open.name === 'Setup' ? '$ ' + open.summary : open.summary : ''
  return { now: !live ? null : open ? { id: open.id, text: open.waiting || asks ? 'Waiting for you' : naming(open), code: code.slice(0, 600), at: open.at, waiting: open.waiting || asks } : { id: '', text: asks ? 'Waiting for you' : 'Working', code: '', at: null, waiting: asks }, did, at: first.at, endAt: live ? null : last.endAt ?? null, live }
}
