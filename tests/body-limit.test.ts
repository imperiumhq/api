import { beforeEach, describe, expect, test } from 'bun:test'
import { createApp } from '../src/app'
import { sql } from '../src/lib/db'
import { resetLimits } from '../src/lib/ratelimit'
import { serving } from '../src/serve'
import { signIn, user } from './helpers'

const KIB = 1024
beforeEach(() => resetLimits())

async function live(run: (at: string) => Promise<void>) {
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', ...serving(createApp()) })
  try {
    await run(`http://127.0.0.1:${server.port}/api`)
  } finally {
    server.stop(true)
  }
}

function dripping(size: number) {
  let left = size
  let given = 0
  const stream = new ReadableStream<Uint8Array>({
    async pull(ctl) {
      if (left <= 0) return ctl.close()
      const n = Math.min(left, 32 * KIB)
      left -= n
      given += n
      ctl.enqueue(new Uint8Array(n).fill(97))
      await Bun.sleep(1)
    },
  })
  return { stream, given: () => given }
}

const post = (url: string, body: BodyInit, headers: Record<string, string> = {}, method = 'POST') => fetch(url, { method, body, headers: { 'content-type': 'application/json', ...headers } })

describe('requests without a session', () => {
  test('are read up to a small size, however they are sent', () =>
    live(async (at) => {
      const big = JSON.stringify({ login: 'a', password: 'x'.repeat(100 * KIB) })
      for (const path of ['login', 'register', 'forgot', 'reset', 'invite', 'invite/accept', 'verify-email', 'setup', 'passkey', 'two-factor']) {
        const r = await post(`${at}/auth/${path}`, big)
        expect([path, r.status, ((await r.json()) as any).error.code]).toEqual([path, 413, 'too_large'])
      }
      const slow = dripping(32 * 1024 * KIB)
      const r = await post(`${at}/auth/login`, slow.stream).catch(() => null)
      if (r) expect(r.status).toBe(413)
      expect(slow.given()).toBeLessThan(16 * 1024 * KIB)
    }))

  test('are told to sign in when they send a lot to a page that needs it', () =>
    live(async (at) => {
      const r = await post(`${at}/servers/smp00001/files/content?path=/a`, 'x'.repeat(200 * KIB), {}, 'PUT')
      expect(r.status).toBe(401)
    }))

  test('still work at a normal size', () =>
    live(async (at) => {
      const u = await user({ username: 'mara', password: 'a long password' })
      const r = await post(`${at}/auth/login`, JSON.stringify({ login: 'mara', password: 'a long password' }))
      expect(r.status).toBe(200)
      expect(((await r.json()) as any).user.id).toBe(u.id)
      const form = await fetch(`${at}/auth/sso/saml/callback`, { method: 'POST', body: new URLSearchParams({ SAMLResponse: 'x'.repeat(200 * KIB) }), redirect: 'manual' })
      expect(form.status).not.toBe(413)
    }))
})

test('people who are signed in can still send more', () =>
  live(async (at) => {
    const u = await user({ username: 'mara', password: 'a long password' })
    const cookie = await signIn(u.id)
    const r = await post(`${at}/me`, JSON.stringify({ name: 'Mara', extra: 'x'.repeat(500 * KIB) }), { cookie }, 'PATCH')
    expect(r.status).toBe(200)
    expect((await sql`select name from users where id = ${u.id}`)[0].name).toBe('Mara')
  }))

test('the address of a visitor is still known after their request was read', () =>
  live(async (at) => {
    const password = 'a long enough password'
    const u = await user({ password })
    expect((await post(`${at}/auth/login`, JSON.stringify({ login: u.username, password }))).status).toBe(200)
    const [s] = await sql`select host(ip) as ip from sessions where user_id = ${u.id} order by created_at desc limit 1`
    expect(s.ip).toMatch(/^(::ffff:)?127\.0\.0\.1$/)
  }))
