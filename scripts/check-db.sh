#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
name=imperium-pg-check
nice -n 19 podman run -d --rm --name "$name" -e POSTGRES_PASSWORD=check -e POSTGRES_DB=imperium docker.io/library/postgres:17-alpine >/dev/null
trap 'podman stop "$name" >/dev/null' EXIT
for _ in $(seq 30); do podman exec "$name" pg_isready -U postgres -q && break; sleep 1; done
for f in db/migrations/*.sql; do
  podman exec -i "$name" psql -U postgres -d imperium -v ON_ERROR_STOP=1 -q < "$f"
  echo "applied $f"
done
podman exec "$name" psql -U postgres -d imperium -tAc "select count(*) || ' tables' from information_schema.tables where table_schema = 'public'"
