import { describe, expect, test } from 'bun:test'
import { seal, token } from '../src/lib/crypto'
import { sql } from '../src/lib/db'
import { ApiError } from '../src/lib/http'
import { api, calls, reply, world } from './helpers'

async function linked(nodeId: string) {
  const secret = token()
  await sql`update nodes set token_enc = ${await seal(secret)} where id = ${nodeId}`
  const [n] = await sql`select uuid::text from nodes where id = ${nodeId}`
  return { authorization: `Bearer ${n.uuid}.${secret}` }
}

async function moving() {
  const w = await world()
  const [n] = await sql`insert into nodes (name, fqdn, memory_mib, disk_mib, api_url) values ('Helsinki 1', 'hel1.example.com', 65536, 1048576, 'http://hel1') returning id::text`
  const [alloc] = await sql`insert into allocations (node_id, ip, port) values (${n.id}, '10.0.1.1', 25565), (${n.id}, '10.0.1.1', 25575), (${n.id}, '10.0.1.1', 30000) returning id::text`
  await sql`insert into allocations (node_id, ip, port, server_id) values (${w.node}, '10.0.0.1', 25575, ${w.server.id}), (${w.node}, '10.0.0.1', 27015, ${w.server.id})`
  const old = await sql`select id::text, port from allocations where node_id = ${w.node} and server_id = ${w.server.id} and port <> 25565 order by port`
  await sql`insert into extra_ports (server_id, variable, allocation_id) values (${w.server.id}, 'RCON_PORT', ${old[0].id}), (${w.server.id}, 'QUERY_PORT', ${old[1].id})`
  const [t] = await sql`insert into server_transfers (server_id, from_node, to_node, allocation_id, started_by) values (${w.server.id}, ${w.node}, ${n.id}, ${alloc.id}, ${w.owner.id}) returning id::text`
  await sql`update servers set status = 'transferring' where id = ${w.server.id}`
  return { ...w, target: n.id as string, reserved: alloc.id as string, transfer: t.id as string, h: await linked(n.id), source: await linked(w.node) }
}

const url = (uuid: string) => `/daemon/servers/${uuid}/transfer`

describe('transfer results', () => {
  test('a finished move swaps the node and allocation, frees the old ones and pushes the spec', async () => {
    const w = await moving()
    const r = await api('POST', url(w.server.uuid), { headers: w.h, body: { ok: true } })
    expect(r.status).toBe(200)
    expect(r.data).toEqual({ ok: true, synced: true })
    const [s] = await sql`select node_id::text, allocation_id::text, status from servers where id = ${w.server.id}`
    expect(s).toEqual({ node_id: w.target, allocation_id: w.reserved, status: null })
    expect((await sql`select count(*)::int as n from allocations where node_id = ${w.node} and server_id is not null`)[0].n).toBe(0)
    const ports = await sql`select e.variable, a.port, a.node_id::text from extra_ports e join allocations a on a.id = e.allocation_id`
    expect(ports).toEqual([{ variable: 'RCON_PORT', port: 25575, node_id: w.target }])
    const [t] = await sql`select ok, finished_at, error from server_transfers where id = ${w.transfer}`
    expect(t.ok).toBe(true)
    expect(t.finished_at).not.toBeNull()
    const put = calls.find((c) => c.method === 'PUT')!
    expect(put).toMatchObject({ node: w.target, path: `/api/servers/${w.server.uuid}` })
    expect((put.body as { ports: { port: number }[] }).ports.map((p) => p.port)).toEqual([25565, 25575])
    const [n] = await sql`select kind, title, body from notifications where user_id = ${w.owner.id}`
    expect(n.title).toBe('Survival SMP moved to Helsinki 1')
    expect(n.body).toContain('QUERY_PORT')
    const [a] = await sql`select event, properties from activity where server_id = ${w.server.id} and event = 'server.transferred'`
    expect(a.properties).toEqual({ droppedPorts: ['QUERY_PORT'] })
    expect((await api('POST', url(w.server.uuid), { headers: w.h, body: { ok: true } })).status).toBe(404)
  })

  test('a failed push still finishes the move but says it is not synced', async () => {
    const w = await moving()
    reply('PUT /api/servers/.*', () => {
      throw new ApiError(503, 'node_offline', 'offline')
    })
    const r = await api('POST', url(w.server.uuid), { headers: w.h, body: { ok: true } })
    expect(r.data).toEqual({ ok: true, synced: false })
    expect((await sql`select node_id::text from servers where id = ${w.server.id}`)[0].node_id).toBe(w.target)
  })

  test('a failed move clears the status, releases the reserved port and records the error', async () => {
    const w = await moving()
    const r = await api('POST', url(w.server.uuid), { headers: w.h, body: { ok: false, error: 'disk full on target' } })
    expect(r.status).toBe(200)
    const [s] = await sql`select node_id::text, status from servers where id = ${w.server.id}`
    expect(s).toEqual({ node_id: w.node, status: null })
    const [t] = await sql`select ok, error, finished_at from server_transfers where id = ${w.transfer}`
    expect(t).toMatchObject({ ok: false, error: 'disk full on target' })
    const [open] = await sql`select count(*)::int as n from server_transfers where finished_at is null`
    expect(open.n).toBe(0)
    expect((await sql`select count(*)::int as n from allocations where node_id = ${w.node} and server_id = ${w.server.id}`)[0].n).toBe(3)
    expect((await sql`select count(*)::int as n from notifications where kind = 'node'`)[0].n).toBe(1)
    expect(calls).toHaveLength(0)
  })

  test('the node that still holds the server can say why it did not leave', async () => {
    const w = await moving()
    reply('GET /api/servers', [])
    const r = await api('POST', url(w.server.uuid), { headers: w.source, body: { ok: false, error: 'the target said: no room' } })
    expect(r.status).toBe(200)
    expect(r.data).toEqual({ ok: true })
    expect(calls.map((x) => [x.node, x.method, x.path])).toEqual([[w.target, 'GET', '/api/servers']])
    expect((await sql`select node_id::text, status from servers where id = ${w.server.id}`)[0]).toEqual({ node_id: w.node, status: null })
    expect((await sql`select ok, error from server_transfers`)[0]).toEqual({ ok: false, error: 'the target said: no room' })
    expect((await api('POST', url(w.server.uuid), { headers: w.source, body: { ok: false } })).status).toBe(404)
    expect(await sql`select 1 from notifications where kind = 'node'`).toHaveLength(1)
  })

  test('a server that did arrive is not called failed by its old node', async () => {
    const w = await moving()
    reply('GET /api/servers', [{ uuid: w.server.uuid, state: 'offline' }])
    expect((await api('POST', url(w.server.uuid), { headers: w.source, body: { ok: false, error: 'no answer' } })).status).toBe(200)
    expect((await sql`select node_id::text from servers where id = ${w.server.id}`)[0].node_id).toBe(w.target)
  })

  test('nothing is decided while the new node does not answer', async () => {
    const w = await moving()
    reply('GET /api/servers', () => {
      throw new ApiError(503, 'node_offline', 'offline')
    })
    expect((await api('POST', url(w.server.uuid), { headers: w.source, body: { ok: false, error: 'no answer' } })).data).toEqual({ ok: true, waiting: true })
    expect((await sql`select status from servers where id = ${w.server.id}`)[0].status).toBe('transferring')
  })

  test('only the target node can report, and the body is checked', async () => {
    const w = await moving()
    expect((await api('POST', url(w.server.uuid), { headers: w.source, body: { ok: true } })).status).toBe(404)
    expect((await api('POST', url(w.server.uuid), { body: { ok: true } })).status).toBe(401)
    expect((await api('POST', url(w.server.uuid), { headers: w.h, body: { ok: 'yes' } })).data.error.field).toBe('ok')
    expect((await api('POST', url('nope'), { headers: w.h, body: { ok: true } })).status).toBe(404)
    expect((await sql`select status from servers where id = ${w.server.id}`)[0].status).toBe('transferring')
  })

  test('falls back to any free port when the reserved one is gone', async () => {
    const w = await moving()
    await sql`delete from allocations where id = ${w.reserved}`
    await api('POST', url(w.server.uuid), { headers: w.h, body: { ok: true } })
    const [s] = await sql`select a.port from servers s join allocations a on a.id = s.allocation_id where s.id = ${w.server.id}`
    expect(s.port).toBe(25575)
  })
})
