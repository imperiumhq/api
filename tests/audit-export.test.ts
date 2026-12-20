import { describe, expect, test } from 'bun:test'
import { pruneAudit } from '../src/jobs'
import { sql } from '../src/lib/db'
import { api, app, signIn, user } from './helpers'
import { install } from './licensing'

async function boss() {
  const u = await user({ username: 'boss', admin: true })
  return { ...u, cookie: await signIn(u.id) }
}

async function rows(n: number, at = 'now()') {
  await sql.unsafe(`insert into audit_log (action, target, after, created_at) select 'test.event', 'row ' || g, jsonb_build_object('n', g), ${at} from generate_series(1, ${n}) g`)
}

const get = async (path: string, cookie: string) => {
  const res = await app.request(`/api${path}`, { headers: { cookie } })
  return { status: res.status, headers: res.headers, text: await res.text() }
}

describe('audit export', () => {
  test('streams every row as CSV, across batches', async () => {
    const a = await boss()
    await install({ features: ['audit'] })
    await rows(2500)
    await sql`insert into audit_log (action, target, after) values ('test.quote', ${'=cmd|"a,b"'}, null)`
    const r = await get('/admin/audit/export?format=csv', a.cookie)
    expect(r.status).toBe(200)
    expect(r.headers.get('content-type')).toContain('text/csv')
    expect(r.headers.get('content-disposition')).toMatch(/attachment; filename="imperium-audit-\d{4}-\d{2}-\d{2}\.csv"/)
    const lines = r.text.trim().split('\n')
    expect(lines[0]).toBe('id,at,actor_id,actor,action,target,ip,before,after')
    expect(lines.length).toBe(1 + 2501 + 1)
    expect(r.text).toContain(`"'=cmd|""a,b"""`)
  })

  test('JSON lines with a date window', async () => {
    const a = await boss()
    await install({ features: ['audit'] })
    await rows(3, "now() - interval '10 days'")
    await rows(2)
    const from = new Date(Date.now() - 86400000).toISOString()
    const r = await get(`/admin/audit/export?format=jsonl&from=${from}`, a.cookie)
    expect(r.headers.get('content-type')).toContain('application/x-ndjson')
    const items = r.text.trim().split('\n').map((l) => JSON.parse(l))
    expect(items.filter((i) => i.action === 'test.event').length).toBe(2)
    expect(items[0]).toMatchObject({ action: 'test.event', target: expect.any(String), after: { n: expect.any(Number) } })
    const old = await get(`/admin/audit/export?format=jsonl&to=${from}`, a.cookie)
    expect(old.text.trim().split('\n').length).toBe(3)
  })

  test('checks the query and needs admin.audit', async () => {
    const a = await boss()
    await install({ features: ['audit'] })
    expect((await api('GET', '/admin/audit/export?format=xml', { cookie: a.cookie })).status).toBe(422)
    expect((await api('GET', '/admin/audit/export?from=nope', { cookie: a.cookie })).data.error.field).toBe('from')
    const role = await api('POST', '/admin/roles', { cookie: a.cookie, body: { name: 'Auditor', permissions: ['admin.audit'] } })
    const u = await user({ username: 'auditor' })
    await api('PUT', `/admin/users/${u.id}/role`, { cookie: a.cookie, body: { role: role.data.id } })
    const cookie = await signIn(u.id)
    expect((await get('/admin/audit/export', cookie)).status).toBe(200)
    expect((await api('GET', '/admin/audit/retention', { cookie })).status).toBe(200)
    expect((await api('PUT', '/admin/audit/retention', { cookie, body: { days: 7 } })).status).toBe(403)
    const [e] = await sql`select actor_id::text from audit_log where action = 'audit.export' order by id desc limit 1`
    expect(e.actor_id).toBe(u.id)
  })
})

describe('audit retention', () => {
  test('keeps everything by default and when unlicensed', async () => {
    await rows(3, "now() - interval '400 days'")
    expect(await pruneAudit()).toBe(0)
    const a = await boss()
    await install({ features: ['audit'] })
    expect((await api('GET', '/admin/audit/retention', { cookie: a.cookie })).data).toEqual({ days: null })
    expect(await pruneAudit()).toBe(0)
  })

  test('deletes rows older than the setting, and stops when the license goes', async () => {
    const a = await boss()
    await install({ features: ['audit'] })
    await rows(3, "now() - interval '40 days'")
    await rows(2, "now() - interval '5 days'")
    expect((await api('PUT', '/admin/audit/retention', { cookie: a.cookie, body: { days: 3 } })).status).toBe(422)
    const r = await api('PUT', '/admin/audit/retention', { cookie: a.cookie, body: { days: 30 } })
    expect(r.data).toEqual({ days: 30 })
    expect(await pruneAudit()).toBe(3)
    await rows(1, "now() - interval '40 days'")
    await sql`delete from panel_settings where key = 'license'`
    expect(await pruneAudit()).toBe(0)
    await install({ features: ['audit'] })
    expect((await api('PUT', '/admin/audit/retention', { cookie: a.cookie, body: { days: null } })).data).toEqual({ days: null })
    expect(await pruneAudit()).toBe(0)
  })
})
