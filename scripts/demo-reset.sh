#!/usr/bin/env bash
# Removes everything the public demo site holds and starts it again, empty. A timer on the host runs it at
# 00:00 UTC. It can only reach the demo site's own containers and volume. See docs/demo-site.md.
# With --build it first builds the image from this checkout, while the site is still up.
set -euo pipefail
if [ "$#" -gt 1 ] || { [ "$#" -eq 1 ] && [ "$1" != "--build" ]; }; then
  echo "Usage: demo-reset.sh [--build]" >&2
  exit 2
fi
# shellcheck source=scripts/demo-common.sh
source "$(dirname "${BASH_SOURCE[0]}")/demo-common.sh"

# Prints "there" or "gone". Fails when Docker does not answer, which says nothing about the volume.
volume_state() {
  local names
  names="$(docker volume ls --quiet)" || return 1
  if grep -Fxq -- "$VOLUME" <<<"$names"; then echo there; else echo gone; fi
}

wait_healthy() {
  local id
  for _ in $(seq 1 60); do
    id="$(compose ps --quiet ozeno 2>/dev/null)" || id=""
    if [ -n "$id" ] && [ "$(docker inspect --format '{{.State.Health.Status}}' "$id" 2>/dev/null)" = "healthy" ]; then
      return 0
    fi
    sleep 5
  done
  return 1
}

# A pool run may be building. Half an hour is far more than one needs.
flock --timeout 1800 9 || fail "A pool run did not end within 30 minutes, so the demo site was not reset."

if [ "${1:-}" = "--build" ]; then
  compose build || fail "The image could not be built, so the demo site was not reset."
fi

# Once more when the first try fails: the old data is gone by now, and nobody may be awake.
start() {
  { compose up --detach && wait_healthy; } || { echo "The demo site did not start. Trying once more." >&2; compose up --detach && wait_healthy; }
}

echo "Taking the demo site down."
down=0
compose down --volumes --timeout 30 || down=$?

state="$(volume_state)" || state="unknown"
if [ "$state" != "gone" ]; then
  echo "Yesterday's data could not be removed (volume ${VOLUME}). Starting the demo site again as it was." >&2
  start || fail "NOT RESET, and the demo site is DOWN. If the settings were changed before this reset, put the old ones back and run it again."
  fail "NOT RESET: the demo site is up with yesterday's companies. Find out what holds the volume, then run this again. If the settings were changed before this reset, put the old ones back until it works."
fi
[ "$down" -eq 0 ] || echo "Docker reported a problem while taking the site down, but its data is gone."

start || fail "RESET, but the demo site is DOWN: it was emptied and did not start again."
echo "The demo site is reset. The next pool run builds the first company."
