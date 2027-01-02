#!/usr/bin/env bash
# Follows docs/self-hosting.md on a clean checkout and fails if any step of it does not work.
# See specs/self-hosting-guide.spec.md section 6. The commands here and in the guide are the same text;
# scripts/check-self-hosting-guide.mjs compares them.
#
# It runs under its own Compose project and port, so it never touches another Ozeno on the same machine.
# It needs docker, curl and jq. It writes .env and refuses to run if one exists.
set -euo pipefail
cd "$(dirname "$0")/.."

export COMPOSE_PROJECT_NAME="ozeno-smoke"
export OZENO_PORT="${OZENO_SMOKE_PORT:-4199}"
export OZENO_PUBLIC_ORIGIN="http://localhost:${OZENO_PORT}"
# The runner has no HTTPS. This is the only place that turns Secure cookies off.
export OZENO_INSECURE_COOKIES="true"

BASE="http://localhost:${OZENO_PORT}"
WORK="$(mktemp -d)"
JAR="${WORK}/cookies"
OWNER_EMAIL="owner@example.com"

step() { printf '\n== %s\n' "$1"; }
fail() { printf 'FAILED: %s\n' "$1" >&2; exit 1; }

if [ -e .env ]; then
  fail ".env already exists. Run this on a clean checkout, so that it cannot overwrite your settings."
fi

cleanup() {
  status=$?
  if [ "$status" -ne 0 ]; then
    docker compose logs --no-color --tail 40 ozeno migrate 2>/dev/null || true
  fi
  docker compose down --volumes --remove-orphans >/dev/null 2>&1 || true
  rm -f .env ozeno-backup.dump ozeno-audit-head.jsonl
  rm -rf "$WORK"
  exit "$status"
}
trap cleanup EXIT

# Letters and digits only, because the passwords are placed inside URLs. Never printed.
secret() { LC_ALL=C tr -dc 'A-Za-z0-9' </dev/urandom | head -c 32 || true; }
OWNER_PASSWORD="$(secret)"

wait_healthy() {
  for _ in $(seq 1 60); do
    if curl --silent --fail "${BASE}/api/v1/health" >"${WORK}/health" 2>/dev/null; then
      jq -e '.status == "ok" and .postgres == "ok"' "${WORK}/health" >/dev/null && return 0
    fi
    sleep 2
  done
  fail "The API did not become healthy within two minutes."
}

# api METHOD PATH [JSON]: a signed-in request. Prints the body; fails on any status but 200.
api() {
  local method="$1" path="$2" body="${3:-}" code
  local args=(--silent --show-error --output "${WORK}/body" --write-out '%{http_code}' --cookie "$JAR" --cookie-jar "$JAR"
    --request "$method" --header "X-Tenant-Id: main" --header "X-Company-Id: hq" --header "Origin: ${BASE}")
  if [ -n "$body" ]; then
    args+=(--header "Content-Type: application/json" --data "$body")
  fi
  code="$(curl "${args[@]}" "${BASE}${path}")"
  if [ "$code" != "200" ]; then
    fail "${method} ${path} answered ${code}: $(head -c 400 "${WORK}/body")"
  fi
  cat "${WORK}/body"
}

sign_in() {
  rm -f "$JAR"
  api POST /api/v1/auth/login "$(jq -n --arg email "$OWNER_EMAIL" --arg password "$OWNER_PASSWORD" '{email: $email, password: $password}')" >/dev/null
  api GET /api/v1/auth/me >/dev/null
}

# Writes .env the way the guide says: copy the example, then replace both passwords.
write_env() {
  cp .env.example .env
  sed -i.bak -e "s/REPLACE_WITH_OWNER_PASSWORD/$(openssl rand -hex 24)/" \
  -e "s/REPLACE_WITH_APP_PASSWORD/$(openssl rand -hex 24)/" .env && rm .env.bak
  if grep -c REPLACE_WITH .env >/dev/null; then
    fail "A placeholder password is still in .env."
  fi
}

step "1. Write .env with two generated passwords"
write_env

step "2. Start Ozeno and wait for the health check"
docker compose up -d --build
wait_healthy
# Docker marks a container healthy a few seconds after the API first answers.
for _ in $(seq 1 30); do
  [ "$(docker compose ps --format '{{.Service}} {{.Health}}' | sort | tr '\n' ',')" = "ozeno healthy,postgres healthy," ] && break
  sleep 2
done
docker compose ps
[ "$(docker compose ps --format '{{.Service}} {{.Health}}' | sort | tr '\n' ',')" = "ozeno healthy,postgres healthy," ] \
  || fail "docker compose ps does not show ozeno and postgres as healthy, and nothing else."

step "3. Create the company and its owner"
printf '%s\n' "$OWNER_PASSWORD" | docker compose run --rm migrate ./apps/server/node_modules/.bin/tsx apps/server/src/admin.ts \
  create-company --tenant main --company hq --name "My Company" \
  --currency USD --scale 2 --email owner@example.com

step "4. Sign in as the owner"
sign_in

code="$(curl --silent --output /dev/null --write-out '%{http_code}' --header "Host: elsewhere.example" "${BASE}/")"
[ "$code" = "421" ] || fail "A request for another host name was answered (status ${code})."

step "5. Set up the company"
MONTH="$(date -u +%Y-%m)"
api POST /api/v1/actions/company.setup "$(jq -n --arg month "$MONTH" '{firstMonth: $month, warehouseCode: "MAIN", warehouseName: "Main warehouse"}')" >/dev/null

# The company as the app reads it when it opens, and the audit log checked from its first entry to its last.
read_company() {
  api GET /api/v1/workspace >"${WORK}/workspace"
  api GET /api/v1/audit-log/check >"${WORK}/log"
}
# How many entries the log holds: the number of the last one, when every one holds.
log_length() {
  jq -e '.valid == true' "${WORK}/log" >/dev/null || fail "$1"
  jq '.checkedUpTo' "${WORK}/log"
}

step "6. Read the company and check its audit log"
read_company
jq -e '.role == "owner" and (.accounts | length) >= 14' "${WORK}/workspace" >/dev/null \
  || fail "The workspace does not show the new company's accounts."
EVENTS_BEFORE="$(log_length "The audit log of the new company does not verify.")"
api GET "/api/v1/audit-log?limit=1" >"${WORK}/newest"
[ "$(jq '.rows[0].seq' "${WORK}/newest")" -eq "$EVENTS_BEFORE" ] || fail "The newest entry of the audit log is not the last one that was checked."
BANK="$(jq -r '.accounts[] | select(.code == "1000") | .id' "${WORK}/workspace")"
EQUITY="$(jq -r '.accounts[] | select(.code == "3000") | .id' "${WORK}/workspace")"

post_journal() {
  api POST /api/v1/actions/accounting.journal.post "$(jq -n --arg date "$(date -u +%Y-%m-%d)" --arg memo "$1" --arg bank "$BANK" --arg equity "$EQUITY" \
    '{entryDate: $date, memo: $memo, lines: [{accountId: $bank, side: "debit", amountMinor: "100000"}, {accountId: $equity, side: "credit", amountMinor: "100000"}]}')" >/dev/null
}
post_journal "Owner's first deposit"

step "7. Keep the heads of the audit log, and back up the database"
docker compose run --rm -T migrate ./apps/server/node_modules/.bin/tsx apps/server/src/admin.ts \
  audit-head > ozeno-audit-head.jsonl
[ -s ozeno-audit-head.jsonl ] || fail "The file with the heads of the audit log is empty."
docker compose exec -T postgres pg_dump -U ozeno -d ozeno --format=custom > ozeno-backup.dump
[ -s ozeno-backup.dump ] || fail "The backup file is empty."

step "8. Stop, start again, and sign in"
docker compose down
docker compose up -d
wait_healthy
sign_in
read_company
EVENTS_KEPT="$(log_length "The audit log does not verify after a restart.")"
[ "$EVENTS_KEPT" -gt "$EVENTS_BEFORE" ] || fail "The journal entry is missing after a restart."

step "9. Remove the data, start again, and restore the backup"
docker compose down --volumes
# A restore onto a new machine has other passwords in .env. Prove that they need not match.
write_env
docker compose up -d --build
wait_healthy
docker compose stop ozeno
docker compose exec -T postgres dropdb -U ozeno --maintenance-db=postgres ozeno
docker compose exec -T postgres createdb -U ozeno --maintenance-db=postgres ozeno
docker compose exec -T postgres pg_restore -U ozeno -d ozeno --exit-on-error < ozeno-backup.dump
docker compose up -d
wait_healthy

step "10. The restored install works"
sign_in
read_company
jq -e '.role == "owner" and (.accounts | length) >= 14' "${WORK}/workspace" >/dev/null \
  || fail "After the restore, the workspace does not show the same company."
[ "$(log_length "After the restore, the audit log does not verify.")" -eq "$EVENTS_KEPT" ] || fail "After the restore, the audit log has a different length."
again="$(docker compose run --rm -T migrate ./apps/server/node_modules/.bin/tsx apps/server/src/admin.ts \
  audit-head)"
[ "$again" = "$(cat ozeno-audit-head.jsonl)" ] || fail "After the restore, the heads of the audit log are not the ones that were kept."
kept="$(docker compose run --rm -T migrate ./apps/server/node_modules/.bin/tsx apps/server/src/admin.ts \
  verify-audit --expect - < ozeno-audit-head.jsonl)"
[[ "$kept" == *"main/hq: "*" is the one in the kept file"* ]] || fail "After the restore, the audit log was not compared with the heads that were kept."
# The last character of each fingerprint is changed, so the file is still one that can be read.
refused="$(sed -e 's/0","at"/X","at"/' -e 's/[1-9a-f]","at"/0","at"/' -e 's/X","at"/1","at"/' ozeno-audit-head.jsonl | docker compose run --rm -T migrate ./apps/server/node_modules/.bin/tsx apps/server/src/admin.ts \
  verify-audit --expect - 2>&1)" && fail "verify-audit accepted heads that are not those of this log."
[[ "$refused" == *"is not the one in the kept file"* ]] || fail "verify-audit failed for another reason: ${refused}"
post_journal "Entry posted after the restore"
read_company
[ "$(log_length "The audit chain is broken by a posting after the restore.")" -gt "$EVENTS_KEPT" ] || fail "The posting after the restore is not in the audit log."

step "11. Memory and disk of this small install"
docker stats --no-stream --format '{{.Name}}: {{.MemUsage}}' "$(docker compose ps -q ozeno)" "$(docker compose ps -q postgres)"
docker compose exec -T postgres du -sh /var/lib/postgresql/data

step "12. Reset the owner's password from the terminal"
OLD_PASSWORD="$OWNER_PASSWORD"
OWNER_PASSWORD="$(secret)"
printf '%s\n' "$OWNER_PASSWORD" | docker compose run --rm migrate ./apps/server/node_modules/.bin/tsx apps/server/src/admin.ts \
  reset-password --email owner@example.com
sign_in
code="$(curl --silent --output /dev/null --write-out '%{http_code}' --header "Origin: ${BASE}" --header "Content-Type: application/json" \
  --data "$(jq -n --arg email "$OWNER_EMAIL" --arg password "$OLD_PASSWORD" '{email: $email, password: $password}')" "${BASE}/api/v1/auth/login")"
[ "$code" = "401" ] || fail "The old password still signs in after a reset (status ${code})."

step "13. Remove the key and the devices for notifications"
answer="$(docker compose run --rm migrate ./apps/server/node_modules/.bin/tsx apps/server/src/admin.ts \
  reset-push)"
[[ "$answer" == *"Removed the key for notifications and 0 subscriptions"* ]] || fail "reset-push did not say what it removed."

step "14. Create the demo company"
DEMO_PASSWORD="$(secret)"
# The answer is kept whole before it is searched: the command prints two lines, and a search that stops
# at the first would close the pipe on the second and fail the step.
answer="$(printf '%s\n' "$DEMO_PASSWORD" | docker compose run --rm migrate ./apps/server/node_modules/.bin/tsx apps/server/src/admin.ts \
  create-demo)"
[[ "$answer" == *"demo/kayu-raya: built"* ]] || fail "The demo company was not built."
answer="$(docker compose run --rm migrate ./apps/server/node_modules/.bin/tsx apps/server/src/admin.ts \
  create-demo < /dev/null)"
[[ "$answer" == *"demo/kayu-raya: already-present"* ]] || fail "A second run of create-demo did not leave the demo company alone."
code="$(curl --silent --output /dev/null --write-out '%{http_code}' --header "Origin: ${BASE}" --header "Content-Type: application/json" \
  --data "$(jq -n --arg password "$DEMO_PASSWORD" '{email: "budi@kayuraya.example", password: $password}')" "${BASE}/api/v1/auth/login")"
[ "$code" = "200" ] || fail "The demo company's accountant cannot sign in (status ${code})."

printf '\nThe self-hosting guide works.\n'
