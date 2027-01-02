#!/usr/bin/env bash
# Runs the public demo site the way docs/demo-site.md says, and fails if any step does not work
# (specs/demo-site.spec.md, SITE-08 and SITE-14): start, build a company, let a visitor in, switch person, reset.
#
# It runs under its own project, port, settings and lock, so it never touches a demo site or another Ozeno on
# the same machine. It needs docker, curl, jq, openssl and flock.
set -euo pipefail
cd "$(dirname "$0")/.."

export OZENO_DEMO_SUFFIX="smoke"
PROJECT="ozeno-demo-smoke"
VOLUME="${PROJECT}_ozeno_demo_data"
# What docker-compose.yml would call its volume, if someone ran it under the same project.
NEIGHBOUR="${PROJECT}_ozeno_pg17_data"
HOLDER="${PROJECT}-holder"
STRANGER="${PROJECT}-stranger"
PORT="${OZENO_SMOKE_PORT:-4198}"
BASE="http://127.0.0.1:${PORT}"
ORIGIN="https://demo.example.com"
WORK="$(mktemp -d)"
export OZENO_DEMO_SETTINGS="${WORK}/settings"
export OZENO_DEMO_LOCK="${WORK}/lock"

step() { printf '\n== %s\n' "$1"; }
fail() { printf 'FAILED: %s\n' "$1" >&2; exit 1; }
site() { docker compose --env-file "$OZENO_DEMO_SETTINGS" --file docker-compose.demo.yml --project-name "$PROJECT" "$@"; }
sql() { site exec -T postgres psql -U ozeno -d ozeno -Atc "$1"; }
volumes() { docker volume ls --quiet; }
has_volume() { grep -Fxq -- "$1" <<<"$(volumes)"; }

for name in "$VOLUME" "$NEIGHBOUR"; do
  if has_volume "$name"; then fail "The volume ${name} exists already. Remove what an earlier run left first."; fi
done

cleanup() {
  status=$?
  if [ "$status" -ne 0 ]; then
    site logs --no-color --tail 40 ozeno migrate 2>/dev/null || true
  fi
  docker rm --force "$HOLDER" "$STRANGER" >/dev/null 2>&1 || true
  site down --volumes >/dev/null 2>&1 || true
  docker volume rm "$NEIGHBOUR" >/dev/null 2>&1 || true
  rm -rf "$WORK"
  exit "$status"
}
trap cleanup EXIT

write_settings() {
  cat >"$OZENO_DEMO_SETTINGS" <<EOF
POSTGRES_PASSWORD=$(openssl rand -hex 24)
OZENO_APP_PASSWORD=$(openssl rand -hex 24)
OZENO_DEMO_SECRET=$1
OZENO_PUBLIC_ORIGIN=${ORIGIN}
OZENO_DEMO_PORT=${PORT}
EOF
}

# ask METHOD PATH [JSON]: as the proxy passes it on. Leaves the status in $code, the body and headers in files.
# The cookie is carried by hand: it is marked Secure, and there is no HTTPS here.
COOKIE=""
ask() {
  local args=(--silent --show-error --output "${WORK}/body" --dump-header "${WORK}/headers" --write-out '%{http_code}'
    --request "$1" --header "Origin: ${ORIGIN}" --header "X-Forwarded-For: 203.0.113.7")
  if [ -n "$COOKIE" ]; then args+=(--header "Cookie: ${COOKIE}"); fi
  if [ -n "${3:-}" ]; then args+=(--header "Content-Type: application/json" --data "$3"); fi
  code="$(curl "${args[@]}" "${BASE}$2")"
}
take_cookie() {
  COOKIE="$(sed -n 's/^[Ss]et-[Cc]ookie: \(ozeno_session=[^;]*\);.*/\1/p' "${WORK}/headers")"
  [ -n "$COOKIE" ] || fail "The answer set no session cookie."
}
# Who the cookie is, as "sari kr-...". Fails on any status but 200.
who() {
  ask GET /api/v1/auth/me
  [ "$code" = "200" ] || fail "Reading the session answered ${code}."
  jq -r '(.user.email | split("@")[0]) + " " + .memberships[0].companyId' "${WORK}/body"
}

step "1. Nothing starts without a usable secret"
for secret in "" "$(openssl rand -hex 31)" "not-a-secret-but-long-enough-to-be-one-if-nobody-looked-at-it-closely"; do
  write_settings "$secret"
  for script in demo-pool demo-reset; do
    if "./scripts/${script}.sh" >"${WORK}/out" 2>&1; then fail "${script}.sh ran with an unusable secret."; fi
  done
done
if has_volume "$VOLUME"; then fail "A refused run created the demo's volume."; fi

step "2. Who gets what, and who can reach the server (SITE-08)"
write_settings "$(openssl rand -hex 32)"
site config --format json >"${WORK}/config"
jq -e '.services | keys == ["migrate", "ozeno", "postgres"]' "${WORK}/config" >/dev/null || fail "The demo site runs other services than the three."
jq -e '.services.ozeno.environment | (has("DATABASE_OWNER_URL") or has("POSTGRES_PASSWORD") or has("OZENO_APP_PASSWORD")) | not' "${WORK}/config" >/dev/null \
  || fail "The server receives a login it must not have."
OWNER_PASSWORD="$(sed -n 's/^POSTGRES_PASSWORD=//p' "$OZENO_DEMO_SETTINGS")"
jq -e --arg owner "$OWNER_PASSWORD" '[.services.ozeno | .. | strings | select(contains($owner))] == []' "${WORK}/config" >/dev/null \
  || fail "The owner's password reaches the server."
jq -e '[.services[].ports // [] | .[] | .host_ip] == ["127.0.0.1"]' "${WORK}/config" >/dev/null || fail "A port is open to other machines."
jq -e '.services.ozeno.environment | .OZENO_TRUSTED_PROXIES == "1" and .OZENO_PUSH == "off"' "${WORK}/config" >/dev/null || fail "The server trusts another number of proxies, or may push."

step "3. Start the site with the reset, beside another installation's volume"
docker volume create "$NEIGHBOUR" >/dev/null
# What the shell has set must not win over the settings file, nor point the script at another installation.
COMPOSE_PROJECT_NAME="ozeno-somewhere-else" COMPOSE_FILE="docker-compose.yml" OZENO_DEMO_SECRET="" ./scripts/demo-reset.sh --build
has_volume "$VOLUME" || fail "The site did not start in its own project."
ask GET /api/v1/demo
[ "$code" = "200" ] || fail "The demo does not answer (status ${code})."
grep -qi '^x-robots-tag: noindex' "${WORK}/headers" || fail "The answers may be indexed."

step "4. A visitor comes too early, and the pool builds a company"
ask POST /api/v1/demo/start '{"as":"sari"}'
[ "$code" = "503" ] || fail "Starting with no company ready answered ${code}."
answer="$(./scripts/demo-pool.sh --keep 1)"
[[ "$answer" == *"Demo pool: 1 ready, 1 built in this run"* ]] || fail "The pool built no company: ${answer}"

step "5. A pool run that finds the lock taken builds nothing"
answer="$(flock "$OZENO_DEMO_LOCK" ./scripts/demo-pool.sh --keep 2)"
[[ "$answer" == *"Nothing was done."* ]] || fail "The pool ran although the lock was taken: ${answer}"
[ "$(sql "SELECT ozeno_auth.demo_spares()")" = "1" ] || fail "The pool built a company although the lock was taken."

step "6. The visitor starts as the owner and becomes the accountant"
ask POST /api/v1/demo/start '{"as":"sari"}'
[ "$code" = "200" ] || fail "Starting answered ${code}: $(head -c 300 "${WORK}/body")"
take_cookie
me="$(who)"
[[ "$me" == "sari kr-"* ]] || fail "The visitor is not the owner of a demo company, but: ${me}"
COMPANY="${me#* }"
ask POST /api/v1/demo/switch '{"as":"budi"}'
[ "$code" = "200" ] || fail "Switching answered ${code}."
take_cookie
me="$(who)"
[ "$me" = "budi ${COMPANY}" ] || fail "After switching, the visitor is: ${me}"

step "7. A reset that cannot remove the volume ends with an error, and the site stays up as it was"
docker run --detach --name "$HOLDER" --volume "${VOLUME}:/held:ro" --entrypoint sleep \
  "$(jq -r '.services.postgres.image' "${WORK}/config")" 600 >/dev/null
if ./scripts/demo-reset.sh >"${WORK}/out" 2>&1; then fail "The reset reported success with its volume still there."; fi
grep -q "NOT RESET: the demo site is up" "${WORK}/out" || fail "The failed reset does not say so: $(tail -3 "${WORK}/out")"
[ "$(who)" = "budi ${COMPANY}" ] || fail "After a failed reset, the visitor is somewhere else."
docker rm --force "$HOLDER" >/dev/null

step "8. Nothing is touched while another installation runs under the same project name"
docker run --detach --name "$STRANGER" --label "com.docker.compose.project=${PROJECT}" \
  --label "com.docker.compose.project.config_files=/srv/${PROJECT}/docker-compose.yml" --label "com.docker.compose.service=postgres" \
  --entrypoint sleep "$(jq -r '.services.postgres.image' "${WORK}/config")" 600 >/dev/null
if ./scripts/demo-reset.sh >"${WORK}/out" 2>&1; then fail "The reset ran beside another installation of the same name."; fi
grep -q "Another installation runs under the project name" "${WORK}/out" || fail "The refusal does not say why: $(tail -3 "${WORK}/out")"
[ "$(docker inspect --format '{{.State.Running}}' "$STRANGER")" = "true" ] || fail "The other installation's container was stopped."
[ "$(who)" = "budi ${COMPANY}" ] || fail "The refused reset changed the demo site."
docker rm --force "$STRANGER" >/dev/null

step "9. The reset waits for a pool run to end, then removes everything"
flock "$OZENO_DEMO_LOCK" sleep 8 &
sleep 1
./scripts/demo-reset.sh >"${WORK}/out" 2>&1 &
RESET=$!
sleep 4
[ "$(who)" = "budi ${COMPANY}" ] || fail "The reset did not wait for the lock."
if grep -q "Taking the demo site down" "${WORK}/out"; then fail "The reset began although the lock was taken."; fi
wait "$RESET" || fail "The reset failed: $(tail -3 "${WORK}/out")"
ask GET /api/v1/auth/me
[ "$code" = "401" ] || fail "The visitor's session outlived the reset (status ${code})."
[ "$(sql "SELECT (SELECT count(*) FROM ozeno.companies) + (SELECT count(*) FROM ozeno_auth.users) + (SELECT count(*) FROM ozeno_auth.sessions) + (SELECT count(*) FROM ozeno_auth.demo_sandboxes)")" = "0" ] \
  || fail "Something is left after the reset."
has_volume "$NEIGHBOUR" || fail "The reset removed another installation's volume."

step "10. One pool run later, a visitor gets a new company"
./scripts/demo-pool.sh --keep 1
COOKIE=""
ask POST /api/v1/demo/start '{"as":"rina"}'
[ "$code" = "200" ] || fail "After the reset, starting answered ${code}."
take_cookie
me="$(who)"
[[ "$me" == "rina kr-"* && "$me" != *"$COMPANY" ]] || fail "After the reset, the visitor is: ${me}"

printf '\nThe demo site works.\n'
