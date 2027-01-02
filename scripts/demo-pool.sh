#!/usr/bin/env bash
# Builds demo companies ahead for the public demo site, then ends. A timer on the host runs it every minute.
# See docs/demo-site.md. Options go to `admin demo-pool`: --keep <spares> and --per-hour <builds>.
set -euo pipefail
# shellcheck source=scripts/demo-common.sh
source "$(dirname "${BASH_SOURCE[0]}")/demo-common.sh"

if ! flock --nonblock 9; then
  echo "Another pool run or a reset is under way. Nothing was done."
  exit 0
fi

# Without the services it depends on: a site that is down stays down until someone starts it.
compose run --rm --no-deps -T migrate ./apps/server/node_modules/.bin/tsx apps/server/src/admin.ts demo-pool "$@"
