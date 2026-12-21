import { readOnly } from '../demo/guard'
import { isDemo } from '../demo/mode'
import type { Auth } from '../lib/auth'
import { sql } from '../lib/db'
import { ApiError, bad } from '../lib/http'
import { accessFor, log } from '../lib/servers'
import { ensureFree } from '../lib/work'
import type { PluginRow } from './registry'
import { detectGame, type ServerFacts } from './scope'

const SOFTWARE = /^[a-z0-9][a-z0-9 ._+-]{0,39}$/
const VERSION = /^[\w][\w .+()-]{0,63}$/

export async function setSoftware(row: PluginRow, f: ServerFacts, p: Record<string, unknown>, auth: Auth) {
  if (isDemo()) throw readOnly()
  const software = typeof p.software === 'string' ? p.software.trim().toLowerCase() : ''
  const version = typeof p.version === 'string' ? p.version.trim() : ''
  if (!SOFTWARE.test(software)) throw bad('software must be a short name like paper or oxide, up to 40 letters, digits, spaces, dots, dashes or underscores.', 'software')
  if (!VERSION.test(version)) throw bad('version must be up to 64 letters, digits, spaces, dots, dashes, underscores, plus signs or brackets.', 'version')
  const a = await accessFor(auth, f.id, 'startup.write')
  await ensureFree(a.server.id, { writes: true })
  const after = detectGame({ game: f.stored, software, template: f.template, startup: f.startup, image: f.image, features: f.features })
  if (after !== f.game) throw new ApiError(422, 'wrong_game', `${software} would make the panel treat this ${f.game} server as ${after}. Switch games in the server's settings instead.`, 'software')
  const [old] = await sql`select software, version from servers where id = ${f.pk}`
  if (old?.software !== software || old?.version !== version) {
    await sql`update servers set software = ${software}, version = ${version}, updated_at = now() where id = ${f.pk}`
    await log(a, 'server.software', `${software} ${version}`, { software, version, from: { software: old?.software ?? null, version: old?.version ?? null }, ...(auth.user.plugin ? {} : { plugin: row.id }) })
  }
  return { software, version }
}
