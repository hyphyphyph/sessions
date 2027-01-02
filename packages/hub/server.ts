import { serve } from '@hono/node-server'
import { Hono, type Context } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { compress } from 'hono/compress'
import { HTTPException } from 'hono/http-exception'
import { WebSocketServer } from 'ws'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import { existsSync, readFileSync } from 'node:fs'
import { extname, join, normalize } from 'node:path'
import { createHash, randomInt } from 'node:crypto'
import { z } from 'zod'
import { BranchDelete, BranchName, ScheduleEdit, Effort, FolderPath, FromBrowser, FILE_TYPE, Id, imageType, isImage, Mode, LIMITS, Model, Permission, Place, ProjectName, Target, TreeName, WorktreeDelete } from '../protocol/index.ts'
import type { Config } from './config.ts'
import { Db } from './db.ts'
import { Auth, type Env } from './auth.ts'
import { glances } from './home.ts'
import { Service, type Client } from './service.ts'
import { toMarkdown } from './context.ts'
import { fail, limiter, sha, token } from './util.ts'

const Uuid = z.string().uuid(), Draft = { text: z.string().trim().max(LIMITS.prompt), actionId: Id, model: Model.nullish(), mode: Mode.default('default'), effort: Effort.nullish(), attachments: z.array(z.string().uuid()).max(LIMITS.images).default([]) }
const Message = z.object(Draft).refine((m) => m.text || m.attachments.length, 'a message is empty')
const MIME: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json', '.sh': 'text/plain; charset=utf-8', '.map': 'application/json' }
const ALPHABET = 'ABCDEFGHJKMNPQRSTVWXYZ23456789'

export async function startHub(cfg: Config) {
  const db = new Db(cfg.DATABASE_URL)
  await db.migrate(cfg.MIGRATIONS_DIR ?? join(import.meta.dirname, 'migrations'))
  const auth = new Auth(cfg, db), svc = new Service(cfg, db)
  auth.onAccessChange = (u) => svc.enforce(u)
  auth.onSessionEnd = (ids) => { for (const c of svc.clients) if (ids.includes(c.user.session)) { svc.send(c, { t: 'signed_out' }); c.ws.close(4401, 'signed out') } }
  await svc.boot()

  const app = new Hono<Env>()
  const body = async <T extends z.ZodTypeAny>(c: Context, s: T): Promise<z.infer<T>> => {
    const r = s.safeParse(await c.req.json().catch(() => null))
    return r.success ? r.data : fail(400, 'Invalid request: ' + r.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; ').slice(0, 300))
  }
  const uuid = (c: Context, k = 'id') => { const r = Uuid.safeParse(c.req.param(k)); return r.success ? r.data : fail(404, 'Not found.') }
  const ip = (c: Context) => (cfg.TRUST_PROXY && c.req.header('x-forwarded-for')?.split(',').at(-1)?.trim()) || (c.env as any)?.incoming?.socket?.remoteAddress || 'unknown'
  const loginLimit = limiter(30, 60_000), enrollLimit = limiter(10, 60_000), pollLimit = limiter(120, 60_000), codeLimit = limiter(20, 60_000)

  app.onError((e, c) => {
    if (e instanceof HTTPException) return c.json({ error: e.message }, e.status)
    console.error('request failed:', c.req.method, c.req.path, e.message)
    return c.json({ error: 'Something went wrong on the hub. Try again.' }, 500)
  })
  app.use(async (c, next) => {
    await next()
    c.header('x-content-type-options', 'nosniff'); c.header('referrer-policy', 'no-referrer'); c.header('x-frame-options', 'DENY')
    c.header('content-security-policy', `default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self' ${cfg.origin.replace(/^http/, 'ws')}; manifest-src 'self'; worker-src 'self'; base-uri 'none'; form-action 'self' ${cfg.GITHUB_URL}; frame-ancestors 'none'`)
    if (c.req.path.startsWith('/api') || c.req.path.startsWith('/auth')) c.header('cache-control', 'no-store')
  })
  // Not the downloads: machines compare those with a checksum.
  const packed = compress(); app.use((c, next) => c.req.path.startsWith('/download/') ? next() : packed(c, next))
  const small = bodyLimit({ maxSize: 1_000_000, onError: () => fail(413, 'That is too large to send.') }), attached = bodyLimit({ maxSize: LIMITS.attachBytes, onError: () => fail(413, 'Files can be up to 10 MB.') })
  app.use((c, next) => (c.req.path === '/api/attachments' ? attached : small)(c, next))

  app.get('/healthz', async (c) => { await db.one('select 1'); return c.text('ok') })
  app.get('/auth/login', (c) => loginLimit(ip(c)) ? auth.login(c) : fail(429, 'Too many attempts.'))
  app.get('/auth/callback', (c) => auth.callback(c))
  app.post('/auth/backchannel-logout', (c) => auth.backchannel(c))
  app.post('/auth/logout', auth.require, (c) => auth.logout(c))
  app.get('/auth/preview', async (c) => svc.previews.open(c, await auth.userFromHeader(c.req.header('cookie'))))
  app.get('/auth/preview/known', (c) => svc.previews.known(c))

  // Where GitHub sends people back to. Each of these checks by itself who is signed in, and ends at the settings.
  const who = (c: Context) => auth.userFromHeader(c.req.header('cookie'))
  app.get('/auth/github', async (c) => c.redirect(await svc.access.github.start(await who(c))))
  app.get('/auth/github/callback', async (c) => c.redirect(await svc.access.github.connected(await who(c), c.req.query())))
  app.get('/auth/github/app', async (c) => c.redirect(await svc.access.github.registered(await who(c), c.req.query())))
  app.get('/auth/github/installed', async (c) => c.redirect(svc.access.github.installed(await who(c))))

  // ----- enrollment, machine side: outbound HTTPS only -----
  app.post('/api/enroll', async (c) => {
    if (!enrollLimit(ip(c))) return fail(429, 'Too many enrollment attempts. Wait a minute.')
    const b = await body(c, z.object({ name: z.string().trim().min(1).max(64).regex(/^[\w.-]+$/), credentialHash: z.string().regex(/^[0-9a-f]{64}$/) }))
    const code = Array.from({ length: 8 }, () => ALPHABET[randomInt(ALPHABET.length)]).join(''), poll = token()
    const fingerprint = sha('fp:' + b.credentialHash).slice(0, 16).toUpperCase().match(/.{4}/g)!.join(' ')
    await db.rows('delete from enrollments where expires_at < now()')
    await db.rows(`insert into enrollments(code_hash,poll_hash,name,fingerprint,credential_hash,expires_at) values ($1,$2,$3,$4,$5, now() + interval '5 minutes')`, [sha(code), sha(poll), b.name, fingerprint, b.credentialHash])
    return c.json({ code: code.slice(0, 4) + ' ' + code.slice(4), poll, fingerprint, expiresIn: 300 })
  })
  app.post('/api/enroll/poll', async (c) => {
    if (!pollLimit(ip(c))) return fail(429, 'Slow down.')
    const b = await body(c, z.object({ poll: z.string().max(100) }))
    const e = await db.one('select machine_id from enrollments where poll_hash=$1 and expires_at > now()', [sha(b.poll)])
    if (!e) return fail(410, 'The enrollment code expired.')
    return c.json({ machineId: e.machine_id })
  })

  // ----- signed-in API -----
  const api = new Hono<Env>()
  api.use(auth.require)
  const admin = (c: Context<Env>) => c.get('user').isAdmin ? c.get('user') : fail(404, 'Not found.')
  api.get('/state', async (c) => {
    const u = c.get('user')
    return c.json({ me: { id: u.id, name: u.name ?? u.email ?? 'You', email: u.email, isAdmin: u.isAdmin, csrf: u.csrf, logins: await svc.chosenLogins(u.id) }, contact: cfg.ADMIN_CONTACT, threads: await svc.threads(u.id, (c.req.query('q') ?? '').slice(0, 200)), projects: await svc.projects(u.id), schedules: await svc.schedules(u.id), machines: await svc.machines(u) })
  })
  api.get('/home', async (c) => c.json({ glances: await glances(svc.db, await svc.threads(c.get('user').id)) }))
  api.put('/me/login', async (c) => { await svc.choseLogin(c.get('user').id, (await body(c, z.object({ profileId: Id }))).profileId); return c.json({ ok: true }) })
  api.post('/threads', async (c) => {
    const b = await body(c, z.object({ target: Target, permission: Permission.nullish(), projectId: Uuid.nullish(), worktree: z.object({ from: BranchName.nullable(), name: TreeName.optional() }).nullish() }).and(Message))
    return c.json({ id: await svc.create(c.get('user'), b.target, b, b.permission, b.projectId, undefined, b.worktree) })
  })
  // A folder of the machine, or a project for boxes. Addresses are checked by the service, which says plainly what is wrong with one.
  const Repos = z.array(z.string().max(1000)).max(200), Image = z.string().max(1000).nullable()
  api.post('/projects', async (c) => {
    const b = await body(c, z.object({ machineId: Uuid, checkoutId: Id.optional(), name: z.string().trim().min(1).max(100).optional(), repos: Repos.default([]), image: Image.optional() }).refine((b) => b.checkoutId || b.name, 'a project needs a name')), u = c.get('user')
    return c.json({ id: b.checkoutId ? await svc.addProject(u, b.machineId, b.checkoutId) : await svc.addBoxProject(u, { ...b, name: b.name! }) })
  })
  api.get('/projects/:id/key', async (c) => c.json(await svc.projectKey(c.get('user'), uuid(c))))
  api.post('/projects/:id/key', async (c) => c.json(await svc.ownKey(c.get('user'), uuid(c))))
  api.delete('/projects/:id/key', async (c) => { await svc.dropKey(c.get('user'), uuid(c)); return c.json({ ok: true }) })
  api.put('/projects/:id', async (c) => {
    await svc.editProject(c.get('user'), uuid(c), await body(c, z.object({ name: z.string().trim().min(1).max(100), machineId: Uuid, checkoutId: Id, profileId: Id.nullable(), model: Model.nullable(), permission: Permission.nullable(),
      worktree: z.boolean().optional(), setup: z.string().trim().max(4000).optional(), copy: z.string().trim().max(5000).refine((s) => s.split('\n').every((l) => l.trim().length <= 400), 'A path is too long.').optional(), parallel: z.number().int().min(1).max(20).optional(),
      place: Place.optional(), repos: Repos.optional(), image: Image.optional(), logins: z.array(Id).min(1, 'choose at least one login').max(50).nullable().optional() })))
    return c.json({ ok: true })
  })
  api.delete('/projects/:id', async (c) => { await svc.removeProject(c.get('user'), uuid(c)); return c.json({ ok: true }) })
  // ----- how boxes reach Git repositories -----
  const { access } = svc, { github } = access
  api.get('/git', async (c) => c.json(await access.view(c.get('user').id)))
  api.post('/git/key', async (c) => c.json({ publicKey: await access.newKey(c.get('user').id) }))
  api.get('/git/github/repos', async (c) => c.json({ repos: await github.list(c.get('user').id, (c.req.query('q') ?? '').trim().slice(0, 200)) }))
  api.delete('/git/github', async (c) => { await github.disconnect(c.get('user').id); return c.json({ ok: true }) })
  const Host = z.object({ url: z.string().trim().min(1, 'is missing').max(300), token: z.string().trim().min(1, 'is missing').max(2000) })
  api.post('/git/hosts', async (c) => c.json({ id: await access.connect(c.get('user'), await body(c, Host)) }))
  api.delete('/git/hosts/:id', async (c) => { await access.forges.disconnect(c.get('user').id, uuid(c)); return c.json({ ok: true }) })
  api.post('/git/hosts/:id/key', async (c) => { await access.addKey(c.get('user').id, uuid(c)); return c.json({ ok: true }) })
  api.get('/git/hosts/:id/repos', async (c) => c.json({ repos: await access.forges.list(c.get('user').id, uuid(c), (c.req.query('q') ?? '').trim().slice(0, 200)) }))
  api.post('/git/github/app', async (c) => c.json(await github.register(admin(c), (await body(c, z.object({ organization: z.string().trim().max(100).regex(/^([A-Za-z0-9][A-Za-z0-9-]*)?$/, 'is not the name of an organization').nullish() }))).organization || null)))
  api.delete('/git/github/app', async (c) => { await github.forgetApp(admin(c).id); return c.json({ ok: true }) })
  api.post('/schedules', async (c) => c.json({ id: await svc.saveSchedule(c.get('user'), null, await body(c, ScheduleEdit)) }))
  api.put('/schedules/:id', async (c) => c.json({ id: await svc.saveSchedule(c.get('user'), uuid(c), await body(c, ScheduleEdit)) }))
  api.post('/schedules/:id/run', async (c) => { await svc.runSchedule(c.get('user'), uuid(c)); return c.json({ ok: true }) })
  api.delete('/schedules/:id', async (c) => { await svc.removeSchedule(c.get('user'), uuid(c)); return c.json({ ok: true }) })
  // Asking the remote changes the clone, so listing is not a GET.
  api.get('/machines/:id/worktree', async (c) => c.json(await svc.lookWorktree(c.get('user'), uuid(c), Id.catch('-').parse(c.req.query('checkout')))))
  api.post('/machines/:id/worktrees', async (c) => c.json(await svc.worktrees(c.get('user'), uuid(c), (await body(c, z.object({ fetch: z.boolean() }))).fetch)))
  api.post('/machines/:id/worktrees/delete', async (c) => c.json(await svc.deleteWorktree(c.get('user'), uuid(c), await body(c, WorktreeDelete))))
  api.post('/machines/:id/worktrees/rename', async (c) => { const b = await body(c, z.object({ path: z.string().min(1).max(4096), name: TreeName })); await svc.renameWorktree(c.get('user'), uuid(c), b.path, b.name); return c.json({ ok: true }) })
  api.post('/projects/:id/branches', async (c) => c.json(await svc.branches(c.get('user'), uuid(c), (await body(c, z.object({ fetch: z.boolean() }))).fetch)))
  api.post('/projects/:id/branches/delete', async (c) => c.json(await svc.deleteBranch(c.get('user'), uuid(c), await body(c, BranchDelete))))
  api.patch('/threads/:id', async (c) => {
    const b = await body(c, z.object({ title: z.string().trim().min(1).max(120).optional(), pinned: z.boolean().optional(), archived: z.boolean().optional() }))
    const t = await svc.thread(c.get('user').id, uuid(c))
    await db.rows('update threads set title=coalesce($2,title), pinned=coalesce($3,pinned), archived=coalesce($4,archived) where id=$1', [t.id, b.title ?? null, b.pinned ?? null, b.archived ?? null])
    // Sub-sessions go along with their parent.
    if (b.archived !== undefined) await db.rows('update threads set archived=$2 where id in (select thread_id from subs where parent_id=$1)', [t.id, b.archived])
    svc.poke(t.owner)
    return c.json({ ok: true })
  })
  api.delete('/threads/:id', async (c) => { const repos = await svc.remove(c.get('user'), uuid(c), c.req.query('force') === '1'); return repos ? c.json({ error: 'The box of this session has work that is nowhere else. It is lost if you delete the session.', repos }, 409) : c.json({ ok: true }) })
  api.post('/threads/:id/box/stop', async (c) => { await svc.stopBox(c.get('user'), uuid(c)); return c.json({ ok: true }) })
  api.get('/threads/:id/events', async (c) => {
    const t = await svc.thread(c.get('user').id, uuid(c))
    const before = Number(c.req.query('before'))
    if (Number.isSafeInteger(before) && before > 0 && before < 2 ** 31) return c.json(await svc.earlier(t.id, before))
    return c.json({ events: await svc.events(t.id, Number(c.req.query('after')) || 0, 1000) })
  })
  api.post('/threads/:id/messages', async (c) => {
    const b = await body(c, Message)
    await svc.message(c.get('user'), uuid(c), b)
    return c.json({ ok: true })
  })
  api.put('/threads/:id/permission', async (c) => { await svc.setPermission(c.get('user'), uuid(c), (await body(c, z.object({ permission: Permission }))).permission); return c.json({ ok: true }) })
  api.put('/threads/:id/queue', async (c) => { await svc.queue(c.get('user'), uuid(c), await body(c, Message)); return c.json({ ok: true }) })
  api.delete('/threads/:id/queue/:action', async (c) => { await svc.unqueue(c.get('user'), uuid(c), c.req.param('action')); return c.json({ ok: true }) })
  api.post('/threads/:id/queue/send', async (c) => { await svc.sendQueued(c.get('user'), uuid(c)); return c.json({ ok: true }) })
  api.post('/attachments', async (c) => {
    const u = c.get('user'), data = Buffer.from(await c.req.arrayBuffer()), mime = imageType(data) ?? FILE_TYPE
    if (mime !== FILE_TYPE && data.length > LIMITS.imageBytes) return fail(413, 'Images can be up to 4 MB.')
    if ((await db.one('select count(*)::int as n from attachments where owner=$1 and thread_id is null', [u.id])).n >= 40) return fail(429, 'Too many unsent files. Send or remove some first.')
    const name = [...(c.req.query('name') ?? '').replace(/[^\p{L}\p{M}\p{N}_. -]/gu, '_')].slice(0, 120).join('') || (mime === FILE_TYPE ? 'file' : 'image')
    return c.json(await db.one('insert into attachments(owner,name,mime,size,data) values ($1,$2,$3,$4,$5) returning id, name, mime, size', [u.id, name, mime, data.length, data]))
  })
  api.get('/attachments/:id', async (c) => {
    const u = c.get('user'), a = await db.one('select * from attachments where id=$1 and owner=$2', [uuid(c), u.id])
    if (!a) return fail(404, 'Not found.')
    if (a.thread_id) await svc.thread(u.id, a.thread_id)
    c.header('content-type', a.mime)
    if (!isImage(a)) c.header('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(a.name)}`) // never opened as a page of this site
    return c.body(a.data)
  })
  api.delete('/attachments/:id', async (c) => { await db.rows('delete from attachments where id=$1 and owner=$2 and thread_id is null', [uuid(c), c.get('user').id]); return c.json({ ok: true }) })
  api.get('/machines/:id/files', async (c) => { const ck = Id.safeParse(c.req.query('checkout')); return ck.success ? c.json(await svc.files(c.get('user'), uuid(c), ck.data, (c.req.query('q') ?? '').slice(0, 200))) : fail(400, 'Invalid checkout.') })
  api.post('/threads/:id/stop', async (c) => c.json(await svc.stop(c.get('user'), uuid(c))))
  api.post('/threads/:id/subs/stop', async (c) => c.json(await svc.subs.stop(c.get('user'), uuid(c), (await body(c, z.object({ id: Uuid.nullish() }))).id ?? null)))
  api.post('/threads/:id/subs/collect', async (c) => { await svc.subs.collect(c.get('user'), uuid(c)); return c.json({ ok: true }) })
  api.get('/threads/:id/diff', async (c) => c.json(await svc.diff(c.get('user'), uuid(c), c.req.query('tree'))))
  api.get('/threads/:id/export', async (c) => {
    const t = await svc.thread(c.get('user').id, uuid(c))
    c.header('content-disposition', `attachment; filename="session-${t.id.slice(0, 8)}.md"`); c.header('content-type', 'text/markdown; charset=utf-8')
    return c.body(toMarkdown(t.title, await svc.events(t.id)))
  })
  api.post('/approvals/:id', async (c) => {
    const b = await body(c, z.object({ decision: z.enum(['allow', 'deny']), message: z.string().trim().max(4000).nullish(), answers: z.record(z.string().max(2000), z.string().max(4000)).nullish() })), id = Id.safeParse(c.req.param('id'))
    if (!id.success) return fail(404, 'Not found.')
    await svc.decide(c.get('user'), id.data, b.decision, { message: b.message, answers: b.answers })
    return c.json({ ok: true })
  })
  api.post('/threads/:id/handoffs', async (c) => c.json(await svc.prepareHandoff(c.get('user'), uuid(c), await body(c, z.object({ machineId: Uuid, profileId: Id, model: Model.nullish() })))))
  api.post('/handoffs/:id/commit', async (c) => {
    const b = await body(c, z.object({ ...Draft, confirm: z.literal(true), context: z.string().max(LIMITS.context), untracked: z.array(z.string().max(4096)).max(LIMITS.files) }))
    await svc.commitHandoff(c.get('user'), uuid(c), b)
    return c.json({ ok: true })
  })
  api.post('/handoffs/:id/cancel', async (c) => { await svc.cancelHandoff(c.get('user'), uuid(c)); return c.json({ ok: true }) })
  api.post('/machines/:id/update', async (c) => {
    const id = uuid(c), m = (await svc.machines(c.get('user'))).find((x) => x.id === id)
    if (!m) return fail(404, 'Not found.')
    if (!m.online || !m.inventory?.selfUpdate) return fail(409, m.online ? 'This machine has to be updated from its own terminal.' : `${m.name} is offline.`)
    await svc.remote(svc.links.call(id, 'daemon.update', {}))
    return c.json({ ok: true })
  })
  api.post('/machines/:id/projects/scan', async (c) => { await svc.scanProjects(c.get('user'), uuid(c)); return c.json({ ok: true }) })
  api.post('/machines/:id/projects', async (c) => c.json(await svc.createProject(c.get('user'), uuid(c), await body(c, z.object({ name: ProjectName, in: FolderPath.default('') })))))
  api.post('/machines/:id/folders', async (c) => { await svc.createFolder(c.get('user'), uuid(c), await body(c, z.object({ name: ProjectName, in: FolderPath.default('') }))); return c.json({ ok: true }) })
  api.get('/machines/:id/folders', async (c) => { const p = FolderPath.safeParse(c.req.query('path') ?? ''); return p.success ? c.json(await svc.folders(c.get('user'), uuid(c), p.data)) : fail(400, 'Invalid folder.') })
  api.post('/machines/:id/check', async (c) => {
    const u = c.get('user'), id = uuid(c)
    if (!u.isAdmin && !(await svc.canUse(u.id, id))) return fail(404, 'Not found.')
    return c.json(await svc.remote(svc.links.call(id, 'profiles.check', {}, 60_000)))
  })

  // ----- administration -----
  const code = z.object({ code: z.string().transform((s) => s.replace(/[\s-]/g, '').toUpperCase()).pipe(z.string().length(8)) })
  api.post('/enrollments/lookup', async (c) => {
    const u = admin(c), b = await body(c, code)
    if (!codeLimit(u.id)) return fail(429, 'Too many attempts. Wait a minute.')
    const e = await db.one('select name, fingerprint, expires_at from enrollments where code_hash=$1 and machine_id is null and expires_at > now()', [sha(b.code)])
    return e ? c.json({ name: e.name, fingerprint: e.fingerprint, expiresAt: e.expires_at }) : fail(404, 'That code is wrong, used or expired. Run the enroll command again.')
  })
  api.post('/enrollments/approve', async (c) => {
    const u = admin(c), b = await body(c, code.extend({ fingerprint: z.string().max(40) }))
    if (!codeLimit(u.id)) return fail(429, 'Too many attempts. Wait a minute.')
    const id = await db.tx(async (q) => {
      const e = await db.one('select * from enrollments where code_hash=$1 and fingerprint=$2 and machine_id is null and expires_at > now() for update', [sha(b.code), b.fingerprint], q)
      if (!e) return fail(410, 'That code is wrong, used or expired. Run the enroll command again.')
      const m = (await db.one('insert into machines(name,fingerprint,credential_hash) values ($1,$2,$3) returning id', [e.name, e.fingerprint, e.credential_hash], q))!
      await q.query('update enrollments set machine_id=$2, approved_by=$3 where code_hash=$1', [sha(b.code), m.id, u.id])
      await q.query('insert into direct_grants values ($1,$2)', [u.id, m.id])
      await svc.audit(u.id, 'machine.enroll', m.id, { name: e.name, fingerprint: e.fingerprint }, q)
      return m.id
    })
    svc.poke(u.id)
    return c.json({ id })
  })
  api.get('/machines/:id/access', async (c) => {
    admin(c); const id = uuid(c)
    return c.json({
      users: await db.rows(`select u.id, coalesce(u.name,u.email,u.subject) as name, u.email, u.is_admin as "isAdmin", exists(select 1 from direct_access d where d.user_id=u.id and d.machine_id=$1) as direct, exists(select 1 from direct_grants d where d.user_id=u.id and d.machine_id=$1) as granted,
        exists(select 1 from machine_access a where a.user_id=u.id and a.machine_id=$1) as effective from users u order by 2`, [id]),
      groups: (await db.rows('select group_name from group_grants where machine_id=$1 order by 1', [id])).map((r) => r.group_name),
    })
  })
  api.post('/machines/:id/access', async (c) => {
    const u = admin(c), id = uuid(c), b = await body(c, z.union([z.object({ userId: Uuid, allow: z.boolean().optional(), /** Running directly on the machine, which access alone does not include. */ direct: z.boolean().optional() }).refine((b) => b.allow !== undefined || b.direct !== undefined), z.object({ group: z.string().trim().min(1).max(200), allow: z.boolean() })]))
    if (!(await db.one('select 1 from machines where id=$1 and revoked_at is null', [id]))) return fail(404, 'Unknown machine.')
    if ('userId' in b) {
      const who = await db.one('select is_admin from users where id=$1', [b.userId]); if (!who) return fail(404, 'Unknown person.')
      await db.tx(async (q) => {
        if (b.allow !== undefined) {
          await q.query(b.allow ? 'insert into direct_grants values ($1,$2) on conflict do nothing' : 'delete from direct_grants where user_id=$1 and machine_id=$2', [b.userId, id])
          await svc.audit(u.id, b.allow ? 'access.grant' : 'access.revoke', id, { user: b.userId }, q)
        }
        if (b.direct === undefined) return
        if (who.is_admin) return fail(409, 'Administrators with access can always work directly on a machine.')
        if (b.direct && !(await svc.canUse(b.userId, id, q))) return fail(409, 'Give this person access to the machine first.')
        await q.query(b.direct ? 'insert into direct_runs values ($1,$2) on conflict do nothing' : 'delete from direct_runs where user_id=$1 and machine_id=$2', [b.userId, id])
        await svc.audit(u.id, b.direct ? 'direct.grant' : 'direct.revoke', id, { user: b.userId }, q)
      })
    } else {
      await db.rows(b.allow ? 'insert into group_grants values ($1,$2) on conflict do nothing' : 'delete from group_grants where group_name=$1 and machine_id=$2', [b.group, id])
      await svc.audit(u.id, b.allow ? 'access.grant' : 'access.revoke', id, { group: b.group })
    }
    if ('userId' in b) await svc.enforce(b.userId)
    else { await svc.enforce(); for (const cl of svc.clients) svc.send(cl, { t: 'state' }) }
    return c.json({ ok: true })
  })
  api.delete('/machines/:id', async (c) => { await svc.disconnectMachine(admin(c), uuid(c)); return c.json({ ok: true }) })
  api.get('/audit', async (c) => { admin(c); return c.json(await db.rows('select a.at, coalesce(u.name,u.subject) as actor, a.action, a.target, a.detail from audit a left join users u on u.id=a.actor order by a.id desc limit 200')) })
  app.route('/api', api)
  app.all('/api/*', () => fail(404, 'Not found.'))

  // ----- static files -----
  const file = (root: string | undefined, path: string) => {
    if (!root) return
    const p = join(root, normalize('/' + path))
    return existsSync(p) && extname(p) ? { data: readFileSync(p), type: MIME[extname(p)] ?? 'application/octet-stream' } : undefined
  }
  const client = file(cfg.DOWNLOAD_DIR, 'sessions.mjs')
  svc.links.build = client && createHash('sha256').update(client.data).digest('hex')
  app.get('/download/:name', (c) => {
    const f = file(cfg.DOWNLOAD_DIR, c.req.param('name'))
    if (!f) return fail(404, 'Not found.')
    c.header('content-type', f.type)
    return c.body(c.req.param('name') === 'install.sh' ? f.data.toString().replaceAll('__HUB__', cfg.origin) : f.data)
  })
  app.get('*', (c) => {
    const f = file(cfg.WEB_DIR, c.req.path) ?? (extname(c.req.path) ? undefined : file(cfg.WEB_DIR, 'index.html'))
    if (!f) return c.text('Not found', 404)
    c.header('content-type', f.type); c.header('cache-control', c.req.path.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache')
    return c.body(f.data)
  })

  // ----- sockets -----
  const wsDaemon = new WebSocketServer({ noServer: true, maxPayload: LIMITS.frame }), wsBrowser = new WebSocketServer({ noServer: true, maxPayload: 64_000, perMessageDeflate: { threshold: 1024, zlibDeflateOptions: { level: 3 } } })
  /** Previews have hosts of their own, and never reach the app. */
  const split = (o: object, app: (q: IncomingMessage, s: any) => void) => createServer({ ...o, requestTimeout: 0, headersTimeout: 60_000 }, (q, s) => {
    if (svc.previews.request(q, s) || svc.moves.request(q, s)) return
    const t = setTimeout(() => { if (!q.complete) q.destroy() }, 300_000); s.on('close', () => clearTimeout(t)); app(q, s) // what Node does by itself, but a box may take longer
  })
  const server = await new Promise<Server>((ok) => { const s = serve({ fetch: app.fetch, port: cfg.PORT, hostname: cfg.HOST, createServer: split as typeof createServer }, () => ok(s)) as Server })
  server.on('upgrade', async (req: IncomingMessage, socket, head) => {
    const deny = (s: string) => socket.end(`HTTP/1.1 ${s}\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`)
    socket.on('error', () => {})
    if (svc.previews.upgrade(req, socket, head)) return
    try {
      const path = new URL(req.url ?? '/', 'http://x').pathname
      if (path === '/api/daemon') {
        const [id, secret] = (req.headers.authorization?.match(/^Bearer (.+)$/)?.[1] ?? '').split('.')
        const m = id && secret && Uuid.safeParse(id).success && await db.one('select id, revoked_at from machines where id=$1 and credential_hash=$2', [id, sha(secret)])
        if (!m) return deny('401 Unauthorized')
        wsDaemon.handleUpgrade(req, socket, head, (ws) => m.revoked_at ? ws.close(4401, 'machine disconnected by administrator') : svc.links.attach(m.id, ws))
      } else if (path === '/api/live') {
        if (req.headers.origin !== cfg.origin) return deny('403 Forbidden')
        const user = await auth.userFromHeader(req.headers.cookie)
        if (!user) return deny('401 Unauthorized')
        wsBrowser.handleUpgrade(req, socket, head, (ws) => {
          const cl: Client = { ws, user, subs: new Map() }
          svc.clients.add(cl)
          let alive = true
          const t = setInterval(() => { if (!alive) return ws.terminate(); alive = false; ws.ping() }, 20_000)
          ws.on('pong', () => { alive = true }); ws.on('error', () => {})
          ws.on('close', () => { clearInterval(t); svc.clients.delete(cl); svc.leaveTerminals(cl) })
          ws.on('message', (raw) => {
            let m
            try { m = FromBrowser.parse(JSON.parse(raw.toString())) } catch { return ws.close(4400, 'invalid') }
            if ('machineId' in m) return void svc.terminal(cl, m).catch((e) => { console.error('terminal:', e.message); ws.close(1011) })
            if (!Uuid.safeParse(m.threadId).success) return svc.send(cl, { t: 'removed', threadId: m.threadId })
            if (m.t === 'unsubscribe') cl.subs.delete(m.threadId)
            else if (cl.subs.size < 20) svc.subscribe(cl, m.threadId, m.after, m.recent).catch((e) => { console.error('subscribe:', e.message); ws.close(1011) })
          })
          svc.send(cl, { t: 'state' })
        })
      } else deny('404 Not Found')
    } catch (e: any) { console.error('upgrade:', e.message); deny('500 Internal Server Error') }
  })

  let busy = false
  const sweep = setInterval(async () => {
    if (busy) return
    busy = true
    try { await auth.reconcile(); await svc.enforce(); await svc.drainAll(); await svc.restarts.go(); await svc.subs.sweep(); await svc.runSchedules(); await db.rows(`delete from attachments where thread_id is null and created_at < now() - interval '1 day'`) } catch (e: any) { console.error('sweep:', e.message) } finally { busy = false }
  }, cfg.SWEEP_SECONDS * 1000)
  console.log(`JibJarb hub on ${cfg.HOST}:${cfg.PORT} for ${cfg.origin}`)
  return {
    db, svc,
    async close() {
      clearInterval(sweep); svc.links.close()
      for (const c of svc.clients) c.ws.terminate()
      server.closeAllConnections(); await new Promise((r) => server.close(r))
      await new Promise((r) => setTimeout(r, 50)); await db.pool.end()
    },
  }
}
