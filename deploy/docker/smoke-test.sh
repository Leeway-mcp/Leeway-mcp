#!/usr/bin/env bash
# Smoke test for the Leeway image: hardening, stdio MCP, HTTP /health, doctor --health, compose file.
# Runs in CI (.github/workflows/docker.yml) and locally:
#   docker build -t leeway-mcp:test server/ && bash deploy/docker/smoke-test.sh leeway-mcp:test
set -euo pipefail

IMG="${1:-leeway-mcp:test}"
HERE="$(cd "$(dirname "$0")" && pwd)"
VOL="leeway-smoke-$$"
NAME="leeway-smoke-http-$$"
PORT="${SMOKE_PORT:-38333}"
TOKEN="smoke-agent-token-$(date +%s)-0123456789"
HARD=(--read-only --cap-drop ALL --security-opt no-new-privileges:true --tmpfs /tmp:rw,noexec,nosuid,size=16m -v "$VOL:/data")
fail=0
ok()  { echo "ok   $*"; }
bad() { echo "FAIL $*"; fail=1; }
cleanup() { docker rm -f "$NAME" >/dev/null 2>&1 || true; docker volume rm -f "$VOL" >/dev/null 2>&1 || true; }
trap cleanup EXIT

# 1. image metadata: non-root user, volume, labels, healthcheck, no secrets in the config
user="$(docker image inspect -f '{{.Config.User}}' "$IMG")"
[ "$user" = "65532:65532" ] && ok "image user is $user" || bad "image user is '$user', expected 65532:65532"
docker image inspect -f '{{json .Config.Volumes}}' "$IMG" | grep -q '"/data"' && ok "declares volume /data" || bad "no /data volume"
docker image inspect -f '{{index .Config.Labels "org.opencontainers.image.licenses"}}' "$IMG" | grep -qx MIT && ok "licence label" || bad "licence label missing"
docker image inspect -f '{{json .Config.Healthcheck}}' "$IMG" | grep -q '"doctor","--health"' && ok "healthcheck runs doctor --health" || bad "no doctor healthcheck"
if docker image inspect -f '{{json .Config.Env}}' "$IMG" | grep -Eq 'LEEWAY_(HTTP_TOKEN|ADMIN_TOKEN|AGENT_KEY|TELEGRAM_BOT_TOKEN|OWNER_PUBKEY|SLACK_WEBHOOK_URL|SLACK_BOT_TOKEN|DISCORD_WEBHOOK_URL|SMTP_PASS|APPROVAL_WEBHOOK_SECRET|PROXY_UPSTREAM|PROXY_TOKEN|PROXY_CLIENT_TOKENS)='; then bad "a secret is baked into the image env"; else ok "no secret in the image env"; fi

# 2. runtime: uid, read-only root, /data writable by the server user
uid="$(docker run --rm "${HARD[@]}" --entrypoint node "$IMG" -e 'process.stdout.write(String(process.getuid()))')"
[ "$uid" = "65532" ] && ok "runs as uid $uid" || bad "runs as uid '$uid'"
ro="$(docker run --rm "${HARD[@]}" --entrypoint node "$IMG" -e 'try{require("fs").writeFileSync("/app/x","")}catch(e){process.stdout.write(e.code)}')"
[ "$ro" = "EROFS" ] && ok "root filesystem is read-only (EROFS)" || bad "root filesystem write gave '$ro'"
# outputs are captured before grep reads them: with pipefail, `docker run | grep -q` fails when grep exits on the
# first match and docker then dies of SIGPIPE writing the rest
iw="$(docker run --rm "${HARD[@]}" --network none "$IMG" init-wallet 2>&1 || true)"
grep -q 'agent wallet' <<<"$iw" && ok "init-wallet writes the key to /data" || { bad "init-wallet failed"; echo "$iw"; }
mode="$(docker run --rm "${HARD[@]}" --entrypoint node "$IMG" -e 'const fs=require("fs");process.stdout.write((fs.statSync("/data").mode&0o777).toString(8)+" "+(fs.statSync("/data/agent-key.json").mode&0o777).toString(8))')"
[ "$mode" = "700 600" ] && ok "/data is 700, key file is 600" || bad "modes are '$mode', expected '700 600'"

ver="$(docker run --rm "${HARD[@]}" --entrypoint node "$IMG" -p 'process.versions.node.split(".")[0]')"
# the image is pinned to Node.js 24 (LTS); .github/dependabot.yml ignores node major bumps. Moving to another major
# is a deliberate change: base images, this check, server/scripts/container-smoke.mjs and docs/ISOLATION.md together
[ "$ver" = "24" ] && ok "Node.js $ver" || bad "Node.js major is '$ver', expected 24: the image is pinned to Node.js 24 LTS; a base-image major bump (e.g. a Dependabot node:$ver PR) needs this check, server/scripts/container-smoke.mjs and docs/ISOLATION.md updated in the same change"
if docker run --rm "${HARD[@]}" --entrypoint /bin/sh "$IMG" -c 'command -v npm || command -v npx || command -v yarn || command -v corepack' >/dev/null 2>&1; then bad "a package manager is left in the runtime image"; else ok "no npm, npx, yarn or corepack in the runtime image"; fi

# 3. doctor inside the container sees the container and the read-only root
doc="$(docker run --rm "${HARD[@]}" --network none "$IMG" doctor || true)"
grep -Eq '✓ isolation +container: .*uid 65532 · root filesystem read-only' <<<"$doc" && ok "doctor reports container, uid and read-only root" || { bad "doctor isolation line"; echo "$doc"; }

docker run --rm "${HARD[@]}" --network none "$IMG" doctor --health >/dev/null && ok "doctor --health passes (stdio, offline)" || bad "doctor --health failed"

# 4. stdio: initialize + tools/list over a pipe
out="$(printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"smoke","version":"1"}}}' \
  '{"jsonrpc":"2.0","method":"notifications/initialized"}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' \
  | timeout 60 docker run -i --rm "${HARD[@]}" --no-healthcheck "$IMG" 2>/dev/null || true)"
grep -q '"serverInfo":{"name":"leeway-mcp"' <<<"$out" && ok "stdio initialize" || bad "stdio initialize: $out"
n="$(grep -o '"name":"[a-z_0-9]*","title"' <<<"$out" | wc -l | tr -d ' ')"
[ "$n" -ge 20 ] && ok "stdio tools/list returned $n tools" || bad "stdio tools/list returned $n tools"

# 5. HTTP: /health, auth on /mcp, Docker health status
docker run -d --name "$NAME" "${HARD[@]}" -e LEEWAY_HTTP_TOKEN="$TOKEN" -p "127.0.0.1:$PORT:3333" "$IMG" http >/dev/null
for _ in $(seq 1 30); do curl -fsS "http://127.0.0.1:$PORT/health" >/dev/null 2>&1 && break; sleep 1; done
curl -fsS "http://127.0.0.1:$PORT/health" | grep -q '"ok":true' && ok "HTTP /health" || { bad "HTTP /health"; docker logs "$NAME"; }
code="$(curl -s -o /dev/null -w '%{http_code}' -X POST "http://127.0.0.1:$PORT/mcp" -H 'Content-Type: application/json' -d '{}')"
[ "$code" = "401" ] && ok "/mcp without the agent token is 401" || bad "/mcp without token gave $code"
code="$(curl -s -o /dev/null -w '%{http_code}' -X POST "http://127.0.0.1:$PORT/mcp" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"smoke","version":"1"}}}')"
[ "$code" = "200" ] && ok "/mcp initialize with the agent token is 200" || bad "/mcp initialize gave $code"
code="$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/dashboard")"
[ "$code" = "404" ] && ok "dashboard is off without an owner token" || bad "dashboard gave $code"
health=""
# the first probe runs one --interval (30s) after the start
for _ in $(seq 1 60); do health="$(docker inspect -f '{{.State.Health.Status}}' "$NAME")"; [ "$health" = "healthy" ] && break; sleep 1; done
[ "$health" = "healthy" ] && ok "Docker health status: healthy" || { bad "Docker health status: $health"; docker inspect -f '{{json .State.Health}}' "$NAME"; docker logs "$NAME" 2>&1 | tail -20; }

# 6. compose file parses (with the example env files when no real ones exist; removed afterwards)
if docker compose version >/dev/null 2>&1; then
  made=()
  for f in leeway agent firewall; do [ -e "$HERE/$f.env" ] || { cp "$HERE/$f.env.example" "$HERE/$f.env"; made+=("$HERE/$f.env"); }; done
  docker compose -f "$HERE/docker-compose.yml" --profile owner --profile agent-example --profile firewall config -q && ok "docker compose config" || bad "docker compose config"
  [ "${#made[@]}" -eq 0 ] || rm -f "${made[@]}"
fi

[ "$fail" = 0 ] && echo "all smoke checks passed" || { echo "smoke test failed"; exit 1; }
