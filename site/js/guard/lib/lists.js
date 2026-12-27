// GENERATED from extension/lib/lists.js by `npm run sync-site`. Do not edit here.
// Leeway Guard's two bundled screening lists, checked before they are used: the OFAC SDN list (lib/sanctions-list.js)
// and the malicious-address list (lib/malicious-list.js), both generated from the server's pinned files by
// scripts/sync-core.mjs. On load every list is checked the way server/src/sanctions.js checks its bundled files: the
// count, the SHA-256 of the addresses (lower case, sorted, one per line) and the pin the server carries (BUNDLED_PIN as
// SANCTIONS_PIN, MALICIOUS_PIN); for the malicious list also the SHA-256 of its address-to-source pairs and of its
// sources (names, dates, years of reports, URLs, licences: what a card shows, sanctions-core.js sourcesCanonical). A list that fails its check is not used and
// the screening reports it (`integrity`): lib/screen.js then keeps every card at "Review carefully" or worse and says
// why (fail closed: a broken list never lets a card read "Looks safe", and it never names a source for an address it
// cannot verify). One entry per address: an address on both lists keeps its OFAC entry (the server's rule).
// Pure: no browser APIs, no network. Tests: test/lists.test.mjs.

import { sourcesCanonical } from './sanctions-core.js';

const ADDR = /^0x[0-9a-f]{40}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const lc = (s) => String(s ?? '').toLowerCase();

/* ---------------- SHA-256 (synchronous, FIPS 180-4) ---------------- */
const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01,
  0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc,
  0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08,
  0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);
const rotr = (x, n) => (x >>> n) | (x << (32 - n));
/** SHA-256 of a string's UTF-8 bytes, as lower-case hex (what the server's createHash('sha256').update(s) gives). */
export function sha256Hex(text) {
  const msg = new TextEncoder().encode(String(text));
  const len = msg.length, padded = new Uint8Array(((len + 9 + 63) >> 6) << 6);
  padded.set(msg);
  padded[len] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 8, Math.floor(len / 0x20000000));
  view.setUint32(padded.length - 4, (len << 3) >>> 0);
  const h = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
  const w = new Uint32Array(64);
  for (let off = 0; off < padded.length; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, hh] = h;
    for (let i = 0; i < 64; i++) {
      const t1 = (hh + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + K[i] + w[i]) >>> 0;
      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0;
      hh = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h[0] += a; h[1] += b; h[2] += c; h[3] += d; h[4] += e; h[5] += f; h[6] += g; h[7] += hh;
  }
  return [...h].map((x) => x.toString(16).padStart(8, '0')).join('');
}

/** SHA-256 of addresses: lower case, deduplicated, sorted, one per line (the server's addressesDigest). */
export const addressesDigest = (addresses) => sha256Hex([...new Set(addresses.map(lc))].sort().join('\n'));

/** True for a real calendar date as YYYY-MM-DD, at most two days ahead of `now` (the server's rule). */
const realDate = (x, now = Date.now()) => { const t = DATE.test(String(x ?? '')) ? Date.parse(`${x}T00:00:00Z`) : NaN; return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === x && t <= now + 2 * 86_400_000; };

/**
 * Checks the bundled OFAC list (lib/sanctions-list.js SANCTIONS): its addresses are well-formed and unique, its count
 * and addresses digest match them, and it is the list `pin` (SANCTIONS_PIN: list_date, count, sha256,
 * addresses_sha256) names. @returns {{ok: boolean, errors: string[]}}
 */
export function checkSanctions(list, pin) {
  const errors = [];
  const xs = Array.isArray(list?.addresses) ? list.addresses : null;
  if (!xs || !xs.length) return { ok: false, errors: ['the list has no addresses'] };
  if (typeof list.list !== 'string' || !list.list || !DATE.test(String(list.list_date ?? ''))) errors.push('the list does not name itself and its date');
  if (xs.some((a) => !ADDR.test(a))) errors.push('an address is not a lower-case 0x address');
  if (new Set(xs).size !== xs.length) errors.push('an address is listed twice');
  if (list.count !== xs.length) errors.push(`"count" says ${list.count}, the list has ${xs.length} addresses (truncated or edited)`);
  if (list.addresses_sha256 !== addressesDigest(xs)) errors.push('the addresses do not match their digest (edited or truncated)');
  if (!pin) errors.push('no pin to check the list against');
  else for (const k of ['list_date', 'count', 'sha256', 'addresses_sha256']) if (list[k] !== pin[k]) errors.push(`"${k}" is not the pinned value (the list was edited or replaced)`);
  return { ok: !errors.length, errors };
}

/**
 * Checks the bundled malicious-address list (lib/malicious-list.js MALICIOUS) as server/src/sanctions.js
 * parseMaliciousList does, and against `pin` (MALICIOUS_PIN: list_date, count and both digests).
 * @returns {{ok: boolean, errors: string[], entries: Map<string, {kind: 'malicious', list: string, list_date: string, source: string}>}}
 */
export function checkMalicious(m, pin, now = Date.now()) {
  const errors = [], entries = new Map(), pairs = [];
  const fail = (why) => ({ ok: false, errors: [why], entries: new Map() });
  if (!m || typeof m !== 'object') return fail('the list is missing');
  if (m.format !== 'leeway-malicious/v1') return fail('the list has the wrong format');
  if (!realDate(m.list_date, now)) errors.push('the list has no snapshot date');
  const sources = new Map();
  for (const s of Array.isArray(m.sources) ? m.sources : []) {
    if (!/^[a-z0-9-]{1,40}$/.test(String(s?.id ?? '')) || sources.has(s.id) || typeof s.name !== 'string' || !s.name || !realDate(s.published, now)) { errors.push('a source is malformed'); continue; }
    if (typeof s.url !== 'string' || !/^https:\/\/[^\s]+$/.test(s.url)) errors.push(`${s.name}: the source URL is not an https URL`);
    if (s.reports != null && !/^\d{4}(–\d{4})?$/.test(String(s.reports))) errors.push(`${s.name}: "reports" is not a year or a range of years`);
    if (!Array.isArray(m.addresses?.[s.id])) errors.push(`${s.name}: the source has no addresses`);
    sources.set(s.id, s);
  }
  if (!sources.size) errors.push('the list names no source');
  for (const [id, xs] of Object.entries(m.addresses && typeof m.addresses === 'object' ? m.addresses : {})) {
    const src = sources.get(id);
    if (!src || !Array.isArray(xs)) { errors.push(`addresses.${id} names no source`); continue; }
    let n = 0;
    for (const a of xs) {
      if (!ADDR.test(a)) { errors.push(`addresses.${id} holds something that is not a lower-case 0x address`); continue; }
      if (entries.has(a)) { errors.push(`${a} is listed twice`); continue; }
      entries.set(a, { kind: 'malicious', list: src.name, list_date: src.published, source: id, ...(src.reports != null && { reports: String(src.reports) }) });
      pairs.push(`${a} ${id}`);
      n++;
    }
    if (src.count !== n) errors.push(`${src.name}: "count" says ${src.count}, the list has ${n} addresses (truncated or edited)`);
  }
  if (!entries.size) errors.push('the list has no addresses');
  if (m.count !== entries.size) errors.push(`"count" says ${m.count}, the list has ${entries.size} addresses (truncated or edited)`);
  const addrSha = addressesDigest([...entries.keys()]), entriesSha = sha256Hex(pairs.sort().join('\n'));
  if (m.addresses_sha256 !== addrSha) errors.push('the addresses do not match their digest (edited or truncated)');
  if (m.entries_sha256 !== entriesSha) errors.push('the addresses and their sources do not match their digest (edited)');
  if (m.sources_sha256 !== sha256Hex(sourcesCanonical(m.sources))) errors.push('the sources do not match their digest (a source name, description, date, URL or licence was edited)');
  if (!pin) errors.push('no pin to check the list against');
  else for (const k of ['list_date', 'count', 'addresses_sha256', 'entries_sha256', 'sources_sha256']) if (m[k] !== pin[k]) errors.push(`"${k}" is not the pinned value (the list was edited or replaced)`);
  return errors.length ? { ok: false, errors: [...new Set(errors)].slice(0, 5), entries: new Map() } : { ok: true, errors: [], entries };
}

/**
 * The screening the core expects ({enabled, broken, errors, map}, see lib/sanctions-core.js) from the two bundled lists,
 * plus `integrity`: per list { ok, errors }. A list that fails its check contributes no address. `broken` stays false
 * on purpose: the core would then drop every hit, the OFAC ones included; lib/screen.js applies the fail-closed rule
 * from `integrity` instead.
 */
export function buildScreening({ sanctions, sanctionsPin, malicious, pin, now = Date.now() }) {
  const ofac = checkSanctions(sanctions, sanctionsPin);
  const mal = checkMalicious(malicious, pin, now);
  const map = new Map();
  if (ofac.ok) for (const a of sanctions.addresses) map.set(a, { address: a, list: sanctions.list, list_date: sanctions.list_date });
  // an address on the OFAC list keeps its sanctions entry (the stronger reason), as in server/src/sanctions.js
  for (const [a, e] of mal.entries) if (!map.has(a)) map.set(a, { address: a, ...e });
  return { list: { enabled: true, broken: false, errors: [], map }, integrity: { sanctions: { ok: ofac.ok, errors: ofac.errors }, malicious: { ok: mal.ok, errors: mal.errors } } };
}
