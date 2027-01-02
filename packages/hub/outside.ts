import { lookup as resolve } from 'node:dns'
import { request as http } from 'node:http'
import { request as https } from 'node:https'
import { BlockList, isIP, type LookupFunction } from 'node:net'

/** Requests to addresses that users enter. The hub can reach more than they can, such as other services on its server, so where a request really goes is checked at the moment it connects. */
const never = new BlockList(), near = new BlockList()
// What clouds tell their servers about themselves, often with passwords, is at such addresses, and nothing else is.
for (const [a, n, f] of [['0.0.0.0', 8, 'ipv4'], ['169.254.0.0', 16, 'ipv4'], ['224.0.0.0', 3, 'ipv4'], ['100.100.100.200', 32, 'ipv4'], ['192.0.0.0', 24, 'ipv4'], ['::', 128, 'ipv6'], ['fe80::', 10, 'ipv6'], ['ff00::', 8, 'ipv6'], ['fd00:ec2::', 32, 'ipv6'], ['2002::', 16, 'ipv6']] as const) never.addSubnet(a, n, f)
for (const [a, n, f] of [['10.0.0.0', 8, 'ipv4'], ['172.16.0.0', 12, 'ipv4'], ['192.168.0.0', 16, 'ipv4'], ['100.64.0.0', 10, 'ipv4'], ['127.0.0.0', 8, 'ipv4'], ['198.18.0.0', 15, 'ipv4'], ['::1', 128, 'ipv6'], ['fc00::', 7, 'ipv6']] as const) near.addSubnet(a, n, f)
export const place = (ip: string): 'never' | 'near' | 'open' => {
  // How networks with only IPv6 reach the others: the address is at the end.
  const v4 = ip.match(/^64:ff9b::(?:([0-9a-f]{1,4}):)?([0-9a-f]{1,4})$/i); if (v4) { const a = parseInt(v4[1] ?? '0', 16), b = parseInt(v4[2]!, 16); return place([a >> 8, a & 255, b >> 8, b & 255].join('.')) }
  const f = isIP(ip) === 6 ? 'ipv6' : 'ipv4'; return never.check(ip, f) ? 'never' : near.check(ip, f) ? 'near' : 'open'
}

/** `code` is one of ours, or the one of Node. */
export class OutsideError extends Error { constructor(readonly code: string) { super(code) } }
/** `total`: how many there are in all, if the host says it. */
export type Reply = { status: number; data: any; total: number | null; next: string | null }
type Options = { method?: string; headers?: Record<string, string>; body?: object; /** May be in a private network, also without https. */ near: boolean; time: number; max?: number }

/** Follows no redirects, as the token would go along. */
export function ask(url: string, o: Options): Promise<Reply> {
  const u = new URL(url), host = u.hostname.replace(/^\[|\]$/g, ''), plain = u.protocol === 'http:', body = o.body && JSON.stringify(o.body)
  const wrong = (ip: string) => { const p = place(ip); return p === 'never' ? 'NEVER' : p === 'near' && !o.near ? 'NEAR' : p === 'open' && plain ? 'PLAIN' : null }
  const lookup: LookupFunction = (name, opts, done) => resolve(name, { ...opts, all: true }, (e, l) => {
    if (e) return done(e, '', 0)
    const bad = l.map((x) => wrong(x.address)).find((x) => x); if (bad || !l.length) return done(new OutsideError(bad ?? 'ENOTFOUND'), '', 0)
    if (opts.all) done(null, l); else done(null, l[0]!.address, l[0]!.family)
  })
  return new Promise((ok, no) => {
    if (!plain && u.protocol !== 'https:') return no(new OutsideError('PLAIN'))
    const bad = isIP(host) && wrong(host); if (bad) return no(new OutsideError(bad)) // for those, nothing is looked up
    const r = (plain ? http : https)(u, { method: o.method ?? 'GET', agent: false, lookup, signal: AbortSignal.timeout(o.time), headers: { accept: 'application/json', 'user-agent': 'JibJarb', ...o.headers, ...(body ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) } : {}) } }, (res) => {
      const parts: Buffer[] = []; let size = 0
      res.on('data', (b: Buffer) => { size += b.length; if (size > (o.max ?? 20_000_000)) res.destroy(new OutsideError('SIZE')); else parts.push(b) }); res.on('error', no)
      res.on('end', () => { let data: any = null; try { data = JSON.parse(Buffer.concat(parts).toString()) } catch { /* not an answer of an API */ } const n = Number(res.headers['x-total-count'] ?? res.headers['x-total'] ?? NaN); ok({ status: res.statusCode!, data, total: Number.isSafeInteger(n) ? n : null, next: String(res.headers['x-next-page'] ?? '') || null }) })
    })
    r.on('error', no); r.end(body)
  })
}
