import { expect, test } from 'bun:test'
import { seedAdmin, seedLocation, seedTemplates } from '../scripts/seed'
import { sql } from '../src/lib/db'
import './helpers'

test('seed makes an admin, a location and the bundled templates, and is safe to rerun', async () => {
  process.env.ADMIN_USERNAME = 'root'
  process.env.ADMIN_EMAIL = 'root@example.com'
  process.env.ADMIN_PASSWORD = 'seeded-password'
  const log = console.log
  console.log = () => {}
  try {
    for (let i = 0; i < 2; i++) {
      await seedAdmin()
      await seedLocation()
      await seedTemplates()
    }
  } finally {
    console.log = log
    delete process.env.ADMIN_USERNAME
    delete process.env.ADMIN_EMAIL
    delete process.env.ADMIN_PASSWORD
  }
  const [u] = await sql`select admin, password_hash from users where username = 'root'`
  expect(u.admin).toBe(true)
  expect(await Bun.password.verify('seeded-password', u.password_hash)).toBe(true)
  expect((await sql`select short from locations`).map((l: { short: string }) => l.short)).toEqual(['local'])
  const t = await sql`select t.game, t.software, t.name, t.stop, (select count(*)::int from template_variables v where v.template_id = t.id) as vars from templates t order by t.game`
  expect(t).toEqual([
    { game: 'minecraft', software: 'paper', name: 'Paper', stop: 'stop', vars: 3 },
    { game: 'rust', software: 'vanilla', name: 'Rust', stop: 'quit', vars: 11 },
  ])
})

test('SEED_ADMIN_PASSWORD sets the admin password, and seeded templates keep their image order', async () => {
  process.env.SEED_ADMIN_PASSWORD = 'from-the-seed-env'
  const lines: string[] = []
  const log = console.log
  console.log = (...a: unknown[]) => void lines.push(a.join(' '))
  try {
    await seedAdmin()
    await seedTemplates()
  } finally {
    console.log = log
    delete process.env.SEED_ADMIN_PASSWORD
  }
  const [u] = await sql`select username, admin, password_hash from users`
  expect(u.username).toBe('admin')
  expect(await Bun.password.verify('from-the-seed-env', u.password_hash)).toBe(true)
  expect(lines.join('\n')).not.toContain('from-the-seed-env')
  const rows = await sql`select software, jsonb_typeof(images) as kind, images from templates`
  for (const r of rows) expect(r.kind).toBe('array')
  const paper = rows.find((r: { software: string }) => r.software === 'paper')
  expect(paper.images.map((i: { label: string }) => i.label)).toEqual(['Java 25', 'Java 21', 'Java 17'])
})
