import { bad, int } from './http'

export type Size = { memory: number; disk: number; cpu: number; swap: number }

const ONE_CORE = 100

export function createSize(b: Record<string, unknown>, staff: boolean): Size {
  const size = {
    memory: int(b.memory, 'memory', { min: 0, max: 4_194_304 }),
    disk: int(b.disk, 'disk', { min: 0, max: 268_435_456 }),
    cpu: b.cpu === undefined ? (staff ? 0 : ONE_CORE) : int(b.cpu, 'cpu', { min: 0, max: 100_000 }),
    swap: b.swap === undefined ? 0 : int(b.swap, 'swap', { min: -1, max: 4_194_304 }),
  }
  if (staff) return size
  for (const k of ['memory', 'disk', 'cpu'] as const) if (size[k] === 0) throw bad(`Only admins can create a server with unlimited ${k}. Pick an amount.`, k)
  if (size.swap < 0) throw bad('Only admins can create a server with unlimited swap. Pick an amount.', 'swap')
  return size
}
