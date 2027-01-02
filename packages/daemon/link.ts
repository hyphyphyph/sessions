import { randomUUID } from 'node:crypto'
import WebSocket from 'ws'
import { PROTOCOL_VERSION, ToDaemon, type Inventory, type SubAsk, type ToHub } from '../protocol/index.ts'
import { clean } from './redact.ts'
import type { Runner } from './runs.ts'

/** Outbound-only connection. Events leave the local journal only after the hub has committed them. */
export class Link {
  private ws?: WebSocket; private ready = false; private sent = 0; private inFlight = false; private delay = 500; private stopped = false; private timer?: NodeJS.Timeout
  /** The client build the hub serves, reported on connecting and also when it refuses this version. */
  onBuild: (build?: string) => void = () => {}
  constructor(private r: Runner, private hub: string, private bearer: string) {
    r.onEvent = () => this.pump()
    r.terminals.send = (m) => this.send(m); r.pipes.send = (m) => this.send(m)
    r.onInventory = (now) => { if (now) this.send({ t: 'inventory', inventory: now }); else void r.inventory().then((inventory) => this.send({ t: 'inventory', inventory }), (e) => console.error('inventory:', e.message)) }
  }
  private send(m: ToHub) { if (this.ready && this.ws?.readyState === 1) this.ws.send(JSON.stringify(m)) }
  private asked = new Map<string, (a: { ok: boolean; text: string } | null) => void>()
  private ask(runId: string, ask: SubAsk): Promise<string> {
    const id = randomUUID()
    return new Promise((ok, no) => {
      const t = setTimeout(() => this.asked.get(id)?.(null), 60_000)
      this.asked.set(id, (a) => { clearTimeout(t); this.asked.delete(id); if (!a) no(new Error('The hub did not confirm this. Look at list_subsessions before you try again.')); else if (a.ok) ok(a.text); else no(new Error(a.text)) })
      this.send({ t: 'ask', id, runId, ask })
    })
  }
  private pump() {
    if (!this.ready || this.inFlight) return
    const events = this.r.store.peek(this.sent)
    if (!events.length) return
    this.inFlight = true; this.send({ t: 'events', events })
  }
  connect() {
    if (this.stopped) return
    const url = new URL('/api/daemon', this.hub.replace(/^http/, 'ws'))
    const ws = this.ws = new WebSocket(url, { headers: { authorization: `Bearer ${this.bearer}` }, handshakeTimeout: 10_000, maxPayload: 32_000_000 })
    let alive = Date.now()
    const watch = setInterval(() => { if (Date.now() - alive > 50_000) ws.terminate() }, 10_000)
    const live = () => this.ws === ws && !this.stopped
    ws.on('ping', () => { alive = Date.now() })
    ws.on('open', async () => { let inventory: Inventory; try { inventory = await this.r.inventory() } catch (e: any) { console.error('inventory:', e.message); return ws.terminate() /* and try again */ } if (live() && ws.readyState === 1) ws.send(JSON.stringify({ t: 'hello', protocol: PROTOCOL_VERSION, inventory } satisfies ToHub)) })
    ws.on('message', (raw) => {
      if (!live()) return
      alive = Date.now()
      const p = ToDaemon.safeParse(JSON.parse(raw.toString()))
      if (!p.success) return ws.close(4400)
      const m = p.data
      if (m.t === 'welcome') { console.log('connected to', this.hub); this.ready = true; this.r.turns.connected({ images: !!m.images, background: !!m.background, agents: !!m.agents, access: !!m.access }, m.subs ? (runId, ask) => this.ask(runId, ask) : null); this.sent = 0; this.inFlight = false; this.delay = 500; this.pump(); this.onBuild(m.build) }
      else if (m.t === 'ack') { this.r.store.ack(m.upTo); this.sent = m.upTo; this.inFlight = false; this.pump() }
      else if (m.t === 'answer') this.asked.get(m.id)?.(m)
      else if (m.t === 'pipe_open' || m.t === 'pipe_data' || m.t === 'pipe_seen' || m.t === 'pipe_end') this.r.pipes.handle(m)
      else if (m.t !== 'req') this.r.terminals.handle(m)
      else {
        const reply = (x: { ok: true; data: unknown } | { ok: false; error: string }) => {
          // Flush earlier events first so the hub sees them before this response.
          if (live()) this.send({ t: 'res', id: m.id, ...x })
        }
        const go = async () => { if (m.method === 'runs.status') for (const end = Date.now() + 10_000, last = this.r.store.last(); (this.r.store.peek(0, 1)[0]?.n ?? Infinity) <= last && live() && Date.now() < end;) await new Promise((r) => setTimeout(r, 20)); return this.r.handle(m.method, m.params) }
        go().then((data) => reply({ ok: true, data }), (e) => reply({ ok: false, error: e.issues ? 'The hub sent an invalid request.' : clean(String(e.message)).slice(0, 1500) }))
      }
    })
    ws.on('unexpected-response', (_q, res) => {
      if (res.statusCode === 401) { console.error('The hub does not recognize this machine. Enroll it again.'); this.delay = 60_000; void this.r.stopAll('interrupted') } else console.error('hub answered', res.statusCode)
      ws.terminate()
    })
    ws.on('error', (e) => { if (this.delay <= 1000) console.error('hub connection:', e.message) })
    ws.on('close', (code, why) => {
      clearInterval(watch)
      if (this.ws !== ws) return
      this.ready = false; this.inFlight = false; this.r.turns.connected(null); for (const f of this.asked.values()) f(null); this.asked.clear(); this.r.terminals.leaveAll(); this.r.pipes.closeAll()
      if (code === 4401) { console.error('This machine was disconnected by an administrator. Stopping its work.'); this.delay = 60_000; void this.r.stopAll('interrupted') }
      if (code === 4426) { console.error('Version mismatch:', why.toString(), '- update this daemon from the hub.'); this.delay = 60_000; this.onBuild(why.toString().match(/build ([0-9a-f]{64})/)?.[1]) }
      if (this.stopped) return
      this.timer = setTimeout(() => this.connect(), this.delay * (0.7 + Math.random() * 0.6)); this.delay = Math.min(this.delay * 2, 30_000)
    })
  }
  async stop(wait = 2000) {
    for (const end = Date.now() + wait; this.ready && this.r.store.peek(0, 1).length && Date.now() < end;) await new Promise((r) => setTimeout(r, 25))
    this.stopped = true; clearTimeout(this.timer); this.ws?.close()
  }
}
