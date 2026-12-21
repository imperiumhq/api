import { r } from '../route'

export const servers = [
  r('GET', '/admin/servers', 'admin.servers'),
  r('PATCH', '/admin/servers/:id', 'admin.servers', 'both', 'PUT /api/servers/{uuid}'),
  r('POST', '/admin/servers/:id/suspend', 'admin.servers', 'both', 'PUT /api/servers/{uuid}'),
  r('POST', '/admin/servers/:id/transfer', 'admin.servers', 'both', 'POST /api/transfers/token'),
  r('GET', '/admin/servers/:id/databases', 'admin.servers'),
  r('GET', '/admin/servers/:id/variables', 'admin.servers'),
  r('PUT', '/admin/servers/:id/variables', 'admin.servers', 'both', 'PUT /api/servers/{uuid}'),
]
