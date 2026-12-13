#!/usr/bin/env bash
# Builds the Claude Agent Runner image and (re)starts its container, on any Linux server with Docker. Run as root.
#   First install:  DOMAIN=agents.example.com /opt/agent-runner/deploy/run.sh
#   Every update:   /opt/agent-runner/deploy/run.sh        (the settings of the first install are kept)
# The data stays in the data folder; agent work that is running is stopped and recorded before the old container goes.
#
# Settings (environment variables; saved in /etc/agent-runner/run.env):
#   DOMAIN        the address people will open, without https:// (needed at the first install)
#   PUBLIC_URL    instead of DOMAIN: the full address, for example http://10.0.0.5:8080 in a private network
#   PORT          the port on 127.0.0.1 where the web server in front reaches the app (default 4280)
#   DATA          the data folder (default /var/lib/agent-runner)
#   CPUS, MEMORY  the container's limits (default 1 CPU and 1536m)
#   TZ_NAME       the time zone of the app's log (default Europe/Istanbul)
#   NETWORK       also join this Docker network, for a web server that runs in Docker (it reaches agent-runner:4280)
set -euo pipefail

APP_DIR="$(cd "$(dirname "$0")/.." && pwd)"
# shellcheck source=deploy/config.sh
. "$APP_DIR/deploy/config.sh"
NAME="${NAME:-agent-runner}"
IMAGE="${IMAGE:-claude-agent-runner:latest}"

fail() {
  echo "ERROR: $*" >&2
  exit 1
}

[ "$(id -u)" -eq 0 ] || fail "Run this as root (for example with sudo)."
command -v docker >/dev/null 2>&1 || fail "Docker is not installed (see deploy/HANDOVER.md, section 3)."
docker info >/dev/null 2>&1 || fail "Docker is installed but not running. Start it, for example: systemctl enable --now docker"
security="$(docker info --format '{{json .SecurityOptions}}' 2>/dev/null || true)"
if grep -q rootless <<<"$security"; then
  fail "This Docker runs rootless. This script needs the Docker system service that runs as root."
fi

load_config
PORT="${PORT:-4280}"
DATA="${DATA:-/var/lib/agent-runner}"
CPUS="${CPUS:-1}"
MEMORY="${MEMORY:-1536m}"
TZ_NAME="${TZ_NAME:-Europe/Istanbul}"
NETWORK="${NETWORK:-}"
WAIT_IDLE_MINUTES="${WAIT_IDLE_MINUTES:-60}"
[[ "$WAIT_IDLE_MINUTES" =~ ^(0|[1-9][0-9]*)$ ]] || fail "WAIT_IDLE_MINUTES must be a whole number of minutes."

[ -n "${DOMAIN:-}${PUBLIC_URL:-}" ] || fail "Say where people will open the app, for example: DOMAIN=agents.example.com $0"
if [ -n "${DOMAIN:-}" ] && ! [[ "$DOMAIN" =~ ^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)+$ ]]; then
  fail "DOMAIN must be a host name such as agents.example.com (without https:// and without a path)."
fi
if [ -n "${PUBLIC_URL:-}" ] && ! [[ "$PUBLIC_URL" =~ ^https?://[^/]+/?$ ]]; then
  fail "PUBLIC_URL must look like https://agents.example.com or http://10.0.0.5:8080 (no path)."
fi
if ! [[ "$PORT" =~ ^[0-9]+$ ]] || [ "$PORT" -lt 1 ] || [ "$PORT" -gt 65535 ]; then
  fail "PORT must be a number from 1 to 65535."
fi
[[ "$DATA" == /?* ]] || fail "DATA must be a full path such as /var/lib/agent-runner."
[[ "$CPUS" =~ ^[0-9]+(\.[0-9]+)?$ ]] || fail "CPUS must be a number such as 1 or 1.5."
[[ "$MEMORY" =~ ^[0-9]+[kKmMgG]?$ ]] || fail "MEMORY must look like 1536m or 2g."
if [ -n "$NETWORK" ]; then
  docker network inspect "$NETWORK" >/dev/null 2>&1 || fail "There is no Docker network \"$NETWORK\" (see: docker network ls)."
fi
APP_URL="$(app_url)"
save_config

BASE_IMAGE="$(awk '$1 == "FROM" { print $2; exit }' "$APP_DIR/Dockerfile")"
if ! docker_pull_with_retries "$BASE_IMAGE"; then
  docker image inspect "$BASE_IMAGE" >/dev/null 2>&1 || fail "Could not pull base image $BASE_IMAGE and no local copy is available."
  echo "WARNING: Every pull of $BASE_IMAGE failed; using the local copy." >&2
fi

echo "== Building $IMAGE from $APP_DIR (the first build takes a few minutes)"
docker build -t "$IMAGE" "$APP_DIR"

echo "== Data folder $DATA (owned by the container's user 10001, private)"
install -d -m 700 -o 10001 -g 10001 "$DATA"
# On servers with SELinux (Red Hat, Fedora, Rocky, Alma, ...) the folder needs the container label.
VOLUME_LABEL=""
if command -v selinuxenabled >/dev/null 2>&1 && selinuxenabled; then VOLUME_LABEL=":Z"; fi

# Limits keep a shared server responsive: by default at most 1 CPU at low priority, 1.5 GB of memory without swap.
# A limit the kernel cannot enforce is left out (Docker would refuse to start the container otherwise).
info="$(docker info 2>&1 || true)"
limits=(--cpu-shares 256 --pids-limit 512)
if grep -q 'No cpu cfs quota support' <<<"$info"; then
  echo "NOTE: this kernel cannot limit CPU time, so the CPU limit is left out."
else
  limits+=(--cpus "$CPUS")
fi
if grep -q 'No memory limit support' <<<"$info"; then
  echo "NOTE: this kernel cannot limit memory, so the memory limit is left out."
else
  limits+=(--memory "$MEMORY")
  grep -q 'No swap limit support' <<<"$info" || limits+=(--memory-swap "$MEMORY")
fi

wait_for_idle() {
  local busy remaining deadline next_report
  echo "== Waiting up to $WAIT_IDLE_MINUTES minutes for running sessions"
  if ! timeout 20 docker exec "$NAME" node src/cli.js pause-new-work "$WAIT_IDLE_MINUTES" >/dev/null 2>&1; then
    echo "The running version could not pause new work. Waiting for idle anyway."
  fi
  deadline=$((SECONDS + WAIT_IDLE_MINUTES * 60))
  next_report=$((SECONDS + 300))
  while (( SECONDS < deadline )); do
    remaining=$((deadline - SECONDS))
    busy="$(timeout "${remaining}s" docker exec "$NAME" node src/cli.js busy 2>/dev/null)" || break
    [[ "$busy" =~ ^[0-9]+$ ]] || break
    if [ "$busy" -eq 0 ]; then return; fi
    if (( SECONDS >= next_report )); then
      echo "Still waiting for $busy active sessions or restores."
      next_report=$((next_report + 300))
    fi
    remaining=$((deadline - SECONDS))
    if (( remaining > 0 )); then sleep "$((remaining < 10 ? remaining : 10))"; fi
  done
  echo "Idle wait ended without confirming idle. Continuing the update."
}

if docker container inspect "$NAME" >/dev/null 2>&1; then
  # Also works when the installed helper predates the explicit rollback override.
  STATE=/var/lib/agent-runner-deploy
  deployed="$(cat "$STATE/deployed" 2>/dev/null || true)"
  if [ -n "$deployed" ] && [ "$deployed" = "$(git -C "$APP_DIR" rev-parse HEAD 2>/dev/null || true)" ]; then
    WAIT_IDLE_MINUTES=0
  fi
  if (( WAIT_IDLE_MINUTES > 0 )) && [ "$(docker inspect -f '{{.State.Running}}' "$NAME")" = true ]; then
    wait_for_idle
  fi
  echo "== Stopping the old container (interrupted agent runs resume at startup)"
  docker stop -t 40 "$NAME" >/dev/null || true
  docker rm "$NAME" >/dev/null
fi

echo "== Starting $NAME for $APP_URL, on 127.0.0.1:$PORT"
run=(-d --name "$NAME" --restart unless-stopped --stop-timeout 40
  -e RUNNER_PUBLIC_URL="$APP_URL" -e TZ="$TZ_NAME"
  -p "127.0.0.1:$PORT:4280"
  -v "$DATA:/data$VOLUME_LABEL"
  "${limits[@]}"
  --security-opt no-new-privileges --cap-drop ALL
  --log-driver json-file --log-opt max-size=10m --log-opt max-file=3)
if [ -n "$NETWORK" ]; then run+=(--network "$NETWORK"); fi
docker run "${run[@]}" "$IMAGE" >/dev/null

echo "== Waiting for the app"
for _ in $(seq 1 30); do
  if curl -fsS "http://127.0.0.1:$PORT/api/ping" >/dev/null 2>&1; then
    echo "OK: $(curl -fsS "http://127.0.0.1:$PORT/api/ping")"
    helper="/usr/local/sbin/agent-runner-deploy"
    if [ -f "$helper" ] && ! cmp -s "$APP_DIR/deploy/auto-deploy.sh" "$helper"; then
      # The running helper keeps reading its open copy after the rename.
      if ! (
        tmp="$(mktemp "${helper}.XXXXXX")" || exit 1
        trap 'rm -f -- "$tmp"' EXIT
        install -m 755 -o root -g root "$APP_DIR/deploy/auto-deploy.sh" "$tmp" &&
          mv -fT -- "$tmp" "$helper"
      ) 2>/dev/null; then
        echo "WARNING: Could not refresh the installed deploy helper." >&2
      fi
    fi
    if [ -f "$DATA/app/initial-password.txt" ]; then
      echo "The sign-in password is in $DATA/app/initial-password.txt (never print it into logs or chats)."
    fi
    echo "Settings saved in $CONFIG_FILE. Next: HTTPS for $APP_URL (deploy/HANDOVER.md, section 5), then deploy/smoke-test.sh."
    exit 0
  fi
  sleep 2
done
echo "The app did not answer in time. See: docker logs --tail 50 $NAME" >&2
exit 1
