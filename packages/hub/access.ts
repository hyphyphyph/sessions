import type { Config } from './config.ts'
import type { Db } from './db.ts'
import { fail } from './util.ts'

/** What the boxes of a user may use for Git: SSH keys, and GitHub. See docs/access.md. */
export class GitAccess {
  constructor(private cfg: Config, private db: Db) {}
  /** For a turn that runs in a box on this machine. Returns an `Access` as JSON. */
  async ask(_machineId: string, _runId: string): Promise<string> { return fail(503, 'Not built yet.') }
}
