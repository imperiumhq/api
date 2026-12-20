import { expect, test } from 'bun:test'
import { routes } from '../contract/routes'
import { api, signIn, user } from './helpers'

test('every route in the contract is served by the app', async () => {
  const u = await user({ username: 'boss', admin: true })
  const cookie = await signIn(u.id)
  for (const r of routes) {
    const path = r.path.replace(/:provider/g, 'oidc').replace(/:[a-z]+/g, '1')
    const res = await api(r.method, path, { cookie, body: r.method === 'GET' || r.method === 'DELETE' ? undefined : {} })
    expect(res.data?.error?.message === 'No such route.', `${r.method} ${r.path}`).toBe(false)
  }
})
