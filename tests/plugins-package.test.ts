import { describe, expect, test } from 'bun:test'
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { sql } from '../src/lib/db'
import { CssError, sanitizeCss } from '../src/plugins/css'
import { satisfies, schemaName, validateManifest } from '../src/plugins/sdk/manifest'
import { readZip, ZipError } from '../src/plugins/sdk/zip'
import { pluginRoot } from '../src/plugins/store'
import { api, signIn, user } from './helpers'
import { manifest, pkg, rawZip, upload } from './plugin-kit'

async function boss() {
  const u = await user({ username: 'boss', admin: true })
  return { ...u, cookie: await signIn(u.id) }
}

const problems = (m: unknown, files?: string[]) => {
  const r = validateManifest(m, files ? { files } : {})
  return r.ok ? [] : r.problems.map((p) => p.path)
}

describe('manifest validation', () => {
  test('accepts the design example', () => {
    const r = validateManifest(
      {
        id: 'acme.player-notes',
        name: 'Player notes',
        version: '1.2.0',
        kind: 'plugin',
        engine: '>=0.5.0-beta.2',
        author: { name: 'Acme', url: 'https://example.net' },
        description: 'Staff notes on players.',
        icon: 'icon.svg',
        permissions: ['servers.read', 'players.read', 'storage', 'routes', 'ui.server', 'network'],
        network: ['api.example.net'],
        client: 'client.js',
        server: 'server.js',
        settings: [
          { key: 'color', type: 'color', label: 'Note colour', default: '#2563ff' },
          { key: 'webhook', type: 'secret', label: 'Webhook URL' },
        ],
      },
      { files: ['imperium.json', 'icon.svg', 'client.js', 'server.js'] },
    )
    expect(r.ok).toBe(true)
  })

  test('rejects bad ids, versions, engines and permissions', () => {
    expect(problems(manifest({ id: 'Notes' }))).toContain('id')
    expect(problems(manifest({ id: 'notes' }))).toContain('id')
    expect(problems(manifest({ id: 'acme..notes' }))).toContain('id')
    expect(problems(manifest({ id: 'imperium.core' }))).toContain('id')
    expect(problems(manifest({ version: '1.0' }))).toContain('version')
    expect(problems(manifest({ engine: 'latest' }))).toContain('engine')
    expect(problems(manifest({ permissions: ['root'] }))).toContain('permissions.0')
    expect(problems(manifest({ permissions: ['storage', 'storage'] }))).toContain('permissions.1')
    expect(problems(manifest({ kind: 'widget' }))).toContain('kind')
    expect(problems(manifest({ extra: 1 }))).toContain('extra')
  })

  test('file paths must stay inside the package and exist', () => {
    expect(problems(manifest({ client: '../evil.js' }), ['imperium.json'])).toContain('client')
    expect(problems(manifest({ client: '/etc/passwd.js' }), ['imperium.json'])).toContain('client')
    expect(problems(manifest({ client: 'a\\b.js' }), ['imperium.json'])).toContain('client')
    expect(problems(manifest({ client: 'client.js' }), ['imperium.json'])).toContain('client')
    expect(problems(manifest({ client: 'client.txt' }), ['imperium.json', 'client.txt'])).toContain('client')
    expect(problems(manifest({ client: 'dist/client.js' }), ['imperium.json', 'dist/client.js'])).toEqual([])
  })

  test('kind rules: themes never carry code, plugins need a server for routes and jobs', () => {
    expect(problems({ ...manifest({ kind: 'theme' }), server: 'server.js' })).toContain('server')
    expect(problems({ ...manifest({ kind: 'theme' }), client: 'client.js' })).toContain('client')
    expect(problems({ ...manifest({ kind: 'theme' }), permissions: ['storage'] })).toContain('permissions')
    expect(problems(manifest({ permissions: ['routes'] }))).toContain('permissions')
    expect(problems(manifest({ permissions: ['network'] }))).toContain('network')
    expect(problems(manifest({ network: ['api.example.net'] }))).toContain('network')
    expect(problems(manifest({ permissions: ['network'], network: ['http://x'] }))).toContain('network.0')
    expect(problems(manifest({ kind: 'theme', tokens: { light: { accent: 'url(x)' } } }))).toContain('tokens.light.accent')
    expect(problems(manifest({ kind: 'theme', tokens: { light: { accent: 'red;}body{' } } }))).toContain('tokens.light.accent')
    expect(problems(manifest({ kind: 'theme', tweaks: { sidebar: 'sideways' } }))).toContain('tweaks.sidebar')
    expect(problems(manifest({ kind: 'theme', tweaks: { sidebar: 'floating', radius: 'round' }, tokens: { dark: { accent: '#5b8cff' } } }))).toEqual([])
  })

  test('settings schema', () => {
    expect(problems(manifest({ settings: [{ key: 'a', type: 'secret', label: 'A', default: 'x' }] }))).toContain('settings.0.default')
    expect(problems(manifest({ settings: [{ key: 'a', type: 'select', label: 'A' }] }))).toContain('settings.0.options')
    expect(problems(manifest({ settings: [{ key: 'a', type: 'number', label: 'A', min: 5, max: 1 }] }))).toContain('settings.0.min')
    expect(problems(manifest({ settings: [{ key: 'a', type: 'toggle', label: 'A', default: 'yes' }] }))).toContain('settings.0.default')
    expect(problems(manifest({ settings: [{ key: 'a', type: 'text', label: 'A' }, { key: 'a', type: 'text', label: 'B' }] }))).toContain('settings.1.key')
    expect(problems(manifest({ settings: [{ key: 'Bad Key', type: 'text', label: 'A' }] }))).toContain('settings.0.key')
    expect(problems(manifest({ settings: [{ key: 'mode', type: 'select', label: 'Mode', options: [{ value: 'a', label: 'A' }], default: 'a' }] }))).toEqual([])
  })

  test('semver ranges', () => {
    expect(satisfies('1.2.0', '>=1.0.0')).toBe(true)
    expect(satisfies('2.0.0', '^1.0.0')).toBe(false)
    expect(satisfies('1.4.9', '~1.4')).toBe(true)
    expect(satisfies('1.5.0', '~1.4')).toBe(false)
    expect(satisfies('3.1.0', '1.x || >=3')).toBe(true)
    expect(satisfies('0.3.0', '^0.2.0')).toBe(false)
  })

  test('schema names cannot collide between ids', () => {
    expect(schemaName('a.b-c')).not.toBe(schemaName('a.b.c'))
    expect(schemaName('acme.player-notes')).toBe('plugin_acme_player__notes')
  })
})

describe('zip safety', () => {
  const zipError = (bytes: Uint8Array) => {
    try {
      readZip(bytes)
      return null
    } catch (e) {
      if (e instanceof ZipError) return e.message
      throw e
    }
  }

  test('reads what the CLI writes', () => {
    const files = readZip(pkg(manifest(), { 'a/b.txt': 'hi' }))
    expect([...files.keys()].sort()).toEqual(['a/b.txt', 'imperium.json'])
  })

  test('rejects path traversal, absolute paths and backslashes', () => {
    expect(zipError(rawZip([{ name: '../evil.js', data: 'x' }]))).toContain('not a safe path')
    expect(zipError(rawZip([{ name: 'a/../../evil.js', data: 'x' }]))).toContain('not a safe path')
    expect(zipError(rawZip([{ name: '/etc/cron.d/x', data: 'x' }]))).toContain('not a safe path')
    expect(zipError(rawZip([{ name: '..\\evil.js', data: 'x' }]))).toContain('not a safe path')
    expect(zipError(rawZip([{ name: 'C:/evil.js', data: 'x' }]))).toContain('not a safe path')
  })

  test('rejects symlinks and special files', () => {
    expect(zipError(rawZip([{ name: 'link', data: '/etc/passwd', mode: 0o120777 }]))).toContain('link or special file')
    expect(zipError(rawZip([{ name: 'fifo', data: '', mode: 0o010644 }]))).toContain('link or special file')
  })

  test('rejects zip bombs and lying sizes', () => {
    const zeros = new Uint8Array(20 * 1024 * 1024)
    expect(zipError(rawZip([{ name: 'bomb.bin', data: zeros, deflate: true }]))).toMatch(/file limit|zip bomb/)
    const small = new Uint8Array(4 * 1024 * 1024)
    expect(zipError(rawZip([{ name: 'bomb.bin', data: small, deflate: true }]))).toContain('zip bomb')
    const text = new TextEncoder().encode('a'.repeat(5000))
    expect(zipError(rawZip([{ name: 'liar.txt', data: text, deflate: true, claim: 100 }]))).toContain('does not unpack to the size it claims')
  })

  test('rejects duplicates, too many files and junk', () => {
    expect(zipError(rawZip([{ name: 'a.txt', data: '1' }, { name: 'A.txt', data: '2' }]))).toContain('twice')
    expect(zipError(rawZip(Array.from({ length: 1001 }, (_, i) => ({ name: `f${i}`, data: '' }))))).toContain('more than 1000 files')
    expect(zipError(new Uint8Array(100))).toContain('not a zip')
    expect(zipError(rawZip([{ name: 'a', data: '1' }, { name: 'a/b', data: '2' }]))).toContain('inside a file')
  })

  test('the install route refuses malicious packages without writing anything', async () => {
    const a = await boss()
    const before = existsSync(pluginRoot()) ? readdirSync(pluginRoot()).length : 0
    const evil = rawZip([
      { name: 'imperium.json', data: JSON.stringify(manifest()) },
      { name: '../../../escape.txt', data: 'pwned' },
    ])
    const r = await upload(a.cookie, evil)
    expect(r.status).toBe(422)
    expect(r.data.error.code).toBe('invalid_package')
    const link = await upload(a.cookie, rawZip([{ name: 'imperium.json', data: JSON.stringify(manifest()) }, { name: 'x', data: '/etc/shadow', mode: 0o120777 }]))
    expect(link.status).toBe(422)
    const bomb = await upload(a.cookie, rawZip([{ name: 'imperium.json', data: JSON.stringify(manifest()) }, { name: 'z', data: new Uint8Array(8 * 1024 * 1024), deflate: true }]))
    expect(bomb.status).toBe(422)
    expect(existsSync(join(pluginRoot(), '..', 'escape.txt'))).toBe(false)
    expect(existsSync(pluginRoot()) ? readdirSync(pluginRoot()).filter((f) => !f.startsWith('.tmp')).length : 0).toBe(before)
    expect((await sql`select count(*)::int as n from plugins`)[0].n).toBe(0)
  })
})

describe('theme css', () => {
  const files = new Set(['theme.css', 'fonts/a.woff2', 'img/bg.png', 'server.js'])
  const clean = (css: string) => sanitizeCss(css, 'theme.css', files)
  const err = (css: string) => {
    try {
      clean(css)
      return null
    } catch (e) {
      if (e instanceof CssError) return e.message
      throw e
    }
  }

  test('wraps clean css in a cascade layer and keeps package urls', () => {
    const out = clean("@font-face { font-family: A; src: url('fonts/a.woff2') } body { background: url(img/bg.png) }")
    expect(out.startsWith('@layer imperium-theme {')).toBe(true)
    expect(out).toContain("url('fonts/a.woff2')")
  })

  test('refuses remote imports, outside urls and tricks', () => {
    expect(err("@import url('https://evil.example/x.css');")).toContain('@import')
    expect(err('@\\69mport "x.css";')).toContain('@import')
    expect(err('body { background: url(https://evil.example/t.png) }')).toContain('must point at a file')
    expect(err('body { background: url(//evil.example/t.png) }')).toContain('must point at a file')
    expect(err('body { background: url(data:image/png;base64,AAAA) }')).toContain('must point at a file')
    expect(err('body { background: url(../../etc/passwd.png) }')).toContain('not in the package')
    expect(err('body { background: url(missing.png) }')).toContain('not in the package')
    expect(err('body { background: url(server.js) }')).toContain('font or an image')
    expect(err('body { background: \\75rl(https://evil.example) }')).toContain('without escapes')
    expect(err('body { background: image-set("https://evil.example/x.png" 1x) }')).toContain('url()')
    expect(err('body { width: expression(alert(1)) }')).toContain('expression')
    expect(err('} body { color: red }')).toContain('unbalanced')
    expect(err('body { color: red } </style><script>')).toContain('HTML')
    expect(err('/* open')).toContain('never ends')
  })
})
