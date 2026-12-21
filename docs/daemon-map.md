# Panel ↔ daemon map

What the panel needs from `imperiumd` for every page, what the daemon already does, and what is still missing.

## How the two talk today

There are two separate channels:

1. **The link.** The daemon dials the panel over TLS 1.3 on 443, using a certificate issued at enrolment. Messages are `Envelope`s: Hello, Heartbeat, Telemetry, Inventory, Event, Command, JobUpdate, Stream, Control, Logs. It carries machine work (services, deploys, firewall, backups). It has **no game server jobs**.
2. **The game API** (`daemon-games`, started by `imperiumd games serve`). A Wings-style HTTP API on its own port with a bearer token: servers, power, commands, logs, query, crashes, files, schedules, SFTP users, backups, activity, transfers, signed upload and download links, and egg parsing.

### Decision needed

The panel can reach the game API in one of two ways:

- **A. Direct HTTP, like Wings.** The panel calls `https://node:port/api/servers/...` with the node token. Simple, matches Pterodactyl, and works today. It needs an inbound port on every node, which the README promises not to need.
- **B. Over the link.** Each game API request travels as a `Command` envelope, and replies, console and stats come back as `Stream`. No inbound port, and one connection to secure. It needs a small bridge in `imperiumd` that hands link requests to the game API's router in memory.

**Recommendation: B, with A kept for local development.** The "no inbound port" promise is one of Imperium's selling points over Wings, and the router already exists, so the bridge is small. File downloads and uploads still use signed links, served through the panel as a proxy or straight from the node when it has a public address.

## Coverage

✅ the daemon has it · 🟡 partly · ⬜ missing

| Panel feature | Panel route | Daemon | Status |
|---|---|---|---|
| Power, console, commands | `/servers/:id/power`, `/command`, WS | `power`, `commands`, `ws` | ✅ |
| Live stats | WS | `ws` stats | ✅ |
| Players online (Minecraft, Source, Rust) | `/players` | `query` | ✅ |
| Crash reports and diagnoses | `/crashes` | `crashes` | ✅ The panel stores diagnoses |
| Files, editor, archive, trash, search | `/files/*` | `files/*` | ✅ |
| Uploads and downloads | signed URLs | `tokens`, `upload/file`, `download/*` | ✅ |
| Backups | `/backups/*` | `backup`, `backups/*` | ✅ local, S3 and restic |
| Schedules | `/schedules/*`, `/schedules/:id/runs` | `schedules/*`, `POST /api/daemon/schedules` | ✅ The panel is the source of truth, keeps results for 30 days and sends everything again after a move or when a node was away |
| SFTP | `/sftp` | `POST /api/daemon/sftp/auth`, `/sftp/check`, `POST /api/sftp/revoke` | 🟡 The panel side is done: sign-ins, open sessions and revocations. It works once the node has `sftp-panel` |
| Activity | `/activity` | `POST /api/daemon/activity` | 🟡 The panel stores batches once. It works once the node has `reports` |
| Reinstall, change version | `/reinstall`, `/versions` | `reinstall` | ✅ |
| Switch game | `/game` | `files/delete` + `PUT /servers/{uuid}` + `reinstall` | ✅ Runs in the panel's background. `files/delete` takes `offline: true` to refuse while the server is up and `spare` to use the trash only when that many bytes stay free |
| Templates (eggs) | `/admin/templates/import` | `eggs/parse` | ✅ |
| Transfers between nodes | `/admin/servers/:id/transfer` | `transfer`, `transfers/token` | ✅ The panel asks both nodes once a minute how the move ended |
| Resource limits, startup, image, mounts, suspension | `/startup/*`, `/mounts`, admin edit | `PUT /servers/{uuid}` | ✅ Changes wait in `servers.spec_dirty_at` while the node is away |
| Extra ports | `/network/ports` | `PUT /servers/{uuid}` | 🟡 The daemon must take more than one allocation and map each to an env variable |
| Plugins, mods, datapacks | `/content` | `files/pull` | ✅ The node checks `sha256` and `sha512` and deletes a file that does not match |
| Modpacks | `/content/modpack` | `files/pull`, `files/decompress`, `files/rename` | ✅ Runs in the panel's background |
| Workshop (Garry's Mod) | `/content/workshop/*`, `/workshop/collection` | `files/write`, `PUT /servers/{uuid}` | 🟡 Writes `workshop.lua`. Collections resolve through Steam's public API and are saved as `host_workshop_collection` (a startup variable when the template has one). Downloads happen in game |
| Usage history | `/usage` | `POST /api/daemon/usage` | ✅ A sample per minute for two days, then one per hour for 30 days. Nodes without `reports` are measured by the panel once a minute |
| Game admin for Rust, FiveM and Garry's Mod | `/players/:player/actions`, `/bans` | `commands` | 🟡 Kick, ban and say work through console commands. Ping, identifiers and position need RCON (Rust WebRCON) or the companion resource |
| Live map | `/map` | - | ⬜ Rust: PanelMap.cs plugin posts positions. Minecraft: read player positions from query or a small plugin |
| Server split | `/split` | `POST /servers` | 🟡 The panel creates the child. The daemon needs to lower the parent's limits in the same step |
| Import from another host | `/imports/*` | `files/pull`, `remote/list`, `remote/import` | ✅ SFTP, FTP and FTPS need `remote-import` on the node |
| GitHub deploys | `/github/*`, webhook | `files/pull`, `files/decompress`, `files/rename` | ✅ Private repositories go through a short lived link from GitHub, the token stays in the panel |
| Custom domains | `/network/domains` | - | 🟡 Game addresses only (DNS check). Web addresses are refused until nodes have a proxy with certificates |
| Rust plugins from uMod | `/content`, `/content/search` | `files/pull`, `files/list-directory` | ✅ The panel finds Oxide or Carbon and pulls the `.cs` into its plugins folder |
| Minecraft ops and whitelist | `/players/lists`, `/players/:player/actions` | `files/contents`, `commands` | ✅ Reads `ops.json` and `whitelist.json`, changes go through console commands |
| Console pop-ups | `/prompts` | `ws` console lines | ✅ The panel matches log lines against prompt rules |
| Geyser, Floodgate, Bedrock packs | `/content`, `/game-state/geyser` | `files/pull`, `files/write` | 🟡 Install is pulls plus config writes. It needs a UDP allocation |
| Steam updates, validate, branches | `/game-state/steam` | `reinstall` | 🟡 Validate and branch go into the install script as variables |
| FiveM server.cfg check | `/game-state/cfx` | `files/contents` | ✅ The panel parses the file |

## Daemon work, in order

1. **Link bridge** (decision B): carry game API requests and streams over the link.
2. **Per-server telemetry**: one sample a minute for each server over the link.
3. ✅ **Hash-checked pulls**: `sha256` and `sha512` on `files/pull`.
4. **Several ports per server**: allocations mapped to env variables.
5. ✅ **Jobs**: copying from another host runs on the node with progress. Git deploys are fetched by the panel and sent as an archive.
6. **Split**: create the child and lower the parent's limits in one step.
7. ✅ **Schedules**: nodes with `schedule-timezone` run in the schedule's own zone, and `schedule-delete-files` adds that task. For older nodes the panel sends UTC, moves half hour zones too, sends them again when the clocks change and refuses times that UTC can not say.
8. ✅ **Long backups and restores**: `?background=true` answers at once with a job, and the panel polls `tasks/{id}`. Older nodes still answer when the work is done.
9. **Game admin**: Rust WebRCON client. FiveM and Garry's Mod use console commands until the companion resources exist.

## Panel work, in order

Done:

1. ✅ Auth, sessions, two-factor and passkeys (`0001_accounts.sql`, `0006_accounts_extra.sql`). The first account on an empty panel becomes the admin.
2. ✅ Nodes, enrolment and allocations (`0002_infrastructure.sql`, `0005_node_link.sql`), then server create and the server list.
3. ✅ A proxy layer that checks permissions (`contract/routes.ts`), then forwards to the daemon.
4. ✅ One server spec builder, `src/lib/spec.ts`. Create, every settings change, admin edits, suspends, version changes and finished transfers all send the same shape the daemon's `ServerSpec` reads.
5. ✅ Template images are an ordered list (`0011_template_images.sql`). The first image is the default for new servers.
6. ✅ Server invites: signing up with an invite adds the member, and signed-in people accept with `POST /invites/accept`. The inviter is told.
7. ✅ Transfers finish: the target node reports `POST /daemon/servers/:uuid/transfer`, and the panel moves the server, frees the old ports and pushes the spec to the new node.
8. ✅ Mail uses the admin mail settings, with `RESEND_API_KEY` and `MAIL_FROM` as the fallback.
9. ✅ Background jobs (`src/jobs.ts`): lift expired game bans, delete expired sessions, tokens, challenges and invites, keep 30 days of usage, and move schedules' next run forward.
10. ✅ SFTP logins are rate limited per node and username.
11. ✅ Wiring fixes for the real panel: hash-route links, `ws-token` URLs carry `?token=`, server cards carry limits and the owner's name, `POST /auth/resend-verification`, session cookies follow the request's scheme, `remember` on login and `signOutOthers` on reset.

Still to do:

1. Swap the mock in the Vue panel for API calls page by page. The mock stays as the demo fallback.
2. ✅ Transfers end without the daemon calling back: the panel reads `GET /api/servers/{uuid}/transfer` on the old node and looks for the server on the new one. A node may still report `POST /daemon/servers/:uuid/transfer` to end it sooner.
3. ✅ SMTP sending, with STARTTLS or TLS and certificate checks.
4. Rate limits live in memory, so they reset on restart and are not shared between API processes.
