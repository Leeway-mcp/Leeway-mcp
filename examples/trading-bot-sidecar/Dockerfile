# syntax=docker/dockerfile:1
# The example bot for deploy/sidecar: viem and bot.mjs, nothing else. No key: it reaches Leeway Firewall only.
# Built by `docker compose build` in deploy/sidecar (context: this folder).
FROM node:24.23.0-alpine3.24@sha256:da569d43a16b0fb87cfd57abdbf55e8bf7175a19683ebca4328bbddb68061a4c
WORKDIR /bot
ENV NODE_ENV=production
# package-lock.json pins viem and every dependency of it by integrity hash: `npm ci` installs exactly those
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
 && npm cache clean --force \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx
COPY bot.mjs viem.mjs ./
USER 10000:10000
ENTRYPOINT ["node", "/bot/bot.mjs"]
