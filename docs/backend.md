# Backend conventions

- **Routes** live in `src/routes/<area>.ts`. Each exports one `Hono` router, mounted under `/api` in `src/app.ts`. Paths and permissions come from `contract/routes.ts`: every route there must exist, and use the permission it lists.
- **Auth:** `me(c)` returns the signed-in user or throws 401. `admin(c)` requires an admin. For anything under `/servers/:id`, call `access(c, 'perm.name')` from `src/lib/servers.ts` first. It finds the server by short id or uuid, hides servers you can't see (404, not 403), checks the permission and API key scopes, and blocks suspended servers.
- **Errors:** throw `ApiError` or the helpers `bad`, `notFound`, `forbidden` and `conflict` from `src/lib/http.ts`. The response is always `{ error: { code, message, field? } }`. Messages are plain sentences a person can act on.
- **Input:** read with `body(c)`, then check each field with `str`, `int` and `bool`. Never trust a field you didn't check.
- **Output:** camelCase JSON matching `contract/types.ts`. Ids are strings. Servers are addressed by `short_id`, everything else by its numeric id as a string. Times are ISO strings.
- **Database:** `sql` from `src/lib/db.ts` (Bun's Postgres client, tagged templates, always parameterised). Use `sql.begin` for anything that writes more than one row. Never build SQL from strings.
- **Secrets:** columns ending in `_enc` hold `seal(text)` from `src/lib/crypto.ts`. Tokens sent to people are random from `token()`, and only `hash(token)` is stored.
- **Daemon:** `daemonFor(nodeId)` from `src/daemon/client.ts`, then `.call(method, path, body?, query?)` with the daemon's own paths (`/api/servers/{uuid}/...`, see `docs/daemon-map.md`). Daemon failures come back as ApiErrors (502 or 503) and need no wrapping.
- **Activity:** `log(access, 'event.name', subject, properties)` for anything a person would want in the server's activity list.
- **Tests:** `tests/<area>.test.ts`, run with `scripts/test.sh tests/<area>.test.ts`. Each test starts from an empty database. `world()` builds an owner, node, template, allocation and server. `api(method, path, { cookie, body })` calls the app. The daemon is faked: `reply('POST /api/servers/.*/power', {...})` scripts a reply, and `calls` records every request.
- **No code comments.**
