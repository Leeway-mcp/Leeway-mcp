#!/usr/bin/env bash
# Leeway on a dedicated host (Ubuntu 24.04): one script that turns a fresh VPS into leeway.icu. Safe to run again: every
# step checks what is already there, keeps secrets and data, and only restarts what changed.
#
#   scp -r deploy/newhost root@<IP>:/tmp/newhost        (from a checkout that has this folder)
#   ssh -t root@<IP> 'sudo bash /tmp/newhost/bootstrap.sh'
#   later runs: sudo bash /opt/leeway/newhost/bootstrap.sh (the script keeps a copy of this folder there)
#
# Options (or the same names as environment variables):
#   --deploy-user NAME   the deploy user (default: leeway). Owns /opt/leeway/repo; runs the 10-minute pull.
#   --with-ops           also prepare Leeway Ops (docs/OPS-DEPLOY.md part 3): compose, ops.env, data dirs, Caddy routes.
#   --no-firewall        do not touch ufw.          --no-ssh-hardening   do not add the sshd drop-in.
#   --branch NAME        branch of the first clone (default: main). The pull gate always follows main.
#
# What it never does: write a bot token (the owner does that, RUNBOOK.md step 4), print a secret, run git as root in
# /opt/leeway/repo, or start a second poller of the bot token (crew starts only once bot.env holds the token).
# This is NOT deploy/setup.sh (nginx + certbot + an ungated root pull): that script stays for its own use; this host
# uses Caddy and the CI-gated pull, like the shared VPS did.
set -euo pipefail
umask 022

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=lib.sh
. "$HERE/lib.sh"

REPO_URL=${REPO_URL:-https://github.com/Leeway-mcp/Leeway-mcp.git}
BRANCH=${BRANCH:-main}
FIREWALL=${FIREWALL:-1}
SSH_HARDENING=${SSH_HARDENING:-1}
FIX_OWNERSHIP=${FIX_OWNERSHIP:-0}
ENV_DEPLOY_USER=${DEPLOY_USER:-}
ENV_WITH_OPS=${WITH_OPS:-}
load_conf # an earlier run's choices (/opt/leeway/newhost.conf), then the environment, then the options below
DEPLOY_USER=${ENV_DEPLOY_USER:-$DEPLOY_USER}
WITH_OPS=${ENV_WITH_OPS:-$WITH_OPS}

while [ $# -gt 0 ]; do
  case "$1" in
    --deploy-user) DEPLOY_USER=${2:?}; shift 2 ;;
    --with-ops) WITH_OPS=1; shift ;;
    --no-firewall) FIREWALL=0; shift ;;
    --no-ssh-hardening) SSH_HARDENING=0; shift ;;
    --branch) BRANCH=${2:?}; shift 2 ;;
    --fix-ownership) FIX_OWNERSHIP=1; shift ;;
    -h|--help) sed -n '2,18p' "$0"; exit 0 ;;
    *) die "unknown option $1" ;;
  esac
done

need_root
cd / # sudo -u <deploy user> git ... must not start in a directory that user cannot read (/root)
case "$DEPLOY_USER" in ''|root|*[!a-z0-9_-]*) die "bad deploy user name: '$DEPLOY_USER'";; esac

. /etc/os-release
[ "${ID:-}" = ubuntu ] || warn "written for Ubuntu 24.04; this is ${PRETTY_NAME:-unknown}. Continuing."
[ "${VERSION_ID:-}" = 24.04 ] || warn "tested target is Ubuntu 24.04 (found ${VERSION_ID:-?})."

# ---------------------------------------------------------------------------------------------------------------------
log "1/11 packages"
export DEBIAN_FRONTEND=noninteractive
apt-get -o DPkg::Lock::Timeout=900 update -qq
apt-get -o DPkg::Lock::Timeout=900 install -y -qq ca-certificates curl git python3 cron openssl ufw logrotate jq gzip >/dev/null
systemctl enable --now cron >/dev/null 2>&1 || true

log "2/11 Docker Engine + compose plugin (download.docker.com)"
if docker compose version >/dev/null 2>&1; then
  note "already installed: $(docker --version | head -n 1); $(docker compose version | head -n 1)"
else
  install -m 0755 -d /etc/apt/keyrings
  curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
  chmod a+r /etc/apt/keyrings/docker.asc
  printf 'deb [arch=%s signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu %s stable\n' \
    "$(dpkg --print-architecture)" "${UBUNTU_CODENAME:-$VERSION_CODENAME}" > /etc/apt/sources.list.d/docker.list
  apt-get -o DPkg::Lock::Timeout=900 update -qq
  apt-get -o DPkg::Lock::Timeout=900 install -y -qq docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin >/dev/null
fi
if [ ! -e /etc/docker/daemon.json ]; then
  # container logs: bounded by default (each Leeway service also sets its own limits)
  printf '{\n  "log-driver": "json-file",\n  "log-opts": { "max-size": "10m", "max-file": "3" }\n}\n' > /etc/docker/daemon.json
  systemctl restart docker
fi
systemctl enable --now docker >/dev/null

# ---------------------------------------------------------------------------------------------------------------------
log "3/11 deploy user '$DEPLOY_USER' (passwordless sudo, docker group, the SSH keys root has)"
if ! id "$DEPLOY_USER" >/dev/null 2>&1; then
  useradd --create-home --shell /bin/bash "$DEPLOY_USER"
  note "created"
fi
usermod -aG docker "$DEPLOY_USER"
SUDOERS=/etc/sudoers.d/90-leeway-deploy
if [ ! -e "$SUDOERS" ]; then
  T=$(mktemp); printf '%s ALL=(ALL) NOPASSWD:ALL\n' "$DEPLOY_USER" > "$T"
  visudo -cf "$T" >/dev/null && install -m 440 -o root -g root "$T" "$SUDOERS"; rm -f "$T"
fi
DHOME=$(getent passwd "$DEPLOY_USER" | cut -d: -f6)
install -d -m 700 -o "$DEPLOY_USER" -g "$DEPLOY_USER" "$DHOME/.ssh"
AK=$DHOME/.ssh/authorized_keys
touch "$AK"
for src in /root/.ssh/authorized_keys /home/ubuntu/.ssh/authorized_keys; do
  [ -r "$src" ] || continue
  # copy each key line once; keys only (options such as the cloud images' "no-port-forwarding,...,command=" prefix on
  # root's file are dropped: that prefix exists to refuse root logins, not to restrict the deploy user)
  grep -oE '(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp[0-9]+|sk-ssh-ed25519@openssh.com|sk-ecdsa-sha2-nistp256@openssh.com) [A-Za-z0-9+/=]+( .*)?$' "$src" \
    | while IFS= read -r key; do grep -qxF "$key" "$AK" || printf '%s\n' "$key" >> "$AK"; done || true
done
chown "$DEPLOY_USER:$DEPLOY_USER" "$AK"; chmod 600 "$AK"
NKEYS=$(grep -cE '^(ssh-|ecdsa-|sk-)' "$AK" || true)
note "$NKEYS SSH key(s) for $DEPLOY_USER"
DUID=$(id -u "$DEPLOY_USER"); DGID=$(id -g "$DEPLOY_USER")

log "4/11 SSH: keys only"
SSHD_DROPIN=/etc/ssh/sshd_config.d/10-leeway.conf
if [ "$SSH_HARDENING" = 1 ] && [ "$NKEYS" -gt 0 ]; then
  T=$(mktemp)
  printf '%s\n' '# deploy/newhost/bootstrap.sh: key logins only. 10- sorts before the cloud image 50-*.conf, and the first value wins.' \
    'PasswordAuthentication no' 'KbdInteractiveAuthentication no' 'PermitRootLogin prohibit-password' > "$T"
  if ! cmp -s "$T" "$SSHD_DROPIN" 2>/dev/null; then
    install -m 644 -o root -g root "$T" "$SSHD_DROPIN"
    if sshd -t; then systemctl reload ssh 2>/dev/null || systemctl reload sshd 2>/dev/null || true; note "sshd reloaded"
    else rm -f "$SSHD_DROPIN"; warn "sshd -t refused the drop-in; removed it, SSH unchanged"; fi
  else
    note "already in place"
  fi
  rm -f "$T"
else
  note "skipped (disabled, or the deploy user has no SSH key yet: password login stays as the provider set it)"
fi

log "5/11 firewall (ufw): SSH, 80, 443"
if [ "$FIREWALL" = 1 ]; then
  SSH_PORT=$(sshd -T 2>/dev/null | awk '$1 == "port" && !p { p = $2 } END { print p }' || true); SSH_PORT=${SSH_PORT:-22}
  ufw allow "$SSH_PORT/tcp" >/dev/null
  ufw allow 80/tcp >/dev/null
  ufw allow 443/tcp >/dev/null
  ufw allow 443/udp >/dev/null
  ufw --force enable >/dev/null
  note "ssh $SSH_PORT/tcp, 80/tcp, 443/tcp, 443/udp open; the rest closed (docker publishes only 80/443 and 127.0.0.1:8081)"
else
  note "skipped"
fi

# ---------------------------------------------------------------------------------------------------------------------
log "6/11 directories and state"
install -d -m 755 -o root -g root "$LEEWAY_DIR" "$LEEWAY_DIR/bin" "$CREW_DIR" "$CADDY_D"
install -d -m 700 -o "$APP_UID" -g "$APP_GID" "$CREW_DATA"
install -d -m 755 -o "$APP_UID" -g "$APP_GID" "$CREW_PUBLIC" "$CREW_PUBLIC/agent"
install -d -m 700 -o root -g root "$CREW_BACKUPS"
if [ "$WITH_OPS" = 1 ]; then
  install -d -m 755 -o root -g root "$OPS_DIR"
  install -d -m 700 -o "$APP_UID" -g "$APP_GID" "$OPS_DATA" "$OPS_BACKUPS"
fi
printf 'DEPLOY_USER=%s\nWITH_OPS=%s\n' "$DEPLOY_USER" "$WITH_OPS" > "$LEEWAY_CONF"
chmod 644 "$LEEWAY_CONF"

log "7/11 repository /opt/leeway/repo (owned by $DEPLOY_USER; git never runs as root here)"
if [ -d "$REPO_DIR/.git" ]; then
  BAD=$(find "$REPO_DIR" ! -user "$DEPLOY_USER" -print -quit)
  if [ -n "$BAD" ]; then
    [ "$FIX_OWNERSHIP" = 1 ] || die "files in $REPO_DIR not owned by $DEPLOY_USER (first: $BAD): the 10-minute pull would stop half-way. Rerun with --fix-ownership to chown them."
    chown -R "$DEPLOY_USER:$DEPLOY_USER" "$REPO_DIR"
    note "ownership repaired"
  fi
  note "present at $(sudo -u "$DEPLOY_USER" git -C "$REPO_DIR" log -1 --format='%h %s' | cut -c1-80) (the pull gate moves it)"
else
  [ -e "$REPO_DIR" ] && [ -n "$(ls -A "$REPO_DIR" 2>/dev/null)" ] && die "$REPO_DIR exists and is not a git checkout"
  install -d -m 755 -o "$DEPLOY_USER" -g "$DEPLOY_USER" "$REPO_DIR"
  sudo -u "$DEPLOY_USER" git clone -q --branch "$BRANCH" "$REPO_URL" "$REPO_DIR"
  note "cloned $(sudo -u "$DEPLOY_USER" git -C "$REPO_DIR" log -1 --format='%h %s' | cut -c1-80)"
fi
[ -r "$REPO_DIR/deploy/leeway-crew/docker-compose.yml" ] || die "the checkout has no deploy/leeway-crew (wrong branch?)"
NODE_IMAGE=$(node_image)
[ -n "$NODE_IMAGE" ] || die "could not read the pinned Node image from deploy/leeway-crew/docker-compose.yml"

log "8/11 community dependencies (npm ci in the pinned Node image, as $DEPLOY_USER)"
LOCK_SHA=$(sha256sum "$REPO_DIR/community/package-lock.json" | cut -d' ' -f1)
STAMP=$REPO_DIR/community/node_modules/.leeway-lock-sha256
if [ -r "$STAMP" ] && [ "$(cat "$STAMP")" = "$LOCK_SHA" ]; then
  note "up to date"
else
  docker pull -q "$NODE_IMAGE" >/dev/null
  docker run --rm --user "$DUID:$DGID" -e npm_config_cache=/tmp/npm -v "$REPO_DIR/community:/c" -w /c \
    "$NODE_IMAGE" npm ci --omit=dev --ignore-scripts --no-audit --no-fund >/dev/null
  printf '%s\n' "$LOCK_SHA" | sudo -u "$DEPLOY_USER" tee "$STAMP" >/dev/null
  note "installed (node_modules is gitignored; rerun bootstrap.sh when community/package-lock.json changes)"
fi
[ -z "$(sudo -u "$DEPLOY_USER" git -C "$REPO_DIR" status --porcelain | head -n 1)" ] || warn "the checkout is not clean: git status --porcelain prints something"

# The served copy of site/ (scripts/site-dist.mjs: without the Mini App's tests, dev pages and build inputs; RUNBOOK.md
# "Deploying the Mini App"). leeway-web serves $LEEWAY_DIR/site-dist; the 10-minute pull rebuilds it after each deploy
# (pull-if-green.py, while the .site-dist marker is there). site-dist writes nothing when it finds a problem.
SITE_DIST=$LEEWAY_DIR/site-dist
install -d -m 755 -o "$DEPLOY_USER" -g "$DEPLOY_USER" "$SITE_DIST"
if docker run --rm --network none --read-only --user "$DUID:$DGID" -v "$REPO_DIR:/repo:ro" -v "$SITE_DIST:/out" \
    "$NODE_IMAGE" node /repo/scripts/site-dist.mjs --site /repo/site --out /out >/dev/null; then
  sudo -u "$DEPLOY_USER" git -C "$REPO_DIR" rev-parse HEAD | sudo -u "$DEPLOY_USER" tee "$REPO_DIR/.git/leeway-site-dist.sha" >/dev/null
  note "site dist built ($(find "$SITE_DIST" -type f | wc -l) files)"
elif [ -e "$SITE_DIST/.site-dist" ]; then
  warn "site-dist found a problem (run it by hand to see it); the previous dist stays served"
else
  die "site-dist found a problem and there is no previous dist to serve: node $REPO_DIR/scripts/site-dist.mjs --check"
fi

# ---------------------------------------------------------------------------------------------------------------------
log "9/11 config files and secrets (values are generated or kept, never printed)"
WEB_CHANGED=0
install_file "$HERE/docker-compose.web.yml" "$LEEWAY_DIR/docker-compose.yml" 644 && WEB_CHANGED=1
install_file "$HERE/Caddyfile" "$LEEWAY_DIR/Caddyfile" 644 && WEB_CHANGED=1

install_file "$REPO_DIR/deploy/leeway-crew/docker-compose.yml" "$CREW_DIR/docker-compose.yml" 644 || true
install_file "$HERE/crew.override.yml" "$CREW_DIR/docker-compose.override.yml" 644 || true
if [ ! -e "$CREW_DIR/crew.env" ]; then
  install -m 600 -o root -g root "$REPO_DIR/deploy/leeway-crew/crew.env.example" "$CREW_DIR/crew.env"
  # the empty secret lines of the example go; the values are added once below (the token lives in bot.env)
  env_drop "$CREW_DIR/crew.env" CREW_BOT_TOKEN CREW_PROXY_SECRET CREW_ALERTS_FEED_KEY CREW_LEDGER_KEY
  note "crew.env created from deploy/leeway-crew/crew.env.example"
fi
secure_file "$CREW_DIR/crew.env"
gen_secret "$CREW_DIR/crew.env" CREW_PROXY_SECRET 24
gen_secret "$CREW_DIR/crew.env" CREW_ALERTS_FEED_KEY 32
gen_secret "$CREW_DIR/crew.env" CREW_LEDGER_KEY 32
env_has "$CREW_DIR/crew.env" CREW_OWNER_ID || note "CREW_OWNER_ID: empty (RUNBOOK step 4: the owner's numeric Telegram id)"
if [ ! -e "$CREW_DIR/bot.env" ]; then
  printf '# CREW_BOT_TOKEN: written by the owner (RUNBOOK.md step 4). Root 600.\n' > "$CREW_DIR/bot.env"
fi
secure_file "$CREW_DIR/bot.env"

if [ "$WITH_OPS" = 1 ]; then
  install_file "$REPO_DIR/deploy/leeway-ops/docker-compose.yml" "$OPS_DIR/docker-compose.yml" 644 || true
  if [ ! -e "$OPS_DIR/ops.env" ]; then
    install -m 600 -o root -g root "$REPO_DIR/deploy/leeway-ops/ops.env.example" "$OPS_DIR/ops.env"
    env_drop "$OPS_DIR/ops.env" OPS_PROXY_SECRET
    note "ops.env created from deploy/leeway-ops/ops.env.example (password hash and TOTP: docs/OPS-DEPLOY.md part 3, step 3)"
  fi
  secure_file "$OPS_DIR/ops.env"
  gen_secret "$OPS_DIR/ops.env" OPS_PROXY_SECRET 24
  install_file "$HERE/caddy.d/routes-ops.caddy" "$CADDY_D/routes-ops.caddy" 644 && WEB_CHANGED=1
  install_file "$HERE/caddy.d/site-ops.caddy" "$CADDY_D/site-ops.caddy" 644 && WEB_CHANGED=1
fi
sync_caddy_env && WEB_CHANGED=1

# this folder, for reruns (sudo bash /opt/leeway/newhost/bootstrap.sh), and the helper scripts in /opt/leeway/bin
if [ "$HERE" != "$NEWHOST_DIR" ]; then
  install -d -m 755 -o root -g root "$NEWHOST_DIR" "$NEWHOST_DIR/caddy.d" "$NEWHOST_DIR/env"
  for f in "$HERE"/* "$HERE"/caddy.d/* "$HERE"/env/*; do
    [ -f "$f" ] || continue
    rel=${f#"$HERE"/}
    install -m "$( [ "${f%.sh}" != "$f" ] && echo 755 || echo 644)" -o root -g root "$f" "$NEWHOST_DIR/$rel"
  done
fi
for f in lib.sh smoke-check.sh restore.sh backup-crew.sh stats-password.sh traffic-json.sh geoip-update.sh; do
  install_file "$HERE/$f" "$LEEWAY_DIR/bin/$f" 755 || true
done
install -d -m 755 "$LEEWAY_DIR/bin/caddy.d"
install_file "$HERE/caddy.d/routes-stats.caddy.template" "$LEEWAY_DIR/bin/caddy.d/routes-stats.caddy.template" 644 || true

# countries and networks for the private traffic report (TRAFFIC.md): DB-IP lite, downloaded here, never committed.
# Without them goaccess just leaves the geo panel out; the monthly cron below retries.
install -d -m 755 -o root -g root "$LEEWAY_DIR/geoip"
if [ -s "$LEEWAY_DIR/geoip/dbip-country-lite.mmdb" ] && [ -s "$LEEWAY_DIR/geoip/dbip-asn-lite.mmdb" ]; then
  note "GeoIP databases present (monthly refresh: /etc/cron.d/leeway-geoip)"
elif GEOIP_DIR="$LEEWAY_DIR/geoip" "$LEEWAY_DIR/bin/geoip-update.sh" >/dev/null \
  && [ -s "$LEEWAY_DIR/geoip/dbip-country-lite.mmdb" ] && [ -s "$LEEWAY_DIR/geoip/dbip-asn-lite.mmdb" ]; then
  note "GeoIP databases downloaded (DB-IP lite country + ASN)"
else
  warn "GeoIP download failed: the traffic report runs without countries/networks until geoip-update.sh succeeds"
fi

# ---------------------------------------------------------------------------------------------------------------------
log "10/11 containers"
docker network inspect edge >/dev/null 2>&1 || { docker network create edge >/dev/null; note "network edge created"; }
caddy_validate || die "caddy validate failed for $LEEWAY_DIR/Caddyfile (+ caddy.d): nothing was restarted"
compose_web config -q
if [ "$WEB_CHANGED" = 1 ] && container_running leeway-web-1; then
  compose_web up -d --quiet-pull --force-recreate --remove-orphans
  note "web project recreated (config changed)"
else
  compose_web up -d --quiet-pull --remove-orphans
  note "web project up"
fi

if crew_token_set; then
  compose_crew up -d --quiet-pull
  note "crew up (leeway-crew; the only poller of @LeewayProBot)"
else
  note "crew NOT started: no bot token yet (RUNBOOK.md step 4, then rerun bootstrap.sh or: cd $CREW_DIR && sudo docker compose up -d)"
fi
if [ "$WITH_OPS" = 1 ]; then
  if env_has "$OPS_DIR/ops.env" OPS_ADMIN_HASH && env_has "$OPS_DIR/ops.env" OPS_TOTP_SECRET; then
    compose_ops up -d --quiet-pull; note "ops up"
  else
    note "ops NOT started: OPS_ADMIN_HASH / OPS_TOTP_SECRET missing (OPS-DEPLOY part 3, step 3, or restore.sh)"
  fi
fi

log "11/11 the 10-minute CI-gated pull (as $DEPLOY_USER), crew backup, GeoIP refresh, log rotation"
install_file "$REPO_DIR/deploy/leeway-web/pull-if-green.py" "$LEEWAY_DIR/bin/pull-if-green.py" 755 || true
[ -e "$LEEWAY_DIR/pull.log" ] || install -m 644 -o "$DEPLOY_USER" -g "$DEPLOY_USER" /dev/null "$LEEWAY_DIR/pull.log"
T=$(mktemp)
cat > "$T" <<CRON
# deploy/newhost/bootstrap.sh: fast-forward /opt/leeway/repo to origin/main once CI is green (docs/OPS-DEPLOY.md part 1).
# Runs as the repo owner, never as root.
SHELL=/bin/sh
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
*/10 * * * * $DEPLOY_USER /usr/bin/python3 $LEEWAY_DIR/bin/pull-if-green.py >> $LEEWAY_DIR/pull.log 2>&1
CRON
install_file "$T" /etc/cron.d/leeway-site 644 nobak || true
cat > "$T" <<CRON
# deploy/newhost/bootstrap.sh: daily crew state backup (VACUUM INTO, no downtime), 7 days kept in $CREW_BACKUPS.
SHELL=/bin/sh
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
17 3 * * * root $LEEWAY_DIR/bin/backup-crew.sh --quiet >> /var/log/leeway-backup.log 2>&1
CRON
install_file "$T" /etc/cron.d/leeway-backup 644 nobak || true
cat > "$T" <<CRON
# deploy/newhost/bootstrap.sh: monthly refresh of the DB-IP lite country + ASN databases for the traffic report (TRAFFIC.md).
SHELL=/bin/sh
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
41 4 3 * * root $LEEWAY_DIR/bin/geoip-update.sh >> /var/log/leeway-geoip.log 2>&1
CRON
install_file "$T" /etc/cron.d/leeway-geoip 644 nobak || true
cat > "$T" <<ROT
$LEEWAY_DIR/pull.log /var/log/leeway-backup.log /var/log/leeway-geoip.log {
	weekly
	rotate 8
	compress
	missingok
	notifempty
	copytruncate
}
ROT
install_file "$T" /etc/logrotate.d/leeway 644 nobak || true
rm -f "$T"

echo
log "done. Next:"
crew_token_set || note "- the owner writes the bot token (RUNBOOK.md step 4), then: sudo bash $NEWHOST_DIR/bootstrap.sh"
note "- before DNS: sudo $LEEWAY_DIR/bin/smoke-check.sh --local"
note "- after DNS:  sudo docker compose -f $LEEWAY_DIR/docker-compose.yml restart web   (fresh certificate attempt)"
note "              sudo $LEEWAY_DIR/bin/smoke-check.sh"
[ -e "$CADDY_D/routes-stats.caddy" ] || note "- optional: sudo $LEEWAY_DIR/bin/stats-password.sh   (/_stats/ dashboard, TRAFFIC.md)"
