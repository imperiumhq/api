import { cloudflare, type CfRecord } from '../src/lib/cloudflare'

export const cf = { records: new Map<string, CfRecord>(), asked: [] as string[], fail: null as null | { status: number; message?: string }, zone: 'imperium.gg' }
let next = 1

const real = cloudflare.fetch

export function fakeCloudflare() {
  cf.records.clear()
  cf.asked.length = 0
  cf.fail = null
  cloudflare.fetch = async (url, init) => {
    const u = new URL(url)
    const path = u.pathname.replace('/client/v4', '')
    cf.asked.push(`${init.method} ${path}${u.search}`)
    const answer = (result: unknown, status = 200) => new Response(JSON.stringify({ success: status < 400, result, errors: status < 400 ? [] : [{ message: result }] }), { status })
    if (cf.fail) return answer(cf.fail.message ?? 'no', cf.fail.status)
    if (path === '/zones') return answer(u.searchParams.get('name') === cf.zone ? [{ id: 'z1', name: cf.zone }] : [])
    const id = path.split('/')[4]
    if (init.method === 'GET') return answer([...cf.records.values()].filter((r) => r.name === u.searchParams.get('name')))
    if (init.method === 'DELETE') return cf.records.delete(id!) ? answer({ id }) : answer('gone', 404)
    const b = JSON.parse(String(init.body))
    const key = init.method === 'PUT' ? id! : `r${next++}`
    const row = { content: b.data ? `${b.data.weight} ${b.data.port} ${b.data.target}` : b.content, ...b, id: key }
    cf.records.set(key, row)
    return answer(row)
  }
}

export const realCloudflare = () => (cloudflare.fetch = real)

export const names = () => [...cf.records.values()].map((r) => `${r.type} ${r.name} ${r.type === 'SRV' ? `${r.data!.priority} ${r.data!.weight} ${r.data!.port} ${r.data!.target}` : r.content}`).sort()
