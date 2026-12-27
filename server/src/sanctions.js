// Recipient screening: a hard deny for any spend whose counterparty, or any party the simulation sees, is on a
// sanctions list. The bundled list is the U.S. Treasury OFAC SDN list's digital currency addresses in 0x form, pinned
// next to this file (sanctions-ofac-sdn.json, refreshed only by `npm run update-sanctions` or `leeway-mcp sanctions
// update`), with its source URL, the list's publish date and the SHA-256 of the SDN.XML it was extracted from. Its
// date, count and digests are pinned again here (BUNDLED_PIN, rewritten by scripts/update-sanctions.mjs): an edited,
// truncated or swapped bundled file fails closed.
//
//   LEEWAY_SANCTIONS=on|off     default: on. A config file can only turn it on; `off` belongs in the environment.
//   LEEWAY_SANCTIONS_FILE=path  an extra list in the same format (environment only). Its addresses are ADDED to the
//                               bundled list; it never removes one.
//   LEEWAY_SANCTIONS_FILE_SHA256=<hex>  the SHA-256 of that file's bytes (environment only): any other file is refused.
//   LEEWAY_MALICIOUS_LIST=on|off  default: on (1.5.3). The bundled malicious-address list (malicious-addresses.json:
//                               addresses public sources name as holding stolen funds or collecting for scams, each with
//                               its source), pinned like the OFAC list (MALICIOUS_PIN). A hit is a deny that reads like a
//                               GoPlus malicious flag ("counterparty is flagged as malicious (<source>)") on every layer
//                               below. A config file can only turn it on; `off` belongs in the environment. It is part of
//                               recipient screening: LEEWAY_SANCTIONS=off turns it off too.
//   LEEWAY_SANCTIONS_ON_ERROR=closed|open  default closed (environment only). What happens when the EXTRA list cannot be
//                               used (missing, unreadable, malformed, not the pinned file): closed is a configuration
//                               error (the server refuses to start); open screens with the bundled list alone and says
//                               so in doctor, `sanctions status` and every spend's ledger entry. The bundled list always
//                               fails closed, whatever this says.
//
// Where it applies (each layer on its own, so a path that skipped one still meets the next):
//   - policy.js evaluateEnv: a deny reason for the counterparty and every party (every from/to of every transfer the
//     simulation traces, granting allowance spenders, the x402 pay-to, permit spenders). A deny holds against an owner
//     approval, a grant, a budget session and an intent mandate, and the policy file and the radar can only tighten it.
//   - the executors (execute.js guardCalls, executeTx, payX402): the target and calldata of every call are screened
//     before the owner is asked, so nothing that can never be signed reaches the approval channel.
//   - the Leeway Firewall: every call, batch and signature request is screened before it is simulated (firewall.js).
//   - every signer path: signers/index.js wraps each signer, and wallet.js screens what the local key sends, so a
//     transaction or typed-data signature that names a listed address is refused before anything is signed.
// Revokes: setApprovalForAll(listed, false) is never screened (it takes rights away and moves nothing). approve(listed,
// 0) is a revoke only on a known ERC-20 (the curated token list): on an ERC-721 it grants token id 0, so on any other
// contract it is refused unless the simulation shows the allowance going to zero. The same holds for Permit2
// approve(token, listed, 0, 0) and lockdown, decreaseAllowance to zero, and a revoke wrapped in a smart wallet's
// execute(): the executor confirms it from the simulated logs (allowances_revoked), then the signer lets that exact
// call through (confirmRevoke). Everything else naming a listed address is refused.
//
// Fail closed: a list that is on but missing, unreadable or malformed is a configuration error (the server refuses to
// start), and evaluate() denies every spend while it is so. Screening is a convenience, not legal compliance advice:
// lists change, so refresh regularly (doctor warns when any list is older than STALE_DAYS). docs/SCREENING.md.
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { configErrors } from './config.js';
import { TOKENS } from './onchain.js';
import { X402_USDC_ONLY } from './data.js';
import * as core from './sanctions-core.js';

export const BUNDLED_FILE = fileURLToPath(new URL('./sanctions-ofac-sdn.json', import.meta.url));
export const FORMAT = 'leeway-sanctions/v1';
export const STALE_DAYS = 30;
/**
 * What the bundled list must say about itself (its publish date, address count, the SHA-256 of the SDN.XML it came from
 * and of its addresses). Rewritten by scripts/update-sanctions.mjs together with the file; a bundled file that says
 * anything else was edited, truncated or replaced, and screening fails closed.
 */
export const BUNDLED_PIN = {
  list_date: '2026-12-18',
  count: 127,
  sha256: '85678d080394baa053f1cd85ad69e1a3586d781ea17e371e1cc9ef8de4623873',
  addresses_sha256: '6ec2fbc563843e93a197e132d867979385caaa29f1397fbbe534817c2964ed31',
};
/** The bundled malicious-address list (1.5.3): its sources, licences and digests are in the file itself (docs/SCREENING.md). */
export const MALICIOUS_FILE = fileURLToPath(new URL('./malicious-addresses.json', import.meta.url));
export const MALICIOUS_FORMAT = 'leeway-malicious/v1';
/**
 * What the bundled malicious-address list must say about itself: its snapshot date, address count, the digest of its
 * addresses, of its address-to-source pairs and of its sources (names, dates, URLs, licences: sanctions-core.js
 * sourcesCanonical). Rewritten by scripts/build-malicious-list.mjs together with the file; a
 * file that says anything else was edited, truncated or replaced, and screening fails closed.
 */
export const MALICIOUS_PIN = {
  list_date: '2026-12-16',
  count: 703,
  addresses_sha256: '612ec8fa689708de2b53c830f1bf1e0c302a1a9f9d444215f66063d95a8bcdc2',
  entries_sha256: '5ecee82c7c9c3ee28489edc25899e5cd6d069c3f8791bdbbb353c8d8c3856ab4',
  sources_sha256: 'f0c35fc38b4e5cc2a0361c1dcafbc4b169fa011911590d3f97edbc25d4905e9d',
};
const MAX_BYTES = 8 * 1024 * 1024;
const ADDR = /^0x[0-9a-f]{40}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 24 * 60 * 60 * 1000;
const ON = ['on', 'true', '1', 'yes'], OFF = ['off', 'false', '0', 'no'];
const lc = (s) => String(s ?? '').toLowerCase();

/** SHA-256 of a list's addresses: lower case, sorted, one per line (the pinned file carries it as addresses_sha256). */
export function addressesDigest(addresses) {
  return createHash('sha256').update([...new Set(addresses.map(lc))].sort().join('\n')).digest('hex');
}

/**
 * Parses and checks one list file's text. A list is { format: "leeway-sanctions/v1", list: "OFAC SDN", list_date:
 * "YYYY-MM-DD", url?, sha256?, fetched_at?, count?, addresses_sha256?, addresses: ["0x…" | {address, types?, sdn_uid?, name?}] }.
 * `count` and `addresses_sha256`, when present, must match the addresses (a hand-edited or truncated file fails).
 * `required`: count, addresses_sha256 and sha256 must be present (the bundled list). `pin`: list_date, count, sha256
 * and addresses_sha256 must equal it (the bundled list, BUNDLED_PIN).
 * @returns {{list: object|null, errors: string[]}}
 */
export function parseList(text, file = 'list', { now = Date.now(), required = false, pin = null } = {}) {
  const errors = [];
  const fail = (why) => ({ list: null, errors: [`${file}: ${why}`] });
  if (Buffer.byteLength(String(text)) > MAX_BYTES) return fail(`larger than ${MAX_BYTES / 1024 / 1024} MB`);
  let d;
  try { d = JSON.parse(String(text).replace(/^﻿/, '')); } catch (e) { return fail(`not valid JSON (${String(e.message).split('\n')[0].slice(0, 120)})`); }
  if (!d || typeof d !== 'object' || Array.isArray(d)) return fail('not a JSON object');
  if (d.format !== FORMAT) return fail(`format must be "${FORMAT}"`);
  const name = typeof d.list === 'string' ? d.list.trim() : '';
  if (!name || name.length > 64 || /[\u0000-\u001f]/.test(name)) return fail('"list" must name the list (at most 64 characters), e.g. "OFAC SDN"');
  const date = String(d.list_date ?? '');
  const t = DATE.test(date) ? Date.parse(`${date}T00:00:00Z`) : NaN;
  if (!Number.isFinite(t) || new Date(t).toISOString().slice(0, 10) !== date) return fail('"list_date" must be the list\'s publish date as YYYY-MM-DD');
  if (t > now + 2 * DAY_MS) return fail(`"list_date" ${date} is in the future`);
  if (d.url != null && (typeof d.url !== 'string' || !/^https:\/\/[^\s]+$/.test(d.url))) errors.push('"url" must be an https URL');
  if (d.sha256 != null && !/^[0-9a-f]{64}$/.test(String(d.sha256))) errors.push('"sha256" must be 64 lower-case hex characters');
  if (required) for (const k of ['count', 'addresses_sha256', 'sha256']) if (d[k] == null) errors.push(`"${k}" is missing (the bundled list must carry it)`);
  if (!Array.isArray(d.addresses) || !d.addresses.length) return fail('"addresses" must be a non-empty array');
  const entries = new Map();
  d.addresses.forEach((x, i) => {
    const raw = typeof x === 'string' ? x : x && typeof x === 'object' ? x.address : null;
    const a = lc(String(raw ?? '').trim());
    if (!ADDR.test(a)) { if (errors.length < 5) errors.push(`addresses[${i}] is not a 0x address`); return; }
    const types = Array.isArray(x?.types) ? x.types.filter((y) => typeof y === 'string' && /^[A-Z0-9]{1,12}$/.test(y)) : [];
    const prev = entries.get(a);
    entries.set(a, {
      types: [...new Set([...(prev?.types ?? []), ...types])],
      ...(Number.isSafeInteger(x?.sdn_uid) && { sdn_uid: x.sdn_uid }),
      ...(typeof x?.name === 'string' && x.name.trim() && { name: x.name.replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 120) }),
    });
  });
  if (d.count != null && d.count !== entries.size) errors.push(`"count" says ${d.count} addresses, the file lists ${entries.size}`);
  if (d.addresses_sha256 != null && d.addresses_sha256 !== addressesDigest([...entries.keys()])) errors.push('"addresses_sha256" does not match the addresses (the file was edited or truncated)');
  if (pin) for (const k of ['list_date', 'count', 'sha256', 'addresses_sha256']) if (d[k] !== pin[k]) errors.push(`"${k}" is ${JSON.stringify(d[k] ?? null)}, the pinned bundled list has ${JSON.stringify(pin[k])} (the file was edited or replaced: reinstall the package)`);
  if (errors.length) return { list: null, errors: errors.map((e) => `${file}: ${e}`) };
  return {
    list: { list: name, list_date: date, url: d.url ?? null, sha256: d.sha256 ?? null, fetched_at: typeof d.fetched_at === 'string' ? d.fetched_at : null, source: typeof d.source === 'string' ? d.source.slice(0, 200) : null, count: entries.size, entries },
    errors: [],
  };
}

/**
 * Parses and checks the bundled malicious-address list: { format: "leeway-malicious/v1", list, list_date, count,
 * addresses_sha256, entries_sha256, sources_sha256, sources: [{id, name, published, reports?, url, license, license_text?, …}],
 * addresses: {<source id>: ["0x…"]} }. Every address belongs to exactly one source; count and the three digests are
 * required and must match (sources_sha256 covers each source's name, description, dates, URL and licence text); `pin`
 * (MALICIOUS_PIN): list_date, count and the three digests must equal it. Each entry carries kind 'malicious', its source's name and date.
 * @returns {{list: object|null, errors: string[]}}
 */
export function parseMaliciousList(text, file = 'list', { now = Date.now(), pin = null } = {}) {
  const fail = (why) => ({ list: null, errors: [`${file}: ${why}`] });
  if (Buffer.byteLength(String(text)) > MAX_BYTES) return fail(`larger than ${MAX_BYTES / 1024 / 1024} MB`);
  let d;
  try { d = JSON.parse(String(text).replace(/^\uFEFF/, '')); } catch (e) { return fail(`not valid JSON (${String(e.message).split('\n')[0].slice(0, 120)})`); }
  if (!d || typeof d !== 'object' || Array.isArray(d)) return fail('not a JSON object');
  if (d.format !== MALICIOUS_FORMAT) return fail(`format must be "${MALICIOUS_FORMAT}"`);
  const dateOk = (x) => { const t = DATE.test(String(x ?? '')) ? Date.parse(`${x}T00:00:00Z`) : NaN; return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === x && t <= now + 2 * DAY_MS; };
  const name = typeof d.list === 'string' ? d.list.trim() : '';
  if (!name || name.length > 64 || /[\u0000-\u001f]/.test(name)) return fail('"list" must name the list (at most 64 characters)');
  if (!dateOk(d.list_date)) return fail('"list_date" must be the snapshot date as YYYY-MM-DD, not in the future');
  if (!Array.isArray(d.sources) || !d.sources.length || d.sources.length > 16) return fail('"sources" must list 1 to 16 sources');
  const errors = [];
  const sources = new Map();
  for (const [i, x] of d.sources.entries()) {
    const id = String(x?.id ?? ''), sn = typeof x?.name === 'string' ? x.name.trim() : '';
    if (!/^[a-z0-9-]{1,40}$/.test(id) || sources.has(id)) { errors.push(`sources[${i}].id must be a unique lower-case id`); continue; }
    if (!sn || sn.length > 64 || /[\u0000-\u001f]/.test(sn)) errors.push(`sources[${i}].name must name the source (at most 64 characters)`);
    if (!dateOk(x?.published)) errors.push(`sources[${i}].published must be a date as YYYY-MM-DD`);
    if (typeof x?.url !== 'string' || !/^https:\/\/[^\s]+$/.test(x.url)) errors.push(`sources[${i}].url must be an https URL`);
    if (typeof x?.license !== 'string' || !x.license.trim()) errors.push(`sources[${i}].license must say under what terms the addresses are used`);
    if (x?.reports != null && !/^\d{4}(–\d{4})?$/.test(String(x.reports))) errors.push(`sources[${i}].reports must be a year or a range of years (e.g. 2017–2020)`);
    sources.set(id, { id, name: sn, published: String(x?.published ?? ''), ...(x?.reports != null && { reports: String(x.reports) }), url: x?.url ?? null, license: String(x?.license ?? '').slice(0, 200) });
  }
  for (const k of ['count', 'addresses_sha256', 'entries_sha256', 'sources_sha256']) if (d[k] == null) errors.push(`"${k}" is missing (the bundled list must carry it)`);
  if (!d.addresses || typeof d.addresses !== 'object' || Array.isArray(d.addresses)) return fail('"addresses" must map each source id to its addresses');
  const entries = new Map(), pairs = [];
  for (const [id, xs] of Object.entries(d.addresses)) {
    const src = sources.get(id);
    if (!src) { errors.push(`addresses.${id} names no source`); continue; }
    if (!Array.isArray(xs)) { errors.push(`addresses.${id} must be an array`); continue; }
    xs.forEach((x, i) => {
      const a = lc(String(x ?? '').trim());
      if (!ADDR.test(a)) { if (errors.length < 5) errors.push(`addresses.${id}[${i}] is not a 0x address`); return; }
      if (entries.has(a)) { if (errors.length < 5) errors.push(`${a} is listed twice (each address belongs to one source)`); return; }
      entries.set(a, { kind: 'malicious', list: src.name, list_date: src.published, source: id });
      pairs.push(`${a} ${id}`);
    });
  }
  if (!entries.size) errors.push('"addresses" is empty');
  if (d.count != null && d.count !== entries.size) errors.push(`"count" says ${d.count} addresses, the file lists ${entries.size}`);
  if (d.addresses_sha256 != null && d.addresses_sha256 !== addressesDigest([...entries.keys()])) errors.push('"addresses_sha256" does not match the addresses (the file was edited or truncated)');
  const entriesSha = createHash('sha256').update(pairs.sort().join('\n')).digest('hex');
  if (d.entries_sha256 != null && d.entries_sha256 !== entriesSha) errors.push('"entries_sha256" does not match the addresses and their sources (the file was edited)');
  const sourcesSha = createHash('sha256').update(core.sourcesCanonical(d.sources)).digest('hex');
  if (d.sources_sha256 != null && d.sources_sha256 !== sourcesSha) errors.push('"sources_sha256" does not match the sources (a source\'s name, description, date, URL or licence was edited)');
  if (pin) for (const k of ['list_date', 'count', 'addresses_sha256', 'entries_sha256', 'sources_sha256']) if (d[k] !== pin[k]) errors.push(`"${k}" is ${JSON.stringify(d[k] ?? null)}, the pinned bundled list has ${JSON.stringify(pin[k])} (the file was edited or replaced: reinstall the package)`);
  if (errors.length) return { list: null, errors: errors.map((e) => `${file}: ${e}`) };
  const counts = {};
  for (const e of entries.values()) counts[e.source] = (counts[e.source] ?? 0) + 1;
  return {
    list: { list: name, list_date: String(d.list_date), count: entries.size, addresses_sha256: d.addresses_sha256, entries_sha256: entriesSha, sources_sha256: sourcesSha, sources: [...sources.values()].map((x) => ({ ...x, count: counts[x.id] ?? 0 })), entries },
    errors: [],
  };
}

// `fileSha256`: the SHA-256 the file's bytes must have (LEEWAY_SANCTIONS_FILE_SHA256). The bytes are read once, hashed,
// and the same bytes are parsed: a file swapped between the check and the parse is never used.
function readListFile(file, label, { fileSha256 = null, ...opts } = {}) {
  let buf;
  try {
    const st = fs.statSync(file);
    if (!st.isFile()) return { list: null, errors: [`${label} ${file} is not a file`] };
    if (st.size > MAX_BYTES) return { list: null, errors: [`${label} ${file} is larger than ${MAX_BYTES / 1024 / 1024} MB`] };
    buf = fs.readFileSync(file);
  } catch (e) { return { list: null, errors: [`${label} ${file} cannot be read (${e.code ?? e.message})`] }; }
  const fileHash = createHash('sha256').update(buf).digest('hex');
  if (fileSha256 && fileHash !== fileSha256) return { list: null, errors: [`${label} ${file} has SHA-256 ${fileHash}, LEEWAY_SANCTIONS_FILE_SHA256 pins ${fileSha256} (the file was changed or replaced: check it, then pin the new hash)`] };
  const r = parseList(buf.toString('utf8'), `${label} ${file}`, opts);
  return r.list ? { ...r, list: { ...r.list, file_sha256: fileHash, pinned: Boolean(fileSha256) } } : r;
}

/**
 * Screening as the environment configures it. Never throws. Off only with LEEWAY_SANCTIONS=off in the environment:
 * a missing bundled list is a configuration error, never a silent off.
 * `pin`: what the bundled file must say about itself (BUNDLED_PIN for the shipped file; tests pass their own, or null).
 * @returns {{enabled: boolean, mode: 'on'|'off', why: string, broken: boolean, errors: string[], lists: object[], map: Map<string, object>, files: string[]}}
 *   `broken`: on, but a list could not be loaded (fail closed: every spend is denied, and the errors stop the server)
 */
export function loadSanctions(env = process.env, { bundledFile = BUNDLED_FILE, pin = bundledFile === BUNDLED_FILE ? BUNDLED_PIN : null, maliciousFile = MALICIOUS_FILE, maliciousPin = maliciousFile === MALICIOUS_FILE ? MALICIOUS_PIN : null } = {}) {
  const raw = lc(String(env.LEEWAY_SANCTIONS ?? '').trim());
  const custom = String(env.LEEWAY_SANCTIONS_FILE ?? '').trim();
  const customPin = lc(String(env.LEEWAY_SANCTIONS_FILE_SHA256 ?? '').trim());
  const onErrorRaw = lc(String(env.LEEWAY_SANCTIONS_ON_ERROR ?? '').trim());
  const maliciousRaw = lc(String(env.LEEWAY_MALICIOUS_LIST ?? '').trim());
  const off = (why) => ({ enabled: false, mode: 'off', why, broken: false, errors: [], warnings: [], skipped: [], onError: 'closed', lists: [], malicious: null, maliciousMode: 'off', map: new Map(), files: [] });
  if (OFF.includes(raw)) return off('LEEWAY_SANCTIONS=off');
  const errors = [], warnings = [], skipped = [];
  if (raw && !ON.includes(raw)) errors.push(`LEEWAY_SANCTIONS="${env.LEEWAY_SANCTIONS}" is invalid: expected on or off (screening stays on and fails closed)`);
  // fail closed unless the environment says open; anything else is a configuration error (and stays closed)
  if (onErrorRaw && !['closed', 'open'].includes(onErrorRaw)) errors.push(`LEEWAY_SANCTIONS_ON_ERROR="${env.LEEWAY_SANCTIONS_ON_ERROR}" is invalid: expected closed or open (screening stays fail-closed)`);
  const onError = onErrorRaw === 'open' ? 'open' : 'closed';
  // a pin is a promise about one file: a malformed pin, or a pin without a file, is a configuration error whatever
  // LEEWAY_SANCTIONS_ON_ERROR says (it is the owner's setting that is wrong, not the list)
  if (customPin && !/^[0-9a-f]{64}$/.test(customPin)) errors.push('LEEWAY_SANCTIONS_FILE_SHA256 must be the 64 hex characters of the list file\'s SHA-256 (`leeway-mcp sanctions status` prints it)');
  if (customPin && !custom) errors.push('LEEWAY_SANCTIONS_FILE_SHA256 is set but LEEWAY_SANCTIONS_FILE is not: set both, or neither');
  const lists = [], files = [];
  const load = (file, label, opts, { failOpen = false } = {}) => {
    const r = readListFile(file, label, opts);
    if (r.list) { lists.push({ ...r.list, file, label }); files.push(file); return; }
    // fail open (LEEWAY_SANCTIONS_ON_ERROR=open, the extra list only): screening goes on with the bundled list, and the
    // skipped list is reported (doctor, sanctions status) and written into every spend's ledger entry (screeningTag)
    if (failOpen) { skipped.push({ label, file, error: r.errors[0] ?? 'cannot be used' }); warnings.push(...r.errors.map((e) => `${e} (skipped: LEEWAY_SANCTIONS_ON_ERROR=open, screening with the bundled list only)`)); }
    else errors.push(...r.errors);
  };
  if (fs.existsSync(bundledFile)) load(bundledFile, 'the bundled sanctions list', { required: true, pin });
  else errors.push(`the bundled sanctions list ${bundledFile} is missing (reinstall the package; LEEWAY_SANCTIONS=off in the environment turns screening off)`);
  if (custom && !(customPin && !/^[0-9a-f]{64}$/.test(customPin))) load(custom, 'LEEWAY_SANCTIONS_FILE', { fileSha256: customPin || null }, { failOpen: onError === 'open' });
  // the bundled malicious-address list (1.5.3): on unless LEEWAY_MALICIOUS_LIST=off; like the bundled OFAC list it always
  // fails closed (missing, unreadable, edited or not the pinned file is a configuration error)
  let malicious = null;
  if (maliciousRaw && !ON.includes(maliciousRaw) && !OFF.includes(maliciousRaw)) errors.push(`LEEWAY_MALICIOUS_LIST="${env.LEEWAY_MALICIOUS_LIST}" is invalid: expected on or off (the malicious-address list stays on)`);
  const maliciousMode = OFF.includes(maliciousRaw) ? 'off' : 'on';
  if (maliciousMode === 'on') {
    let text = null;
    try {
      const st = fs.statSync(maliciousFile);
      if (!st.isFile() || st.size > MAX_BYTES) errors.push(`the bundled malicious-address list ${maliciousFile} is not a file of at most ${MAX_BYTES / 1024 / 1024} MB`);
      else text = fs.readFileSync(maliciousFile, 'utf8');
    } catch (e) { errors.push(`the bundled malicious-address list ${maliciousFile} ${e.code === 'ENOENT' ? 'is missing (reinstall the package; LEEWAY_MALICIOUS_LIST=off in the environment turns it off)' : `cannot be read (${e.code ?? e.message})`}`); }
    if (text != null) {
      const r = parseMaliciousList(text, `the bundled malicious-address list ${maliciousFile}`, { pin: maliciousPin });
      if (r.list) malicious = { ...r.list, file: maliciousFile };
      else errors.push(...r.errors);
    }
  }
  // one entry per address: the list with the newest date wins (its date is the one a deny names)
  const map = new Map();
  for (const l of [...lists].sort((a, b) => a.list_date.localeCompare(b.list_date))) {
    for (const [a, e] of l.entries) map.set(a, { address: a, list: l.list, list_date: l.list_date, ...e });
  }
  // an address on a sanctions list keeps its sanctions entry (the stronger, never-covered reason)
  if (malicious) for (const [a, e] of malicious.entries) if (!map.has(a)) map.set(a, { address: a, ...e });
  const why = raw ? `LEEWAY_SANCTIONS=${raw}` : custom ? 'default on, plus LEEWAY_SANCTIONS_FILE' : 'default: on with the bundled list';
  // each list's addresses digest (the one it carries, else computed): what a ledger entry names as "screened against"
  const meta = lists.map(({ entries, ...m }) => ({ ...m, addresses_sha256: addressesDigest([...entries.keys()]) }));
  const maliciousMeta = malicious && (({ entries, ...m }) => m)(malicious);
  return { enabled: true, mode: 'on', why, broken: errors.length > 0, errors, warnings, skipped, onError, lists: meta, malicious: maliciousMeta, maliciousMode, map, files };
}

/** Why an extra list was skipped, without its label and path (the line that shows it names them already). */
export function skippedWhy(x) {
  const e = String(x?.error ?? ''), p = `${x?.label} ${x?.file}`;
  return (e.startsWith(p) ? e.slice(p.length).replace(/^:?\s*/, '') : e) || 'cannot be used';
}

/**
 * What a decision was screened against, for its ledger entry (policy.js record): each list by name, date and the first
 * 16 hex of its addresses digest, and any extra list skipped under LEEWAY_SANCTIONS_ON_ERROR=open. `{on: false}` when
 * screening is off; `broken` when it is failing closed (nothing is allowed then, so a spend never carries it).
 */
export function screeningTag(s = sanctions) {
  if (!s.enabled) return { on: false };
  return {
    on: true,
    lists: s.lists.map((l) => ({ list: l.list, date: l.list_date, digest: String(l.addresses_sha256 ?? '').slice(0, 16) })),
    // the bundled malicious-address list (1.5.3): its snapshot date and the first 16 hex of its addresses digest
    ...(s.malicious && { malicious: { list: s.malicious.list, date: s.malicious.list_date, digest: String(s.malicious.addresses_sha256 ?? '').slice(0, 16) } }),
    ...(s.skipped?.length && { skipped: s.skipped.map((x) => String(x.label)) }),
    ...(s.broken && { broken: true }),
  };
}

/** The screening of this process, read once at start (after the config file was applied by index.js). */
export const sanctions = loadSanctions();
/** The configuration errors screening reported (doctor shows them on its own line). */
export const sanctionsConfigErrors = sanctions.errors.map((e) => (e.startsWith('LEEWAY_SANCTIONS=') ? e : `recipient screening: ${e} (screening fails closed: fix or refresh the list, or set LEEWAY_SANCTIONS=off)`));
configErrors.push(...sanctionsConfigErrors);

/** Tests only: reloads screening from `env` into the live object, so every module sees the new list at once. */
export function _reloadSanctions(env = process.env, opts) {
  const next = loadSanctions(env, opts);
  for (const k of Object.keys(sanctions)) delete sanctions[k];
  return Object.assign(sanctions, next);
}

/** True when screening is on (and loaded or failing closed). */
export const screeningOn = (s = sanctions) => s.enabled;
/** The listed entry for an address ({address, list, list_date, types, sdn_uid, name}), or null. */
export function sanctionedEntry(address, s = sanctions) {
  if (!s.enabled) return null;
  const a = lc(String(address ?? '').trim());
  return ADDR.test(a) ? s.map.get(a) ?? null : null;
}

// The screening logic itself (reasons, calldata at every byte offset, revoke shapes, typed data and messages) lives in
// sanctions-core.js, isomorphic, so Leeway Guard runs exactly the same code (extension/scripts/sync-core.mjs copies it;
// extension/test/parity.test.mjs proves the verdicts match). This module binds it to the loaded list, the curated
// ERC-20 set and the simulation's revoke confirmations.
/** Why a spend is refused for a listed address: names the list and its date (the text every channel and the agent see). */
export const sanctionsReason = core.sanctionsReason;
/**
 * The start WARNING when a bundled list is turned off in the environment (1.5.3, review P3-7), or null. These are
 * environment settings, recorded in every spend (`screened`) but not anchored with the owner state: an agent that can
 * change the server's environment can turn them off, so a start says so every time.
 */
export function screeningOffWarning(s = sanctions) {
  if (!s.enabled) return `recipient screening is off (${s.why}): neither the OFAC SDN list nor the malicious-address list is checked, and nothing holds this setting. If you did not set it, something that can change the server's environment (the agent?) did. Fix: remove LEEWAY_SANCTIONS=off from the MCP client config env`;
  if (s.maliciousMode === 'off') return "the malicious-address list is off (LEEWAY_MALICIOUS_LIST=off): addresses it flags are not refused (the OFAC SDN list is still checked), and nothing holds this setting. If you did not set it, something that can change the server's environment (the agent?) did. Fix: remove LEEWAY_MALICIOUS_LIST=off from the MCP client config env";
  return null;
}
/** Why everything is refused while the list cannot be used. */
export const brokenReason = (s = sanctions) => core.brokenReason(s);

/**
 * Policy reasons for a set of addresses (the counterparty and every party), with the structured hits: one
 * sanctionsReason per listed address, or brokenReason when the list cannot be used. Hosts and other non-address values
 * are skipped.
 * @returns {{reasons: string[], sanctioned: {address: string, list: string, list_date: string}[]}}
 */
export const screenReasonsDetail = (addresses, s = sanctions) => core.screenReasonsDetail(addresses, s);
/** The reasons of screenReasonsDetail alone. */
export const screenReasons = (addresses, s = sanctions) => screenReasonsDetail(addresses, s).reasons;

/* ---------------- calldata ---------------- */
// known ERC-20 contracts (the curated token list and the pinned x402 USDC, every chain; not USDG, data.js X402_USDC_ONLY):
// approve(x, 0) on one of them is a plain revoke
const KNOWN_ERC20 = new Set([...Object.values(TOKENS).flatMap((t) => Object.values(t).map(([a]) => lc(a))), ...Object.values(X402_USDC_ONLY).map(lc)]);
/** True for a curated ERC-20 token contract (any chain). */
export const knownErc20 = (address) => KNOWN_ERC20.has(lc(address));

/** The revoke a call's calldata has the shape of, or null (sanctions-core.js). */
export const revokeShape = core.revokeShape;

// calls the simulation confirmed as revokes (execute.js confirmRevoke): the signer lets that exact call through
const confirmed = new Map(); // `${to}:${data}` -> confirmed at (ms)
const CONFIRM_MS = 10 * 60 * 1000;
const callKey = (c) => `${lc(c?.to ?? '')}:${lc(c?.data ?? '0x')}`;
/** The executor saw the simulated logs take this call's allowance to zero: the signer may sign this exact call. */
export function confirmRevoke(call, now = Date.now()) {
  for (const [k, t] of confirmed) if (now - t > CONFIRM_MS) confirmed.delete(k);
  if (confirmed.size >= 200) confirmed.delete(confirmed.keys().next().value);
  confirmed.set(callKey(call), now);
}
const isConfirmed = (call, now = Date.now()) => { const t = confirmed.get(callKey(call)); return t != null && now - t <= CONFIRM_MS; };

/**
 * A plain revoke that is never screened: setApprovalForAll(operator, false), or approve(spender, 0) on a known ERC-20
 * (`to` a curated token, or `erc20(to)`). approve(spender, 0) on any other contract is not: on an ERC-721 it grants
 * token id 0 (the simulation decides, see screenCallsDetail).
 */
export function isRevoke(data, { to = null, erc20 = knownErc20 } = {}) {
  return core.isRevoke(data, { to, erc20 });
}

/**
 * Screens calls before they are signed or forwarded: the target of every call and every listed address the calldata
 * names, at any byte offset. A listed address named only as the spender of a revoke-shaped call is let through when the
 * call is a plain revoke (isRevoke) or the simulation confirmed it (confirmRevoke); otherwise it is a hit that the
 * executor may still clear from the simulated logs (`deferrable`, execute.js). `extra`: more addresses to screen
 * (the sender's counterparty, a typed-data payload); `erc20`: more known ERC-20 contracts.
 * @returns {{reason: string, sanctioned: object[], deferrable: boolean, deferred: object[]}|null}
 */
export function screenCallsDetail(calls = [], { extra = [], erc20 = null } = {}, s = sanctions) {
  return core.screenCallsDetail(calls, { extra, erc20: (a) => knownErc20(a) || Boolean(erc20 && erc20(a)), isConfirmed }, s);
}
/** The reason of screenCallsDetail alone (null when nothing is listed). */
export const screenCalls = (calls = [], opts = {}, s = sanctions) => screenCallsDetail(calls, opts, s)?.reason ?? null;

/** Whether the simulation confirmed every deferred revoke of a screenCallsDetail result (sanctions-core.js). */
export const revokesConfirmed = core.revokesConfirmed;

/* ---------------- typed data and messages ---------------- */
/**
 * Listed addresses anywhere in a typed-data payload or message: any string that is or holds one (with or without 0x,
 * at any offset), and any uint field whose low 160 bits are one (decimal strings, numbers, bigints).
 * @returns {{reason: string, sanctioned: object[]}|null}
 */
export const screenPayloadDetail = (payload, s = sanctions) => core.screenPayloadDetail(payload, s);
/** The reason of screenPayloadDetail alone (null when nothing is listed). */
export const screenPayload = (payload, s = sanctions) => screenPayloadDetail(payload, s)?.reason ?? null;

/**
 * For doctor and `leeway-mcp sanctions status`: mode, each list with its date, count, age and whether it is stale
 * (older than STALE_DAYS); `stale` when any list is, and `staleLists` names them.
 */
export function sanctionsStatus(now = Date.now(), s = sanctions) {
  const t = new Date(now).getTime();
  const age = (d) => Math.floor((t - Date.parse(`${d}T00:00:00Z`)) / DAY_MS);
  const lists = s.lists.map(({ list, list_date, url, sha256, fetched_at, count, file, label, file_sha256, pinned, addresses_sha256 }) => ({ list, list_date, url, sha256, fetched_at, count, file, label, file_sha256, pinned: Boolean(pinned), addresses_sha256, ageDays: age(list_date), stale: age(list_date) > STALE_DAYS }));
  const newest = lists.reduce((m, l) => (!m || l.list_date > m ? l.list_date : m), null);
  const staleLists = lists.filter((l) => l.stale).map((l) => l.list);
  // the malicious-address list is a snapshot of sources that do not refresh on a schedule: it is never "stale"
  const malicious = s.malicious ? { list: s.malicious.list, list_date: s.malicious.list_date, count: s.malicious.count, file: s.malicious.file, addresses_sha256: s.malicious.addresses_sha256, entries_sha256: s.malicious.entries_sha256, sources: s.malicious.sources.map(({ name, published, count, license, url }) => ({ name, published, count, license, url })) } : null;
  return { enabled: s.enabled, mode: s.mode, why: s.why, broken: s.broken, errors: s.errors, warnings: s.warnings ?? [], skipped: s.skipped ?? [], onError: s.onError ?? 'closed', addresses: s.map.size, lists, malicious, maliciousMode: s.maliciousMode ?? 'off', newest, ageDays: newest ? age(newest) : null, stale: staleLists.length > 0, staleLists, staleDays: STALE_DAYS };
}
