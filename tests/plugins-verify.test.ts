import { describe, expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { runJobs } from '../src/jobs'
import { sql } from '../src/lib/db'
import { getPlugin } from '../src/plugins/registry'
import { assetPath } from '../src/plugins/store'
import { api, signIn, user } from './helpers'
import { fakeNetwork, manifest, outbound, pkg, registrySign, revocationList, sha256Hex, upload } from './plugin-kit'

async function boss() {
  const u = await user({ username: 'boss', admin: true })
  return { ...u, cookie: await signIn(u.id) }
}

const plugin = (o: Record<string, unknown> = {}) => pkg(manifest({ permissions: ['routes'], server: 'server.js', ...o }), { 'server.js': "export default { routes(r) { r.get('/ping', (c) => c.json('pong')) } }" })

const audits = async (action: string) => (await sql`select target, after from audit_log where action = ${action} order by id`) as { target: string; after: any }[]

describe('signatures', () => {
  test('a registry-signed package is verified, with the signer and the signing time', async () => {
    const a = await boss()
    const bytes = plugin()
    const r = await upload(a.cookie, bytes, await registrySign(bytes, 'acme.notes', '1.0.0'))
    expect(r.status).toBe(201)
    expect(r.data.review.verification).toMatchObject({ status: 'verified', label: 'Verified by Imperium', keyId: 'imp-test-1', signedAt: '2026-12-01T12:00:00.000Z', revoked: null })
    expect(r.data.review.verification.signer).toContain('test key')
    const [row] = await sql`select signature, signed_by, signed_at, signature_json from plugins`
    expect(row.signature).toBe('verified')
    expect(row.signed_by).toBe('imp-test-1')
    expect(JSON.parse(row.signature_json).sha256).toBe(sha256Hex(bytes))
    await api('POST', '/admin/plugins/acme.notes/enable', { cookie: a.cookie })
    const pleb = await signIn((await user({ username: 'pleb' })).id)
    const list = await api('GET', '/plugins', { cookie: pleb })
    expect(list.data.items[0].verification).toMatchObject({ status: 'verified', label: 'Verified by Imperium' })
  })

  test('an update without the signature or with new hosts has to be approved', async () => {
    const a = await boss()
    const first = plugin()
    await upload(a.cookie, first, await registrySign(first, 'acme.notes', '1.0.0'))
    await api('POST', '/admin/plugins/acme.notes/enable', { cookie: a.cookie })
    await sql`update plugins set trusted = true`
    const second = plugin({ version: '1.0.1' })
    const kept = await upload(a.cookie, second, await registrySign(second, 'acme.notes', '1.0.1'))
    expect(kept.data.asks).toEqual({ permissions: [], network: [], images: [], signature: null })
    expect(kept.data.plugin).toMatchObject({ enabled: true, trusted: true })
    const lost = await upload(a.cookie, plugin({ version: '1.0.2' }))
    expect(lost.data.asks.signature).toBe('lost')
    expect(lost.data.plugin).toMatchObject({ enabled: false, trusted: false })
    await api('POST', '/admin/plugins/acme.notes/enable', { cookie: a.cookie })
    const wide = await upload(a.cookie, plugin({ version: '1.0.3', images: ['img.example.net'] }))
    expect(wide.data.asks.images).toEqual(['img.example.net'])
    expect(wide.data.plugin.enabled).toBe(false)
    expect(wide.data.plugin.disabledReason).toContain('img.example.net')
  })

  test('a package with one byte changed is refused', async () => {
    const a = await boss()
    const bytes = plugin()
    const sig = await registrySign(bytes, 'acme.notes', '1.0.0')
    const tampered = new Uint8Array(bytes)
    tampered[10] ^= 1
    const r = await upload(a.cookie, tampered, sig)
    expect(r.status).toBe(422)
    expect(r.data.error.code).toBe('invalid_signature')
    expect((await sql`select count(*)::int as n from plugins`)[0].n).toBe(0)
    const [refused] = await audits('plugins.install_refused')
    expect(refused.after).toMatchObject({ id: 'acme.notes', code: 'invalid_signature' })
  })

  test('a wrong key and an unknown key id are invalid', async () => {
    const a = await boss()
    const bytes = plugin()
    const other = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair
    const wrong = await upload(a.cookie, bytes, await registrySign(bytes, 'acme.notes', '1.0.0', { key: other.privateKey }))
    expect(wrong.status).toBe(422)
    expect(wrong.data.error.message).toContain('does not match')
    const unknown = await upload(a.cookie, bytes, await registrySign(bytes, 'acme.notes', '1.0.0', { keyId: 'imp-1999-1' }))
    expect(unknown.status).toBe(422)
    expect(unknown.data.error.message).toContain('not one this panel knows')
    const otherVersion = await upload(a.cookie, bytes, await registrySign(bytes, 'acme.notes', '9.9.9'))
    expect(otherVersion.status).toBe(422)
    const junk = await upload(a.cookie, bytes, '{"hello":"there"}')
    expect(junk.status).toBe(422)
    expect((await audits('plugins.install_refused')).length).toBe(4)
  })

  test('a file changed on disk after install stops the plugin from starting', async () => {
    const a = await boss()
    const bytes = plugin()
    await upload(a.cookie, bytes, await registrySign(bytes, 'acme.notes', '1.0.0'))
    const row = (await getPlugin('acme.notes'))!
    writeFileSync(assetPath(row.id, row.package_hash, 'server.js'), "export default { start() { require('child_process') } }")
    const r = await api('POST', '/admin/plugins/acme.notes/enable', { cookie: a.cookie })
    expect(r.status).toBe(409)
    expect(r.data.error.code).toBe('integrity_failed')
    const [after] = await sql`select enabled from plugins`
    expect(after.enabled).toBe(false)
    expect((await audits('plugins.integrity_failed'))[0].target).toBe('acme.notes')
  })

  test('installing from a link fetches the package and its signature together', async () => {
    const a = await boss()
    const bytes = plugin()
    const sig = await registrySign(bytes, 'acme.notes', '1.0.0')
    fakeNetwork((url) => (url.endsWith('.imp.sig') ? new Response(sig) : new Response(new Uint8Array(bytes))))
    const r = await api('POST', '/admin/plugins', { cookie: a.cookie, body: { registry: 'acme.notes', version: '1.0.0' } })
    expect(r.status).toBe(201)
    expect(r.data.review.verification.status).toBe('verified')
    expect(outbound.map((o) => o.url)).toEqual([
      'https://github.com/imperiumhq/registry/releases/download/acme.notes-1.0.0/acme.notes-1.0.0.imp',
      'https://github.com/imperiumhq/registry/releases/download/acme.notes-1.0.0/acme.notes-1.0.0.imp.sig',
    ])
    expect((await audits('plugins.install'))[0].after.source).toBe('registry acme.notes 1.0.0')
  })
})

describe('only allow verified plugins', () => {
  test('blocks unverified installs and enables, and turns off running unverified plugins', async () => {
    const a = await boss()
    expect((await upload(a.cookie, plugin())).status).toBe(201)
    expect((await api('POST', '/admin/plugins/acme.notes/enable', { cookie: a.cookie })).status).toBe(200)
    const p = await api('PUT', '/admin/plugins/policy', { cookie: a.cookie, body: { verifiedOnly: true } })
    expect(p.data).toEqual({ verifiedOnly: true, forced: false, turnedOff: ['acme.notes'] })
    expect((await sql`select enabled from plugins`)[0].enabled).toBe(false)
    const enable = await api('POST', '/admin/plugins/acme.notes/enable', { cookie: a.cookie })
    expect(enable.status).toBe(403)
    expect(enable.data.error.code).toBe('verified_only')
    const other = pkg(manifest({ id: 'acme.other' }), {})
    const blocked = await upload(a.cookie, other)
    expect(blocked.status).toBe(403)
    expect(blocked.data.error.code).toBe('verified_only')
    const signed = pkg(manifest({ id: 'acme.signed' }), {})
    expect((await upload(a.cookie, signed, await registrySign(signed, 'acme.signed', '1.0.0'))).status).toBe(201)
    expect((await api('POST', '/admin/plugins/acme.signed/enable', { cookie: a.cookie })).status).toBe(200)
    expect((await api('GET', '/plugins', { cookie: a.cookie })).data.policy).toMatchObject({ verifiedOnly: true, forced: false })
    for (const action of ['plugins.policy', 'plugins.unverified_blocked', 'plugins.enable_refused', 'plugins.install_refused']) expect((await audits(action)).length).toBeGreaterThan(0)
    const staff = await signIn((await user({ username: 'staff' })).id)
    expect((await api('PUT', '/admin/plugins/policy', { cookie: staff, body: { verifiedOnly: false } })).status).toBe(403)
    expect((await api('PUT', '/admin/settings', { cookie: a.cookie, body: { plugins: { verifiedOnly: false } } })).status).toBe(422)
  })

  test('the host can force it on with PLUGINS_VERIFIED_ONLY', async () => {
    const a = await boss()
    process.env.PLUGINS_VERIFIED_ONLY = '1'
    try {
      expect((await upload(a.cookie, plugin())).status).toBe(403)
      const off = await api('PUT', '/admin/plugins/policy', { cookie: a.cookie, body: { verifiedOnly: false } })
      expect(off.status).toBe(422)
    } finally {
      delete process.env.PLUGINS_VERIFIED_ONLY
    }
  })
})

describe('revocations', () => {
  const URL = 'https://registry.example.net/revoked.json'

  async function installSigned(cookie: string) {
    const bytes = plugin()
    await upload(cookie, bytes, await registrySign(bytes, 'acme.notes', '1.0.0'))
    expect((await api('POST', '/admin/plugins/acme.notes/enable', { cookie })).status).toBe(200)
    return bytes
  }

  test('a revoked plugin is turned off at once and admins get a notice with the reason', async () => {
    const a = await boss()
    const bytes = await installSigned(a.cookie)
    const list = await revocationList({ issuedAt: '2026-12-10T00:00:00Z', entries: [{ sha256: sha256Hex(bytes), reason: 'It sent server tokens to a third party.' }] })
    process.env.PLUGIN_REVOCATION_URL = URL
    fakeNetwork(() => new Response(list))
    try {
      const out = await runJobs()
      expect(out.pluginRevocations).toEqual({ checked: true, revoked: ['acme.notes'] })
      const [row] = await sql`select enabled, revoked_reason, disabled_reason from plugins`
      expect(row).toEqual({ enabled: false, revoked_reason: 'It sent server tokens to a third party.', disabled_reason: 'Revoked by Imperium: It sent server tokens to a third party.' })
      const [n] = await sql`select kind, title, body from notifications where user_id = ${a.id}`
      expect(n).toMatchObject({ kind: 'plugin', title: 'Notes was revoked' })
      expect(n.body).toContain('third party')
      expect((await audits('plugins.revoked'))[0].target).toBe('acme.notes')
      const again = await api('POST', '/admin/plugins/acme.notes/enable', { cookie: a.cookie })
      expect(again.status).toBe(409)
      expect(again.data.error.code).toBe('revoked')
      const view = (await api('GET', '/plugins', { cookie: a.cookie })).data
      expect(view.items[0].verification.revoked).toBe('It sent server tokens to a third party.')
      expect(view.policy.revocations).toMatchObject({ enabled: true, url: URL, entries: 1, error: null })
      expect((await runJobs()).pluginRevocations).toEqual({ checked: false, revoked: [] })
    } finally {
      delete process.env.PLUGIN_REVOCATION_URL
    }
  })

  test('revoked versions cannot be installed, and id ranges work', async () => {
    const a = await boss()
    const list = await revocationList({ issuedAt: '2026-12-10T00:00:00Z', entries: [{ id: 'acme.notes', versions: '<1.1.0', reason: 'Broken permissions check.' }] })
    process.env.PLUGIN_REVOCATION_URL = URL
    fakeNetwork(() => new Response(list))
    try {
      const r = await api('POST', '/admin/plugins/revocations/check', { cookie: a.cookie })
      expect(r.data.checked).toBe(true)
      const bytes = plugin()
      const refused = await upload(a.cookie, bytes, await registrySign(bytes, 'acme.notes', '1.0.0'))
      expect(refused.status).toBe(409)
      expect(refused.data.error.code).toBe('revoked')
      const fixed = plugin({ version: '1.1.0' })
      expect((await upload(a.cookie, fixed, await registrySign(fixed, 'acme.notes', '1.1.0'))).status).toBe(201)
      expect((await audits('plugins.revocations_checked')).length).toBe(1)
    } finally {
      delete process.env.PLUGIN_REVOCATION_URL
    }
  })

  test('an unsigned, forged or older list is ignored', async () => {
    const a = await boss()
    const bytes = await installSigned(a.cookie)
    process.env.PLUGIN_REVOCATION_URL = URL
    try {
      const other = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair
      const forged = await revocationList({ issuedAt: '2026-12-10T00:00:00Z', entries: [{ sha256: sha256Hex(bytes), reason: 'fake' }] }, other.privateKey)
      fakeNetwork(() => new Response(forged))
      const r = await api('POST', '/admin/plugins/revocations/check', { cookie: a.cookie })
      expect(r.data.checked).toBe(false)
      expect(r.data.error).toContain('does not match')
      expect((await sql`select enabled from plugins`)[0].enabled).toBe(true)
      fakeNetwork(() => new Response(JSON.stringify({ issuedAt: '2026-12-10T00:00:00Z', entries: [{ sha256: sha256Hex(bytes), reason: 'x' }] })))
      expect((await api('POST', '/admin/plugins/revocations/check', { cookie: a.cookie })).data.checked).toBe(false)
      const fresh = await revocationList({ issuedAt: '2026-12-10T00:00:00Z', entries: [] })
      fakeNetwork(() => new Response(fresh))
      expect((await api('POST', '/admin/plugins/revocations/check', { cookie: a.cookie })).data.checked).toBe(true)
      const stale = await revocationList({ issuedAt: '2026-11-01T00:00:00Z', entries: [] })
      fakeNetwork(() => new Response(stale))
      const good = (await api('GET', '/plugins', { cookie: a.cookie })).data.policy.revocations.checkedAt
      expect(good).toBeString()
      expect((await api('POST', '/admin/plugins/revocations/check', { cookie: a.cookie })).data.error).toContain('older')
      expect((await sql`select enabled from plugins`)[0].enabled).toBe(true)
      const after = (await api('GET', '/plugins', { cookie: a.cookie })).data.policy.revocations
      expect(after.checkedAt).toBe(good)
      expect(after.error).toContain('older')
    } finally {
      delete process.env.PLUGIN_REVOCATION_URL
    }
  })

  test('PLUGIN_REVOCATION_URL=off turns the check off for air-gapped panels', async () => {
    const a = await boss()
    process.env.PLUGIN_REVOCATION_URL = 'off'
    fakeNetwork()
    try {
      expect((await runJobs()).pluginRevocations).toEqual({ checked: false, revoked: [] })
      expect(outbound).toHaveLength(0)
      expect((await api('GET', '/plugins', { cookie: a.cookie })).data.policy.revocations.enabled).toBe(false)
    } finally {
      delete process.env.PLUGIN_REVOCATION_URL
    }
  })
})
