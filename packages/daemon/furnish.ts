import { BOX_HOME, type BoxSpec } from '../protocol/index.ts'
import type { Box, Step } from './box.ts'
import { opening } from './forge-help.ts'
import { each } from './projects.ts'
import type { Store } from './store.ts'
import { result } from './worktrees.ts'

const LONG = 30 * 60_000
/** Written into a home without them, so they are nobody's work. */
export const GUIDES = ['CLAUDE.md', 'AGENTS.md']
type Cloned = Record<string, { dir: string; there: boolean }>
/** Beside it first, so that a clone cut short is never taken for the repository. */
const CLONE = 'mkdir -p -m 700 .ssh; [ ! -e "$2" ] || exit 0; rm -rf "$2.part"; git clone -- "$1" "$2.part" && mv "$2.part" "$2"'
/** The last part of its address, without what would hide the folder or hit another one. */
function folder(url: string, taken: Set<string>) {
  const name = url.split(/[/:]/).filter(Boolean).at(-1)!.replace(/\.git$/, '').replace(/^[.-]+/, '') || 'repository'
  let dir = name; for (let n = 2; taken.has(dir.toLowerCase()); n++) dir = `${name}-${n}`
  taken.add(dir.toLowerCase()); return dir
}
/** Agents only know how to do this with `gh`. Hosts are told apart by their names, and where that is not enough, both ways are there. */
export function requests(urls: string[]) {
  const hosts = [...new Set(urls.map((u) => u.match(/^(?:\w+:\/\/)?(?:[^@/]+@)?([^:/]+)/)?.[1]?.toLowerCase() ?? ''))].filter((h) => h && !/(^|\.)(github\.com|tangled\.(org|sh))$|github/.test(h)); if (!hosts.length) return ''
  const gl = hosts.some((h) => /gitlab/.test(h) || !/gitea|forgejo|codeberg/.test(h)), fg = hosts.some((h) => !/gitlab/.test(h)), code = (s: string) => `\`${s}\``, way = (k: 'gitlab' | 'forgejo') => { const w = opening(k); return `${code(w.open)} opens one from your commits, ${code(w.update)} adds later commits to it, and after rewriting them ${code(w.force)}.` }
  return `\n\n## Pull and merge requests\n\nAt ${hosts.join(', ')} there is no token and no program for them, but a push over SSH can open one. Only do it if you are asked to. Replace what is in angle brackets; \`<target>\` is the branch it should go into.\n\n${[gl && `- GitLab: ${way('gitlab')}`, fg && `- Forgejo and Gitea: ${way('forgejo')}`].filter(Boolean).join('\n')}\n\nThe answer to the push has the address. Give it to the user.`
}
const guide = (c: [string, string][]) => `# This folder\n\nThis is the home directory of a container made for this session. It holds these repositories, each in a folder of its own:\n\n${c.map(([url, dir]) => `- \`${dir}\`: ${url}`).join('\n')}\n\nYou work across all of them. Run Git and the tools of a project in its folder, and read the instructions a repository has of its own before you change it. A change that belongs together may need commits in several repositories. Only what is in this home directory is kept.${requests(c.map(([url]) => url))}\n`

/** Gets what a new box still lacks: its repositories, a word about them for the agent, and what the project's setup command does. A failure is told and the agent starts anyway: it may be able to help. Returns the folders of the repositories. */
export async function furnish(store: Store, b: Box, o: { spec: BoxSpec; runId: string; step: Step; over: () => boolean; tell: (message: string, recovery: string) => void }): Promise<string[]> {
  const row = store.box(b.thread)!, had: Cloned = JSON.parse(row.cloned), taken = new Set([...GUIDES.map((g) => g.toLowerCase()), ...Object.values(had).map((c) => c.dir.toLowerCase())]), env = b.env(o.runId), save = () => store.setBox(b.thread, 'cloned', JSON.stringify(had))
  for (const url of o.spec.repos) had[url] ??= { dir: folder(url, taken), there: false }
  const missing = [...new Set(o.spec.repos)].filter((u) => !had[u]!.there); if (missing.length) save()
  const failed = (await each(missing, async (url) => {
    const r = await o.step('Clone', url, () => result(b.spawn('/bin/sh', ['-c', CLONE, 'sh', url, had[url]!.dir], { env, stdio: ['ignore', 'pipe', 'pipe'] }), o.runId, LONG))
    if (r.code) return url; had[url]!.there = true; save(); return null
  })).filter((u) => u !== null)
  const there = Object.values(had).filter((c) => c.there).map((c) => `${BOX_HOME}/${c.dir}`); if (o.over()) return there
  if (failed.length) o.tell(`${failed.length === 1 ? failed[0] : `${failed.length} repositories`} could not be cloned. The agent starts anyway.`, 'If it is private: for GitHub, connect GitHub in your settings and include the repository. For any host, you can use its SSH address and add your SSH key there. It is tried again with the next message.')
  if (missing.length) for (const f of GUIDES) await b.ask('[ -e "$1" ] || [ -L "$1" ] || cat > "$1"', [f], { input: guide(Object.entries(had).map(([url, c]) => [url, c.dir])) })
  const command = o.spec.setup.trim(); if (row.ready || failed.length || !command) return there // it would most likely need all of them
  const r = await o.step('Setup', command, () => result(b.spawn('/bin/sh', ['-c', command], { env, stdio: ['ignore', 'pipe', 'pipe'] }), o.runId)); if (o.over()) return there // the next turn does it again
  store.setBox(b.thread, 'ready', 1)
  if (r.code) o.tell(`The setup command of this project failed with exit code ${r.code}. The agent starts anyway.`, 'Change the command in the project settings. It runs once in the home directory of each new box.')
  return there
}
