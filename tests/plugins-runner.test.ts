import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import type { Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { frame, frameReader, MAX_FRAME, type Frame } from '../src/plugins/runner/frames'
import { relative } from '../src/plugins/runner/paths'
import { serveRunner } from '../src/plugins/runner/server'
import { bwrapAvailable, isolationFor } from '../src/plugins/supervisor'
import { api, signIn, user } from './helpers'
import { manifest, pkg, raw, SERVER_JS, upload } from './plugin-kit'

const dir = mkdtempSync(join(tmpdir(), 'imperium-runner-'))
const socket = join(dir, 'plugins.sock')
const swept: number[] = []
const before = { socket: process.env.PLUGIN_RUNNER_SOCKET, mode: process.env.PLUGIN_SANDBOX }
let server: Server | null = null

const listen = async () => {
  server = serveRunner({
    socket,
    root: dir,
    runtime: join(import.meta.dir, '..', 'src', 'plugins', 'sdk', 'server', 'runtime.ts'),
    as: (_uid, cmd) => cmd,
    sweep: async (uid, at) => {
      swept.push(uid)
      rmSync(at, { recursive: true, force: true })
    },
  })
  while (!existsSync(socket)) await Bun.sleep(5)
}

const until = async (ok: () => boolean | Promise<boolean>) => {
  for (let i = 0; i < 200; i++) {
    if (await ok()) return true
    await Bun.sleep(25)
  }
  return false
}

beforeAll(async () => {
  process.env.PLUGIN_RUNNER_SOCKET = socket
  delete process.env.PLUGIN_SANDBOX
  await listen()
})

afterAll(() => {
  server?.close()
  rmSync(dir, { recursive: true, force: true })
  if (before.socket === undefined) delete process.env.PLUGIN_RUNNER_SOCKET
  else process.env.PLUGIN_RUNNER_SOCKET = before.socket
  if (before.mode === undefined) delete process.env.PLUGIN_SANDBOX
  else process.env.PLUGIN_SANDBOX = before.mode
})

async function boss() {
  const u = await user({ username: 'boss', admin: true })
  return signIn(u.id)
}

const PERMS = ['storage', 'routes', 'jobs', 'events']
const build = () => pkg(manifest({ permissions: PERMS, server: 'dist/server.js' }), { 'dist/server.js': `import { big } from './big.js'\n${SERVER_JS.replace("r.get('/me'", "r.get('/big', (c) => c.json({ n: big.length, echo: big }))\n    r.get('/me'")}`, 'dist/big.js': `export const big = 'x'.repeat(2000000)` })

describe('frames', () => {
  test('survive any split and keep their order', () => {
    const bytes = Buffer.concat([frame('S', '{"a":1}'), frame('D', new Uint8Array(70_000).fill(7)), frame('G')])
    for (const step of [1, 3, 4096, bytes.length]) {
      const got: Frame[] = []
      const read = frameReader((f) => got.push(f))
      for (let i = 0; i < bytes.length; i += step) read(bytes.subarray(i, i + step))
      expect(got.map((f) => [f.kind, f.data.length])).toEqual([['S', 7], ['D', 70_000], ['G', 0]])
    }
  })

  test('refuse an oversized frame before it is read', () => {
    const head = new Uint8Array(5)
    new DataView(head.buffer).setUint32(1, MAX_FRAME + 1)
    expect(() => frameReader(() => {})(head)).toThrow('over 1 MB')
    expect(() => frame('D', new Uint8Array(MAX_FRAME + 1))).toThrow('over 1 MB')
  })

  test('package paths stay inside the package', () => {
    expect(relative('dist/server.js')).toBe(true)
    for (const p of ['../x', '/etc/passwd', 'a/../../b', 'a//b', '', 'a\u0000b', './a', 'a\\b']) expect(relative(p)).toBe(false)
  })
})

describe('the plugin runner', () => {
  test('sandboxed plugins go to the runner and never to a plain process', () => {
    expect(isolationFor(false)).toBe('runner')
    expect(isolationFor(true)).toBe(bwrapAvailable() ? 'sandbox' : 'process')
  })

  test('runs a plugin with files, storage, big answers and a clean stop', async () => {
    const cookie = await boss()
    expect((await upload(cookie, build())).status).toBe(201)
    const on = await api('POST', '/admin/plugins/acme.notes/enable', { cookie })
    expect(on.status).toBe(200)
    expect(on.data.runtime).toMatchObject({ state: 'running', isolation: 'sandbox' })
    const env = JSON.parse((await raw('GET', '/plugins/acme.notes/env', { cookie })).text)
    expect(env.keys).not.toContain('APP_KEY')
    expect(env.keys).not.toContain('DATABASE_URL')
    expect(env.env.IMPERIUM_PLUGIN_TRUSTED).toBe('0')
    expect((await raw('POST', '/plugins/acme.notes/notes', { cookie, body: '{"body":"hello"}', headers: { 'content-type': 'application/json' } })).status).toBe(201)
    expect(JSON.parse((await raw('GET', '/plugins/acme.notes/notes', { cookie })).text)).toEqual([{ body: 'hello' }])
    expect(JSON.parse((await raw('GET', '/plugins/acme.notes/big', { cookie })).text).echo.length).toBe(2_000_000)
    const n = swept.length
    await api('POST', '/admin/plugins/acme.notes/disable', { cookie })
    expect(await until(() => swept.length > n)).toBe(true)
    expect(readdirSync(dir).filter((f) => f.startsWith('p-'))).toEqual([])
  })

  test('a crashed plugin comes back', async () => {
    const cookie = await boss()
    await upload(cookie, build())
    await api('POST', '/admin/plugins/acme.notes/enable', { cookie })
    await raw('GET', '/plugins/acme.notes/crash', { cookie })
    expect(await until(async () => (await raw('GET', '/plugins/acme.notes/me', { cookie })).status === 200)).toBe(true)
  })

  test('nothing runs when the runner is down', async () => {
    server!.close()
    rmSync(socket, { force: true })
    const cookie = await boss()
    await upload(cookie, build())
    const on = await api('POST', '/admin/plugins/acme.notes/enable', { cookie })
    expect(JSON.stringify(on.data)).toContain('sandbox is not running')
    expect((await raw('GET', '/plugins/acme.notes/env', { cookie })).status).not.toBe(200)
    await listen()
  })
})
