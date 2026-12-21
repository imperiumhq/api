import { r } from '../route'

export const people = [
  r('GET', '/admin/users', 'admin.users'),
  r('POST', '/admin/users', 'admin.users'),
  r('PATCH', '/admin/users/:user', 'admin.users'),
  r('DELETE', '/admin/users/:user', 'admin.users'),
  r('POST', '/admin/users/:user/reset-2fa', 'admin.users'),
  r('POST', '/admin/users/:user/invite', 'admin.users'),
  r('POST', '/admin/users/:user/reset', 'admin.users'),
  r('GET', '/admin/users/:user/sessions', 'admin.users'),
  r('DELETE', '/admin/users/:user/sessions', 'admin.users'),
  r('DELETE', '/admin/users/:user/sessions/:session', 'admin.users'),
  r('GET', '/admin/users/:user/limits', 'admin.users'),
  r('PUT', '/admin/users/:user/limits', 'admin.users'),
  r('POST', '/admin/users/:user/sign-in-as', 'admin'),
  r('GET', '/admin/roles', 'admin'),
  r('POST', '/admin/roles', 'admin'),
  r('PUT', '/admin/roles/:role', 'admin'),
  r('DELETE', '/admin/roles/:role', 'admin'),
  r('PUT', '/admin/users/:user/role', 'admin'),
]
