import { sql } from '../lib/db'
import { open } from '../lib/crypto'
import { ApiError } from '../lib/http'

export type Method = 'GET' | 'POST' | 'PUT' | 'DELETE'

export interface Daemon {
  call<T = unknown>(method: Method, path: string, body?: unknown, query?: Record<string, string>, timeoutMs?: number): Promise<T>
  raw(method: Method, path: string, body?: string | Uint8Array, query?: Record<string, string>): Promise<string>
}

type Node = { id: string; api_url: string | null; token_enc: Uint8Array | null }

let override: ((nodeId: string) => Daemon) | undefined
export function useDaemon(fn: typeof override) {
  const was = override
  override = fn
  return was
}

class HttpDaemon implements Daemon {
  constructor(private url: string, private token: string) {}

  async raw(method: Method, path: string, body?: string | Uint8Array, query?: Record<string, string>): Promise<string> {
    const res = await this.send(method, path, body, query, typeof body === 'string' || body === undefined ? 'text/plain' : 'application/octet-stream')
    const text = await res.text()
    if (!res.ok) throw failure(res.status, text ? safeJson(text) : null)
    return text
  }

  async call<T>(method: Method, path: string, body?: unknown, query?: Record<string, string>, timeoutMs?: number): Promise<T> {
    const res = await this.send(method, path, body === undefined ? undefined : JSON.stringify(body), query, 'application/json', timeoutMs)
    const text = await res.text()
    const data = text ? safeJson(text) : null
    if (!res.ok) throw failure(res.status, data)
    return data as T
  }

  private async send(method: Method, path: string, body: string | Uint8Array | undefined, query: Record<string, string> | undefined, type: string, timeoutMs = 30_000): Promise<Response> {
    const u = new URL(path, this.url)
    for (const [k, v] of Object.entries(query ?? {})) u.searchParams.set(k, v)
    try {
      return await fetch(u, {
        method,
        headers: { authorization: `Bearer ${this.token}`, accept: 'application/json', ...(body !== undefined ? { 'content-type': type } : {}) },
        body: typeof body === 'string' || body === undefined ? body : new Uint8Array(body),
        signal: AbortSignal.timeout(timeoutMs),
        ...(timeoutMs > 240_000 ? { timeout: false } : {}),
      })
    } catch {
      throw new ApiError(503, 'node_offline', 'The node is not answering right now.')
    }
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

export async function daemonFor(nodeId: string): Promise<Daemon> {
  if (override) return override(nodeId)
  const [n] = (await sql`select id::text, api_url, token_enc from nodes where id = ${nodeId}`) as Node[]
  if (!n) throw new ApiError(404, 'not_found', 'Node was not found.')
  if (!n.api_url || !n.token_enc) throw new ApiError(503, 'node_unlinked', 'This node has not finished connecting yet.')
  return new HttpDaemon(n.api_url, await open(n.token_enc))
}
