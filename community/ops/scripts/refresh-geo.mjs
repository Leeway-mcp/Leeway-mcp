#!/usr/bin/env node
// Download the offline IP data and rebuild geo.db (atomically). Run monthly (DB-IP Lite updates on the 1st) and,
// for the Tor exit list, daily is better. No visitor IP is involved: these are bulk public downloads.
//
//   node ops/scripts/refresh-geo.mjs                       download everything into a fresh dir, build <data>/geo.db
//   node ops/scripts/refresh-geo.mjs --from-dir <dir>      offline: build from files already in <dir>
//   options: --out <geo.db> --month YYYY-MM --keep (keep the downloaded files)
//
// Sources and licences:
//   DB-IP IP to Country Lite + IP to ASN Lite, CSV  https://db-ip.com/db/lite.php   CC BY 4.0, attribution required:
//     "IP Geolocation by DB-IP" with a link to https://db-ip.com on pages that show the data (the dashboard does).
//   Tor bulk exit list  https://check.torproject.org/torbulkexitlist (public, Tor Project)
//   brianhama/bad-asn-list  https://github.com/brianhama/bad-asn-list (MIT)  + data-static/datacenter-asns.txt (ours)
//
// Downloads are untrusted data: each run uses a new empty directory, files are only parsed (strict row validation in
// lib/geo.mjs), never executed, and the build refuses suspiciously small inputs, keeping the previous geo.db.
// After a rebuild the running service picks the new file up within an hour, or at once with `systemctl reload leeway-ops`.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildGeoDb } from '../lib/geo.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OPS = path.resolve(HERE, '..');
const arg = (k) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : null; };
const dataDir = process.env.OPS_DATA_DIR || path.join(OPS, 'data');
const out = arg('--out') || process.env.OPS_GEO_DB || path.join(dataDir, 'geo.db');
const MAX_BYTES = 150 * 1024 * 1024;
export const URLS = {
  country: (m) => `https://download.db-ip.com/free/dbip-country-lite-${m}.csv.gz`,
  asn: (m) => `https://download.db-ip.com/free/dbip-asn-lite-${m}.csv.gz`,
  tor: 'https://check.torproject.org/torbulkexitlist',
  badAsn: 'https://raw.githubusercontent.com/brianhama/bad-asn-list/master/bad-asn-list.csv',
};
const month = (d) => d.toISOString().slice(0, 7);

async function download(url, file) {
  const r = await fetch(url, { signal: AbortSignal.timeout(180_000), headers: { 'user-agent': 'leeway-ops-refresh/1' }, redirect: 'follow' });
  if (!r.ok) throw Object.assign(new Error(`${url}: HTTP ${r.status}`), { status: r.status });
  const len = Number(r.headers.get('content-length') || 0);
  if (len > MAX_BYTES) throw new Error(`${url}: too large (${len} bytes)`);
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length > MAX_BYTES) throw new Error(`${url}: too large`);
  fs.writeFileSync(file, buf);
  return buf.length;
}

async function main() {
  let dir = arg('--from-dir');
  let m = arg('--month');
  const offline = !!dir;
  if (!offline) {
    dir = path.join(dataDir, 'geo-src', new Date().toISOString().replace(/[:.]/g, '-'));
    fs.mkdirSync(dir, { recursive: true });
    // DB-IP publishes the month's file on the 1st; fall back to the previous month early in the month.
    const months = m ? [m] : [month(new Date()), month(new Date(Date.now() - 20 * 24 * 3600_000))].filter((v, i, a) => a.indexOf(v) === i);
    for (const mm of months) {
      try {
        console.log(`DB-IP ${mm}: country ${await download(URLS.country(mm), path.join(dir, `dbip-country-lite-${mm}.csv.gz`))} bytes`);
        console.log(`DB-IP ${mm}: asn ${await download(URLS.asn(mm), path.join(dir, `dbip-asn-lite-${mm}.csv.gz`))} bytes`);
        m = mm; break;
      } catch (e) { console.warn(`  ${e.message}`); if (mm === months[months.length - 1]) throw new Error('could not download DB-IP Lite (see above)'); }
    }
    try { console.log(`Tor exit list: ${await download(URLS.tor, path.join(dir, 'torbulkexitlist'))} bytes`); } catch (e) { console.warn(`  Tor exit list skipped: ${e.message}`); }
    try { console.log(`bad-asn-list: ${await download(URLS.badAsn, path.join(dir, 'bad-asn-list.csv'))} bytes`); } catch (e) { console.warn(`  bad-asn-list skipped: ${e.message}`); }
  }
  const files = fs.readdirSync(dir);
  const pick = (re) => { const f = files.filter((x) => re.test(x)).sort().pop(); return f ? path.join(dir, f) : null; };
  const countryCsv = pick(/^dbip-country-lite-.*\.csv(\.gz)?$/);
  const asnCsv = pick(/^dbip-asn-lite-.*\.csv(\.gz)?$/);
  if (!countryCsv || !asnCsv) throw new Error(`no dbip-country-lite / dbip-asn-lite CSV in ${dir}`);
  m = m || (/(\d{4}-\d{2})/.exec(path.basename(countryCsv)) || [])[1] || 'unknown';
  const torList = pick(/^torbulkexitlist/);
  const asnLists = [path.join(OPS, 'data-static/datacenter-asns.txt'), pick(/^bad-asn-list.*\.csv$/)].filter(Boolean);
  const t0 = Date.now();
  const counts = await buildGeoDb({ out, countryCsv, asnCsv, torList, asnLists, meta: { month: m, source: 'DB-IP Lite (CC BY 4.0)', torFetched: torList ? new Date(fs.statSync(torList).mtimeMs).toISOString() : 'none' }, minRows: offline ? 1 : 100_000 });
  console.log(`geo.db built in ${((Date.now() - t0) / 1000).toFixed(1)} s: ${JSON.stringify(counts)} -> ${out}`);
  if (!offline && !process.argv.includes('--keep')) fs.rmSync(dir, { recursive: true, force: true });
}

main().catch((e) => { console.error(`refresh-geo failed: ${e.message}`); process.exit(1); });
