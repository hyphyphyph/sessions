import type { PipeToDaemon, PipeToHub } from '../protocol/index.ts'

/** Connections from the hub to ports in boxes. */
export class Pipes {
  send: (m: PipeToHub) => void = () => {}
  handle(m: PipeToDaemon) { if (m.t === 'pipe_open') this.send({ t: 'pipe_end', id: m.id, error: 'Not available yet.' }) }
  /** The hub is gone. */
  closeAll() {}
}
