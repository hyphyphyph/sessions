import type { WebSocket } from 'ws'
import { PROTOCOL_VERSION, ToHub, type DaemonEvent, type Inventory, type PipeToHub, type RpcName, type RpcParams, type RpcResult, type ToDaemon } from '../protocol/index.ts'
import { token } from './util.ts'

export class RemoteError extends Error {}
/** The request may or may not have reached the daemon: callers must reconcile, never retry blindly. */
export class UncertainError extends Error {}

type Link = { ws: WebSocket; ready: boolean; queue: Promise<void>; pending: Map<string, { ok: (v: any) => void; no: (e: Error) => void; timer: NodeJS.Timeout }>; alive: boolean }
export type LinkHandlers = {
  /** `back`: the machine has just connected. */
  inventory(machineId: string, inv: Inventory, back: boolean): Promise<void>
  connected(machineId: string): Promise<void>
  disconnected(machineId: string): Promise<void>
  events(machineId: string, events: DaemonEvent[]): Promise<void>
  terminal(machineId: string, m: Extract<ToHub, { owner: string }>): void
  pipe(machineId: string, m: PipeToHub): void
  /** Answered later with `answer`. It must not wait here, because answering can need the same machine. */
  ask(machineId: string, m: Extract<ToHub, { t: 'ask' }>): void
}

export class Links {
  private links = new Map<string, Link>()
  private beat: NodeJS.Timeout
  /** SHA-256 of the client this hub serves. */
  build?: string
  constructor(private h: LinkHandlers, private timeout: number) {
    this.beat = setInterval(() => { for (const l of this.links.values()) { if (!l.alive) l.ws.terminate(); else { l.alive = false; l.ws.ping() } } }, 15_000)
  }
  online(id: string) { return this.links.get(id)?.ready ?? false }
  ready() { return [...this.links].filter(([, l]) => l.ready).map(([id]) => id) }
  /** Without an answer. Lost if the machine is offline. */
  tell(id: string, m: ToDaemon) { const l = this.links.get(id); if (l?.ready) l.ws.send(JSON.stringify(m)) }
  close() { clearInterval(this.beat); for (const l of this.links.values()) l.ws.terminate() }
  drop(id: string, code: number, why: string) { this.links.get(id)?.ws.close(code, why) }

  attach(machineId: string, ws: WebSocket) {
    this.links.get(machineId)?.ws.terminate() // a newer connection from the same credential replaces the old one
    const link: Link = { ws, ready: false, queue: Promise.resolve(), pending: new Map(), alive: true }
    this.links.set(machineId, link)
    const send = (m: ToDaemon) => ws.send(JSON.stringify(m))
    ws.on('pong', () => { link.alive = true })
    ws.on('error', () => {})
    ws.on('message', (raw) => {
      link.alive = true
      // Frames are handled strictly in order, so a response is seen after the events that preceded it.
      link.queue = link.queue.then(async () => {
        if (this.links.get(machineId) !== link) return
        const p = ToHub.safeParse(JSON.parse(raw.toString()))
        if (!p.success) return ws.close(4400, 'invalid frame')
        const m = p.data
        if (m.t === 'hello') {
          if (m.protocol !== PROTOCOL_VERSION) return ws.close(4426, `hub speaks protocol ${PROTOCOL_VERSION}${this.build ? `, build ${this.build}` : ''}`)
          await this.h.inventory(machineId, m.inventory, true)
          link.ready = true
          send({ t: 'welcome', protocol: PROTOCOL_VERSION, machineId, build: this.build, images: true, subs: true, background: true, agents: true, access: true })
          void this.h.connected(machineId).catch((e) => console.error('reconcile:', e.message))
        } else if (!link.ready) ws.close(4400, 'hello expected')
        else if (m.t === 'inventory') await this.h.inventory(machineId, m.inventory, false)
        else if (m.t === 'events') {
          await this.h.events(machineId, m.events)
          if (m.events.length) send({ t: 'ack', upTo: m.events.at(-1)!.n })
        } else if (m.t === 'ask') this.h.ask(machineId, m)
        else if (m.t === 'pipe_data' || m.t === 'pipe_seen' || m.t === 'pipe_end' || m.t === 'pipe_ready') this.h.pipe(machineId, m)
        else if (m.t !== 'res') this.h.terminal(machineId, m)
        else {
          const w = link.pending.get(m.id)
          if (!w) return
          link.pending.delete(m.id); clearTimeout(w.timer)
          m.ok ? w.ok(m.data) : w.no(new RemoteError(m.error ?? 'The machine rejected the request.'))
        }
      }).catch((e) => { console.error('daemon frame:', e.message); ws.close(1011, 'retry') })
    })
    ws.on('close', () => {
      for (const w of link.pending.values()) { clearTimeout(w.timer); w.no(new UncertainError('The machine disconnected before confirming.')) }
      link.pending.clear()
      if (this.links.get(machineId) !== link) return
      this.links.delete(machineId)
      // After what is still being stored, which would otherwise set a turn back to running.
      void link.queue.then(() => this.h.disconnected(machineId)).catch((e) => console.error('disconnect:', e.message))
    })
  }

  call<K extends RpcName>(machineId: string, method: K, params: RpcParams<K>, timeout = this.timeout): Promise<RpcResult[K]> {
    const l = this.links.get(machineId)
    if (!l?.ready) return Promise.reject(new RemoteError('The machine is offline.'))
    return new Promise((ok, no) => {
      const id = token(9)
      const timer = setTimeout(() => { l.pending.delete(id); no(new UncertainError('The machine did not answer in time.')); l.ws.terminate() }, timeout)
      l.pending.set(id, { ok, no, timer })
      l.ws.send(JSON.stringify({ t: 'req', id, method, params } satisfies ToDaemon))
    })
  }
}
