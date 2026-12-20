import { describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { fromEgg, imageList, templateInput } from '../src/lib/eggs'
import { sql } from '../src/lib/db'
import { api, calls, reply, signIn, user, world } from './helpers'

async function boss() {
  const u = await user({ username: 'boss', admin: true })
  return { ...u, cookie: await signIn(u.id) }
}

const egg = (images: Record<string, string>) => ({ meta: { version: 'PTDL_v2' }, name: 'Paper', startup: 'java -jar server.jar', docker_images: images, config: { stop: 'stop' } })

const order = { 'Java 8': 'yolks:java_8', 'Java 21': 'yolks:java_21', 'Java 17': 'yolks:java_17' }

describe('template images', () => {
  test('an egg keeps its image order', () => {
    expect(fromEgg(egg(order)).images.map((x) => x.label)).toEqual(['Java 8', 'Java 21', 'Java 17'])
  })

  test('imageList reads arrays, old objects and plain strings', () => {
    expect(imageList([{ label: 'A', image: 'a' }, 'b', { image: 'c' }, { label: 'x' }, 3])).toEqual([
      { label: 'A', image: 'a' },
      { label: 'b', image: 'b' },
      { label: 'c', image: 'c' },
    ])
    expect(imageList({ One: 'one' })).toEqual([{ label: 'One', image: 'one' }])
    expect(imageList(null)).toEqual([])
  })

  test('the admin form keeps the order given and refuses duplicates', () => {
    const base = { game: 'rust', software: 'vanilla', name: 'Rust', startup: './run' }
    expect(templateInput({ ...base, images: [{ label: 'Z', image: 'z' }, { label: 'A', image: 'a' }] }).images.map((x) => x.label)).toEqual(['Z', 'A'])
    expect(() => templateInput({ ...base, images: [{ label: 'A', image: 'a' }, { label: 'A', image: 'b' }] })).toThrow('listed twice')
  })

  test('import stores a list, and the first image is the default for new servers', async () => {
    const w = await world()
    const a = await boss()
    const r = await api('POST', '/admin/templates/import?game=minecraft&software=paper2', { cookie: a.cookie, body: egg(order) })
    expect(r.status).toBe(201)
    expect(r.data.images.map((x: { label: string }) => x.label)).toEqual(['Java 8', 'Java 21', 'Java 17'])
    const [t] = await sql`select jsonb_typeof(images) as kind, images from templates where id = ${r.data.id}`
    expect(t.kind).toBe('array')
    await sql`insert into allocations (node_id, ip, port) values (${w.node}, '10.0.0.1', 25570)`
    const made = await api('POST', '/servers', { cookie: a.cookie, body: { name: 'Old Java', template: r.data.id, node: w.node, memory: 1024, disk: 1024 } })
    expect(made.status).toBe(201)
    expect((calls.find((c) => c.path === '/api/servers')!.body as { image: string }).image).toBe('yolks:java_8')
    const [s] = await sql`select short_id from servers where name = 'Old Java'`
    const st = await api('GET', `/servers/${s.short_id}/startup`, { cookie: a.cookie })
    expect(st.data.images.map((x: { label: string }) => x.label)).toEqual(['Java 8', 'Java 21', 'Java 17'])
  })

  test('a node-parsed egg is put back in the egg order', async () => {
    const w = await world()
    const a = await boss()
    await sql`update nodes set token_enc = ${new Uint8Array(28)}, last_seen_at = now() where id = ${w.node}`
    reply('POST /api/eggs/parse', { name: 'Paper', images: { 'Java 17': 'yolks:java_17', 'Java 21': 'yolks:java_21', 'Java 8': 'yolks:java_8' }, startup: 'java', stop: { type: 'command', value: 'stop' } })
    const r = await api('POST', '/admin/templates/import?via=daemon&software=paper3', { cookie: a.cookie, body: egg(order) })
    expect(r.status).toBe(201)
    expect(r.data.images.map((x: { label: string }) => x.label)).toEqual(['Java 8', 'Java 21', 'Java 17'])
  })

  test('the database only takes a list', async () => {
    await expect(sql`insert into templates (game, software, name, startup, images) values ('x', 'y', 'z', 's', ${{ a: 'b' }})`).rejects.toThrow()
    const [t] = await sql`insert into templates (game, software, name, startup) values ('x', 'y', 'z', 's') returning images`
    expect(t.images).toEqual([])
  })

  test('migration 0011 turns old objects into sorted lists and keeps lists in order', async () => {
    const text = await Bun.file(join(import.meta.dir, '../db/migrations/0011_template_images.sql')).text()
    const out = await sql
      .begin(async (tx) => {
        await tx`alter table templates drop constraint templates_images_list`
        await tx.unsafe(`insert into templates (game, software, name, startup, images) values
          ('a', 'a', 'obj', 's', '{"Java 8": "j8", "Java 21": "j21", "Bad": 1}'),
          ('a', 'a', 'arr', 's', '["z", "a"]'),
          ('a', 'a', 'new', 's', '[{"label": "Second", "image": "two"}, {"image": "one"}]'),
          ('a', 'a', 'odd', 's', '"nope"')`)
        await tx.unsafe(text)
        const rows = await tx`select name, images from templates order by name`
        throw Object.assign(new Error('rollback'), { rows })
      })
      .catch((e: { rows?: unknown }) => e.rows)
    expect(out).toEqual([
      { name: 'arr', images: [{ label: 'z', image: 'z' }, { label: 'a', image: 'a' }] },
      { name: 'new', images: [{ label: 'Second', image: 'two' }, { label: 'one', image: 'one' }] },
      { name: 'obj', images: [{ label: 'Java 21', image: 'j21' }, { label: 'Java 8', image: 'j8' }] },
      { name: 'odd', images: [] },
    ])
  })
})
