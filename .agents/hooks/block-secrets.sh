#!/usr/bin/env bash
# Antigravity PreToolUse Secret Guard for Ozeno (Public Repo)
# Blocks accidental reads, writes, or shell dumps of .env files or private keys.
set -euo pipefail

PAYLOAD="$(cat)"

if printf '%s' "$PAYLOAD" | grep -Eqi '(\.env($|[^a-zA-Z0-9_-])|\.env\.(local|prod|production|staging|dev)|\.pem"|\.key"|\.p12"|id_rsa|id_ed25519)'; then
  # Allow .env.example explicitly
  if printf '%s' "$PAYLOAD" | grep -Eqi '\.env\.example'; then
    printf '{"decision":"allow"}\n'
    exit 0
  fi
  printf '{"decision":"deny","reason":"Blocked by Ozeno secret-guard hook: never read, write, or print .env or private key files in this public repository."}\n'
  exit 0
fi

printf '{"decision":"allow"}\n'
exit 0
