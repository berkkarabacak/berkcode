# shellcheck shell=bash
# Settings shared by the deploy scripts (sourced by them, not run on its own). They are saved in
# /etc/agent-runner/run.env (readable by root only), so an update with a plain "deploy/run.sh" keeps what was chosen at
# the first install. A value given as an environment variable wins, and deploy/run.sh saves it.

CONFIG_FILE="${CONFIG_FILE:-/etc/agent-runner/run.env}"
CONFIG_KEYS=(DOMAIN PUBLIC_URL PORT DATA CPUS MEMORY TZ_NAME NETWORK SKIP_AGENT_CHECK)

# Reads the saved settings without running the file: only KEY=VALUE lines with known keys count.
load_config() {
  [ -r "$CONFIG_FILE" ] || return 0
  local line key value k
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in '' | '#'*) continue ;; esac
    key="${line%%=*}"
    value="${line#*=}"
    for k in "${CONFIG_KEYS[@]}"; do
      if [ "$key" = "$k" ] && [ -z "${!k:-}" ]; then printf -v "$k" '%s' "$value"; fi
    done
  done <"$CONFIG_FILE"
}

save_config() {
  local k
  install -d -m 755 "$(dirname "$CONFIG_FILE")"
  {
    echo "# Claude Agent Runner: the settings that deploy/run.sh, deploy/https.sh and deploy/smoke-test.sh use."
    echo "# Written by deploy/run.sh. To change one: run deploy/run.sh with the new value, e.g. PORT=4290 deploy/run.sh"
    for k in "${CONFIG_KEYS[@]}"; do
      if [ -n "${!k:-}" ]; then printf '%s=%s\n' "$k" "${!k}"; fi
    done
  } >"$CONFIG_FILE.tmp"
  chmod 600 "$CONFIG_FILE.tmp"
  mv "$CONFIG_FILE.tmp" "$CONFIG_FILE"
}

# The address people open: PUBLIC_URL, or https://DOMAIN.
app_url() {
  if [ -n "${PUBLIC_URL:-}" ]; then echo "${PUBLIC_URL%/}"; else echo "https://${DOMAIN:-}"; fi
}

# The host name in that address.
app_host() {
  local host
  host="$(app_url)"
  host="${host#*://}"
  echo "${host%%[:/]*}"
}

# The port in that address: the one written in it, else 443 for https:// and 80 for http://.
app_port() {
  local rest
  rest="$(app_url)"
  rest="${rest#*://}"
  rest="${rest%%/*}"
  case "$rest" in
    *:*) echo "${rest##*:}" ;;
    *) case "$(app_url)" in http://*) echo 80 ;; *) echo 443 ;; esac ;;
  esac
}

docker_pull_with_retries() {
  local image="$1" attempt
  for attempt in 1 2 3 4; do
    if docker pull -q "$image" >/dev/null; then return 0; fi
    echo "Docker pull of $image failed (attempt $attempt/4)." >&2
    if [ "$attempt" -lt 4 ]; then sleep "$((attempt * 10))"; fi
  done
  return 1
}
