import { adminPermissions, allPermissions, rightsIn } from '../contract/permissions'
import { bodyChecks, routes } from '../contract/routes'

const problems: string[] = []
const seen = new Set<string>()
for (const r of routes) {
  const key = `${r.method} ${r.path}`
  if (seen.has(key)) problems.push(`duplicate route ${key}`)
  seen.add(key)
  if (!r.perm) problems.push(`${key} has no permission`)
  else if (!['admin', 'self', 'public', 'scim'].includes(r.perm) && !allPermissions.includes(r.perm as never) && !adminPermissions.includes(r.perm as never)) problems.push(`${key} uses unknown permission ${r.perm}`)
  if (r.via !== 'panel' && !r.daemon) problems.push(`${key} goes to the daemon but names no daemon call`)
}
const used = new Set<string | undefined>([...routes.map((r) => r.perm), ...Object.values(bodyChecks).flat()])
for (const k of Object.keys(bodyChecks)) if (!seen.has(k)) problems.push(`body check for missing route ${k}`)
for (const p of [...allPermissions, ...adminPermissions]) if (!used.has(p) && !rightsIn(p).length) problems.push(`permission ${p} is never checked`)

if (problems.length) {
  for (const p of problems) console.error(p)
  throw new Error(`${problems.length} problems`)
}
const by = (v: string) => routes.filter((r) => r.via === v).length
console.log(`${routes.length} routes ok: ${by('panel')} panel, ${by('daemon')} daemon, ${by('both')} both`)
