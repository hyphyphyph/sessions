import { randomBytes } from 'node:crypto'
import { rmSync } from 'node:fs'
import { createServer, type Socket } from 'node:net'
import { join } from 'node:path'
import { DATA_DIR, VERSION } from './config.ts'
import { clean } from './redact.ts'
import { lines } from './wire.ts'

/** How an agent reaches the tools: a program that only passes everything on to this daemon. */
export type Tools = { command: string; args: string[]; /** For the agent: when to use them. */ about: string }
const TASK = { type: 'object', properties: { name: { type: 'string', description: 'A few words, such as "Parser tests". Also names the branch.' }, prompt: { type: 'string', description: 'Everything the sub-session needs to know. It sees neither this conversation nor the other tasks. Leave out committing: its work is committed when it finishes.' } }, required: ['name', 'prompt'], additionalProperties: false }
const LIST = [
  { name: 'start_subsessions', description: 'Starts agents that work in parallel, each in a session, branch and worktree of its own, made from your latest commit. The user sees them and can talk to them. Commit your own changes first. Split the work so that tasks touch different files; start tasks that depend on others later. Returns at once: finish your turn after it. You get a message with the results when all are finished.', inputSchema: { type: 'object', properties: { tasks: { type: 'array', minItems: 1, maxItems: 20, items: TASK }, ignore_uncommitted: { type: 'boolean', description: 'Start although there are uncommitted changes, which the sub-sessions will not see.' } }, required: ['tasks'], additionalProperties: false } },
  { name: 'list_subsessions', description: 'Shows the sub-sessions of this session and how far they are. Do not call it again and again to wait: finish your turn, and you get a message.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'message_subsession', description: 'Sends a follow-up to one sub-session, also to one that is finished. While it works, it reads the message at its next step.', inputSchema: { type: 'object', properties: { name: { type: 'string', description: 'Its name, as in list_subsessions.' }, text: { type: 'string' } }, required: ['name', 'text'], additionalProperties: false } },
]
export const ABOUT = 'To have several agents change files in parallel, use the tools of the "sessions" server (start_subsessions), not other subagents: each then gets its own worktree, and the user can follow and message it. Use them when the user asks for parallel work or several agents. Other subagents remain fine for research that changes nothing.'

/** Serves the tools to one agent for one turn. The socket is in the daemon's private folder, or for a box in one that is mounted there as `seen`. */
export async function serveTools(call: (tool: string, input: any) => Promise<string>, box?: { dir: string; seen: string }): Promise<{ tools: Tools; close: () => void } | null> {
  const name = 't' + randomBytes(6).toString('hex'), path = join(box?.dir ?? DATA_DIR, name), open = new Set<Socket>()
  const srv = createServer((s) => {
    open.add(s); s.on('close', () => open.delete(s)); s.on('error', () => {})
    const send = (m: object) => { if (!s.destroyed) s.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n') }
    lines(s, (l) => void (async () => {
      let m: any; try { m = JSON.parse(l) } catch { return }
      if (m.id === undefined || !m.method) return
      if (m.method === 'initialize') return send({ id: m.id, result: { protocolVersion: m.params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'sessions', version: VERSION }, instructions: ABOUT } })
      if (m.method === 'ping') return send({ id: m.id, result: {} })
      if (m.method === 'tools/list') return send({ id: m.id, result: { tools: LIST } })
      if (m.method !== 'tools/call') return send({ id: m.id, error: { code: -32601, message: 'Not supported' } })
      const say = (text: string, isError = false) => send({ id: m.id, result: { content: [{ type: 'text', text }], isError } })
      try { say(await call(String(m.params?.name), m.params?.arguments ?? {})) } catch (e: any) { say(clean(String(e.message)).slice(0, 2000), true) }
    })())
  })
  // A path that is too long for a socket only costs the tools, not the turn.
  const up = await new Promise<boolean>((ok) => { srv.on('error', () => ok(false)); srv.listen(path, () => ok(true)) })
  if (!up) return null
  return { tools: { command: box ? 'node' : process.execPath, args: ['-e', 'const s=require("net").connect(process.argv[1]);s.on("error",()=>process.exit(1));s.on("close",()=>process.exit(0));process.stdin.pipe(s).pipe(process.stdout)', box ? join(box.seen, name) : path], about: ABOUT }, close() { srv.close(); for (const s of open) s.destroy(); rmSync(path, { force: true }) } }
}
