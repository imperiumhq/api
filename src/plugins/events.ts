import { hook } from '../lib/webhooks'
import { inScope, scoped, serverFacts, type ServerFacts } from './scope'
import type { PanelEvent } from './sdk/manifest'
import { deliver, runningPlugins } from './supervisor'

const needs: Record<PanelEvent, string> = {
  'server.started': 'servers.read',
  'server.stopped': 'servers.read',
  'server.installed': 'servers.read',
  'server.crashed': 'servers.read',
  'backup.finished': 'servers.read',
  'user.created': 'users.read',
}

export type EventPayloads = {
  'server.started': { server: string; uuid: string; name: string; at: string }
  'server.stopped': { server: string; uuid: string; name: string; signal: 'stop' | 'kill'; at: string }
  'server.installed': { server: string; uuid: string; name: string; ok: boolean; reinstall: boolean; error: string | null; at: string }
  'server.crashed': { server: string; uuid: string; name: string; report: string; file: string; reason: string | null; exitCode: number | null; oomKilled: boolean; at: string }
  'backup.finished': { server: string; uuid: string; name: string; backup: string; backupName: string; ok: boolean; bytes: number | null; error: string | null; at: string }
  'user.created': { user: string; username: string; at: string }
}

const inflight = new Set<Promise<unknown>>()

export function emit<E extends PanelEvent>(event: E, payload: Omit<EventPayloads[E], 'at'>) {
  const full = { ...payload, at: new Date().toISOString() }
  hook(event, full)
  const ref = (payload as { server?: unknown }).server
  let facts: Promise<ServerFacts | null> | null = null
  for (const p of runningPlugins()) {
    if (!p.granted.includes('events') || !p.granted.includes(needs[event]) || !p.events.includes(event)) continue
    const job = (async () => {
      if (typeof ref === 'string' && scoped(p.manifest)) {
        facts ??= serverFacts(ref).catch(() => null)
        const f = await facts
        if (!f || !inScope(p.manifest, f)) return false
      }
      return deliver(p.id, event, full)
    })().catch(() => false)
    inflight.add(job)
    void job.finally(() => inflight.delete(job))
  }
}

export async function settled() {
  while (inflight.size) await Promise.allSettled([...inflight])
}
