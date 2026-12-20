#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
src="${IMPERIUM_PLUGINS:-../imperium-plugins}"
out=src/plugins/sdk
mkdir -p "$out/server"
cp "$src/sdk/manifest.ts" "$out/manifest.ts"
cp "$src/cli/zip.ts" "$out/zip.ts"
cp "$src/sdk/signature.ts" "$out/signature.ts"
for f in index protocol runtime; do cp "$src/sdk/server/$f.ts" "$out/server/$f.ts"; done
echo "synced plugin sdk from $src"
