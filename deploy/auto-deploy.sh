#!/usr/bin/env bash
# Automatic updates from GitHub: once set up, GitHub Actions brings every change of the main branch to this server after
# its checks have passed (the job "Deploy to the server" in .github/workflows/ci.yml). Run as root:
#   deploy/auto-deploy.sh install "ssh-ed25519 AAAA... github-actions"
#       Once. Makes the user agent-runner-deploy (no password), whose SSH key can do one thing only: start the copy of
#       this script, /usr/local/sbin/agent-runner-deploy, with a commit id. Run it again after this script changed.
#   agent-runner-deploy <commit>
#       Updates /opt/agent-runner to that commit, which must be on GitHub's main branch and newer than the version
#       running now. It waits until no agent is working (at most an hour), then runs deploy/run.sh and
#       deploy/smoke-test.sh. If those fail, the version before is put back.
#   agent-runner-deploy status          the version running now and the last updates
#   deploy/auto-deploy.sh uninstall     nothing updates by itself any more (removes the user, its key and the copy)
# The log of the updates: /var/log/agent-runner-deploy.log
set -euo pipefail

APP_DIR="${APP_DIR:-/opt/agent-runner}"
NAME="${NAME:-agent-runner}"
WAIT_MINUTES="${WAIT_MINUTES:-60}"
DEPLOY_USER=agent-runner-deploy
SELF=/usr/local/sbin/agent-runner-deploy
SUDOERS=/etc/sudoers.d/agent-runner-deploy
STATE=/var/lib/agent-runner-deploy
LOG=/var/log/agent-runner-deploy.log

note() { printf '%s %s\n' "$(date -u +%FT%TZ)" "$*" >>"$LOG" 2>/dev/null || true; }
fail() {
  echo "ERROR: $*" >&2
  note "error: $*"
  exit 1
}
short() { printf '%.12s' "$1"; }

[ "$(id -u)" -eq 0 ] || fail "Run this as root."

install_it() {
  local key="${1:-}" home="/home/$DEPLOY_USER" src
  [[ "$key" =~ ^(ssh-ed25519|ecdsa-sha2-nistp256|ssh-rsa)\ [A-Za-z0-9+/=]+(\ [[:print:]]*)?$ ]] ||
    fail 'Give the public key in quotes, for example: deploy/auto-deploy.sh install "ssh-ed25519 AAAA... github-actions"'
  command -v sudo >/dev/null 2>&1 || fail "sudo is not installed (for example: apt-get install -y sudo)."
  src="$(readlink -f "$0")"
  if ! id "$DEPLOY_USER" >/dev/null 2>&1; then
    useradd --system --create-home --home-dir "$home" --shell /bin/sh --comment "Claude Agent Runner updates from GitHub" "$DEPLOY_USER"
  fi
  [ "$src" = "$SELF" ] || install -m 755 -o root -g root "$src" "$SELF"
  printf '%s ALL=(root) NOPASSWD: %s *\n' "$DEPLOY_USER" "$SELF" >"$SUDOERS.tmp"
  chmod 440 "$SUDOERS.tmp"
  if ! visudo -cqf "$SUDOERS.tmp"; then
    rm -f "$SUDOERS.tmp"
    fail "The sudo rule did not pass visudo's check."
  fi
  mv "$SUDOERS.tmp" "$SUDOERS"
  install -d -m 700 -o "$DEPLOY_USER" -g "$DEPLOY_USER" "$home/.ssh"
  # The key can only start the update with the one word its owner sends (a commit id), nothing else: no shell, no
  # forwarding. $SSH_ORIGINAL_COMMAND is expanded at sign-in, by the user's shell, as one quoted argument.
  # shellcheck disable=SC2016
  printf 'restrict,command="sudo -n %s \\"$SSH_ORIGINAL_COMMAND\\"" %s\n' "$SELF" "$key" >"$home/.ssh/authorized_keys"
  chown "$DEPLOY_USER:$DEPLOY_USER" "$home/.ssh/authorized_keys"
  chmod 600 "$home/.ssh/authorized_keys"
  install -d -m 755 "$STATE"
  touch "$LOG"
  chmod 640 "$LOG"
  note "set up (key: ${key##* })"
  echo "OK: GitHub can update this server now, as the user $DEPLOY_USER (key \"${key##* }\")."
}

uninstall_it() {
  rm -f "$SUDOERS" "$SELF"
  if id "$DEPLOY_USER" >/dev/null 2>&1; then userdel -r "$DEPLOY_USER" 2>/dev/null || userdel "$DEPLOY_USER"; fi
  note "removed"
  echo "OK: nothing updates this server by itself any more. Updates by hand: deploy/HANDOVER.md, section 7."
}

# How many agent sessions are working now (0 when the app cannot tell, for example an older version).
busy_count() {
  local n
  n="$(docker exec "$NAME" node src/cli.js busy 2>/dev/null || true)"
  if [[ "$n" =~ ^[0-9]+$ ]]; then echo "$n"; else echo 0; fi
}

status_it() {
  echo "Running: $(git -C "$APP_DIR" log -1 --format='%h %ad %s' --date=short 2>/dev/null || echo unknown)"
  echo "Last update from GitHub: $(cat "$STATE/deployed" 2>/dev/null || echo none yet)"
  echo "Agent sessions working now (plus 1 while a backup is restored): $(busy_count)"
  echo "Last entries of $LOG:"
  tail -n 8 "$LOG" 2>/dev/null || true
}

update_to() {
  local commit="$1" before="" m busy
  [[ "$commit" =~ ^[0-9a-f]{40}$ ]] || fail "Usage: agent-runner-deploy <commit id, 40 characters> | status"
  [ -d "$APP_DIR/.git" ] || fail "$APP_DIR is not a copy of the code (deploy/HANDOVER.md, section 4)."
  install -d -m 755 "$STATE"
  # One update at a time: a second one waits for the first.
  exec 9>/run/agent-runner-deploy.lock
  flock 9
  note "update to $(short "$commit") asked for"
  git -C "$APP_DIR" fetch --quiet origin main
  git -C "$APP_DIR" merge-base --is-ancestor "$commit" origin/main 2>/dev/null || fail "$(short "$commit") is not on GitHub's main branch."
  before="$(cat "$STATE/deployed" 2>/dev/null || true)"
  if [ -n "$before" ] && git -C "$APP_DIR" merge-base --is-ancestor "$commit" "$before" 2>/dev/null; then
    echo "Up to date: $(short "$before") runs, and it already contains $(short "$commit")."
    return 0
  fi
  [ -n "$before" ] || before="$(git -C "$APP_DIR" rev-parse HEAD)"
  # Nobody's work is cut off: wait until no agent is working. After WAIT_MINUTES the update goes ahead anyway (the app
  # then stops and records the work that runs, as at every update).
  for ((m = 0; m < WAIT_MINUTES; m++)); do
    busy="$(busy_count)"
    [ "$busy" -eq 0 ] && break
    if [ "$m" -eq 0 ]; then echo "Waiting until the agents are done (and any restore of a backup): $busy at work (at most $WAIT_MINUTES minutes)."; fi
    sleep 60
  done
  git -C "$APP_DIR" checkout --quiet -B main "$commit"
  git -C "$APP_DIR" branch --quiet --set-upstream-to=origin/main main 2>/dev/null || true
  echo "== Updating to $(git -C "$APP_DIR" log -1 --format='%h %s')"
  if "$APP_DIR/deploy/run.sh" && "$APP_DIR/deploy/smoke-test.sh"; then
    echo "$commit" >"$STATE/deployed"
    note "updated to $(short "$commit")"
    echo "OK: updated to $(short "$commit")."
    return 0
  fi
  echo "== The new version did not pass its checks: putting $(short "$before") back" >&2
  git -C "$APP_DIR" checkout --quiet -B main "$before"
  "$APP_DIR/deploy/run.sh" >/dev/null 2>&1 || true
  fail "The update to $(short "$commit") failed its checks, so $(short "$before") runs again."
}

# Through GitHub's key (sudo by the deploy user) only an update or the status; setting up and removing are root's.
if [ "${SUDO_USER:-}" = "$DEPLOY_USER" ]; then
  case "${1:-}" in
    status) status_it ;;
    *) update_to "${1:-}" ;;
  esac
  exit 0
fi
case "${1:-}" in
  install) install_it "${2:-}" ;;
  uninstall) uninstall_it ;;
  status) status_it ;;
  *) update_to "${1:-}" ;;
esac
