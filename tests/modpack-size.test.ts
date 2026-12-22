import { expect, test } from 'bun:test'
import { deflateRawSync } from 'node:zlib'
import { index } from '../src/lib/sources/mrpack'

function zip(content: Uint8Array, stated = content.length) {
  const name = Buffer.from('modrinth.index.json')
  const data = deflateRawSync(content)
  const local = Buffer.alloc(30)
  local.writeUInt32LE(0x04034b50, 0)
  local.writeUInt16LE(name.length, 26)
  const entry = Buffer.alloc(46)
  entry.writeUInt32LE(0x02014b50, 0)
  entry.writeUInt16LE(8, 10)
  entry.writeUInt32LE(data.length, 20)
  entry.writeUInt32LE(stated, 24)
  entry.writeUInt16LE(name.length, 28)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(1, 10)
  end.writeUInt32LE(30 + name.length + data.length, 16)
  return new Uint8Array(Buffer.concat([local, name, data, entry, name, end]))
}

test('a normal list of files is read', () => {
  expect(index(zip(Buffer.from(JSON.stringify({ files: [], dependencies: { minecraft: '1.21.4' } })))).index.dependencies.minecraft).toBe('1.21.4')
})

test('one that is too large is refused, whatever size it states', () => {
  const big = new Uint8Array(17 * 1024 * 1024)
  expect(() => index(zip(big))).toThrow('modpack')
  expect(() => index(zip(big, 100))).toThrow('modpack')
})
