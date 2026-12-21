import { createCipheriv, createHmac, generateKeyPairSync, randomBytes } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import { describe, expect, test } from 'bun:test'
import { oldKeys, openssh, reveal } from '../src/lib/ptero/crypt'
import { DumpError, DumpReader, readDump, type Want } from '../src/lib/ptero/dump'
import { eggOf, eventOf, mountsOf, mountTrouble, permissions, sameTemplate, schedule, serverOf, username } from '../src/lib/ptero/map'
import { byId } from '../src/lib/ptero/tables'

const want: Record<string, Want> = { users: { max: 100 }, eggs: { max: 100 }, activity_logs: { max: 3, tail: true } }

function read(sql: string, step = sql.length, needed = ['users']) {
  const r = new DumpReader(want)
  for (let i = 0; i < sql.length; i += step) r.write(sql.slice(i, i + step))
  r.finish()
  return r.result(needed)
}

const dump = `-- MySQL dump 10.13; it's a "header"
/*!40101 SET NAMES utf8mb4 */;
USE \`panel\`;
CREATE TABLE \`users\` (
  \`id\` int unsigned NOT NULL AUTO_INCREMENT,
  \`username\` varchar(191) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'a,b)',
  \`limit\` decimal(10,2) DEFAULT NULL COMMENT 'it''s; (odd)',
  PRIMARY KEY (\`id\`),
  UNIQUE KEY \`users_username_unique\` (\`username\`)
) ENGINE=InnoDB;
INSERT INTO \`users\` VALUES (1,'o\\'brien; DROP TABLE users;--',NULL),(2,'two\\\\','1.50');
INSERT INTO \`other\` VALUES (1,'INSERT INTO \`users\` VALUES (9,\\'x\\',NULL);');
DELIMITER ;;
CREATE TRIGGER t BEFORE INSERT ON users FOR EACH ROW BEGIN INSERT INTO users VALUES (7,'trigger',NULL); END ;;
DELIMITER ;
INSERT INTO users (username, id) VALUES (_utf8mb4'line\\nbreak' , 3), ('é''s', 4);
# done
`

describe('sql dumps', () => {
  test('are read as data, whatever size the pieces are', () => {
    for (const step of [1, 2, 3, 7, 64, 10_000]) {
      const t = read(dump, step)
      expect(t.users, `step ${step}`).toEqual([
        { id: '1', username: "o'brien; DROP TABLE users;--", limit: null },
        { id: '2', username: 'two\\', limit: '1.50' },
        { username: 'line\nbreak', id: '3' },
        { username: "é's", id: '4' },
      ])
      expect(t.other).toBeUndefined()
    }
  })

  test('that hold anything but plain values are refused', () => {
    const table = 'CREATE TABLE users (id int, username text);'
    expect(() => read(`${table}INSERT INTO users VALUES (1, (select password from mysql.user));`)).toThrow(DumpError)
    expect(() => read(`${table}INSERT INTO users VALUES (1, load_file('/etc/passwd'));`)).toThrow(DumpError)
    expect(() => read(`${table}INSERT INTO users VALUES (1);`)).toThrow(DumpError)
    expect(() => read(`${table}INSERT INTO users VALUES (1,'cut`)).toThrow('cut off')
    expect(() => read("INSERT INTO users VALUES (1,'x');")).toThrow('columns')
  })

  test('need one panel and keep only the newest activity', () => {
    const t = read(`CREATE TABLE users (id int);CREATE TABLE activity_logs (id int);INSERT INTO activity_logs VALUES (1),(2),(3),(4),(5);`)
    expect(t.activity_logs).toEqual([{ id: '3' }, { id: '4' }, { id: '5' }])
    expect(() => read('CREATE TABLE posts (id int);')).toThrow('does not look like')
    expect(() => read('USE a;CREATE TABLE users (id int);USE b;CREATE TABLE users (id int);')).toThrow('2 panels')
  })

  test('can be gzipped, and stop at the size limit', async () => {
    const body = (b: Uint8Array) => new Response(b as unknown as BodyInit).body!
    expect((await readDump(body(gzipSync(dump)), want, ['users'], { maxBytes: 1e6 })).users).toHaveLength(4)
    expect(readDump(body(gzipSync(dump)), want, ['users'], { maxBytes: 100 })).rejects.toThrow('GB')
    expect(readDump(body(new Uint8Array([0x50, 0x4b, 3, 4])), want, ['users'], { maxBytes: 100 })).rejects.toThrow('zip')
  })
})

const raw = randomBytes(32)
const key = `base64:${raw.toString('base64')}`

function laravel(text: string, serialize = true, k = raw) {
  const iv = randomBytes(16)
  const c = createCipheriv('aes-256-cbc', k, iv)
  const value = Buffer.concat([c.update(serialize ? `s:${Buffer.byteLength(text)}:"${text}";` : text), c.final()]).toString('base64')
  const mac = createHmac('sha256', k).update(iv.toString('base64') + value).digest('hex')
  return Buffer.from(JSON.stringify({ iv: iv.toString('base64'), value, mac, tag: '' })).toString('base64')
}

describe('encrypted columns', () => {
  test('open with the right key only', () => {
    const keys = oldKeys(`APP_KEY=${key}`)
    expect(reveal(keys, laravel('JBSWY3DPEHPK3PXP'))).toBe('JBSWY3DPEHPK3PXP')
    expect(reveal(keys, laravel('pä"ss;', false))).toBe('pä"ss;')
    expect(reveal(oldKeys(`base64:${randomBytes(32).toString('base64')}`), laravel('x'))).toBeNull()
    expect(reveal(oldKeys(`base64:${randomBytes(32).toString('base64')},${key}`), laravel('older'))).toBe('older')
    expect(reveal(null, laravel('x'))).toBeNull()
    expect(reveal(keys, 'not encrypted')).toBeNull()
    expect(oldKeys('base64:short')).toBeNull()
  })

  test('SSH keys come back in the format SSH uses', () => {
    const ed = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }) as string
    expect(openssh(ed)).toMatch(/^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI/)
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ type: 'spki', format: 'pem' }) as string
    expect(openssh(rsa)).toMatch(/^ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQ/)
    expect(openssh('-----BEGIN PRIVATE KEY-----\nx\n-----END PRIVATE KEY-----')).toBeNull()
  })

  test('PHP password hashes still work', async () => {
    const h = (await Bun.password.hash('hello-there', { algorithm: 'bcrypt', cost: 4 })).replace(/^\$2b\$/, '$2y$')
    expect(await Bun.password.verify('hello-there', h)).toBe(true)
    expect(await Bun.password.verify('hello-you', h)).toBe(false)
  })
})

describe('mapping', () => {
  test('permissions never grow', () => {
    expect(permissions(['control.console', 'file.read', 'file.sftp']).granted).toEqual(['console.send', 'console.prompts', 'files.read', 'files.sftp'])
    const some = permissions(['file.create', 'something.else'])
    expect(some.granted).toEqual([])
    expect(some.dropped.sort()).toEqual(['file.create', 'something.else'])
    expect(permissions(['file.create', 'file.update']).granted).toEqual(['files.write'])
    expect(permissions('nope').granted).toEqual([])
  })

  test('usernames stay as they are unless they can not', () => {
    const taken = new Set(['steve'])
    expect(username('alex.k_9', (n) => taken.has(n))).toBe('alex.k_9')
    expect(username('steve', (n) => taken.has(n))).toBe('steve-2')
    expect(username('a'.repeat(50), () => false)).toHaveLength(32)
    expect(username('x', () => false)).toBe('user-x')
  })

  test('eggs inherit from their parent and keep lower case variables', () => {
    const parent = { id: '1', uuid: 'a', name: 'Paper', startup: 'java', docker_images: '{"Java 21":"~ghcr.io/pterodactyl/yolks:java_21"}', config_stop: 'stop', config_files: '{"server.properties":{"parser":"properties","find":{}}}', config_startup: '{"done":"Done"}', config_logs: '{}', script_install: 'echo hi', script_container: 'alpine', script_entry: 'ash', nest_id: '1' }
    const child = { ...parent, id: '2', uuid: 'b', name: 'My Paper', config_stop: null, config_files: null, config_startup: null, script_install: null, script_container: 'debian', config_from: '1', copy_script_from: '1' }
    const e = eggOf(child, byId([parent, child]), byId([{ id: '1', name: 'Minecraft' }]), [
      { id: '5', egg_id: '2', name: 'Jar', env_variable: 'SERVER_JARFILE', default_value: 'server.jar', rules: 'required|string', user_viewable: '1', user_editable: '0' },
      { id: '6', egg_id: '2', name: 'Mode', env_variable: 'mode', default_value: null, rules: '["nullable","string"]', user_viewable: '0', user_editable: '0' },
      { id: '7', egg_id: '2', name: 'Bad', env_variable: '1BAD', default_value: '', rules: '', user_viewable: '1', user_editable: '1' },
    ])
    expect(e.template).toMatchObject({ name: 'My Paper', game: 'minecraft', stop: 'stop', installScript: 'echo hi', installImage: 'alpine', configStartup: { done: 'Done' }, images: [{ label: 'Java 21', image: 'ghcr.io/pterodactyl/yolks:java_21' }] })
    expect(e.template.variables.map((v) => [v.env, v.rules, v.userEditable])).toEqual([['SERVER_JARFILE', 'required|string', false], ['mode', 'nullable|string', false]])
    expect(e.skipped).toEqual(['1BAD'])
    expect(sameTemplate(e.template, { ...e.template, variables: [...e.template.variables].reverse() })).toBe(true)
    expect(sameTemplate(e.template, { ...e.template, startup: 'other' })).toBe(false)
  })

  test('schedules keep their order and refuse what can not run', () => {
    const s = { id: '1', name: 'Nightly', cron_minute: '0', cron_hour: '4', cron_day_of_month: '*', cron_month: '*', cron_day_of_week: '*', is_active: '1', only_when_online: '0' }
    const r = schedule(s, [{ sequence_id: '2', action: 'power', payload: 'restart', time_offset: '60' }, { sequence_id: '1', action: 'command', payload: 'say hi', time_offset: '0' }], 'Europe/Berlin')
    expect(r).toEqual({ plan: { name: 'Nightly', cron: '0 4 * * *', enabled: true, onlyWhenOnline: false, steps: [{ action: 'command', payload: 'say hi', delaySecs: 0, continueOnFailure: false }, { action: 'power', payload: 'restart', delaySecs: 60, continueOnFailure: false }] } })
    expect(schedule(s, [], 'UTC')).toHaveProperty('why')
    expect(schedule({ ...s, cron_minute: '99' }, [{ action: 'backup' }], 'UTC')).toHaveProperty('why')
    expect(schedule(s, [{ action: 'delete_files', payload: '/logs' }], 'UTC')).toHaveProperty('why')
  })

  test('server limits follow what they meant in Pterodactyl', () => {
    const s = serverOf({ id: '1', uuid: 'AAAAAAAA-0000-4000-8000-000000000001', name: 'n'.repeat(100), status: null, memory: '0', swap: '-1', disk: '5000', io: '500', cpu: '200', oom_disabled: '1', threads: '0-3', database_limit: null, backup_limit: null, allocation_limit: '3', startup: 'x', image: '~img' })!
    expect(s).toMatchObject({ short: 'aaaaaaaa', memory: 0, swap: -1, oomKiller: false, databases: 100, backups: 0, ports: 2, image: 'img', installed: true, status: null })
    expect(s.name).toHaveLength(64)
    expect(serverOf({ id: '1', uuid: '../../etc' })).toBeNull()
  })

  test('mounts keep to the servers that have them, and stay out of system folders', () => {
    const t = { mounts: [{ id: '1', name: 'maps', source: '/srv/maps/', target: '/home/container/maps', read_only: '1', user_mountable: '0' }], egg_mount: [{ mount_id: '1', egg_id: '1' }], mount_node: [{ mount_id: '1', node_id: '1' }], mount_server: [{ mount_id: '1', server_id: '1' }] }
    const [m] = mountsOf(t)
    expect(m).toMatchObject({ source: '/srv/maps', servers: ['1'], nodes: ['1'], readOnly: true })
    expect(mountTrouble(m!)).toBeNull()
    expect(mountTrouble({ ...m!, servers: [] })).toContain('no server')
    expect(mountTrouble({ ...m!, source: '/var/lib/pterodactyl/volumes' })).toContain('may not')
    expect(mountTrouble({ ...m!, source: '/var' })).toContain('may not')
    expect(mountTrouble({ ...m!, target: '/home/container' })).toContain('cover')
  })

  test('activity names', () => {
    expect(eventOf('server:power.start')).toBe('server.power.start')
    expect(eventOf('server:file.write')).toBe('file.write')
    expect(eventOf('user:api-key.create')).toBeNull()
  })
})
