# Imperium API

The backend for Imperium Panel: accounts, permissions, nodes, servers and every panel-only feature. Game servers themselves run in `imperiumd`.

Bun, Hono and Postgres 17, with plain SQL migrations.

> **Status: beta.** Imperium works and is tested on real machines, and it still has rough edges. The API can still change between versions. Keep backups, and read the release notes before you update.

Imperium is an open-source game server panel for every game: Minecraft, Rust, FiveM, Garry's Mod, ARK, Palworld, Valheim and more. The web panel is [imperiumhq/panel](https://github.com/imperiumhq/panel) and the node daemon is [imperiumhq/daemon](https://github.com/imperiumhq/daemon).

[Docs](https://imperiumpanel.com/docs) · [Discord](https://discord.gg/T5n38kwYDq) · [Contributing](CONTRIBUTING.md) · [Roadmap](https://github.com/imperiumhq/panel/blob/main/ROADMAP.md) · [Security](https://github.com/imperiumhq/.github/blob/main/SECURITY.md)

## What is here

- `src/`: the API. `src/app.ts` mounts every router under `/api`, `src/index.ts` runs migrations, starts the server and the background jobs in `src/jobs.ts`.
- `ee/`: Imperium Enterprise. SAML and OIDC single sign-on, SCIM, audit export and retention. Source-available under `ee/LICENSE`, not the root license. Each route checks the license itself; without one they answer 402 `enterprise_required` and the rest of the panel is unaffected.
- `db/migrations/`: the Postgres schema, applied in order on start.
- `db/seeds/`: Pterodactyl eggs that `scripts/seed.ts` imports as templates.
- `contract/`: the API contract the Vue panel codes against. Types, every route with the permission it checks, and which routes the daemon answers.
- `docs/backend.md`: the conventions every route follows. Read it before changing code.
- `docs/daemon-map.md`: what each panel page needs from the daemon, what exists, and what is missing.

## Local setup

You need Bun 1.5 and podman.

```sh
bun install
scripts/dev.sh
```

`scripts/dev.sh` does everything a fresh checkout needs:

1. Starts a Postgres 17 container called `imperium-dev` on `127.0.0.1:55432`, with its data in the `imperium-dev-data` volume. If the container already exists it is reused, and started if it was stopped.
2. Writes a random `APP_KEY` to `.env.local` the first time, and loads that file every time after. Keep the file: the key unlocks every sealed secret in the database. It is gitignored.
3. Runs the migrations and `scripts/seed.ts`. The seed is safe to run again. It makes an admin called `admin` (password from `SEED_ADMIN_PASSWORD`, or a random one printed once), a `local` location and the bundled templates.
4. Runs `bun --watch src/index.ts` on port 3080, with `PANEL_URL=http://localhost:5191` for the Vue panel's dev server.

Check it with `curl localhost:3080/api/health`. Stop it with Ctrl+C. The database keeps running; stop it with `podman stop imperium-dev`, or wipe it with `podman rm -f imperium-dev && podman volume rm imperium-dev-data`.

The panel uses hash routes, so every link the API builds looks like `http://localhost:5191/#/reset?token=…` (`panelLink` in `src/lib/mail.ts`).

Without mail set up, verify, reset and invite links are printed to the console so you can click them. That only happens when `NODE_ENV` is not `production`.

## Environment

| Variable | What it does |
|---|---|
| `DATABASE_URL` | Postgres connection string. |
| `APP_KEY` | 32 random bytes, base64. Seals secrets in the database. Losing it loses them. |
| `PORT` | HTTP port. Defaults to 3080. |
| `PANEL_URL` | Where the Vue panel lives. Used in mail links and as the passkey origin. |
| `API_URL` | Public address of this API, for OAuth callbacks. Defaults to `PANEL_URL`. |
| `PANEL_NAME` | Name shown in passkey prompts. Defaults to Imperium. |
| `NODE_ENV` | `production` stops mail links being logged. `test` keeps mail in memory. `scripts/dev.sh` uses `development`. |
| `COOKIE_SECURE` | Set to `1` to always mark the session cookie Secure. Otherwise it is Secure when the request came over https, or over a trusted proxy (`TRUST_PROXY`) that says `X-Forwarded-Proto: https`, so LAN installs on plain http can still sign in. |
| `TRUST_PROXY` | Set to `1` when a reverse proxy is in front, so the address of a visitor is read from `X-Forwarded-For` for rate limits, API keys and logs. The proxy has to replace that header or add the address it sees at the end. The last address that is not a private one counts. With another proxy before it, name that one: `cloudflare`, or addresses and ranges like `203.0.113.7,198.51.100.0/24`. Leave it out when nothing is in front, and never open the port of the API itself when it is set. |
| `RESEND_API_KEY`, `MAIL_FROM` | Mail fallback when the admin mail settings are empty. The admin settings win. |
| `DOMAIN_ZONE`, `DOMAIN_ZONES` | Zones offered for free subdomains when none are set in the admin settings. |
| `JOB_INTERVAL_MS` | How often background jobs run. Defaults to one minute. |
| `SEED_ADMIN_PASSWORD` | Password for the seeded `admin`. `ADMIN_USERNAME` and `ADMIN_EMAIL` change the name and email. |
| `SEED_LOCATION`, `SEED_LOCATION_NAME` | The seeded location. Defaults to `local` / Local. |
| `LICENSE_PUBLIC_KEY` | Ed25519 public key (SPKI, base64) that Enterprise licenses are checked against. Release builds bake it in; empty means no license is accepted. |
| `DATA_DIR` | Where installed plugin and theme packages are kept, under `plugins/`. Defaults to `./data`. |
| `PLUGIN_SANDBOX` | `auto` (default) runs plugin server code in the plugin runner when `PLUGIN_RUNNER_SOCKET` is set, otherwise inside bubblewrap (`bwrap`), and refuses untrusted plugin code when neither works. `bwrap` always requires it. `off` runs plugin code as a plain process, for development only. |
| `PLUGIN_RUNNER_SOCKET` | The Unix socket of the plugin runner, a second container from the same image that runs `bun /runner/runner/main.ts` with no network, no secrets and a read-only disk. The installer sets it up. `tests/sandbox/run.sh` proves the isolation. |
| `PLUGINS_VERIFIED_ONLY` | `1` forces "Only allow verified plugins" on, so admins cannot turn it off. For Imperium Cloud. |
| `PLUGIN_REVOCATION_URL` | Where to fetch the registry's signed `revoked.json` once a day. `off` turns the check off for air-gapped panels. Defaults to the latest `imperiumhq/registry` release. |
| `PLUGIN_REGISTRY_URL` | Base URL for `{"registry":"<id>","version":"<v>"}` installs. Defaults to `https://github.com/imperiumhq/registry/releases/download`. |
| `IMPERIUM_VERSION` | The panel version plugin `engine` ranges are checked against. Defaults to 1.0.0. |
| `UPDATER_DIR` | Folder shared with the `imperium-updater` helper on the host: `inbox/` is written by the API, `status/` is read-only. The installer sets it. Without it, Admin, Updates shows how to update by hand. |
| `IMPERIUM_UPDATE_CHECKS` | `0` turns off checking GitHub for new releases, and admins cannot turn it back on. |
| `IMPERIUM_INDEX_URL`, `IMPERIUM_RELEASE_PUBKEY` | Another release list and its key, for testing updates. Ignored when `NODE_ENV` is `production`. The updater on the host and the daemons only trust what they were built with. |
| `IMPERIUM_CLOUD` | `1` on Imperium Cloud, which updates panels itself. Hides Admin, Updates. |
| `DEMO_MODE` | `1` runs the public demo: seeded data that resets every hour, a simulated node, no outbound requests, and only the routes in `src/demo/allowlist.ts`. Everything else answers 403 `demo_read_only`. Never set it on a real panel. |
| `DEMO_DAEMON_URL` | Address the demo hands out for console websockets. Defaults to `PANEL_URL/demo-daemon`. |

## Scripts

| Command | What it does |
|---|---|
| `scripts/dev.sh` | Local Postgres, migrations, seed and the API with reload. |
| `scripts/test.sh [files...]` | Starts a throwaway Postgres in podman, migrates it, then runs each test file in its own Bun process. With no files it runs all of them. |
| `bunx tsc --noEmit -p .` | Type check. |
| `bun scripts/check-routes.ts` | Checks the contract: no duplicate routes, every route has a known permission, every permission is used. |
| `scripts/check-db.sh` | Applies the migrations to a throwaway Postgres with psql. |
| `bun scripts/seed.ts` | Migrations and seed against `DATABASE_URL`. |
| `bun src/lib/migrate.ts` | Migrations only. |
| `bun scripts/demo-seed.ts` | Wipes `DATABASE_URL` and loads the demo data. Only for a demo database. |

## First admin

The installer makes the owner's account with `scripts/imperium.ts admin`, and `scripts/dev.sh` seeds one. Signing up never makes an admin.

If a panel has no admin, the API prints a one-time setup code when it starts, and the panel's sign-in page asks for it (`POST /api/auth/setup`). The code works once, for an hour, and only its hash is stored. `bun scripts/imperium.ts setup-code` prints a new one. Once a panel has had an admin this is closed for good; if every admin is gone, use `scripts/imperium.ts admin`. The new account is written to the audit log as `users.first_admin`.

## First-run setup

`GET` and `PUT /api/admin/setup` hold which setup steps are done or skipped, for full admins only. The panel opens the setup on its own while the state is `open` and there are no servers. `later` and `finished` stop that. The migration marks panels that already had servers, more than one user or changed settings as finished.

## Plugins and themes

Admins install `.imp` packages with `POST /api/admin/plugins` (upload or https link), review the permissions, then turn them on. Plugin server code runs in its own Bun process, sandboxed in the plugin runner or with bubblewrap, with a stripped environment and its own Postgres role that can only reach the schema `plugin_<id>`. The database user in `DATABASE_URL` therefore needs `CREATEROLE`. The plugin SDK lives in [imperiumhq/plugins](https://github.com/imperiumhq/plugins); `src/plugins/sdk` is a copy made by `scripts/sync-plugin-sdk.sh`.

Packages are checked against the Imperium registry's signing keys, which are pinned in `src/plugins/keys.ts`, on install and on every start. A package is verified, unverified (no signature) or invalid (refused). `PUT /api/admin/plugins/policy` turns "Only allow verified plugins" on or off. Once a day the panel fetches the registry's signed `revoked.json` and turns off any revoked plugin; this is the only outbound call the plugin system makes on its own, and `PLUGIN_REVOCATION_URL=off` stops it. The registry key in `keys.ts` today is a test key that is only trusted under `NODE_ENV=test`; the real key is added before plugins ship.

## One long job at a time

Switching games, changing version, installing a modpack, reinstalling, restoring and moving a server each claim the server first, in `server_work`. Only one row per server can be open. While it is, power starts, file changes, file tasks, backups, imports and deploys answer 409 and say what is running. The panel renews its claim every 15 seconds; when it stops, the claim ends a minute later and the job is marked as failed. Work that was handed to a node ends when the node is done.

The game, version, modpack and reinstall routes answer 202 with `{ "task": "<id>", "state": "running" }`. `GET /api/servers/:id/tasks/:task?wait=15` waits for news, `GET /api/servers/:id/tasks` lists the latest, and `GET /api/servers/:id` carries the open one in `task`.

## Backup storage

Admins add S3 compatible storage at `/api/admin/backup-destinations`: one default, and one per node if it should differ. The access key is sealed with `APP_KEY`, comes back only as `{ "set": true }`, and never leaves the API. For each backup the panel starts a multipart upload, signs a link for every part and hands those to the node, which sends the parts with their MD5. The panel then checks every part's size and MD5, closes the upload with a request signed in its header, and checks the size and number of parts of the finished object. Only then is a backup marked `offsite`, and only then does the node delete its copy.

A failed upload keeps the copy on the node and tries again after 1, 5, 15, 60 and 180 minutes, sending only the missing parts. `POST /api/servers/:id/backups/:backup/upload` tries at once. Retention from the storage settings applies to backups that schedules made; backups made by hand and locked ones stay until someone deletes them. When uploads keep failing, each server keeps its newest three unsent scheduled backups on the node, and admins are told once a day. An endpoint on a private network needs `privateNetwork: true` in the storage's config. Storage saved without a key makes nodes use their own `targets.json`.

## Imports

`POST /api/servers/:id/imports` takes a `url`, or a host with `protocol`, `host`, `port`, `username`, `secret` and `path` for SFTP, FTP and FTPS. The node copies the files and the panel keeps the progress. For SFTP, `POST /api/servers/:id/imports/test` answers `{ "ok": false, "kind": "host-key" }` with the fingerprint until it is sent back as `hostKey`. The panel then remembers it per server in `import_hosts` and refuses another one. `DELETE /api/servers/:id/imports/hosts/:host?port=22` forgets it. `overwrite: false` leaves files alone that are there.

## Deleting a server

`GET /api/servers/:id/losses` lists what goes with a server: split servers, databases, addresses and backups per node and per storage. `DELETE /api/servers/:id` removes all of it. It answers 409 `locked_backups` when there are locked backups, until `?locked=1` says they may go too. Nodes that still hold backups from before a move are told as well, and when one is away the panel tries again later.

## Databases and subdomains

Admins add MySQL or MariaDB servers at `/api/admin/database-hosts`, for one node, a location or everywhere. The login needs the right to create databases and users, with the grant option. The panel tries it by making and dropping a small database, and shows the result. Databases that older versions only wrote down are made in the background with the same name and password, or marked when half of one is there. Deleted ones that a host could not drop are tried again.

Subdomains need a zone and a Cloudflare token with the right to edit DNS, in the panel settings or as `DOMAIN_ZONES` and `CLOUDFLARE_TOKEN`. Without both, nobody is offered one. The panel writes the A, AAAA or CNAME and SRV records, follows port changes and moves, and only ever touches records it made itself.

## Updates

`GET /api/admin/updates` has the installed version, the next one, the nodes and the history. The API reads a signed list of releases from GitHub every six hours (`src/lib/releases.ts`, keys pinned there); admins can turn that off or pick stable or beta. Starting an update takes a full admin, a browser session and the password or a passkey again, and only one runs at a time.

The API can not touch Docker. For the panel it writes an id and a version to the helper's inbox, and the helper on the host checks the release itself (`src/lib/updater.ts`). For nodes it calls `POST /api/system/update` on one node after another and stops at the first failure. The design and the threat model are in [docs/updates.md](https://github.com/imperiumhq/daemon/blob/main/docs/updates.md) of the daemon.

## Free and Enterprise

Everything outside `ee/` is free and open source: two-factor, passkeys, Discord, GitHub and Google sign-in, custom admin roles, and the panel's own name, logo and accent colour (`GET /api/branding`, edited at `/api/admin/branding`).

An Enterprise license is pasted under Admin, License (`PUT /api/admin/license`). It is a string `IMPERIUM-LICENSE-v1.<payload>.<signature>`, checked offline against `LICENSE_PUBLIC_KEY`. The panel never calls home. Features are named in the payload: `saml`, `oidc`, `scim`, `audit` and `white-label`. A license keeps working for 14 days after it runs out. More nodes than seats only shows a warning.

`white-label` is the one that lets an admin hide the small Powered by Imperium label. Without it `PUT /api/admin/branding` refuses `hideAttribution: true` with 402, and `GET /api/branding` always reports it as false.

Admin roles give staff some admin areas without making them full admins. The areas are `admin.overview`, `admin.users`, `admin.servers`, `admin.nodes`, `admin.templates`, `admin.resources`, `admin.settings` and `admin.audit`. An area on its own is everything in it. Most areas can also be given in parts, for example `admin.servers.read` to look and `admin.servers.power` to start and stop. Any part of an area includes looking at it. `contract/permissions.ts` lists the parts, and `contract/routes.ts` says which one each admin route needs. API keys take the same names. Roles, the license, SCIM tokens and promoting admins stay with full admins.

## Daemon link

Nodes run `imperiumd`. A node pairs with `POST /api/daemon/pair` and a one-time token from the admin area. The panel keeps the node's own certificate and talks to nothing else from then on. Older daemons still use `POST /api/daemon/enrol` and get a bearer token of the form `<node uuid>.<secret>`. Every other `/api/daemon/*` route needs that key, sent or as a signature. The daemon uses them to report usage, states, installs, transfers, crashes, activity and schedule runs, and to ask about SFTP sign-ins. An install that is reported twice is told once. The design is in [docs/node-connections.md](https://github.com/imperiumhq/daemon/blob/main/docs/node-connections.md) of the daemon.

`GET /api/system` of a node lists its `features`, and the panel only uses what is in that list. An older node keeps working with fewer options.

The panel calls the daemon's game API through `daemonFor(nodeId)` in `src/daemon/client.ts`. In local development without a node, server create and power calls fail with 502 or 503. The tests use a fake daemon instead. See `docs/daemon-map.md` for the full map.

## License

Everything outside `ee/` is licensed under the [GNU Affero General Public License v3.0](LICENSE). You can run it, read it, change it and share it. If you run a changed version for other people over a network, you have to offer them the source of your changes under the AGPL too.

The `ee/` folder is source-available under [`ee/LICENSE`](ee/LICENSE). See [Free and Enterprise](#free-and-enterprise).
