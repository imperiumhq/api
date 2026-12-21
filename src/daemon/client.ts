import { connect } from './secure'

export type Method = 'GET' | 'POST' | 'PUT' | 'DELETE'

export interface Daemon {
  call<T = unknown>(method: Method, path: string, body?: unknown, query?: Record<string, string>, timeoutMs?: number): Promise<T>
  raw(method: Method, path: string, body?: string | Uint8Array, query?: Record<string, string>): Promise<string>
}

let override: ((nodeId: string) => Daemon) | undefined
export function useDaemon(fn: typeof override) {
  const was = override
  override = fn
  return was
}

export async function daemonFor(nodeId: string): Promise<Daemon> {
  return override ? override(nodeId) : connect(nodeId)
}
