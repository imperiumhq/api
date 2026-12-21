import { ApiError } from '../lib/http'
import type { Daemon } from './client'

export type NodeTask<T = unknown> = { task: string; kind: string; state: 'running' | 'done' | 'failed'; result?: T; status?: number; error?: string; progress?: { bytes_done?: number; bytes_total?: number | null; files_done?: number } | null }

export const taskTiming = { waitSecs: 15, lostMs: 120_000, pauseMs: 1000 }

export const WORK_MAX = 3_600_000

export type Work = 'files/pull' | 'files/copy' | 'files/compress' | 'files/decompress' | 'backup'

const isTask = (v: unknown): v is NodeTask => !!v && typeof v === 'object' && typeof (v as NodeTask).task === 'string' && typeof (v as NodeTask).state === 'string'

const TASK_ID = /^[0-9a-f-]{36}$/

export const taskId = (v: unknown) => {
  if (typeof v !== 'string' || !TASK_ID.test(v)) throw new ApiError(404, 'not_found', 'That job was not found.')
  return v
}

export function taskError(t: NodeTask) {
  const status = t.status === 404 ? 404 : t.status === 409 ? 409 : 502
  return new ApiError(status, 'daemon_error', t.error || 'The node could not finish that.')
}

export async function readTask<T>(d: Daemon, uuid: string, id: string, waitSecs = 0): Promise<NodeTask<T>> {
  const t = await d.call<NodeTask<T>>('GET', `/api/servers/${uuid}/tasks/${id}`, undefined, { wait: String(waitSecs) }, waitSecs * 1000 + 10_000)
  if (!isTask(t)) throw new ApiError(502, 'daemon_error', 'The node did not say how that job is going.')
  return t
}

export async function startWork<T>(d: Daemon, uuid: string, work: Work, body: unknown): Promise<{ task: string } | { result: T }> {
  const r = await d.call<unknown>('POST', `/api/servers/${uuid}/${work}`, body, { background: 'true' })
  return isTask(r) ? { task: r.task } : { result: r as T }
}

export async function followTask<T>(d: Daemon, uuid: string, id: string, maxMs = WORK_MAX, onNews?: (t: NodeTask<T>) => Promise<void> | void): Promise<NodeTask<T>> {
  const end = Date.now() + maxMs
  let lost = 0
  for (;;) {
    const left = end - Date.now()
    try {
      const t = await readTask<T>(d, uuid, id, Math.max(0, Math.min(taskTiming.waitSecs, Math.floor(left / 1000))))
      lost = 0
      await onNews?.(t)
      if (t.state !== 'running' || Date.now() >= end) return t
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) throw new ApiError(502, 'job_lost', 'The node lost track of this job. It may have restarted, so check the files before trying again.')
      if (!(e instanceof ApiError) || e.status !== 503) throw e
      lost ||= Date.now()
      if (Date.now() - lost > taskTiming.lostMs) throw e
    }
    if (Date.now() >= end) return { task: id, kind: '', state: 'running' }
    await Bun.sleep(taskTiming.pauseMs)
  }
}

export async function runWork<T>(d: Daemon, uuid: string, work: Work, body: unknown, maxMs = WORK_MAX): Promise<T> {
  const s = await startWork<T>(d, uuid, work, body)
  if ('result' in s) return s.result
  const t = await followTask<T>(d, uuid, s.task, maxMs)
  if (t.state === 'running') throw new ApiError(502, 'too_slow', 'The node is still working on that after an hour.')
  if (t.state === 'failed') throw taskError(t)
  return t.result as T
}

export async function holdWork<T>(d: Daemon, uuid: string, work: Work, body: unknown, holdMs: number): Promise<{ task: string } | { result: T }> {
  const s = await startWork<T>(d, uuid, work, body)
  if ('result' in s) return s
  const t = await followTask<T>(d, uuid, s.task, holdMs)
  if (t.state === 'failed') throw taskError(t)
  return t.state === 'done' ? { result: t.result as T } : { task: s.task }
}
