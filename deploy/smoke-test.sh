#!/usr/bin/env bash
# Checks the web version of Claude Agent Runner from the outside, without changing anything in it (it signs in and
# out once, makes, uses and removes one access token for Claude Code, and never prints the password or the token).
#   /opt/agent-runner/deploy/smoke-test.sh                                   the container on this server, as root
#   BASE=https://agents.example.com /opt/agent-runner/deploy/smoke-test.sh   the public address (from anywhere)
# Prints one line per check and exits with the number of failed checks (0: everything works).
# For tests: RESOLVE=127.0.0.1 sends the requests for BASE's host name to that address; INSECURE=1 accepts a test
# certificate.
set -uo pipefail

# The port and the data folder chosen with deploy/run.sh (readable as root on the server).
# shellcheck source=deploy/config.sh
. "$(dirname "$0")/config.sh"
load_config
BASE="${BASE:-http://127.0.0.1:${PORT:-4280}}"
HOST_HEADER="${HOST_HEADER:-}"
PASSWORD_FILE="${PASSWORD_FILE:-${DATA:-/var/lib/agent-runner}/app/initial-password.txt}"
curl_extra=()
if [ -n "${RESOLVE:-}" ]; then
  base_host="${BASE#*://}"
  base_host="${base_host%%[:/]*}"
  base_port=443
  case "$BASE" in http://*) base_port=80 ;; esac
  curl_extra+=(--resolve "$base_host:$base_port:$RESOLVE")
fi
if [ "${INSECURE:-}" = 1 ]; then curl_extra+=(-k); fi

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
body="$work/body"
headers="$work/headers"
failed=0

# req METHOD PATH [curl options]: prints the HTTP status; the body and headers land in $body and $headers.
req() {
  local method="$1" path="$2"
  shift 2
  local args=(-s -o "$body" -D "$headers" -w '%{http_code}' -X "$method" ${curl_extra[@]+"${curl_extra[@]}"})
  if [ -n "$HOST_HEADER" ]; then args+=(-H "Host: $HOST_HEADER" -H "X-Forwarded-Proto: https"); fi
  curl "${args[@]}" "$@" "$BASE$path" || echo 000
}
check() {
  if [ "$3" = "$2" ]; then
    echo "OK    $1"
  else
    echo "FAIL  $1 (expected $2, got $3)"
    failed=$((failed + 1))
  fi
}
has() { grep -q -- "$1" "$2" && echo yes || echo no; }
header() { awk -v name="$1" 'tolower($1) == tolower(name) ":" { sub(/\r$/, ""); print $2 }' "$headers" | tail -1; }
password_json() {
  if command -v python3 >/dev/null 2>&1; then
    python3 -c 'import json, sys; print(json.dumps({"password": open(sys.argv[1]).read().strip()}))' "$1"
  else
    node -e 'const fs = require("fs"); console.log(JSON.stringify({ password: fs.readFileSync(process.argv[1], "utf8").trim() }))' "$1"
  fi
}
token_header() {
  if command -v python3 >/dev/null 2>&1; then
    python3 -c 'import json, sys; t = json.load(open(sys.argv[1])); open(sys.argv[2], "w").write("Authorization: Bearer %s\n" % t["token"]); print(t["id"])' "$1" "$2"
  else
    # shellcheck disable=SC2016 # The template literal belongs to JavaScript.
    node -e 'const fs = require("fs"); const t = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); fs.writeFileSync(process.argv[2], `Authorization: Bearer ${t.token}\n`); console.log(t.id)' "$1" "$2"
  fi
}

echo "Checking $BASE"
check "the health check answers" 200 "$(req GET /api/ping)"
check "the health check names the app" yes "$(has '"claude-agent-runner"' "$body")"
check "the health check reveals nothing about the server" no "$(has '"root"' "$body")"
check "the app asks visitors to sign in first" 302 "$(req GET /)"
check "... on the sign-in page" /login "$(header location)"
check "the sign-in page loads" 200 "$(req GET /login)"
check "the sign-in page shows its text" yes "$(has 'Sign in to Subcrew' "$body")"
check "the API is locked without signing in" 401 "$(req GET /api/projects)"
check "live updates are locked without signing in" 401 "$(req GET /api/events)"
check "the agents' memory service does not answer from outside" 404 "$(req POST /mcp/x)"
MCP_TYPES=(-H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream')
check "Claude Code's address needs an access token" 401 "$(req POST /api/mcp "${MCP_TYPES[@]}" --data '{"jsonrpc":"2.0","id":1,"method":"tools/list"}')"
check "a wrong password is refused" 401 "$(req POST /api/login -H 'Content-Type: application/json' --data '{"password":"definitely not the password"}')"

if [ -r "$PASSWORD_FILE" ]; then
  # The password goes to curl through a pipe, so it never shows up in the list of running programs.
  status="$(password_json "$PASSWORD_FILE" | req POST /api/login -H 'Content-Type: application/json' --data-binary @-)"
  check "the right password signs in" 200 "$status"
  cookie="$(header set-cookie | cut -d';' -f1)"
  check "signing in gives a session cookie" yes "$(case "$cookie" in ar_session=?*) echo yes ;; *) echo no ;; esac)"
  check "the session cookie is HttpOnly and Secure" yes "$(grep -i '^set-cookie:' "$headers" | grep -qi 'httponly' && grep -i '^set-cookie:' "$headers" | grep -qi 'secure' && echo yes || echo no)"
  check "signed in, the API works" 200 "$(req GET /api/state -H "Cookie: $cookie")"
  check "the app runs as the web version" yes "$(has '"server_mode":true' "$body")"
  check "signed in, the app's page loads" 200 "$(req GET / -H "Cookie: $cookie")"
  # An access token for Claude Code: made, used once, removed again. curl reads it from a file, so it never shows up
  # in the list of running programs.
  check "an access token for Claude Code can be made" 200 "$(req POST /api/access-tokens -H "Cookie: $cookie" -H 'Content-Type: application/json' --data '{"name":"smoke test"}')"
  token_header "$body" "$work/auth" > "$work/token-id" 2>/dev/null
  check "with it, Claude Code's tools answer" 200 "$(req POST /api/mcp -H @"$work/auth" "${MCP_TYPES[@]}" --data '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"status","arguments":{}}}')"
  check "... from the web version" yes "$(has 'web version' "$body")"
  check "the token can be removed" 200 "$(req DELETE "/api/access-tokens/$(cat "$work/token-id")" -H "Cookie: $cookie")"
  check "a removed token no longer works" 401 "$(req POST /api/mcp -H @"$work/auth" "${MCP_TYPES[@]}" --data '{"jsonrpc":"2.0","id":1,"method":"tools/list"}')"
  check "signing out works" 200 "$(req POST /api/logout -H "Cookie: $cookie")"
  check "after signing out the session is over" 401 "$(req GET /api/projects -H "Cookie: $cookie")"
else
  echo "SKIP  signing in: $PASSWORD_FILE cannot be read here (run as root on the server, or set PASSWORD_FILE)"
fi

if [ "${SKIP_AGENT_CHECK:-0}" != 1 ] && [ "${BASE%/}" = "http://127.0.0.1:${PORT:-4280}" ]; then
  result=0
  docker exec "${NAME:-agent-runner}" node src/cli.js agent-check --changed || result=$?
  case "$result" in
    0) echo "OK    changed agents replied" ;;
    2) echo "SKIP  no available agents need checking" ;;
    *) echo "FAIL  agent check"; failed=$((failed + 1)) ;;
  esac
fi

echo
if [ "$failed" -eq 0 ]; then echo "All checks passed."; else echo "$failed check(s) failed."; fi
exit "$failed"
