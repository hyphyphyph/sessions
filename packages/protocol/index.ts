// Shared, validated contract between browser, hub and daemon.
import { z } from 'zod'

export const PROTOCOL_VERSION = 2
export const LIMITS = { prompt: 100_000, context: 24_000, output: 20_000, diff: 200_000, patchBytes: 10_000_000, fileBytes: 2_000_000, files: 200, frame: 32_000_000, images: 6, imageBytes: 4_000_000, /** One attached file that is not an image. */ attachBytes: 10_000_000, /** All attachments of a message. */ attachTotal: 12_000_000, shownBytes: 8_000_000, shown: 30 }

export const Id = z.string().min(1).max(128).regex(/^[A-Za-z0-9:_.-]+$/)
export const AdapterName = z.enum(['claude', 'codex'])
export type AdapterName = z.infer<typeof AdapterName>
export const Model = z.string().max(80).regex(/^[A-Za-z0-9._:\[\]\/-]+$/)

export const Effort = z.string().max(20).regex(/^[a-z]+$/)
/** plan: the agent may read and propose, but not change anything until its plan is approved. */
export const Mode = z.enum(['default', 'plan'])
export type Mode = z.infer<typeof Mode>
/** What a session may do without asking. edits: file edits in the project. all: everything. */
export const Permission = z.enum(['ask', 'edits', 'all'])
export type Permission = z.infer<typeof Permission>
export const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const
/** What is not one of these images is a plain file: kept as it is, never shown, and given to the agent as a path. */
export const FILE_TYPE = 'application/octet-stream'
export const Attachment = z.object({ id: Id, name: z.string().max(200), mime: z.enum([...IMAGE_TYPES, FILE_TYPE]), size: z.number() })
export type Attachment = z.infer<typeof Attachment>
export type ImageType = (typeof IMAGE_TYPES)[number]
export const isImage = (a: { mime: string }) => a.mime !== FILE_TYPE
/** Decided by content, never by file name or a claimed type. */
export function imageType(b: Uint8Array): ImageType | null {
  const at = (i: number, s: string) => [...s].every((c, n) => b[i + n] === c.charCodeAt(0))
  return at(0, '\x89PNG\r\n\x1a\n') ? 'image/png' : at(0, '\xff\xd8\xff') ? 'image/jpeg' : at(0, 'RIFF') && at(8, 'WEBP') ? 'image/webp' : at(0, 'GIF87a') || at(0, 'GIF89a') ? 'image/gif' : null
}
/** One spelling for an image path in Markdown, so the daemon and the browser agree on which file is meant. */
export function imageRef(src: string) { const s = src.replace(/^file:\/\/(localhost)?(?=\/)/i, ''); try { return decodeURIComponent(s) } catch { return s } }
export const Question = z.object({ question: z.string().max(2000), header: z.string().max(100), multiSelect: z.boolean(), options: z.array(z.object({ label: z.string().max(500), description: z.string().max(2000) })).max(8) })
export type Question = z.infer<typeof Question>
export const Usage = z.object({ contextTokens: z.number().nullish(), contextWindow: z.number().nullish(), outputTokens: z.number().nullish() })

export const Target = z.object({ machineId: Id, checkoutId: Id, profileId: Id, model: Model.nullish() })
export type Target = z.infer<typeof Target>

export const FileDiff = z.object({ path: z.string().max(4096), diff: z.string(), additions: z.number(), deletions: z.number() })
export type FileDiff = z.infer<typeof FileDiff>

export const RunOutcome = z.enum(['completed', 'failed', 'cancelled', 'interrupted'])
export type RunOutcome = z.infer<typeof RunOutcome>

const TargetLabel = z.object({ machine: z.string(), adapter: AdapterName, profile: z.string(), model: z.string().nullish(), simulated: z.boolean().optional() })
export type TargetLabel = z.infer<typeof TargetLabel>

/** Events a daemon may emit. Everything else in EventBody is written by the hub only. */
const daemonBodies = [
  z.object({ type: z.literal('run_started'), nativeId: z.string().max(200).nullish(), model: z.string().max(200).nullish() }),
  z.object({ type: z.literal('text'), item: z.string().max(200), delta: z.string().max(100_000), /** The tool call of the subagent that wrote it. */ parent: z.string().max(200).optional() }),
  z.object({ type: z.literal('tool_started'), item: z.string().max(200), name: z.string().max(200), summary: z.string().max(LIMITS.output), /** What the agent said it is for, in a few words. */ about: z.string().max(200).optional(), /** The tool call of the subagent that made it. */ parent: z.string().max(200).optional() }),
  z.object({
    type: z.literal('tool_finished'), item: z.string().max(200), status: z.enum(['completed', 'failed', 'declined']),
    output: z.string().max(LIMITS.output + 200).nullish(), exitCode: z.number().nullish(), files: z.array(FileDiff).max(LIMITS.files).nullish(),
  }),
  z.object({
    type: z.literal('approval_requested'), approvalId: Id, item: z.string().max(200).nullish(), tool: z.string().max(200),
    command: z.string().max(100_000), cwd: z.string().max(4096), reason: z.string().max(4000).nullish(), questions: z.array(Question).max(6).nullish(), canReply: z.boolean().optional(), expiresAt: z.number(),
  }),
  /** The agent has answered and waits for what it left running. Null: it works again. Only a state, not kept in the history. */
  z.object({ type: z.literal('background'), tasks: z.array(z.string().max(300)).max(20).nullable() }),
  /** All subagents that work now, also in the background. Only a state too. */
  z.object({ type: z.literal('agents'), agents: z.array(z.object({ id: z.string().max(200), name: z.string().max(300), /** Its type, such as Explore. */ kind: z.string().max(100).optional() })).max(50) }),
  /** A message was given to an agent that waited like that. The hub keeps it as a message of the user. */
  z.object({ type: z.literal('said'), actionId: Id, text: z.string().max(LIMITS.prompt) }),
  z.object({ type: z.literal('approval_resolved'), approvalId: Id, decision: z.enum(['allow', 'deny', 'expired', 'cancelled']), reply: z.string().max(8000).nullish() }),
  z.object({ type: z.literal('plan'), steps: z.array(z.object({ text: z.string().max(1000), status: z.enum(['pending', 'active', 'done']) })).max(100) }),
  z.object({
    type: z.literal('notice'), level: z.enum(['info', 'warn', 'error']), code: z.string().max(60), message: z.string().max(4000),
    recovery: z.string().max(1000).nullish(), resetsAt: z.number().nullish(),
  }),
  z.object({ type: z.literal('run_finished'), status: RunOutcome, error: z.string().max(4000).nullish(), nativeId: z.string().max(200).nullish(), durationMs: z.number().nullish(), usage: Usage.nullish() }),
] as const
/** An image the agent showed. item: the tool call it came from or, with src, the text that refers to it by that path. */
const image = { type: z.literal('image'), item: z.string().max(200), src: z.string().max(4096).optional() }
export const DaemonBody = z.discriminatedUnion('type', [...daemonBodies, z.object({ ...image, name: z.string().max(200), data: z.string().max(Math.ceil(LIMITS.shownBytes / 3) * 4) })])
export type DaemonBody = z.infer<typeof DaemonBody>

export const EventBody = z.discriminatedUnion('type', [
  ...daemonBodies,
  z.object({ type: z.literal('user_message'), text: z.string(), attachments: z.array(Attachment).optional(), mode: Mode.optional(), effort: Effort.nullish(), /** Not written by the user: the results of sub-sessions, a task from the session that started this one, or what lets the agent go on after a restart. */ from: z.enum(['subs', 'parent', 'restart']).optional() }),
  z.object({ ...image, file: Attachment }),
  z.object({ type: z.literal('boundary'), from: TargetLabel, to: TargetLabel, mode: z.enum(['native', 'portable']), context: z.string(), files: z.number(), provenance: z.string() }),
])
export type EventBody = z.infer<typeof EventBody>
export type ThreadEvent = { id: string; seq: number; runId: string | null; at: number; body: EventBody }

export const DaemonEvent = z.object({ n: z.number(), id: Id, runId: Id, threadId: Id, generation: z.number(), at: z.number(), body: DaemonBody })
export type DaemonEvent = z.infer<typeof DaemonEvent>

/** `older` models are listed apart. No `efforts` means the model has no such setting. */
export const ModelInfo = z.object({ id: Model, name: z.string().max(80), about: z.string().max(200).optional(), /** The full id an alias such as "opus" stands for. */ resolved: Model.optional(), efforts: z.array(Effort).max(10), older: z.boolean().optional() })
export type ModelInfo = z.infer<typeof ModelInfo>
/** `model`: counts only some of the use, such as one model, so reaching it does not stop the rest. */
export const LimitWindow = z.object({ label: z.string().max(100), percent: z.number().min(0).max(100), resetsAt: z.number().nullable(), model: z.literal(true).optional() })
export type LimitWindow = z.infer<typeof LimitWindow>
/** How much of the plan's limits an account has used. `account` is the same wherever that account is signed in. */
export const Limits = z.object({ at: z.number(), account: z.string().max(40).optional(), plan: z.string().max(60).optional(), windows: z.array(LimitWindow).max(12), /** Billed by use. */ unlimited: z.boolean().optional() })
export type Limits = z.infer<typeof Limits>
export const Profile = z.object({
  id: Id, label: z.string().max(60), adapter: AdapterName, simulated: z.boolean(),
  status: z.enum(['ready', 'signed_out', 'missing_cli', 'error', 'checking']), version: z.string().max(100).nullish(), fix: z.string().max(500).nullish(), models: z.array(Model).max(60), efforts: z.array(Effort).max(10),
  /** Describes `models`, and what runs when none is chosen. Absent on older daemons, and when the CLI did not say. */
  modelInfo: z.array(ModelInfo).max(60).optional(), defaultModel: ModelInfo.optional(),
  /** Absent on older daemons, and until the CLI has said. */
  limits: Limits.optional(),
  /** The login's default. Absent on daemons that predate session permissions. */
  permission: Permission.optional(),
})
export type Profile = z.infer<typeof Profile>
/** The login chosen last, of those that are here. `chosen` has their ids, the last one first. */
export const lastLogin = <T extends { id: string }>(here: T[], chosen: string[]) => { for (const id of chosen) { const l = here.find((x) => x.id === id); if (l) return l } }
/** The effort levels of one model, or of the default when none is chosen. */
export const effortsOf = (p: Profile, model?: string | null) => (model ? p.modelInfo?.find((m) => m.id === model) : p.defaultModel)?.efforts ?? p.efforts
/** One folder name, nothing that could lead elsewhere. */
export const ProjectName = z.string().trim().max(100).regex(/^[\p{L}\p{N}_][\p{L}\p{N} ._-]*$/u, 'Use letters, numbers, spaces, dots, dashes and underscores.')
/** A folder inside the projects folder, such as `code/games`. Empty for the projects folder itself. */
export const FolderPath = z.string().max(4096).refine((p) => !p || p.split('/').every((s) => s && !s.startsWith('.') && !s.includes('\0')), 'Not a folder inside the projects folder.')
export type Folder = { name: string; /** Already a project, so no other goes inside. */ repo: boolean }
export const Checkout = z.object({ id: Id, projectId: Id, project: z.string().max(100), path: z.string().max(4096), branch: z.string().max(300).nullish(), worktree: z.boolean(), /** What a worktree is called. */ name: z.string().max(100).optional(), /** When Git last changed something in it. */ activeAt: z.number().optional() })
export type Checkout = z.infer<typeof Checkout>
/** A branch or a worktree that an agent made by itself, and that is still there. */
export const Made = z.object({ thread: z.string().max(100), /** Of the worktree. Null for only a branch. */ path: z.string().max(4096).nullable(), branch: z.string().max(300).nullable() })
export type Made = z.infer<typeof Made>
/** In place of a checkout: the home directory, for sessions without a project. Any number may work there at once. */
export const HOME = 'home'
/** In place of a checkout: a new box. Once the session exists, its checkout is `box:` and the id of the session. */
export const BOX = 'box', BOX_HOME = '/home/agent'
export const boxOf = (threadId: string) => `${BOX}:${threadId}`
/** The session of a box, or null for any other checkout. */
export const inBox = (checkoutId: string) => checkoutId.startsWith(BOX + ':') ? checkoutId.slice(BOX.length + 1) : null
/** An address Git can clone: https, or ssh in either spelling. No options, no local paths, no login in it. */
export const RepoUrl = z.string().trim().max(400).regex(/^(https:\/\/[A-Za-z0-9.-]+(:\d+)?\/[\w.~@][\w.~:@\/-]*|ssh:\/\/(\w[\w.-]*@)?[A-Za-z0-9][A-Za-z0-9.-]*(:\d+)?\/[\w.~@][\w.~:@\/-]*|\w[\w.-]*@[A-Za-z0-9][A-Za-z0-9.-]*:[\w.~@][\w.~:@\/-]*)$/, 'not an address of a Git repository').refine((u) => !u.split(/[/:]/).includes('..'), 'not an address of a Git repository')
/** A container image, such as docker.io/library/node:26. */
export const ImageName = z.string().trim().max(300).regex(/^[a-z0-9][a-z0-9._\/:@-]*$/i)
/** What a box is made with. `key` names the SSH key for its repositories; `logins` limits which logins are in it, null is all. */
export const BoxSpec = z.object({ repos: z.array(RepoUrl).max(30), image: ImageName.nullable(), setup: z.string().max(4000), logins: z.array(Id).max(50).nullable(), key: Id })
export type BoxSpec = z.infer<typeof BoxSpec>
/** A repository in a box. `ahead`: commits that are on no remote. */
export const BoxRepo = z.object({ path: z.string().max(4096), branch: z.string().max(300).nullable(), changed: z.number(), ahead: z.number() })
export type BoxRepo = z.infer<typeof BoxRepo>
export const BoxState = z.object({ thread: z.string().max(100), running: z.boolean(), repos: z.array(BoxRepo).max(100), /** On which programs in it listen. */ ports: z.array(z.number().int()).max(50) })
export type BoxState = z.infer<typeof BoxState>
/** How far a daemon has come with installing the hub's version of itself. */
export const UpdateState = z.object({ state: z.enum(['installing', 'waiting', 'restarting', 'failed']), error: z.string().max(500).optional() })
export type UpdateState = z.infer<typeof UpdateState>
const Build = z.string().regex(/^[0-9a-f]{64}$/)
export const Inventory = z.object({ hostname: z.string().max(255), osUser: z.string().max(64), daemonVersion: z.string().max(40), profiles: z.array(Profile).max(50), checkouts: z.array(Checkout).max(500),
  /** Where new projects are created. Absent when the folder is missing and on daemons that predate finding projects. */
  folder: z.string().max(4096).optional(),
  /** Asks for `access`, and can send and receive boxes. */ access: z.boolean().optional(), moves: z.boolean().optional(),
  /** The home directory. Absent on daemons that cannot run sessions without a project. */
  home: z.string().max(4096).optional(),
  /** SHA-256 of the running client, and whether it can update itself. Absent on daemons that predate updates. */
  build: Build.optional(), selfUpdate: z.boolean().optional(), /** Can list and delete branches. */ branches: z.boolean().optional(), /** Can make worktrees. */ worktrees: z.boolean().optional(), /** Can list and delete all worktrees on the machine. */ trees: z.boolean().optional(), /** Worktrees have names, which can be chosen and changed. */ named: z.boolean().optional(), /** What sessions made by themselves. Absent on daemons that do not look for it. */ made: z.array(Made).max(500).optional(), /** Sessions can run in boxes. `why` says what is missing if not. Absent on daemons that predate them. */ boxes: z.object({ ready: z.boolean(), why: z.string().max(500).optional(), list: z.array(BoxState).max(1000), /** Can open a terminal in one. */ shell: z.boolean().optional() }).optional(), /** Can open a terminal. `sudo`: whether the daemon may gain privileges at all. */ terminal: z.object({ sudo: z.boolean() }).optional(), /** Can give agents the tools for sub-sessions. */ subs: z.boolean().optional(), /** Takes attached files that are not images. */ files: z.boolean().optional(), /** Can take a whole conversation along to another login. */ carry: z.boolean().optional(), update: UpdateState.optional() })
export type Inventory = z.infer<typeof Inventory>

// ---- git transfer ----
export const ChangedFile = z.object({ path: z.string(), additions: z.number().nullable(), deletions: z.number().nullable(), staged: z.boolean() })
export const UntrackedFile = z.object({ path: z.string(), size: z.number(), blocked: z.string().nullish() })
export const Inspection = z.object({
  projectId: Id, head: z.string().nullable(), branch: z.string().nullish(), files: z.array(ChangedFile), untracked: z.array(UntrackedFile),
  blockers: z.array(z.string()), patchBytes: z.number(), digest: z.string(),
})
export type Inspection = z.infer<typeof Inspection>
export const Bundle = z.object({
  projectId: Id, base: z.string().regex(/^[0-9a-f]{40,64}$/), staged: z.string(), unstaged: z.string(),
  untracked: z.array(z.object({ path: z.string().min(1).max(4096), executable: z.boolean(), data: z.string() })).max(LIMITS.files),
})
export type Bundle = z.infer<typeof Bundle>

// ---- hub -> daemon RPC ----
/** Said by either machine when the connection ended while a box was on its way. The other one often knows why. */
export const MOVE_BROKEN = 'The connection was lost while the box was on its way.'
// ---- branches ----
const Sha = z.string().regex(/^[0-9a-f]{40,64}$/)
export const BranchName = z.string().max(250).regex(/^[^-\x00-\x20\x7f~^:?*[\\][^\x00-\x20\x7f~^:?*[\\]*$/)
/** The commits are those the user saw. Null leaves that copy alone. */
export const BranchDelete = z.object({ name: BranchName, local: Sha.nullable(), remote: Sha.nullable(), force: z.boolean(), /** The worktree that goes with the local branch, as the user saw it. */ worktree: z.object({ path: z.string().max(4096), changed: z.number().int().min(0) }).nullish() })
export type BranchDelete = z.infer<typeof BranchDelete>
export type BranchCopy = { sha: string; /** "content": the changes are in the default branch, but as other commits. */ merged: 'yes' | 'content' | 'no' }
export type BranchView = {
  name: string; /** The default branch. */ base: boolean; local: BranchCopy | null; remote: BranchCopy | null; at: number; author: string; subject: string
  /** Against the default branch. */ ahead: number; behind: number; /** Commits only here, and only on the remote. */ unpushed: number; unpulled: number; /** The folder that has it checked out. */ usedIn: string | null
  /** Set when that folder is a worktree, which is deleted with the branch: its uncommitted changes, and why it has to stay. Missing from older daemons. */ tree?: { changed: number; why: string | null } | null
  /** Another branch or a tag here has the commits of the local copy. */ kept?: boolean
}
export type BranchList = { base: string | null; remote: string | null; /** Why the remote could not be asked. */ error: string | null; /** Older branches left out. */ more: number; branches: BranchView[] }
/** Whether deleting these copies leaves commits that are neither merged nor in the copy that stays. */
export const losesWork = (b: Pick<BranchView, 'local' | 'remote' | 'unpushed' | 'unpulled' | 'kept'>, local: boolean, remote: boolean) =>
  (local && b.local?.merged === 'no' && !b.kept && !(b.remote && !remote && !b.unpushed)) || (remote && b.remote?.merged === 'no' && !(b.local && !local && !b.unpulled))

export const TreeName = z.string().trim().min(1).max(60).regex(/^[^\p{Cc}]*$/u)
/** A worktree as the user saw it. `repo` and `path` are as listed, and `branch` is null when none is checked out. */
export const WorktreeDelete = z.object({ repo: z.string().min(1).max(4096), path: z.string().min(1).max(4096), branch: BranchName.nullable(), head: Sha, changed: z.number().int().min(0), /** Delete the branch too. */ withBranch: z.boolean(), /** Needed when commits or uncommitted changes would be lost. */ force: z.boolean() })
export type WorktreeDelete = z.infer<typeof WorktreeDelete>
/** A worktree on a machine, in any repository there. The folder of the repository itself is not one. */
export type TreeInfo = {
  /** The Git directory all worktrees of the repository share. */ repo: string; path: string; /** Missing when it was not made here. */ name?: string; project: string; /** The default branch of the repository. */ base: string | null
  branch: string | null; /** That branch is the default one, which always stays. */ isBase: boolean; head: string; subject: string; /** When the last commit was made. */ at: number
  merged: BranchCopy['merged']; /** Against the default branch. */ ahead: number; behind: number; /** Commits that are nowhere else once it is deleted, with its branch if it has one. */ loses: boolean
  /** Uncommitted files. */ changed: number; /** Why it cannot be deleted. */ why: string | null; /** The folder was deleted by hand, and only Git still lists it. */ missing: boolean; /** Commits were made in it. Without any, being merged says nothing about whether the work is done. Missing from older daemons. */ worked?: boolean
}
export type TreeList = { trees: TreeInfo[]; /** Left out, because there are too many. */ more: number; /** Left out, because JibJarb has nothing to do with them. Missing from older daemons, which list them. */ hidden?: number; /** What could not be read or asked. */ errors: string[] }
/** With the sessions that work in it. `others` counts those of other people which are not archived. */
export type WorktreeView = TreeInfo & { sessions: { id: string; title: string; archived: boolean; /** Its agent made this worktree, but the session itself is somewhere else. */ made?: boolean }[]; others: number; /** The user's project it belongs to. */ of?: { id: string; name: string } }
export type WorktreeList = Omit<TreeList, 'trees'> & { trees: WorktreeView[] }

/** How a new worktree is made ready: ignored files to bring along, and a command to run. */
export const WorktreeSetup = z.object({ copy: z.array(z.string().min(1).max(400)).max(50), command: z.string().max(4000) })
export type WorktreeSetup = z.infer<typeof WorktreeSetup>
/** What a new worktree of a folder could start from. `why` says why there can be none, `changed` counts uncommitted files, which stay behind. */
export type WorktreeLook = { why: string | null; branch: string | null; branches: string[]; changed: number | null }

/** How much terminal output may be under way before the program has to wait. */
export const TERM_WINDOW = 400_000
/** Names the terminal that someone has in the box of a session, where otherwise their id names the one on the machine. */
export const shellOf = (user: string, thread: string) => `${user}:${thread}`
const TermSize = { cols: z.number().int().min(2).max(1000), rows: z.number().int().min(1).max(500) }, TermIn = z.string().max(20_000), TermSeen = z.number().int().min(0)

/** `left`: committed but not merged, see `note`. `empty`: nothing was changed. */
export type SubMerge = { status: 'merged' | 'empty' | 'conflict' | 'left'; head: string; branch: string | null; files: number; conflicts: string[]; note: string | null }
/** What an agent can ask for through its tools. */
export const SubAsk = z.discriminatedUnion('tool', [
  z.object({ tool: z.literal('start_subsessions'), input: z.object({ tasks: z.array(z.object({ name: z.string().trim().min(1).max(80), prompt: z.string().trim().min(1).max(50_000) })).min(1).max(20), ignore_uncommitted: z.boolean().optional() }) }),
  z.object({ tool: z.literal('list_subsessions'), input: z.object({}) }),
  /** Not a tool of the agent: the process of a turn in a box asks for it by itself. The answer is an `Access` as JSON. */
  z.object({ tool: z.literal('access'), input: z.object({}) }),
  z.object({ tool: z.literal('message_subsession'), input: z.object({ name: z.string().trim().min(1).max(200), text: z.string().trim().min(1).max(50_000) }) }),
])
export type SubAsk = z.infer<typeof SubAsk>
/** What Git in a box may use, as the hub gives it to the process of a turn. It is kept in memory there, never written to a disk or a log, except for the tokens, which end by themselves. */
export const Access = z.object({
  /** ed25519 keys as PKCS#8 in base64. The box can only have something signed with them. */
  keys: z.array(z.object({ name: z.string().max(100), key: z.string().max(1000) })).max(10),
  /** One token can be for several repositories, but only of one account. */
  github: z.array(z.object({ /** owner/name, in lower case. */ repos: z.array(z.string().max(300)).max(500), token: z.string().max(10_000), until: z.number() })).max(30),
  /** Where these tokens are for, as in its addresses. */ host: z.string().max(300).optional(),
  /** What the user should know, such as a repository that GitHub access does not include. */
  notes: z.array(z.string().max(500)).max(30),
})
export type Access = z.infer<typeof Access>

/** Attached files that are not images, in base64. */
const Files = z.array(z.object({ name: z.string().max(200), data: z.string() })).max(LIMITS.images)
export const Rpc = {
  'run.start': z.object({
    runId: Id, threadId: Id, generation: z.number(), checkoutId: Id, profileId: Id, model: Model.nullish(), nativeId: z.string().max(200).nullish(),
    prompt: z.string().max(LIMITS.prompt + LIMITS.context + 5000), mode: Mode, effort: Effort.nullish(), permission: Permission.nullish(), /** The agent may start sub-sessions. */ tools: z.boolean().optional(),
    images: z.array(z.object({ name: z.string().max(200), mime: z.enum(IMAGE_TYPES), data: z.string() })).max(LIMITS.images), files: Files.optional(), /** With a checkout `box:…`. The box is made, or started again, as needed. */ box: BoxSpec.optional(),
  }),
  /** For an agent that waits for background tasks. Refused while it works. */
  'run.say': z.object({ runId: Id, generation: z.number(), actionId: Id, text: z.string().max(LIMITS.prompt), model: Model.nullish(), mode: Mode, effort: Effort.nullish(), images: z.array(z.object({ name: z.string().max(200), mime: z.enum(IMAGE_TYPES), data: z.string() })).max(LIMITS.images), files: Files.optional() }),
  'run.cancel': z.object({ runId: Id, generation: z.number() }),
  'run.permission': z.object({ runId: Id, generation: z.number(), permission: Permission.nullable() }),
  'runs.status': z.object({ runIds: z.array(Id).max(1000) }),
  'approval.resolve': z.object({ runId: Id, generation: z.number(), approvalId: Id, decision: z.enum(['allow', 'deny']), message: z.string().max(4000).nullish(), answers: z.record(z.string(), z.string().max(4000)).nullish() }),
  'files.search': z.object({ checkoutId: Id, query: z.string().max(200) }),
  /** `tree`: of a worktree that a session made by itself, instead. */
  'checkout.diff': z.object({ checkoutId: Id, tree: z.string().max(4096).optional() }),
  'handoff.inspect': z.object({ checkoutId: Id }),
  'handoff.check': z.object({ projectId: Id, base: z.string() }),
  'handoff.export': z.object({ checkoutId: Id, digest: z.string(), untracked: z.array(z.string()).max(LIMITS.files) }),
  'handoff.prepare': z.object({ handoffId: Id, bundle: Bundle }),
  'handoff.discard': z.object({ handoffId: Id }),
  /** Takes the agent's own record of a conversation along to another login of this machine. Without `copy` it only tells whether that is possible. */
  'handoff.carry': z.object({ from: Id, to: Id, nativeId: z.string().max(200), copy: z.boolean() }),
  /** `fetch` asks the remote first. */
  'branches.list': z.object({ checkoutId: Id, fetch: z.boolean() }),
  'branches.delete': BranchDelete.extend({ checkoutId: Id }),
  'worktree.look': z.object({ checkoutId: Id }),
  /** All worktrees on the machine. `fetch` asks the remotes first. */
  'worktrees.list': z.object({ fetch: z.boolean(), /** Folders sessions work in or projects start in. With it, only these and the worktrees made by JibJarb or its agents are listed. */ known: z.array(z.string().max(4096)).max(20_000).optional() }),
  'worktrees.delete': WorktreeDelete,
  /** Only what it is called: its folder and branch stay, because the agent finds its conversation by the folder. */
  'worktrees.rename': z.object({ path: z.string().min(1).max(4096), name: TreeName }),
  /** The same id gives the same worktree again. It is made ready by the first turn in it. `handoff.discard` takes back one that was never used. */
  'worktree.create': z.object({ id: Id, checkoutId: Id, name: z.string().max(200), /** What to call it. Without one it gets a friendly name. */ label: TreeName.optional(), /** It was deleted and comes back. */ again: z.boolean().optional(), from: BranchName.nullable(), setup: WorktreeSetup }),
  /** Commits the work in `child` and merges it into the checkout `into`. Without `merge` it only commits. */
  'sub.merge': z.object({ child: Id, into: Id, merge: z.boolean(), name: z.string().max(200) }),
  /** Deletes the worktree and branch of `child` if everything in it is in `into`. */
  'sub.tidy': z.object({ child: Id, into: Id }),
  /** Looks again in the background. The result arrives as an inventory. */
  'projects.scan': z.object({}),
  'folders.list': z.object({ path: FolderPath }),
  'folders.create': z.object({ name: ProjectName, in: FolderPath }),
  'projects.create': z.object({ name: ProjectName, in: FolderPath }),
  /** Each person has one terminal on a machine, which goes on without anyone looking. Opens it, or shows it again. What it says arrives as `term` frames, first all that is on the screen. */
  'terminal.open': z.object({ owner: Id, ...TermSize }),
  /** The same in the box of a session, which is started if need be. A request of its own, so that a daemon that does not know it can never open one on the machine instead. */
  'terminal.box': z.object({ owner: Id, thread: Id, ...TermSize }),
  /** Ends the terminals of everyone else, with all they started. Those in boxes are named by `shellOf`. */
  'terminal.keep': z.object({ owners: z.array(Id).max(10_000) }),
  /** The public half of the SSH key that boxes of this project use. Made on first use. */
  'box.key': z.object({ key: Id }),
  /** Deletes a box with its home. Without `force` only if nothing in it would be lost. */
  'box.delete': z.object({ thread: Id, force: z.boolean() }),
  /** Ends what runs in it and keeps its home. The next turn starts it again. */
  'box.stop': z.object({ thread: Id }),
  /** Deletes the boxes of all other sessions that are not running and would lose nothing. */
  'box.keep': z.object({ threads: z.array(Id).max(100_000) }),
  /** What `box.send` would send, about. Without a session only what there is room for. */
  'box.look': z.object({ thread: Id.optional() }),
  /** Packs the box of a session and sends it to the hub: `PUT /api/daemon/moves/<move>`. The box stays as it is. */
  'box.send': z.object({ thread: Id, move: Id }),
  /** Fetches it with `GET` from there into a new box, in place of one that is left here from before. */
  'box.receive': z.object({ thread: Id, move: Id, box: BoxSpec }),
  /** Ends either of them. A connection that only stands still would not tell. */
  'box.drop': z.object({ move: Id }),
  'profiles.check': z.object({}),
  'daemon.update': z.object({}),
} as const
export type RpcName = keyof typeof Rpc
export type RpcParams<K extends RpcName> = z.infer<(typeof Rpc)[K]>
export type RpcResult = {
  'run.start': { accepted: true }
  'run.say': { ok: true }
  'run.cancel': { ok: true }
  'run.permission': { ok: true }
  'runs.status': Record<string, 'running' | 'missing' | RunOutcome>
  'approval.resolve': { ok: true }
  'files.search': { files: string[] }
  'checkout.diff': { files: FileDiff[]; truncated: boolean; branch: string | null; head: string | null }
  'handoff.inspect': Inspection
  'handoff.check': { blockers: string[]; checkoutId: string | null }
  'handoff.export': Bundle
  'handoff.prepare': { checkoutId: string }
  'handoff.discard': { ok: true }
  'handoff.carry': { possible: boolean }
  'branches.list': BranchList
  'branches.delete': { error: string | null }
  'worktree.look': WorktreeLook
  'worktrees.list': TreeList
  'worktrees.delete': { error: string | null }
  'worktrees.rename': { ok: true }
  'worktree.create': { checkoutId: string }
  'sub.merge': SubMerge
  'sub.tidy': { gone: boolean; /** Why it stays, or what is left of it. */ why: string | null }
  'projects.scan': { ok: true }
  'folders.list': { folders: Folder[] }
  'folders.create': { ok: true }
  'projects.create': { checkoutId: string }
  'terminal.open': { created: boolean }
  'terminal.box': { created: boolean }
  'terminal.keep': { ok: true }
  'box.key': { publicKey: string }
  'box.delete': { gone: boolean; /** What would be lost. */ repos: BoxRepo[] }
  'box.stop': { ok: true }
  'box.keep': { ok: true }
  'box.look': { bytes: number; /** Folders that stay behind because they can be made again, such as node_modules. */ left: string[]; /** Bytes the disk has room for. */ free?: number }
  'box.send': { bytes: number; sha256: string }
  'box.receive': { bytes: number; sha256: string }
  'box.drop': { ok: true }
  'profiles.check': { ok: true }
  'daemon.update': { ok: true }
}

/** One connection to a port in a box. Data is base64. Each side may have PIPE_WINDOW bytes under way, which `pipe_seen` gives back. */
export const PIPE_WINDOW = 1_000_000
const Pipe = { id: Id }, PipeData = z.object({ t: z.literal('pipe_data'), ...Pipe, data: z.string().max(400_000) }), PipeSeen = z.object({ t: z.literal('pipe_seen'), ...Pipe, n: z.number().int().min(0) }), PipeEnd = z.object({ t: z.literal('pipe_end'), ...Pipe, /** Why it could not be opened, or broke. */ error: z.string().max(300).optional() })
/** `pipe_open` is answered with `pipe_ready`, or `pipe_end` with an error. */
const PipeOpen = z.object({ t: z.literal('pipe_open'), ...Pipe, thread: Id, port: z.number().int().min(1).max(65535) }), PipeReady = z.object({ t: z.literal('pipe_ready'), ...Pipe })
export type PipeToHub = z.infer<typeof PipeData> | z.infer<typeof PipeSeen> | z.infer<typeof PipeEnd> | z.infer<typeof PipeReady>
export type PipeToDaemon = z.infer<typeof PipeData> | z.infer<typeof PipeSeen> | z.infer<typeof PipeEnd> | z.infer<typeof PipeOpen>

export const ToHub = z.discriminatedUnion('t', [
  PipeData, PipeSeen, PipeEnd, PipeReady,
  z.object({ t: z.literal('hello'), protocol: z.number(), inventory: Inventory }),
  z.object({ t: z.literal('inventory'), inventory: Inventory }),
  z.object({ t: z.literal('events'), events: z.array(DaemonEvent).max(200) }),
  /** From an agent's tool, answered with `answer`. */
  z.object({ t: z.literal('ask'), id: Id, runId: Id, ask: SubAsk }),
  /** `reset`: what follows replaces the screen. `fresh`: the shell was started just now. */
  z.object({ t: z.literal('term'), owner: Id, data: z.string(), reset: z.boolean().optional(), fresh: z.boolean().optional() }),
  z.object({ t: z.literal('term_end'), owner: Id, code: z.number().nullable() }),
  z.object({ t: z.literal('res'), id: z.string(), ok: z.boolean(), data: z.unknown().optional(), error: z.string().max(2000).optional() }),
])
export type ToHub = z.infer<typeof ToHub>
export const ToDaemon = z.discriminatedUnion('t', [
  PipeOpen, PipeData, PipeSeen, PipeEnd,
  z.object({ t: z.literal('welcome'), protocol: z.number(), machineId: Id, build: Build.optional(), /** This hub accepts image events. */ images: z.boolean().optional(), /** This hub knows sub-sessions. */ subs: z.boolean().optional(), /** And `background`. */ background: z.boolean().optional(), /** And `agents`. */ agents: z.boolean().optional(), /** And the ask `access`. */ access: z.boolean().optional() }),
  z.object({ t: z.literal('answer'), id: Id, ok: z.boolean(), text: z.string().max(200_000) }),
  z.object({ t: z.literal('ack'), upTo: z.number() }),
  z.object({ t: z.literal('term_in'), owner: Id, data: TermIn }),
  z.object({ t: z.literal('term_size'), owner: Id, ...TermSize }),
  /** So much output was drawn. */
  z.object({ t: z.literal('term_seen'), owner: Id, n: TermSeen }),
  /** Nobody is looking any more. */
  z.object({ t: z.literal('term_leave'), owner: Id }),
  z.object({ t: z.literal('term_close'), owner: Id }),
  z.object({ t: z.literal('req'), id: z.string(), method: z.enum(Object.keys(Rpc) as [RpcName, ...RpcName[]]), params: z.unknown() }),
])
export type ToDaemon = z.infer<typeof ToDaemon>

// ---- schedules ----
/** On the clock of the schedule's time zone. Days count from Sunday, which is 0. */
export const ScheduleRule = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('days'), days: z.array(z.number().int().min(0).max(6)).min(1).max(7), time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/) }),
  z.object({ kind: z.literal('hours'), every: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4), z.literal(6), z.literal(8), z.literal(12)]), minute: z.number().int().min(0).max(59) }),
])
export type ScheduleRule = z.infer<typeof ScheduleRule>
/** The folder is the project's on that machine, or the home directory without one. Without a login, the project's own or any that is ready. */
export const ScheduleTarget = z.object({ machineId: z.string().uuid(), profileId: Id.nullable(), model: Model.nullable() })
export type ScheduleTarget = z.infer<typeof ScheduleTarget>
export const ScheduleEdit = z.object({
  projectId: z.string().uuid().nullable(), name: z.string().trim().min(1).max(100), prompt: z.string().trim().min(1).max(20_000), rule: ScheduleRule, zone: z.string().max(60), targets: z.array(ScheduleTarget).min(1).max(20),
  permission: Permission.nullable(), /** Archives the previous session once a new one starts, if it completed and nobody wrote in it. */ tidy: z.boolean(), enabled: z.boolean(),
})
export type ScheduleEdit = z.infer<typeof ScheduleEdit>
export type ScheduleRun = { id: string; at: number; machineId: string; status: 'pending' | 'started' | 'failed'; threadId: string | null; error: string | null; /** Of the turn it started. */ outcome: RunStatus | null }
export type ScheduleView = ScheduleEdit & { id: string; project: string | null; nextAt: number; runs: ScheduleRun[] }

// ---- browser API shapes ----
export type RunStatus = 'dispatching' | 'running' | 'unknown' | 'rejected' | 'quarantined' | RunOutcome
export const Place = z.enum(['box', 'machine'])
export type Place = z.infer<typeof Place>
/** What new sessions in a project start with. A session may use something else and still belong to it. */
/** How a user's boxes reach Git repositories. */
export type GitView = {
  /** The key of the user, for any host. The same on all machines. */ publicKey: string
  github: { /** Whether an administrator has set JibJarb up at GitHub. */ app: boolean; /** The name there. Null is not connected. */ login: string | null; /** Where to choose repositories, null without an app. */ installUrl: string | null; /** Why it does not work at the moment. */ problem: string | null }
  /** Accounts at other hosts. */ hosts: ForgeView[]
}
export const ForgeKind = z.enum(['gitlab', 'forgejo', 'gitea'])
export type ForgeKind = z.infer<typeof ForgeKind>
/** An account at GitLab, Forgejo or Gitea. */
export type ForgeView = {
  id: string; kind: ForgeKind; url: string; login: string; /** The host, and port if it is not 22, that its repositories have over SSH. Null until one was seen. */ ssh: string | null
  /** Whether the key of the user is in the account there, as far as JibJarb added it. */ keyed: boolean; /** When the token ends, if the host says it. */ endsAt: number | null; /** Why it does not work at the moment. */ problem: string | null
}
export type GitHubRepo = { /** owner/name */ name: string; url: string; private: boolean; /** Whether the user may push to it. */ push: boolean; updatedAt: number }

export type ProjectView = {
  id: string; name: string; /** Shared by all clones of the repository. */ key: string; createdAt: number; machineId: string; checkoutId: string; path: string
  /** Null leaves the choice to the session. */ profileId: string | null; model: string | null; permission: Permission | null; /** New sessions get a worktree of their own. */ worktree: boolean; /** Run in a new worktree. */ setup: string; /** Ignored files a new worktree gets, one on each line. */ copy: string; /** How many sub-sessions of one session work at a time. */ parallel: number; /** Has no sessions, so it can be removed. */ empty: boolean
  /** Where its sessions run: each in a box of its own, or directly on the machine. */ place: Place; /** Cloned into each box. */ repos: string[]; /** Null is the one that comes with JibJarb. */ image: string | null; /** The logins its boxes get. Null is all of the machine. */ logins: string[] | null; /** Has an SSH key of its own, which its boxes get instead of the one of the user. */ ownKey: boolean
}
/** One task of a session that was split up. `left`: done, but not merged. Without a session it has not started, or the session was deleted. */
export type Pending = { id: string; text: string; attachments: Attachment[]; /** Why it was not sent. */ paused: string | null; /** The agent has it and reads it at its next step. */ given: boolean }
export type SubView = { id: string; name: string; threadId: string | null; status: 'queued' | 'running' | 'finished' | 'merged' | 'empty' | 'conflict' | 'left' | 'failed' | 'stopped'; note: string | null; /** The parent knows the result. */ told: boolean }
export type ThreadSummary = {
  id: string; title: string; /** Null without a project. */ project: string | null; projectId: string | null; pinned: boolean; archived: boolean; updatedAt: number
  target: Target; label: TargetLabel; path: string; branch: string | null; /** Works in a worktree. */ worktree: boolean; /** Runs in a box of its own. */ box: boolean; /** Where its previews are, with {port} in place of the port. Null without a box or if the hub has no address for them. */ preview: string | null; permission: Permission | null
  run: { id: string; status: RunStatus; startedAt: number; /** It has answered, and waits for these. */ background: string[] | null; /** Subagents that work now. */ agents: { id: string; name: string; kind?: string }[] } | null; waiting: boolean; lastStatus: RunStatus | null; contextPending: boolean; seq: number; /** The last turn was cut short by a restart and goes on by itself. */ resumes: boolean; /** Started by a schedule. */ scheduled: boolean; /** The session that started this one. */ parentId: string | null; subs: SubView[]; /** Its worktree was deleted after merging, and comes back with the next message. */ tidied: boolean
  /** Follow-ups the agent has not read. */ pending: Pending[]
}
/** What the home page says about a session: what it asks, what it said last, what it does now, and what its last turn changed. */
export type Glance = { id: string; ask: Extract<EventBody, { type: 'approval_requested' }> | null; said: string; now: { name: string; summary: string; about?: string; at: number } | null; step: { n: number; of: number; text: string } | null; files: number; additions: number; deletions: number }
export type MachineView = { id: string; name: string; online: boolean; revoked: boolean; lastSeen: number | null; fingerprint: string; inventory: Inventory | null; granted: boolean; /** The user may run sessions directly on it, and not only in boxes. */ direct: boolean
  /** Set while the machine runs another version than the hub serves. manual: it cannot update itself. */
  update: { state: UpdateState['state'] | 'manual'; error?: string } | null }
export type HandoffPreview = {
  id: string; mode: 'native' | 'portable'; sameHost: boolean; from: TargetLabel; to: TargetLabel; blockers: string[]; context: string; omitted: string[]
  inspection: Inspection | null; destination: string; crosses: string[]; /** Of a box that moves to another machine: its size, and the folders that stay behind because they can be made again. */ box?: { bytes: number; left: string[] }
}
export type ToBrowser =
  | { t: 'events'; threadId: string; events: ThreadEvent[]; caughtUp?: boolean; /** Only the recent part was asked for, and there is more before it. */ more?: boolean }
  /** `threadId`: in the box of that session, and not on the machine itself. */
  | { t: 'term'; machineId: string; threadId?: string; data: string; reset?: boolean; fresh?: boolean } | { t: 'term_end'; machineId: string; threadId?: string; code: number | null }
  /** Not shown here any more: it was opened elsewhere, the machine is offline, or it could not be opened. */
  | { t: 'term_gone'; machineId: string; threadId?: string; why: 'taken' | 'offline' | 'error'; message?: string }
  | { t: 'state' } | { t: 'removed'; threadId: string } | { t: 'signed_out' }
const Shell = { machineId: z.uuid(), threadId: z.uuid().optional() }
export const FromBrowser = z.discriminatedUnion('t', [
  z.object({ t: z.literal('subscribe'), threadId: Id, after: z.number().int().min(0), /** Without anything yet, only the recent turns are needed. */ recent: z.boolean().optional() }),
  z.object({ t: z.literal('unsubscribe'), threadId: Id }),
  z.object({ t: z.literal('term_open'), ...Shell, ...TermSize }), z.object({ t: z.literal('term_in'), ...Shell, data: TermIn }), z.object({ t: z.literal('term_size'), ...Shell, ...TermSize }),
  z.object({ t: z.literal('term_seen'), ...Shell, n: TermSeen }), z.object({ t: z.literal('term_leave'), ...Shell }), z.object({ t: z.literal('term_close'), ...Shell }),
])
export type FromBrowser = z.infer<typeof FromBrowser>
