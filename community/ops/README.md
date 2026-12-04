# Leeway Ops

Self-hosted backend for leeway.icu (consented pageview analytics, the ticket form) and the owner dashboard at `/ops/`
(traffic, tickets, users leaderboard, offline IP checker). Node built-ins only (`node:sqlite`, Node >= 22.13).

Design, API contract, data collected, retention, legal basis: [docs/OPS.md](../../docs/OPS.md). Deploying, lockout recovery, backups:
[docs/OPS-DEPLOY.md](../../docs/OPS-DEPLOY.md).

```
community/ops/
  server.mjs               HTTP service: /api/t/event, /api/tickets, /api/health, /ops/* dashboard
  lib/ip.mjs               IP parsing, /24 and /48 truncation, daily-salted visitor id
  lib/analytics.mjs        event validation and normalisation, bot rules
  lib/tickets.mjs          ticket validation, ids, GitHub issue markdown, Telegram notice
  lib/auth.mjs             scrypt password, TOTP (RFC 6238), sessions, CSRF helpers
  lib/db.mjs               SQLite schema, queries, aggregation and retention
  lib/geo.mjs              offline DB-IP Lite / Tor / hosting-ASN database: build and lookup
  lib/leaderboard.mjs      reads the public community JSON files under site/
  dashboard/               server-rendered pages, inline SVG charts, ops.css / ops.js
  data-static/datacenter-asns.txt   our hosting ASN list
  scripts/hash-password.mjs         -> OPS_ADMIN_HASH
  scripts/setup-totp.mjs            -> OPS_TOTP_SECRET + otpauth:// URI
  scripts/refresh-geo.mjs           download + rebuild geo.db (or --from-dir for offline files)
  scripts/retention.mjs             run the retention job once
  scripts/unlock.mjs                lockout recovery: clear failed-login counters (--status, --network, --sessions)
  scripts/backup.mjs                backup of ops.db without full IPs (7 rotating files)
  test/ops.test.mjs + fixtures/     offline tests (fixtures/tty-sim.mjs: hash-password in a simulated terminal)
  test/site-contract.test.mjs       the site's form and analytics rules against this service
  test/site-browser.test.mjs        real-browser checks of the site side (needs puppeteer-core and Chrome)
  data/                             gitignored: ops.db, geo.db
```

Local run: `cd community && OPS_ALLOW_LOCALHOST=1 node ops/server.mjs` (sign-in needs `OPS_ADMIN_HASH` and
`OPS_TOTP_SECRET`; the `Secure` session cookie works on http://localhost in Chromium and Firefox).

Tests: `cd community && npm run test:ops`; with a browser: `npm run test:site-browser -- <dir with node_modules/puppeteer-core>`.

IP data attribution: [IP Geolocation by DB-IP](https://db-ip.com) (CC BY 4.0).
