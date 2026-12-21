#!/usr/bin/env bash
# CI: checks how the web version's container runs (started by deploy/run.sh as "agent-runner"), then runs whole chats
# inside the same image with the test stand-ins for Kimi and Codex (test/fixtures/fake-kimi.mjs, fake-codex.mjs).
set -uo pipefail
failed=0
check() {
  if [ "$3" = "$2" ]; then
    echo "OK    $1"
  else
    echo "FAIL  $1 (expected $2, got $3)"
    failed=$((failed + 1))
  fi
}
yes_if() { if "$@" >/dev/null 2>&1; then echo yes; else echo no; fi; }

echo "== How the container runs"
check "it runs as the unprivileged user 10001" 10001 "$(docker exec agent-runner id -u)"
check "memory limit 1.5 GB" 1610612736 "$(docker inspect -f '{{.HostConfig.Memory}}' agent-runner)"
check "no swap on top" 1610612736 "$(docker inspect -f '{{.HostConfig.MemorySwap}}' agent-runner)"
check "CPU limit 1" 1000000000 "$(docker inspect -f '{{.HostConfig.NanoCpus}}' agent-runner)"
check "no extra privileges" '[ALL]' "$(docker inspect -f '{{.HostConfig.CapDrop}}' agent-runner)"
check "published on the host's 127.0.0.1 only" 127.0.0.1 "$(docker inspect -f '{{(index (index .HostConfig.PortBindings "4280/tcp") 0).HostIp}}' agent-runner)"
check "the app's code is read-only for it" no "$(yes_if docker exec agent-runner touch /app/probe)"
check "the Flow helper installer is packaged" yes "$(yes_if docker exec agent-runner test -f /app/flow-helper/install.ps1)"
check "the Flow helper program is packaged" yes "$(yes_if docker exec agent-runner test -f /app/flow-helper/helper.mjs)"
check "Kimi Code CLI is installed" yes "$(yes_if docker exec agent-runner kimi --version)"
check "Codex CLI (for ChatGPT) is installed" yes "$(yes_if docker exec agent-runner codex --version)"
check "ChatGPT's login is kept in the volume" /data/app/codex "$(docker exec agent-runner printenv CODEX_HOME)"
check "... in a folder that exists from the start, so the administrator can sign in" yes "$(yes_if docker exec agent-runner test -d /data/app/codex)"
# The app's own way of finding Codex and asking whether it is signed in (an empty throwaway home: not signed in).
codex_version="$(sed -n 's/^ARG CODEX_VERSION=//p' Dockerfile)"
codex_seen="$(docker exec -e RUNNER_DATA_DIR=/tmp/codex-check -e RUNNER_CODEX_HOME=/tmp/codex-check/codex -w /app agent-runner \
  node --input-type=module -e "const m = await import('./src/agents/codexInfo.js'); const s = await m.codexStatus(); console.log([s.installed, s.version, s.loggedIn].join(' ')); process.exit(0)" 2>/dev/null)"
check "the app finds Codex CLI $codex_version and can ask it whether it is signed in" "true $codex_version false" "$codex_seen"
agy_version="$(sed -n 's/^ARG AGY_VERSION=//p' Dockerfile)"
check "Antigravity CLI is installed at the pinned version" "$agy_version" "$(docker exec agent-runner agy --version)"
check "Antigravity's login is kept in the volume" /data/app/antigravity "$(docker exec agent-runner printenv RUNNER_ANTIGRAVITY_HOME)"
check "Antigravity's login folder exists at startup" yes "$(yes_if docker exec agent-runner test -d /data/app/antigravity)"
agy_seen="$(docker exec -e RUNNER_DATA_DIR=/tmp/agy-check -e RUNNER_ANTIGRAVITY_HOME=/tmp/agy-check/antigravity -w /app agent-runner \
  node --input-type=module -e "const {antigravityStatus} = await import('./src/agents/antigravityInfo.js'); const s = await antigravityStatus(); console.log([s.installed, s.version, s.loggedIn].join(' '))" 2>/dev/null)"
check "the app finds Antigravity CLI $agy_version and checks its sign-in" "true $agy_version false" "$agy_seen"
arch="$(docker exec agent-runner node -p process.arch)"
check "Claude's engine for Linux ($arch) is installed" yes "$(yes_if docker exec -w /app agent-runner node -e "require.resolve('@anthropic-ai/claude-agent-sdk-linux-$arch/package.json')")"
check "the log is rotated (json-file, 3 x 10 MB)" json-file "$(docker inspect -f '{{.HostConfig.LogConfig.Type}}' agent-runner)"
check "the HTTPS front (Caddy) runs with the host's network" host "$(docker inspect -f '{{.HostConfig.NetworkMode}}' agent-runner-https 2>/dev/null)"
for _ in $(seq 1 45); do [ "$(docker inspect -f '{{.State.Health.Status}}' agent-runner)" = healthy ] && break; sleep 2; done
check "Docker's health check reports healthy" healthy "$(docker inspect -f '{{.State.Health.Status}}' agent-runner)"
inside="$(docker exec agent-runner node -e "fetch('http://127.0.0.1:4280/mcp/x', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).then(async (r) => console.log(r.status, await r.text()))")"
check "the memory service answers agents inside the container" yes "$(case "$inside" in *'not valid'*) echo yes ;; *) echo no ;; esac)"

echo "== Real CLI compatibility without credentials or network access"
if ! timeout 300 docker run --rm -i --network none --tmpfs /data:uid=10001,gid=10001,mode=700 \
  claude-agent-runner:latest node --input-type=module - <<'JS'
import fs from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { codexExecArgs } from './src/agents/codex.js';
import { codexBaseArgs } from './src/agents/codexInfo.js';
import { assertSafetyFeatures } from './.github/codex-features.mjs';
import { killTree } from './src/agents/processes.js';
import { JsonRpcConnection } from './src/agents/jsonrpc.js';
import { ACP_CLIENT_CAPABILITIES } from './src/agents/kimiInfo.js';
import { openAntigravity, initializeAntigravity, closeAntigravity } from './src/agents/antigravityInfo.js';

const folder = process.env.RUNNER_PROJECTS_DIR;
for (const dir of [process.env.HOME, process.env.CODEX_HOME, process.env.RUNNER_ANTIGRAVITY_HOME]) {
  fs.mkdirSync(dir, { recursive: true });
}
assert.deepEqual(fs.readdirSync(process.env.CODEX_HOME), []);
// Includes codexBaseArgs, the memory server settings and the optional reasoning setting.
const args = codexExecArgs({ folder, effort: 'high', instructions: 'Reply directly.', memoryUrl: 'http://127.0.0.1:1/mcp/check' });
const run = spawnSync('codex', args, { cwd: folder, input: 'Reply with exactly: OK', encoding: 'utf8', timeout: 60_000 });
const output = run.stdout + run.stderr;
assert.ok(!run.error && run.status > 0, 'Expected exec to exit with an error');
assert.doesNotMatch(output, /unknown|--config|legacy|unrecognized|unexpected argument|invalid (?:value|config)|config(?:uration)? error|failed to (?:load|parse).*config/i);
assert.match(output, /not logged in|codex login|missing (?:bearer|authentication|api key)|401 Unauthorized|network is unreachable|error sending request|connection (?:refused|failed)|dns error/i);
console.log('OK    codex exec accepted the application settings');

const features = spawnSync('codex', [...codexBaseArgs(), 'features', 'list'], { cwd: folder, encoding: 'utf8', timeout: 20_000 });
assert.equal(features.status, 0, 'Could not list Codex features');
const stage = assertSafetyFeatures(features.stdout);
console.log('Codex tool_search_always_defer_mcp_tools stage:', stage);
console.log('OK    Codex safety switches are present and off');

const kimi = spawn('kimi', ['acp'], { cwd: folder, detached: true, stdio: ['pipe', 'pipe', 'inherit'] });
try {
  const rpc = new JsonRpcConnection(kimi);
  const init = await rpc.request('initialize', { protocolVersion: 1, clientCapabilities: ACP_CLIENT_CAPABILITIES }, 30_000);
  assert.equal(init.protocolVersion, 1);
  console.log('OK    kimi acp initialized');
} finally {
  kimi.stdin.end();
  killTree(kimi, { group: true });
}
const agy = openAntigravity({ command: 'agy', args: [] }, process.env.RUNNER_ANTIGRAVITY_HOME, folder);
try {
  await initializeAntigravity(agy.rpc, 30_000);
  console.log('OK    agy acp initialized');
} finally {
  await closeAntigravity(agy, null, null, { quick: true });
}
JS
then
  echo "FAIL  real agent CLI compatibility"
  failed=$((failed + 1))
fi

echo "== A whole chat inside the image (stand-in for Kimi)"
data="$(mktemp -d)"
mkdir -p "$data/fake"
sudo chown -R 10001:10001 "$data"
timeout 300 docker run -d --name agent-runner-e2e -p 127.0.0.1:4281:4280 -v "$data:/data" -v "$PWD/test/fixtures:/fake:ro" \
  -e RUNNER_PUBLIC_URL=https://agents.example.test -e RUNNER_KIMI_COMMAND='["node","/fake/fake-kimi.mjs"]' \
  -e FAKE_KIMI_STATE=/data/fake -e RUNNER_KIMI_QUIET_MS=800 \
  -e RUNNER_CODEX_COMMAND='["node","/fake/fake-codex.mjs"]' -e FAKE_CODEX_STATE=/data/fake claude-agent-runner:latest >/dev/null
base=http://127.0.0.1:4281
for _ in $(seq 1 30); do curl -fs "$base/api/ping" >/dev/null && break; sleep 1; done
password_json="$(sudo python3 -c 'import json, sys; print(json.dumps({"password": open(sys.argv[1]).read().strip()}))' "$data/app/initial-password.txt")"
cookie="$(printf '%s' "$password_json" | curl -s -D - -o /dev/null -H 'Content-Type: application/json' --data-binary @- "$base/api/login" | awk 'tolower($1) == "set-cookie:" { print $2 }' | cut -d';' -f1)"
check "signed in" yes "$(case "$cookie" in ar_session=?*) echo yes ;; *) echo no ;; esac)"
api() { curl -s -H "Cookie: $cookie" -H 'Content-Type: application/json' "$@"; }
project="$(api -X POST --data '{"name":"E2E Site","agent":"kimi","brief":"A small test website for the container check.","schedule":{"type":"interval","minutes":60}}' "$base/api/projects")"
id="$(printf '%s' "$project" | jq -r .id)"
folder="$(printf '%s' "$project" | jq -r .folder)"
check "a project was created" yes "$(case "$id" in '' | null) echo no ;; *) echo yes ;; esac)"
check "its folder is in the projects volume" "/data/projects/E2E Site" "$folder"
check "Kimi (stand-in) is ready" true "$(api "$base/api/agents?refresh=1" | jq -r '.kimi.loggedIn')"
run="$(api -X POST --data '{"message":"Please build the home page","new_conversation":true}' "$base/api/projects/$id/chat" | jq -r .runId)"
for _ in $(seq 1 60); do
  [ "$(api "$base/api/projects/$id" | jq -r '.active_run_id')" = null ] && break
  sleep 1
done
check "the chat run finished successfully" success "$(api "$base/api/runs/$run" | jq -r .status)"
check "the agent's reply is in the chat" yes "$(api "$base/api/runs/$run" | jq -r '[.logs[] | select(.type == "assistant") | .content] | join(" ")' | grep -q 'wrote hello.txt' && echo yes || echo no)"
check "the agent wrote its file in the project folder" yes "$(yes_if sudo test -f "$data/projects/E2E Site/hello.txt")"
check "the agent wrote its progress note to memory (through the memory service)" yes "$(api "$base/api/projects/$id/memory" | jq -r '.[] | select(.path == "/memories/progress.md") | .content' | grep -q 'Fake session work' && echo yes || echo no)"
check "a restore point was made before the run" true "$(api "$base/api/runs/$run" | jq -r '.restore_available')"
printf '<h1>Hello from the container</h1>' | sudo tee "$data/projects/E2E Site/index.html" >/dev/null
check "the website preview works" 200 "$(curl -s -o /dev/null -w '%{http_code}' -H "Cookie: $cookie" "$base/preview/$id/")"
check "the preview runs in a sandbox" yes "$(curl -s -D - -o /dev/null -H "Cookie: $cookie" "$base/preview/$id/" | grep -qi '^content-security-policy: sandbox' && echo yes || echo no)"
check "the project downloads as a ZIP" application/zip "$(curl -s -o /dev/null -w '%{content_type}' -H "Cookie: $cookie" "$base/api/projects/$id/download")"

echo "== A ChatGPT chat inside the image (stand-in for Codex)"
check "ChatGPT (stand-in) is ready" true "$(api "$base/api/agents?refresh=1" | jq -r '.codex.loggedIn')"
gpt="$(api -X POST --data '{"name":"E2E ChatGPT","agent":"codex","brief":"A small test website, built by ChatGPT.","schedule":{"type":"interval","minutes":60}}' "$base/api/projects" | jq -r .id)"
check "a ChatGPT project was created" yes "$(case "$gpt" in '' | null) echo no ;; *) echo yes ;; esac)"
gpt_run="$(api -X POST --data '{"message":"Please build the home page","new_conversation":true}' "$base/api/projects/$gpt/chat" | jq -r .runId)"
for _ in $(seq 1 60); do
  [ "$(api "$base/api/projects/$gpt" | jq -r '.active_run_id')" = null ] && break
  sleep 1
done
check "the ChatGPT chat run finished successfully" success "$(api "$base/api/runs/$gpt_run" | jq -r .status)"
check "ChatGPT wrote its file in the project folder" yes "$(yes_if sudo test -f "$data/projects/E2E ChatGPT/hello.txt")"
check "ChatGPT wrote its progress note to memory (through the memory service)" yes "$(api "$base/api/projects/$gpt/memory" | jq -r '.[] | select(.path == "/memories/progress.md") | .content' | grep -q 'Fake session work' && echo yes || echo no)"

echo "== Claude Code's tools (/api/mcp) inside the image"
mcp_types=(-H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream')
check "they need an access token" 401 "$(curl -s -o /dev/null -w '%{http_code}' "${mcp_types[@]}" --data '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' "$base/api/mcp")"
token="$(api -X POST --data '{"name":"CI"}' "$base/api/access-tokens" | jq -r .token)"
# tool NAME ARGUMENTS-JSON: the tool's answer (the text in the streamed JSON-RPC result).
tool() {
  curl -s -H "Authorization: Bearer $token" "${mcp_types[@]}" --data "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/call\",\"params\":{\"name\":\"$1\",\"arguments\":$2}}" "$base/api/mcp" \
    | sed -n 's/^data: //p' | jq -r '.result.content[0].text'
}
check "with a token, Claude Code sees the projects" yes "$(tool list_projects '{}' | jq -r '.[].name' | grep -qx 'E2E Site' && echo yes || echo no)"
reply="$(tool send_message "{\"project\":$id,\"message\":\"[fake:answer] How many pages are there?\",\"wait_seconds\":60}")"
check "a message sent by Claude Code gets the agent's reply in the same call" "done" "$(printf '%s' "$reply" | jq -r .status)"
check "... with the agent's words" yes "$(printf '%s' "$reply" | jq -r .reply | grep -q 'three pages' && echo yes || echo no)"
docker rm -f agent-runner-e2e >/dev/null

echo "== Automatic updates from GitHub (deploy/auto-deploy.sh)"
# The code is checked out here, not in /opt/agent-runner, so that name points here for these checks.
sudo ln -sfn "$PWD" /opt/agent-runner
key_dir="$(mktemp -d)"
ssh-keygen -q -t ed25519 -N '' -C ci-test -f "$key_dir/key"
check "they are set up with a key" yes "$(yes_if sudo bash deploy/auto-deploy.sh install "$(cat "$key_dir/key.pub")")"
check "... which can only start the update" 1 "$(sudo cat /home/agent-runner-deploy/.ssh/authorized_keys | grep -c '^restrict,command="sudo -n /usr/local/sbin/agent-runner-deploy ')"
deployer=(sudo -u agent-runner-deploy sudo -n /usr/local/sbin/agent-runner-deploy)
check "... and show the status" yes "$(yes_if "${deployer[@]}" status)"
check "... but nothing other than a commit of main" no "$(yes_if "${deployer[@]}" 'deadbeef; id')"
check "... cannot switch the updates off" no "$(yes_if "${deployer[@]}" uninstall)"
check "... and get no shell" no "$(yes_if sudo -u agent-runner-deploy sudo -n /bin/sh -c true)"
check "they can be removed again" yes "$(yes_if sudo bash deploy/auto-deploy.sh uninstall)"
check "... with their user" no "$(yes_if id agent-runner-deploy)"
sudo rm -f /opt/agent-runner
rm -rf "$key_dir"

echo
if [ "$failed" -eq 0 ]; then echo "All container checks passed."; else echo "$failed container check(s) failed."; fi
exit "$failed"
