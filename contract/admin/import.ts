import { r } from '../route'

export const importer = [
  r('GET', '/admin/import', 'admin'),
  r('POST', '/admin/import/confirm', 'admin'),
  r('POST', '/admin/import/unlock', 'admin'),
  r('POST', '/admin/import/source', 'admin'),
  r('POST', '/admin/import/dump', 'admin'),
  r('POST', '/admin/import/key', 'admin'),
  r('POST', '/admin/import/refresh', 'admin'),
  r('PUT', '/admin/import/choice', 'admin'),
  r('POST', '/admin/import/run', 'admin'),
  r('POST', '/admin/import/undo', 'admin'),
  r('POST', '/admin/import/finish', 'admin'),
  r('DELETE', '/admin/import', 'admin'),
  r('POST', '/admin/import/machines/:node/takeover', 'admin'),
  r('POST', '/admin/import/servers/:id/move', 'admin', 'both', 'POST /api/wings/receive/token'),
  r('POST', '/admin/import/servers/:id/back', 'admin', 'both', 'DELETE /api/servers/{uuid}'),
  r('POST', '/import/takeover/plan', 'public'),
  r('POST', '/import/takeover/pair', 'public'),
  r('POST', '/import/takeover/reach', 'public', 'both', 'GET /api/system'),
  r('POST', '/import/takeover/report', 'public'),
]
