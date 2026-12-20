import { Hono } from 'hono'
import { me } from '../lib/auth'
import { sql } from '../lib/db'
import { ApiError, bad, body, notFound } from '../lib/http'
import { meView } from '../routes/account'
import { signedIn } from '../routes/auth'
import { DEMO_PASSWORD, DEMO_USERNAME, isDemo, nextReset, RESET_EVERY_MS } from './mode'

export const demoInfo = new Hono()

demoInfo.get('/demo', async (c) => {
  if (!isDemo()) throw notFound('Demo')
  const [r] = await sql`select value from panel_settings where key = 'demo.reset_at'`
  return c.json({ demo: true, username: DEMO_USERNAME, password: DEMO_PASSWORD, resetAt: (r?.value as { at?: string } | undefined)?.at ?? null, nextResetAt: nextReset().toISOString(), resetEveryMinutes: RESET_EVERY_MS / 60_000 })
})

demoInfo.post('/demo/enter', async (c) => {
  if (!isDemo()) throw notFound('Demo')
  const [u] = await sql`select id::text from users where username = ${DEMO_USERNAME}`
  if (!u) throw new ApiError(503, 'demo_resetting', 'The demo is resetting. Try again in a few seconds.')
  await signedIn(c, u.id, 'password', false)
  return c.json({ twoFactor: false, user: await meView(u.id) })
})

export const demoStub = new Hono()

type Note = { id: number; server: string; player: string; body: string; author: string; at: string }

const notesKey = (server: string) => `notes:${server}`
const clean = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '')

async function serverRef(ref: string) {
  const [s] = await sql`select short_id from servers where short_id = ${ref} or uuid::text = ${ref}`
  if (!s) throw notFound('Server')
  return s.short_id as string
}

async function notes(server: string): Promise<Note[]> {
  const [r] = await sql`select value from plugin_kv where plugin_id = 'acme.player-notes' and user_id is null and key = ${notesKey(server)}`
  return Array.isArray(r?.value) ? (r.value as Note[]) : []
}

async function save(server: string, list: Note[]) {
  await sql`insert into plugin_kv (plugin_id, user_id, key, value) values ('acme.player-notes', null, ${notesKey(server)}, ${list.slice(0, 50)})
    on conflict (plugin_id, coalesce(user_id, 0), key) do update set value = excluded.value, updated_at = now()`
}

demoStub.get('/plugins/acme.player-notes/notes', async (c) => {
  me(c)
  const server = await serverRef(clean(c.req.query('server'), 64))
  const player = clean(c.req.query('player'), 64).toLowerCase()
  const list = await notes(server)
  return c.json(player ? list.filter((n) => n.player.toLowerCase() === player) : list)
})

demoStub.post('/plugins/acme.player-notes/notes', async (c) => {
  const u = me(c)
  const b = await body(c)
  const server = await serverRef(clean(b.server, 64))
  const player = clean(b.player, 64)
  const text = clean(b.body, 500)
  if (!player || !text) throw bad('A note needs a player and some text.')
  const list = await notes(server)
  const note: Note = { id: Math.max(0, ...list.map((n) => n.id)) + 1, server, player, body: text, author: u.username, at: new Date().toISOString() }
  await save(server, [note, ...list])
  return c.json(note, 201)
})

demoStub.delete('/plugins/acme.player-notes/notes/:id', async (c) => {
  me(c)
  const id = Number(c.req.param('id'))
  const rows = await sql`select key, value from plugin_kv where plugin_id = 'acme.player-notes' and user_id is null and key like 'notes:%'`
  for (const r of rows) {
    const list = Array.isArray(r.value) ? (r.value as Note[]) : []
    if (list.some((n) => n.id === id)) {
      await save(String(r.key).slice(6), list.filter((n) => n.id !== id))
      return c.json({ ok: true })
    }
  }
  throw notFound('Note')
})
