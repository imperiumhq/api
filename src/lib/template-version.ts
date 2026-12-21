import { sql } from './db'
import { ApiError, bad } from './http'
import { check } from './rules'
import { buildsFor, isSupported, versionsFor } from './sources/versions'

const VERSION_VARS = ['MINECRAFT_VERSION', 'MC_VERSION', 'VANILLA_VERSION', 'GAME_VERSION', 'VERSION']
const BUILD_VARS = ['BUILD_NUMBER', 'BUILD', 'PAPER_BUILD', 'NEOFORGE_VERSION', 'FORGE_VERSION', 'FABRIC_LOADER_VERSION', 'LOADER_VERSION']

export type TemplateVar = { id: string; env: string; default_value: string; rules: string }

export async function versionVars(templateId: string) {
  const vars = (await sql`select id::text, env, default_value, rules from template_variables where template_id = ${templateId}`) as TemplateVar[]
  const first = (names: string[]) => names.map((e) => vars.find((x) => x.env === e)).find(Boolean)
  return { vars, version: first(VERSION_VARS), build: first(BUILD_VARS) }
}

export async function checkVersion(software: string, version: string, build: string | null = null) {
  if (!/^[\w.\-+]+$/.test(version)) throw bad('version has characters we do not allow.', 'version')
  if (build && !/^[\w.\-+]+$/.test(build)) throw bad('build has characters we do not allow.', 'build')
  if (!isSupported(software)) return
  const list = await versionsFor(software)
  if (!list.includes(version)) throw bad(`${version} is not a ${software} version we know about.`, 'version')
  if (!build || software === 'vanilla') return
  const builds = await buildsFor(software, version)
  if (!builds.includes(build)) throw bad(`${build} is not a build of ${software} ${version}.`, 'build')
}

export async function pickVersion(t: { id: string; name: string; software: string }, version: string | null) {
  const found = await versionVars(t.id)
  if (version === null) return { label: found.version?.default_value ?? '', values: [] }
  if (!found.version) throw new ApiError(422, 'no_version_variable', `${t.name} has no version setting, so it can't start on a version you pick. Leave the version out.`, 'version')
  await checkVersion(t.software, version)
  const wrong = check(version, found.version.rules, 'The version')
  if (wrong) throw bad(wrong, 'version')
  const values = [{ id: found.version.id, value: version }]
  if (found.build) values.push({ id: found.build.id, value: 'latest' })
  return { label: version, values }
}
