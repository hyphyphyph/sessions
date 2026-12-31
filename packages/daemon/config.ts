import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, watchFile, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { z } from 'zod'
import { AdapterName, Id } from '../protocol/index.ts'

export const VERSION = '0.1.0'
export const CONFIG_DIR = process.env.SESSIONS_CONFIG_DIR ?? join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'sessions')
export const DATA_DIR = process.env.SESSIONS_DATA_DIR ?? join(process.env.XDG_DATA_HOME ?? join(homedir(), '.local/share'), 'sessions')
/** Deterministic simulators exist only for tests and development, and every surface labels them. */
export const SIMULATE = process.env.SESSIONS_SIMULATE === '1'

export const LocalProfile = z.object({
  id: Id, label: z.string().min(1).max(60), adapter: AdapterName, configDir: z.string(), command: z.string(),
  /** subscription: refuse to run if the CLI reports API-key authentication. */
  auth: z.enum(['subscription', 'api-key']).default('subscription'),
  /** Claude: default | acceptEdits | plan. Codex: untrusted | on-request. Bypass modes are intentionally not accepted. */
  permission: z.enum(['default', 'acceptEdits', 'plan', 'untrusted', 'on-request']).optional(),
  simulated: z.boolean().default(false),
})
export type LocalProfile = z.infer<typeof LocalProfile>
export const LocalProject = z.object({ id: Id, projectId: Id, label: z.string().min(1).max(100), root: z.string() })
export type LocalProject = z.infer<typeof LocalProject>
const Config = z.object({ hub: z.string().url().optional(), machineId: Id.optional(), name: z.string().optional(), profiles: z.array(LocalProfile).default([]), projects: z.array(LocalProject).default([]), /** Where projects are found and created. The home directory if absent. */ folder: z.string().optional() })
export type Config = z.infer<typeof Config>

const file = join(CONFIG_DIR, 'config.json'), cred = join(CONFIG_DIR, 'credential')
export function loadConfig(): Config { return Config.parse(existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {}) }
function writePrivate(path: string, text: string) {
  mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 })
  writeFileSync(path + '.tmp', text, { mode: 0o600 }); chmodSync(path + '.tmp', 0o600); renameSync(path + '.tmp', path)
}
export const saveConfig = (c: Config) => writePrivate(file, JSON.stringify(c, null, 2) + '\n')
/** Polls by path, because every save replaces the file. A deleted or invalid file leaves the current configuration in place. */
export function watchConfig(changed: (c: Config) => void) {
  watchFile(file, { interval: 1000 }, (now) => {
    if (!now.mtimeMs) return
    let next; try { next = loadConfig() } catch (e: any) { return console.error('Ignored an invalid config.json:', e.issues ? e.issues.map((i: any) => `${i.path.join('.')}: ${i.message}`).join('; ') : e.message) }
    changed(next)
  })
}
export const saveCredential = (s: string) => writePrivate(cred, s)
export const loadCredential = () => existsSync(cred) ? readFileSync(cred, 'utf8').trim() : undefined
export const expand = (p: string) => resolve(p.replace(/^~(?=\/|$)/, homedir()))
