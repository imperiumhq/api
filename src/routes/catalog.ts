import { Hono } from 'hono'
import type { LocationChoice, TemplateChoice } from '../../contract/types'
import { me } from '../lib/auth'
import { sql } from '../lib/db'
import { imageList } from '../lib/eggs'

export const catalog = new Hono()

catalog.get('/templates', async (c) => {
  me(c)
  const rows = await sql`select id::text, game, software, name, description, images from templates order by game, software, name`
  const ids = rows.map((t: { id: string }) => t.id)
  const vars = ids.length
    ? await sql`select template_id::text, env, name, description, default_value, rules, user_editable from template_variables where template_id::text = any(${ids}) and user_viewable order by sort, id`
    : []
  const out: TemplateChoice[] = rows.map((t: any) => ({
    id: t.id,
    game: t.game,
    software: t.software,
    name: t.name,
    description: t.description,
    images: imageList(t.images),
    variables: vars
      .filter((v: { template_id: string }) => v.template_id === t.id)
      .map((v: any) => ({ env: v.env, name: v.name, description: v.description, defaultValue: v.default_value, rules: v.rules, userEditable: v.user_editable })),
  }))
  return c.json(out)
})

const room = (total: number, over: number, used: number) => (over === -1 ? null : Math.max(0, Math.floor(total * (1 + over / 100) - used)))

catalog.get('/locations', async (c) => {
  me(c)
  const locs = await sql`select id::text, short, name, country from locations order by name`
  const nodes = await sql`
    select n.location_id::text, n.memory_mib, n.memory_over, n.disk_mib, n.disk_over,
      coalesce((select sum(memory_mib) from servers s where s.node_id = n.id), 0) as used_mem,
      coalesce((select sum(disk_mib) from servers s where s.node_id = n.id), 0) as used_disk,
      (select count(*)::int from allocations a where a.node_id = n.id and a.server_id is null) as free_ports
    from nodes n where n.public and not n.maintenance and n.location_id is not null`
  const out: LocationChoice[] = locs.map((l: any) => {
    const mine = nodes.filter((n: { location_id: string }) => n.location_id === l.id)
    const mem = mine.map((n: any) => room(Number(n.memory_mib), Number(n.memory_over), Number(n.used_mem)))
    const disk = mine.map((n: any) => room(Number(n.disk_mib), Number(n.disk_over), Number(n.used_disk)))
    const best = (xs: (number | null)[]) => (xs.some((x) => x === null) ? null : xs.reduce<number>((m, x) => Math.max(m, x ?? 0), 0))
    return {
      id: l.id,
      short: l.short,
      name: l.name,
      country: l.country,
      nodes: mine.length,
      freeMemoryMiB: best(mem),
      freeDiskMiB: best(disk),
      freePorts: mine.reduce((s: number, n: { free_ports: number }) => s + Number(n.free_ports), 0),
    }
  })
  return c.json(out)
})
