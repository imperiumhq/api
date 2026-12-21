import { Hono, type Context } from 'hono'
import type { PersonKeys } from '../../../contract/types'
import { sql, type Sql } from '../../lib/db'
import { notFound } from '../../lib/http'
import { everyKeyOf } from '../../lib/keys'
import { notify } from '../../lib/notices'
import { audit, idParam, iso } from './common'
import { target } from './user-access'

export const userKeys = new Hono()

userKeys.get('/admin/users/:user/keys', async (c) => {
  const { id } = await target(c)
  const [passkeys, apiKeys, sshKeys] = await Promise.all([
    sql`select id::text, name, created_at, used_at from passkeys where user_id = ${id} order by created_at desc`,
    everyKeyOf(id),
    sql`select id::text, name, fingerprint, created_at, used_at from ssh_keys where user_id = ${id} order by created_at desc`,
  ])
  const dated = (r: { created_at: Date; used_at: Date | null }) => ({ createdAt: iso(r.created_at)!, usedAt: iso(r.used_at) })
  return c.json({
    passkeys: passkeys.map((r: any) => ({ id: r.id, name: r.name, ...dated(r) })),
    apiKeys,
    sshKeys: sshKeys.map((r: any) => ({ id: r.id, name: r.name, fingerprint: r.fingerprint, ...dated(r) })),
  } satisfies PersonKeys)
})

type Gone = { name: string; detail: Record<string, unknown> }
type Kind = { what: string; action: string; title: string; body: (name: string) => string; drop: (db: Sql, user: string, key: string) => Promise<Gone | null> }

const first = (rows: any[], detail: (r: any) => Record<string, unknown>): Gone | null => (rows[0] ? { name: rows[0].name, detail: detail(rows[0]) } : null)

const kinds: Record<'passkeys' | 'api-keys' | 'ssh-keys', Kind> = {
  passkeys: {
    what: 'Passkey',
    action: 'users.passkey_remove',
    title: 'A passkey was removed',
    body: (n) => `Staff of this panel removed the passkey ${n} from your account. It can not be used to sign in any more.`,
    drop: async (db, user, key) => first(await db`delete from passkeys where id = ${key} and user_id = ${user} returning name`, () => ({})),
  },
  'api-keys': {
    what: 'API key',
    action: 'users.api_key_remove',
    title: 'An API key was revoked',
    body: (n) => `Staff of this panel revoked your API key ${n}. Whatever used it has no access any more.`,
    drop: async (db, user, key) => first(await db`delete from api_keys where id = ${key} and user_id = ${user} returning name, prefix, application`, (r) => ({ prefix: r.prefix, application: r.application })),
  },
  'ssh-keys': {
    what: 'SSH key',
    action: 'users.ssh_key_remove',
    title: 'An SSH key was removed',
    body: (n) => `Staff of this panel removed the SSH key ${n} from your account. It can not be used for SFTP any more.`,
    drop: async (db, user, key) => first(await db`delete from ssh_keys where id = ${key} and user_id = ${user} returning name, fingerprint`, (r) => ({ fingerprint: r.fingerprint })),
  },
}

const remove = (kind: Kind) => async (c: Context) => {
  const { actor, id, user } = await target(c)
  const key = idParam(c, 'key', kind.what)
  await sql.begin(async (tx) => {
    const db = tx as unknown as Sql
    const gone = await kind.drop(db, id, key)
    if (!gone) throw notFound(kind.what)
    await audit(c, kind.action, user.username, { name: gone.name, ...gone.detail }, null, db)
    if (id !== actor.id) await notify({ user: id, kind: 'login', title: kind.title, body: kind.body(gone.name) }, db)
  })
  return c.body(null, 204)
}

userKeys.delete('/admin/users/:user/passkeys/:key', remove(kinds.passkeys))
userKeys.delete('/admin/users/:user/api-keys/:key', remove(kinds['api-keys']))
userKeys.delete('/admin/users/:user/ssh-keys/:key', remove(kinds['ssh-keys']))
