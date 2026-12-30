import type { DaemonBody, Profile, RunOutcome } from '../../protocol/index.ts'
import type { LocalProfile } from '../config.ts'
export type Approval = { tool: string; command: string; cwd?: string; reason?: string; item?: string }
export type RunContext = {
  runId: string; prompt: string; cwd: string; model?: string | null; nativeId?: string | null; profile: LocalProfile; env: Record<string, string>
  emit(b: DaemonBody): void; text(item: string, delta: string): void; ask(a: Approval): Promise<'allow' | 'deny'>
}
export type Outcome = { status: RunOutcome; error?: string; nativeId?: string }
export type Running = { done: Promise<Outcome>; cancel(): void }
export interface Adapter { check(p: LocalProfile): Promise<Pick<Profile, 'status' | 'version' | 'fix' | 'models'>>; start(c: RunContext): Running }
