import { SIMULATE, type LocalProfile } from '../config.ts'
import { claude } from './claude.ts'
import { codex } from './codex.ts'
import { simulated } from './simulated.ts'
import type { Adapter } from './types.ts'

export const adapterFor = (p: LocalProfile): Adapter => p.simulated ? simulated : p.adapter === 'claude' ? claude : codex
export const usable = (p: LocalProfile) => !p.simulated || SIMULATE
