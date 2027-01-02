// DEVELOPMENT AND TEST ONLY. Requires SESSIONS_SIMULATE=1 and is labeled "Simulated" everywhere it appears.
import { createInterface } from 'node:readline'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { Limits } from '../../protocol/index.ts'
import type { Adapter, Outcome, RunContext, Running, Said } from './types.ts'

const row = (id: string, name: string, about: string, efforts = ['low', 'high']) => ({ id, name, about, efforts })
const LIST = [row('sim-small', 'Sim Small 2', 'Fastest for quick answers'), row('sim-large', 'Sim Large 2', 'For complex work and everyday tasks', ['low', 'high', 'xhigh']), { ...row('sim-large-1', 'Sim Large 1', 'For complex work and everyday tasks'), older: true }, { ...row('sim-small-1', 'Sim Small 1', 'Fastest for quick answers', []), older: true }]
const OFFER = { models: LIST.map((m) => m.id), efforts: ['low', 'high', 'xhigh'], modelInfo: LIST, defaultModel: LIST[0]! }

const HOUR = 3_600_000
/** One account that is nearly used up, one with room, and one that reports nothing about its week. */
const used = (id: string): Limits => ({ at: Date.now(), account: id, plan: id === 'codex' ? 'plus' : 'max', windows: id === 'work' ? [{ label: '5 hours', percent: 62, resetsAt: Date.now() + 2 * HOUR }, { label: 'Week', percent: 93, resetsAt: Date.now() + 50 * HOUR }, { label: 'Week, Sim Large', percent: 100, resetsAt: Date.now() + 50 * HOUR, model: true }] : id === 'codex' ? [{ label: '5 hours', percent: 0, resetsAt: null }] : [{ label: '5 hours', percent: 12, resetsAt: Date.now() + 3 * HOUR }, { label: 'Week', percent: 41, resetsAt: Date.now() + 90 * HOUR }] })

/** The way a real agent does it, through the program it is given. */
function callTool(t: NonNullable<RunContext['tools']>, name: string, input: object) {
  const p = spawn(t.command, t.args, { stdio: ['pipe', 'pipe', 'ignore'] }), send = (m: object) => p.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n')
  return new Promise<string>((ok) => {
    p.on('exit', () => ok('gone')); createInterface({ input: p.stdout }).on('line', (l) => { const m = JSON.parse(l); if (m.id === 1) send({ id: 2, method: 'tools/call', params: { name, arguments: input } }); else { ok((m.result.isError ? 'Error: ' : '') + m.result.content[0].text); p.kill() } })
    send({ id: 1, method: 'initialize', params: {} })
  })
}

/** The files the agent works with, which are where it is: on the machine or in its box. */
const disk = (c: RunContext) => ({
  async get(path: string): Promise<Buffer | null> { if (!c.box) return existsSync(path) ? readFileSync(path) : null; const r = await c.box.ask('cat -- "$1"', [path], { env: c.env, max: 10_000_000 }); return r.code ? null : r.out },
  async put(path: string, body: string) { if (!c.box) { mkdirSync(dirname(path), { recursive: true }); return writeFileSync(path, body) } const r = await c.box.ask('mkdir -p -- "$(dirname -- "$1")" && cat > "$1"', [path], { env: c.env, input: body }); if (r.code) throw new Error(r.err) },
})
/** Obeys "!" lines in the user's message: !say, !sleep, !write, !run, !shot, !limit, !env, !tool, !agent, !agents, !bg. Anything else is echoed. Commands really run after approval. */
export const simulated: Adapter = {
  async check(p) {
    if (existsSync(join(p.configDir, 'signed-out'))) return { status: 'signed_out', version: 'simulated', fix: `Run: jibjarb login ${p.id}`, ...OFFER }
    return { status: 'ready', version: 'simulated', ...OFFER, limits: used(p.id) }
  },
  async carry(from, to, id, copy, shared) {
    if (shared) return from.adapter === 'claude'
    const at = (p: typeof from) => join(p.configDir, 'sessions', id + '.json')
    if (from.adapter !== 'claude' || !existsSync(at(from))) return false
    if (copy) { mkdirSync(dirname(at(to)), { recursive: true }); copyFileSync(at(from), at(to)) }
    return true
  },
  start(c: RunContext): Running {
    let cancelled = false, over = false, resting = false, bg: { end: number; name: string } | null = null, wake = () => {}, planning = c.mode === 'plan'
    const sleep = (ms: number) => new Promise<void>((r) => { const t = setTimeout(r, ms); wake = () => { clearTimeout(t); r() } })
    const inbox: Said[] = [], take = () => { const m = inbox.shift()!; if (!resting) c.read(m.actionId); return m.text.split('\n') }
    const done = (async (): Promise<Outcome> => {
      const nativeId = c.nativeId ?? 'sim-' + randomUUID(), at = disk(c), state = c.box ? join(c.profile.configDir, c.profile.adapter === 'claude' ? 'projects/-home-agent' : 'sessions', nativeId + '.jsonl') : join(c.profile.configDir, 'sessions', nativeId + '.json'), had = await at.get(state)
      if (c.nativeId && !had) return { status: 'failed', error: `No conversation found with session ID ${c.nativeId}` }
      const turns: number = had ? JSON.parse(had.toString()).turns + 1 : 1
      await at.put(state, JSON.stringify({ turns }))
      c.emit({ type: 'run_started', nativeId, model: c.model ?? 'sim-small' })
      const carried = c.prompt.startsWith('# Continued work'), msg = carried ? c.prompt.split('# Current instruction from the user\n\n').at(-1)! : c.prompt
      let n = 0
      const say = (s: string) => c.text(`t${n++}`, s)
      say(`Simulated ${c.profile.adapter} (${c.profile.label}), turn ${turns}.${carried ? ' Received the portable context.' : ''}${c.carried ? ' Carried over.' : ''}${c.mode === 'plan' ? ' Plan mode.' : ''}${c.effort ? ` Effort ${c.effort}.` : ''}${c.images.length ? ` Images: ${c.images.map((i) => `${i.name} ${Buffer.from(i.data, 'base64').length}B`).join(', ')}.` : ''}\n\n`)
      for (let lines = msg.split('\n'); ;) {
      while (lines.length || inbox.length) {
        if (cancelled) return { status: 'cancelled', nativeId }
        if (inbox.length) lines.unshift(...take())
        const line = lines.shift()!
        const [, op, arg = ''] = line.match(/^!(\w+)\s*(.*)$/) ?? []
        const item = randomUUID()
        if (op === 'say') for (const w of arg.split(/(?<= )/)) { c.text('say' + n, w); await sleep(15) }
        else if (op === 'sleep') { for (let t = 0; t < Number(arg) && !cancelled; t += 100) { await sleep(100); if (t % 500 === 0) c.text('sleep' + n, '. ') } }
        else if (op === 'env') { c.text('env' + n, `\`${c.profile.adapter === 'claude' ? c.env.CLAUDE_CONFIG_DIR : c.env.CODEX_HOME}\` keys:${Object.keys(c.env).filter((k) => /KEY|TOKEN/.test(k)).join(',') || 'none'}`) }
        else if (op === 'plan') c.emit({ type: 'plan', steps: arg.split('|').map((s) => ({ text: s.replace(/^[x>] /, ''), status: s.startsWith('x ') ? 'done' : s.startsWith('> ') ? 'active' : 'pending' })) })
        else if (op === 'propose') { const a = await c.ask({ tool: 'Plan', command: arg.replaceAll('\\n', '\n'), canReply: true }); if (a.decision === 'allow') planning = false; say(a.decision === 'allow' ? 'Plan approved.' : `Plan declined: ${a.message ?? 'no reason'}`) }
        else if (op === 'ask') { const [question, ...options] = arg.split('|'), a = await c.ask({ tool: 'Question', command: question!, questions: [{ question: question!, header: 'Choice', multiSelect: false, options: options.map((label) => ({ label, description: `Use ${label}` })) }] }); say(a.decision === 'allow' ? `You chose ${a.answers?.[question!]}.` : 'Skipped.') }
        else if (op === 'bg') { const [ms, ...name] = arg.split(' '); bg = { end: Date.now() + Number(ms), name: name.join(' ') } }
        else if (op === 'agents') c.agents?.(arg.split('|').filter(Boolean).map((name, i) => ({ id: 'a' + i, name, kind: 'general-purpose' })))
        else if (op === 'md') c.text('md' + n++, arg.replaceAll('\\n', '\n'))
        else if (op === 'tool') { const at = arg.indexOf(' '); say(`Tool: ${c.tools ? await callTool(c.tools, at < 0 ? arg : arg.slice(0, at), at < 0 ? {} : JSON.parse(arg.slice(at))) : 'none'}\n\n`) }
        else if (op === 'agent') {
          const parent = c.nested ? item : undefined; c.agents?.([{ id: item, name: arg, kind: 'Explore' }]); c.emit({ type: 'tool_started', item, name: 'Agent', summary: arg })
          for (const i of ['a', 'b']) { await sleep(300); c.emit({ type: 'tool_started', item: item + i, name: 'Read', summary: `${i}.c`, parent }); c.emit({ type: 'tool_finished', item: item + i, status: 'completed', output: 'x' }) }
          if (parent) c.emit({ type: 'text', item: item + 't', delta: 'The subagent looked at **two files**.', parent }); await sleep(600); c.agents?.([]); c.emit({ type: 'tool_finished', item, status: 'completed', output: 'Two files found.' })
        }
        else if (op === 'read') { c.emit({ type: 'tool_started', item, name: 'Read', summary: arg }); c.emit({ type: 'tool_finished', item, status: 'completed', output: '1\tcontents' }) }
        else if (op === 'shot') { c.emit({ type: 'tool_started', item, name: 'Screenshot', summary: arg }); c.image(item, { data: (await at.get(join(c.cwd, arg)))!.toString('base64') }); c.emit({ type: 'tool_finished', item, status: 'completed', output: '[image]' }) }
        else if (op === 'limit') { c.emit({ type: 'notice', level: 'error', code: 'limit', message: `${c.profile.label} has reached its usage limit.`, recovery: 'Continue on another login, or wait for the reset.', resetsAt: Date.now() + 3600_000 }); return { status: 'failed', error: 'Usage limit reached.', nativeId } }
        else if (op === 'write') {
          const [path, ...rest] = arg.split(' '), body = rest.join(' ').replaceAll('\\n', '\n') + '\n', old = (await at.get(join(c.cwd, path!)))?.toString() ?? ''
          const L = (s: string) => s.replace(/\n$/, '').split('\n').filter((x, i, a) => x || a.length > 1)
          c.emit({ type: 'tool_started', item, name: 'Edit', summary: path! })
          await at.put(join(c.cwd, path!), body)
          c.emit({ type: 'tool_finished', item, status: 'completed', files: [{ path: path!, diff: `@@ -1,${L(old).length} +1,${L(body).length} @@\n` + [...L(old).map((x) => '-' + x), ...L(body).map((x) => '+' + x)].join('\n'), additions: L(body).length, deletions: L(old).length }] })
        } else if (op === 'run') {
          c.emit({ type: 'tool_started', item, name: 'Bash', summary: arg })
          if ((await c.ask({ tool: 'Bash', command: arg, item, canReply: true, auto: !planning })).decision === 'deny') { c.emit({ type: 'tool_finished', item, status: 'declined' }); continue }
          const r = await new Promise<{ code: number | null; out: string }>((ok) => {
            const o = { cwd: c.cwd, env: c.env, stdio: ['ignore', 'pipe', 'pipe'] as ['ignore', 'pipe', 'pipe'] }, p = c.box ? c.box.spawn('/bin/sh', ['-c', arg], o) : spawn('/bin/sh', ['-c', arg], o); let out = ''
            p.stdout!.on('data', (d) => out += d); p.stderr!.on('data', (d) => out += d); p.on('exit', (code) => setTimeout(() => ok({ code, out }), 20))
          })
          c.emit({ type: 'tool_finished', item, status: r.code === 0 ? 'completed' : 'failed', output: r.out.slice(0, 20_000), exitCode: r.code })
        } else if (line.trim()) say(`Heard: ${line}\n\n`)
      }
      if (!bg || !c.background || cancelled) break
      // What is said from here on is read at once.
      resting = true; c.background([bg.name]); while (!cancelled && !inbox.length && Date.now() < bg.end) await sleep(100)
      if (inbox.length) { lines = take(); resting = false; continue } resting = false
      if (!cancelled) { c.background(null); say(`Ended: ${bg.name}\n\n`) } break
      }
      over = true; return { status: cancelled ? 'cancelled' : 'completed', nativeId, usage: { contextTokens: 24_000 * turns, contextWindow: 200_000, outputTokens: 400 } }
    })()
    return { done, say(m) { if (over || cancelled || (c.profile.adapter === 'codex' && (m.model ?? null) !== (c.model ?? null))) return false; inbox.push(m); if (resting) { c.read(m.actionId); wake() } return true }, cancel() { cancelled = true; wake() } }
  },
}
