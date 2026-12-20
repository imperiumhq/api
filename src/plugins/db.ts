import { SQL } from 'bun'
import { token } from '../lib/crypto'
import { sql, type Sql } from '../lib/db'
import { schemaName } from './sdk/manifest'

const IDENT = /^plugin_[a-z0-9_]{1,56}$/

export function roleOf(id: string) {
  const name = schemaName(id)
  if (!IDENT.test(name)) throw new Error(`The plugin id ${id} does not make a safe database name.`)
  return name
}

const q = (ident: string) => `"${ident}"`

export async function ensureRole(id: string, db: Sql = sql) {
  const role = roleOf(id)
  const password = token(32)
  const [exists] = await db`select 1 from pg_roles where rolname = ${role}`
  if (!exists) await db.unsafe(`create role ${q(role)} login nosuperuser nocreatedb nocreaterole noinherit noreplication nobypassrls connection limit 4`)
  await db.unsafe(`alter role ${q(role)} with login nosuperuser nocreatedb nocreaterole noinherit noreplication nobypassrls connection limit 4 password '${password}'`)
  await db.unsafe(`alter role ${q(role)} set search_path = ${q(role)}`)
  await db.unsafe(`alter role ${q(role)} set statement_timeout = '10s'`)
  await db.unsafe(`alter role ${q(role)} set idle_in_transaction_session_timeout = '30s'`)
  await db.unsafe(`create schema if not exists ${q(role)} authorization ${q(role)}`)
  await db.unsafe(`revoke all on schema ${q(role)} from public`)
  return { role, password }
}

export async function dropRole(id: string, db: Sql = sql) {
  const role = roleOf(id)
  await db.unsafe(`drop schema if exists ${q(role)} cascade`)
  const [exists] = await db`select 1 from pg_roles where rolname = ${role}`
  if (exists) {
    await db.unsafe(`drop owned by ${q(role)} cascade`)
    await db.unsafe(`drop role ${q(role)}`)
  }
}

export function connect(role: string, password: string) {
  const u = new URL(process.env.DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/imperium')
  u.username = role
  u.password = password
  return new SQL(u.toString(), { max: 2, idleTimeout: 60, connectionTimeout: 10 })
}

export async function migrateSchema(conn: SQL, migrations: string[]) {
  await conn.unsafe('create table if not exists _imperium_migrations (n integer primary key, applied_at timestamptz not null default now())')
  const done = new Set((await conn.unsafe('select n from _imperium_migrations')).map((r: { n: number }) => r.n))
  for (const [i, text] of migrations.entries()) {
    if (done.has(i)) continue
    await conn.begin(async (tx) => {
      await tx.unsafe(text)
      await tx.unsafe('insert into _imperium_migrations (n) values ($1)', [i])
    })
  }
}
