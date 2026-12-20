# Contributing to the Imperium API

Thanks for wanting to help. This is the backend for Imperium, the open-source game server panel: accounts, permissions, nodes, servers and every panel feature. Game servers themselves run in `imperiumd` ([imperiumhq/daemon](https://github.com/imperiumhq/daemon)), and the web panel lives in [imperiumhq/panel](https://github.com/imperiumhq/panel).

Imperium is in alpha. Things move fast, so ask on [Discord](https://discord.gg/T5n38kwYDq) before you start anything big.

## Before you write code

- **Small fixes** (typos, an obvious bug with a clear fix, a missing test): just open a pull request.
- **Anything bigger** (a new route, a schema change, a change to permissions or sign in): open an [issue](https://github.com/imperiumhq/api/issues/new/choose) first and wait for a maintainer to agree on the approach.
- **Security problems:** never in public. See [SECURITY.md](https://github.com/imperiumhq/.github/blob/main/SECURITY.md).

## Local setup

You need [Bun](https://bun.sh) 1.5 and [podman](https://podman.io).

```sh
bun install
scripts/dev.sh
```

`scripts/dev.sh` does everything a fresh checkout needs:

1. Starts a Postgres 17 container called `imperium-dev` on `127.0.0.1:55432`, or reuses it if it exists.
2. Writes a random `APP_KEY` to `.env.local` the first time. Keep that file: the key unlocks every sealed secret in your local database. It is gitignored. Never commit it.
3. Runs the migrations and the seed: an admin called `admin` (password from `SEED_ADMIN_PASSWORD`, or a random one printed once), a `local` location and the bundled templates.
4. Serves the API on port 3080 with reload, with `PANEL_URL=http://localhost:5191`. If your panel dev server is on another port, set `PANEL_URL` yourself.

Check it with `curl localhost:3080/api/health`. To see it in the browser, start the panel next to it (see the panel's [CONTRIBUTING.md](https://github.com/imperiumhq/panel/blob/main/CONTRIBUTING.md)).

Without mail set up, verify, reset and invite links are printed to the console. Without a node, server create and power calls answer 502 or 503. That's expected.

The [README](README.md) lists every environment variable.

## Tests and checks

```sh
scripts/test.sh                          # every test file
scripts/test.sh tests/backups.test.ts    # one file
bunx tsc --noEmit -p .                   # type check
bun scripts/check-routes.ts              # contract check
scripts/check-db.sh                      # apply every migration to a throwaway Postgres
```

`scripts/test.sh` starts a throwaway Postgres in podman, migrates it, and runs each test file in its own Bun process. Each test starts from an empty database. The daemon is faked: `reply(...)` scripts its answers and `calls` records every request. See `tests/helpers.ts`.

All of these have to pass before you open a pull request. New routes and fixed bugs come with tests.

## How the code is laid out

| Path | What's in it |
| --- | --- |
| `src/app.ts` | Mounts every router under `/api` |
| `src/index.ts` | Runs migrations, starts the server and the background jobs in `src/jobs.ts` |
| `src/routes` | One Hono router per area |
| `src/lib` | Auth, database, crypto, mail, permissions and the other shared pieces |
| `src/daemon` | The client for `imperiumd`'s game API |
| `contract` | The API contract the panel codes against: types, permissions, and every route with the permission it checks |
| `db/migrations` | The Postgres schema, plain SQL, applied in order |
| `db/seeds` | Pterodactyl eggs imported as templates by `scripts/seed.ts` |
| `ee` | Imperium Enterprise. See [The ee folder](#the-ee-folder) below |
| `tests` | One test file per area |
| `docs/backend.md` | The conventions every route follows. Read it before changing code |
| `docs/daemon-map.md` | What each panel page needs from the daemon, what exists and what is missing |

## Code style

The rules in [`docs/backend.md`](docs/backend.md) are the ones reviewers check. The short version:

- **No code comments.** None, anywhere. Name things so they don't need one.
- Every route is in `contract/routes.ts` with the permission it checks, and uses that permission.
- Errors are `ApiError` or the helpers in `src/lib/http.ts`. Messages are plain sentences a person can act on.
- Check every input field with `str`, `int` and `bool`. Never trust a field you didn't check.
- SQL goes through `sql` tagged templates. Never build SQL from strings.
- Secrets are sealed with `seal()`. Tokens given to people are stored only as `hash(token)`.
- Output is camelCase JSON matching `contract/types.ts`.
- No em dashes in messages, docs or anything else. Use a plain hyphen "-" with spaces, or rewrite the sentence.

## Migrations

- A new schema change is a new file in `db/migrations`, numbered after the last one: `0017_what_it_does.sql`.
- **Never edit a migration that has been merged.** It has already run on someone's database, and the runner skips files it has applied before, so your change would never reach them. Write a new migration instead.
- Migrations run inside a transaction. Keep each one to a single, focused change.
- Run `scripts/check-db.sh` to check they all apply cleanly from empty.

## The contract and the panel

`contract/` is shared with the panel. The panel keeps a copy of `contract/permissions.ts` and `contract/types.ts` in its `src/lib/api/contract.ts`, made by the panel's `scripts/sync-contract.mjs`.

When you change the contract:

1. Run `bun scripts/check-routes.ts`.
2. In your panel checkout, run `node scripts/sync-contract.mjs` (set `IMPERIUM_API` if your API checkout isn't at `../imperium-api`).
3. Open the matching panel pull request and link the two.

Changes within the contract should be additive. Renaming or removing a field breaks the panel, so talk to us first.

## The ee folder

Everything outside `ee/` is free and open source under the AGPL-3.0. That includes two-factor, passkeys, social sign-in, custom admin roles and the panel's own name, logo and accent colour.

`ee/` holds Imperium Enterprise: SAML and OIDC single sign-on, SCIM, and audit log export and retention. It is source-available under [`ee/LICENSE`](ee/LICENSE), not the AGPL. Its routes check the license themselves and answer 402 `enterprise_required` without one.

- Contributions to files inside `ee/` are made under `ee/LICENSE`.
- Contributions everywhere else are made under the AGPL-3.0.
- The rest of the code touches `ee/` in one place: `src/app.ts` mounts its router. Keep it that way, so nothing free depends on Enterprise code.
- Please keep a pull request to one side: either `ee/` or the rest, not both.

## Pull requests

- One change per pull request, focused and small, ideally under 500 changed lines.
- Fill in the template: what changed, why, and how you tested it.
- Tests, the type check and the contract check pass.
- Only maintainers merge. We squash-merge.

## License and sign-off

The API is licensed under the [GNU Affero General Public License v3.0](LICENSE), except the `ee/` folder, which is under [`ee/LICENSE`](ee/LICENSE). You keep the copyright in your work. There is no CLA.

We use the [Developer Certificate of Origin](https://developercertificate.org/). Sign off every commit to say you wrote it, or have the right to submit it under the license that covers the files you changed:

```sh
git commit -s
```

That adds a `Signed-off-by: Your Name <you@example.com>` line. Forgot? `git commit --amend -s` fixes the last commit, and `git rebase --signoff main` fixes a whole branch.

## Code of Conduct

Everyone taking part follows our [Code of Conduct](https://github.com/imperiumhq/.github/blob/main/CODE_OF_CONDUCT.md). Be kind, assume good faith, and keep discussion about the work.
