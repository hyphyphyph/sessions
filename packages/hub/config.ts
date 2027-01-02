import { z } from 'zod'
const bool = z.string().optional().transform((v) => v === '1' || v === 'true')
const Env = z.object({
  DATABASE_URL: z.string(), PUBLIC_URL: z.string().url(), PORT: z.coerce.number().default(8080), HOST: z.string().default('0.0.0.0'),
  SESSION_SECRET: z.string().min(32), OIDC_ISSUER: z.string().url(), OIDC_CLIENT_ID: z.string(), OIDC_CLIENT_SECRET: z.string().min(1),
  OIDC_SCOPES: z.string().default('openid profile email'), OIDC_GROUPS_CLAIM: z.string().default('groups'),
  OIDC_ALLOW_HTTP: bool, INITIAL_ADMIN_SUBJECT: z.string().min(1), ADMIN_CONTACT: z.string().default('your JibJarb administrator'),
  CLAIMS_REFRESH_SECONDS: z.coerce.number().min(1).default(600), GROUPS_TTL_SECONDS: z.coerce.number().min(1).default(43200),
  SESSION_TTL_SECONDS: z.coerce.number().default(2592000), RPC_TIMEOUT_MS: z.coerce.number().default(20000), SWEEP_SECONDS: z.coerce.number().default(30),
  WEB_DIR: z.string().optional(), DOWNLOAD_DIR: z.string().optional(), MIGRATIONS_DIR: z.string().optional(), TRUST_PROXY: bool,
  /** Previews of what runs in boxes are at `<port>-<name>.` and this. Without it there are none. */
  PREVIEW_HOST: z.string().trim().toLowerCase().refine((h) => !h || h.length < 180 && /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/.test(h), 'must be only the name of a host, such as preview.example.com').transform((h) => h || undefined).optional(),
  /** Where GitHub is. Only for GitHub Enterprise and for tests. */
  GITHUB_URL: z.string().trim().default('').transform((u) => u || 'https://github.com'), GITHUB_API_URL: z.string().trim().default(''),
})
export type Config = z.infer<typeof Env> & { secure: boolean; origin: string }
/** Secrets are sent there, so never without https. Returned without a slash at the end. */
function github(name: string, v: string, path: boolean) {
  let u: URL; try { u = new URL(v) } catch { throw new Error(`${name} must be an address such as https://github.example.com`) }
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(u.hostname))) throw new Error(`${name} must use https outside localhost`)
  if (u.username || u.password || u.search || u.hash || (!path && u.pathname !== '/')) throw new Error(`${name} must be only the address, such as https://github.example.com`)
  return (u.origin + u.pathname).replace(/\/+$/, '')
}
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const r = Env.safeParse(env)
  if (!r.success) throw new Error('Invalid configuration:\n' + r.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n'))
  const u = new URL(r.data.PUBLIC_URL)
  if (u.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(u.hostname)) throw new Error('PUBLIC_URL must use https outside localhost')
  const p = r.data.PREVIEW_HOST, h = u.hostname
  // A page in a preview could otherwise act as the app, or the app would be taken for a preview.
  if (p && (h === p || h.endsWith('.' + p))) throw new Error('PREVIEW_HOST must not be the host of PUBLIC_URL, nor above it')
  if (p && u.protocol !== 'https:' && !p.endsWith('.localhost')) throw new Error('PREVIEW_HOST must be below localhost if PUBLIC_URL does not use https')
  const gh = github('GITHUB_URL', r.data.GITHUB_URL, false), on = new URL(gh).hostname
  // As GitHub has it on its own site, for companies with data residency, and on a server of one's own.
  const api = github('GITHUB_API_URL', r.data.GITHUB_API_URL || (on === 'github.com' || on.endsWith('.ghe.com') ? `https://api.${on}` : gh + '/api/v3'), true)
  return { ...r.data, GITHUB_URL: gh, GITHUB_API_URL: api, secure: u.protocol === 'https:', origin: u.origin }
}
