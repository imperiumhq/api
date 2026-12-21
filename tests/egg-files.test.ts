import { describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { baseOf, changedParts, changes, fileName, merge, parseEgg, plain, readEgg, toEgg } from '../src/lib/egg-files'
import { gameFor } from '../src/lib/games'
import { renamesIn, type TemplateInput } from '../src/lib/eggs'

const dir = join(import.meta.dir, 'fixtures/eggs')
const file = (name: string) => Bun.file(join(dir, name)).text()
const names = ['folia.ptdl.json', 'folia.plcn.json', 'bungeecord.ptdl.json', 'openttd.ptdl.json', 'nightingale.plcn.json', 'mordhau-wine.ptdl.json', 'muse.plcn.yaml']

const comparable = (t: TemplateInput) => ({ ...t, source: null, variables: t.variables.map((v) => ({ ...v, rules: v.rules || 'nullable|string' })) })

describe('public eggs', () => {
  for (const name of names) {
    test(`${name} survives an export and a second import`, async () => {
      const first = readEgg(await file(name)).template
      const again = readEgg(JSON.stringify(toEgg(first))).template
      expect(comparable(again)).toEqual(comparable(first))
      expect(toEgg(again, new Date(0))).toEqual(toEgg(first, new Date(0)))
    })

    test(`the export of ${name} is what Pterodactyl accepts`, async () => {
      const egg = toEgg(readEgg(await file(name)).template)
      expect(egg.meta.version).toBe('PTDL_v2')
      expect(egg.author).toMatch(/^[^\s@]+@[^\s@]+\.[^\s@]+$/)
      expect(Object.keys(egg.docker_images).length).toBeGreaterThan(0)
      for (const k of ['files', 'startup', 'logs'] as const) expect(typeof JSON.parse(egg.config[k])).toBe('object')
      expect(egg.config.stop.length).toBeGreaterThan(0)
      for (const v of egg.variables) {
        expect(v.rules).not.toBe('')
        expect(v.env_variable).toMatch(/^\w{1,191}$/)
        expect(typeof v.default_value).toBe('string')
      }
    })
  }

  test('Pelican and Pterodactyl files of the same egg use the same placeholders', async () => {
    const a = readEgg(await file('folia.ptdl.json')).template
    const b = readEgg(await file('folia.plcn.json')).template
    expect(b.configFiles).toEqual(a.configFiles)
    expect(b.startup).toBe(a.startup)
    expect(b.variables.map((v) => v.env)).toEqual(['MINECRAFT_VERSION', 'SERVER_JARFILE', 'DL_PATH', 'BUILD_NUMBER', 'USER_AGENT', 'PROJECT'])
    expect(b.variables.find((v) => v.env === 'SERVER_JARFILE')!.rules).toBe('required|regex:/^([\\w\\d._-]+)(\\.jar)$/')
  })

  test('nested find rules stay nested', async () => {
    const t = readEgg(await file('bungeecord.ptdl.json')).template
    expect(JSON.stringify(t.configFiles)).toContain('regex:')
    expect(Object.values(t.configFiles).some((f) => Object.values((f as { find: Record<string, unknown> }).find).some((v) => typeof v === 'object'))).toBe(true)
  })

  test('variables in lower case are kept', async () => {
    expect(readEgg(await file('openttd.ptdl.json')).template.variables.map((v) => v.env)).toContain('srv_name')
  })

  test('a variable that is listed twice is read once, with a note', async () => {
    const r = readEgg(await file('mordhau-wine.ptdl.json'))
    expect(r.template.variables.filter((v) => v.env === 'WINDOWS_INSTALL').length).toBe(1)
    expect(r.notes[0]).toContain('WINDOWS_INSTALL')
  })

  test('the first of several start commands is used, with a note', async () => {
    const r = readEgg(await file('nightingale.plcn.json'))
    expect(r.template.startup).not.toBe('')
    expect(r.notes.join(' ')).toContain('2 start commands')
  })
})

const small = { meta: { version: 'PTDL_v2' }, name: 'Small', author: 'Sam', startup: './run', docker_images: { A: 'a:1' }, config: { stop: 'stop' } }

describe('reading', () => {
  test('PTDL_v1 with one image', () => {
    const t = readEgg({ meta: { version: 'PTDL_v1' }, name: 'TShock', image: 'x:1', startup: './T', config: { stop: '^C', startup: { done: ['Up'] }, files: '', logs: '' }, variables: [{ name: 'On', env_variable: 'ON', default_value: true, rules: ['required', 'boolean'] }] }).template
    expect(t.images).toEqual([{ label: 'x:1', image: 'x:1' }])
    expect(t.game).toBe('terraria')
    expect(t.variables[0]).toMatchObject({ defaultValue: '1', rules: 'required|boolean', userViewable: true })
  })

  test('embedded pictures are thrown away', () => {
    const r = readEgg({ ...small, icon: `data:image/png;base64,${'A'.repeat(500_000)}` })
    expect('icon' in r.egg).toBe(false)
    expect('icon' in (r.template.source as object)).toBe(false)
  })

  test('things that are not eggs are refused with a reason', () => {
    expect(() => readEgg('{"name": ')).toThrow('not complete JSON')
    expect(() => readEgg('<!doctype html><p>hi')).toThrow('web page')
    expect(() => readEgg('')).toThrow('empty')
    expect(() => readEgg('- 1\n- 2')).toThrow('not an egg')
    expect(() => readEgg({ ...small, meta: { version: 'PTDL_v9' } })).toThrow('PTDL_v9')
    expect(() => readEgg({ ...small, variables: [{ name: 'x', env_variable: 'BAD NAME' }] })).toThrow('BAD NAME')
  })

  test('huge, deep and self-repeating files are refused', () => {
    expect(() => parseEgg('x'.repeat(3 * 1024 * 1024))).toThrow('limit')
    expect(() => readEgg(`{"meta":{"version":"PTDL_v2"},"a":${'['.repeat(2000)}${']'.repeat(2000)}}`)).toThrow('nested too deeply')
    expect(() => readEgg('- '.repeat(200_000))).toThrow()
    let bomb = 'a0: &a0 [x, x, x, x, x, x, x, x, x, x]\n'
    for (let i = 1; i < 9; i++) bomb += `a${i}: &a${i} [${Array(10).fill(`*a${i - 1}`).join(', ')}]\n`
    expect(() => readEgg(bomb)).toThrow()
    expect(() => plain(Array(50_000).fill(1))).toThrow('too big')
  })

  test('a prototype key does nothing', () => {
    const v = plain(JSON.parse('{"__proto__": {"admin": true}, "a": 1}')) as Record<string, unknown>
    expect(v.admin).toBeUndefined()
    expect(Object.keys(v)).toEqual(['a'])
  })

  test('settings that could not be read are named', () => {
    const r = readEgg({ ...small, config: { stop: 'stop', files: '{broken', startup: '{"done": "Up"}', logs: '[]' } })
    expect(r.notes.join(' ')).toContain('config file rules')
    expect(r.notes.join(' ')).not.toContain('log settings')
  })

  test('defaults that break their own rules are named', () => {
    expect(readEgg({ ...small, variables: [{ name: 'Agent', env_variable: 'AGENT', default_value: '', rules: 'required' }] }).notes.join(' ')).toContain('Agent')
  })

  test('game, software, author and container user come back from our own export', () => {
    const t = { ...readEgg(small, { game: 'my-game', software: 'mine' }).template, runAs: '1000:1000' }
    expect(readEgg(JSON.stringify(toEgg(t))).template).toMatchObject({ game: 'my-game', software: 'mine', author: 'Sam', runAs: '1000:1000' })
  })

  test('file names are safe', () => expect(fileName({ name: '../Évil "x"\r\n' })).toBe('egg-vil-x.json'))
})

describe('games', () => {
  test('eggs land in the game they are for', () => {
    const want: Record<string, string> = { 'ARK: Survival Ascended': 'asa', 'Ark: Survival Evolved': 'ark', PixARK: 'pixark', 'Counter-Strike 2': 'cs2', 'Vanilla Bedrock ARM64': 'bedrock', Paper: 'minecraft', 'TeamSpeak 6': 'teamspeak', 'Mumble Server': 'mumble', 'Rust generic': 'code', 'Rust Autowipe': 'rust', RedM: 'redm', tModloader: 'terraria', 'Mount & Blade II: Bannerlord': 'mount-blade-ii-bannerlord', 'Dedicated Server': 'dedicated-server' }
    for (const [name, game] of Object.entries(want)) expect(gameFor(name), name).toBe(game)
  })
})

describe('updates', () => {
  const egg = (over: object = {}) => ({ ...small, variables: ['A', 'B', 'C'].map((n) => ({ name: n, env_variable: n, default_value: '1', rules: 'required' })), ...over })
  const base = readEgg(egg()).template
  const next = readEgg(egg({ startup: './run --new', config: { stop: 'quit' }, variables: ['A', 'B', 'D'].map((n) => ({ name: n, env_variable: n, default_value: n === 'A' ? '2' : '1', rules: 'required' })) })).template

  test('the same template has no changes, whatever the order of keys', () => {
    const a = { ...base, configFiles: { x: { parser: 'yaml', find: { a: '1', b: '2' } } } }
    const b = { ...base, configFiles: { x: { find: { b: '2', a: '1' }, parser: 'yaml' } } }
    expect(changes(a, b)).toEqual([])
  })

  test('changes name each part with the text before and after', () => {
    expect(changedParts(base, next)).toEqual(['startup', 'stop', 'variables'])
    expect(changes(base, next)[0]).toEqual({ part: 'startup', before: './run', after: './run --new' })
  })

  test('an update keeps the parts an admin asked to keep', () => {
    const mine = { ...base, name: 'Renamed', stop: 'end', variables: base.variables.map((v) => (v.env === 'B' ? { ...v, defaultValue: 'mine' } : v)) }
    const out = merge(mine, next, ['stop', 'variables'], base)
    expect(out.name).toBe('Renamed')
    expect(out.stop).toBe('end')
    expect(out.startup).toBe('./run --new')
    expect(out.variables.map((v) => [v.env, v.defaultValue])).toEqual([['A', '2'], ['B', 'mine'], ['D', '1']])
  })

  test('without keeping, the update wins', () => {
    const out = merge({ ...base, stop: 'end' }, next, [], base)
    expect(out.stop).toBe('quit')
    expect(changes(out, next)).toEqual([])
  })

  test('what an admin added or removed stays that way', () => {
    const added = { ...base.variables[0]!, env: 'MINE' }
    const mine = { ...base, variables: [...base.variables.filter((v) => v.env !== 'A'), added] }
    expect(merge(mine, next, ['variables'], base).variables.map((v) => v.env)).toEqual(['B', 'D', 'MINE'])
  })

  test('the stored file is the base, and something else is not', () => {
    expect(changes(baseOf(base.source, base)!, base)).toEqual([])
    expect(baseOf(null, base)).toBeNull()
    expect(baseOf({ meta: { version: 'x' } }, base)).toBeNull()
  })

  test('renames are found by the old name', () => {
    const vars = base.variables.map((v) => ({ ...v }))
    vars[0]!.env = 'Z'
    expect(renamesIn([{ was: 'A' }, { was: 'B' }, {}], vars)).toEqual([['A', 'Z']])
  })
})
