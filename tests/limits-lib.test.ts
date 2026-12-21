import { expect, test } from 'bun:test'
import type { PersonLimits, PersonUsage } from '../contract/types'
import { firstOver, limitInput, merged } from '../src/lib/limits'

const limits: PersonLimits = { servers: 2, memoryMiB: 8192, diskMiB: 51200, cpuPct: 400, databases: 2, backups: 4, ports: 2 }
const none: PersonUsage = { servers: 0, memoryMiB: 0, diskMiB: 0, cpuPct: 0, databases: 0, backups: 0, ports: 0 }

test('up to the limit is fine, one more is not', () => {
  expect(firstOver(limits, none, { servers: 1, memoryMiB: 8192, diskMiB: 51200, cpuPct: 400 })).toBeNull()
  expect(firstOver(limits, none, { servers: 1, memoryMiB: 8193 })?.key).toBe('memoryMiB')
  expect(firstOver(limits, { ...none, servers: 2 }, { servers: 1 })).toEqual({ key: 'servers', message: 'You can make 2 servers yourself, and all of it is in use.' })
})

test('says what is left', () => {
  expect(firstOver(limits, { ...none, memoryMiB: 6144 }, { memoryMiB: 4096 })?.message).toBe('You can have 8 GB of memory across the servers you made, and 2 GB of memory is left.')
})

test('-1 is no limit and 0 is none at all', () => {
  expect(firstOver({ ...limits, servers: -1 }, { ...none, servers: 900 }, { servers: 1 })).toBeNull()
  expect(firstOver({ ...limits, databases: 0 }, none, { databases: 1 })?.message).toBe('You can not make any databases yourself. Ask an admin.')
})

test('making something smaller is always allowed', () => {
  expect(firstOver(limits, { ...none, memoryMiB: 99999 }, { memoryMiB: -1024 })).toBeNull()
})

test('own values win over the default, and null goes back to it', () => {
  const own = { servers: 5, memoryMiB: null, diskMiB: -1, cpuPct: null, databases: 0, backups: null, ports: null }
  expect(merged(limits, own)).toEqual({ ...limits, servers: 5, diskMiB: -1, databases: 0 })
})

test('refuses values that are not limits', () => {
  expect(limitInput({ servers: 3, memoryMiB: null })).toEqual({ servers: 3, memoryMiB: null })
  for (const b of [{}, { servers: -2 }, { servers: 1.5 }, { slots: 3 }, { servers: 'many' }]) expect(() => limitInput(b)).toThrow()
})
