import { Hono } from 'hono'
import { holdsAdmin, rightsIn, type AdminPermission } from '../../../contract/permissions'
import type { AdminLive, LiveRow } from '../../../contract/types'
import { admin as requireAdmin, me } from '../../lib/auth'
import { auditFilter, auditPeople, auditRows } from '../../lib/audit-list'
import { checkCaptchaKeys } from '../../lib/captcha'
import { sql } from '../../lib/db'
import { bad, body, forbidden, str } from '../../lib/http'
import { mails, sendRecorded, siteUrl } from '../../lib/mail'
import { callbackUrl, oauthNames } from '../../lib/oauth'
import { ONLINE, usage } from '../../lib/nodes'
import { everyServer, liveRow, problems, silentNodes, tally, worthSaying } from '../../lib/panel-live'
import { myAdminRole } from '../../lib/roles'
import { actsAsAdmin, keyAllows } from '../../lib/scopes'
import { checkStaffRule, fullAdminOnly } from '../../lib/staff'
import { publicSettings, updateSettings } from '../../lib/settings'
import { checkAttribution } from './branding'
import { audit, iso, pageOf, paging } from './common'

export const panel = new Hono()

const auditRow = (r: any) => ({
  id: r.id,
  actor: r.actor_id ? { id: r.actor_id, username: r.username ?? null } : null,
  action: r.action,
  target: r.target,
  before: r.before,
  after: r.after,
  ip: r.ip,
  at: iso(r.created_at),
})

panel.get('/admin/overview', async (c) => {
  const who = me(c)
  const auth = c.get('auth')!
  const role = who.admin ? null : await myAdminRole(who.id)
  const may = (perm: AdminPermission | 'admin') => keyAllows(auth, perm) && (!role || (perm !== 'admin' && holdsAdmin(role.permissions, perm)))
  const [[users], statuses, nodes, used, recent, every] = await Promise.all([
    sql`select count(*)::int as total, count(*) filter (where suspended_at is not null)::int as suspended, count(*) filter (where admin)::int as admins from users`,
    sql`select coalesce(status, 'active') as status, count(*)::int as n from servers group by 1`,
    sql`
    select n.id::text, n.name, n.fqdn, n.maintenance, n.token_enc is not null as linked, n.daemon_version, n.memory_mib, n.memory_over, n.disk_mib, n.disk_over, n.last_seen_at,
      n.last_seen_at > now() - ${ONLINE}::interval as online, l.name as location
    from nodes n left join locations l on l.id = n.location_id order by n.name`,
    usage(),
    sql`select a.id::text, a.actor_id::text, u.username, a.action, a.target, a.before, a.after, host(a.ip) as ip, a.created_at from audit_log a left join users u on u.id = a.actor_id order by a.id desc limit 10`,
    everyServer(),
  ])
  const live = tally(every.rows.map((r) => liveRow(r, every.snaps, every.players)))
  const byStatus: Record<string, number> = { active: 0, installing: 0, install_failed: 0, reinstall_failed: 0, suspended: 0, restoring: 0, transferring: 0 }
  let total = 0
  for (const s of statuses) {
    byStatus[s.status] = s.n
    total += s.n
  }
  return c.json({
    users,
    servers: { total, byStatus, live: live.counts, players: live.players },
    problems: await problems(every, (perm) => may(perm !== 'admin' && rightsIn(perm).length ? (`${perm}.read` as AdminPermission) : perm)),
    nodes: {
      total: nodes.length,
      online: nodes.filter((n: { online: boolean }) => n.online).length,
      list: nodes.map((n: any) => {
        const u = used.get(n.id) ?? { memory: 0, disk: 0, servers: 0 }
        return {
          id: n.id,
          name: n.name,
          fqdn: n.fqdn,
          location: n.location,
          online: !!n.online,
          linked: n.linked,
          maintenance: n.maintenance,
          version: n.daemon_version,
          lastSeenAt: iso(n.last_seen_at),
          servers: u.servers,
          memory: { usedMiB: u.memory, totalMiB: Number(n.memory_mib), over: n.memory_over },
          disk: { usedMiB: u.disk, totalMiB: Number(n.disk_mib), over: n.disk_over },
        }
      }),
    },
    audit: may('admin.audit') ? recent.map(auditRow) : [],
  })
})

panel.get('/admin/live', async (c) => {
  const every = await everyServer()
  const silent = silentNodes(every)
  const quiet = new Set(silent)
  const servers: LiveRow[] = []
  for (const r of every.rows) {
    const l = liveRow(r, every.snaps, every.players)
    if (worthSaying(l, quiet.has(r.node))) servers.push(l)
  }
  return c.json({ at: new Date().toISOString(), total: every.rows.length, newest: every.rows[0]?.id ?? null, silent, servers } satisfies AdminLive)
})

async function settingsPage() {
  const oauth = Object.fromEntries(await Promise.all(oauthNames.map(async (n) => [n, await callbackUrl(n)] as const)))
  return { ...(await publicSettings()), addresses: { panel: await siteUrl(), fixed: !!process.env.PANEL_URL, oauth } }
}

panel.get('/admin/settings', async (c) => c.json(await settingsPage()))

panel.put('/admin/settings', async (c) => {
  const user = requireAdmin(c)
  const b = await body(c)
  if (!Object.keys(b).length) throw bad('Send at least one setting to change.')
  const br = b.branding
  if (br && typeof br === 'object' && 'hideAttribution' in br) await checkAttribution((br as Record<string, unknown>).hideAttribution)
  await checkStaffRule(b.security, user.id)
  await checkCaptchaKeys(b.captcha)
  await sql.begin(async (tx) => {
    const r = await updateSettings(b, user.id, tx)
    const no = actsAsAdmin(c.get('auth')!) ? null : fullAdminOnly(b, r.before, r.after)
    if (no) throw forbidden(no)
    await audit(c, 'settings.update', Object.keys(b).join(', '), r.before, r.after, tx)
  })
  return c.json(await settingsPage())
})

panel.post('/admin/settings/mail/test', async (c) => {
  const user = requireAdmin(c)
  const b = await body(c)
  const to = b.to === undefined ? user.email : str(b.to, 'to', { max: 254 })
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) throw bad('to must be an email address.', 'to')
  const r = await sendRecorded(mails.test(to))
  await audit(c, 'settings.mail_test', to, null, { sent: true })
  return c.json({ sent: true, id: r.id })
})

panel.get('/admin/audit', async (c) => {
  const f = auditFilter((name) => c.req.query(name), paging(c))
  const [rows, people] = await Promise.all([auditRows(f), f.cursor ? null : auditPeople()])
  const page = pageOf(rows, f.limit)
  return c.json({ items: page.items.map((r: any) => ({ ...auditRow(r), label: r.label ?? null, link: r.area ? `${r.area}/${r.ref}` : null })), next: page.next, ...(people ? { people } : {}) })
})
