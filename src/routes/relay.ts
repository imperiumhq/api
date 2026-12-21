import { Hono } from 'hono'
import { upgradeWebSocket } from 'hono/bun'
import type { ServerWebSocket } from 'bun'
import { nodeFetch, pinned } from '../daemon/place'
import { sql } from '../lib/db'
import { ApiError } from '../lib/http'
import { addressesOf, fetchAt } from '../lib/net'
import { hold, redeem, stillAllowed, upstream } from '../lib/relay'
import { wsPermissions } from '../lib/server-view'
import { mayStart } from '../lib/start'
import { ensureFree } from '../lib/work'

export const relay = new Hono()

const CONNECT_MS = 10_000
const PING_MS = 30_000
const CHECK_MS = 60_000
const SLOW_CLIENT = 4 * 1024 * 1024
const SLOW_NODE = 512 * 1024
const WINDOW_MS = 10_000
const MAX_MESSAGES = 200

export const relayTimers = { check: CHECK_MS }

async function free(ref: string, writes = false) {
  const [s] = await sql`select id::text from servers where short_id = ${ref}`
  if (s) await ensureFree(s.id, { writes })
}

async function maySay(ref: string, admin: boolean) {
  const [s] = await sql`select id::text from servers where short_id = ${ref}`
  if (s) await mayStart(s.id, admin)
}

function starts(text: string) {
  if (!text.includes('set state')) return false
  try {
    const m = JSON.parse(text) as { event?: unknown; args?: unknown }
    return m.event === 'set state' && Array.isArray(m.args) && (m.args[0] === 'start' || m.args[0] === 'restart')
  } catch {
    return false
  }
}

const offline = () => new ApiError(503, 'node_offline', 'The node is not answering right now.')

async function dial({ at, cert }: Awaited<ReturnType<typeof upstream>>) {
  at.protocol = at.protocol === 'https:' ? 'wss:' : 'ws:'
  const node = new WebSocket(at.toString(), (cert ? { tls: pinned(cert) } : undefined) as never) as WebSocket & { ping(): void }
  const early: string[] = []
  const state: { onText: (s: string) => void; onClose: () => void; heard: number } = { onText: (s) => void (early.length < 1000 && early.push(s)), onClose: () => {}, heard: Date.now() }
  node.onmessage = (e) => {
    state.heard = Date.now()
    if (typeof e.data === 'string') state.onText(e.data)
  }
  node.addEventListener('pong' as 'message', () => void (state.heard = Date.now()))
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      node.close()
      reject(offline())
    }, CONNECT_MS)
    node.onopen = () => {
      clearTimeout(timer)
      resolve()
    }
    node.onerror = node.onclose = () => {
      clearTimeout(timer)
      reject(offline())
    }
  })
  node.onerror = () => {}
  node.onclose = () => state.onClose()
  return { node, state, early }
}

relay.get(
  '/relay/console',
  upgradeWebSocket(async (c) => {
    if (c.req.header('upgrade')?.toLowerCase() !== 'websocket') throw new ApiError(400, 'websocket', 'This address only opens a console socket.')
    const t = redeem(c.req.query('token'), ['console'])
    const release = hold(t.auth.user.id)
    const link = await upstream(t)
      .then(dial)
      .catch((e) => {
        release()
        throw e
      })
    const { node, state, early } = link
    let timers: ReturnType<typeof setInterval>[] = []
    let opened = false
    let since = Date.now()
    let count = 0
    const end = () => {
      for (const x of timers) clearInterval(x)
      timers = []
      state.onClose = () => {}
      node.close()
      release()
    }
    const stale = setTimeout(() => !opened && end(), CONNECT_MS)
    state.onClose = () => {
      clearTimeout(stale)
      end()
    }
    return {
      onOpen(_, ws) {
        opened = true
        clearTimeout(stale)
        const raw = ws.raw as ServerWebSocket
        if (node.readyState !== WebSocket.OPEN) {
          ws.close(1013, 'node closed')
          return
        }
        const text = (s: string) => {
          if (raw.getBufferedAmount() > SLOW_CLIENT) ws.close(1013, 'too slow')
          else ws.send(s)
        }
        for (const s of early.splice(0)) text(s)
        state.onText = text
        state.onClose = () => {
          end()
          ws.close(1012, 'node closed')
        }
        timers.push(
          setInterval(() => {
            if (Date.now() - state.heard > PING_MS * 3) ws.close(1013, 'node silent')
            else node.ping()
          }, PING_MS),
          setInterval(() => {
            stillAllowed(t, (a) => wsPermissions(a.permissions)).then(
              (ok) => ok || ws.close(4003, 'access changed'),
              () => {},
            )
          }, relayTimers.check),
        )
      },
      onMessage(e, ws) {
        const now = Date.now()
        if (now - since > WINDOW_MS) {
          since = now
          count = 0
        }
        if (++count > MAX_MESSAGES) return ws.close(1008, 'too many messages')
        if (typeof e.data !== 'string') return ws.close(1003, 'text only')
        if (node.readyState !== WebSocket.OPEN) return
        if (node.bufferedAmount > SLOW_NODE) return ws.close(1013, 'node too slow')
        const said = e.data
        if (!starts(said)) return node.send(said)
        maySay(t.server, t.auth.user.admin).then(
          () => node.readyState === WebSocket.OPEN && node.send(said),
          (why) => ws.send(JSON.stringify({ event: 'daemon error', args: [why instanceof ApiError ? why.message : 'The server could not be started.'] })),
        )
      },
      onClose: end,
    }
  }),
)

const failed = async (r: Response, fallback: string) => {
  const said = await r.json().then(
    (v) => (v as { error?: unknown } | null)?.error,
    () => null,
  )
  return new ApiError(r.status === 404 ? 404 : 502, 'daemon_error', typeof said === 'string' ? said.slice(0, 300) : fallback)
}

function counted(body: ReadableStream<Uint8Array>, done: () => void) {
  const reader = body.getReader()
  return new ReadableStream<Uint8Array>(
    {
      async pull(ctl) {
        try {
          const r = await reader.read()
          if (!r.done) return ctl.enqueue(r.value)
          done()
          ctl.close()
        } catch (e) {
          done()
          ctl.error(e)
        }
      },
      async cancel(why) {
        done()
        await reader.cancel(why).catch(() => {})
      },
    },
    { highWaterMark: 0 },
  )
}

relay.get('/relay/download', async (c) => {
  const t = redeem(c.req.query('token'), ['download', 'backup'])
  const place = await upstream(t)
  const release = hold(t.auth.user.id)
  const stop = new AbortController()
  const timer = setTimeout(() => stop.abort(), CONNECT_MS * 3)
  let r: Response
  try {
    const init: RequestInit = { redirect: 'error', signal: AbortSignal.any([stop.signal, c.req.raw.signal]), headers: { 'accept-encoding': 'identity' } }
    r = t.link ? await fetchAt(place.at, init, await addressesOf(place.at.hostname, t.link.allowPrivate)) : await nodeFetch(place, place.at, init)
  } catch {
    release()
    throw offline()
  } finally {
    clearTimeout(timer)
  }
  if (!r.ok || !r.body) {
    release()
    throw await failed(r, t.link ? 'The storage could not send that backup.' : 'The node could not send that file.')
  }
  const said = t.link ? `attachment; filename="${t.link.name}"` : (r.headers.get('content-disposition') ?? '')
  const size = r.headers.get('content-length')
  return new Response(counted(r.body, release), {
    headers: {
      'content-type': 'application/octet-stream',
      'content-disposition': /^attachment(;|$)/i.test(said) ? said : 'attachment',
      'content-security-policy': "sandbox; default-src 'none'",
      'x-content-type-options': 'nosniff',
      'cache-control': 'no-store',
      ...(size && /^\d+$/.test(size) && !r.headers.get('content-encoding') ? { 'content-length': size } : {}),
    },
  })
})

relay.post('/relay/upload', async (c) => {
  const type = c.req.header('content-type') ?? ''
  if (!/^multipart\/form-data;/i.test(type) || !c.req.raw.body) throw new ApiError(422, 'invalid', 'Send the files as a form.')
  const t = redeem(c.req.query('token'), ['upload'])
  await free(t.server, true)
  const place = await upstream(t)
  const release = hold(t.auth.user.id)
  try {
    const r = await nodeFetch(place, place.at, { method: 'POST', body: c.req.raw.body, redirect: 'error', signal: c.req.raw.signal, headers: { 'content-type': type } }).catch(() => {
      throw offline()
    })
    if (!r.ok) throw await failed(r, 'The node did not take the upload.')
    await r.body?.cancel()
    return c.json({ ok: true })
  } finally {
    release()
  }
})
