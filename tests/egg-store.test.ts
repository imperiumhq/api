import { afterEach, describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { readEgg } from '../src/lib/egg-files'
import { eggNet, eggFrom, rawLink } from '../src/lib/egg-net'
import { blobSha, eggFiles, linkTo, pauseFrom, printOf, slotOf } from '../src/lib/egg-store'
import { PrivateAddress } from '../src/lib/net'

const real = { ...eggNet }
afterEach(() => void Object.assign(eggNet, real))

const file = (name: string) => Bun.file(join(import.meta.dir, 'fixtures/eggs', name)).bytes()
const sha = 'a'.repeat(40)
const blob = (path: string, size = 100) => ({ path, type: 'blob', sha, size })

describe('reading a repository', () => {
  test('only egg files are picked, without old folders and hidden files', () => {
    const files = eggFiles([
      blob('java/paper/egg-paper.json'),
      blob('java/paper/README.md'),
      blob('java/ftb/outdated/egg-ftb.json'),
      blob('.github/egg-request.yml'),
      blob('a/.x/egg-a.json'),
      blob('../egg-up.json'),
      blob('big/egg-big.yaml', 5_000_000),
      { path: 'java/eggs', type: 'tree', sha },
      { ...blob('x/egg-x.json'), sha: 'nope' },
      blob('voice/egg-mumble.YAML'),
    ])
    expect(files.map((f) => f.path)).toEqual(['java/paper/egg-paper.json', 'voice/egg-mumble.YAML'])
    expect(eggFiles('nope')).toEqual([])
  })

  test('the Pelican and the Pterodactyl file of one egg share a slot, others do not', () => {
    const same = ['egg-folia.yaml', 'egg-folia.json', 'egg-pterodactyl-folia.json', 'pterodactyl-egg-folia.json'].map((f) => slotOf(`java/folia/${f}`))
    expect(new Set(same).size).toBe(1)
    expect(slotOf('b/bedrock/egg-vanilla-bedrock.json')).not.toBe(slotOf('b/bedrock/egg-vanilla-bedrock-a-r-m64.json'))
    expect(slotOf('b/egg-x.json')).not.toBe(slotOf('c/egg-x.json'))
  })

  test('a file is checked against the hash git gives it', async () => {
    expect(blobSha(new TextEncoder().encode('hello\n'))).toBe('ce013625030ba8dba906f756967f9e9ca394464a')
  })

  test('the print ignores the date of the export and what the picture is', async () => {
    const egg = JSON.parse(new TextDecoder().decode(await file('folia.plcn.json')))
    const print = printOf(readEgg(egg).template)
    expect(printOf(readEgg({ ...egg, exported_at: '2030-01-01T00:00:00Z', icon: 'data:image/png;base64,AAAA' }).template)).toBe(print)
    expect(printOf(readEgg({ ...egg, description: 'Other' }).template)).not.toBe(print)
  })

  test('links point at the pinned commit', () => {
    expect(linkTo('a/b', sha, 'c#/egg x.json')).toBe(`https://github.com/a/b/blob/${sha}/c%23/egg%20x.json`)
  })
})

describe('the limits of GitHub', () => {
  const now = 1_800_000_000_000
  test('a wait is taken from the headers and never lasts too long', () => {
    expect(pauseFrom(200, new Headers(), now)).toBeNull()
    expect(pauseFrom(403, new Headers(), now)).toBeNull()
    expect(pauseFrom(403, new Headers({ 'retry-after': '30' }), now)!.getTime()).toBe(now + 30_000)
    expect(pauseFrom(403, new Headers({ 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(now / 1000 + 900) }), now)!.getTime()).toBe(now + 900_000)
    expect(pauseFrom(429, new Headers({ 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '99999999999' }), now)!.getTime()).toBe(now + 7_200_000)
    expect(pauseFrom(429, new Headers(), now)!.getTime()).toBe(now + 600_000)
  })
})

describe('fetching a link', () => {
  test('a GitHub page becomes the raw file', () => {
    expect(rawLink('https://github.com/a/b/blob/main/x/egg-y.json')).toBe('https://raw.githubusercontent.com/a/b/main/x/egg-y.json')
    expect(rawLink(' https://example.com/egg.json ')).toBe('https://example.com/egg.json')
  })

  test('http, passwords and private addresses are refused', async () => {
    eggNet.addresses = async (h) => {
      if (h === 'inside.example') throw new PrivateAddress(h)
      return ['203.0.113.1']
    }
    eggNet.fetch = async () => new Response('x')
    await expect(eggFrom('http://example.com/a', 100)).rejects.toThrow('https')
    await expect(eggFrom('https://a:b@example.com/a', 100)).rejects.toThrow('password')
    await expect(eggFrom('https://inside.example/a', 100)).rejects.toThrow('private network')
    await expect(eggFrom('nope', 100)).rejects.toThrow('web address')
  })

  test('a redirect is checked again, and endless ones stop', async () => {
    const asked: string[] = []
    eggNet.addresses = async (h) => {
      asked.push(h)
      if (h === 'inside.example') throw new PrivateAddress(h)
      return ['203.0.113.1']
    }
    eggNet.fetch = async (u) => (String(u).includes('/loop') ? new Response(null, { status: 302, headers: { location: '/loop' } }) : new Response(null, { status: 302, headers: { location: 'https://inside.example/x' } }))
    await expect(eggFrom('https://example.com/a', 100)).rejects.toThrow('private network')
    expect(asked).toEqual(['example.com', 'inside.example'])
    await expect(eggFrom('https://example.com/loop', 100)).rejects.toThrow('somewhere else')
  })

  test('a file over the limit is cut off', async () => {
    eggNet.addresses = async () => ['203.0.113.1']
    eggNet.fetch = async () => new Response(new ReadableStream({ pull: (c) => c.enqueue(new Uint8Array(1024)) }))
    await expect(eggFrom('https://example.com/a', 1024 * 1024)).rejects.toThrow('1 MB')
    eggNet.fetch = async () => new Response('gone', { status: 404 })
    await expect(eggFrom('https://example.com/a', 100)).rejects.toThrow('no file')
  })
})
