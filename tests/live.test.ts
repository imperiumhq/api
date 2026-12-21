import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { useDaemon, type Daemon } from '../src/daemon/client'
import { forgetLive, liveOf, readServers, snapshots } from '../src/lib/live'

const asked: string[] = []
let answer: (node: string) => Promise<unknown> = async () => []
const fake = (node: string): Daemon => ({
  async call<T>() {
    asked.push(node)
    return (await answer(node)) as T
  },
  async raw() {
    return ''
  },
})

const was = useDaemon(fake)
beforeEach(() => {
  asked.length = 0
  forgetLive()
  useDaemon(fake)
})
afterAll(() => {
  useDaemon(was)
  forgetLive()
})

describe('reading what a node says', () => {
  test('keeps the state and turns bytes into MiB', () => {
    const got = readServers([{ uuid: 'AB-1', state: 'running', stats: { cpu_absolute: 42.26, memory_bytes: 1073741824, disk_bytes: 5242880 } }])
    expect(got.get('ab-1')).toEqual({ power: 'running', cpuPct: 42.3, memMiB: 1024, diskMiB: 5 })
  })

  test('says unknown for states it does not know and survives nonsense', () => {
    expect(readServers([{ uuid: 'a', state: 'dancing' }]).get('a')!.power).toBe('unknown')
    expect(readServers([{ uuid: 'a', state: 'crashed', stats: null }]).get('a')!.power).toBe('crashed')
    expect(readServers({ error: 'x' }).size).toBe(0)
    expect(readServers([null, { state: 'running' }]).size).toBe(0)
  })
})

describe('asking nodes', () => {
  test('one call per node, whatever the number of servers and callers', async () => {
    answer = async () => Array.from({ length: 5000 }, (_, i) => ({ uuid: `s${i}`, state: i % 2 ? 'running' : 'offline' }))
    const [a, b] = await Promise.all([snapshots(['1', '2', '1']), snapshots(['1', '2'])])
    await snapshots(['1', '2'])
    expect(asked.sort()).toEqual(['1', '2'])
    expect(liveOf(a, '1', 'S1').power).toBe('running')
    expect(liveOf(b, '2', 's2').power).toBe('offline')
  })

  test('a node that does not answer gives unknown, not offline', async () => {
    answer = async (node) => {
      if (node === '2') throw new Error('down')
      return [{ uuid: 'a', state: 'running' }]
    }
    const got = await snapshots(['1', '2'])
    expect(liveOf(got, '1', 'a').power).toBe('running')
    expect(got.get('2')!.ok).toBe(false)
    expect(liveOf(got, '2', 'b').power).toBe('unknown')
    await snapshots(['2'])
    expect(asked.filter((n) => n === '2')).toHaveLength(1)
  })

  test('a slow node does not hold up the others', async () => {
    answer = (node) => (node === '9' ? new Promise((done) => setTimeout(() => done([]), 300)) : Promise.resolve([{ uuid: 'a', state: 'starting' }]))
    const started = Date.now()
    const got = await snapshots(['1', '9'], 40)
    expect(Date.now() - started).toBeLessThan(250)
    expect(liveOf(got, '1', 'a').power).toBe('starting')
    expect(got.has('9')).toBe(false)
  })
})
