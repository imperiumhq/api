#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
engine=${ENGINE:-$(command -v docker >/dev/null && echo docker || echo podman)}
image=${IMAGE:-localhost/imperium-api:sandbox-test}
name="imperium-sandbox-$$"
[ -n "${IMAGE:-}" ] || nice -n 19 "$engine" build -q -t "$image" . >/dev/null
trap '"$engine" rm -f "$name" >/dev/null 2>&1 || true; "$engine" volume rm "$name" >/dev/null 2>&1 || true' EXIT
"$engine" volume create "$name" >/dev/null
"$engine" run -d --name "$name" --user 0:10001 --network none --ipc none --read-only \
  --cap-drop ALL --cap-add SETUID --cap-add SETGID --security-opt no-new-privileges --security-opt label=disable \
  --pids-limit 512 --memory 1g --tmpfs /tmp:rw,nosuid,nodev,noexec,size=256m,mode=1733 --tmpfs /data:ro,size=4k,mode=0700 \
  -v "$name:/run/imperium" "$image" tini -- bun /runner/runner/main.ts >/dev/null
sleep 2
status=0
"$engine" run --rm --network none --security-opt label=disable -e PLUGIN_RUNNER_SOCKET=/run/imperium/plugins.sock \
  -v "$name:/run/imperium" -v "$PWD/tests/sandbox/driver.ts:/app/tests/sandbox/driver.ts:ro" -v "$PWD/tests/sandbox/probe:/probe:ro" \
  "$image" bun /app/tests/sandbox/driver.ts || status=$?
left=$("$engine" exec "$name" sh -c 'ls -A /tmp | wc -l; ps -o user,args | grep -c "[s]leep 600"; true' | tr '\n' ' ')
[ "$left" = "0 0 " ] && echo "PASS nothing is left behind once a plugin stops" || { echo "FAIL left behind: $left"; status=1; }
[ "$status" = 0 ] || "$engine" logs "$name"
exit "$status"
