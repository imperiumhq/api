import type { Server, ServerWebSocket } from 'bun'
import { attach } from './daemon'

type Data = { uuid: string; token: string; session?: Awaited<ReturnType<typeof attach>>; timer?: ReturnType<typeof setInterval> }

const PATH = /^\/demo-daemon\/api\/servers\/([0-9a-f-]{36})\/ws$/

export function upgradeDemoSocket(req: Request, server: Server<Data>) {
  const url = new URL(req.url)
  const m = PATH.exec(url.pathname)
  if (!m) return null
  const token = url.searchParams.get('token') ?? ''
  if (server.upgrade(req, { data: { uuid: m[1]!, token } })) return undefined
  return new Response('Expected a websocket', { status: 400 })
}

export const demoSocket = {
  maxPayloadLength: 4096,
  idleTimeout: 120,
  async open(ws: ServerWebSocket<Data>) {
    const send = (e: { event: string; args: unknown[] }) => ws.send(JSON.stringify(e))
    const session = await attach(ws.data.uuid, ws.data.token, send)
    if (!session) {
      send({ event: 'daemon error', args: ['This console link expired. Reload the page.'] })
      ws.close(4001, 'expired')
      return
    }
    ws.data.session = session
    send({ event: 'auth success', args: [] })
  },
  message(ws: ServerWebSocket<Data>, raw: string | Buffer) {
    const s = ws.data.session
    if (!s) return
    let m: { event?: string; args?: unknown[] }
    try {
      m = JSON.parse(String(raw))
    } catch {
      return
    }
    const arg = String(m.args?.[0] ?? '')
    if (m.event === 'send logs') s.logs()
    else if (m.event === 'send stats') s.stats()
    else if (m.event === 'send command') s.command(arg)
    else if (m.event === 'set state') s.power(arg)
  },
  close(ws: ServerWebSocket<Data>) {
    ws.data.session?.close()
  },
}
