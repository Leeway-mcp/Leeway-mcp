# shellcheck shell=bash
# shellcheck disable=SC2034 # the paths and settings below are used by the scripts that source this file
# Shared helpers for deploy/newhost/*.sh (sourced, never run). Installed as /opt/leeway/bin/lib.sh.
#
# Secrets rule for every helper here: a secret value is never put on a command line (ps, sudo's auth.log), never
# printed, never written to a file that is not root 600. Values travel through pipes from shell builtins (printf) or
# through the environment of a single awk process.

LEEWAY_DIR=${LEEWAY_DIR:-/opt/leeway}
LEEWAY_CONF=${LEEWAY_CONF:-$LEEWAY_DIR/newhost.conf}
REPO_DIR=$LEEWAY_DIR/repo
CREW_DIR=$LEEWAY_DIR/crew
OPS_DIR=$LEEWAY_DIR/ops
CADDY_D=$LEEWAY_DIR/caddy.d
NEWHOST_DIR=$LEEWAY_DIR/newhost # a copy of deploy/newhost, kept for reruns: sudo bash /opt/leeway/newhost/bootstrap.sh
CREW_DATA=/var/lib/leeway-crew
CREW_PUBLIC=/var/lib/leeway-crew-public
OPS_DATA=/var/lib/leeway-ops
OPS_BACKUPS=/var/backups/leeway-ops
CREW_BACKUPS=/var/backups/leeway-crew
CADDY_IMAGE=caddy:2.11-alpine
# the uid:gid the Node containers run as (user: "1000:1000" in deploy/leeway-crew and deploy/leeway-ops)
APP_UID=1000
APP_GID=1000

log() { printf '==> %s\n' "$*"; }
note() { printf '    %s\n' "$*"; }
warn() { printf '!!  %s\n' "$*" >&2; }
die() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

need_root() { [ "$(id -u)" -eq 0 ] || die "run as root (sudo $0 ...)"; }

load_conf() {
  DEPLOY_USER=leeway
  WITH_OPS=0
  # shellcheck disable=SC1090
  [ -r "$LEEWAY_CONF" ] && . "$LEEWAY_CONF"
  :
}

# env_has FILE VAR: true when VAR is set to a non-empty value in FILE (the last line wins, as in docker's env_file).
env_has() {
  [ -r "$1" ] || return 1
  awk -F= -v k="$2" '$1 == k { v = substr($0, length(k) + 2) } END { exit (length(v) ? 0 : 1) }' "$1"
}

# env_count FILE VAR: how many lines set VAR (any value).
env_count() {
  [ -r "$1" ] || { echo 0; return; }
  awk -F= -v k="$2" '$1 == k { n++ } END { print n + 0 }' "$1"
}

# env_get FILE VAR: prints the value. Only ever used inside $(...) and passed on through a pipe or an environment.
env_get() {
  awk -F= -v k="$2" '$1 == k { v = substr($0, length(k) + 2) } END { printf "%s", v }' "$1"
}

# env_put FILE VAR: sets VAR to the value read from stdin (first line), replacing every earlier line of VAR. The file
# is rewritten in place (same inode, owner and mode); a new file is created root 600.
env_put() {
  local f=$1 k=$2 v t
  IFS= read -r v || [ -n "$v" ] || die "env_put $k: empty input"
  [ -e "$f" ] || install -m 600 -o root -g root /dev/null "$f"
  t=$(mktemp) || die "mktemp"
  chmod 600 "$t"
  K="$k" V="$v" awk 'BEGIN { k = ENVIRON["K"] } index($0, k "=") == 1 { next } { print } END { print k "=" ENVIRON["V"] }' "$f" > "$t" \
    || { rm -f "$t"; die "env_put $k failed"; }
  cat "$t" > "$f"
  rm -f "$t"
}

# env_drop FILE VAR...: removes every line that sets one of the VARs.
env_drop() {
  local f=$1 t; shift
  [ -e "$f" ] || return 0
  t=$(mktemp) || die "mktemp"
  chmod 600 "$t"
  KEYS="$*" awk 'BEGIN { n = split(ENVIRON["KEYS"], a, " "); for (i = 1; i <= n; i++) drop[a[i]] = 1 }
    { split($0, p, "="); if (p[1] in drop) next; print }' "$f" > "$t" || { rm -f "$t"; die "env_drop failed"; }
  cat "$t" > "$f"
  rm -f "$t"
}

# gen_secret FILE VAR NBYTES: generates VAR with openssl straight into FILE, only when it is missing or empty.
gen_secret() {
  if env_has "$1" "$2"; then
    note "$2: kept (already set)"
  else
    openssl rand -hex "$3" | env_put "$1" "$2"
    note "$2: generated"
  fi
}

# secure_file FILE: root-owned, mode 600.
secure_file() { if [ -e "$1" ]; then chown root:root "$1" && chmod 600 "$1"; fi; }

# Writes /opt/leeway/caddy.env from crew.env and ops.env. Returns 0 when the content changed (the web container must
# then be recreated), 1 when it is unchanged.
sync_caddy_env() {
  local out=$LEEWAY_DIR/caddy.env t
  t=$(mktemp) || die "mktemp"
  chmod 600 "$t"
  {
    echo "# Written by deploy/newhost (sync_caddy_env) from crew.env and ops.env. Do not edit: rerun bootstrap.sh."
    if [ -r "$CREW_DIR/crew.env" ]; then
      printf 'CREW_PROXY_SECRET=%s\n' "$(env_get "$CREW_DIR/crew.env" CREW_PROXY_SECRET)"
    else
      echo "CREW_PROXY_SECRET="
    fi
    if [ -r "$OPS_DIR/ops.env" ]; then
      printf 'OPS_PROXY_SECRET=%s\n' "$(env_get "$OPS_DIR/ops.env" OPS_PROXY_SECRET)"
    else
      echo "OPS_PROXY_SECRET="
    fi
  } > "$t"
  if [ -e "$out" ] && cmp -s "$t" "$out"; then
    rm -f "$t"; secure_file "$out"; return 1
  fi
  install -m 600 -o root -g root "$t" "$out"
  rm -f "$t"
  return 0
}

# install_file SRC DST MODE [nobak]: copies when the content differs (keeps a dated copy of the old one, except with
# nobak: for /etc/cron.d and /etc/logrotate.d, where a stray copy could be read as config). Returns 0 when it changed
# DST, 1 when DST was already identical.
install_file() {
  local src=$1 dst=$2 mode=$3 bak=${4:-bak}
  [ -r "$src" ] || die "missing $src"
  if [ -e "$dst" ] && cmp -s "$src" "$dst"; then
    chmod "$mode" "$dst"; return 1
  fi
  if [ -e "$dst" ] && [ "$bak" != nobak ]; then cp -p "$dst" "$dst.bak-$(date -u +%Y%m%dT%H%M%SZ)"; fi
  install -m "$mode" -o root -g root "$src" "$dst"
  return 0
}

# The pinned Node image, read from the versioned crew compose file (one source of truth, docs/OPS-DEPLOY.md "Node image").
node_image() {
  sed -nE 's/^[[:space:]]*image:[[:space:]]*(node:[^[:space:]#]+).*/\1/p' "$REPO_DIR/deploy/leeway-crew/docker-compose.yml" | head -n 1
}

# caddy_validate: validates /opt/leeway/Caddyfile with the optional files, in a throwaway container with the real env.
caddy_validate() {
  docker run --rm --env-file "$LEEWAY_DIR/caddy.env" \
    -v "$LEEWAY_DIR/Caddyfile:/etc/caddy/Caddyfile:ro" -v "$CADDY_D:/etc/caddy/caddy.d:ro" \
    "$CADDY_IMAGE" caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null 2>&1
}

# crew_token_set: the bot token is in bot.env (or, after a restore of an old crew.env, still in crew.env).
crew_token_set() { env_has "$CREW_DIR/bot.env" CREW_BOT_TOKEN || env_has "$CREW_DIR/crew.env" CREW_BOT_TOKEN; }

compose_web() { docker compose --project-directory "$LEEWAY_DIR" -f "$LEEWAY_DIR/docker-compose.yml" "$@"; }
compose_crew() { (cd "$CREW_DIR" && docker compose "$@"); }
compose_ops() { (cd "$OPS_DIR" && docker compose "$@"); }

container_running() { [ "$(docker inspect -f '{{.State.Running}}' "$1" 2>/dev/null)" = true ]; }
