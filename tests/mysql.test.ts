import { SQL } from 'bun'
import { describe, expect, test } from 'bun:test'
import { ApiError } from '../src/lib/http'
import { account, explain, grantIdent, ident, options, provisioner, remoteOk, secret, statements, type Conn, type HostLogin } from '../src/lib/mysql'
import { mysqlError } from '../src/lib/ptero/mysql'

const login: HostLogin = { host: '127.0.0.1', port: 3306, username: 'root', password: 'root', tls: 'off', ca: null }
const PW = 'abcdefghijkmnopqrstuvwxy'

function fake(answer: (text: string) => Record<string, unknown>[] | void = () => []) {
  const ran: string[] = []
  let closed = 0
  const dial = async (): Promise<Conn> => ({
    run: async (text) => {
      ran.push(text)
      return answer(text) ?? []
    },
    close: async () => void closed++,
  })
  return { ran, closed: () => closed, p: provisioner(dial, async () => login) }
}

describe('quoting', () => {
  test('names, users and passwords only take what the panel makes itself', () => {
    expect(ident('s1_shop')).toBe('`s1_shop`')
    for (const bad of ['', 'a`b', 'a b', "a'b", 'a;b', 'a\\b', 'x'.repeat(65), 'a-b', 'a%']) expect(() => ident(bad)).toThrow(ApiError)
    expect(account('u1_abc', '%')).toBe("'u1_abc'@'%'")
    expect(account('u1_abc', '203.0.113.0/255.255.255.0')).toBe("'u1_abc'@'203.0.113.0/255.255.255.0'")
    for (const [u, r] of [["u'", '%'], ['u', "%' OR '1"], ['u\\', '%'], ['u', 'a\\'], ['u'.repeat(33), '%'], ['u', '']]) expect(() => account(u!, r!)).toThrow(ApiError)
    expect(secret(PW)).toBe(`'${PW}'`)
    for (const bad of ['short', `${PW}'`, `${PW}\\`, `${PW}\n`]) expect(() => secret(bad)).toThrow(ApiError)
    expect(remoteOk('10.0.%')).toBe(true)
    expect(remoteOk('a b')).toBe(false)
  })

  test('underscores are wildcards in a grant, unless the server takes them as they are', () => {
    expect(grantIdent('s1_a_b', false)).toBe('`s1\\_a\\_b`')
    expect(grantIdent('s1_a_b', true)).toBe('`s1_a_b`')
    expect(statements.grant('s1_a', 'u1_x', '%', false)).toEndWith("ON `s1\\_a`.* TO 'u1_x'@'%'")
    expect(statements.grant('s1_a', 'u1_x', '%', false)).not.toMatch(/GRANT OPTION|SUPER|FILE|ALL PRIV/)
  })

  test('the connection limit is a plain number', () => {
    expect(statements.user('u1_x', '%', PW, 5)).toEndWith('WITH MAX_USER_CONNECTIONS 5')
    for (const bad of [-1, 1.5, Number.NaN, '1; drop' as unknown as number]) expect(() => statements.limit('u1_x', '%', bad)).toThrow(ApiError)
  })
})

describe('provisioner', () => {
  test('create makes the database, the user and the grant, and closes the connection', async () => {
    const f = fake()
    await f.p.create('1', 's1_shop', 'u1_x', PW, '%', 3)
    expect(f.ran.map((x) => x.split(' ').slice(0, 2).join(' '))).toEqual(['SHOW VARIABLES', 'CREATE DATABASE', 'CREATE USER', 'GRANT SELECT,'])
    expect(f.closed()).toBe(1)
  })

  test('a database that is already there is refused and never dropped', async () => {
    const f = fake((t) => {
      if (t.startsWith('CREATE DATABASE')) throw Object.assign(new Error("Can't create database"), { errno: 1007 })
    })
    const e = await f.p.create('1', 's1_shop', 'u1_x', PW, '%').catch((x) => x)
    expect(e).toMatchObject({ status: 409, code: 'database_exists' })
    expect(f.ran.some((t) => t.startsWith('DROP'))).toBe(false)
  })

  test('a user that is already there only undoes the new database', async () => {
    const f = fake((t) => {
      if (t.startsWith('CREATE USER')) throw Object.assign(new Error('Operation CREATE USER failed'), { errno: 1396 })
    })
    await expect(f.p.create('1', 's1_shop', 'u1_x', PW, '%')).rejects.toThrow(ApiError)
    expect(f.ran.filter((t) => t.startsWith('DROP'))).toEqual(['DROP DATABASE IF EXISTS `s1_shop`'])
  })

  test('a failed grant undoes both', async () => {
    const f = fake((t) => {
      if (t.startsWith('GRANT')) throw Object.assign(new Error('denied'), { errno: 1044 })
    })
    await expect(f.p.create('1', 's1_shop', 'u1_x', PW, '%')).rejects.toThrow('grant option')
    expect(f.ran.filter((t) => t.startsWith('DROP'))).toEqual(["DROP USER IF EXISTS 'u1_x'@'%'", 'DROP DATABASE IF EXISTS `s1_shop`'])
  })

  test('partial_revokes turns the escaping off', async () => {
    const f = fake((t) => (t.startsWith('SHOW') ? [{ Variable_name: 'partial_revokes', Value: 'ON' }] : []))
    await f.p.create('1', 's1_shop', 'u1_x', PW, '%')
    expect(f.ran.at(-1)).toContain('`s1_shop`.*')
  })

  test('changing the address renames the user last', async () => {
    const f = fake()
    await f.p.change('1', 'u1_x', '%', '10.0.0.5', 2)
    expect(f.ran).toEqual(["ALTER USER 'u1_x'@'%' WITH MAX_USER_CONNECTIONS 2", "RENAME USER 'u1_x'@'%' TO 'u1_x'@'10.0.0.5'"])
  })

  test('find tells the database and the user apart', async () => {
    const f = fake((t) => (t.includes('schemata') ? [{ name: 's1_a' }, { name: 's1_b' }] : t.includes('mysql.user') ? [{ username: 'u1_a', remote: '%' }, { username: 'u1_b', remote: 'localhost' }] : []))
    const found = await f.p.find('1', [
      { name: 's1_a', username: 'u1_a', remote: '%' },
      { name: 's1_b', username: 'u1_b', remote: '%' },
      { name: 's1_c', username: 'u1_c', remote: '%' },
    ])
    expect(Object.fromEntries(found)).toEqual({ s1_a: { database: true, user: true }, s1_b: { database: true, user: false }, s1_c: { database: false, user: false } })
  })

  test('an empty database has a size of 0', async () => {
    const f = fake(() => [{ name: 's1_a', bytes: '16384' }])
    expect(Object.fromEntries(await f.p.sizes('1', ['s1_a', 's1_b']))).toEqual({ s1_a: 16384, s1_b: 0 })
  })

  test('the test makes a database and takes it away again', async () => {
    const f = fake((t) => (t.includes('VERSION()') ? [{ version: '11.4.2-MariaDB-ubu2404' }] : []))
    expect(await f.p.test(login)).toEqual({ ok: true, engine: 'mariadb', version: '11.4.2-MariaDB-ubu2404', error: null })
    expect(f.ran.filter((t) => t.startsWith('DROP'))).toHaveLength(2)
    const bad = fake((t) => {
      if (t.includes('VERSION()')) return [{ version: '8.4.0' }]
      if (t.startsWith('CREATE DATABASE')) throw Object.assign(new Error('no'), { errno: 1044 })
    })
    expect(await bad.p.test(login)).toMatchObject({ ok: false, engine: 'mysql', version: '8.4.0' })
  })
})

describe('errors', () => {
  test('are plain sentences without what the server was sent', () => {
    const e = explain(Object.assign(new Error(`You have an error in your SQL syntax near 'IDENTIFIED BY '${PW}''`), { errno: 1064 }))
    expect(e.message).toBe('The database server refused that with error 1064.')
    expect(explain(Object.assign(new Error('x'), { errno: 1045 }))).toMatchObject({ status: 502, code: 'database_host_denied' })
    expect(explain(Object.assign(new Error('Connection refused'), { code: 'ERR_MYSQL_CONNECTION_REFUSED' }))).toMatchObject({ status: 503, code: 'database_host_offline' })
    expect(explain(Object.assign(new Error('Connection timed out'), { code: 'ERR_MYSQL_CONNECTION_TIMEOUT' })).message).toContain('in time')
    const noTls = Object.assign(new Error('Authentication failed'), { code: 'ERR_MYSQL_AUTHENTICATION_FAILED' })
    expect(explain(noTls, 'require').message).toContain('set Encryption to Off')
    expect(explain(noTls, 'verify').message).toContain('set Encryption to Off')
    expect(explain(noTls, 'off').message).toContain('sign-in method')
    expect(mysqlError(noTls, true).message).toContain('untick Encrypt the connection')
    expect(mysqlError(noTls, false).message).toContain('sign-in method')
    const mine = new ApiError(409, 'x', 'y')
    expect(explain(mine)).toBe(mine)
  })
})

test("the panel's own DATABASE_URL never leaks into a connection to a database host", () => {
  const was = process.env.DATABASE_URL
  process.env.DATABASE_URL = 'postgres://panel:secret@10.9.8.7:5432/imperium?sslmode=require'
  try {
    const seen = (l: HostLogin) => (new SQL(options(l, '127.0.0.1')) as unknown as { options: { database: string; hostname: string; username: string; password: string; port: number; sslMode: number } }).options
    expect(seen(login)).toMatchObject({ database: 'information_schema', hostname: '127.0.0.1', username: 'root', password: 'root', port: 3306, sslMode: 0 })
    expect(seen({ ...login, tls: 'require' }).sslMode).toBeGreaterThan(0)
    expect(seen({ ...login, tls: 'verify' }).sslMode).toBeGreaterThan(seen({ ...login, tls: 'require' }).sslMode)
  } finally {
    if (was === undefined) delete process.env.DATABASE_URL
    else process.env.DATABASE_URL = was
  }
})
