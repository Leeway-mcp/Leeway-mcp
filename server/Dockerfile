# syntax=docker/dockerfile:1
# Leeway MCP server, isolated from the AI agent (docs/ISOLATION.md).
#
#   docker build -t leeway-mcp server/
#   docker run -i --rm --read-only --cap-drop ALL --security-opt no-new-privileges \
#     --tmpfs /tmp -v leeway-data:/data leeway-mcp                         # MCP over stdio
#   docker run ... -e LEEWAY_HTTP_TOKEN=... -p 127.0.0.1:3333:3333 leeway-mcp http   # Streamable HTTP
#
# Runtime: distroless Node.js 22 (no shell, no package manager), non-root UID 65532, works with a
# read-only root filesystem. All state (agent key, ledger, approvals, grants) lives in the volume /data.
# No secret is baked in: tokens and keys come from the environment or the /data volume at run time.
# Base images are pinned by digest; Dependabot (docker ecosystem) proposes updates.

# ---- build: production dependencies only, from the lockfile ----
# Runs on the build machine's platform: the dependencies are plain JavaScript (installed with
# --ignore-scripts), so the same node_modules serve every target platform without emulation.
# hadolint ignore=DL3029
FROM --platform=$BUILDPLATFORM node:22-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb AS build
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
 && npm cache clean --force
COPY src ./src
COPY README.md server.json ./
# the state directory: empty, mode 700, owned by the runtime user after COPY --chown;
# a new named volume mounted on /data inherits its owner and mode
RUN mkdir -p /out/data && chmod 0700 /out/data

# ---- runtime ----
FROM gcr.io/distroless/nodejs22-debian12:nonroot@sha256:13593b7570658e8477de39e2f4a1dd25db2f836d68a0ba771251572d23bb4f8e
ARG VERSION=0.7.3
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

WORKDIR /app
COPY --from=build --chown=0:0 /app /app
COPY --from=build --chown=65532:65532 /out/data /data

# Every state file in the one volume. The owner key is NOT here: the server only needs the public
# key (LEEWAY_OWNER_PUBKEY); the encrypted private key stays with the owner (docs/ISOLATION.md).
ENV NODE_ENV=production \
    HOME=/data \
    LEEWAY_AGENT_KEY_FILE=/data/agent-key.json \
    LEEWAY_APPROVALS=/data/approvals.json \
    LEEWAY_LEDGER_LOG=/data/ledger.jsonl \
    LEEWAY_LEDGER=/data/ledger.json \
    LEEWAY_GRANTS=/data/grants.json \
    LEEWAY_OWNER_KEY_FILE=/run/leeway-owner/owner-key.json \
    LEEWAY_HTTP_HOST=0.0.0.0 \
    PORT=3333
VOLUME ["/data"]
USER 65532:65532
EXPOSE 3333

# HTTP mode only: GET /health. In stdio mode (no LEEWAY_HTTP_TOKEN) there is nothing to probe and the
# check reports the running process as healthy.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["/nodejs/bin/node", "-e", "if(!process.env.LEEWAY_HTTP_TOKEN)process.exit(0);fetch('http://127.0.0.1:'+(process.env.PORT||3333)+'/health',{signal:AbortSignal.timeout(4000)}).then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]

# no arguments: MCP over stdio. Pass `http` for Streamable HTTP, or any CLI command (doctor, init-wallet, ...)
ENTRYPOINT ["/nodejs/bin/node", "/app/src/index.js"]
