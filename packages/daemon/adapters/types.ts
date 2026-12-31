import type { DaemonBody, Mode, Profile, Question, RunOutcome, RpcParams } from '../../protocol/index.ts'
import type { LocalProfile } from '../config.ts'
export type Approval = { tool: string; command: string; cwd?: string; reason?: string; item?: string; questions?: Question[]; canReply?: boolean }
export type Answer = { decision: 'allow' | 'deny'; message?: string | null; answers?: Record<string, string> | null }
export type Checked = Pick<Profile, 'status' | 'version' | 'fix' | 'models' | 'efforts'>
export type RunContext = {
  runId: string; prompt: string; cwd: string; model?: string | null; nativeId?: string | null; profile: LocalProfile; env: Record<string, string>
  emit(b: DaemonBody): void; text(item: string, delta: string): void; ask(a: Approval): Promise<Answer>
  mode: Mode; effort?: string | null; images: RpcParams<'run.start'>['images']; /** Private directory, deleted when the turn ends. */ scratch: string
}
export type Outcome = { status: RunOutcome; error?: string; nativeId?: string; usage?: { contextTokens?: number | null; contextWindow?: number | null; outputTokens?: number | null } }
export type Running = { done: Promise<Outcome>; cancel(): void }
export interface Adapter { check(p: LocalProfile): Promise<Checked>; start(c: RunContext): Running }
