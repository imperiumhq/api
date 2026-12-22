import { describe, expect, test } from 'bun:test'
import { sql } from '../src/lib/db'
import { ApiError } from '../src/lib/http'
import { createOnDaemon, deliverSpecs, pushSpec, queueSpecs, sendSpec, specFor, specs, stopMethod } from '../src/lib/spec'
import { calls, reply, world } from './helpers'

const daemonKeys = ['uuid', 'name', 'image', 'startup', 'env', 'limits', 'ports', 'stop', 'install', 'egg', 'crash', 'mounts', 'suspended', 'query'].sort()

describe('server spec', () => {
  test('has only the fields the daemon reads', async () => {
    const w = await world()
    const spec = (await specFor(w.server.id))!
    expect(Object.keys(spec).sort()).toEqual(daemonKeys)
    expect(Object.keys(spec.limits).sort()).toEqual(['cpu_percent', 'disk_mb', 'io_weight', 'memory_mb', 'oom_killer', 'pids', 'swap_mb', 'threads'])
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

  test('every limit goes along, and the user only when an admin set one', async () => {
    const w = await world()
    await sql`update servers set swap_mib = -1, io_weight = 300, threads = '0-3', oom_killer = true, pids_limit = 512 where id = ${w.server.id}`
    expect((await specFor(w.server.id))!.limits).toEqual({ memory_mb: 8192, cpu_percent: 0, disk_mb: 51200, swap_mb: -1, io_weight: 300, threads: '0-3', oom_killer: true, pids: 512 })
    expect((await specFor(w.server.id))!.egg.user).toBeNull()
    await sql`update templates set run_as = '1000:1000'`
    expect((await specFor(w.server.id))!.egg.user).toBe('1000:1000')
    await sql`update servers set memory_mib = 0, startup = 'java -Xmx{{SERVER_MEMORY}}M'`
    expect(await specFor(w.server.id)).toMatchObject({ startup: 'java -Xmx0M', env: { SERVER_MEMORY: '0' } })
  })

  test('mounts follow the template, unless people pick them themselves', async () => {
    const w = await world()
    const mount = async (name: string, target: string, own: boolean) => {
      const [m] = await sql`insert into mounts (name, source, target, user_mountable) values (${name}, ${`/srv/${name}`}, ${target}, ${own}) returning id::text`
      await sql`insert into mount_nodes (mount_id, node_id) values (${m.id}, ${w.node})`
      await sql`insert into mount_templates (mount_id, template_id) values (${m.id}, ${w.template})`
      return m.id as string
    }
    await mount('all', '/mnt/all', false)
    const own = await mount('own', '/mnt/own', true)
    const targets = async () => (await specFor(w.server.id))!.mounts.map((m) => m.target)
    expect(await targets()).toEqual(['/mnt/all'])
    await sql`insert into server_mounts (server_id, mount_id) values (${w.server.id}, ${own})`
    expect(await targets()).toEqual(['/mnt/all', '/mnt/own'])
    expect(await queueSpecs({ mount: own })).toBe(1)
  })

  test('a change waits while the node is away and is sent when it is back', async () => {
    const w = await world()
    let up = false
    reply('PUT /api/servers/.*', () => {
      if (!up) throw new ApiError(503, 'node_offline', 'The node is not answering right now.')
      return {}
    })
    expect(await sendSpec(w.server.id)).toEqual({ synced: false, error: 'The node is not answering right now.' })
    const row = async () => (await sql`select spec_dirty_at is not null as waiting, spec_tries, spec_error from servers`)[0]
    expect(await row()).toEqual({ waiting: true, spec_tries: 0, spec_error: 'The node is not answering right now.' })
    expect(await deliverSpecs(w.node)).toEqual({ sent: 0, left: 1 })
    up = true
    expect(await deliverSpecs(w.node)).toEqual({ sent: 1, left: 0 })
    expect(await row()).toEqual({ waiting: false, spec_tries: 0, spec_error: null })
    expect(await deliverSpecs(w.node)).toEqual({ sent: 0, left: 0 })
  })

  test('a node that refuses a change is not asked every minute', async () => {
    const w = await world()
    reply('PUT /api/servers/.*', () => {
      throw new ApiError(502, 'daemon_error', 'image is required')
    })
    await expect(sendSpec(w.server.id)).rejects.toThrow('image is required')
    expect((await sendSpec(w.server.id, sql, { anyError: true })).synced).toBe(false)
    expect(await deliverSpecs(w.node)).toEqual({ sent: 0, left: 1 })
    expect(await deliverSpecs(w.node)).toEqual({ sent: 0, left: 0 })
    expect((await sql`select spec_tries, spec_error from servers`)[0]).toEqual({ spec_tries: 1, spec_error: 'image is required' })
  })

  test('reads uncommitted rows inside a transaction', async () => {
    const w = await world()
    await sql.begin(async (tx) => {
      await tx`update servers set memory_mib = 1234 where id = ${w.server.id}`
      expect((await specFor(w.server.id, tx))!.limits.memory_mb).toBe(1234)
    })
  })

  function heldPut() {
    const asked = Promise.withResolvers<void>()
    const answer = Promise.withResolvers<object>()
    let n = 0
    reply('PUT /api/servers/.*', () => {
      if (n++) return {}
      asked.resolve()
      return answer.promise
    })
    return { asked: asked.promise, let: () => answer.resolve({}) }
  }
  const last = () => calls.at(-1)!.body as any

  test('two changes at once leave the node with both', async () => {
    const w = await world()
    const put = heldPut()
    const first = sql.begin(async (tx) => {
      await tx`insert into allocations (node_id, ip, port, server_id) values (${w.node}, '10.0.0.1', 20000, ${w.server.id})`
      return sendSpec(w.server.id, tx)
    })
    await put.asked
    const second = (async () => {
      await sql`update servers set memory_mib = 4096 where id = ${w.server.id}`
      return sendSpec(w.server.id)
    })()
    put.let()
    expect(await first).toEqual({ synced: true, error: null })
    expect(await second).toEqual({ synced: true, error: null })
    expect(calls).toHaveLength(2)
    expect(last().limits.memory_mb).toBe(4096)
    expect(last().ports.map((p: { port: number }) => p.port)).toEqual([25565, 20000])
  })

  test('a suspension is the last thing the node hears', async () => {
    const w = await world()
    const put = heldPut()
    const first = sendSpec(w.server.id)
    await put.asked
    const second = (async () => {
      await sql`update servers set status = 'suspended', suspended_at = now() where id = ${w.server.id}`
      return sendSpec(w.server.id)
    })()
    put.let()
    await Promise.all([first, second])
    expect(calls.map((c) => (c.body as any).suspended)).toEqual([false, true])
  })

  test('a change that is marked while another is on its way still waits to be sent', async () => {
    const w = await world()
    const put = heldPut()
    const first = sendSpec(w.server.id)
    await put.asked
    const marked = (async () => queueSpecs({ node: w.node }))()
    put.let()
    await Promise.all([first, marked])
    expect((await sql`select spec_dirty_at is not null as waiting from servers`)[0].waiting).toBe(true)
    expect(await deliverSpecs(w.node)).toEqual({ sent: 1, left: 0 })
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
