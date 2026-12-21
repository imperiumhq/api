# Imperium API 0.5.0-beta.1

The first installable beta of the Imperium API. It is a beta: expect rough edges, and back up before you upgrade.

## Install

```sh
curl -fsSL https://rcon.sh | sh
```

The installer runs the API from `ghcr.io/imperiumhq/api:0.5.0-beta.1` next to Postgres 17, the panel and Caddy. See https://imperiumpanel.com/docs/install.

## What is in it

- A container image for amd64 and arm64 that runs as a non-root user, reads its settings from the environment, migrates the database on start and has a health check.
- `GET /api/health` now reports the version.
- `bun scripts/imperium.ts` for installers and operators: `setup`, `admin` (makes the first admin from JSON on stdin), `enrol-token` and `status`.
- The panel now checks every linked node once a minute. Nodes show online without waiting for the daemon to call in, the daemon version is kept up to date, and server installs finish in the panel as soon as the daemon is done with them, so new servers start on their own.

## Known gaps

- The panel reaches each node's game API over plain HTTP on port 8080. Consoles in the browser connect straight to the node, so a panel on HTTPS needs the node behind HTTPS too before consoles work there.
- Mail only sends through Resend. SMTP is not wired up yet.
- Rate limits live in memory and reset when the API restarts.
- Plugin server code needs bubblewrap, which the container does not ship, so only trusted plugins run server code in this image.
