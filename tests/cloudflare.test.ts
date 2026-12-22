import { afterEach, beforeEach, expect, test } from 'bun:test'
import { checkZone, findZone, writeRecords } from '../src/lib/cloudflare'
import { recordsFor } from '../src/lib/subdomains'
import { cf, fakeCloudflare, names, realCloudflare } from './cloudflare-kit'

beforeEach(fakeCloudflare)
afterEach(() => void realCloudflare())

const target = { name: 'smp', zone: 'play.imperium.gg', game: 'minecraft', ip: '45.137.98.20', port: 25570, fqdn: 'node1.example.com' }
const mine = (ids: string[] = []) => ({ ids, comment: 'imperium:abc' })

test('records point at the public address, or at the node when the port has a private one', () => {
  expect(recordsFor(target)).toEqual([
    { type: 'A', name: 'smp.play.imperium.gg', value: '45.137.98.20' },
    { type: 'SRV', name: '_minecraft._tcp.smp.play.imperium.gg', value: '0 5 25570 smp.play.imperium.gg' },
  ])
  expect(recordsFor({ ...target, ip: '10.0.0.4', game: 'rust' })).toEqual([{ type: 'CNAME', name: 'smp.play.imperium.gg', value: 'node1.example.com' }])
  expect(recordsFor({ ...target, ip: '10.0.0.4', fqdn: '45.137.98.21' })[0]).toMatchObject({ type: 'A', value: '45.137.98.21' })
  expect(recordsFor({ ...target, ip: '2a01:4f8::1' })[0]!.type).toBe('AAAA')
  expect(recordsFor({ ...target, ip: '0.0.0.0' })[1]!.value).toBe('0 5 25570 node1.example.com')
})

test('the zone of a deeper name is found', async () => {
  expect(await findZone('t', 'play.imperium.gg')).toEqual({ id: 'z1', name: 'imperium.gg' })
  await expect(findZone('t', 'other.example')).rejects.toThrow('not in the Cloudflare account')
})

test('writing twice changes nothing, a new port changes one record, a new name removes the old ones', async () => {
  const ids = await writeRecords('t', 'z1', recordsFor(target), mine())
  expect(ids).toHaveLength(2)
  cf.asked.length = 0
  expect((await writeRecords('t', 'z1', recordsFor(target), mine(ids))).sort()).toEqual([...ids].sort())
  expect(cf.asked.every((a) => a.startsWith('GET'))).toBe(true)
  const moved = await writeRecords('t', 'z1', recordsFor({ ...target, port: 25580 }), mine(ids))
  expect(moved.sort()).toEqual([...ids].sort())
  expect(names()).toContain('SRV _minecraft._tcp.smp.play.imperium.gg 0 5 25580 smp.play.imperium.gg')
  await writeRecords('t', 'z1', recordsFor({ ...target, name: 'castle', game: 'rust' }), mine(moved))
  expect(names()).toEqual(['A castle.play.imperium.gg 45.137.98.20'])
})

test('records that were lost track of are recognised by their comment', async () => {
  await writeRecords('t', 'z1', recordsFor(target), mine())
  await writeRecords('t', 'z1', recordsFor(target), mine())
  expect(cf.records.size).toBe(2)
})

test("someone else's record is never touched", async () => {
  cf.records.set('x', { id: 'x', type: 'A', name: 'smp.play.imperium.gg', content: '1.1.1.1', comment: 'website' })
  cf.records.set('t', { id: 't', type: 'TXT', name: 'smp.play.imperium.gg', content: 'hello' })
  await expect(writeRecords('t', 'z1', recordsFor(target), mine())).rejects.toMatchObject({ code: 'dns_taken' })
  expect(cf.records.size).toBe(2)
  cf.records.set('x', { id: 'x', type: 'AAAA', name: 'smp.play.imperium.gg', content: '2a01:4f8::1', comment: 'website' })
  await expect(writeRecords('t', 'z1', recordsFor(target), mine())).rejects.toMatchObject({ code: 'dns_taken' })
  cf.records.delete('x')
  await writeRecords('t', 'z1', recordsFor(target), mine())
  expect(cf.records.get('t')!.content).toBe('hello')
})

test('a bad token is said plainly, a busy Cloudflare is tried again', async () => {
  cf.fail = { status: 403 }
  await expect(writeRecords('t', 'z1', recordsFor(target), mine())).rejects.toMatchObject({ status: 502, code: 'dns_refused' })
  cf.fail = { status: 429 }
  await expect(writeRecords('t', 'z1', recordsFor(target), mine())).rejects.toMatchObject({ status: 503 })
  cf.fail = null
  expect(await checkZone('play.imperium.gg', 't')).toEqual({ ok: true, zone: 'imperium.gg', error: null })
  expect(cf.records.size).toBe(0)
  expect(await checkZone('other.example', 't')).toMatchObject({ ok: false })
})
