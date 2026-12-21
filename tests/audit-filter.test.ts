import { describe, expect, test } from 'bun:test'
import { RISKY, auditFilter } from '../src/lib/audit-list'

const read = (q: Record<string, string>) => auditFilter((k) => q[k], { cursor: null, limit: 50 })

describe('audit filters', () => {
  test('are read from the address', () => {
    expect(read({})).toMatchObject({ actions: [], actor: null, system: false, search: null, risky: false, since: null })
    expect(read({ action: 'nodes, locations', actor: '7', q: '50%_off', risky: '1' })).toMatchObject({ actions: ['nodes', 'locations'], actor: '7', search: '%50\\%\\_off%', risky: true })
    expect(read({ actor: 'system' })).toMatchObject({ actor: null, system: true })
    expect(read({ since: '2026-12-01', until: '2026-12-02T00:00:00Z' })).toMatchObject({ since: '2026-12-01T00:00:00.000Z', until: '2026-12-02T00:00:00.000Z' })
  })

  test('say what is wrong', () => {
    for (const q of [{ actor: 'bob' }, { since: 'soon' }, { until: 'later' }, { ip: "1' or 1" }, { action: Array(21).fill('a').join(',') }] as Record<string, string>[]) expect(() => read(q)).toThrow()
  })

  test('know which actions are worth a second look', () => {
    const re = new RegExp(RISKY)
    for (const a of ['users.delete', 'servers.suspend', 'servers.transfer', 'users.role', 'plugins.trust', 'users.reset_2fa', 'nodes.maintenance_on']) expect(re.test(a), a).toBe(true)
    for (const a of ['settings.update', 'servers.update', 'nodes.create', 'templates.import', 'users.create']) expect(re.test(a), a).toBe(false)
  })
})
