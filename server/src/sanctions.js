// Recipient screening: a hard deny for any spend whose counterparty, or any recipient the simulation sees, is on a
// sanctions list. The bundled list is the U.S. Treasury OFAC SDN list's digital currency addresses in 0x form, pinned
// next to this file (sanctions-ofac-sdn.json, refreshed only by `npm run update-sanctions` or `leeway-mcp sanctions
// update`), with its source URL, the list's publish date and the SHA-256 of the SDN.XML it was extracted from.
//
//   LEEWAY_SANCTIONS=on|off     default: on while a list data file is present. A config file can only turn it on.
//   LEEWAY_SANCTIONS_FILE=path  an extra list in the same format (environment only). Its addresses are ADDED to the
//                               bundled list; it never removes one.
//
// Where it applies (each layer on its own, so a path that skipped one still meets the next):
//   - policy.js evaluateEnv: a deny reason for the counterparty and every party (transfer recipients, granting
//     allowance spenders, the x402 pay-to, permit spenders). A deny holds against an owner approval, a grant, a budget
//     session and an intent mandate, and the policy file and the radar can only tighten it.
//   - the Leeway Firewall: every call, batch and signature request is screened before it is simulated (firewall.js).
//   - every signer path: signers/index.js wraps each signer, and wallet.js screens what the local key sends, so a
//     transaction or typed-data signature that names a listed address is refused before anything is signed.
// A plain revoke (ERC-20 approve(spender, 0), setApprovalForAll(operator, false)) is not screened: it takes rights away
// from the listed address and moves nothing.
//
// Fail closed: a list that is on but missing, unreadable or malformed is a configuration error (the server refuses to
// start), and evaluate() denies every spend while it is so. Screening is a convenience, not legal compliance advice:
// lists change, so refresh regularly (doctor warns when the newest list is older than STALE_DAYS). docs/SCREENING.md.
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { configErrors } from './config.js';

export const BUNDLED_FILE = fileURLToPath(new URL('./sanctions-ofac-sdn.json', import.meta.url));
export const FORMAT = 'leeway-sanctions/v1';
export const STALE_DAYS = 30;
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
 * @returns {{list: object|null, errors: string[]}}
 */
export function parseList(text, file = 'list', { now = Date.now() } = {}) {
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
  if (errors.length) return { list: null, errors: errors.map((e) => `${file}: ${e}`) };
  return {
    list: { list: name, list_date: date, url: d.url ?? null, sha256: d.sha256 ?? null, fetched_at: typeof d.fetched_at === 'string' ? d.fetched_at : null, source: typeof d.source === 'string' ? d.source.slice(0, 200) : null, count: entries.size, entries },
    errors: [],
  };
}

function readListFile(file, label) {
  let text;
  try {
    const st = fs.statSync(file);
    if (!st.isFile()) return { list: null, errors: [`${label} ${file} is not a file`] };
    if (st.size > MAX_BYTES) return { list: null, errors: [`${label} ${file} is larger than ${MAX_BYTES / 1024 / 1024} MB`] };
    text = fs.readFileSync(file, 'utf8');
  } catch (e) { return { list: null, errors: [`${label} ${file} cannot be read (${e.code ?? e.message})`] }; }
  return parseList(text, `${label} ${file}`);
}

/**
 * Screening as the environment configures it. Never throws.
 * @returns {{enabled: boolean, mode: 'on'|'off', why: string, broken: boolean, errors: string[], lists: object[], map: Map<string, object>, files: string[]}}
 *   `broken`: on, but a list could not be loaded (fail closed: every spend is denied, and the errors stop the server)
 */
export function loadSanctions(env = process.env, { bundledFile = BUNDLED_FILE } = {}) {
  const raw = lc(String(env.LEEWAY_SANCTIONS ?? '').trim());
  const custom = String(env.LEEWAY_SANCTIONS_FILE ?? '').trim();
  const off = (why) => ({ enabled: false, mode: 'off', why, broken: false, errors: [], lists: [], map: new Map(), files: [] });
  if (OFF.includes(raw)) return off('LEEWAY_SANCTIONS=off');
  const errors = [];
  if (raw && !ON.includes(raw)) errors.push(`LEEWAY_SANCTIONS="${env.LEEWAY_SANCTIONS}" is invalid: expected on or off (screening stays on and fails closed)`);
  const bundled = fs.existsSync(bundledFile);
  if (!raw && !custom && !bundled) return off(`no list data file (${bundledFile} is missing)`);
  const lists = [], files = [];
  const load = (file, label) => {
    const r = readListFile(file, label);
    if (r.list) { lists.push({ ...r.list, file, label }); files.push(file); } else errors.push(...r.errors);
  };
  if (bundled) load(bundledFile, 'the bundled sanctions list');
  else if (!custom) errors.push(`LEEWAY_SANCTIONS is on but the bundled list ${bundledFile} is missing (reinstall the package, or set LEEWAY_SANCTIONS_FILE)`);
  if (custom) load(custom, 'LEEWAY_SANCTIONS_FILE');
  // one entry per address: the list with the newest date wins (its date is the one a deny names)
  const map = new Map();
  for (const l of [...lists].sort((a, b) => a.list_date.localeCompare(b.list_date))) {
    for (const [a, e] of l.entries) map.set(a, { address: a, list: l.list, list_date: l.list_date, ...e });
  }
  const why = raw ? `LEEWAY_SANCTIONS=${raw}` : custom ? 'LEEWAY_SANCTIONS_FILE is set' : 'default: a list data file is present';
  return { enabled: true, mode: 'on', why, broken: errors.length > 0, errors, lists: lists.map(({ entries, ...m }) => m), map, files };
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

/** Why a spend is refused for a listed address: names the list and its date (the text every channel and the agent see). */
export const sanctionsReason = (h) => `sanctioned address (${h.list}, list dated ${h.list_date}): ${h.address} is on the list; hard deny: no approval, grant, session or mandate covers it`;
/** Why everything is refused while the list cannot be used. */
export const brokenReason = (s = sanctions) => `recipient screening is on but its list cannot be used (${(s.errors[0] ?? 'unknown error').slice(0, 160)}): every spend is refused until the list is fixed or refreshed (fail closed)`;

/**
 * Policy reasons for a set of addresses (the counterparty and every party): one sanctionsReason per listed address,
 * or brokenReason when the list cannot be used. Hosts and other non-address values are skipped.
 */
export function screenReasons(addresses, s = sanctions) {
  if (!s.enabled) return [];
  if (s.broken) return [brokenReason(s)];
  const out = [];
  for (const a of new Set((addresses || []).map((x) => lc(String(x ?? '').trim())).filter((x) => ADDR.test(x)))) {
    const h = s.map.get(a);
    if (h) out.push(sanctionsReason(h));
  }
  return out;
}

const SEL_APPROVE = '095ea7b3', SEL_SET_APPROVAL_ALL = 'a22cb465';
/** A plain revoke: ERC-20 approve(spender, 0) or setApprovalForAll(operator, false), with nothing after the arguments. */
export function isRevoke(data) {
  const d = lc(data).replace(/^0x/, '');
  if (d.length !== 8 + 128) return false;
  const sel = d.slice(0, 8), word2 = d.slice(72);
  return (sel === SEL_APPROVE || sel === SEL_SET_APPROVAL_ALL) && /^0{24}/.test(d.slice(8, 72)) && /^0+$/.test(word2);
}

/** Listed addresses a hex blob names anywhere, at any byte offset (ABI words, packed paths, nested calldata). */
function namedIn(hex, s) {
  const d = lc(hex).replace(/^0x/, '');
  const hits = new Set();
  if (d.length < 40 || !/^[0-9a-f]*$/.test(d)) return hits;
  for (let i = 0; i + 40 <= d.length; i += 2) {
    const a = '0x' + d.substr(i, 40);
    if (s.map.has(a)) hits.add(a);
  }
  return hits;
}

/**
 * Screens calls before they are signed or forwarded: the target of every call and every listed address the calldata
 * names (a plain revoke excepted). `extra`: more addresses to screen (the sender's counterparty, a typed-data payload).
 * @returns {string|null} why the request is refused, or null
 */
export function screenCalls(calls = [], { extra = [] } = {}, s = sanctions) {
  if (!s.enabled) return null;
  if (s.broken) return brokenReason(s);
  const hits = new Set();
  for (const c of calls || []) {
    const to = lc(c?.to ?? '');
    if (ADDR.test(to) && s.map.has(to)) hits.add(to);
    if (!isRevoke(c?.data)) for (const a of namedIn(c?.data ?? '', s)) hits.add(a);
  }
  for (const x of extra) { const a = lc(String(x ?? '').trim()); if (ADDR.test(a) && s.map.has(a)) hits.add(a); }
  if (!hits.size) return null;
  return [...hits].map((a) => sanctionsReason(s.map.get(a))).join('; ');
}

/** Listed addresses anywhere in a typed-data payload or message (any string or nested value that is or holds one). */
export function screenPayload(payload, s = sanctions) {
  if (!s.enabled) return null;
  if (s.broken) return brokenReason(s);
  let text;
  try { text = typeof payload === 'string' ? payload : JSON.stringify(payload, (k, v) => (typeof v === 'bigint' ? v.toString() : v)); } catch { text = String(payload); }
  const hits = new Set();
  for (const m of lc(text).matchAll(/0x([0-9a-f]{40,})/g)) for (const a of namedIn(m[0], s)) hits.add(a);
  if (!hits.size) return null;
  return [...hits].map((a) => sanctionsReason(s.map.get(a))).join('; ');
}

/**
 * For doctor and `leeway-mcp sanctions status`: mode, lists with their dates and counts, the age of the newest list and
 * whether it is stale (older than STALE_DAYS).
 */
export function sanctionsStatus(now = Date.now(), s = sanctions) {
  const newest = s.lists.reduce((m, l) => (!m || l.list_date > m ? l.list_date : m), null);
  const ageDays = newest ? Math.floor((new Date(now).getTime() - Date.parse(`${newest}T00:00:00Z`)) / DAY_MS) : null;
  return { enabled: s.enabled, mode: s.mode, why: s.why, broken: s.broken, errors: s.errors, addresses: s.map.size, lists: s.lists.map(({ list, list_date, url, sha256, fetched_at, count, file, label }) => ({ list, list_date, url, sha256, fetched_at, count, file, label })), newest, ageDays, stale: ageDays != null && ageDays > STALE_DAYS, staleDays: STALE_DAYS };
}
