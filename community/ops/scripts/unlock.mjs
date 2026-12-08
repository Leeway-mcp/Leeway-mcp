#!/usr/bin/env node
// Lockout recovery for the /ops/ dashboard: clears the failed-login counters (all networks, or one), optionally signs
// out every session. Takes effect at once (the service reads the counters from the database on every sign-in); no
// restart. Every run is written to the audit log. Needs shell access to the host, so it is not an attacker's tool.
//   node ops/scripts/unlock.mjs --status                 failures in the last 15 minutes, per network
//   node ops/scripts/unlock.mjs                          clear every network's failures (lifts all locks)
//   node ops/scripts/unlock.mjs --network 203.0.113.0/24 clear one network (a prefix as shown in the audit log)
//   node ops/scripts/unlock.mjs --sessions               also sign out every session
// On the shared VPS: cd /opt/leeway/ops && sudo docker compose exec ops node ops/scripts/unlock.mjs
// Data directory: OPS_DATA_DIR (the container sets /data), default community/ops/data.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { THROTTLE } from '../lib/auth.mjs';
import { openDb } from '../lib/db.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const flag = (f) => args.includes(f);
const value = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : undefined; };
if (flag('--help') || flag('-h')) { console.log('usage: node ops/scripts/unlock.mjs [--status] [--network <prefix>] [--sessions]'); process.exit(0); }

const dataDir = process.env.OPS_DATA_DIR || path.resolve(HERE, '../data');
const store = openDb(path.join(dataDir, 'ops.db'));
const now = Date.now();
const since = now - THROTTLE.windowMs;
const show = () => {
  const rows = store.loginFail.byPrefix(since);
  const total = rows.reduce((s, r) => s + r.n, 0);
  console.log(`Failed sign-ins in the last 15 minutes: ${total} from ${rows.length} network(s).${total >= THROTTLE.global ? ' Sign-in is GUARDED (only a current authenticator code gets the password checked).' : ''}`);
  for (const r of rows) console.log(`  ${r.prefix}  ${r.n}${r.n >= THROTTLE.perPrefix ? '  LOCKED' : ''}  last ${new Date(r.last).toISOString()}`);
};

if (flag('--status')) { show(); store.close(); process.exit(0); }
const net = value('--network');
if (args.includes('--network') && !net) { console.error('--network needs a prefix, e.g. 203.0.113.0/24'); process.exit(1); }
const cleared = net ? store.loginFail.clear(net) : store.loginFail.clearAll();
store.audit(now, 'login.unlock', net || null, `scripts/unlock.mjs: ${cleared} failed attempt(s) cleared`, null);
console.log(`Cleared ${cleared} failed sign-in attempt(s)${net ? ` from ${net}` : ' (all networks)'}.`);
if (flag('--sessions')) {
  const n = store.sessions.deleteAll().changes;
  store.audit(now, 'logout.all', null, `scripts/unlock.mjs: ${n} session(s)`, null);
  console.log(`Signed out ${n} session(s).`);
}
show();
store.close();
