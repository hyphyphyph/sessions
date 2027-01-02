import { createPrivateKey, createPublicKey, sign, type KeyObject } from 'node:crypto'
import { chmodSync, closeSync, openSync, rmSync } from 'node:fs'
import { createServer, type Server, type Socket } from 'node:net'
import { join } from 'node:path'

// The part of the protocol of ssh-agent that Git needs: https://datatracker.ietf.org/doc/html/draft-ietf-sshm-ssh-agent
const FAILURE = 5, LIST = 11, KEYS = 12, SIGN = 13, SIGNED = 14, TYPE = 'ssh-ed25519'
/** The same bound as in OpenSSH. Whoever sends more, opens more connections or says nothing for so long is cut off: a box is not trusted. */
const MOST = 256 * 1024, MAX = 64, IDLE = 2 * 60_000
/** What comes before the 32 bytes of an ed25519 key in PKCS#8. */
const PKCS8 = Buffer.from('302e020100300506032b657004220420', 'hex')
type Key = { blob: Buffer; name: string; key: KeyObject }

const str = (d: Buffer | string) => { const b = Buffer.from(d as string), n = Buffer.alloc(4); n.writeUInt32BE(b.length); return Buffer.concat([n, b]) }
const num = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b }
/** Reads fields one after the other. Throws where there is less than announced. */
class Fields {
  private at = 0
  constructor(private b: Buffer) {}
  num() { const n = this.b.readUInt32BE(this.at); this.at += 4; return n }
  take(n: number) { if (n > this.b.length - this.at) throw new Error('Too short'); return this.b.subarray(this.at, this.at += n) }
  str() { return this.take(this.num()) }
}

/** A key as the hub gives it, PKCS#8 in base64. Null for anything but ed25519. Never says what was wrong: that could quote the key. */
export function readKey(name: string, pkcs8: string | Buffer): Key | null {
  try {
    const key = createPrivateKey({ key: typeof pkcs8 === 'string' ? Buffer.from(pkcs8, 'base64') : pkcs8, format: 'der', type: 'pkcs8' }); if (key.asymmetricKeyType !== 'ed25519') return null
    return { key, name: name.replace(/[^\x20-\x7e]/g, ''), blob: Buffer.concat([str(TYPE), str(Buffer.from(createPublicKey(key).export({ format: 'jwk' }).x!, 'base64url'))]) }
  } catch { return null }
}
/** A key file as ssh-keygen writes it, without a password. Node cannot read that format. */
export function readKeyFile(name: string, text: string): Key | null {
  try {
    const f = new Fields(Buffer.from(text.match(/-----BEGIN OPENSSH PRIVATE KEY-----([\s\S]+?)-----END/)![1]!, 'base64')); if (f.take(15).toString('latin1') !== 'openssh-key-v1\0' || f.str().toString() !== 'none') return null
    f.str(); f.str(); if (f.num() !== 1) return null; f.str()
    const k = new Fields(f.str()); if (k.num() !== k.num() || k.str().toString() !== TYPE) return null; k.str()
    return readKey(name, Buffer.concat([PKCS8, k.str().subarray(0, 32)]))
  } catch { return null }
}

/** An SSH agent in the process of a turn. What reaches its socket can list the keys and have something signed, and nothing else: no key ever leaves this process. */
export class SshAgent {
  private keys: Key[] = []; private srv?: Server; private open = new Set<Socket>(); private path = ''; private dir?: number
  /** From now on these, in this order. The same key twice would only use up an attempt at the server. */
  use(keys: (Key | null)[]) { const seen = new Set<string>(); this.keys = keys.filter((k): k is Key => { const id = k?.blob.toString('base64'); return !!id && !seen.has(id) && !!seen.add(id) }) }

  async listen(dir: string, name: string) {
    this.path = join(dir, name); rmSync(this.path, { force: true })
    // Sockets allow about 100 characters. Through the open folder, a longer path works too. It stays open, because closing the server uses that path again.
    const at = Buffer.byteLength(this.path) <= 100 ? this.path : `/proc/self/fd/${this.dir = openSync(dir, 'r')}/${name}`
    const srv = this.srv = createServer((s) => this.serve(s)); srv.maxConnections = MAX
    await new Promise<void>((ok, no) => { srv.once('error', no); srv.listen(at, () => { srv.off('error', no); srv.on('error', () => {}); ok() }) }); chmodSync(this.path, 0o600)
  }
  private serve(s: Socket) {
    this.open.add(s); s.on('close', () => this.open.delete(s)); s.on('error', () => {}); s.setTimeout(IDLE, () => s.destroy())
    let parts: Buffer[] = [], size = 0, need = 4
    const read = () => {
      while (size >= need && !s.destroyed) {
        const b = parts.length === 1 ? parts[0]! : Buffer.concat(parts, size), n = b.readUInt32BE(0); parts = [b]; if (!n || n > MOST) return void s.destroy()
        if (size < (need = 4 + n)) return
        const a = this.answer(b.subarray(4, need)); parts = [b.subarray(need)]; size -= need; need = 4
        // Nothing more is read from somebody who does not read the answers.
        if (!s.write(str(a))) { s.pause(); s.once('drain', () => { read(); if (!s.writableNeedDrain) s.resume() }); return }
      }
    }
    s.on('data', (d) => { parts.push(d as Buffer); size += d.length; read() })
  }
  private answer(m: Buffer): Buffer {
    try {
      const f = new Fields(m.subarray(1))
      if (m[0] === LIST) return Buffer.concat([Buffer.from([KEYS]), num(this.keys.length), ...this.keys.flatMap((k) => [str(k.blob), str(k.name)])])
      if (m[0] === SIGN) { const blob = f.str(), data = f.str(), k = this.keys.find((k) => k.blob.equals(blob)); if (k) return Buffer.concat([Buffer.from([SIGNED]), str(Buffer.concat([str(TYPE), str(sign(null, data, k.key))]))]) }
    } catch { /* garbage */ }
    return Buffer.from([FAILURE])
  }
  async close() {
    this.keys = []; const closed = new Promise<void>((ok) => this.srv?.listening ? this.srv.close(() => ok()) : ok()); for (const s of this.open) s.destroy(); await closed
    if (this.path) rmSync(this.path, { force: true }); if (this.dir !== undefined) closeSync(this.dir); this.dir = undefined
  }
}
