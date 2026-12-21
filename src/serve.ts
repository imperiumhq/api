import type { Hono } from 'hono'
import { websocket } from 'hono/bun'

const UPLOAD = 4 * 1024 ** 3 + 1024 ** 2
const BODY = 128 * 1024 ** 2
const UPLOADS = ['/api/relay/upload', '/api/admin/import/dump']
const TRANSFERS = '/api/relay/'

const tooBig = () => Response.json({ error: { code: 'too_large', message: 'That is too much data.' } }, { status: 413 })

function capped(req: Request) {
  let size = 0
  const body = req.body!.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, ctl) {
        size += chunk.length
        if (size > BODY) ctl.error(new Error('The request body is too big.'))
        else ctl.enqueue(chunk)
      },
    }),
  )
  return new Request(req, { body, duplex: 'half' } as RequestInit)
}

export function serving(app: Pick<Hono, 'fetch'>) {
  return {
    maxRequestBodySize: UPLOAD,
    websocket: { ...websocket, maxPayloadLength: 64 * 1024, idleTimeout: 120, backpressureLimit: 8 * 1024 * 1024, closeOnBackpressureLimit: true, perMessageDeflate: false },
    fetch(req: Request, server: Bun.Server<any>) {
      const path = new URL(req.url).pathname
      if (path.startsWith(TRANSFERS) || UPLOADS.includes(path)) server.timeout(req, 255)
      if (!UPLOADS.includes(path)) {
        const length = req.headers.get('content-length')
        if (length !== null && Number(length) > BODY) return tooBig()
        if (length === null && req.headers.has('transfer-encoding') && req.body) return app.fetch(capped(req), server as never)
      }
      return app.fetch(req, server as never)
    },
  }
}
