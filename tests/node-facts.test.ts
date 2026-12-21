import { expect, test } from 'bun:test'
import { crashInput, crashText } from '../src/lib/crashes'
import { hostFacts, installEnd } from '../src/lib/node-sync'
import { rightsOf, splitName } from '../src/lib/sftp'
import { forgetCounters, traffic } from '../src/lib/usage'

test('an install only counts as done when the node says so', () => {
  const s = (install: string | null, state = 'offline', install_error: string | null = null) => ({ state, install, install_error })
  expect(installEnd(s('done'), true, 1)).toEqual({ ok: true, error: null })
  expect(installEnd(s('running', 'installing'), true, 100)).toBeNull()
  expect(installEnd(s('failed', 'offline', 'exit 1'), true, 1)).toEqual({ ok: false, error: 'exit 1' })
  expect(installEnd(s('interrupted'), true, 1)).toEqual({ ok: false, error: 'The install was cut off when the node restarted.' })
  expect(installEnd(s('unknown'), true, 1)).toBeNull()
  expect(installEnd(s(null), true, 1)).toBeNull()
  expect(installEnd(s(null), true, 11)).toMatchObject({ ok: false })
  expect(installEnd(undefined, true, 1)).toBeNull()
  expect(installEnd(undefined, false, 11)).toMatchObject({ ok: false })
  expect(installEnd(s(null), false, 1)).toEqual({ ok: true, error: null })
  expect(installEnd(s(null, 'offline', 'exit 1'), false, 1)).toEqual({ ok: false, error: 'exit 1' })
})

test('host facts keep what fits and drop the rest', () => {
  expect(hostFacts(undefined)).toBeNull()
  expect(hostFacts({ os: 'Ubuntu 24.04', kernel: 7, cpu: { model: 'EPYC', threads: 48, used_pct: 12.5 }, load: [1, 'x', 2, 3], memory: { total_mb: 1000, used_mb: 10 }, disk: 'full' })).toMatchObject({
    os: 'Ubuntu 24.04',
    kernel: null,
    cpu: { model: 'EPYC', threads: 48, usedPct: 12.5 },
    load: [1, 2],
    memory: { totalMiB: 1000, usedMiB: 10 },
    disk: null,
  })
})

test('traffic is what was added since the last look, and unknown the first time', () => {
  forgetCounters()
  const at = 1_000_000
  expect(traffic('1', { at, rx: 500, tx: 50, up: 10 })).toEqual({ rx: null, tx: null })
  expect(traffic('1', { at: at + 60_000, rx: 800, tx: 60, up: 60_010 })).toEqual({ rx: 300, tx: 10 })
  expect(traffic('1', { at: at + 120_000, rx: 40, tx: 4, up: 100 })).toEqual({ rx: 40, tx: 4 })
  expect(traffic('1', { at: at + 3_600_000, rx: 90, tx: 9, up: 3_000_000 })).toEqual({ rx: null, tx: null })
})

test('crash notices say if the server comes back', () => {
  const c = crashInput({ at: 1766330000, exit_code: 137, oom_killed: true, reason: 'Out of memory.', console: ['a', 5], restarting: false })
  expect(c).toMatchObject({ file: '1766330000', exitCode: 137, oomKilled: true, console: ['a'], restarting: false })
  expect(crashText(c, [], '')).toBe('Out of memory. It stays off until someone starts it.')
  expect(crashText({ ...c, restarting: true }, [{ title: 'The server ran out of memory' }], '')).toBe('The server ran out of memory. It is starting again.')
  expect(crashText({ ...c, restarting: null, reason: '' }, [], 'java.lang.Error\n\tat x')).toBe('java.lang.Error')
})

test('sftp rights follow the permissions', () => {
  const p = { user_id: '1', admin: false, suspended_at: null, owner_id: '2', status: null, permissions: ['files.sftp', 'files.read', 'files.read-content'] }
  expect(rightsOf(p)).toMatchObject({ read: true, write: false, delete: false })
  expect(rightsOf({ ...p, permissions: ['files.read', 'files.write'] })).toBeNull()
  expect(rightsOf({ ...p, permissions: null })).toBeNull()
  expect(rightsOf({ ...p, permissions: null, owner_id: '1' })).toMatchObject({ read: true, write: true, delete: true })
  expect(rightsOf({ ...p, admin: true, suspended_at: new Date() })).toBeNull()
  expect(splitName('mod.helper.smp00001')).toEqual({ name: 'mod.helper', short: 'smp00001' })
  for (const bad of ['', 'x', '.x', 'x.', 5]) expect(splitName(bad)).toBeNull()
})
