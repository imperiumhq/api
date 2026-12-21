import { daemonFor } from '../daemon/client'

type OnNode = { uuid?: unknown }

export async function onNode(id: string, uuid: string): Promise<boolean | null> {
  try {
    const list = await (await daemonFor(id)).call<OnNode[]>('GET', '/api/servers')
    return Array.isArray(list) ? list.some((s) => String(s?.uuid).toLowerCase() === uuid) : null
  } catch {
    return null
  }
}

type Install = { status: string | null; suspended_from: string | null; installed_at: Date | string | null }

const FAILED = ['install_failed', 'reinstall_failed']

export function toldBefore(s: Install, ok: boolean) {
  const at = s.status === 'suspended' ? s.suspended_from : s.status
  if (at === 'installing') return false
  if (ok) return !FAILED.includes(at ?? '') && s.installed_at !== null
  return at !== null
}
