import { Hono } from 'hono'
import { body } from '../lib/http'
import { checkSessions, sftpLogin } from '../lib/sftp'
import { UUID, batch, type LinkEnv } from './daemon-common'

export const sftp = new Hono<LinkEnv>()

sftp.post('/daemon/sftp/auth', async (c) => c.json(await sftpLogin(c.get('node').id, await body(c))))

sftp.post('/daemon/sftp/check', async (c) => {
  const list = batch(await body(c), 'sessions', 500)
    .map((s) => ({ user: String(s.user ?? '').toLowerCase(), server: String(s.server ?? '').toLowerCase() }))
    .filter((s) => UUID.test(s.user) && UUID.test(s.server))
  return c.json({ sessions: list.length ? await checkSessions(c.get('node').id, list) : [] })
})
