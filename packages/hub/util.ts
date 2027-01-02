import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { HTTPException } from 'hono/http-exception'
export const sha = (s: string) => createHash('sha256').update(s).digest('hex')
export const token = (n = 32) => randomBytes(n).toString('base64url')
export const fail = (status: 400 | 401 | 403 | 404 | 409 | 410 | 413 | 429 | 502 | 503, message: string): never => { throw new HTTPException(status, { message }) }
const key = (secret: string) => createHash('sha256').update('sessions-token-key:' + secret).digest()
export function seal(secret: string, text: string) {
  const iv = randomBytes(12), c = createCipheriv('aes-256-gcm', key(secret), iv)
  const body = Buffer.concat([c.update(text, 'utf8'), c.final()])
  return Buffer.concat([iv, c.getAuthTag(), body]).toString('base64')
}
export function unseal(secret: string, data: string) {
  const b = Buffer.from(data, 'base64'), d = createDecipheriv('aes-256-gcm', key(secret), b.subarray(0, 12))
  d.setAuthTag(b.subarray(12, 28))
  return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8')
}
/** Small fixed-window limiter for the unauthenticated endpoints. */
export function limiter(max: number, windowMs: number) {
  const hits = new Map<string, { n: number; until: number }>()
  return (k: string) => {
    const now = Date.now()
    if (hits.size > 10_000) for (const [h, v] of hits) if (v.until < now) hits.delete(h)
    const e = hits.get(k)
    if (!e || e.until < now) { hits.set(k, { n: 1, until: now + windowMs }); return true }
    return ++e.n <= max
  }
}
/** Stops waiting, not the work: what it finds can still be kept for the next time. */
export function within<T>(ms: number, p: Promise<T>, message: string): Promise<T> {
  let t: NodeJS.Timeout
  return Promise.race([p, new Promise<never>((_, no) => { t = setTimeout(() => no(new HTTPException(503, { message })), ms) })]).finally(() => clearTimeout(t))
}
