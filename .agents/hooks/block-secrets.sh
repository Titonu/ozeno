#!/usr/bin/env bash
# Secret guard for Ozeno (public repo), run before a tool call by Antigravity (.agents/hooks.json)
# and by Claude Code (.claude/settings.json, which passes "claude").
# Stops accidental reads, writes or shell dumps of .env files and private keys. It is an early warning,
# not a sandbox: a recursive search or a disguised file name still gets past it.
# Cases: bash .agents/hooks/block-secrets.test.sh
set -euo pipefail

CLIENT="${1:-antigravity}"
REASON="Blocked by the Ozeno secret guard: never read, write or print .env or private key files in this public repository. Use .env.example, or ask the founder."
TEXT="$(cat)"

# Claude sends whole file contents and session paths too, so check only the paths and the command.
# Without jq, or with an unexpected payload, check everything.
if [ "$CLIENT" = claude ] && FIELDS="$(printf '%s' "$TEXT" | jq -er '
    .tool_input | [.file_path, .notebook_path, .path, .glob, .command] | map(strings | . + "\"") | join("\n")
  ' 2>/dev/null)"; then
  TEXT="$FIELDS"
fi

# Take out the names that are safe, then look at what is left. A longer name such as .env.example.local stays.
# No grep -q: it stops reading early, and with pipefail a large payload would then count as no match.
if printf '%s' "$TEXT" | tr '[:upper:]' '[:lower:]' |
  sed -E -e 's/(process|import\.meta)\.env($|[^a-z0-9_-])/ \2/g' -e 's/\.env\.example($|[^]a-z0-9_.*?{[-])/ \1/g' |
  grep -E '(\.env($|[^a-z0-9_-])|\.(pem|p12)($|[^a-z0-9_-])|\.key"|id_rsa|id_ed25519)' >/dev/null; then
  if [ "$CLIENT" = claude ]; then
    printf '%s\n' "$REASON" >&2
    exit 2
  fi
  printf '{"decision":"deny","reason":"%s"}\n' "$REASON"
  exit 0
fi

# Claude gets no answer here, so its normal permission rules still apply.
if [ "$CLIENT" != claude ]; then
  printf '{"decision":"allow"}\n'
fi
