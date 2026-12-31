import { build } from 'esbuild'
import { build as vite } from 'vite'
import { createHash } from 'node:crypto'
import { chmodSync, cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
process.env.NODE_ENV = 'production' // a caller's test or dev environment must not change what ships
const root = new URL('..', import.meta.url).pathname, d = root + 'dist/'
rmSync(d, { recursive: true, force: true }); mkdirSync(d + 'download', { recursive: true })
const sdk = JSON.parse(readFileSync(root + 'node_modules/@anthropic-ai/claude-agent-sdk/package.json')).version
// Named in the daemon's bundle, so a new SDK or installer also counts as a new build and reaches machines.
const installer = createHash('sha256').update(readFileSync(root + 'deploy/install.sh')).digest('hex').slice(0, 16)
const common = { bundle: true, platform: 'node', target: 'node24', format: 'esm', logLevel: 'warning', legalComments: 'linked', banner: { js: "import{createRequire as __cr}from'node:module';const require=__cr(import.meta.url);" } }
await Promise.all([
  build({ ...common, entryPoints: [root + 'packages/hub/main.ts'], outfile: d + 'hub/hub.mjs', external: ['pg-native', 'bufferutil', 'utf-8-validate'] }),
  build({ ...common, entryPoints: [root + 'packages/daemon/main.ts'], outfile: d + 'download/sessions.mjs', footer: { js: `// claude-agent-sdk ${sdk}, installer ${installer}` }, external: ['@anthropic-ai/claude-agent-sdk', 'bufferutil', 'utf-8-validate'] }),
  vite({ configFile: root + 'packages/web/vite.config.ts', logLevel: 'warn' }),
])
cpSync(root + 'packages/hub/migrations', d + 'hub/migrations', { recursive: true })
for (const f of ['install.sh', 'uninstall.sh']) writeFileSync(d + 'download/' + f, readFileSync(root + 'deploy/' + f, 'utf8').replaceAll('__SDK__', sdk))
chmodSync(d + 'download/sessions.mjs', 0o755)
