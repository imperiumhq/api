import { describe, expect, test } from 'bun:test'
import { sql } from '../src/lib/db'
import { createOnDaemon, pushSpec, specFor, specs, stopMethod } from '../src/lib/spec'
import { calls, world } from './helpers'

const daemonKeys = ['uuid', 'name', 'image', 'startup', 'env', 'limits', 'ports', 'stop', 'install', 'egg', 'crash', 'mounts'].sort()

describe('server spec', () => {
  test('has only the fields the daemon reads', async () => {
    const w = await world()
    const spec = (await specFor(w.server.id))!
    expect(Object.keys(spec).sort()).toEqual(daemonKeys)
    expect(Object.keys(spec.limits).sort()).toEqual(['cpu_percent', 'disk_mb', 'memory_mb'])
    expect(spec).toMatchObject({ uuid: w.server.uuid, image: 'ghcr.io/imperiumhq/java:21', ports: [{ ip: '10.0.0.1', port: 25565, protocol: 'both' }], install: null })
    expect(await specFor('999999')).toBeUndefined()
  })

  test('the primary allocation comes first and extra ports land in env', async () => {
    const w = await world()
    const [low] = await sql`insert into allocations (node_id, ip, port, server_id) values (${w.node}, '10.0.0.1', 20000, ${w.server.id}) returning id::text`
    await sql`insert into extra_ports (server_id, variable, allocation_id) values (${w.server.id}, 'QUERY_PORT', ${low.id})`
    const spec = (await specFor(w.server.id))!
    expect(spec.ports.map((p) => p.port)).toEqual([25565, 20000])
    expect(spec.env.QUERY_PORT).toBe('20000')
  })

  test('a suspended server does not restart on crash, and the sync view says so', async () => {
    const w = await world()
    await sql`update servers set status = 'suspended' where id = ${w.server.id}`
    expect((await specFor(w.server.id))!.crash.restart).toBe(false)
    const [synced] = await specs(w.node)
    expect(synced).toMatchObject({ suspended: true, installed: false })
  })

  test('pushSpec sends a PUT to the node the server is on', async () => {
    const w = await world()
    const sent = await pushSpec(w.server.id)
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ node: w.node, method: 'PUT', path: `/api/servers/${w.server.uuid}` })
    expect(calls[0].body).toEqual(sent)
    expect(await pushSpec('999999')).toBeUndefined()
  })

  test('createOnDaemon posts the same spec', async () => {
    const w = await world()
    await createOnDaemon(w.server.id)
    expect(calls[0]).toMatchObject({ node: w.node, method: 'POST', path: '/api/servers' })
    expect(calls[0].body).toEqual(await specFor(w.server.id))
  })

  test('reads uncommitted rows inside a transaction', async () => {
    const w = await world()
    await sql.begin(async (tx) => {
      await tx`update servers set memory_mib = 1234 where id = ${w.server.id}`
      expect((await specFor(w.server.id, tx))!.limits.memory_mb).toBe(1234)
    })
  })

  test('stop commands map to what the daemon understands', () => {
    expect(stopMethod('^C')).toEqual({ type: 'signal', value: 'SIGINT' })
    expect(stopMethod('^^C')).toEqual({ type: 'signal', value: 'SIGKILL' })
    expect(stopMethod('^X')).toEqual({ type: 'signal', value: 'SIGTERM' })
    expect(stopMethod('')).toEqual({ type: 'signal', value: 'SIGTERM' })
    expect(stopMethod(null)).toEqual({ type: 'signal', value: 'SIGTERM' })
    expect(stopMethod('^SIGQUIT')).toEqual({ type: 'signal', value: 'SIGQUIT' })
    expect(stopMethod('SIGHUP')).toEqual({ type: 'signal', value: 'SIGHUP' })
    expect(stopMethod('stop')).toEqual({ type: 'command', value: 'stop' })
    expect(stopMethod(' quit ')).toEqual({ type: 'command', value: 'quit' })
  })
})
