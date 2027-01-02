import type { DaemonBody, Mode, Permission, Profile, Question, RunOutcome, RpcParams } from '../../protocol/index.ts'
import type { Tools } from '../tools.ts'
import type { Box } from '../box.ts'
import type { LocalProfile } from '../config.ts'
export type Approval = { tool: string; command: string; cwd?: string; reason?: string; item?: string; questions?: Question[]; canReply?: boolean
  /** auto: "Allow everything" answers this. edit: a file edit inside the project, which "Allow edits" answers too. Questions and plans set neither. */
  auto?: boolean; edit?: boolean }
export type Answer = { decision: 'allow' | 'deny'; message?: string | null; answers?: Record<string, string> | null }
export type Checked = Pick<Profile, 'status' | 'version' | 'fix' | 'models' | 'efforts' | 'modelInfo' | 'defaultModel' | 'limits'>
export type RunContext = {
  runId: string; prompt: string; cwd: string; /** Without a project: `cwd` is the home directory, so file edits need more care. */ home: boolean; model?: string | null; nativeId?: string | null; /** The user moved this conversation here from another login. */ carried?: boolean; profile: LocalProfile; env: Record<string, string>
  emit(b: DaemonBody): void; text(item: string, delta: string): void; ask(a: Approval): Promise<Answer>
  /** Shows an image that a tool call returned (base64) or looked at (path). */
  image(item: string, i: { data: string } | { path: string }): void
  /** The session's current choice, or null for the login's own setting. It can change during the turn. */
  permission(): Permission | null
  /** Tells that the agent has answered and waits for these tasks, or works again. Without it, a turn lasts until they end. */ background?(tasks: string[] | null): void
  /** All subagents that work now, also those it does not wait for. */ agents?(l: { id: string; name: string; kind?: string }[]): void
  /** The agent has read a message that `say` accepted. */ read(actionId: string): void
  /** The hub can tell what subagents do from the rest. */ nested?: boolean
  /** The agent works in this box: its program has to be started there. `cwd`, `files`, `env` and the paths in `profile` are the ones in the box. */ box?: Box; /** More folders that belong to the project. */ folders?: string[]
  /** Lets the agent start sub-sessions. */ tools?: Tools | null
  mode: Mode; effort?: string | null; images: RpcParams<'run.start'>['images']; /** Private directory on the machine, deleted when the turn ends. */ scratch: string; /** Holds the files the user attached, which the agent may read without asking. */ files?: string
}
export type Outcome = { status: RunOutcome; error?: string; nativeId?: string; usage?: { contextTokens?: number | null; contextWindow?: number | null; outputTokens?: number | null } }
export type Said = Pick<RpcParams<'run.say'>, 'actionId' | 'text' | 'model' | 'mode' | 'effort' | 'images'>
export type Running = { done: Promise<Outcome>; cancel(): void; /** Another message during the turn, which the agent reads at its next step. `read` tells when. False if it cannot take it. */ say?(m: Said): boolean | Promise<boolean>; /** Called after permission() changed. */ permissionChanged?(): Promise<void> }
export interface Adapter { check(p: LocalProfile): Promise<Checked>; start(c: RunContext): Running
  /** Gives another login the whole conversation. False if that cannot be done; without `copy`, nothing is changed. `shared`: both have it already, because it is in a box. */ carry?(from: LocalProfile, to: LocalProfile, nativeId: string, copy: boolean, shared?: boolean): Promise<boolean> }
