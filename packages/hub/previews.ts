import type { PipeToHub } from '../protocol/index.ts'

/** Shows what runs on a port in a box, on an address of its own. */
export class Previews {
  /** `{port}` is replaced in the browser. Null: this hub has no address for previews. */
  address(_thread: string): string | null { return null }
  fromMachine(_machineId: string, _m: PipeToHub) {}
  gone(_machineId: string) {}
}
