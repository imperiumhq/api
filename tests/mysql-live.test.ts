import { describe, expect, test } from 'bun:test'
import { connect, provisioner, type HostLogin } from '../src/lib/mysql'

const servers = [
  { engine: 'mysql' as const, at: process.env.TEST_MYSQL, tls: 'require' as const },
  { engine: 'mariadb' as const, at: process.env.TEST_MARIADB, tls: 'off' as const },
]

const loginFor = (at: string, tls: HostLogin['tls']): HostLogin => {
  const i = at.lastIndexOf(':')
  return { host: at.slice(0, i), port: Number(at.slice(i + 1)), username: 'root', password: 'test', tls, ca: null }
}

const id = Math.random().toString(36).slice(2, 8)
const PW = 'abcdefghijkmnopqrstuvwxy'
const NEW = 'zyxwvutsrqponmkjihgfedcb'

for (const s of servers)
  describe.skipIf(!s.at)(`a real ${s.engine}`, () => {
    const root = loginFor(s.at ?? 'none:1', s.tls)
    const p = provisioner(connect, async () => root)
    const name = `s1_live_${id}`
    const username = `u1_${id}`
    const as = async (password: string, text: string) => {
      const c = await connect({ ...root, username, password })
      try {
        return await c.run(text)
      } finally {
        await c.close()
      }
    }

    test('the admin test passes and leaves nothing behind', async () => {
      const r = await p.test(root)
      expect(r).toMatchObject({ ok: true, engine: s.engine, error: null })
      const c = await connect(root)
      const left = await c.run("SELECT CAST(schema_name AS CHAR) AS name FROM information_schema.schemata WHERE schema_name LIKE 'imperium\\_test\\_%'")
      await c.close()
      expect(left).toHaveLength(0)
    })

    test('a wrong password is said plainly', async () => {
      expect(await p.test({ ...root, password: 'wrong' })).toMatchObject({ ok: false, error: expect.stringContaining('refused the login') })
      expect(await p.test({ ...root, port: 1 })).toMatchObject({ ok: false, error: expect.stringContaining('not answering') })
    })

    test('people can use the database, and only that one', async () => {
      await p.create('1', name, username, PW, '%', 5)
      await as(PW, `CREATE TABLE \`${name}\`.t (id INT PRIMARY KEY, v TEXT)`)
      await as(PW, `INSERT INTO \`${name}\`.t VALUES (1, 'hi')`)
      expect((await as(PW, `SELECT id FROM \`${name}\`.t`))[0]).toMatchObject({ id: 1 })
      await expect(as(PW, 'CREATE DATABASE not_allowed')).rejects.toThrow()
      await expect(as(PW, 'SELECT user FROM mysql.user')).rejects.toThrow()
      await p.create('1', name.replace('live_', 'livex'), `${username}b`, PW, '%')
      await expect(as(PW, `CREATE TABLE \`${name.replace('live_', 'livex')}\`.t (id INT)`)).rejects.toThrow()
      await p.drop('1', name.replace('live_', 'livex'), `${username}b`, '%')
    })

    test('making it twice is refused and keeps the first', async () => {
      await expect(p.create('1', name, `${username}c`, PW, '%')).rejects.toMatchObject({ code: 'database_exists' })
      expect((await as(PW, `SELECT id FROM \`${name}\`.t`)).length).toBe(1)
    })

    test('find, size, a new password and a new address', async () => {
      expect((await p.find('1', [{ name, username, remote: '%' }])).get(name)).toEqual({ database: true, user: true })
      expect((await p.sizes('1', [name])).get(name)).toBeGreaterThanOrEqual(0)
      await p.password('1', username, NEW, '%')
      await expect(as(PW, 'SELECT 1')).rejects.toThrow()
      expect((await as(NEW, 'SELECT 1 AS one')).length).toBe(1)
      await p.change('1', username, '%', '203.0.113.4', 2)
      await expect(as(NEW, 'SELECT 1')).rejects.toThrow()
      await p.change('1', username, '203.0.113.4', '%', 2)
      expect((await as(NEW, 'SELECT 1 AS one')).length).toBe(1)
    })

    test('drop takes both away and can be repeated', async () => {
      await p.drop('1', name, username, '%')
      await p.drop('1', name, username, '%')
      expect((await p.find('1', [{ name, username, remote: '%' }])).get(name)).toEqual({ database: false, user: false })
    })
  })
