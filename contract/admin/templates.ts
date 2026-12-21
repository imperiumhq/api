import { r } from '../route'

export const templates = [
  r('GET', '/admin/templates', 'admin.templates'),
  r('POST', '/admin/templates', 'admin.templates'),
  r('POST', '/admin/templates/import', 'admin.templates', 'both', 'POST /api/eggs/parse'),
  r('PUT', '/admin/templates/:template', 'admin.templates'),
  r('DELETE', '/admin/templates/:template', 'admin.templates'),
]
