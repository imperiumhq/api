import { describe, expect, test } from 'bun:test'
import { problemsIn, type Facts } from '../src/lib/attention'

const none: Facts = { nodes: [], servers: [], storages: [], mailReady: true, withdrawn: null }
const node = (o: Partial<Facts['nodes'][number]> = {}) => ({ id: '1', name: 'fsn-1', state: 'online' as const, servers: 2, seenAt: '2026-12-21T10:00:00.000Z', ports: 50, freePorts: 20, ...o })
const server = (o: Partial<Facts['servers'][number]> = {}) => ({ id: 'smp', name: 'Survival', status: null, crashedNow: false, crashes: 0, crashedAt: null, ...o })
const all = () => true

describe('what needs attention', () => {
  test('nothing when all is well', () => {
    expect(problemsIn({ ...none, nodes: [node()], servers: [server()] }, all)).toEqual([])
  })

  test('nodes that are gone, never came or run out of ports', () => {
    const got = problemsIn({ ...none, nodes: [node({ state: 'offline', servers: 1 }), node({ id: '2', name: 'b', state: 'unlinked', servers: 0 }), node({ id: '3', name: 'c', freePorts: 1 }), node({ id: '4', name: 'd', freePorts: 0 }), node({ id: '5', state: 'maintenance', freePorts: 0 })] }, all)
    expect(got.map((p) => p.title)).toEqual(['fsn-1 is offline', 'b has never connected', 'c is almost out of ports', 'd has no free ports'])
    expect(got[0]).toMatchObject({ tone: 'bad', body: '1 server is on it.', at: '2026-12-21T10:00:00.000Z', to: 'nodes/1' })
    expect(got[2]!.body).toBe('1 port left. Every new server needs one.')
  })

  test('a crash and a failed install are told apart', () => {
    const got = problemsIn({ ...none, servers: [server({ crashedNow: true, crashes: 3 }), server({ id: 'b', name: 'B', status: 'install_failed' }), server({ id: 'c', name: 'C', crashes: 1 }), server({ id: 'd', status: 'suspended' })] }, all)
    expect(got.map((p) => [p.title, p.tone])).toEqual([['Survival crashed', 'bad'], ['B failed to install', 'bad'], ['C crashed earlier', 'warn']])
    expect(got[0]!.body).toBe('3 crashes in the last day.')
  })

  test('storage, mail and a withdrawn version', () => {
    const got = problemsIn({ ...none, storages: [{ id: '4', name: 'B2', since: '2026-12-20T10:00:00.000Z', error: 'Access denied' }], mailReady: false, withdrawn: { version: '0.5.0', reason: 'It loses backups.' } }, all)
    expect(got.map((p) => p.id)).toEqual(['version', 'storage:4', 'mail'])
  })

  test('people only see the areas they may open', () => {
    const facts: Facts = { ...none, nodes: [node({ state: 'offline' })], servers: [server({ crashedNow: true })], mailReady: false }
    expect(problemsIn(facts, (p) => p === 'admin.servers').map((p) => p.kind)).toEqual(['crash'])
    expect(problemsIn(facts, () => false)).toEqual([])
  })

  test('a bad day does not make an endless list', () => {
    expect(problemsIn({ ...none, servers: Array.from({ length: 500 }, (_, i) => server({ id: String(i), crashedNow: true })) }, all)).toHaveLength(30)
  })
})
