import { expect, test } from 'bun:test'
import { fieldsOf } from '../src/lib/state-vars'
import { probeOf, queryPlan } from '../src/lib/query'

test('games are asked on the port their query answers on', () => {
  expect(queryPlan({ game: 'minecraft', software: 'paper' }, {}, [25565])).toEqual({ protocol: 'minecraft', port: 25565 })
  expect(queryPlan({ game: 'minecraft', software: 'pocketmine' }, {}, [19132])).toEqual({ protocol: 'bedrock', port: 19132 })
  expect(queryPlan({ game: 'fivem', software: 'txadmin' }, {}, [30120, 40120])).toEqual({ protocol: 'cfx', port: 30120 })
  expect(queryPlan({ game: 'rust', software: 'oxide' }, { QUERY_PORT: '28017' }, [28015, 28017])).toEqual({ protocol: 'source', port: 28017 })
  expect(queryPlan({ game: 'rust', software: 'oxide' }, {}, [28015])).toEqual({ protocol: 'source', port: 28015 })
  expect(queryPlan({ game: 'valheim', software: 'vanilla' }, {}, [2456, 2457])).toEqual({ protocol: 'source', port: 2457 })
})

test('a game that can not be asked has no plan instead of a guess', () => {
  expect(queryPlan({ game: 'valheim', software: 'vanilla' }, {}, [2456])).toBeNull()
  expect(queryPlan({ game: 'ark', software: 'vanilla' }, {}, [7777])).toBeNull()
  expect(queryPlan({ game: 'ark', software: 'vanilla' }, { QUERY_PORT: '27015' }, [7777, 27015])).toEqual({ protocol: 'source', port: 27015 })
  expect(queryPlan({ game: 'rust', software: 'oxide' }, { QUERY_PORT: '28017' }, [28015])).toBeNull()
  expect(queryPlan({ game: 'terraria', software: 'tshock' }, {}, [7777])).toBeNull()
  expect(queryPlan({ game: 'constructor', software: '' }, {}, [7777])).toBeNull()
  expect(queryPlan({ game: 'minecraft', software: 'paper' }, {}, [])).toBeNull()
  expect(probeOf({ game: 'terraria', software: 'tshock' })).toBe('tcp')
})

test('settings are read the way the panel saves them', () => {
  expect(fieldsOf({ steam: { branch: 'beta', autoUpdate: true } })).toEqual({ branch: 'beta', autoUpdate: true })
  expect(fieldsOf({ fivem: { txadmin: false, database: null } })).toEqual({ txadmin: false, database: null })
  expect(fieldsOf({ branch: 'beta' })).toEqual({ branch: 'beta' })
  expect(fieldsOf([1])).toEqual({})
})
