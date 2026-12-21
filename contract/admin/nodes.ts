import { r } from '../route'

export const nodes = [
  r('GET', '/admin/nodes', 'admin.nodes'),
  r('POST', '/admin/nodes', 'admin.nodes'),
  r('POST', '/admin/nodes/enrol-token', 'admin.nodes'),
  r('GET', '/admin/nodes/:node', 'admin.nodes', 'both', 'GET /api/system'),
  r('PATCH', '/admin/nodes/:node', 'admin.nodes'),
  r('DELETE', '/admin/nodes/:node', 'admin.nodes'),
  r('POST', '/admin/nodes/:node/allocations', 'admin.nodes'),
  r('PATCH', '/admin/nodes/:node/allocations/:allocation', 'admin.nodes'),
  r('DELETE', '/admin/nodes/:node/allocations/:allocation', 'admin.nodes'),
  r('GET', '/admin/locations', 'admin.nodes'),
  r('PUT', '/admin/locations', 'admin.nodes'),
  r('GET', '/admin/database-hosts', 'admin.resources'),
  r('PUT', '/admin/database-hosts', 'admin.resources'),
  r('GET', '/admin/backup-destinations', 'admin.resources'),
  r('PUT', '/admin/backup-destinations', 'admin.resources'),
  r('POST', '/admin/backup-destinations/:destination/test', 'admin.resources', 'both', 'POST /api/backups/test'),
  r('GET', '/admin/mounts', 'admin.resources'),
  r('PUT', '/admin/mounts', 'admin.resources'),
]
