import { expect, test } from 'bun:test'
import { asksOf } from '../src/plugins/install'
import type { Manifest } from '../src/plugins/sdk/manifest'

const plugin = (o: object = {}) => ({ kind: 'plugin', permissions: ['network'], network: ['api.example.net'], ...o }) as unknown as Manifest
const signed = (source = 'github.com/acme/notes', keyId = 'a') => ({ signature: 'verified', keyId, json: JSON.stringify({ source }) })
const none = { signature: 'unverified', keyId: null, json: null }
const nothing = { permissions: [], network: [], images: [], signature: null }
const before = { manifest: plugin(), granted: ['network'], signed: signed() }

test('an update that changes nothing asks for nothing', () => {
  expect(asksOf(before, { manifest: plugin(), signed: signed() })).toEqual(nothing)
  expect(asksOf({ ...before, signed: none }, { manifest: plugin(), signed: none })).toEqual(nothing)
  expect(asksOf({ ...before, signed: none }, { manifest: plugin(), signed: signed() })).toEqual(nothing)
  expect(asksOf(before, { manifest: plugin({ network: [], permissions: [] }), signed: signed() })).toEqual(nothing)
})

test('new hosts and permissions are named', () => {
  expect(asksOf(before, { manifest: plugin({ permissions: ['network', 'storage'], network: ['api.example.net', '*.example.org'], images: ['img.example.net'] }), signed: signed() })).toEqual({ permissions: ['storage'], network: ['*.example.org'], images: ['img.example.net'], signature: null })
})

test('a lost signature and another signer are named', () => {
  expect(asksOf(before, { manifest: plugin(), signed: none }).signature).toBe('lost')
  expect(asksOf(before, { manifest: plugin(), signed: signed('github.com/other/notes') }).signature).toBe('changed')
  expect(asksOf(before, { manifest: plugin(), signed: signed(undefined, 'b') }).signature).toBe('changed')
})
