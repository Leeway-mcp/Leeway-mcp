# syntax=docker/dockerfile:1
# Leeway MCP server, isolated from the AI agent (docs/ISOLATION.md).
#
#   docker build -t leeway-mcp server/
#   docker run -i --rm --read-only --cap-drop ALL --security-opt no-new-privileges:true \
#     --tmpfs /tmp:rw,noexec,nosuid,size=16m -v leeway-data:/data leeway-mcp           # MCP over stdio
#   docker run ... --env-file leeway.env -p 127.0.0.1:3333:3333 leeway-mcp http      # Streamable HTTP (+ /decide, dashboard)
#   docker run ... --env-file leeway.env -p 127.0.0.1:8545:8545 leeway-mcp proxy     # Leeway Firewall (JSON-RPC proxy)
#   docker run ... --env-file signer.env leeway-mcp signer-rpc                         # the key holder behind the firewall
#   The sidecar (bot -> firewall -> signer, the key out of the bot's reach): deploy/sidecar, docs/SIDECAR.md
#
# Runtime: Node.js 24 on Alpine, pinned by digest (multi-arch index: linux/amd64, linux/arm64), with npm, npx, yarn
# and corepack removed (nothing is installed at run time). Runs as the non-root user 65532:65532, works with a
# read-only root filesystem, and keeps every state file (agent key, ledger, approvals, grants, sessions, intents,
# radar state, decision-link secret) in one volume, /data. No secret is baked in: tokens, keys and limits come from an
# env file at run time (the image env only holds paths, the bind address and the port). The health check is
# `leeway-mcp doctor --health`: offline checks plus this server's own /health in HTTP mode.
# Base images are pinned by digest; Dependabot (docker ecosystem) proposes updates.

# ---- build: production dependencies only, from the lockfile ----
# Runs on the build machine's platform: the dependencies are plain JavaScript (installed with --ignore-scripts), so
# the same node_modules serve every target platform without emulation.
# hadolint ignore=DL3029
FROM --platform=$BUILDPLATFORM node:24.24.0-alpine3.24@sha256:0a86784c21bbebb1d901d01fcfb06659da580c0d7e81a712d93e4fa2fb3a89f0 AS build
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
 && npm cache clean --force
COPY src ./src
COPY README.md server.json ./

# ---- runtime ----
FROM node:24.24.0-alpine3.24@sha256:0a86784c21bbebb1d901d01fcfb06659da580c0d7e81a712d93e4fa2fb3a89f0
ARG VERSION=1.14.0
ARG REVISION=unknown
LABEL org.opencontainers.image.title="leeway-mcp" \
      org.opencontainers.image.description="Policy-guarded wallet MCP server for AI agents: risk scans, guarded swaps, pre-sign simulation, x402 payments and human approvals." \
      org.opencontainers.image.source="https://github.com/Leeway-mcp/Leeway-mcp" \
      org.opencontainers.image.url="https://github.com/Leeway-mcp/Leeway-mcp" \
      org.opencontainers.image.documentation="https://github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/ISOLATION.md" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${REVISION}" \
      org.opencontainers.image.licenses="MIT" \
      io.modelcontextprotocol.server.name="io.github.Leeway-mcp/leeway-mcp"

# node only: no package managers in the runtime image, and a dedicated user and group 65532 (no shell, no home).
# The state directory /data is made here, empty, mode 700, owned by 65532: not with COPY, which does not reliably
# keep a copied directory's own mode (BuildKit can create the missing destination with 755). A new named volume mounted on /data inherits this
# owner and mode (deploy/docker/smoke-test.sh and server/scripts/container-smoke.mjs check both).
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
      /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-* \
 && addgroup -S -g 65532 leeway \
 && adduser -S -D -H -h /data -s /sbin/nologin -u 65532 -G leeway leeway \
 && mkdir -m 0700 /data \
 && chown 65532:65532 /data

WORKDIR /app
COPY --from=build --chown=0:0 /app /app

# Every state file in the one volume. The owner key is NOT here: the server only needs the public key
# (LEEWAY_OWNER_PUBKEY); the encrypted private key stays with the owner (docs/ISOLATION.md).
ENV NODE_ENV=production \
    HOME=/data \
    LEEWAY_AGENT_KEY_FILE=/data/agent-key.json \
    LEEWAY_APPROVALS=/data/approvals.json \
    LEEWAY_LEDGER_LOG=/data/ledger.jsonl \
    LEEWAY_LEDGER=/data/ledger.json \
    LEEWAY_GRANTS=/data/grants.json \
    LEEWAY_SESSIONS=/data/sessions.json \
    LEEWAY_INTENTS=/data/intents.json \
    LEEWAY_DECISION_SECRET_FILE=/data/decision-link.key \
    LEEWAY_OWNER_KEY_FILE=/run/leeway-owner/owner-key.json \
    LEEWAY_HTTP_HOST=0.0.0.0 \
    PORT=3333
VOLUME ["/data"]
USER 65532:65532
# 3333: MCP over HTTP, the owner dashboard and /decide · 8545: Leeway Firewall (`proxy`, LEEWAY_PROXY_PORT) ·
# 8546: the sidecar's key holder (`signer-rpc`, LEEWAY_SIGNER_RPC_PORT; publish it on no host port)
EXPOSE 3333 8545 8546

# Offline doctor (configuration, owner key, ledger chain, approvals store, isolation signals) and, in HTTP mode, this
# server's own GET /health. Prints only problems. Firewall containers pass --probe http://127.0.0.1:8545/health.
HEALTHCHECK --interval=30s --timeout=10s --start-period=20s --retries=3 \
  CMD ["node", "/app/src/index.js", "doctor", "--health"]

# no arguments: MCP over stdio. Pass `http` for Streamable HTTP, `proxy` for the firewall, or any CLI command
ENTRYPOINT ["node", "/app/src/index.js"]
# the base image's CMD ["node"] would become an argument: none by default (stdio)
CMD []
