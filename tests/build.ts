import { execFileSync } from 'node:child_process'
import { able, haveImage } from './machine.ts'
export default () => { execFileSync(process.execPath, ['scripts/build.mjs'], { cwd: new URL('..', import.meta.url).pathname, stdio: 'inherit' }); if (able) haveImage() }
