import { sql } from '../lib/db'
import { settingDefs, type PluginRow } from './registry'
import { domainAllowed, settingHost, type HostUse, type Manifest } from './sdk/manifest'

type Row = Pick<PluginRow, 'id' | 'manifest'> & { settings?: PluginRow['settings'] }

const defs = (m: Manifest, use: HostUse) => settingDefs(m).filter((d) => d.type === 'host' && d.for.includes(use))

export function settingHosts(row: Row, use: HostUse): string[] {
  const out = new Set<string>()
  for (const d of defs(row.manifest, use)) {
    const host = settingHost(row.settings?.[d.key])
    if (host) out.add(host)
  }
  return [...out]
}

export async function liveHosts(row: Row, use: HostUse): Promise<string[]> {
  if (!defs(row.manifest, use).length) return []
  const [r] = await sql`select settings from plugins where id = ${row.id} and enabled`
  return r ? settingHosts({ ...row, settings: r.settings as PluginRow['settings'] }, use) : []
}

export const usesHosts = (m: Manifest, use: HostUse) => defs(m, use).length > 0

export const hostViews = (row: Row) =>
  settingDefs(row.manifest).flatMap((d) => {
    const host = d.type === 'host' ? settingHost(row.settings?.[d.key]) : null
    return d.type === 'host' && host ? [{ key: d.key, host, for: [...d.for] }] : []
  })

export const listed = (host: string, allow: readonly string[]) => domainAllowed(host, allow)
