import { expect, test } from 'bun:test'
import { join } from 'node:path'
import { seedTemplates } from '../scripts/seed'
import { sql } from '../src/lib/db'
import './helpers'

const migration = await Bun.file(join(import.meta.dir, '../db/migrations/0067_paper_downloads.sql')).text()
const [, before] = migration.match(/install_script = \$paper\$([\s\S]*?)\$paper\$ and images/)!
const OLD = [
  { label: 'Java 21', image: 'ghcr.io/pterodactyl/yolks:java_21' },
  { label: 'Java 17', image: 'ghcr.io/pterodactyl/yolks:java_17' },
]

const quiet = async (f: () => Promise<void>) => {
  const log = console.log
  console.log = () => {}
  try {
    await f()
  } finally {
    console.log = log
  }
}
const paper = async () => (await sql`select install_script, images from templates where software = 'paper'`)[0]

test('a Paper template from beta.1 gets the new download and Java 25', async () => {
  await quiet(seedTemplates)
  const seeded = await paper()
  await sql`update templates set install_script = ${before!}, images = ${OLD} where software = 'paper'`
  expect((await paper()).install_script).toContain('api.papermc.io/v2')
  await sql.unsafe(migration)
  expect(await paper()).toEqual(seeded)
  expect(seeded.install_script).not.toContain('api.papermc.io')
})

test('an edited script and an own list of images stay as they are', async () => {
  await quiet(seedTemplates)
  const own = [{ label: 'Mine', image: 'example.com/java:21' }]
  await sql`update templates set install_script = ${`${before}echo mine\n`}, images = ${OLD} where software = 'paper'`
  await sql.unsafe(migration)
  expect((await paper()).install_script).toEndWith('echo mine\n')
  expect((await paper()).images).toEqual(OLD)
  await sql`update templates set install_script = ${before!}, images = ${own} where software = 'paper'`
  await sql.unsafe(migration)
  expect((await paper()).images).toEqual(own)
  expect((await paper()).install_script).toContain('fill.papermc.io/v3')
})
