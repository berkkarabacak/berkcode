# Claude Agent Runner, web version (server mode). See deploy/HANDOVER.md.
# Everything that must survive an update lives in the /data volume: the app's database and backups, the projects,
# and the agents' home (Kimi's login and sessions, npm and git settings), with ChatGPT's login and sessions (Codex) in
# /data/app/codex and Gemini's Google login and sessions in /data/app/gemini. The app's code is read-only for the app.
FROM node:24-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl git ripgrep procps tini \
 && rm -rf /var/lib/apt/lists/*

# Change KIMI_VERSION to a newer release to upgrade the CLI.
ARG KIMI_VERSION=2.8.1
ARG CODEX_VERSION=0.172.0
ARG GEMINI_VERSION=0.71.1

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

# OpenAI's Codex CLI for the ChatGPT agent, the version the app was tested with; its login lives in the volume
# (CODEX_HOME below).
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
    GEMINI_CLI_HOME=/data/app/gemini

USER runner
EXPOSE 4280
HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:4280/api/ping').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "src/server.js", "--port=4280"]
