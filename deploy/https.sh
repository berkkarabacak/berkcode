#!/usr/bin/env bash
# Puts the app on HTTPS at its address with Caddy, which gets and renews the certificate by itself (Let's Encrypt),
# for a server that has no web server of its own on ports 80 and 443. Run as root, after deploy/run.sh:
#   /opt/agent-runner/deploy/https.sh
# Run it again any time (for example after changing the address with deploy/run.sh); it replaces its own container.
# A server that already has a web server (nginx, Apache, Caddy, Traefik, ...) adds the site to that instead:
# deploy/HANDOVER.md, section 5.
#   EMAIL=you@example.com  optional: the address for the certificate authority's expiry notices
#   TLS=internal           a self-signed test certificate instead of a real one (for tests without a public address)
set -euo pipefail

APP_DIR="$(cd "$(dirname "$0")/.." && pwd)"
# shellcheck source=deploy/config.sh
. "$APP_DIR/deploy/config.sh"
NAME=agent-runner-https
CADDYFILE="$(dirname "$CONFIG_FILE")/Caddyfile"
EMAIL="${EMAIL:-}"
TLS="${TLS:-}"

fail() {
  echo "ERROR: $*" >&2
  exit 1
}

[ "$(id -u)" -eq 0 ] || fail "Run this as root (for example with sudo)."
command -v docker >/dev/null 2>&1 || fail "Docker is not installed."
load_config
PORT="${PORT:-4280}"
[ -n "${DOMAIN:-}${PUBLIC_URL:-}" ] || fail "Run deploy/run.sh with DOMAIN=... first."
[[ "$(app_url)" == https://* ]] || fail "The app's address $(app_url) is not an https:// address, so there is nothing to do here."
HOST="$(app_host)"
[[ "$EMAIL" =~ ^([^[:space:]@]+@[^[:space:]@]+)?$ ]] || fail "EMAIL does not look like an e-mail address."
curl -fsS "http://127.0.0.1:$PORT/api/ping" >/dev/null 2>&1 || fail "The app does not answer on 127.0.0.1:$PORT. Run deploy/run.sh first."

# Ports 80 and 443 must be free, unless this script's own container already has them.
if ! docker container inspect "$NAME" >/dev/null 2>&1 && command -v ss >/dev/null 2>&1; then
  listening="$(ss -ltnH 2>/dev/null | awk '{print $4}' || true)"
  if grep -Eq '[:.](80|443)$' <<<"$listening"; then
    fail "Something already listens on port 80 or 443: this server has a web server. Add the site to it instead (deploy/HANDOVER.md, section 5)."
  fi
fi
if [ "$TLS" != internal ] && ! getent ahosts "$HOST" >/dev/null 2>&1; then
  echo "WARNING: $HOST does not resolve yet. The certificate can only be issued once its DNS record points to this server; Caddy keeps trying."
fi

echo "== Writing $CADDYFILE"
install -d -m 755 "$(dirname "$CADDYFILE")"
{
  echo "# Claude Agent Runner behind HTTPS (written by deploy/https.sh; it is rewritten when the script runs again)."
  echo "{"
  echo "	admin off"
  if [ -n "$EMAIL" ]; then echo "	email $EMAIL"; fi
  echo "}"
  echo
  echo "$HOST {"
  if [ "$TLS" = internal ]; then echo "	tls internal"; fi
  echo "	# The agents' memory addresses only answer inside the container: never pass them on."
  echo "	@memory path /mcp/*"
  echo "	respond @memory 404"
  echo "	header Strict-Transport-Security \"max-age=31536000\""
  echo "	header Referrer-Policy \"same-origin\""
  echo "	reverse_proxy 127.0.0.1:$PORT {"
  echo "		# Live updates and Claude Code's answers are streamed: pass every part on at once."
  echo "		flush_interval -1"
  echo "	}"
  echo "}"
} >"$CADDYFILE.tmp"
chmod 644 "$CADDYFILE.tmp"
mv "$CADDYFILE.tmp" "$CADDYFILE"
LABEL=""
if command -v selinuxenabled >/dev/null 2>&1 && selinuxenabled; then LABEL=",Z"; fi

echo "== Starting $NAME (Caddy) on ports 80 and 443 for https://$HOST"
docker pull -q caddy:2 >/dev/null
docker rm -f "$NAME" >/dev/null 2>&1 || true
docker run -d --name "$NAME" --restart unless-stopped --network host \
  -v "$CADDYFILE:/etc/caddy/Caddyfile:ro$LABEL" \
  -v agent-runner-caddy-data:/data -v agent-runner-caddy-config:/config \
  --cap-drop ALL --cap-add NET_BIND_SERVICE --security-opt no-new-privileges \
  --log-driver json-file --log-opt max-size=10m --log-opt max-file=3 \
  caddy:2 >/dev/null

echo "== Waiting for https://$HOST (getting the certificate can take a minute)"
curl_tls=(--resolve "$HOST:443:127.0.0.1")
note=""
if [ "$TLS" = internal ]; then
  curl_tls+=(-k)
  note=" (with a test certificate)"
fi
for _ in $(seq 1 60); do
  if curl -fsS "${curl_tls[@]}" "https://$HOST/api/ping" >/dev/null 2>&1; then
    echo "OK: https://$HOST answers$note."
    echo "The certificate renews by itself. Check everything with: deploy/smoke-test.sh"
    exit 0
  fi
  sleep 2
done
echo "https://$HOST does not answer yet. Most often its DNS record does not point to this server yet, or ports 80/443" >&2
echo "are closed in a firewall. Caddy keeps trying by itself; see: docker logs --tail 50 $NAME" >&2
exit 1
