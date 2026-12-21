import type { AdminPermission } from '../../contract/permissions'
import type { Problem } from '../../contract/types'

export type Facts = {
  nodes: { id: string; name: string; state: 'online' | 'offline' | 'unlinked' | 'maintenance'; servers: number; seenAt: string | null; ports: number; freePorts: number }[]
  servers: { id: string; name: string; status: string | null; crashedNow: boolean; crashes: number; crashedAt: string | null }[]
  storages: { id: string; name: string; since: string; error: string }[]
  mailReady: boolean
  withdrawn: { version: string; reason: string } | null
}

type Item = Problem & { needs: AdminPermission | 'admin' }

const FEW_PORTS = 3
const MOST = 30
const many = (n: number, one: string, more: string) => `${n} ${n === 1 ? one : more}`
const rank = { bad: 0, warn: 1 }

export function problemsIn(f: Facts, may: (perm: AdminPermission | 'admin') => boolean): Problem[] {
  const out: Item[] = []
  if (f.withdrawn) out.push({ id: 'version', tone: 'bad', kind: 'update', title: `Version ${f.withdrawn.version} was withdrawn`, body: f.withdrawn.reason || 'Update to a newer version.', at: null, to: 'updates', needs: 'admin' })
  for (const n of f.nodes) {
    const on = many(n.servers, 'server is', 'servers are')
    if (n.state === 'offline') out.push({ id: `node:${n.id}`, tone: 'bad', kind: 'node', title: `${n.name} is offline`, body: n.servers ? `${on} on it.` : 'No servers are on it.', at: n.seenAt, to: `nodes/${n.id}`, needs: 'admin.nodes' })
    else if (n.state === 'unlinked') out.push({ id: `node:${n.id}`, tone: 'warn', kind: 'node', title: `${n.name} has never connected`, body: n.servers ? `${on} waiting for it.` : 'Run the install command on the machine.', at: null, to: `nodes/${n.id}/maintenance`, needs: 'admin.nodes' })
    else if (n.state === 'online' && n.freePorts < FEW_PORTS) out.push({ id: `ports:${n.id}`, tone: 'warn', kind: 'ports', title: n.freePorts ? `${n.name} is almost out of ports` : `${n.name} has no free ports`, body: n.freePorts ? `${many(n.freePorts, 'port', 'ports')} left. Every new server needs one.` : 'New servers can not be made on it until you add some.', at: null, to: `nodes/${n.id}/ports`, needs: 'admin.nodes' })
  }
  for (const s of f.servers) {
    const to = `servers/${s.id}`
    if (s.status === 'install_failed' || s.status === 'reinstall_failed') out.push({ id: `install:${s.id}`, tone: 'bad', kind: 'crash', title: `${s.name} failed to install`, body: 'Its console shows why.', at: null, to, needs: 'admin.servers' })
    else if (s.crashedNow || s.crashes) out.push({ id: `crash:${s.id}`, tone: s.crashedNow ? 'bad' : 'warn', kind: 'crash', title: s.crashedNow ? `${s.name} crashed` : `${s.name} crashed earlier`, body: s.crashes > 1 ? `${s.crashes} crashes in the last day.` : 'Its console shows what happened.', at: s.crashedAt, to, needs: 'admin.servers' })
  }
  for (const d of f.storages) out.push({ id: `storage:${d.id}`, tone: 'bad', kind: 'backup', title: `${d.name} takes no backups`, body: d.error || 'The last upload failed.', at: d.since, to: 'storage', needs: 'admin.resources' })
  if (!f.mailReady) out.push({ id: 'mail', tone: 'warn', kind: 'mail', title: 'Mail is not set up', body: 'Invites and password resets can not be sent.', at: null, to: 'settings/email', needs: 'admin.settings' })
  return out
    .filter((p) => may(p.needs))
    .sort((a, b) => rank[a.tone] - rank[b.tone])
    .slice(0, MOST)
    .map(({ needs: _, ...p }) => p)
}
