import type { NodeSays } from '../../contract/types'

const STATUS = ['ready', 'node_starting', 'docker_down', 'installing', 'install_failed', 'install_interrupted', 'suspended', 'moving', 'restoring']

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const text = (v: unknown, max = 1000) => (typeof v === 'string' && v ? v.slice(0, max) : null)
const mib = (v: unknown) => Math.max(0, Math.round((Number(v) || 0) / 1048576))

export function nodeSays(s: unknown): NodeSays | null {
  if (!isObj(s) || typeof s.status !== 'string') return null
  const work = isObj(s.work) ? s.work : null
  const disk = isObj(s.disk) ? s.disk : null
  return {
    status: STATUS.includes(s.status) ? (s.status as NodeSays['status']) : null,
    detail: text(s.status_detail),
    startError: text(s.start_error),
    work: work ? { action: text(work.action, 64) ?? '', step: text(work.step, 64) ?? '', percent: typeof work.percent === 'number' ? work.percent : null, text: text(work.text, 300) } : null,
    disk: disk && typeof disk.used_bytes === 'number' ? { limitMiB: Number(disk.limit_bytes) > 0 ? mib(disk.limit_bytes) : null, usedMiB: mib(disk.used_bytes), trashMiB: mib(disk.trash_bytes), over: disk.over === true } : null,
    pendingRestart: Array.isArray(s.pending_restart) ? s.pending_restart.filter((x): x is string => typeof x === 'string') : [],
    unmet: Array.isArray(s.unmet) ? s.unmet.filter(isObj).map((u) => ({ what: text(u.what, 100) ?? '', reason: text(u.reason, 300) ?? '' })) : [],
  }
}
