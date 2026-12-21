import { Hono } from 'hono'
import { activityFilter, activityRows } from '../../lib/activity-list'
import { pageOf, paging, redact } from './common'

export const activity = new Hono()

activity.get('/admin/activity', async (c) => {
  const f = activityFilter((n) => c.req.query(n), paging(c))
  const page = pageOf(await activityRows(f), f.limit)
  return c.json({ items: page.items.map((a) => ({ ...a, properties: redact(a.properties) })), next: page.next })
})
