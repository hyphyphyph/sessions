// Boxes and the repositories in them, without anything to see.
import { BOX_HOME, RepoUrl } from '../protocol/index.ts'
import type { BoxRepo, FileDiff, MachineView, ThreadSummary } from '../protocol/index.ts'

/** What the machine says about the box of a session. */
export const boxState = (t: ThreadSummary, m?: MachineView) => m?.inventory?.boxes?.list.find((b) => b.thread === t.id)
/** A path as seen from the home of the box. */
export const inside = (path: string) => path.startsWith(BOX_HOME + '/') ? path.slice(BOX_HOME.length + 1) : path
export const nameOf = (r: BoxRepo) => inside(r.path).split('/').filter(Boolean).at(-1) ?? r.path
/** owner/name in lower case, if the address is one at GitHub. `host` is another for GitHub Enterprise. */
export function gitHubName(url: string, host = 'github.com') { const m = url.match(/^(?:https:\/\/|ssh:\/\/(?:[\w.-]+@)?|[\w.-]+@)([A-Za-z0-9.-]+)(?::\d+)?[/:]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/); return m && m[1]!.toLowerCase() === host ? `${m[2]}/${m[3]}`.toLowerCase() : null }
/** What a repository is called at a host such as GitLab, in lower case, if the address is one there. `ssh` is its host over SSH, with the port if that is not 22; until it is known, the one of its pages counts. */
export function forgeName(url: string, base: string, ssh: string | null) {
  const u = url.trim(), web = new URL(base), m = u.match(/^ssh:\/\/(?:[^@/]+@)?([^/]+)\/(.+)$/) ?? u.match(/^[\w.-]+@([^:/]+):(.+)$/), path = /^https?:/.test(u) ? u.toLowerCase().startsWith(base.toLowerCase() + '/') ? u.slice(base.length + 1) : null : m && m[1]!.toLowerCase().replace(/:22$/, '') === (ssh ?? web.hostname) ? m[2]! : null
  const name = path?.replace(/^\/+|\/+$/g, '').replace(/\.git$/, '').toLowerCase(); return name?.includes('/') ? name : null
}
export const hostOf = (url: string) => url.match(/^(?:\w+:\/\/)?(?:[^@/]+@)?([^:/]+)/)?.[1] ?? url
/** The name of a repository from its address. */
export const repoName = (url: string) => url.replace(/\/+$/, '').split(/[/:]/).at(-1)!.replace(/\.git$/, '')

/** Why a session cannot get a box on this machine, or null if it can. */
/** Whether a terminal can be opened in the box of a session. */
export const canEnter = (t: ThreadSummary, m?: MachineView) => !!t.box && !!m?.inventory?.boxes?.shell && m.inventory.boxes.ready
export const noBoxes = (m: MachineView) => { const b = m.inventory?.boxes; return !m.inventory ? `${m.name} has not connected yet.` : !b ? `The daemon on ${m.name} has to update before it can run boxes.` : b.ready ? null : b.why ?? 'Podman is not ready there.' }

export const reposIn = (text: string) => [...new Set(text.split('\n').map((x) => x.trim()).filter(Boolean))]
/** What is wrong with a list of addresses, or nothing. */
export const reposWrong = (text: string) => { const l = reposIn(text), bad = l.find((u) => !RepoUrl.safeParse(u).success); return bad ? `“${bad}” is not an address of a Git repository. It looks like https://github.com/you/app or git@github.com:you/app.git.` : l.length > 30 ? 'Up to 30 repositories.' : '' }
/** Changed files under the repository they are in, with their paths inside it. */
export function byRepo(files: FileDiff[], repos: BoxRepo[]) {
  const of = (f: FileDiff): BoxRepo | undefined => repos.filter((r) => inside(f.path).startsWith(inside(r.path) + '/')).sort((a, b) => b.path.length - a.path.length)[0], groups = Map.groupBy(files, (f) => of(f) ?? (repos.length === 1 ? repos[0] : undefined))
  return [...repos, undefined].filter((r) => groups.has(r)).map((r?: BoxRepo) => ({ name: r ? nameOf(r) : repos.length ? 'Other files' : '', branch: r?.branch ?? null, files: groups.get(r)!.map((f) => r && inside(f.path).startsWith(inside(r.path) + '/') ? { ...f, path: inside(f.path).slice(inside(r.path).length + 1) } : f) }))
}
