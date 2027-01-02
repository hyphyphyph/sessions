import type { ForgeKind } from '../protocol/index.ts'

/** How a pull request is made with nothing but a push, which needs no token. Checked with real servers by `pnpm check:forges`. */
export function opening(kind: ForgeKind, into = '<target>'): { open: string; update: string; force: string } {
  if (kind === 'gitlab') return { open: `git push -u origin HEAD:<branch> -o merge_request.create -o merge_request.target=${into} -o merge_request.title="<title>" -o merge_request.description="<description>"`, update: 'git push origin HEAD:<branch>', force: 'git push --force-with-lease origin HEAD:<branch>' }
  const to = `git push origin HEAD:refs/for/${into}/<branch>`
  return { open: `${to} -o title="<title>" -o description="<description>"`, update: to, force: `${to} -o force-push=true` }
}
