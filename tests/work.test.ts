import { afterEach, describe, expect, test } from 'bun:test'
import { followTransfers, runJob, syncNodes } from '../src/jobs'
import { sql } from '../src/lib/db'
import { ApiError } from '../src/lib/http'
import { claim, ensureFree, expireWork, settledWork } from '../src/lib/work'
import { panelCall } from '../src/plugins/panel'
import type { PluginRow } from '../src/plugins/registry'
import { finishInstall } from '../src/routes/daemon'
import { api, calls, reply, user, world } from './helpers'

afterEach(settledWork)

type World = Awaited<ReturnType<typeof world>>
const who = (w: World) => ({ server: { id: w.server.id }, user: { id: w.owner.id } })
const status = async () => (await sql`select status from servers`)[0].status
const work = async () => (await sql`select kind, state, step, error, waits, touched from server_work order by started_at desc`)[0]

async function rust() {
  const [t] = await sql`insert into templates (game, software, name, startup, images, install_script) values ('rust', 'oxide', 'Rust Oxide', './RustDedicated', ${[{ label: 'rust', image: 'ghcr.io/imperiumhq/steamcmd:debian' }]}, 'x') returning id::text`
  return t.id as string
}

const swap = (w: World, body: Record<string, unknown>) => api('POST', '/servers/smp00001/game', { cookie: w.cookie, body })

describe('the claim', () => {
  test('only one of many gets it', async () => {
    const w = await world()
    const all = await Promise.allSettled(Array.from({ length: 8 }, () => claim(who(w), { kind: 'game' })))
    const won = all.filter((x) => x.status === 'fulfilled')
    expect(won).toHaveLength(1)
    for (const x of all) if (x.status === 'rejected') expect(x.reason).toMatchObject({ status: 409 })
    await won[0]!.value.drop()
    expect(await sql`select 1 from server_work`).toHaveLength(0)
  })

  test('refuses servers that are restoring, moving, installing or suspended', async () => {
    const w = await world()
    for (const s of ['restoring', 'transferring', 'installing', 'suspended']) {
      await sql`update servers set status = ${s}`
      await expect(claim(who(w), { kind: 'game' })).rejects.toMatchObject({ status: 409 })
    }
    for (const s of [null, 'install_failed', 'reinstall_failed']) {
      await sql`update servers set status = ${s}`
      await (await claim(who(w), { kind: 'game' })).drop()
    }
  })

  test('refuses while a backup or an import runs', async () => {
    const w = await world()
    await sql`insert into backups (server_id, name) values (${w.server.id}, 'now')`
    await expect(claim(who(w), { kind: 'restore', status: 'restoring' })).rejects.toThrow('A backup of this server is being made')
    await sql`update backups set ok = true, completed_at = now()`
    await sql`insert into imports (server_id, source_url, status) values (${w.server.id}, 'https://example.com/x.zip', 'running')`
    await expect(claim(who(w), { kind: 'game' })).rejects.toThrow('An import is running')
  })

  test('outlives a restart, then lets go without touching the server', async () => {
    const w = await world()
    const held = await claim(who(w), { kind: 'game', steps: ['backup'] })
    await expireWork()
    await expect(ensureFree(w.server.id)).rejects.toMatchObject({ status: 409 })
    await sql`update server_work set lease_until = now() - interval '1 second'`
    await ensureFree(w.server.id)
    expect(await expireWork()).toBe(1)
    expect(await work()).toMatchObject({ state: 'failed', error: 'The panel stopped before anything was changed. Start it again.' })
    expect(await status()).toBeNull()
    await expect(held.step('files')).rejects.toMatchObject({ status: 409 })
    await held.drop()
    await (await claim(who(w), { kind: 'version' })).drop()
  })

  test('a switch that was cut off halfway marks the server', async () => {
    const w = await world()
    const held = await claim(who(w), { kind: 'game', steps: ['files'] })
    await held.step('files', true)
    await sql`update server_work set lease_until = now() - interval '1 second'`
    await expireWork()
    expect((await work()).error).toContain('stopped halfway')
    expect(await status()).toBe('reinstall_failed')
    await held.drop()
  })

  test('a suspended server stops the work at the next step', async () => {
    const w = await world()
    const held = await claim(who(w), { kind: 'game' })
    await sql`update servers set status = 'suspended'`
    await expect(held.step('files')).rejects.toThrow('suspended')
    await held.fail('stopped')
    expect(await status()).toBe('suspended')
  })
})

describe('switching games', () => {
  test('a server started during the backup keeps its files', async () => {
    const w = await world()
    const t = await rust()
    await sql`update servers set backup_limit = 3`
    let up = false
    reply('GET /api/servers/[^/]+', () => ({ state: up ? 'running' : 'offline' }))
    reply('POST /api/servers/.*/backup', () => {
      up = true
      return { id: 'bk-1', bytes: 5 }
    })
    reply('GET /api/servers/.*/backups', [{ id: 'bk-1', bytes: 5 }])
    reply('GET /api/servers/.*/files/list-directory', [{ name: 'world' }])
    const r = await swap(w, { template: t })
    expect(r.status).toBe(202)
    await settledWork()
    expect(calls.some((c) => c.path.endsWith('/files/delete') || c.path.endsWith('/reinstall'))).toBe(false)
    expect(await work()).toMatchObject({ state: 'failed', touched: false, error: expect.stringContaining('started in the meantime') })
    expect(await status()).toBeNull()
    expect((await sql`select game from servers`)[0].game).toBe('minecraft')
  })

  test('nothing is deleted when the backup is not on the node', async () => {
    const w = await world()
    const t = await rust()
    await sql`update servers set backup_limit = 3`
    reply('POST /api/servers/.*/backup', { id: 'bk-1', bytes: 5 })
    for (const listed of [[], [{ id: 'bk-1', bytes: 4 }]]) {
      reply('GET /api/servers/.*/backups', listed)
      expect((await swap(w, { template: t })).status).toBe(202)
      await settledWork()
      expect((await work()).error).toContain('nothing was changed')
    }
    expect(calls.some((c) => c.path.endsWith('/files/delete'))).toBe(false)
  })

  test('everything that would clash is refused while it runs, and stopping is not', async () => {
    const w = await world()
    const t = await rust()
    await sql`update servers set backup_limit = 3`
    let go = () => {}
    reply('POST /api/servers/.*/backup', () => new Promise((r) => (go = () => r({ id: 'bk-1', bytes: 5 }))))
    reply('GET /api/servers/.*/backups', [{ id: 'bk-1', bytes: 5 }])
    const { data } = await swap(w, { template: t, keepFiles: true })
    while (!calls.some((c) => c.path.endsWith('/backup'))) await Bun.sleep(5)
    const post = (path: string, body: Record<string, unknown> = {}, method = 'POST') => api(method, `/servers/smp00001${path}`, { cookie: w.cookie, body })
    for (const r of [
      await post('/power', { signal: 'start' }),
      await post('/power', { signal: 'restart' }),
      await post('/game', { template: t, backupFirst: false }),
      await post('/reinstall'),
      await post('/backups'),
      await post('/files/contents', { file: 'a.txt', content: 'x' }, 'PUT'),
      await post('/files/delete', { files: ['a.txt'] }),
      await post('/files/pull', { url: 'https://example.com/a.jar' }),
      await post('/files/compress', { files: ['a.txt'] }),
      await post('/files/decompress', { file: 'a.zip' }),
    ]) {
      expect(r.status).toBe(409)
      expect(r.data.error.message).toBe('The server is switching games. Wait for it to finish.')
    }
    expect((await post('/power', { signal: 'stop' })).status).toBe(200)
    expect((await api('GET', '/servers/smp00001', { cookie: w.cookie })).data.task).toMatchObject({ id: data.task, kind: 'game', state: 'running', step: 'backup' })
    go()
    await settledWork()
    expect(await work()).toMatchObject({ state: 'running', step: 'install', waits: 'installing' })
    await finishInstall(w.node, { id: w.server.id, uuid: w.server.uuid, name: 'x', owner_id: w.owner.id, status: 'installing', installed_at: new Date() }, false, 'steamcmd failed')
    expect(await work()).toMatchObject({ state: 'failed', error: 'steamcmd failed' })
    expect(await status()).toBe('reinstall_failed')
  })

  test('a restore keeps a switch out', async () => {
    const w = await world()
    const t = await rust()
    await sql`update servers set status = 'restoring'`
    const r = await swap(w, { template: t, backupFirst: false })
    expect(r.status).toBe(409)
    expect(r.data.error.message).toContain('restore')
    expect(calls).toHaveLength(0)
  })
})

describe('plugins', () => {
  test('file jobs and backups are refused while the server is held', async () => {
    const w = await world()
    const held = await claim(who(w), { kind: 'version' })
    const row = { id: 'acme.x', trusted: true, granted: ['network'], manifest: { kind: 'plugin', name: 'X' } } as unknown as PluginRow
    const auth = { user: { id: w.owner.id, username: 'owner', admin: false, suspended: false }, via: 'session' } as never
    for (const [method, params] of [
      ['files.task.start', { kind: 'compress', paths: ['world'] }],
      ['files.task.start', { kind: 'decompress', path: 'a.zip' }],
      ['files.compress', { paths: ['world'] }],
      ['files.write', { path: 'a.txt', content: 'x' }],
      ['files.delete', { paths: ['a.txt'] }],
      ['servers.backups.create', {}],
      ['servers.reinstall', {}],
      ['servers.setSoftware', { software: 'paper', version: '1.21.4' }],
      ['servers.power', { signal: 'start' }],
    ] as const) await expect(panelCall(row, method, { server: 'smp00001', ...params }, auth), method).rejects.toMatchObject({ status: 409 })
    expect(calls).toHaveLength(0)
    await held.drop()
  })
})

describe('the jobs', () => {
  test('a job that hangs lets the next ones go ahead and is not started twice', async () => {
    let started = 0
    let end = () => {}
    const slow = () => new Promise((r) => {
      started++
      end = () => r('late')
    })
    expect(await runJob('slow-test', slow, sql, 20)).toMatchObject({ error: expect.stringContaining('took longer') })
    expect(await runJob('slow-test', slow, sql, 20)).toMatchObject({ skipped: expect.any(String) })
    expect(started).toBe(1)
    end()
    await Bun.sleep(1)
    expect(await runJob('slow-test', async () => 'ok', sql, 20)).toBe('ok')
  })

  test('an install that was only just asked for is not taken for finished', async () => {
    const w = await world()
    await sql`update nodes set token_enc = '\\x00'`
    reply('GET /api/system', { version: 'v1' })
    reply('GET /api/servers', [{ uuid: w.server.uuid, state: 'offline' }])
    await claim(who(w), { kind: 'reinstall', status: 'installing' })
    expect(await syncNodes()).toEqual({ online: 1, installed: 0 })
    await sql`update server_work set changed_at = now() - interval '2 minutes'`
    expect(await syncNodes()).toEqual({ online: 1, installed: 1 })
    expect(await work()).toMatchObject({ state: 'done' })
  })

  async function moving(w: World) {
    const [to] = await sql`insert into nodes (name, fqdn, memory_mib, disk_mib, api_url) values ('Node 2', 'b.example.com', 1, 1, 'http://b') returning id::text`
    await claim(who(w), { kind: 'transfer', status: 'transferring' })
    await sql`insert into server_transfers (server_id, from_node, to_node, started_at) values (${w.server.id}, ${w.node}, ${to.id}, now() - interval '10 minutes')`
    return to.id as string
  }

  test('a move ends when the server is on the new node', async () => {
    const w = await world()
    const to = await moving(w)
    reply('GET /api/servers/[^/]+/transfer', { stage: 'sending' })
    expect(await followTransfers()).toBe(0)
    reply('GET /api/servers/[^/]+/transfer', { stage: 'done' })
    reply('GET /api/servers', [{ uuid: w.server.uuid }])
    expect(await followTransfers()).toBe(1)
    expect((await sql`select status, node_id::text from servers`)[0]).toEqual({ status: null, node_id: to })
    expect((await work()).state).toBe('done')
  })

  test('a move that failed gives the server back', async () => {
    const w = await world()
    await moving(w)
    reply('GET /api/servers/[^/]+/transfer', { stage: 'failed', error: 'disk full' })
    reply('GET /api/servers', [])
    expect(await followTransfers()).toBe(1)
    expect((await sql`select status, node_id::text from servers`)[0]).toEqual({ status: null, node_id: w.node })
    expect(await work()).toMatchObject({ state: 'failed', error: 'disk full' })
  })

  test('a move of a day is only called failed when the server is on the old node', async () => {
    const w = await world()
    const to = await moving(w)
    await sql`update server_transfers set started_at = now() - interval '25 hours'`
    const away = () => {
      throw new ApiError(503, 'node_offline', 'The node is not answering right now.')
    }
    let old: () => unknown = () => []
    reply('GET /api/servers/[^/]+/transfer', { stage: 'sending' })
    reply('GET /api/servers', (c: { node: string }) => (c.node === to ? away() : old()))
    expect(await followTransfers()).toBe(0)
    old = away
    expect(await followTransfers()).toBe(0)
    expect(await status()).toBe('transferring')
    old = () => [{ uuid: w.server.uuid }]
    expect(await followTransfers()).toBe(1)
    expect((await sql`select status, node_id::text from servers`)[0]).toEqual({ status: null, node_id: w.node })
  })

  test('a node that is away does not end a move', async () => {
    const w = await world()
    await moving(w)
    reply('GET /api/servers/[^/]+/transfer', () => {
      throw new ApiError(503, 'node_offline', 'The node is not answering right now.')
    })
    expect(await followTransfers()).toBe(0)
    expect(await status()).toBe('transferring')
  })
})

describe('following a job', () => {
  test('answers at once when it is over, and hides it from strangers', async () => {
    const w = await world()
    const held = await claim(who(w), { kind: 'modpack', subject: 'Tiny', steps: ['pack', 'download'] })
    const path = `/servers/smp00001/tasks/${held.id}`
    expect((await api('GET', path, { cookie: w.cookie })).data).toMatchObject({ kind: 'modpack', subject: 'Tiny', state: 'running', steps: ['pack', 'download'], step: 'pack', result: null })
    const waiting = api('GET', `${path}?wait=10`, { cookie: w.cookie })
    await held.done({ installed: 3 })
    expect((await waiting).data).toMatchObject({ state: 'done', result: { installed: 3 } })
    expect((await api('GET', '/servers/smp00001/tasks', { cookie: w.cookie })).data.items).toHaveLength(1)
    expect((await api('GET', '/servers/smp00001', { cookie: w.cookie })).data.task).toBeNull()
    expect((await api('GET', `/servers/smp00001/tasks/${crypto.randomUUID()}`, { cookie: w.cookie })).status).toBe(404)
    const { signIn } = await import('./helpers')
    expect((await api('GET', path, { cookie: await signIn((await user()).id) })).status).toBe(404)
  })
})
