import { execFileSync } from 'node:child_process'
export default () => { execFileSync(process.execPath, ['scripts/build.mjs'], { cwd: new URL('..', import.meta.url).pathname, stdio: 'inherit' }) }
