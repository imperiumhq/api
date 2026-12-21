import { beforeEach, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ask, helper, helperStatus, pending, withdraw } from '../src/lib/updater'

const ID = '6d3c1f0e-8a4b-4c55-9f61-2b9e6f0f7a11'
let dir = ''

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'imperium-updater-'))
  await mkdir(join(dir, 'status'))
  process.env.UPDATER_DIR = dir
})

const status = (v: unknown) => writeFile(join(dir, 'status', 'status.json'), typeof v === 'string' ? v : JSON.stringify(v))
const good = { id: ID, from: '1.0.0', to: '1.1.0', state: 'running', step: 'backup', steps: [{ step: 'check', at: 100 }], startedAt: 100 }

describe('finding the helper', () => {
  test('without the folder there is none', async () => {
    delete process.env.UPDATER_DIR
    expect(await helper()).toBeNull()
    expect(await helperStatus()).toBeNull()
    expect(await pending()).toBe(false)
  })

  test('it has to speak this version and look after the API', async () => {
    const write = (v: unknown) => writeFile(join(dir, 'status', 'helper.json'), JSON.stringify(v))
    expect(await helper()).toBeNull()
    await write({ protocol: 1, version: 'v1.0.0', installed: '1.0.0', services: ['api', 'panel'], layout: 1 })
    expect(await helper()).toEqual({ version: 'v1.0.0', installed: '1.0.0', services: ['api', 'panel'], layout: 1 })
    await write({ protocol: 2, services: ['api'], layout: 1 })
    expect(await helper()).toBeNull()
    await write({ protocol: 1, services: ['panel'], layout: 1 })
    expect(await helper()).toBeNull()
  })
})

describe('reading its status', () => {
  test('a running update', async () => {
    await status(good)
    expect(await helperStatus()).toMatchObject({ id: ID, state: 'running', step: 'backup', steps: [{ step: 'check', at: '1970-01-01T00:01:40.000Z' }], backup: null, migrations: [], finishedAt: null })
  })

  test('half written or odd files count as no news', async () => {
    for (const bad of ['', '{', '[]', { ...good, id: 'x' }, { ...good, state: 'owned' }, { ...good, step: 'reboot' }, { ...good, startedAt: 'now' }]) {
      await status(bad)
      expect(await helperStatus()).toBeNull()
    }
  })
})

describe('asking', () => {
  test('writes an id and a version and nothing else', async () => {
    await ask(ID, '1.1.0-beta.2')
    expect(await readdir(join(dir, 'inbox'))).toEqual(['request.json'])
    expect(JSON.parse(await readFile(join(dir, 'inbox', 'request.json'), 'utf8'))).toEqual({ id: ID, version: '1.1.0-beta.2' })
    expect(await pending()).toBe(true)
    await withdraw()
    expect(await pending()).toBe(false)
  })

  test('refuses anything that is not a release version', async () => {
    await expect(ask(ID, 'latest')).rejects.toThrow()
    await expect(ask('x', '1.0.0')).rejects.toThrow()
    expect(await pending()).toBe(false)
  })
})
