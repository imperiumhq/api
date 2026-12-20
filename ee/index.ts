import { Hono } from 'hono'
import { enterprise } from '../src/lib/license'
import { audit, auditRetentionDays } from './audit'
import { scim, scimAdmin } from './scim'
import { loginBlocked, sso, ssoMethods } from './sso'

enterprise.loginBlocked = loginBlocked
enterprise.ssoMethods = ssoMethods
enterprise.auditRetentionDays = auditRetentionDays

export const ee = new Hono()

for (const r of [sso, scimAdmin, scim, audit]) ee.route('/', r)
