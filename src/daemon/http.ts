import { plainPath } from '../lib/address'
import { ApiError } from '../lib/http'
import type { Daemon, Method } from './client'
import { certificateTrouble, nodeFetch, readUpTo, type Place } from './place'

export type Target = { id: string; place: Place; key: string; next: { key: string; sealed: Uint8Array } | null }

export type Source = {
  load(): Promise<Target>
  promoted(t: Target): Promise<void>
  strange(t: Target): Promise<void>
}

const FRESH_MS = 20_000

export const strange = () => new ApiError(503, 'node_certificate', 'Something else answered at the address of this node, or the node was installed again. Nothing was sent to it.')

export const held = () => new ApiError(503, 'node_blocked', 'Something between the panel and this node blocks the encrypted connection, so nothing was sent to it.')

export const offline = () => new ApiError(503, 'node_offline', 'The node is not answering right now.')

export const ANSWER_MAX = 64 * 1024 * 1024

async function answer(res: Response) {
  const text = await readUpTo(res, ANSWER_MAX)
  if (text === null) throw new ApiError(502, 'daemon_error', 'The node sent more than the panel reads at once.')
  return text
}

type Ask = { method: Method; path: string; body: string | Uint8Array | undefined; query: Record<string, string> | undefined; type: string; timeoutMs: number }

export class HttpDaemon implements Daemon {
  private at = Date.now()

  constructor(
    private target: Target,
    private source?: Source,
  ) {}

  async raw(method: Method, path: string, body?: string | Uint8Array, query?: Record<string, string>): Promise<string> {
    const type = typeof body === 'string' || body === undefined ? 'text/plain' : 'application/octet-stream'
    const res = await this.send({ method, path, body, query, type, timeoutMs: 30_000 })
    const text = await answer(res)
    if (!res.ok) throw failure(res.status, text ? safeJson(text) : null)
    return text
  }

  async call<T>(method: Method, path: string, body?: unknown, query?: Record<string, string>, timeoutMs = 30_000): Promise<T> {
    const res = await this.send({ method, path, body: body === undefined ? undefined : JSON.stringify(body), query, type: 'application/json', timeoutMs })
    const text = await answer(res)
    const data = text ? safeJson(text) : null
    if (!res.ok) throw failure(res.status, data)
    return data as T
  }

  private async renew() {
    if (!this.source) return false
    const was = this.target
    this.target = await this.source.load()
    this.at = Date.now()
    return was.key !== this.target.key || was.place.cert !== this.target.place.cert || was.place.url !== this.target.place.url
  }

  private async send(ask: Ask): Promise<Response> {
    if (!ask.path.startsWith('/api/') || !plainPath(ask.path)) throw new ApiError(502, 'daemon_error', 'The panel can not ask the node for that.')
    if (Date.now() - this.at > FRESH_MS) await this.renew()
    let res: Response
    try {
      res = await this.once(ask, this.target.key)
    } catch (e) {
      if (!this.target.place.cert || !certificateTrouble(e)) throw offline()
      await this.source?.strange(this.target)
      if (!(await this.renew())) throw strange()
      res = await this.once(ask, this.target.key).catch((again) => {
        throw certificateTrouble(again) ? strange() : offline()
      })
    }
    if (res.status !== 401 && res.status !== 403) return res
    if (await this.renew()) {
      await res.body?.cancel()
      res = await this.once(ask, this.target.key).catch(() => {
        throw offline()
      })
    }
    const { next } = this.target
    if (res.status !== 401 || !next) return res
    const again = await this.once(ask, next.key).catch(() => {
      throw offline()
    })
    if (again.status === 401) return again
    await res.body?.cancel()
    await this.source?.promoted(this.target)
    this.target = { ...this.target, key: next.key, next: null }
    return again
  }

  private once({ method, path, body, query, type, timeoutMs }: Ask, key: string): Promise<Response> {
    const u = new URL(path, this.target.place.url)
    for (const [k, v] of Object.entries(query ?? {})) u.searchParams.set(k, v)
    return nodeFetch(this.target.place, u, {
      method,
      headers: { authorization: `Bearer ${key}`, accept: 'application/json', ...(body !== undefined ? { 'content-type': type } : {}) },
      body: typeof body === 'string' || body === undefined ? body : new Uint8Array(body),
      signal: AbortSignal.timeout(timeoutMs),
      ...(timeoutMs > 240_000 ? { timeout: false } : {}),
    })
  }
}

function failure(status: number, data: unknown) {
  const d = data as { error?: string; message?: string } | string | null
  const msg = typeof d === 'string' ? d : (d?.error ?? d?.message ?? `The node answered ${status}.`)
  if (status === 507) return new ApiError(409, 'disk_full', String(msg))
  if (status === 503) return new ApiError(502, 'docker_down', String(msg))
  return new ApiError(status === 404 ? 404 : status === 409 ? 409 : 502, 'daemon_error', String(msg))
}

const safeJson = (t: string) => {
  try {
    return JSON.parse(t)
  } catch {
    return t
  }
}
