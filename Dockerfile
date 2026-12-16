# Claude Agent Runner, web version (server mode). See deploy/HANDOVER.md.
# Everything that must survive an update lives in the /data volume: the app's database and backups, the projects,
# and the agents' home (Kimi's login and sessions, npm and git settings), with ChatGPT's login and sessions (Codex) in
# /data/app/codex, OpenAI API in /data/app/codex-api and Antigravity in /data/app/antigravity.
FROM node:24-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl git ripgrep procps tini \
 && rm -rf /var/lib/apt/lists/*

# Change KIMI_VERSION to a newer release to upgrade the CLI.
ARG KIMI_VERSION=2.10.0

# Kimi Code CLI with its official installer (glibc build) into /opt/kimi-code; its login lives in the volume.
RUN set -eu; \
    script=/tmp/kimi-install.sh; \
    attempt=1; \
    while [ "$attempt" -le 5 ]; do \
        if curl -fsSL --retry 3 --retry-delay 5 --retry-all-errors --connect-timeout 20 --max-time 180 --output "$script" https://code.kimi.com/kimi-code/install.sh \
            && KIMI_INSTALL_DIR=/opt/kimi-code KIMI_NO_MODIFY_PATH=1 KIMI_VERSION="$KIMI_VERSION" bash "$script" \
            && /opt/kimi-code/bin/kimi --version; then \
            rm -f "$script"; \
            exit 0; \
        fi; \
        echo "Kimi CLI installation attempt ${attempt}/5 failed." >&2; \
        rm -rf /opt/kimi-code; \
        if [ "$attempt" -lt 5 ]; then \
            sleep "$((attempt * 15))"; \
        fi; \
        attempt=$((attempt + 1)); \
    done; \
    rm -f "$script"; \
    exit 1

# Google's Antigravity CLI, pinned to a verified GitHub release for each server architecture.
ARG AGY_VERSION=1.5.31
ARG AGY_TAG=1.5.31
ARG AGY_SHA256_X64=5aa8b7ef5fe9c5d008bfceeb9db6ad9519f5a4be4b32d15711e5991e9138d076
ARG AGY_SHA256_ARM64=821aa8ed33fc494b53f178b1a77b6fb9e9bbb4fd3f9e41ea32fb6ded19be4d08
RUN set -eu; \
    case "$(dpkg --print-architecture)" in \
      amd64) arch=x64; checksum="$AGY_SHA256_X64" ;; \
      arm64) arch=arm64; checksum="$AGY_SHA256_ARM64" ;; \
      *) echo "Unsupported Antigravity CLI architecture" >&2; exit 1 ;; \
    esac; \
    work="$(mktemp -d)"; \
    curl -fsSL --retry 5 --retry-delay 5 --retry-all-errors --connect-timeout 20 --max-time 180 \
      -o "$work/agy.tar.gz" "https://github.com/google-antigravity/antigravity-cli/releases/download/${AGY_TAG}/agy_cli_linux_${arch}.tar.gz"; \
    printf '%s  %s\n' "$checksum" "$work/agy.tar.gz" | sha256sum -c -; \
    tar -xzf "$work/agy.tar.gz" -C "$work" antigravity; \
    install -m 0755 "$work/antigravity" /usr/local/bin/agy; \
    rm -r "$work"; \
    AGY_CLI_DISABLE_AUTO_UPDATE=true agy --version

# OpenAI's Codex CLI for the ChatGPT agent, the version the app was tested with; its login lives in the volume
# (CODEX_HOME below).
ARG CODEX_VERSION=0.178.0
RUN npm install -g --fetch-retries=5 --fetch-retry-mintimeout=10000 --fetch-retry-maxtimeout=60000 \
       "@openai/codex@${CODEX_VERSION}" \
 && npm cache clean --force && codex --version

# The app runs as an unprivileged user with its home in the volume (uid 10001: no user of that number on the host).
RUN groupadd --gid 10001 runner && useradd --uid 10001 --gid runner --home-dir /data/home --no-create-home --shell /bin/bash runner

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY . .

ENV NODE_ENV=production \
    RUNNER_SERVER=1 \
    RUNNER_HOST=0.0.0.0 \
    RUNNER_DATA_DIR=/data/app \
    RUNNER_PROJECTS_DIR=/data/projects \
    HOME=/data/home \
    PATH=/opt/kimi-code/bin:$PATH \
    KIMI_CODE_NO_AUTO_UPDATE=1 \
    RUNNER_CODEX_HOME=/data/app/codex \
    RUNNER_CODEX_API_HOME=/data/app/codex-api \
    CODEX_HOME=/data/app/codex \
    AGY_CLI_DISABLE_AUTO_UPDATE=true \
    RUNNER_ANTIGRAVITY_HOME=/data/app/antigravity

USER runner
EXPOSE 4280
HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:4280/api/ping').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "src/server.js", "--port=4280"]
