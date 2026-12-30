import { z } from 'zod'
const bool = z.string().optional().transform((v) => v === '1' || v === 'true')
const Env = z.object({
  DATABASE_URL: z.string(), PUBLIC_URL: z.string().url(), PORT: z.coerce.number().default(8080), HOST: z.string().default('0.0.0.0'),
  SESSION_SECRET: z.string().min(32), OIDC_ISSUER: z.string().url(), OIDC_CLIENT_ID: z.string(), OIDC_CLIENT_SECRET: z.string().min(1),
  OIDC_SCOPES: z.string().default('openid profile email'), OIDC_GROUPS_CLAIM: z.string().default('groups'),
  OIDC_ALLOW_HTTP: bool, INITIAL_ADMIN_SUBJECT: z.string().min(1), ADMIN_CONTACT: z.string().default('your Sessions administrator'),
  CLAIMS_REFRESH_SECONDS: z.coerce.number().min(1).default(600), GROUPS_TTL_SECONDS: z.coerce.number().min(1).default(43200),
  SESSION_TTL_SECONDS: z.coerce.number().default(2592000), RPC_TIMEOUT_MS: z.coerce.number().default(20000), SWEEP_SECONDS: z.coerce.number().default(30),
  WEB_DIR: z.string().optional(), DOWNLOAD_DIR: z.string().optional(), MIGRATIONS_DIR: z.string().optional(), TRUST_PROXY: bool,
})
export type Config = z.infer<typeof Env> & { secure: boolean; origin: string }
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const r = Env.safeParse(env)
  if (!r.success) throw new Error('Invalid configuration:\n' + r.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n'))
  const u = new URL(r.data.PUBLIC_URL)
  if (u.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(u.hostname)) throw new Error('PUBLIC_URL must use https outside localhost')
  return { ...r.data, secure: u.protocol === 'https:', origin: u.origin }
}
