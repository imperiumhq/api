import { describe, expect, test } from 'bun:test'
import { createSize } from '../src/lib/create-size'

const size = { memory: 2048, disk: 4096, cpu: 200, swap: 0 }

describe('how big a new server may be', () => {
  test('people get what they ask for', () => {
    expect(createSize(size, false)).toEqual(size)
  })

  test('people can not ask for unlimited anything', () => {
    for (const k of ['memory', 'disk', 'cpu']) {
      expect(() => createSize({ ...size, [k]: 0 }, false), k).toThrow('Only admins')
      expect(() => createSize({ ...size, [k]: '0' }, false), k).toThrow('Only admins')
      expect(() => createSize({ ...size, [k]: -1 }, false), k).toThrow('at least 0')
    }
    expect(() => createSize({ ...size, swap: -1 }, false)).toThrow('unlimited swap')
  })

  test('leaving the CPU out gives people one core, not all of them', () => {
    expect(createSize({ memory: 1024, disk: 1024 }, false).cpu).toBe(100)
    expect(createSize({ memory: 1024, disk: 1024 }, true).cpu).toBe(0)
  })

  test('memory and disk are always needed', () => {
    expect(() => createSize({ disk: 1024 }, false)).toThrow()
    expect(() => createSize({ memory: 1024 }, false)).toThrow()
  })

  test('staff can still make unlimited servers', () => {
    expect(createSize({ memory: 0, disk: 0, cpu: 0, swap: -1 }, true)).toEqual({ memory: 0, disk: 0, cpu: 0, swap: -1 })
  })
})
