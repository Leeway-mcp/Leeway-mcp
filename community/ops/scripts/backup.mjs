#!/usr/bin/env node
// Backup of ops.db WITHOUT full IP addresses: a consistent copy (VACUUM INTO, safe while the service runs), then in
// the copy every ticket's full IP is erased (the /24 or /48 prefix stays), sessions and failed-login counters are
// dropped, and the file is compacted, so none of that is left in its free space. Written as
// <dir>/leeway-ops-<weekday 1-7>.db (mode 0600): at most seven files, each overwritten a week later, so a ticket or
// contact deleted from the live database is gone from every backup within 7 days.
//   OPS_DATA_DIR=/data node ops/scripts/backup.mjs /backups
// On the shared VPS (cron, see docs/OPS-DEPLOY.md): docker exec leeway-ops node ops/scripts/backup.mjs /backups
// Restore: docs/OPS-DEPLOY.md, "Backup and restore".
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const outDir = process.argv[2];
if (!outDir) { console.error('usage: node ops/scripts/backup.mjs <backup dir>'); process.exit(1); }
const dataDir = process.env.OPS_DATA_DIR || path.resolve(HERE, '../data');
const src = path.join(dataDir, 'ops.db');
if (!fs.existsSync(src)) { console.error(`no database at ${src}`); process.exit(1); }
fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
const weekday = ((new Date().getUTCDay() + 6) % 7) + 1; // 1 = Monday ... 7 = Sunday (UTC)
const dest = path.join(outDir, `leeway-ops-${weekday}.db`);
const tmp = `${dest}.tmp`;
for (const f of [tmp, `${tmp}-wal`, `${tmp}-shm`]) fs.rmSync(f, { force: true });

const live = new DatabaseSync(src, { readOnly: true });
live.exec('PRAGMA busy_timeout=5000');
live.prepare('VACUUM INTO ?').run(tmp);
live.close();

const copy = new DatabaseSync(tmp);
copy.exec('PRAGMA secure_delete=ON; PRAGMA journal_mode=DELETE;');
const ips = copy.prepare('UPDATE tickets SET ip_full = NULL, ip_full_expires = NULL WHERE ip_full IS NOT NULL').run().changes;
copy.exec('DELETE FROM sessions; DELETE FROM login_fail;');
copy.exec('VACUUM');
const tickets = Number(copy.prepare('SELECT COUNT(*) AS n FROM tickets').get().n);
copy.close();
fs.chmodSync(tmp, 0o600);
fs.renameSync(tmp, dest);
console.log(`backup ${dest}: ${tickets} ticket(s), ${ips} full IP(s) left out, ${(fs.statSync(dest).size / 1048576).toFixed(1)} MB`);
