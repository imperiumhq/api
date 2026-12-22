import { expect, test } from 'bun:test'
import { saidOf } from '../src/routes/relay'

test('a message is read before anything is decided about it', () => {
  expect(saidOf('{"event":"set state","args":["start"]}')).toEqual({ power: 'start' })
  expect(saidOf('{"event":"set\\u0020state","args":["restart"]}')).toEqual({ power: 'restart' })
  expect(saidOf('{"event":"set state","args":["dance"]}')).toBeNull()
  expect(saidOf('{"event":"send command","args":["say hi\\u0000"]}')).toEqual({ command: 'say hi' })
  expect(saidOf(JSON.stringify({ event: 'send command', args: ['x'.repeat(5000)] }))).toEqual({ command: 'x'.repeat(2000) })
  for (const x of ['', 'set state', 'null', '[]', '{"event":"send command"}', '{"event":"send command","args":[1]}', '{"event":"send stats","args":[]}']) expect(saidOf(x)).toBeNull()
})
