# Claude Agent Runner, web version (server mode). See deploy/HANDOVER.md.
# Everything that must survive an update lives in the /data volume: the app's database and backups, the projects,
# and the agents' home (Kimi's login and sessions, npm and git settings), with ChatGPT's login and sessions (Codex) in
# /data/app/codex, Gemini in /data/app/gemini and Antigravity in /data/app/antigravity.
FROM node:24-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl git ripgrep procps tini \
 && rm -rf /var/lib/apt/lists/*

# Change KIMI_VERSION to a newer release to upgrade the CLI.
ARG KIMI_VERSION=2.8.1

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
ARG AGY_VERSION=1.5.23
ARG AGY_SHA256_X64=c393f8dbcfc97c1b240b7475500ae18779e84036169b388fabd13f19e29f955c
ARG AGY_SHA256_ARM64=ddfafac9ff4370d5d47b62ce941c54489c2baa3d9dfce941807abe98102e9bd9
RUN set -eu; \
    case "$(dpkg --print-architecture)" in \
      amd64) arch=x64; checksum="$AGY_SHA256_X64" ;; \
      arm64) arch=arm64; checksum="$AGY_SHA256_ARM64" ;; \
      *) echo "Unsupported Antigravity CLI architecture" >&2; exit 1 ;; \
    esac; \
    work="$(mktemp -d)"; \
    curl -fsSL --retry 5 --retry-delay 5 --retry-all-errors --connect-timeout 20 --max-time 180 \
      -o "$work/agy.tar.gz" "https://github.com/google-antigravity/antigravity-cli/releases/download/${AGY_VERSION}/agy_cli_linux_${arch}.tar.gz"; \
    printf '%s  %s\n' "$checksum" "$work/agy.tar.gz" | sha256sum -c -; \
    tar -xzf "$work/agy.tar.gz" -C "$work" antigravity; \
    install -m 0755 "$work/antigravity" /usr/local/bin/agy; \
    rm -r "$work"; \
    AGY_CLI_DISABLE_AUTO_UPDATE=true agy --version

# OpenAI's Codex CLI for the ChatGPT agent, the version the app was tested with; its login lives in the volume
# (CODEX_HOME below).
ARG CODEX_VERSION=0.172.0
ARG GEMINI_VERSION=0.71.1
RUN npm install -g --fetch-retries=5 --fetch-retry-mintimeout=10000 --fetch-retry-maxtimeout=60000 \
       "@openai/codex@${CODEX_VERSION}" "@google/gemini-cli@${GEMINI_VERSION}" \
 && npm cache clean --force && codex --version && gemini --version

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
    CODEX_HOME=/data/app/codex \
    GEMINI_CLI_HOME=/data/app/gemini \
    AGY_CLI_DISABLE_AUTO_UPDATE=true \
    RUNNER_ANTIGRAVITY_HOME=/data/app/antigravity

USER runner
EXPOSE 4280
HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:4280/api/ping').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "src/server.js", "--port=4280"]
