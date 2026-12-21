import { r } from '../route'

export const platform = [
  r('GET', '/admin/settings', 'admin.settings'),
  r('PUT', '/admin/settings', 'admin.settings'),
  r('POST', '/admin/settings/mail/test', 'admin.settings'),
  r('GET', '/admin/branding', 'admin.settings'),
  r('PUT', '/admin/branding', 'admin.settings'),
  r('GET', '/branding', 'public'),
  r('PUT', '/admin/branding/login', 'admin.settings'),
  r('PUT', '/admin/branding/background', 'admin.settings'),
  r('DELETE', '/admin/branding/background', 'admin.settings'),
  r('GET', '/branding/background/:file', 'public'),
  r('GET', '/branding/servers', 'public'),
  r('GET', '/admin/customize', 'admin.settings'),
  r('PUT', '/admin/customize', 'admin.settings'),
  r('POST', '/admin/customize/reset', 'admin.settings'),
]
