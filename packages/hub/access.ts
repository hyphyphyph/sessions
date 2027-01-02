import { createHash, generateKeyPairSync } from 'node:crypto'
import { inBox, type Access, type GitView } from '../protocol/index.ts'
import type { Config } from './config.ts'
import type { Db, Q } from './db.ts'
import { Forges } from './forges.ts'
import { GitHub } from './github.ts'
import { fail, seal, unseal } from './util.ts'

type KeyRow = { public_key: string; sealed: string }
const UNREADABLE = 'The SSH key can no longer be read, because SESSION_SECRET of the hub was changed.'

/** What the boxes of a user may use for Git: SSH keys, for any host, and what a host gives beyond that. All that is special to one is in a file of its own, such as github.ts. See docs/access.md. */
export class GitAccess {
  github: GitHub; forges: Forges
  constructor(private cfg: Config, private db: Db) { this.github = new GitHub(cfg, db); this.forges = new Forges(cfg, db) }

  /** For a turn that runs in a box on this machine. Returns an `Access` as JSON. */
  async ask(machineId: string, runId: string): Promise<string> {
    const look = () => this.db.one(`select r.owner, s.checkout_id, p.id as project, p.repos from runs r join threads t on t.id=r.thread_id and t.generation=r.generation join segments s on s.id=r.segment_id left join projects p on p.id=t.parent and p.owner=r.owner
      where r.id=$1 and r.machine_id=$2 and r.status in ('dispatching','running','unknown') and not r.cancel_requested
      and not exists (select 1 from thread_machines tm where tm.thread_id=t.id and not exists (select 1 from machine_access a where a.user_id=r.owner and a.machine_id=tm.machine_id))`, [runId, machineId])
    const r = await look(); if (!r) return fail(409, 'This turn is over.')
    if (inBox(r.checkout_id) === null) return fail(409, 'Only sessions in boxes get access from the hub. This one uses what the machine has.')
    const notes: string[] = [], own = r.project && await this.key(r.owner, r.project), key = this.read(own || await this.mine(r.owner))
    // If the key of the project cannot be read, the one of the user is no substitute: it may reach more than the project should.
    if (!key) notes.push(`${UNREADABLE} Make a new one in the ${own ? 'settings of the project' : 'Git settings'}.`)
    // Any other host needs only the key. What goes wrong at a host is in its notes, and never keeps a turn from starting.
    const g = r.project ? await this.github.forTurn(r.owner, r.repos) : { github: [], notes: [] }
    if (!(await look())) return fail(409, 'This turn is over.') // it can be stopped while a host is answering
    return JSON.stringify({ keys: key ? [{ name: 'jibjarb', key }] : [], github: g.github, host: new URL(this.cfg.GITHUB_URL).host, notes: [...notes, ...g.notes].slice(0, 30).map((n) => n.slice(0, 500)) } satisfies Access)
  }

  /** An empty key: it can no longer be read, and a new one has to be made. */
  async view(user: string): Promise<GitView> { const publicKey = await this.usable(user), [github, hosts] = await Promise.all([this.github.view(user), this.forges.view(user, publicKey)]); return { publicKey, github, hosts } }
  private async usable(user: string) { const k = await this.mine(user); return this.read(k) ? k.public_key : '' }
  /** An account at GitLab, Forgejo or Gitea, which then gets the key of the user. */
  async connect(user: { id: string; isAdmin: boolean }, entered: { url: string; token: string }) { return this.forges.connect(user, entered, await this.usable(user.id)) }
  async addKey(user: string, host: string) { await this.forges.key(user, host, await this.usable(user) || fail(409, UNREADABLE + ' Make a new one.')) }
  /** The key the boxes of a project use. */
  async projectKey(user: string, project: string) {
    const own = await this.key(user, project), k = own ?? await this.mine(user)
    return this.read(k) ? { publicKey: k.public_key, own: !!own } : fail(409, UNREADABLE + ' Make a new one.')
  }
  /** Made when it is first needed, so there is nothing to set up. */
  private async mine(user: string): Promise<KeyRow> { return await this.key(user, null) ?? await this.make(user, null, false) ?? (await this.key(user, null))! }
  /** A new one in place of the old, for the user or for a project. Returns the public half. */
  async newKey(user: string, project: string | null = null) { const k = (await this.make(user, project, true))!.public_key; if (!project) await this.forges.rekey(user, k); return k }
  async dropKey(user: string, project: string) { await this.db.tx(async (q) => { if (await this.db.one('delete from ssh_keys where owner=$1 and project_id=$2 returning id', [user, project], q)) await this.note(q, user, 'project.key_removed', project, null) }) }

  private read(k: KeyRow) { try { return unseal(this.cfg.SESSION_SECRET, k.sealed) } catch { return null } }
  private key(user: string, project: string | null) { return this.db.one<KeyRow>('select public_key, sealed from ssh_keys where owner=$1 and project_id is not distinct from $2', [user, project]) }
  /** The database decides which one counts when two are made at once. Undefined: there is one already, and it was not to be replaced. */
  private make(user: string, project: string | null, replace: boolean): Promise<KeyRow | undefined> {
    const k = generateKeyPairSync('ed25519'), part = (b: Buffer) => { const n = Buffer.alloc(4); n.writeUInt32BE(b.length); return Buffer.concat([n, b]) }
    const blob = Buffer.concat([part(Buffer.from('ssh-ed25519')), part(Buffer.from(k.publicKey.export({ format: 'jwk' }).x!, 'base64url'))]), sealed = seal(this.cfg.SESSION_SECRET, k.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'))
    return this.db.tx(async (q) => {
      const r = await this.db.one(`insert into ssh_keys(owner,project_id,public_key,sealed) values ($1,$2,$3,$4) on conflict ${project ? '(project_id) where project_id is not null' : '(owner) where project_id is null'} do ${replace ? 'update set public_key=excluded.public_key, sealed=excluded.sealed, created_at=now()' : 'nothing'} returning public_key, sealed, xmax=0 as fresh`, [user, project, `ssh-ed25519 ${blob.toString('base64')} jibjarb`, sealed], q)
      if (r) await this.note(q, user, `${project ? 'project' : 'git'}.key_${r.fresh ? 'made' : 'changed'}`, project ?? user, { fingerprint: 'SHA256:' + createHash('sha256').update(blob).digest('base64').replace(/=+$/, '') })
      return r as KeyRow | undefined
    })
  }
  private note(q: Q, user: string, action: string, target: string, detail: object | null) { return q.query('insert into audit(actor,action,target,detail) values ($1,$2,$3,$4)', [user, action, target, detail]) }
}
