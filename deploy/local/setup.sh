#!/bin/sh
set -eu
here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/../.." && pwd)
if [ ! -f "$repo/.env" ]; then
  echo "setup: $repo/.env is missing; copy .env.example and set HEDERA_OPERATOR_ID and HEDERA_OPERATOR_KEY" >&2
  exit 1
fi
install() { [ -d "$1/node_modules" ] || (cd "$1" && npm ci --no-audit --no-fund); }
install "$repo/packages/shared"
[ -d "$repo/packages/shared/dist" ] || (cd "$repo/packages/shared" && npm run build)
install "$repo/agents/tools"
install "$here"
cd "$here"
exec node --env-file="$repo/.env" src/setup.ts
