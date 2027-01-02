import { HTTPException } from 'hono/http-exception'
import type { ForgeKind, ForgeView, GitHubRepo } from '../protocol/index.ts'
import type { Config } from './config.ts'
import type { Db, Q } from './db.ts'
import { ask, OutsideError, type Reply } from './outside.ts'
import { fail, limiter, seal, sha, unseal, within } from './util.ts'

/** One request, and what the settings wait for a host. */
const TIME = 15_000, LOOK = 5_000
/** How long a list of repositories is used again, and how many repositories are read at most. */
const KEEP = 60_000, MOST = 5000, AT_ONCE = 5, EACH = 20
export const NAMES: Record<ForgeKind, string> = { gitlab: 'GitLab', forgejo: 'Forgejo', gitea: 'Gitea' }
const SEALED = 'The token can no longer be read, because SESSION_SECRET of the hub was changed. Connect this host again.'
/** What a token needs, as the hosts call it. The key can also be added by hand, and then it needs less. */
const LIST: Record<ForgeKind, string> = { gitlab: 'read_api', forgejo: 'read:user and read:repository', gitea: 'read:user and read:repository' }

type Row = { id: string; owner: string; url: string; kind: ForgeKind; account: string; login: string; sealed: string; near: boolean; ssh: string | null; public_key: string | null; key_id: string | null; ends_at: number | null }
type Host = Pick<Row, 'url' | 'kind' | 'near'> & { token: string }
/** Its text is for the user and says nothing secret. `code` is the status the host gave, 0 for none. */
export class ForgeError extends HTTPException { constructor(readonly code: number, message: string, status: 400 | 409 | 502 | 503 = 409) { super(status, { message }) } }
const str = (v: unknown, max = 400) => typeof v === 'string' && v && v.length <= max ? v : null
/** Gitea and Forgejo refuse a second key of the same name, and the old one is still there when the new one is added. */
const title = (origin: string, key: string) => `JibJarb ${new URL(origin).hostname} ${sha(key).replace(/[^a-z0-9]/gi, '').slice(0, 6)}`
const nameOf = (url: string) => url.replace(/^https?:\/\//, '')
/** Only the key itself. Hosts change the name after it. */
const bare = (key: string) => key.trim().split(/\s+/)[1] ?? ''
/** Where its repositories are over SSH: `host`, or `host:port`. */
export const sshOf = (address: string) => { const m = address.match(/^ssh:\/\/(?:[^@/]+@)?([^/]+)\//) ?? address.match(/^[^@/]+@([^:/]+):/); return m ? m[1]!.toLowerCase().replace(/:22$/, '') : null }
/** The address of a host from what somebody enters, which may be that of a page there. The longest first, as a host can be in a folder of a site. */
export function bases(entered: string): string[] {
  const t = entered.trim(); let u: URL; try { u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(t) ? t : 'https://' + t) } catch { return [] }
  if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || !u.hostname) return []
  const parts = u.pathname.split('/').filter(Boolean); return [...new Set([u.origin, ...(parts.length ? [`${u.origin}/${parts[0]}`] : [])])].reverse()
}

/** Accounts at GitLab, Forgejo and Gitea, on any server. Their tokens reach all that the user can, so they stay on the hub and never get into a box: boxes use the SSH key, which is added to the account from here. */
export class Forges {
  private kept = new Map<string, { until: number; value: Promise<GitHubRepo[]> }>()
  private tries = limiter(20, 60_000)
  constructor(private cfg: Config, private db: Db) {}

  // ---------- requests ----------
  private async call(h: Host, path: string, o: { method?: string; body?: object; time?: number; open?: boolean } = {}): Promise<Reply> {
    const api = h.url + (h.kind === 'gitlab' ? '/api/v4' : '/api/v1'), name = nameOf(h.url)
    try {
      const r = await ask(api + path, { method: o.method, body: o.body, near: h.near, time: o.time ?? TIME, headers: o.open ? {} : h.kind === 'gitlab' ? { 'private-token': h.token } : { authorization: 'token ' + h.token } })
      if (r.status === 429) throw new ForgeError(429, `${name} takes no more requests for now. Try again in a few minutes.`, 503)
      if (r.status >= 500) throw new ForgeError(r.status, `${name} does not work at the moment. Try again later.`, 503)
      return r
    } catch (e: any) {
      if (e instanceof HTTPException) throw e
      const code = String(e.code ?? e.name); console.error('forge:', h.kind, code) // neither the address nor the answer: they are what the user entered
      if (code === 'NEVER') throw new ForgeError(0, 'JibJarb does not connect to this address.', 400)
      if (code === 'NEAR') throw new ForgeError(0, `${name} is in a private network. An administrator has to connect it here first, and after that everyone can.`)
      if (code === 'PLAIN') throw new ForgeError(0, 'This address needs https. Without it, others could read your token on the way.', 400)
      if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') throw new ForgeError(0, `There is no host called ${new URL(h.url).hostname}, as far as the hub can see.`, 400)
      if (/CERT|SELF_SIGNED|UNABLE_TO|ALTNAME/.test(code)) throw new ForgeError(0, `The certificate of ${name} is not one the hub trusts. For a certificate of your own, start the hub with NODE_EXTRA_CA_CERTS.`)
      throw new ForgeError(0, `${name} does not answer. Check the address, and that the server of JibJarb can reach it.`, 503)
    }
  }
  /** An answer that has to be good. */
  private async get(h: Host, path: string, o: Parameters<Forges['call']>[2] = {}): Promise<Reply> {
    const r = await this.call(h, path, o), name = nameOf(h.url)
    if (r.status === 401) throw new ForgeError(401, `${name} does not accept the token. It may have ended or been deleted there. Connect it again with a new one.`)
    if (r.status === 403) throw new ForgeError(403, `The token for ${name} may not do enough. It needs at least ${LIST[h.kind]}.`)
    if (r.status >= 300 || !r.data || typeof r.data !== 'object') throw new ForgeError(r.status, `${name} did not answer as expected.`, 502)
    return r
  }
  /** What runs there. Found out without the token, so that nothing else gets it. */
  private async find(entered: string, near: boolean): Promise<Pick<Host, 'url' | 'kind'>> {
    const l = bases(entered); if (!l.length) throw new ForgeError(0, 'Enter the address of the host, such as https://gitlab.com or https://codeberg.org.', 400)
    for (const url of l) {
      const look = (kind: ForgeKind) => this.call({ url, kind, near, token: '' }, '/version', { open: true }).catch((e) => { if (e.code) return null; throw e }), [a, b] = await Promise.all([look('gitea'), look('gitlab')])
      const v = a?.status === 200 && str(a.data?.version); if (v) return { url, kind: /\+gitea-|forgejo/i.test(v) ? 'forgejo' : 'gitea' }
      // GitLab only says its version to those who are signed in, and a closed Gitea or Forgejo does the same.
      if (b && (b.status === 401 && str(b.data?.message) || b.status === 200 && str(b.data?.version))) return { url, kind: 'gitlab' }
      if (a && [401, 403].includes(a.status) && str(a.data?.message)) return { url, kind: 'gitea' }
    }
    throw new ForgeError(0, `${nameOf(l.at(-1)!)} does not look like GitLab, Forgejo or Gitea. For any other host, add your SSH key there.`, 400)
  }

  // ---------- connecting ----------
  async connect(user: { id: string; isAdmin: boolean }, entered: { url: string; token: string }, publicKey: string) {
    if (!this.tries(user.id)) return fail(429, 'Too many attempts. Wait a minute.')
    const token = entered.token.trim(); if (!/^[\x21-\x7e]{1,2000}$/.test(token)) return fail(400, 'This does not look like an access token.')
    const near = user.isAdmin || !!(await this.db.one('select 1 from forges f join users u on u.id=f.owner where f.near and u.is_admin and f.url=any($1)', [bases(entered.url)]))
    const h: Host = { ...await this.find(entered.url, near), near, token }; if (new URL(h.url).hostname === 'github.com') return fail(400, 'GitHub has its own place on this page.')
    const me = (await this.get(h, '/user')).data, login = str(me.username) ?? str(me.login); if (!login || !me.id) throw new ForgeError(0, `${nameOf(h.url)} did not answer as expected.`, 502)
    const repos = await this.page(h, 1, 1), ends = h.kind === 'gitlab' ? Date.parse((await this.call(h, '/personal_access_tokens/self').catch(() => null))?.data?.expires_at) || null : null
    const was = await this.db.one<Row>('select * from forges where owner=$1 and url=$2', [user.id, h.url])
    if (was && was.account !== String(me.id)) await this.unkey(was)
    const row = await this.db.tx(async (q) => {
      await q.query('select 1 from users where id=$1 for update', [user.id]); if (!was && (await this.db.one('select count(*)::int as n from forges where owner=$1', [user.id], q)).n >= EACH) return fail(409, `You can connect up to ${EACH} hosts.`)
      const r = await this.db.one<Row>(`insert into forges(owner,url,kind,account,login,sealed,near,ssh,ends_at) values ($1,$2,$3,$4,$5,$6,$7,$8,$9) on conflict (owner,url) do update set kind=excluded.kind, login=excluded.login, sealed=excluded.sealed, near=excluded.near, ssh=coalesce(excluded.ssh, forges.ssh), ends_at=excluded.ends_at,
        account=excluded.account, public_key=case when forges.account=excluded.account then forges.public_key end, key_id=case when forges.account=excluded.account then forges.key_id end returning *`, [user.id, h.url, h.kind, String(me.id), login, seal(this.cfg.SESSION_SECRET, token), near, repos.list[0] ? sshOf(repos.list[0].url) : null, ends && new Date(ends)], q)
      await this.note(q, user.id, 'forge.connected', r!.id, { kind: h.kind, host: nameOf(h.url), login }); return r!
    })
    this.kept.delete(row.id); if (publicKey) await this.addKey(row, publicKey).catch(quiet); return row.id
  }
  /** Ends here at once, whatever the host says. The token itself has to be deleted there by the user. */
  async disconnect(user: string, id: string) {
    const r = await this.db.tx(async (q) => { const r = await this.db.one<Row>('delete from forges where owner=$1 and id=$2 returning *', [user, id], q); if (r) await this.note(q, user, 'forge.disconnected', id, { kind: r.kind, host: nameOf(r.url), login: r.login }); return r })
    this.kept.delete(id); if (r) await this.unkey(r)
  }

  // ---------- the SSH key of the user in the account ----------
  /** Adds it, and then removes the one from before. Fails with what the user can do about it. */
  private async addKey(r: Row, publicKey: string) {
    const h = this.open(r), name = nameOf(r.url), made = await this.call(h, '/user/keys', { method: 'POST', body: { title: title(this.cfg.origin, publicKey), key: publicKey } })
    let id = made.status < 300 && made.data?.id ? String(made.data.id) : null
    if (!id) { // it may be there already, for example because it was added by hand
      const all = (await this.call(h, '/user/keys?per_page=100&limit=50').catch(() => null))?.data, had = Array.isArray(all) && all.find((k) => typeof k?.key === 'string' && bare(k.key) === bare(publicKey)); if (had) id = String(had.id)
    }
    if (!id && made.status === 401) throw new ForgeError(401, `${name} does not accept the token.`)
    if (!id) throw new ForgeError(made.status, made.status === 403 ? `The token may not add keys at ${name}. Add your SSH key there by hand.` : `${name} did not take the key. It may be in use in another account there.`)
    const kept = await this.db.one('update forges set public_key=$2, key_id=$3 where id=$1 and key_id is not distinct from $4 returning id', [r.id, publicKey, id, r.key_id])
    if (kept) { if (r.key_id && r.key_id !== id) await this.unkey(r); return }
    // It was disconnected or got another key meanwhile, and a key nobody knows of must not stay there.
    if ((await this.db.one('select key_id from forges where id=$1', [r.id]))?.key_id !== id) await this.unkey({ ...r, key_id: id })
  }
  private async unkey(r: Row) { if (r.key_id) await Promise.resolve().then(() => this.call(this.open(r), '/user/keys/' + encodeURIComponent(r.key_id!), { method: 'DELETE', time: LOOK })).catch(quiet) }
  /** Tries again for one host, and says why it does not work. */
  async key(user: string, id: string, publicKey: string) { await this.addKey(await this.row(user, id), publicKey) }
  /** The user has a new key. Where it cannot be added, the page says so. */
  async rekey(user: string, publicKey: string) { await Promise.all((await this.rows(user)).map((r) => within(TIME, this.addKey(r, publicKey), 'The host does not answer.').catch(quiet))) }

  // ---------- what is there ----------
  private rows(user: string) { return this.db.rows<Row>('select * from forges where owner=$1 order by created_at, id', [user]) }
  private async row(user: string, id: string) { return await this.db.one<Row>('select * from forges where owner=$1 and id=$2', [user, id]) ?? fail(404, 'This host is not connected.') }
  private open(r: Row): Host { try { return { url: r.url, kind: r.kind, near: r.near, token: unseal(this.cfg.SESSION_SECRET, r.sealed) } } catch { throw new ForgeError(0, SEALED) } }
  /** Each is asked whether it still works, as a token can end without a word to us. */
  async view(user: string, publicKey: string): Promise<ForgeView[]> {
    return Promise.all((await this.rows(user)).map(async (r) => {
      const problem = await within(LOOK, Promise.resolve().then(() => this.get(this.open(r), '/user', { time: LOOK })), `${nameOf(r.url)} does not answer at the moment.`).then(() => null, (e: unknown) => { if (e instanceof HTTPException) return e.message; throw e })
      return { id: r.id, kind: r.kind, url: r.url, login: r.login, ssh: r.ssh, keyed: !!publicKey && r.public_key === publicKey, endsAt: r.ends_at, problem }
    }))
  }
  private async page(h: Host, n: number, size: number) {
    const r = await this.get(h, h.kind === 'gitlab' ? `/projects?membership=true&archived=false&order_by=last_activity_at&per_page=${size}&page=${n}` : `/user/repos?limit=${size}&page=${n}`); if (!Array.isArray(r.data)) throw new ForgeError(0, `${nameOf(h.url)} did not answer as expected.`, 502)
    return { total: r.total, next: r.next, size: r.data.length, list: r.data.flatMap((x: any): GitHubRepo[] => {
      const gl = h.kind === 'gitlab', name = str(gl ? x?.path_with_namespace : x?.full_name), url = str(gl ? x?.ssh_url_to_repo : x?.ssh_url); if (!name || !url || x.archived) return []
      // GitLab leaves out the level where it comes from elsewhere. Then it is not said to be read-only.
      const levels = gl ? [x.permissions?.project_access?.access_level, x.permissions?.group_access?.access_level].filter((l) => typeof l === 'number') : []
      return [{ name, url, private: gl ? x.visibility !== 'public' : !!x.private, push: gl ? !levels.length || Math.max(...levels) >= 30 : x.permissions?.push !== false, updatedAt: Date.parse(gl ? x.last_activity_at : x.updated_at) || 0 }]
    }) }
  }
  private async all(h: Host): Promise<GitHubRepo[]> {
    // Hosts may give fewer on a page than asked for, so the first page tells how many.
    const first = await this.page(h, 1, h.kind === 'gitlab' ? 100 : 50), l = [...first.list], size = first.size; if (!size) return l
    const pages = first.total === null ? null : Math.ceil(Math.min(first.total, MOST) / size), get = (n: number) => this.page(h, n, h.kind === 'gitlab' ? 100 : 50)
    if (pages) for (let n = 2; n <= pages; n += AT_ONCE) for (const p of await Promise.all(Array.from({ length: Math.min(AT_ONCE, pages - n + 1) }, (_, i) => get(n + i)))) l.push(...p.list)
    else for (let n = 2, p = first; l.length < MOST && p.size === size; n++) { p = await get(n); l.push(...p.list) }
    return l
  }
  /** To choose from, the last changed first. */
  async list(user: string, id: string, search: string): Promise<GitHubRepo[]> {
    const r = await this.row(user, id), now = Date.now(); let had = this.kept.get(id)
    if (!had || had.until <= now) {
      for (const [k, v] of this.kept) if (v.until <= now) this.kept.delete(k)
      const e = had = { until: now + KEEP, value: Promise.resolve().then(() => this.all(this.open(r))) }; this.kept.set(id, e); e.value.catch(() => { if (this.kept.get(id) === e) this.kept.delete(id) })
    }
    const l = await had.value, q = search.toLowerCase(), ssh = l[0] && sshOf(l[0].url); if (ssh && ssh !== r.ssh) await this.db.rows('update forges set ssh=$2 where id=$1', [id, ssh])
    return l.filter((x) => x.name.toLowerCase().includes(q)).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 100)
  }
  private note(q: Q, user: string, action: string, target: string, detail: object | null) { return q.query('insert into audit(actor,action,target,detail) values ($1,$2,$3,$4)', [user, action, target, detail]) }
}
/** For what the page shows anyway, or what only the host can still do. */
function quiet(e: unknown) { if (!(e instanceof HTTPException)) throw e }
