#!/usr/bin/env bash
# Puts the app on HTTPS at its address with Caddy, which gets and renews the certificate by itself (Let's Encrypt).
# Run as root, after deploy/run.sh:
#   /opt/agent-runner/deploy/https.sh
# Run it again any time (for example after changing the address with deploy/run.sh); it replaces its own container.
# - An address on the usual port (https://agents.example.com) is for a server without a web server of its own on ports
#   80 and 443: Caddy takes both. A server that has one adds the site to it instead (deploy/HANDOVER.md, section 5).
# - An address with another port (https://agents.example.com:8443, or an IP address such as https://203.0.113.10:8443)
#   is for a server whose web server keeps ports 80 and 443: Caddy takes only that port, and the web server passes the
#   certificate check (http://<host>/.well-known/acme-challenge/) on to Caddy at 127.0.0.1:8480 (deploy/HANDOVER.md,
#   section 9). For an IP address Let's Encrypt gives 6-day certificates, which Caddy renews by itself.
#   EMAIL=you@example.com  optional: the address for the certificate authority's expiry notices
#   STAGING=1              a test certificate from Let's Encrypt's staging service (not trusted by browsers), to try first
#   TLS=internal           a self-signed test certificate instead of a real one (for tests without a public address)
#   BIND=127.0.0.1         limit HTTPS and its port 80 redirect to one IPv4 address (mainly for tests)
set -euo pipefail

APP_DIR="$(cd "$(dirname "$0")/.." && pwd)"
# shellcheck source=deploy/config.sh
. "$APP_DIR/deploy/config.sh"
NAME=agent-runner-https
CADDYFILE="$(dirname "$CONFIG_FILE")/Caddyfile"
EMAIL="${EMAIL:-}"
STAGING="${STAGING:-}"
TLS="${TLS:-}"
BIND="${BIND:-}"
# Where Caddy answers the certificate check that the server's own web server passes on (an address with another port).
CHECK_PORT=8480
CHECK_TEXT="Claude Agent Runner: certificate check"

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
HTTPS_PORT="$(app_port)"
[[ "$HTTPS_PORT" =~ ^[0-9]+$ ]] || fail "The port in the app's address $(app_url) is not a number."
IP=""
if [[ "$HOST" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]]; then IP=1; fi
SITE="$HOST"
[ "$HTTPS_PORT" = 443 ] || SITE="$HOST:$HTTPS_PORT"
[[ "$EMAIL" =~ ^([^[:space:]@]+@[^[:space:]@]+)?$ ]] || fail "EMAIL does not look like an e-mail address."
if [ -n "$BIND" ]; then
  octet='(25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])'
  [[ "$BIND" =~ ^$octet(\.$octet){3}$ && "$BIND" != 0.0.0.0 ]] || fail "BIND must be a specific IPv4 address, for example 127.0.0.1."
fi
curl -fsS "http://127.0.0.1:$PORT/api/ping" >/dev/null 2>&1 || fail "The app does not answer on 127.0.0.1:$PORT. Run deploy/run.sh first."

# The ports Caddy needs must be free, unless this script's own container already has them.
if ! docker container inspect "$NAME" >/dev/null 2>&1 && command -v ss >/dev/null 2>&1; then
  http_port=80
  http_bind="$BIND"
  if [ "$HTTPS_PORT" != 443 ]; then
    http_port="$CHECK_PORT"
    if [ -n "$BIND" ]; then http_bind=127.0.0.1; fi
  fi
  # ss prints dual-stack wildcard sockets as * on Linux. Extended output also identifies v6-only sockets.
  conflicts="$(ss -ltnHe 2>/dev/null | awk -v https_port="$HTTPS_PORT" -v https_bind="$BIND" \
      -v http_port="$http_port" -v http_bind="$http_bind" '
    {
      port = $4
      sub(/^.*:/, "", port)
      if (port == https_port) bind = https_bind
      else if (port == http_port) bind = http_bind
      else next
      address = $4
      sub(/:[^:]*$/, "", address)
      sub(/%[^%]+$/, "", address)
      if (bind == "" || address == bind || address == "0.0.0.0" || address == "*" ||
          address == ("[::ffff:" bind "]") ||
          ((address == "[::]" || address == "::") && /[[:space:]]v6only:0([[:space:]]|$)/)) print
    }' || true)"
  if [ -n "$conflicts" ]; then
    if [ "$HTTPS_PORT" = 443 ]; then
      fail "Something already listens on port 80 or 443: this server has a web server. Add the site to it, or give the address another port, for example PUBLIC_URL=https://$HOST:8443 (deploy/HANDOVER.md, section 5)."
    fi
    fail "Something already listens on port $HTTPS_PORT or $CHECK_PORT. Choose another port for the address (deploy/run.sh with PUBLIC_URL=...)."
  fi
fi
if [ "$TLS" != internal ] && [ -z "$IP" ] && ! getent ahosts "$HOST" >/dev/null 2>&1; then
  echo "WARNING: $HOST does not resolve yet. The certificate can only be issued once its DNS record points to this server; Caddy keeps trying."
fi

echo "== Writing $CADDYFILE"
install -d -m 755 "$(dirname "$CADDYFILE")"
{
  echo "# Claude Agent Runner behind HTTPS (written by deploy/https.sh; it is rewritten when the script runs again)."
  echo "{"
  echo "	admin off"
  if [ -n "$EMAIL" ]; then echo "	email $EMAIL"; fi
  if [ -n "$BIND" ]; then echo "	default_bind $BIND"; fi
  if [ "$HTTPS_PORT" != 443 ]; then
    echo "	http_port $CHECK_PORT"
    echo "	https_port $HTTPS_PORT"
    # Keep the certificate check on loopback when HTTPS binds another address.
    if [ -n "$BIND" ]; then echo "	auto_https disable_redirects"; fi
  fi
  # Browsers send no name when they open an IP address, and a server behind NAT does not see its public address: then
  # the certificate is chosen by this name.
  if [ -n "$IP" ]; then echo "	default_sni $HOST"; fi
  echo "}"
  echo
  echo "https://$SITE {"
  if [ "$TLS" = internal ]; then
    echo "	tls internal"
  elif [ -n "$STAGING$IP" ] || [ "$HTTPS_PORT" != 443 ]; then
    echo "	tls {"
    echo "		issuer acme {"
    if [ -n "$STAGING" ]; then echo "			dir https://acme-staging-v02.api.letsencrypt.org/directory"; fi
    # Let's Encrypt only gives certificates for an IP address with its 6-day profile.
    if [ -n "$IP" ]; then echo "			profile shortlived"; fi
    # Port 443 belongs to the server's own web server: the check comes over port 80, passed on by it.
    if [ "$HTTPS_PORT" != 443 ]; then echo "			disable_tlsalpn_challenge"; fi
    echo "		}"
    echo "	}"
  fi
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
  if [ "$HTTPS_PORT" != 443 ]; then
    echo
    echo "# The certificate check, passed on by the server's own web server. Nothing else is served here."
    echo "http://$HOST:$CHECK_PORT {"
    echo "	bind 127.0.0.1"
    echo "	respond \"$CHECK_TEXT\" 404"
    echo "}"
  elif [ -n "$BIND" ]; then
    # Declare the HTTP site so Caddy's automatic redirect inherits default_bind.
    echo
    echo "http:// {"
    echo "}"
  fi
} >"$CADDYFILE.tmp"
chmod 644 "$CADDYFILE.tmp"
mv "$CADDYFILE.tmp" "$CADDYFILE"
LABEL=""
if command -v selinuxenabled >/dev/null 2>&1 && selinuxenabled; then LABEL=",Z"; fi

if [ "$HTTPS_PORT" = 443 ]; then ports="ports 80 and 443"; else ports="port $HTTPS_PORT"; fi
echo "== Starting $NAME (Caddy) on $ports for https://$SITE"
if ! docker_pull_with_retries caddy:2; then
  docker image inspect caddy:2 >/dev/null 2>&1 || fail "Could not pull caddy:2 and no local copy is available."
  echo "WARNING: Every pull of caddy:2 failed; using the copy already on this machine." >&2
fi
docker rm -f "$NAME" >/dev/null 2>&1 || true
docker run -d --name "$NAME" --restart unless-stopped --network host \
  -v "$CADDYFILE:/etc/caddy/Caddyfile:ro$LABEL" \
  -v agent-runner-caddy-data:/data -v agent-runner-caddy-config:/config \
  --cap-drop ALL --cap-add NET_BIND_SERVICE --security-opt no-new-privileges \
  --log-driver json-file --log-opt max-size=10m --log-opt max-file=3 \
  caddy:2 >/dev/null

if [ "$HTTPS_PORT" != 443 ] && [ "$TLS" != internal ]; then
  sleep 2
  if ! curl -s -H "Host: $HOST" "http://127.0.0.1/.well-known/acme-challenge/agent-runner-check" 2>/dev/null | grep -q "$CHECK_TEXT"; then
    echo "WARNING: the web server on port 80 does not pass http://$HOST/.well-known/acme-challenge/ on to 127.0.0.1:$CHECK_PORT yet, so the certificate cannot be issued. Add that (deploy/HANDOVER.md, section 9); Caddy keeps trying."
  fi
fi

echo "== Waiting for https://$SITE (getting the certificate can take a minute)"
curl_tls=(--connect-to "$HOST:$HTTPS_PORT:${BIND:-127.0.0.1}:$HTTPS_PORT")
note=""
if [ "$TLS" = internal ] || [ -n "$STAGING" ]; then
  curl_tls+=(-k)
  note=" (with a test certificate)"
fi
for _ in $(seq 1 60); do
  if curl -fsS "${curl_tls[@]}" "https://$SITE/api/ping" >/dev/null 2>&1; then
    echo "OK: https://$SITE answers$note."
    echo "The certificate renews by itself. Check everything with: deploy/smoke-test.sh"
    exit 0
  fi
  sleep 2
done
echo "https://$SITE does not answer yet. Most often its DNS record does not point to this server yet, or a port is" >&2
echo "closed in a firewall, or the certificate check does not reach Caddy. Caddy keeps trying by itself; see:" >&2
echo "docker logs --tail 50 $NAME" >&2
exit 1
