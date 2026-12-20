#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
name="imperium-test-$$"
port=$(( 20000 + RANDOM % 20000 ))
nice -n 19 podman run -d --rm --name "$name" -p "127.0.0.1:$port:5432" -e POSTGRES_PASSWORD=test -e POSTGRES_DB=imperium docker.io/library/postgres:17-alpine >/dev/null
trap 'podman stop -t 2 "$name" >/dev/null 2>&1 || true' EXIT
for _ in $(seq 40); do podman exec "$name" pg_isready -U postgres -q 2>/dev/null && break; sleep 0.5; done
sleep 1
export DATABASE_URL="postgres://postgres:test@127.0.0.1:$port/imperium"
export APP_KEY="$(head -c 32 /dev/urandom | base64)"
export NODE_ENV=test
bun src/lib/migrate.ts >/dev/null
files=("$@")
[ ${#files[@]} -eq 0 ] && files=(tests/*.test.ts)
failed=0
for f in "${files[@]}"; do
  nice -n 19 bun test --max-concurrency=1 "$f" || failed=1
done
exit $failed
