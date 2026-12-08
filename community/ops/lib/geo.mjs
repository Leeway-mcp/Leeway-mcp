// Offline IP intelligence for Leeway Ops. No visitor IP is ever sent to a third party: everything is looked up in a
// local SQLite file (geo.db) built by scripts/refresh-geo.mjs from
//   - DB-IP "IP to Country Lite" and "IP to ASN Lite" (CSV, monthly, CC BY 4.0: attribution "IP Geolocation by DB-IP",
//     https://db-ip.com, shown on every dashboard page that uses the data),
//   - the Tor Project's public bulk exit list (https://check.torproject.org/torbulkexitlist),
//   - a datacenter/hosting ASN list: data/datacenter-asns.txt (ours) + brianhama/bad-asn-list (MIT).
// Ranges are stored as 16-byte big-endian keys (IPv4 mapped to ::ffff:0:0/96), so "the range that starts at or before
// this key" is one indexed query, and SQLite's memcmp BLOB order is numeric IP order.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import zlib from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { ipKey, isPrivateIp, normalizeIp } from './ip.mjs';

export const ATTRIBUTION = { text: 'IP Geolocation by DB-IP', url: 'https://db-ip.com', license: 'CC BY 4.0', licenseUrl: 'https://creativecommons.org/licenses/by/4.0/' };
/** Organisation names that are hosting even when the ASN is not on a list. Conservative: "telecom" is not here. */
export const HOSTING_RE = /\b(hosting|hoster|server|servers|cloud|data ?cent(er|re)s?|datacenter|vps|colo(cation)?|dedicated|compute|amazon|google llc|microsoft|digitalocean|linode|akamai|ovh|hetzner|vultr|choopa|contabo|leaseweb|scaleway|oracle|alibaba|tencent|m247|datacamp|cdn77|packet|equinix|iomart|online s\.?a\.?s|hostinger|ionos|netcup|bluehost|godaddy)\b/i;

/* ---------- parsing (strict: downloaded files are untrusted data) ---------- */

/** One CSV line with optional double-quoted fields ("" = quote). */
export function parseCsvLine(line) {
  const out = []; let cur = ''; let q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) { if (c === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c; }
    else if (c === '"') q = true;
    else if (c === ',') { out.push(cur); cur = ''; }
    else cur += c;
  }
  out.push(cur);
  return out;
}

async function* lines(file) {
  const raw = fs.createReadStream(file);
  const input = file.endsWith('.gz') ? raw.pipe(zlib.createGunzip()) : raw;
  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  for await (const l of rl) if (l.trim()) yield l;
}

/** Datacenter ASN list: "AS123 # name", "123", or CSV "123,\"Name\"" (bad-asn-list). Header and comments ignored. */
export function parseAsnList(text) {
  const out = new Map();
  for (const raw of String(text).split(/\r?\n/)) {
    const l = raw.trim(); if (!l || l.startsWith('#')) continue;
    let asn, name = '';
    const m = /^(?:AS)?(\d{1,10})\s*(?:#\s*(.*))?$/i.exec(l);
    if (m) { asn = Number(m[1]); name = m[2] || ''; }
    else { const f = parseCsvLine(l); if (!/^\d{1,10}$/.test(f[0]?.trim() || '')) continue; asn = Number(f[0]); name = f[1] || ''; }
    if (asn > 0 && asn < 4294967296) out.set(asn, name.slice(0, 120));
  }
  return out;
}

/** Tor bulk exit list: one IP per line; anything else is skipped. */
export const parseTorList = (text) => [...new Set(String(text).split(/\r?\n/).map((l) => normalizeIp(l.trim())).filter(Boolean))];

/* ---------- build ---------- */

/**
 * Build geo.db from local files (the refresh script downloads them first). Writes <out>.tmp and renames it into place,
 * so a running service never sees a half-written file. Throws (leaving the old file) when a source looks wrong.
 * @param {object} o
 * @param {string} o.out
 * @param {string} o.countryCsv  dbip-country-lite-YYYY-MM.csv[.gz]: start,end,cc
 * @param {string} o.asnCsv      dbip-asn-lite-YYYY-MM.csv[.gz]: start,end,asn,org
 * @param {string} [o.torList]
 * @param {string[]} [o.asnLists] datacenter ASN list files
 * @param {object} [o.meta]      written to the meta table (source month, fetch time)
 * @param {number} [o.minRows]   sanity floor per range table (real DB-IP has hundreds of thousands)
 */
export async function buildGeoDb(o) {
  const tmp = `${o.out}.tmp`;
  fs.mkdirSync(path.dirname(o.out), { recursive: true });
  fs.rmSync(tmp, { force: true });
  const db = new DatabaseSync(tmp);
  const counts = { country: 0, asn: 0, tor: 0, dcAsn: 0, skipped: 0 };
  try {
    db.exec(`PRAGMA journal_mode=OFF; PRAGMA synchronous=OFF;
      CREATE TABLE country(start BLOB PRIMARY KEY, end BLOB NOT NULL, cc TEXT NOT NULL) WITHOUT ROWID;
      CREATE TABLE asn_range(start BLOB PRIMARY KEY, end BLOB NOT NULL, asn INTEGER NOT NULL) WITHOUT ROWID;
      CREATE TABLE asn_org(asn INTEGER PRIMARY KEY, org TEXT NOT NULL);
      CREATE TABLE tor(ip TEXT PRIMARY KEY) WITHOUT ROWID;
      CREATE TABLE dc_asn(asn INTEGER PRIMARY KEY, name TEXT, source TEXT);
      CREATE TABLE meta(k TEXT PRIMARY KEY, v TEXT);`);
    const range = (s, e) => { const a = ipKey(s), b = ipKey(e); return a && b && Buffer.compare(a, b) <= 0 ? [a, b] : null; };
    db.exec('BEGIN');
    const insC = db.prepare('INSERT OR REPLACE INTO country VALUES (?,?,?)');
    for await (const l of lines(o.countryCsv)) {
      const f = parseCsvLine(l); const r = f.length >= 3 && range(f[0], f[1]); const cc = (f[2] || '').trim().toUpperCase();
      if (!r || !/^[A-Z]{2}$/.test(cc)) { counts.skipped++; continue; }
      insC.run(r[0], r[1], cc); counts.country++;
    }
    const insA = db.prepare('INSERT OR REPLACE INTO asn_range VALUES (?,?,?)');
    const insO = db.prepare('INSERT OR IGNORE INTO asn_org VALUES (?,?)');
    for await (const l of lines(o.asnCsv)) {
      const f = parseCsvLine(l); const r = f.length >= 3 && range(f[0], f[1]);
      if (!r || !/^\d{1,10}$/.test((f[2] || '').trim())) { counts.skipped++; continue; }
      const asn = Number(f[2]); insA.run(r[0], r[1], asn); insO.run(asn, String(f[3] || '').slice(0, 200)); counts.asn++;
    }
    if (o.torList && fs.existsSync(o.torList)) {
      const insT = db.prepare('INSERT OR IGNORE INTO tor VALUES (?)');
      for (const ip of parseTorList(fs.readFileSync(o.torList, 'utf8'))) { insT.run(ip); counts.tor++; }
    }
    const insD = db.prepare('INSERT OR IGNORE INTO dc_asn VALUES (?,?,?)');
    for (const f of o.asnLists || []) {
      if (!fs.existsSync(f)) continue;
      for (const [asn, name] of parseAsnList(fs.readFileSync(f, 'utf8'))) { insD.run(asn, name, path.basename(f)); counts.dcAsn++; }
    }
    const insM = db.prepare('INSERT OR REPLACE INTO meta VALUES (?,?)');
    for (const [k, v] of Object.entries({ ...o.meta, builtAt: new Date().toISOString(), counts: JSON.stringify(counts), attribution: JSON.stringify(ATTRIBUTION) })) insM.run(k, String(v));
    db.exec('COMMIT');
    const min = o.minRows ?? 1;
    if (counts.country < min || counts.asn < min) throw new Error(`geo build: too few rows (country ${counts.country}, asn ${counts.asn}, need ${min}): source files look wrong, keeping the old database`);
    db.close();
  } catch (e) { try { db.close(); } catch {} fs.rmSync(tmp, { force: true }); throw e; }
  fs.renameSync(tmp, o.out);
  return counts;
}

/* ---------- lookup ---------- */

/**
 * Open geo.db read-only. A missing file is not an error: lookups then return nulls with available:false, so the
 * service runs before the first refresh. reload() reopens when the file was replaced (refresh script, SIGHUP).
 */
export function openGeo(file) {
  let db = null; let mtime = 0; let stmts = null; let meta = {};
  function open() {
    try { db?.close(); } catch {}
    db = null; stmts = null; meta = {};
    if (!file || !fs.existsSync(file)) return;
    mtime = fs.statSync(file).mtimeMs;
    db = new DatabaseSync(file, { readOnly: true });
    stmts = {
      country: db.prepare('SELECT end, cc FROM country WHERE start <= ? ORDER BY start DESC LIMIT 1'),
      asn: db.prepare('SELECT r.end, r.asn, o.org FROM asn_range r LEFT JOIN asn_org o ON o.asn = r.asn WHERE r.start <= ? ORDER BY r.start DESC LIMIT 1'),
      tor: db.prepare('SELECT 1 AS x FROM tor WHERE ip = ?'),
      dc: db.prepare('SELECT name, source FROM dc_asn WHERE asn = ?'),
    };
    for (const r of db.prepare('SELECT k, v FROM meta').all()) meta[r.k] = r.v;
  }
  open();
  return {
    get available() { return !!db; },
    meta: () => ({ ...meta }),
    reload(force = false) { const m = file && fs.existsSync(file) ? fs.statSync(file).mtimeMs : 0; if (force || m !== mtime) open(); },
    close() { try { db?.close(); } catch {} db = null; },
    /** -> { ip, country, asn, org, tor, datacenter, datacenterSource, private, cls } (cls: tor|datacenter|private|isp|unknown) */
    lookup(raw) {
      const ip = normalizeIp(raw);
      const r = { ip, country: null, asn: null, org: null, tor: false, datacenter: false, datacenterSource: null, private: ip ? isPrivateIp(ip) : false, cls: 'unknown' };
      if (!ip) return r;
      if (r.private) { r.cls = 'private'; return r; }
      if (stmts) {
        const k = ipKey(ip);
        const c = stmts.country.get(k); if (c && Buffer.compare(Buffer.from(c.end), k) >= 0) r.country = c.cc;
        const a = stmts.asn.get(k); if (a && Buffer.compare(Buffer.from(a.end), k) >= 0) { r.asn = Number(a.asn); r.org = a.org || null; }
        r.tor = !!stmts.tor.get(ip);
        if (r.asn) { const d = stmts.dc.get(r.asn); if (d) { r.datacenter = true; r.datacenterSource = `ASN list (${d.source})`; } }
      }
      if (!r.datacenter && r.org && HOSTING_RE.test(r.org)) { r.datacenter = true; r.datacenterSource = 'organisation name'; }
      r.cls = r.tor ? 'tor' : r.datacenter ? 'datacenter' : r.asn ? 'isp' : 'unknown';
      return r;
    },
  };
}
