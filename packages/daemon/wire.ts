import { openSync } from 'node:fs'
import type { Socket } from 'node:net'
import { join } from 'node:path'
import type { BoxSpec, RpcParams, SubAsk } from '../protocol/index.ts'
import { DATA_DIR, type LocalProfile } from './config.ts'

// What the daemon and the process of a turn say to each other, one JSON object per line. After an update the two may be of different versions:
// add messages and optional fields, never change or remove any. Whoever does not know a message ignores it.

/** What the connected hub understands. `subs` is false while there is no connection. */
export type Hub = { images: boolean; background: boolean; subs: boolean; /** Missing in a turn or daemon from before it. */ agents?: boolean; /** Answers what Git in a box may use. Missing like that too. */ access?: boolean }
/** What a turn is started with. It waits in the journal until its process takes it. */
export type Spec = { run: RpcParams<'run.start'>; profile: LocalProfile; worktree: boolean; hub: Hub; /** See Store.carry. */ carried?: boolean; /** It works in a box, with these logins in it. */ box?: { spec: BoxSpec; logins: LocalProfile[] } }
export type Orders = 'run.cancel' | 'run.say' | 'run.permission' | 'approval.resolve'
export type ToTurn = { t: 'hub'; hub: Hub } | { t: 'req'; id: number; method: Orders; params: unknown } | { t: 'answer'; id: string; ok: boolean; text: string } | { t: 'stop'; reason: 'cancelled' | 'interrupted' }
export type FromTurn = { t: 'new' /* something is in the journal */ } | { t: 'res'; id: number; ok: boolean; data?: unknown; error?: string } | { t: 'ask'; id: string; ask: SubAsk }

export const tell = (s: Socket, m: ToTurn | FromTurn) => { if (!s.destroyed && s.writable) s.write(JSON.stringify(m) + '\n') }
/** Not readline: that also splits at U+2028, which JSON may contain. */
export function lines(s: Socket, f: (line: string) => void) {
  let part: string[] = []; s.setEncoding('utf8')
  s.on('data', (d: string) => {
    const l = d.split('\n'); if (l.length === 1) { part.push(d); return }
    l[0] = part.join('') + l[0]; part = [l.pop()!]
    for (const x of l) if (x.trim()) f(x)
  })
}
let dir: number | undefined
/** Sockets allow about 100 characters. Through the open folder, a longer path works too. */
export const socketAt = (name: string) => { const p = join(DATA_DIR, name); return Buffer.byteLength(p) <= 100 ? p : `/proc/self/fd/${dir ??= openSync(DATA_DIR, 'r')}/${name}` }
