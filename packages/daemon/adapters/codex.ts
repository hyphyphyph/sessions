import { spawn, type ChildProcess } from 'node:child_process'
import { lstatSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import type { Readable, Writable } from 'node:stream'
import { LIMITS, type FileDiff, type Limits } from '../../protocol/index.ts'
import { exec, profileEnv } from '../env.ts'
import { bound, clean } from '../redact.ts'
import { VERSION, type LocalProfile } from '../config.ts'
import { accountKey, limitsFromCodex } from './limits.ts'
import { fromCodex } from './models.ts'
import type { Adapter, Outcome, RunContext, Running } from './types.ts'

type Msg = { id?: number | string; method?: string; params?: any; result?: any; error?: { message: string } }
/** Minimal JSON-lines client for `codex app-server` (JSON-RPC without the version member). Checked against the 0.180.0 generated schema. */
class Rpc {
  private n = 0; private wait = new Map<number, { ok: (v: any) => void; no: (e: Error) => void }>()
  child; exited: Promise<void>
  constructor(command: string, env: Record<string, string>, cwd: string, private on: (m: Msg) => void, config: string[] = [], box?: RunContext['box']) {
    const args = ['app-server', ...config.flatMap((x) => ['-c', x])], o = { cwd, env, stdio: ['pipe', 'pipe', 'ignore'] as ['pipe', 'pipe', 'ignore'] }
    this.child = (box ? box.spawn(command, args, o) : spawn(command, args, o)) as ChildProcess & { stdin: Writable; stdout: Readable }
    this.child.stdin.on('error', () => {})
    this.exited = new Promise((r) => { const f = () => { for (const w of this.wait.values()) w.no(new Error('Codex exited unexpectedly.')); this.wait.clear(); r() }; this.child.on('close', f); this.child.on('error', f) })
    createInterface({ input: this.child.stdout }).on('line', (l) => {
      let m: Msg; try { m = JSON.parse(l) } catch { return }
      if (m.method) return this.on(m)
      const w = this.wait.get(m.id as number); if (!w) return
      this.wait.delete(m.id as number); m.error ? w.no(new Error(m.error.message)) : w.ok(m.result)
    })
  }
  send(m: Msg) { this.child.stdin.write(JSON.stringify(m) + '\n') }
  call(method: string, params: any): Promise<any> { const id = this.n++; return new Promise((ok, no) => { this.wait.set(id, { ok, no }); this.send({ id, method, params }) }) }
  async init() { await this.call('initialize', { clientInfo: { name: 'sessions', title: 'JibJarb', version: VERSION }, capabilities: null }); this.send({ method: 'initialized' }) }
  close() { this.child.stdin.end(); setTimeout(() => this.child.kill('SIGTERM'), 500).unref() }
}
const account = async (r: Rpc, p: LocalProfile) => {
  const { account: a, requiresOpenaiAuth } = await r.call('account/read', { refreshToken: false })
  // A custom model provider needs no OpenAI account, but it is never acceptable for a subscription login.
  if (!a) return p.auth === 'api-key' && !requiresOpenaiAuth ? 'ok' : 'signed_out'
  return p.auth === 'subscription' && a.type !== 'chatgpt' ? 'wrong_auth' : 'ok'
}
const timeout = <T>(p: Promise<T>, ms: number) => { let t: NodeJS.Timeout; return Promise.race([p, new Promise<never>((_, no) => { t = setTimeout(() => no(new Error('Codex did not answer.')), ms) })]).finally(() => clearTimeout(t)) }
const files = (ch: any[], cwd: string): FileDiff[] => ch.slice(0, LIMITS.files).map((c) => {
  const body = c.kind.type === 'update' ? c.diff : `@@ @@\n` + String(c.diff).replace(/\n$/, '').split('\n').map((l) => (c.kind.type === 'add' ? '+' : '-') + l).join('\n')
  return { path: String(c.path).replace(cwd + '/', ''), diff: bound(clean(body), LIMITS.output), additions: (body.match(/^\+(?!\+\+ )/gm) ?? []).length, deletions: (body.match(/^-(?!-- )/gm) ?? []).length }
})

/** True when every path is an ordinary project file: inside the checkout, also after symlinks, and not repository or agent configuration. In the home directory nothing hidden counts, because shells, SSH and others act on those files. */
export function inProject(cwd: string, paths: string[], home = false) {
  return paths.length > 0 && paths.every((p) => {
    const full = resolve(cwd, p); let dir = full
    // lstat, so a dangling symlink counts as existing and is then refused by realpath.
    while (!lstatSync(dir, { throwIfNoEntry: false }) && dir !== dirname(dir)) dir = dirname(dir)
    let real; try { real = join(realpathSync(dir), relative(dir, full)) } catch { return false }
    return [full, real].every((x) => { const r = relative(cwd, x), parts = r.split('/'); return r !== '' && parts[0] !== '..' && !parts.some((y) => (home && y.startsWith('.')) || ['.git', '.codex', '.agents', '.claude'].includes(y.toLowerCase())) })
  })
}

/** The last known limits of each login, for when it does not answer. */
const lastLimits = new Map<string, Limits>()

export const codex: Adapter = {
  async check(p) {
    const env = profileEnv(p), v = await exec(p.command, ['--version'], env)
    if (v.code) return { status: 'missing_cli', fix: 'Install the Codex CLI on this machine, then check again.', models: [], efforts: [] }
    const version = v.out.trim().split(' ').at(-1), r = new Rpc(p.command, env, '/', () => {})
    try {
      await timeout(r.init(), 15_000)
      const a = await timeout(account(r, p), 15_000)
      if (a !== 'ok') return { status: a === 'signed_out' ? 'signed_out' : 'error', version, fix: `${a === 'signed_out' ? '' : 'This login is not a ChatGPT subscription. '}Run: jibjarb login ${p.id}`, models: [], efforts: [] }
      const rows: any[] = []; let cursor: string | null = null
      try { for (let n = 0; n < 5 && (!n || cursor); n++) { const page: any = await timeout(r.call('model/list', cursor ? { cursor } : {}), 15_000); rows.push(...page.data ?? []); cursor = page.nextCursor ?? null } } catch { /* what arrived so far is still right */ }
      const own: any = await timeout(r.call('config/read', {}), 5_000).catch(() => null) // unknown to older versions
      const [used, who]: any[] = await Promise.all([timeout(r.call('account/rateLimits/read', {}), 10_000).catch(() => null), timeout(r.call('account/read', { refreshToken: false }), 5_000).catch(() => null)])
      const key = accountKey(who?.account?.email, who?.account?.planType), old = lastLimits.get(p.id), limits = limitsFromCodex(used, key) ?? (old?.account === key ? old : undefined) ?? (p.auth === 'api-key' ? { at: Date.now(), windows: [], unlimited: true } : undefined)
      if (limits) lastLimits.set(p.id, limits)
      return { status: 'ready', version, ...fromCodex(rows, own?.config?.model), limits }
    } catch (e: any) { return { status: 'error', version, fix: clean(e.message).slice(0, 300), models: [], efforts: [] } } finally { r.close() }
  },
  start(c: RunContext): Running {
    let thread = c.nativeId ?? '', turn = '', cancelled = false, finish: (o: Outcome) => void = () => {}
    const ended = new Promise<Outcome>((r) => { finish = r }), streamed = new Set<string>(), usage: NonNullable<Outcome['usage']> = {}, unread = new Set<string>(), changes = new Map<string, any[]>()
    // The daemon asks the user by itself, and an answer can take a while. JSON strings are valid TOML.
    const own = c.tools ? [`command=${JSON.stringify(c.tools.command)}`, `args=${JSON.stringify(c.tools.args)}`, 'default_tools_approval_mode="approve"', 'tool_timeout_sec=3600'].map((x) => 'mcp_servers.sessions.' + x) : []
    // Otherwise Codex notes this in its settings, which a box cannot change.
    if (c.box) own.push(`projects.${JSON.stringify(c.cwd)}.trust_level="trusted"`)
    const rpc = new Rpc(c.profile.command, c.env, c.cwd, (m) => void handle(m).catch((e) => finish({ status: 'failed', error: clean(e.message), nativeId: thread })), own, c.box)
    const interrupt = () => { if (turn) rpc.call('turn/interrupt', { threadId: thread, turnId: turn }).catch(() => {}); setTimeout(() => finish({ status: 'cancelled', nativeId: thread }), 4000).unref() }
    async function handle({ id, method, params: p }: Msg) {
      if (id !== undefined) { // server asks us something; anything not understood is refused
        if (method === 'item/commandExecution/requestApproval') {
          const net = p.networkApprovalContext ? `Network access: ${JSON.stringify(p.networkApprovalContext)}` : ''
          const d = await c.ask({ tool: 'Command', command: clean(p.command ?? net) || 'Command details were not provided', cwd: p.cwd ?? undefined, reason: [p.reason && clean(p.reason), p.command && net].filter(Boolean).join(' ') || undefined, item: p.itemId, auto: true })
          return rpc.send({ id, result: { decision: d.decision === 'allow' ? 'accept' : 'decline' } })
        }
        if (method === 'item/fileChange/requestApproval') {
          const list = changes.get(p.itemId) ?? [], text = files(list, c.cwd).map((f) => `${f.path}\n${f.diff}`).join('\n\n')
          const d = await c.ask({ tool: 'File change', command: text || 'File details were not provided', reason: [p.reason && clean(p.reason), p.grantRoot && `Requests write access under ${p.grantRoot}`].filter(Boolean).join(' ') || undefined, item: p.itemId, auto: true, edit: !p.grantRoot && inProject(c.box?.home ?? c.cwd, list.flatMap((x) => [x.path, x.kind?.move_path ?? []].flat()).map((x) => c.box?.hostPath(x) ?? x), c.home) })
          return rpc.send({ id, result: { decision: d.decision === 'allow' ? 'accept' : 'decline' } })
        }
        c.emit({ type: 'notice', level: 'warn', code: 'unsupported', message: `Codex requested "${method}", which JibJarb does not support. It was refused.` })
        return rpc.send({ id, error: { code: -32601, message: 'Not supported by this client' } as any })
      }
      if (p?.threadId && thread && p.threadId !== thread) return // sub-agent threads
      if (method === 'item/agentMessage/delta') { streamed.add(p.itemId); c.text(p.itemId, p.delta) }
      else if (method === 'turn/plan/updated') c.emit({ type: 'plan', steps: p.plan.slice(0, 100).map((s: any) => ({ text: clean(s.step).slice(0, 1000), status: s.status === 'completed' ? 'done' : s.status === 'inProgress' ? 'active' : 'pending' })) })
      else if (method === 'thread/tokenUsage/updated') { usage.contextTokens = p.tokenUsage.last.totalTokens; usage.contextWindow = p.tokenUsage.modelContextWindow; usage.outputTokens = (usage.outputTokens ?? 0) + p.tokenUsage.last.outputTokens }
      else if (method === 'item/started' || method === 'item/completed') {
        const i = p.item, start = method === 'item/started'
        if (i.type === 'userMessage' && i.clientId && unread.delete(i.clientId)) return c.read(i.clientId)
        if (i.type === 'agentMessage' && !start && !streamed.has(i.id) && i.text) c.text(i.id, i.text)
        const tool = i.type === 'commandExecution' ? ['Command', i.command] : i.type === 'fileChange' ? ['File change', i.changes.map((x: any) => x.path.replace(c.cwd + '/', '')).join(', ')] : i.type === 'mcpToolCall' ? [`${i.server}/${i.tool}`, JSON.stringify(i.arguments)] : i.type === 'webSearch' ? ['Web search', i.query ?? ''] : i.type === 'imageView' ? ['View image', String(i.path).replace(c.cwd + '/', '')] : i.type === 'imageGeneration' ? ['Generate image', i.revisedPrompt ?? ''] : null
        if (!tool) return
        if (i.type === 'fileChange') changes.set(i.id, i.changes)
        if (start) c.emit({ type: 'tool_started', item: i.id, name: tool[0], summary: clean(String(tool[1])).slice(0, 2000) })
        else {
          if (i.type === 'mcpToolCall') for (const x of i.result?.content ?? []) if (x?.type === 'image' && typeof x.data === 'string') c.image(i.id, { data: x.data })
          if (i.type === 'imageView') c.image(i.id, { path: String(i.path) })
          if (i.type === 'imageGeneration' && typeof i.result === 'string') c.image(i.id, { data: i.result })
          c.emit({ type: 'tool_finished', item: i.id, status: i.status === 'declined' ? 'declined' : i.status === 'failed' ? 'failed' : 'completed', output: i.aggregatedOutput ? bound(clean(i.aggregatedOutput), LIMITS.output) : null, exitCode: i.exitCode ?? null, files: i.type === 'fileChange' ? files(i.changes, c.cwd) : null })
        }
      } else if (method === 'turn/completed' && (!turn || p.turn.id === turn)) {
        const t = p.turn, e = t.error
        if (e?.codexErrorInfo === 'usageLimitExceeded') {
          const l = (await rpc.call('account/rateLimits/read', {}).catch(() => null))?.rateLimits, w = [l?.primary, l?.secondary].filter((x) => x?.usedPercent >= 100 && x.resetsAt).map((x) => x.resetsAt * 1000)
          c.emit({ type: 'notice', level: 'error', code: 'limit', message: `${c.profile.label} has reached its usage limit.`, recovery: 'Continue on another login, or wait for the reset.', resetsAt: w.length ? Math.max(...w) : null })
        } else if (e?.codexErrorInfo === 'unauthorized') c.emit({ type: 'notice', level: 'error', code: 'auth', message: `${c.profile.label} is signed out.`, recovery: `On the machine, run: jibjarb login ${c.profile.id}` })
        finish({ status: t.status === 'completed' ? 'completed' : t.status === 'interrupted' ? 'cancelled' : 'failed', error: e ? clean(e.message).slice(0, 2000) : undefined, nativeId: thread, usage })
      }
    }
    let shown = 0, begun = () => {}; const started = new Promise<void>((r) => { begun = r })
    const input = (text: string, images: RunContext['images']) => [...images.map((im) => { const path = join(c.scratch, `${shown++}.${im.mime.split('/')[1]}`); writeFileSync(path, Buffer.from(im.data, 'base64'), { mode: 0o600 }); return { type: 'localImage', path: c.box?.seen(path) ?? path } }), { type: 'text', text, text_elements: [] }]
    const done = (async (): Promise<Outcome> => {
      void rpc.exited.then(() => finish({ status: cancelled ? 'cancelled' : 'failed', error: cancelled ? undefined : 'Codex exited before finishing the turn.', nativeId: thread || undefined }))
      try {
        await rpc.init()
        const a = await account(rpc, c.profile)
        if (a !== 'ok') {
          c.emit({ type: 'notice', level: 'error', code: 'auth', message: a === 'signed_out' ? `${c.profile.label} is signed out.` : `${c.profile.label} is not using a ChatGPT subscription. Nothing was sent.`, recovery: `On the machine, run: jibjarb login ${c.profile.id}` })
          return { status: 'failed', error: 'Sign-in required.' }
        }
        // Every request still comes to the daemon, which answers it. Only "all" also lifts the sandbox, which blocks the network.
        // In the home directory everything is asked about, because the sandbox would let commands change all of it.
        const level = c.permission()
        const opts = { cwd: c.cwd, model: c.model ?? null, approvalPolicy: c.mode === 'plan' ? 'never' : !level && !c.home && c.profile.permission === 'on-request' ? 'on-request' : 'untrusted', approvalsReviewer: 'user', sandbox: c.mode === 'plan' ? 'read-only' : level === 'all' ? 'danger-full-access' : 'workspace-write' }
        const t = thread ? await rpc.call('thread/resume', { threadId: thread, excludeTurns: true, ...opts }) : await rpc.call('thread/start', opts)
        thread = t.thread.id
        if (cancelled) return { status: 'cancelled', nativeId: thread }
        c.emit({ type: 'run_started', nativeId: thread, model: t.model ?? c.model })
        turn = (await rpc.call('turn/start', { threadId: thread, effort: c.effort ?? null, input: input((c.mode === 'plan' ? 'Plan only: investigate and propose the steps. This turn is read-only, so do not try to change anything.\n\n' : '') + c.prompt, c.images) })).turn.id
        begun(); if (cancelled) interrupt()
        return await ended
      } catch (e: any) { return { status: cancelled ? 'cancelled' : 'failed', error: clean(e.message).slice(0, 2000), nativeId: thread || undefined } } finally { begun(); rpc.close() }
    })()
    return { done, async say(m) {
      // Codex cannot change these during a turn, so such a message waits for the next one.
      await started
      if (!turn || cancelled || m.mode !== c.mode || (m.model ?? null) !== (c.model ?? null) || (m.effort ?? null) !== (c.effort ?? null)) return false
      unread.add(m.actionId) // refused if the turn is just over
      return rpc.call('turn/steer', { threadId: thread, expectedTurnId: turn, clientUserMessageId: m.actionId, input: input(m.text, m.images) }).then(() => true, () => { unread.delete(m.actionId); return false })
    }, cancel() { cancelled = true; interrupt() } }
  },
}
