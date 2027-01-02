import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { Access, type BoxSpec } from '../protocol/index.ts'
import { DATA_DIR } from './config.ts'
import { dirOf } from './podman.ts'
import { clean } from './redact.ts'
import { readKey, readKeyFile, SshAgent } from './ssh-agent.ts'

/** What the daemon writes for a box, as the box sees it, read-only. */
export const SEEN = '/jibjarb/in'
/** Names in that folder: the socket of the SSH agent, the tokens, the settings of `gh`, those of Git, the program that gives Git a token, and a file that is just being written. */
const AGENT = 'agent', TOKENS = 'github', GH = 'gh', GIT = 'access.gitconfig', HELPER = 'credential', NEW = '.new'
/** These hold for every program in the box. */
export const ACCESS_ENV = { SSH_AUTH_SOCK: `${SEEN}/${AGENT}`, GIT_TERMINAL_PROMPT: '0' }
/** For `gh`, while a turn has a token for it. */
export const GH_AT = `${SEEN}/${GH}`
/** In Git's settings of a box. */
export const ACCESS_GIT = `[include]\n\tpath = ${SEEN}/${GIT}\n[credential]\n\thelper = "!/bin/sh ${SEEN}/${HELPER}"\n`
/** How long a turn waits for the hub before it starts, and how long before its end a token is replaced. */
const WAIT = Number(process.env.SESSIONS_ACCESS_WAIT_MS ?? 10_000), EARLY = Number(process.env.SESSIONS_ACCESS_EARLY_MS ?? 10 * 60_000)
/** Never asks more often than this, also if the clocks of hub and machine differ. */
const LEAST = Math.min(60_000, EARLY / 10), GITHUB = 'github.com'

// ---------- addresses ----------
/** owner/name in lower case, or null for what is not exactly that: it becomes the name of a file and part of Git's settings. */
export function repoName(s: string): string | null {
  const [owner, name, more] = s.toLowerCase().split('/')
  return more === undefined && /^[a-z0-9][a-z0-9_-]{0,99}$/.test(owner!) && name && /^[a-z0-9._-]{1,100}$/.test(name) && !/^\.\.?$|\.git$/.test(name) ? `${owner}/${name}` : null
}
type Address = { /** Of its web pages. */ host: string; /** All before the owner. */ start: string; path: string; repo: string; ssh: boolean; /** Ends in .git. */ dot: boolean }
export function address(url: string): Address | null {
  const m = url.match(/^((?:https:\/\/([\w.:-]+)\/|ssh:\/\/(?:[\w.-]+@)?([\w.-]+)(?::\d+)?\/|[\w.-]+@([\w.-]+):)\/*)([^/]+\/[^/]+?)(\.git)?\/*$/), repo = m && repoName(m[5]!); if (!repo) return null
  return { host: (m[2] ?? m[3] ?? m[4])!.toLowerCase().replace(/:443$/, '').replace(/^(ssh|www)\.(?=github\.com$)/, ''), start: m[1]!, path: m[5]!, repo, ssh: !m[2], dot: !!m[6] }
}
/** Which host the tokens are for, if the hub does not say it. It makes them only for repositories of the project, so it is the host that has all of these there. Null if that leaves several: a token must not reach the wrong one. */
export function hostOf(urls: string[], repos: string[]): string | null {
  const all = urls.map(address), sets = repos.map((r) => new Set(all.flatMap((a) => a?.repo === r ? a.host : []))).filter((s) => s.size); if (!sets.length) return GITHUB
  const hosts = [...sets[0]!].filter((h) => sets.every((s) => s.has(h))); return hosts.includes(GITHUB) ? GITHUB : hosts.length === 1 ? hosts[0]! : null
}
/** Sends Git to https for the SSH addresses of these repositories. Git only compares how an address begins, so `a/one` would also hit `a/one-more`. What could go on like that is sent to itself, because the longest match counts. */
export function rewrites(host: string, urls: string[], repos: string[]): string {
  const to = new Map<string, string>(), same = new Map<string, string>(), mine = urls.map(address).filter((a) => a?.host === host) as Address[], usual = [`git@${host}:`, `ssh://git@${host}/`, `ssh://git@${host}:22/`, ...(host === GITHUB ? ['ssh://git@ssh.github.com:443/'] : [])]
  const keep = (from: string, next = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._-') => { for (const c of next) same.set(from + c, from + c) }
  for (const r of repos) {
    const as = mine.filter((a) => a.repo === r), ssh = as.filter((a) => a.ssh)
    for (const p of new Set([r, ...as.map((a) => a.path)])) for (const s of new Set([...usual, ...ssh.map((a) => a.start)])) { to.set(`${s}${p}.git`, `https://${host}/${p}.git`); keep(`${s}${p}.git`, 'hlia') } // as in a/a.github.io. Git reads all this each time, so only what there is
    for (const { start, path } of ssh.filter((a) => !a.dot)) { to.set(start + path, `https://${host}/${path}`); keep(start + path) }
  }
  return [...new Map([...same, ...to])].map(([from, to]) => `[url "${to}"]\n\tinsteadOf = ${from}\n`).join('')
}

// ---------- files ----------
/** Gives Git the token of a repository. Plain sh, because an image of the user may have nothing else. It is run again each time, so a token that was replaced counts at once. */
const helper = (host: string) => `[ "$1" = get ] || exit 0
LC_ALL=C; protocol=; host=; path=
while IFS= read -r l && [ -n "$l" ]; do case "$l" in protocol=*) protocol=\${l#*=};; host=*) host=\${l#*=};; path=*) path=\${l#*=};; esac; done
[ "$protocol" = https ] || exit 0
lower() { s=$1; o=; while [ -n "$s" ]; do r=\${s#?}; c=\${s%"$r"}; s=$r; case "$c" in ${[...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'].map((c) => `${c}) c=${c.toLowerCase()};;`).join(' ')} esac; o=$o$c; done; }
lower "$host"; host=$o
if [ "$host" != '${host}' ]; then echo "JibJarb has no login for $host. If this repository is private, use its SSH address and add your SSH key there." >&2; exit 0; fi
lower "\${path#/}"; owner=\${o%%/*}; name=\${o#*/}; name=\${name%%/*}; name=\${name%.git}
case "$owner" in ''|*[!a-z0-9_-]*) exit 0;; esac
case "$name" in ''|.|..|*[!a-z0-9._-]*) exit 0;; esac
if [ -r "${SEEN}/${TOKENS}/$owner/$name" ] && IFS= read -r token < "${SEEN}/${TOKENS}/$owner/$name"; then printf 'username=x-access-token\\npassword=%s\\n' "$token"; exit 0; fi
echo "JibJarb has no access to $owner/$name on ${host}. Connect GitHub in your settings and include this repository, or use its SSH address and add your SSH key there." >&2
`
/** Replaces a file in one step, so that nobody reads half of it. */
function put(dir: string, name: string, text: string) { const at = join(dir, name), tmp = join(dir, NEW); mkdirSync(dirname(at), { recursive: true, mode: 0o700 }); rmSync(tmp, { force: true }); writeFileSync(tmp, text, { mode: 0o600, flag: 'wx' }); renameSync(tmp, at) }
const settings = (dir: string, host: string, more = '') => { put(dir, HELPER, helper(host)); put(dir, GIT, `[credential "https://${host}"]\n\tuseHttpPath = true\n${more}`) }
/** As it is between turns: no agent, no tokens, and settings that lead to none. Also after the process of a turn was killed. */
export function shut(thread: string) { const dir = join(dirOf(thread), 'in'); if (!existsSync(dir)) return; for (const f of [AGENT, TOKENS, GH, NEW]) rmSync(join(dir, f), { recursive: true, force: true }); settings(dir, GITHUB) }

// ---------- for one turn ----------
type Token = { token: string; until: number }
export type Asked = { ok: boolean; text: string } | null
type Options = { thread: string; spec: BoxSpec; /** `old`: a hub that does not know this. */ hub: () => 'ready' | 'away' | 'old'; ask: () => Promise<Asked>; over: () => boolean; tell: (message: string, recovery?: string) => void }
/** What Git in a box may use while a turn runs. It asks the hub from the start, and puts it into the box once that is there. The keys are only ever in the memory of this process. */
export class Reach {
  private agent = new SshAgent(); private since = Date.now(); private dir?: string; private closed = false; private told = new Set<string>()
  /** How the first question ended, as far as it has. */
  private first?: 'yes' | 'no' | 'old'; private keys: Access['keys'] = []; private tokens = new Map<string, Token>(); private had = false; private host?: string
  constructor(private o: Options) { void this.keep() }
  /** Whether `gh` has a login from here. Otherwise it goes on using one from the home. */
  get gh() { return this.tokens.size > 0 && !!this.dir && existsSync(join(this.dir, GH)) }

  /** Before anything in the box uses Git. */
  async into() {
    this.dir = join(dirOf(this.o.thread), 'in')
    try { await this.agent.listen(this.dir, AGENT) } catch (e: any) { this.tell(`SSH keys cannot be used in this turn: the agent for them could not be started (${e.code ?? 'unknown error'}).`) }
    this.write(); while (!this.first && !this.o.over() && Date.now() - this.since < WAIT) await this.nap(50)
    if (this.first === 'yes' || this.o.over()) return
    if (this.first === 'old') this.tell('This hub does not give boxes access to Git repositories. The agent starts anyway.', 'Update JibJarb on the server.')
    else this.tell(`${this.first ? 'The hub could not give' : 'The hub did not answer in time to give'} this box access to your Git repositories. The agent starts anyway.`, 'It is tried again while the turn runs.')
  }
  async close() { this.closed = true; this.keys = []; this.tokens.clear(); await this.agent.close().catch(() => {}); if (this.dir) shut(this.o.thread) }

  private tell(message: string, recovery?: string) { if (this.closed || this.told.has(message)) return; this.told.add(message); this.o.tell(clean(message).slice(0, 1000), recovery) }
  private nap(ms: number) { return new Promise<void>((ok) => setTimeout(ok, ms)) }
  /** Also true after the machine has slept, which timers do not notice. */
  private async until(at: number) { while (!this.closed && Date.now() < at) await this.nap(Math.min(5000, Math.max(20, at - Date.now()))) }
  private async keep() {
    for (let pause = 500; !this.closed;) {
      const hub = this.o.hub(); let a: Access | null = null
      if (hub === 'ready') {
        const r = await this.o.ask().catch(() => null); if (this.closed) return
        // What is wrong with an answer is not said: the message would quote it.
        if (r?.ok) try { a = Access.parse(JSON.parse(r.text)) } catch { /* as if there were none */ }
        if (a) {
          this.take(a); this.first = 'yes'; pause = 500; for (const n of a.notes) this.tell(n)
          if (!this.had) return // keys do not end
          await this.until(Math.max(Date.now() + LEAST, this.tokens.size ? Math.min(...[...this.tokens.values()].map((t) => t.until)) - EARLY : Date.now() + LEAST * 5)); continue
        }
        if (this.o.hub() === 'ready') this.first ??= 'no'
      } else if (hub === 'old') this.first ??= 'old'
      if (this.had && [...this.tokens.values()].some((t) => t.until <= Date.now())) this.tell('The access to GitHub of this turn has ended, and the hub could not renew it.', 'It is tried again while the turn runs.')
      // While the hub is away, asking costs nothing.
      if (hub === 'ready') { await this.until(Date.now() + pause); pause = Math.min(pause * 2, 30_000) } else await this.nap(this.first ? 1000 : 100)
    }
  }
  private take(a: Access) {
    const now = Date.now(), next = new Map<string, Token>()
    for (const g of a.github) if (/^[\x21-\x7e]+$/.test(g.token)) for (const r of g.repos) { const repo = repoName(r); if (repo && !next.has(repo)) next.set(repo, { token: g.token, until: g.until }) }
    // If GitHub is down for a moment when tokens are renewed, the old ones still do until they end.
    for (const [r, t] of this.tokens) if (!next.has(r) && t.until > now) next.set(r, t)
    this.keys = a.keys; this.tokens = next; this.host = a.host && /^[a-z0-9.-]+(:\d+)?$/.test(a.host) ? a.host : undefined; this.had ||= next.size > 0; this.write()
  }
  private write() {
    if (!this.dir || this.closed) return
    const { spec } = this.o, dir = this.dir, file = join(DATA_DIR, 'keys', spec.key); let old = null; try { old = readKeyFile('jibjarb', readFileSync(file, 'utf8')) } catch { /* most have none */ }
    this.agent.use([...this.keys.map((k) => readKey(k.name, k.key)), old]) // the one this machine made before comes last
    try {
      let repos = [...this.tokens.keys()]; const host = this.host ?? hostOf(spec.repos, repos)
      if (!host) { this.tell('GitHub access is not used in this box, because this project has repositories of the same name on several hosts.'); repos = [] }
      for (const r of repos) put(dir, `${TOKENS}/${r}`, this.tokens.get(r)!.token + '\n')
      const all = join(dir, TOKENS); if (existsSync(all)) for (const o of readdirSync(all)) for (const n of readdirSync(join(all, o))) if (!repos.includes(`${o}/${n}`)) rmSync(join(all, o, n), { force: true })
      if (!repos.length) { rmSync(join(dir, GH), { recursive: true, force: true }); return settings(dir, GITHUB) }
      // The first one: the hub names those with the right to write before others. Without `version`, gh would want to change these files.
      put(dir, `${GH}/config.yml`, 'version: "1"\ngit_protocol: https\nprompt: disabled\n'); put(dir, `${GH}/hosts.yml`, `${JSON.stringify(host)}:\n    oauth_token: ${JSON.stringify(this.tokens.get(repos[0]!)!.token)}\n    user: x-access-token\n    git_protocol: https\n`)
      settings(dir, host!, rewrites(host!, spec.repos, repos))
    } catch (e: any) { this.tell(`GitHub access could not be written for this box (${e.code ?? 'unknown error'}).`) }
  }
}
