import { expect, test } from 'bun:test'
import { sql } from '../src/lib/db'
import { api, world } from './helpers'

const names = Array.from({ length: 12 }, (_, i) => `n${String(i + 1).padStart(2, '0')}`)

test('lists stay in the order things were made past the ninth', async () => {
  const w = await world()
  for (const n of names) {
    await sql`insert into broadcasts (server_id, message, every_mins) values (${w.server.id}, ${n}, 10)`
    await sql`insert into schedules (server_id, name, cron) values (${w.server.id}, ${n}, '0 * * * *')`
    await sql`insert into custom_domains (server_id, domain, kind, port) values (${w.server.id}, ${`${n}.example.com`}, 'game', 25565)`
    await sql`insert into git_repos (server_id, name, repository, webhook_secret_enc) values (${w.server.id}, ${n}, ${`acme/${n}`}, ${new Uint8Array([1])})`
  }
  expect((await api('GET', '/servers/smp00001/broadcasts', { cookie: w.cookie })).data.map((x: { message: string }) => x.message)).toEqual(names)
  expect((await api('GET', '/servers/smp00001/schedules', { cookie: w.cookie })).data.map((x: { name: string }) => x.name)).toEqual(names)
  expect(JSON.stringify((await api('GET', '/servers/smp00001/network', { cookie: w.cookie })).data).match(/n\d\d(?=\.example\.com)/g)?.filter((x, i, l) => l.indexOf(x) === i)).toEqual(names)
  expect((await api('GET', '/servers/smp00001/github', { cookie: w.cookie })).data.items.map((x: { name: string }) => x.name)).toEqual(names)
})
