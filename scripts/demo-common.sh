# Shared by demo-pool.sh and demo-reset.sh, which source it. See docs/demo-site.md.
# Both work on one Compose file and one project, named here, and take one lock. Nothing in the caller's
# surroundings (COMPOSE_FILE, COMPOSE_PROJECT_NAME, another installation's settings) can point them elsewhere.

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SETTINGS="${OZENO_DEMO_SETTINGS:-/etc/ozeno-demo/settings}"
# Beside the settings, where only root can enter. In a public folder any account could hold the lock.
LOCK="${OZENO_DEMO_LOCK:-$(dirname "$SETTINGS")/lock}"
# The smoke test has a project of its own, so that it cannot remove a demo site on the same machine.
PROJECT="ozeno-demo${OZENO_DEMO_SUFFIX:+-${OZENO_DEMO_SUFFIX}}"
VOLUME="${PROJECT}_ozeno_demo_data"

fail() { printf '%s\n' "$1" >&2; exit 1; }

# The settings come from the file alone: what the shell has set would win over it.
compose() {
  env -u POSTGRES_PASSWORD -u OZENO_APP_PASSWORD -u OZENO_DEMO_SECRET -u OZENO_PUBLIC_ORIGIN -u OZENO_DEMO_PORT \
    docker compose --env-file "$SETTINGS" --file "${ROOT}/docker-compose.demo.yml" --project-name "$PROJECT" "$@"
}

[[ "$PROJECT" =~ ^ozeno-demo(-[a-z0-9]+)?$ ]] || fail "OZENO_DEMO_SUFFIX may hold lower-case letters and digits only."
command -v flock >/dev/null || fail "flock is missing. It is part of util-linux."
[ -r "$SETTINGS" ] || fail "The settings file ${SETTINGS} cannot be read. docs/demo-site.md says what it holds."

# Checked before anything is touched: with an unusable secret the site would not come back after a reset.
config="$(compose config)" || fail "The demo site's settings are not complete."
usable='OZENO_DEMO_SECRET: "?([0-9a-fA-F]{2}){32,}"?'$'\n'
[[ "$config" =~ $usable ]] || fail "OZENO_DEMO_SECRET must be 64 or more hexadecimal characters."
unset config usable

# The ordinary docker-compose.yml, run in a folder called like this project, would share its name. Taking this
# project down would then take that installation's containers down as well.
others="$(docker ps --all --filter "label=com.docker.compose.project=${PROJECT}" --format '{{.Label "com.docker.compose.project.config_files"}}')" \
  || fail "Docker does not answer."
while IFS= read -r file; do
  [[ -z "$file" || "$file" == */docker-compose.demo.yml ]] || fail "Another installation runs under the project name ${PROJECT} (${file}). Nothing was done."
done <<<"$others"
unset others file

# One lock for the pool and the reset. It is held until the script ends.
exec 9>>"$LOCK" || fail "The lock file ${LOCK} cannot be written."
