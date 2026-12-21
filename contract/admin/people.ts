import { r } from '../route'

export const people = [
  r('GET', '/admin/users', 'admin.users.read'),
  r('GET', '/admin/users/:user', 'admin.users.read'),
  r('POST', '/admin/users', 'admin.users.edit'),
  r('PATCH', '/admin/users/:user', 'admin.users.edit'),
  r('DELETE', '/admin/users/:user', 'admin.users.delete'),
  r('POST', '/admin/users/:user/reset-2fa', 'admin.users.access'),
  r('POST', '/admin/users/:user/invite', 'admin.users.edit'),
  r('POST', '/admin/users/:user/reset', 'admin.users.access'),
  r('GET', '/admin/users/:user/sessions', 'admin.users.read'),
  r('DELETE', '/admin/users/:user/sessions', 'admin.users.access'),
  r('DELETE', '/admin/users/:user/sessions/:session', 'admin.users.access'),
  r('GET', '/admin/users/:user/limits', 'admin.users.read'),
  r('PUT', '/admin/users/:user/limits', 'admin.users.edit'),
  r('POST', '/admin/users/:user/sign-in-as', 'admin'),
  r('GET', '/admin/roles', 'admin'),
  r('POST', '/admin/roles', 'admin'),
  r('PUT', '/admin/roles/:role', 'admin'),
  r('DELETE', '/admin/roles/:role', 'admin'),
  r('PUT', '/admin/users/:user/role', 'admin'),
]
