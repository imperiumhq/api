import { readOnly } from '../demo/guard'
import { isDemo } from '../demo/mode'
import type { Auth } from '../lib/auth'
import { sql } from '../lib/db'
import { ApiError } from '../lib/http'
import { accessFor, log } from '../lib/servers'
import type { PluginRow } from './registry'
import type { ServerFacts } from './scope'
import type { PluginManifest } from './sdk/manifest'

export const EXPORT_WINDOW_MS = 60 * 60_000

type Row = { id: string; kind: string; source: string; project_id: string; version_id: string | null; version_name: string | null; name: string; path: string; world: string | null; enabled: boolean; sort: number; sha512: string | null; files: string[] | null; depends_on: (string | number | bigint)[] | null; installed_at: Date }

export async function exportContent(row: PluginRow, f: ServerFacts, auth: Auth) {
  if (isDemo()) throw readOnly()
  if (!(row.manifest as PluginManifest).games?.includes(f.game as never)) throw new ApiError(403, 'plugin_scope', `${row.manifest.name} can only export content for games it names in its manifest.`)
  const a = await accessFor(auth, f.id, 'content.read')
  return sql.begin(async (tx) => {
    await tx`insert into plugin_content_exports (plugin_id, server_id) values (${row.id}, ${f.pk}) on conflict do nothing`
    const [e] = await tx`select exported_at from plugin_content_exports where plugin_id = ${row.id} and server_id = ${f.pk} for update`
    const at = new Date(e.exported_at)
    const closes = new Date(at.getTime() + EXPORT_WINDOW_MS)
    if (closes.getTime() <= Date.now()) throw new ApiError(409, 'already_exported', `${row.manifest.name} already read this server's content list on ${at.toISOString().slice(0, 10)}. It can only do that once.`)
    const rows = (await tx`select id::text, kind, source, project_id, version_id, version_name, name, path, world, enabled, sort, sha512, files, depends_on::text[] as depends_on, installed_at from content_installs where server_id = ${f.pk} order by content_installs.id`) as Row[]
    await log(a, 'content.export', row.manifest.name, { items: rows.length, ...(auth.user.plugin ? {} : { plugin: row.id }) })
    return {
      server: f.id,
      items: rows.map((r) => ({
        id: r.id,
        kind: r.kind,
        source: r.source,
        projectId: r.project_id,
        versionId: r.version_id,
        versionName: r.version_name,
        name: r.name,
        path: r.path,
        world: r.world,
        enabled: r.enabled,
        sort: r.sort,
        sha512: r.sha512,
        files: r.files ?? [],
        dependsOn: (r.depends_on ?? []).map(String),
        installedAt: new Date(r.installed_at).toISOString(),
      })),
      exportedAt: at.toISOString(),
      closesAt: closes.toISOString(),
    }
  })
}
