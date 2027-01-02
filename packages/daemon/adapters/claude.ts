import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { constants, existsSync, readdirSync, readFileSync } from 'node:fs'
import { copyFile, cp, mkdir, rename, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Query, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { LIMITS, type FileDiff, type Limits } from '../../protocol/index.ts'
import type { LocalProfile } from '../config.ts'
import { exec, profileEnv } from '../env.ts'
import { inProject } from './codex.ts'
import { accountKey, limitsFromClaude } from './limits.ts'
import { fromClaude } from './models.ts'
import { bound, clean } from '../redact.ts'
import type { Adapter, Outcome, RunContext, Running } from './types.ts'

// Aliases every version accepts, for when Claude Code cannot be asked for its list.
const MODELS = ['fable', 'opus', 'sonnet', 'haiku']
// Tools that start work outside this turn, or that need a richer interface than allow/deny.
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max']
const DISALLOWED = ['CronCreate', 'CronDelete', 'ScheduleWakeup', 'RemoteTrigger', 'PushNotification', 'SendMessage', 'SendToProject', 'SendToProjectContext', 'EnterWorktree', 'ExitWorktree', 'Monitor']

const SHOW = (home: boolean, box = false) => 'The user reads this conversation in a web app that shows images. To show an image file from the project or the temporary folder, such as a screenshot you took, write it as Markdown: ![short description](path). PNG, JPEG, WebP and GIF work.' + (home ? ' This conversation has no project: it starts in the home directory of the machine.' : box ? ' You work in a container of your own. Keep everything in its home directory: the rest can be lost between messages.' : '')

export function describe(name: string, i: any): string {
  if (typeof i?.command === 'string') return i.command
  if (name === 'Edit') return `${i.file_path}\n- ${String(i.old_string).replaceAll('\n', '\n- ')}\n+ ${String(i.new_string).replaceAll('\n', '\n+ ')}`
  if (name === 'Write') return `${i.file_path}\n+ ${String(i.content).replaceAll('\n', '\n+ ')}`
  return JSON.stringify(i, null, 1)
}
const brief = (name: string, i: any, cwd: string) => clean(String(i?.command ?? i?.file_path?.replace(cwd + '/', '') ?? i?.pattern ?? i?.query ?? i?.url ?? i?.description ?? name)).slice(0, 8000)
function fileDiff(r: any, cwd: string): FileDiff[] | undefined {
  if (!r?.filePath || !Array.isArray(r.structuredPatch)) return
  let lines: string[] = r.structuredPatch.flatMap((h: any) => [`@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@`, ...h.lines])
  if (!lines.length && r.type === 'create') { const l = String(r.content).replace(/\n$/, '').split('\n'); lines = [`@@ -0,0 +1,${l.length} @@`, ...l.map((x) => '+' + x)] }
  return [{ path: String(r.filePath).replace(cwd + '/', ''), diff: bound(clean(lines.join('\n')), LIMITS.output), additions: lines.filter((l) => l[0] === '+').length, deletions: lines.filter((l) => l[0] === '-').length }]
}
/** Repository settings can inject environment or key helpers, which would silently bill an API account. */
export function projectAuthOverride(cwd: string, read = (p: string) => existsSync(p) ? readFileSync(p, 'utf8') : undefined) {
  for (const f of ['.claude/settings.json', '.claude/settings.local.json']) {
    const text = read(join(cwd, f)); if (!text) continue
    try { const s = JSON.parse(text); if (s.apiKeyHelper || Object.keys(s.env ?? {}).some((k) => /^(ANTHROPIC_|CLAUDE_CODE_USE_|CLAUDE_CONFIG_DIR|CLAUDE_CODE_OAUTH)/.test(k))) return f } catch { /* the CLI ignores invalid settings too */ }
  }
}

/** The last list of each login, so that one failed attempt does not take a chosen model away. */
const lists = new Map<string, { offer?: ReturnType<typeof fromClaude>; limits?: Limits }>()
/** Claude Code reports the models and used limits of the account when it starts. No message is sent, so this costs nothing. */
async function list(p: LocalProfile, env: Record<string, string>, account?: string) {
  const sdk = await import('@anthropic-ai/claude-agent-sdk'), stop = new AbortController(), t = setTimeout(() => stop.abort(), 15_000), over = new Promise<never>((_, no) => stop.signal.addEventListener('abort', () => no(new Error('Claude Code did not answer.'))))
  over.catch(() => {})
  try {
    const q = sdk.query({ prompt: (async function* (): AsyncGenerator<SDKUserMessage> { await over.catch(() => {}) })(), options: { abortController: stop, cwd: tmpdir(), env, pathToClaudeCodeExecutable: p.command, settingSources: [], persistSession: false } })
    const r = fromClaude(await Promise.race([q.supportedModels(), over])), offer = r.models.length ? r : undefined
    // Named as unstable, and missing from older versions.
    const limits = await Promise.race([Promise.resolve(q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET?.({ skipBehaviors: true })), over]).then((u) => limitsFromClaude(u, account), () => null)
    return { offer, limits: limits ?? undefined }
  } finally { clearTimeout(t); stop.abort() }
}

/** Claude Code refuses to go on with the conversation of another account unless it is told that the user wants this. */
const SWITCH = 'allow-account-switch'
/** The folder in which a login keeps a conversation, named after the directory it works in. */
const folderOf = (p: LocalProfile, id: string) => { const all = join(p.configDir, 'projects'); return existsSync(all) ? readdirSync(all).find((d) => existsSync(join(all, d, id + '.jsonl'))) : undefined }

export const claude: Adapter = {
  async carry(from, to, id, copy, shared) {
    if (shared) return (await exec(to.command, ['--help'], profileEnv(to))).out.includes('--' + SWITCH)
    if (!/^[\w-]+$/.test(id)) return false
    const name = folderOf(from, id); if (!name) return false
    if (!copy) return (await exec(to.command, ['--help'], profileEnv(to))).out.includes('--' + SWITCH)
    const src = join(from.configDir, 'projects', name), dest = join(to.configDir, 'projects', name), part = join(dest, `${id}.${randomUUID()}.part`)
    await mkdir(dest, { recursive: true, mode: 0o700 })
    try {
      // Beside the conversation are the long outputs and the subagents it refers to.
      if (existsSync(join(src, id))) await cp(join(src, id), join(dest, id), { recursive: true, mode: constants.COPYFILE_FICLONE })
      // An older copy is replaced at once and only by a complete one: it is from before the conversation moved away.
      await copyFile(join(src, id + '.jsonl'), part, constants.COPYFILE_FICLONE); await rename(part, join(dest, id + '.jsonl'))
    } finally { await rm(part, { force: true }) }
    return true
  },
  async check(p) {
    const env = profileEnv(p), v = await exec(p.command, ['--version'], env)
    if (v.code) return { status: 'missing_cli', fix: 'Install Claude Code on this machine, then check again.', models: [], efforts: [] }
    const version = v.out.trim().split(' ')[0], a = await exec(p.command, ['auth', 'status'], env)
    let s: any; try { s = JSON.parse(a.out) } catch { /* treated as signed out */ }
    if (!s?.loggedIn) return { status: 'signed_out', version, fix: `Run: jibjarb login ${p.id}`, models: MODELS, efforts: EFFORTS }
    if (p.auth === 'subscription' && s.authMethod !== 'claude.ai') return { status: 'error', version, fix: `This login uses ${String(s.authMethod).slice(0, 40)}, not a subscription. Run: jibjarb login ${p.id}`, models: MODELS, efforts: EFFORTS }
    const account = accountKey(s.email, s.orgId), old = lists.get(p.id), now = await list(p, env, account).catch(() => null), known = { offer: now?.offer ?? old?.offer, limits: now?.limits ?? (old?.limits?.account === account ? old?.limits : undefined) }
    lists.set(p.id, known)
    return { status: 'ready', version, ...(known.offer ?? { models: MODELS, efforts: EFFORTS }), limits: known.limits }
  },
  start(c: RunContext): Running {
    let cancelled = false, end = () => {}, planning = c.mode === 'plan' || (!c.permission() && c.profile.permission === 'plan')
    // "all" stays in Claude's asking mode and is answered by the daemon, so it can be withdrawn at once and questions still arrive.
    // In the home directory Claude's own edit mode would cover too much, so the daemon decides there as well.
    const claudeMode = () => { const p = c.permission(); return c.home ? 'default' as const : p === 'edits' || (!p && c.profile.permission === 'acceptEdits') ? 'acceptEdits' as const : 'default' as const }
    const closed = new Promise<void>((r) => { end = r })
    const written = (text: string, images: RunContext['images']): SDKUserMessage => ({ type: 'user', message: { role: 'user', content: images.length ? [...images.map((i) => ({ type: 'image' as const, source: { type: 'base64' as const, media_type: i.mime as 'image/png', data: i.data } })), ...(text ? [{ type: 'text' as const, text }] : [])] : text }, parent_tool_use_id: null })
    const inbox = [written(c.prompt, c.images)]; let come = () => {}, over = false; void closed.then(() => { over = true; come() })
    const input = async function* (): AsyncGenerator<SDKUserMessage> { for (;;) { while (inbox.length) yield inbox.shift()!; if (over) return; await new Promise<void>((r) => { come = r }) } }
    // Commands and agents that go on after the answer. Claude reports back when they end, so the input stays open for that, and for the user.
    let tasks: string[] = [], resting = false, soon: NodeJS.Timeout | undefined
    const works = () => { if (resting) { resting = false; clearTimeout(soon); c.background!(null) } }
    /** Subagents that work. One in the foreground is over with its tool call, one in the background says so itself. */
    const agents = new Map<string, { name: string; kind?: string; tool?: string; behind?: boolean; listed?: boolean }>(); let told = '[]'
    const tellAgents = () => { const l = [...agents].map(([id, a]) => ({ id, name: a.name, kind: a.kind })), s = JSON.stringify(l); if (s !== told) { told = s; c.agents?.(l) } }
    const isAgent = (t: { task_type?: string; subagent_type?: string; ambient?: boolean }) => !t.ambient && t.subagent_type !== 'main-session' && (t.task_type === 'local_agent' || t.task_type === 'local_workflow')
    const follow = (m: SDKMessage) => {
      if (m.type !== 'system') return
      if (m.subtype === 'task_started' && isAgent(m)) agents.set(m.task_id, { name: m.description, kind: m.task_type === 'local_workflow' ? 'workflow' : m.subagent_type, tool: m.tool_use_id, behind: m.is_backgrounded })
      else if (m.subtype === 'task_notification') agents.delete(m.task_id)
      else if (m.subtype === 'task_updated') { const a = agents.get(m.task_id); if (['completed', 'failed', 'killed', 'paused'].includes(m.patch.status ?? '')) agents.delete(m.task_id); else if (a) { a.name = m.patch.description ?? a.name; a.behind = m.patch.is_backgrounded ?? a.behind } }
      else if (m.subtype === 'background_tasks_changed') {
        for (const t of m.tasks) if (isAgent(t)) agents.set(t.task_id, { ...agents.get(t.task_id), name: t.description, kind: t.subagent_type ?? agents.get(t.task_id)?.kind, behind: true, listed: true })
        for (const [id, a] of agents) if (a.listed && !m.tasks.some((t) => t.task_id === id)) agents.delete(id)
      } else return
      tellAgents()
    }
    let q: Query | undefined, result: Outcome | undefined, effort = c.effort ?? null, model = c.model ?? null, mode = c.mode
    /** Messages it has not read yet, by the id under which Claude repeats each one when it reads it. */
    const unread = new Map<string, string>(); let order = Promise.resolve()
    const done = (async (): Promise<Outcome> => {
      const over = !c.home && c.profile.auth === 'subscription' && projectAuthOverride(c.cwd, c.box && ((p) => c.box!.read(p)?.toString()))
      if (over) return { status: 'failed', error: `${over} in this repository overrides Claude authentication. Nothing was sent.` }
      // Loaded on use: the SDK is installed from npm on each machine under Anthropic's own terms, never redistributed by the hub.
      const sdk = await import('@anthropic-ai/claude-agent-sdk').catch(() => null)
      if (!sdk) return { status: 'failed', error: 'The Claude Agent SDK is not installed. Run the JibJarb installer again on this machine.' }
      if (cancelled) return { status: 'cancelled' }
      q = sdk.query({
        prompt: input(),
        options: {
          cwd: c.cwd, env: c.env, pathToClaudeCodeExecutable: c.profile.command, model: c.model ?? undefined, resume: c.nativeId ?? undefined, additionalDirectories: [...(c.files ? [c.files] : []), ...(c.folders ?? [])],
          settingSources: c.home ? [] : ['project'], /* there, they would be the user's own settings */ effort: (c.effort as 'low' | null) ?? undefined, permissionMode: planning ? 'plan' : claudeMode(), includePartialMessages: true, forwardSubagentText: c.nested, disallowedTools: DISALLOWED,
          systemPrompt: { type: 'preset', preset: 'claude_code', append: SHOW(c.home, !!c.box) + (c.tools ? '\n\n' + c.tools.about : '') },
          ...(c.tools ? { mcpServers: { sessions: { type: 'stdio' as const, command: c.tools.command, args: c.tools.args, alwaysLoad: true } }, allowedTools: ['mcp__sessions'] /* the daemon asks by itself */ } : {}),
          extraArgs: { 'replay-user-messages': null, ...(c.carried ? { [SWITCH]: null } : {}) },
          spawnClaudeCodeProcess: (o) => c.box ? c.box.spawn(c.profile.command, o.command === c.profile.command ? o.args : o.args.slice(1), { cwd: o.cwd, env: o.env, stdio: ['pipe', 'pipe', 'ignore'], signal: o.signal }) as any : spawn(o.command, o.args, { cwd: o.cwd, env: o.env as Record<string, string>, stdio: ['pipe', 'pipe', 'ignore'], signal: o.signal }) as any,
          canUseTool: async (tool, i, o) => {
            if (tool === 'AskUserQuestion') {
              const questions = (i.questions as any[]).slice(0, 6).map((x) => ({ question: String(x.question).slice(0, 2000), header: String(x.header ?? '').slice(0, 100), multiSelect: !!x.multiSelect, options: (x.options ?? []).slice(0, 8).map((y: any) => ({ label: String(y.label).slice(0, 500), description: String(y.description ?? '').slice(0, 2000) })) }))
              const a = await c.ask({ tool: 'Question', command: questions.map((x) => x.question).join('\n'), questions, item: o.toolUseID })
              return a.decision === 'allow' ? { behavior: 'allow', updatedInput: { ...i, answers: a.answers ?? {} } } : { behavior: 'deny', message: a.message || 'The user skipped these questions. Use your best judgment or ask in plain text.' }
            }
            const plan = tool === 'ExitPlanMode' && typeof i.plan === 'string'
            const a = await c.ask({ tool: plan ? 'Plan' : tool, command: clean(plan ? String(i.plan) : describe(tool, i)), reason: o.decisionReason && clean(o.decisionReason), item: o.toolUseID, canReply: true, auto: !plan && tool !== 'ExitPlanMode' && !planning, edit: c.home && !planning && ['Edit', 'Write', 'NotebookEdit'].includes(tool) && inProject(c.cwd, [i.file_path ?? i.notebook_path].filter((x) => typeof x === 'string'), true) })
            if (a.decision === 'allow' && tool === 'EnterPlanMode') planning = true
            if (a.decision === 'allow' && tool === 'ExitPlanMode') { planning = false; return { behavior: 'allow', updatedInput: i, updatedPermissions: [{ type: 'setMode', mode: claudeMode(), destination: 'session' }] } }
            return a.decision === 'allow' ? { behavior: 'allow', updatedInput: i } : { behavior: 'deny', message: 'The user denied this action.' + (a.message ? ` They said: ${a.message}` : ' Do not retry it; explain or ask how to continue.') }
          },
        },
      })
      const streamed = new Set<string>()
      let context = 0, msg = '', nativeId = c.nativeId ?? undefined
      try {
        for await (const m of q) {
          follow(m)
          if (m.type === 'system' && m.subtype === 'init') {
            nativeId = m.session_id
            if (c.profile.auth === 'subscription' && m.apiKeySource && m.apiKeySource !== 'none' && (m.apiKeySource as string) !== 'oauth') { cancelled = true; q.close(); return { status: 'failed', nativeId, error: 'Claude reported API-key authentication for a subscription login. The turn was stopped.' } }
            c.emit({ type: 'run_started', nativeId, model: m.model })
          } else if (m.type === 'stream_event') {
            const e = m.event
            if (m.parent_tool_use_id) continue
            if (e.type === 'message_start') { works(); clearTimeout(soon); msg = e.message.id }
            else if (e.type === 'content_block_delta' && e.delta.type === 'text_delta') { streamed.add(msg); c.text(`${msg}:${e.index}`, e.delta.text) }
          } else if (m.type === 'system' && m.subtype === 'background_tasks_changed') {
            tasks = m.tasks.filter((t) => !t.ambient).map((t) => t.description); if (!resting) continue
            clearTimeout(soon)
            // Normally Claude goes on by itself now. One that was stopped says nothing more.
            if (tasks.length) c.background!(tasks); else soon = setTimeout(end, 5000)
          } else if (m.type === 'system' && m.subtype === 'compact_boundary') {
            c.emit({ type: 'notice', level: 'info', code: 'compacted', message: 'Earlier context was compacted.' }); context = 0
          } else if (m.type === 'assistant') {
            const u = m.message.usage
            if (u && !m.parent_tool_use_id) context = u.input_tokens + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + u.output_tokens
            if (m.error === 'authentication_failed') c.emit({ type: 'notice', level: 'error', code: 'auth', message: `${c.profile.label} is signed out.`, recovery: `On the machine, run: jibjarb login ${c.profile.id}` })
            for (const [n, b] of m.message.content.entries()) {
              if (b.type === 'text' && m.parent_tool_use_id) { if (c.nested && b.text.trim()) c.emit({ type: 'text', item: `${m.message.id}:${m.uuid}:${n}`, delta: bound(clean(b.text), LIMITS.output), parent: m.parent_tool_use_id }) }
              else if (b.type === 'text' && !streamed.has(m.message.id)) c.text(`${m.message.id}:${m.uuid}:${n}`, b.text)
              else if (b.type === 'tool_use' && b.name === 'TodoWrite' && !m.parent_tool_use_id) c.emit({ type: 'plan', steps: ((b.input as any).todos ?? []).slice(0, 100).map((t: any) => ({ text: clean(String(t.content)).slice(0, 1000), status: t.status === 'completed' ? 'done' : t.status === 'in_progress' ? 'active' : 'pending' })) })
              else if (b.type === 'tool_use') c.emit({ type: 'tool_started', item: b.id, name: b.name, summary: brief(b.name, b.input, c.cwd), ...(b.name === 'Bash' && typeof (b.input as any)?.description === 'string' ? { about: clean((b.input as any).description).trim().slice(0, 200) } : {}), ...(c.nested && m.parent_tool_use_id ? { parent: m.parent_tool_use_id } : {}) })
            }
          } else if (m.type === 'user' && 'isReplay' in m && m.isReplay) {
            const id = unread.get(m.uuid); if (id) { unread.delete(m.uuid); clearTimeout(soon); c.read(id) }
          } else if (m.type === 'user' && Array.isArray(m.message.content)) {
            for (const b of m.message.content) {
              if (b.type !== 'tool_result') continue
              for (const [id, a] of agents) if (a.tool === b.tool_use_id && !a.behind) { agents.delete(id); tellAgents() }
              const out = clean(typeof b.content === 'string' ? b.content : (b.content ?? []).map((x: any) => x.type === 'text' ? x.text : `[${x.type}]`).join('\n')), r = m.tool_use_result as any
              const code = out.match(/^(?:Error: )?Exit code (\d+)/)?.[1], declined = /user denied this action/i.test(out)
              if (Array.isArray(b.content)) for (const x of b.content) if (x.type === 'image' && x.source.type === 'base64') c.image(b.tool_use_id, { data: x.source.data })
              c.emit({ type: 'tool_finished', item: b.tool_use_id, status: declined ? 'declined' : b.is_error ? 'failed' : 'completed', output: bound(out, LIMITS.output), exitCode: code ? Number(code) : typeof r?.stdout === 'string' && !r.interrupted && !b.is_error ? 0 : null, files: fileDiff(r, c.cwd) })
            }
          } else if (m.type === 'rate_limit_event') {
            const l = m.rate_limit_info
            if (l.status === 'rejected') c.emit({ type: 'notice', level: 'error', code: 'limit', message: `${c.profile.label} has reached its usage limit.`, recovery: 'Continue on another login, or wait for the reset.', resetsAt: l.resetsAt ? l.resetsAt * 1000 : null })
            else if (l.isUsingOverage) c.emit({ type: 'notice', level: 'warn', code: 'overage', message: `${c.profile.label} is now using paid extra usage, as enabled in that Claude account.` })
          } else if (m.type === 'result') {
            const bad = m.subtype !== 'success' || m.is_error
            const window = Math.max(0, ...Object.values(m.modelUsage ?? {}).map((x) => x.contextWindow ?? 0))
            result = { usage: { contextTokens: context || null, contextWindow: window || null, outputTokens: m.usage?.output_tokens ?? null }, status: cancelled ? 'cancelled' : bad ? 'failed' : 'completed', nativeId, error: cancelled || !bad ? undefined : clean(m.subtype === 'success' ? m.result : m.errors.join('\n')).slice(0, 2000) || m.subtype }
            if (bad || cancelled) { end(); if (unread.size) q.close() /* it would go on with those */ }
            else if (unread.size) { clearTimeout(soon); soon = setTimeout(end, 15_000) } // it came too late for a step of this answer, so Claude reads it now
            else if (c.background && tasks.length) { resting = true; c.background(tasks) } else end()
          }
        }
      } catch (e: any) { if (!result) result = cancelled ? { status: 'cancelled', nativeId } : { status: 'failed', nativeId, error: clean(e.message).slice(0, 2000) } } finally { end() }
      return result ?? { status: cancelled ? 'cancelled' : 'failed', nativeId, error: cancelled ? undefined : 'Claude exited before finishing the turn.' }
    })()
    return { done, say(m) {
      if (over || cancelled || !q) return false
      if (!resting && m.text.startsWith('/')) return false // a command is a turn of its own
      const idle = resting, sent = { ...written(m.text, m.images), uuid: randomUUID(), priority: 'next' as const }
      if (idle) { resting = false; clearTimeout(soon); result = undefined; c.read(m.actionId) } else unread.set(sent.uuid, m.actionId)
      order = order.then(async () => {
        if (idle || (m.model ?? null) !== model) { model = m.model ?? null; await q!.setModel(m.model ?? undefined) }
        // While it works, its mode may have changed by itself, such as after a plan. Only a new choice of the user changes it then.
        if (idle || m.mode !== mode) { mode = m.mode; planning = m.mode === 'plan'; await q!.setPermissionMode(planning ? 'plan' : claudeMode()) }
        if ((m.effort ?? null) !== effort) { effort = m.effort ?? null; await q!.applyFlagSettings({ effortLevel: effort as 'low' | null }) }
      }).catch((e) => c.emit({ type: 'notice', level: 'warn', code: 'settings', message: `Claude did not accept the new settings: ${clean(String(e.message)).slice(0, 300)}` })).finally(() => { inbox.push(sent); come() })
      return true
    }, async permissionChanged() { if (q && !planning && !cancelled) await q.setPermissionMode(claudeMode()) }, cancel() { cancelled = true; if (!q) return end(); if (resting) { end(); return q.close() } q.interrupt().catch(() => {}); setTimeout(() => { end(); q!.close() }, 4000).unref() } }
  },
}
