import { Hono } from 'hono'
import type { Permission } from '../../contract/permissions'
import type { TaskKind } from '../../contract/types'
import { taskId } from '../daemon/tasks'
import { forbidden, int, notFound } from '../lib/http'
import { access } from '../lib/servers'
import { readWork, recentWork } from '../lib/work'
import { has } from './settings/common'

export const tasks = new Hono()

const NEEDS: Record<TaskKind, Permission> = { game: 'settings.game', version: 'settings.reinstall', modpack: 'content.modpack', reinstall: 'settings.reinstall', restore: 'backups.restore', transfer: 'console.read' }

const pace = { ms: 1000 }

tasks.get('/servers/:id/tasks', async (c) => {
  const a = await access(c, 'console.read')
  return c.json({ items: await recentWork(a.server.id) })
})

tasks.get('/servers/:id/tasks/:task', async (c) => {
  const a = await access(c)
  const id = taskId(c.req.param('task'))
  const waitQ = c.req.query('wait')
  const until = Date.now() + (waitQ === undefined ? 0 : int(waitQ, 'wait', { min: 0, max: 20 })) * 1000
  let t = await readWork(a.server.id, id)
  if (!t) throw notFound('That job')
  if (!has(c, a, 'console.read') && !has(c, a, NEEDS[t.kind])) throw forbidden()
  const step = t.step
  while (t.state === 'running' && t.step === step && Date.now() < until && !c.req.raw.signal.aborted) {
    await Bun.sleep(pace.ms)
    t = (await readWork(a.server.id, id)) ?? t
  }
  return c.json(t)
})
