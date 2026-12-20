#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
name=imperium-dev
volume=imperium-dev-data
port=55432

if ! podman container exists "$name"; then
  nice -n 19 podman run -d --name "$name" -p "127.0.0.1:$port:5432" -v "$volume:/var/lib/postgresql/data" \
    -e POSTGRES_PASSWORD=imperium -e POSTGRES_DB=imperium docker.io/library/postgres:17-alpine >/dev/null
  echo "made the $name Postgres container on 127.0.0.1:$port"
elif [ "$(podman inspect -f '{{.State.Running}}' "$name")" != "true" ]; then
  nice -n 19 podman start "$name" >/dev/null
  echo "started $name"
fi

ready=0
for _ in $(seq 60); do
  if podman exec "$name" pg_isready -U postgres -d imperium -q 2>/dev/null; then ready=1; break; fi
  sleep 0.5
done
[ "$ready" = 1 ] || { echo "Postgres in $name did not come up. Check: podman logs $name" >&2; exit 1; }

if [ ! -f .env.local ] || ! grep -q '^APP_KEY=' .env.local; then
  (umask 077; echo "APP_KEY=$(head -c 32 /dev/urandom | base64)" >> .env.local)
  echo "wrote a new APP_KEY to .env.local. Keep it: it unlocks every sealed secret in this database."
fi
set -a
. ./.env.local
set +a

export DATABASE_URL="${DATABASE_URL:-postgres://postgres:imperium@127.0.0.1:$port/imperium}"
export PORT="${PORT:-3080}"
export PANEL_URL="${PANEL_URL:-http://localhost:5191}"
export NODE_ENV="${NODE_ENV:-development}"

bun scripts/seed.ts
exec bun --watch src/index.ts
