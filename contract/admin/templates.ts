import { r } from '../route'

export const templates = [
  r('GET', '/admin/templates', 'admin.templates'),
  r('POST', '/admin/templates', 'admin.templates'),
  r('POST', '/admin/templates/import', 'admin.templates', 'both', 'POST /api/eggs/parse'),
  r('POST', '/admin/templates/read', 'admin.templates'),
  r('POST', '/admin/templates/compare', 'admin.templates'),
  r('PUT', '/admin/templates/order', 'admin.templates'),
  r('GET', '/admin/templates/:template', 'admin.templates'),
  r('PATCH', '/admin/templates/:template', 'admin.templates'),
  r('PUT', '/admin/templates/:template', 'admin.templates'),
  r('DELETE', '/admin/templates/:template', 'admin.templates'),
  r('GET', '/admin/templates/:template/egg', 'admin.templates'),
  r('POST', '/admin/templates/:template/copy', 'admin.templates'),
  r('GET', '/admin/templates/:template/servers', 'admin.templates'),
  r('POST', '/admin/templates/:template/move', 'admin.templates'),
  r('GET', '/admin/templates/:template/versions', 'admin.templates'),
  r('GET', '/admin/templates/:template/versions/:version', 'admin.templates'),
  r('POST', '/admin/templates/:template/versions/:version/restore', 'admin.templates'),
  r('GET', '/admin/games', 'admin.templates'),
  r('PUT', '/admin/games', 'admin.templates'),
  r('PUT', '/admin/games/:game', 'admin.templates'),
]
