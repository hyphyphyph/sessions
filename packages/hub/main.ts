import { loadConfig } from './config.ts'
import { startHub } from './server.ts'
try {
  const hub = await startHub(loadConfig())
  for (const s of ['SIGINT', 'SIGTERM'] as const) process.once(s, () => { void hub.close().then(() => process.exit(0)) })
} catch (e: any) { console.error(e.message); process.exit(1) }
