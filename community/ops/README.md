# Leeway Ops

Self-hosted backend for leeway.icu (consented pageview analytics, the ticket form) and the owner dashboard at `/ops/`
(traffic, tickets, users leaderboard, offline IP checker). Node built-ins only (`node:sqlite`, Node >= 22.13).

Design, API contract, data collected, retention, legal basis and the deploy runbook: [docs/OPS.md](../../docs/OPS.md).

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
  test/ops.test.mjs + fixtures/     offline tests
  data/                             gitignored: ops.db, geo.db
```

Local run: `cd community && OPS_ALLOW_LOCALHOST=1 node ops/server.mjs` (sign-in needs `OPS_ADMIN_HASH` and
`OPS_TOTP_SECRET`; the `Secure` session cookie works on http://localhost in Chromium and Firefox).

Tests: `cd community && npm run test:ops`.

IP data attribution: [IP Geolocation by DB-IP](https://db-ip.com) (CC BY 4.0).
