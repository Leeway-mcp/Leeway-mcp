#!/bin/sh
# Writes firewall.env, signer.env and bot.env from the .example files with fresh random tokens (docs/SIDECAR.md, step 1).
# Refuses to overwrite an existing file. Prints no token.
set -eu
cd "$(dirname "$0")"
umask 077
rand() {
  if command -v openssl >/dev/null 2>&1; then openssl rand -hex 24
  else od -An -N24 -tx1 /dev/urandom | tr -d ' \n'
  fi
}
for f in firewall.env signer.env bot.env; do
  if [ -e "$f" ]; then echo "init.sh: $f exists; nothing was changed (delete the three .env files to start over)" >&2; exit 1; fi
done
BOT_TOKEN="$(rand)"
SIGNER_TOKEN="$(rand)"
[ "${#BOT_TOKEN}" -eq 48 ] && [ "${#SIGNER_TOKEN}" -eq 48 ] || { echo "init.sh: could not make random tokens (no openssl, no /dev/urandom)" >&2; exit 1; }
for f in firewall.env signer.env bot.env; do
  sed -e "s/__BOT_TOKEN__/$BOT_TOKEN/g" -e "s/__SIGNER_TOKEN__/$SIGNER_TOKEN/g" "$f.example" > "$f"
  chmod 600 "$f"
done
echo "wrote firewall.env, signer.env and bot.env (mode 600) with a new bot token and a new signer token"
echo "next: put your Telegram bot token and chat id in firewall.env, then:"
echo "  docker compose build && docker compose run --rm signer init-wallet"
