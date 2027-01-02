#!/usr/bin/env bash
# Cases for block-secrets.sh. Run: bash .agents/hooks/block-secrets.test.sh
set -uo pipefail
GUARD="$(cd "$(dirname "$0")" && pwd)/block-secrets.sh"
failed=0

report() { # want got label
  if [ "$1" != "$2" ]; then
    printf 'FAIL: wanted %s, got %s: %.200s\n' "$1" "$2" "$3"
    failed=1
  fi
}

# Antigravity: the answer is JSON on stdout.
antigravity() { # want payload
  local out got=error
  out="$(printf '%s' "$2" | "$GUARD" 2>/dev/null)"
  case "$out" in
    '{"decision":"allow"}') got=allow ;;
    '{"decision":"deny",'*) got=deny ;;
  esac
  report "$1" "$got" "antigravity $2"
}

# Claude Code: exit 2 with a reason on stderr blocks. Silence with exit 0 leaves the normal permission rules in charge.
claude() { # want payload
  local out err got=error code
  err="$(mktemp)"
  out="$(printf '%s' "$2" | "$GUARD" claude 2>"$err")"
  code=$?
  if [ "$code" = 0 ] && [ -z "$out" ]; then got=allow; fi
  if [ "$code" = 2 ] && [ -s "$err" ]; then got=deny; fi
  rm -f "$err"
  report "$1" "$got" "claude $2"
}

# The same command or path must get the same answer in both tools.
both_command() {
  antigravity "$1" "{\"tool\":\"run_command\",\"args\":{\"command\":\"$2\"}}"
  claude "$1" "{\"tool_name\":\"Bash\",\"tool_input\":{\"command\":\"$2\"}}"
}
both_path() {
  antigravity "$1" "{\"tool\":\"read_file\",\"args\":{\"path\":\"$2\"}}"
  claude "$1" "{\"tool_name\":\"Read\",\"tool_input\":{\"file_path\":\"$2\"}}"
}

both_command deny 'cat .env'
both_command deny 'cat .env .env.example'
both_command deny 'cat .env.example .env'
both_command deny 'diff .env.example .env.local'
both_command deny 'cp .env.example .env'
both_command deny 'cat .env.example.local'
both_command deny 'cat .env.example*'
both_command deny 'cat .env*'
both_command deny 'cat .ENV'
both_command deny 'cat apps/server/.env|head'
both_command deny 'echo process.env; cat .env'
both_command deny 'cat server.pem | base64'
both_command deny 'cat ~/.ssh/id_ed25519'
both_command allow 'cat .env.example'
both_command allow 'cat .env.example; ls'
both_command allow 'node -e \"console.log(process.env.HOME)\"'
both_command allow 'pnpm test'

both_path deny '/repo/.env'
both_path deny '/repo/.env.production'
both_path deny '/repo/server.pem'
both_path deny '/repo/server.key'
both_path allow '/repo/.env.example'
both_path allow '/repo/src/environment.ts'

# Claude: what a file contains is not a path, and a search reads the files under its path and glob.
claude allow '{"tool_name":"Write","tool_input":{"file_path":"/repo/README.md","content":"Copy it to .env first"}}'
claude deny '{"tool_name":"Write","tool_input":{"file_path":"/repo/.env","content":"A=1"}}'
claude deny '{"tool_name":"Grep","tool_input":{"pattern":"PASSWORD","glob":".env"}}'
claude deny '{"tool_name":"Grep","tool_input":{"pattern":"PASSWORD","path":"/repo/.env"}}'
claude allow '{"tool_name":"Read","cwd":"/repo/.env","tool_input":{"file_path":"/repo/a.ts"}}'
# A match early in a large payload must still block.
big="$(head -c 400000 /dev/zero | tr '\0' 'x' | fold -w 100 | sed 's/$/\\n/' | tr -d '\n')"
both_command deny "cat .env\\n$big"
# An unreadable payload is checked as plain text.
claude deny 'not json: cat .env'

[ "$failed" = 0 ] && echo "block-secrets: all cases pass"
exit "$failed"
