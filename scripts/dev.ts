// Local development: throwaway database, local sign-in page, hub and two daemons with SIMULATED providers. Everything is deleted on exit.
import { world } from '../tests/fixture.ts'
const w = await world({ machines: ['snotrock', 'brainrock'], hub: { SWEEP_SECONDS: '10' } })
console.log(`\nOpen ${w.origin} and sign in as Derek (administrator), Alex or Sam.\nProviders are SIMULATED. Try a message such as:\n  Fix the channel\n  !write notes.txt hello\n  !run ls\nCtrl-C stops and deletes everything.`)
for (const s of ['SIGINT', 'SIGTERM'] as const) process.once(s, () => void w.close().then(() => process.exit(0)))
