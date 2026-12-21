import { sql } from './db'
import { ApiError, conflict, notFound } from './http'
import { ensureFree } from './work'

export async function mayStart(serverId: string, admin: boolean) {
  const [s] = await sql`select s.status, n.maintenance from servers s join nodes n on n.id = s.node_id where s.id = ${serverId}`
  if (!s) throw notFound('Server')
  if (s.status === 'suspended') throw conflict(admin ? 'This server is suspended. Lift the suspension before starting it.' : 'This server is suspended.')
  if (s.maintenance && !admin) throw new ApiError(409, 'node_maintenance', 'This node is under maintenance, so servers can not be started right now. The console and files keep working.')
  await ensureFree(serverId)
}
