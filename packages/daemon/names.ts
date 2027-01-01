import { existsSync } from 'node:fs'
import { join } from 'node:path'

const FIRST = 'amber ample bold brave breezy bright brisk calm clever cosy crisp dapper daring eager early fair fancy fleet fond gentle glad golden grand handy happy hardy humble jolly keen kind light lively lucky lunar mellow merry misty neat nimble noble plucky polite proud quick quiet rapid rosy silver sleek snug solar steady sunny swift tidy vivid warm wise witty zesty'.split(' ')
const SECOND = 'acorn alder badger beacon beaver birch bison brook canyon cedar cobra comet condor coral crane dingo dolphin eagle falcon fern finch fjord fox gecko glacier harbor hare hazel heron ibex island jay kestrel koala lagoon lark lemur lynx maple marten meadow moose newt ocelot orca osprey otter owl panda pebble pine puffin quail raven reef robin salmon seal sparrow spruce tapir tiger walrus willow wren yak'.split(' ')
const any = (l: string[]) => l[Math.floor(Math.random() * l.length)]!
/** Short and easy to say, such as brisk-otter. */
export const friendly = () => `${any(FIRST)}-${any(SECOND)}`
/** As a name for folders and branches. */
export const slug = (s: string) => s.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40).replace(/^-+|-+$/g, '') || 'worktree'

/** A name that no worktree has or had, as `take` says, which also keeps it. Conversations are bound to their folder, so none is used again. */
export async function choose(root: string, wanted: string | undefined, branch: (name: string) => Promise<boolean>, take: (folder: string, name: string) => boolean): Promise<string> {
  for (let i = 1; ; i++) {
    const name = wanted ?? friendly(), base = slug(name), folder = i > 1 && (wanted || i > 50) ? `${base}-${i}` : base
    if (!existsSync(join(root, folder)) && !(await branch(folder)) && take(folder, wanted ?? folder)) return folder
  }
}
