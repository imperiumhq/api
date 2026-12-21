import { getPlugin } from './registry'
import { inScope, serverFacts } from './scope'

const COVERS: Record<string, readonly string[]> = {
  'imperium.steam': ['gslt'],
}

export async function coveredPrompts(server: string): Promise<Set<string>> {
  const out = new Set<string>()
  let facts: Awaited<ReturnType<typeof serverFacts>> | undefined
  for (const [id, prompts] of Object.entries(COVERS)) {
    const row = await getPlugin(id)
    if (!row?.enabled || row.revoked_reason) continue
    facts ??= await serverFacts(server)
    if (facts && inScope(row.manifest, facts)) prompts.forEach((p) => out.add(p))
  }
  return out
}
