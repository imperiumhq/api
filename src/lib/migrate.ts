import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { Sql } from './db'

const dir = join(import.meta.dir, '../../db/migrations')

export async function migrate(db: Sql) {
  await db`create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())`
  const done = new Set((await db`select name from schema_migrations`).map((r: { name: string }) => r.name))
  const files = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort()
  const applied: string[] = []
  for (const f of files) {
    if (done.has(f)) continue
    const text = await Bun.file(join(dir, f)).text()
    await db.begin(async (tx) => {
      await tx.unsafe(text)
      await tx`insert into schema_migrations (name) values (${f})`
    })
    applied.push(f)
  }
  return applied
}

if (import.meta.main) {
  const { sql } = await import('./db')
  const applied = await migrate(sql)
  console.log(applied.length ? `applied ${applied.join(', ')}` : 'up to date')
  await sql.close()
}
