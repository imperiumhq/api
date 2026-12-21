import { expect, test } from 'bun:test'
import { sql } from '../src/lib/db'
import { api, signIn, user, world } from './helpers'

test('templates list public fields for any signed-in user', async () => {
  const w = await world()
  await sql`update templates set source = ${{ secret: 'egg' }}, install_script = 'echo hi', install_image = 'private:1', run_as = '1000', store_repo = 'some/eggs', store_path = 'egg.json', file_denylist = '{hidden.sh}', config_files = ${{ 'secret.yml': {} }} where id = ${w.template}`
  await sql`insert into template_variables (template_id, env, name, default_value, rules, user_viewable, user_editable) values
    (${w.template}, 'MAX_PLAYERS', 'Max players', '20', 'required|integer', true, true),
    (${w.template}, 'HIDDEN', 'Hidden', 'x', '', false, false)`
  const u = await user()
  const r = await api('GET', '/templates', { cookie: await signIn(u.id) })
  expect(r.status).toBe(200)
  expect(r.data).toEqual([
    { id: w.template, game: 'minecraft', software: 'paper', name: 'Paper', description: '', images: [{ label: 'java21', image: 'ghcr.io/imperiumhq/java:21' }], defaults: {}, variables: [{ env: 'MAX_PLAYERS', name: 'Max players', description: '', defaultValue: '20', rules: 'required|integer', userEditable: true }] },
  ])
  expect((await api('GET', '/templates')).status).toBe(401)
})

test('locations show free room from public nodes only, without addresses', async () => {
  const w = await world()
  await sql`insert into allocations (node_id, ip, port) values (${w.node}, '10.0.0.1', 25566), (${w.node}, '10.0.0.1', 25567)`
  const [loc] = await sql`select id::text from locations`
  await sql`insert into nodes (location_id, name, fqdn, memory_mib, disk_mib, public) values (${loc.id}, 'Private', 'p.example.com', 999999, 999999, false)`
  await sql`insert into locations (short, name) values ('hel', 'Helsinki')`
  const u = await user()
  const r = await api('GET', '/locations', { cookie: await signIn(u.id) })
  expect(r.data).toEqual([
    { id: loc.id, short: 'fsn', name: 'Falkenstein', country: '', nodes: 1, freeMemoryMiB: 65536 - 8192, freeDiskMiB: 1048576 - 51200, freePorts: 2 },
    { id: expect.any(String), short: 'hel', name: 'Helsinki', country: '', nodes: 0, freeMemoryMiB: 0, freeDiskMiB: 0, freePorts: 0 },
  ])
  expect(JSON.stringify(r.data)).not.toContain('example.com')
  await sql`update nodes set memory_over = -1 where name = 'Falkenstein 1'`
  expect((await api('GET', '/locations', { cookie: await signIn(u.id) })).data[0].freeMemoryMiB).toBeNull()
  expect((await api('GET', '/locations')).status).toBe(401)
})
