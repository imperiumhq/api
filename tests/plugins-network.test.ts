import { afterEach, describe, expect, test } from 'bun:test'
import { useLookup } from '../src/lib/net'
import { useResolver } from '../src/lib/dns'
import type { PluginRow } from '../src/plugins/registry'
import { resolveDownload } from '../src/plugins/redirects'
import { network, pluginFetch, readUpTo } from '../src/plugins/supervisor'

const real = { ...network }
const row = { id: 'acme.net', trusted: false, granted: ['network'], manifest: { kind: 'plugin', network: ['api.example.org', 'cdn.example.org'] } } as unknown as PluginRow

afterEach(() => {
  Object.assign(network, real)
  useResolver()
  useLookup()
})

function names(table: Record<string, string[][]>) {
  const asked: string[] = []
  useResolver({
    resolve4: async (h) => {
      asked.push(h)
      const answers = table[h] ?? [[]]
      return answers.length > 1 ? answers.shift()! : answers[0]!
    },
    resolve6: async () => [],
    resolveCname: async () => [],
    resolveSrv: async () => [],
    resolveTxt: async () => [],
  })
  return asked
}

describe('plugin requests', () => {
  test('go to the address that was checked, even when the name changes right after', async () => {
    const asked = names({ 'api.example.org': [['93.184.216.34'], ['169.254.169.254']] })
    const went: (readonly string[])[] = []
    network.fetch = async (_url, _init, ips) => {
      went.push(ips)
      return new Response('ok')
    }
    await pluginFetch(row, { url: 'http://api.example.org/latest/meta-data' })
    expect(went).toEqual([['93.184.216.34']])
    expect(asked).toEqual(['api.example.org'])
    await expect(pluginFetch(row, { url: 'http://api.example.org/latest/meta-data' })).rejects.toMatchObject({ code: 'plugin_permission' })
    expect(went).toHaveLength(1)
  })

  test('are refused when any address of the name is private', async () => {
    names({ 'api.example.org': [['93.184.216.34', '10.0.0.1']] })
    network.fetch = async () => new Response('ok')
    await expect(pluginFetch(row, { url: 'https://api.example.org/' })).rejects.toMatchObject({ code: 'plugin_permission' })
  })

  test('check every hop of a download', async () => {
    names({ 'api.example.org': [['93.184.216.34']], 'cdn.example.org': [['93.184.216.35']] })
    const went: (readonly string[])[] = []
    network.fetch = async (url, _init, ips) => {
      went.push(ips)
      return url.includes('api.') ? new Response(null, { status: 302, headers: { location: 'https://cdn.example.org/x.jar' } }) : new Response('jar')
    }
    expect((await resolveDownload(row, 'https://api.example.org/x')).url.toString()).toBe('https://cdn.example.org/x.jar')
    expect(went).toEqual([['93.184.216.34'], ['93.184.216.35']])
  })

  test('stop reading at the limit', async () => {
    let sent = 0
    const endless = new ReadableStream<Uint8Array>({ pull: (c) => void (sent++, c.enqueue(new Uint8Array(1024))) })
    expect(await readUpTo(new Response(endless), 10 * 1024)).toBeNull()
    expect(sent).toBeLessThan(20)
    expect(await readUpTo(new Response('hello'), 5)).toEqual(new TextEncoder().encode('hello'))
    expect(await readUpTo(new Response('hello', { headers: { 'content-length': '5' } }), 4)).toBeNull()
  })
})
