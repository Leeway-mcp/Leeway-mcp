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
import { X402_USDC } from './data.js';

export const BUNDLED_FILE = fileURLToPath(new URL('./sanctions-ofac-sdn.json', import.meta.url));
export const FORMAT = 'leeway-sanctions/v1';
export const STALE_DAYS = 30;
/**
 * What the bundled list must say about itself (its publish date, address count, the SHA-256 of the SDN.XML it came from
 * and of its addresses). Rewritten by scripts/update-sanctions.mjs together with the file; a bundled file that says
 * anything else was edited, truncated or replaced, and screening fails closed.
 */
export const BUNDLED_PIN = {
  list_date: '2026-12-02',
  count: 127,
  sha256: '9f16afc9ae4af5bd81f984ceccc81774dbd3218def62bcd553dfd1e3aea87274',
  addresses_sha256: '6ec2fbc563843e93a197e132d867979385caaa29f1397fbbe534817c2964ed31',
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

function readListFile(file, label, opts = {}) {
  let text;
  try {
    const st = fs.statSync(file);
    if (!st.isFile()) return { list: null, errors: [`${label} ${file} is not a file`] };
    if (st.size > MAX_BYTES) return { list: null, errors: [`${label} ${file} is larger than ${MAX_BYTES / 1024 / 1024} MB`] };
    text = fs.readFileSync(file, 'utf8');
  } catch (e) { return { list: null, errors: [`${label} ${file} cannot be read (${e.code ?? e.message})`] }; }
  return parseList(text, `${label} ${file}`, opts);
}

/**
 * Screening as the environment configures it. Never throws. Off only with LEEWAY_SANCTIONS=off in the environment:
 * a missing bundled list is a configuration error, never a silent off.
 * `pin`: what the bundled file must say about itself (BUNDLED_PIN for the shipped file; tests pass their own, or null).
 * @returns {{enabled: boolean, mode: 'on'|'off', why: string, broken: boolean, errors: string[], lists: object[], map: Map<string, object>, files: string[]}}
 *   `broken`: on, but a list could not be loaded (fail closed: every spend is denied, and the errors stop the server)
 */
export function loadSanctions(env = process.env, { bundledFile = BUNDLED_FILE, pin = bundledFile === BUNDLED_FILE ? BUNDLED_PIN : null } = {}) {
  const raw = lc(String(env.LEEWAY_SANCTIONS ?? '').trim());
  const custom = String(env.LEEWAY_SANCTIONS_FILE ?? '').trim();
  const off = (why) => ({ enabled: false, mode: 'off', why, broken: false, errors: [], lists: [], map: new Map(), files: [] });
  if (OFF.includes(raw)) return off('LEEWAY_SANCTIONS=off');
  const errors = [];
  if (raw && !ON.includes(raw)) errors.push(`LEEWAY_SANCTIONS="${env.LEEWAY_SANCTIONS}" is invalid: expected on or off (screening stays on and fails closed)`);
  const lists = [], files = [];
  const load = (file, label, opts) => {
    const r = readListFile(file, label, opts);
    if (r.list) { lists.push({ ...r.list, file, label }); files.push(file); } else errors.push(...r.errors);
  };
  if (fs.existsSync(bundledFile)) load(bundledFile, 'the bundled sanctions list', { required: true, pin });
  else errors.push(`the bundled sanctions list ${bundledFile} is missing (reinstall the package; LEEWAY_SANCTIONS=off in the environment turns screening off)`);
  if (custom) load(custom, 'LEEWAY_SANCTIONS_FILE');
  // one entry per address: the list with the newest date wins (its date is the one a deny names)
  const map = new Map();
  for (const l of [...lists].sort((a, b) => a.list_date.localeCompare(b.list_date))) {
    for (const [a, e] of l.entries) map.set(a, { address: a, list: l.list, list_date: l.list_date, ...e });
  }
  const why = raw ? `LEEWAY_SANCTIONS=${raw}` : custom ? 'default on, plus LEEWAY_SANCTIONS_FILE' : 'default: on with the bundled list';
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
/** The structured record of the hits a refusal carries (ledger `sanctioned`, radar): [{address, list, list_date}]. */
const hitList = (hits, s) => [...hits].map((a) => { const h = s.map.get(a); return { address: a, list: h.list, list_date: h.list_date }; });

/**
 * Policy reasons for a set of addresses (the counterparty and every party), with the structured hits: one
 * sanctionsReason per listed address, or brokenReason when the list cannot be used. Hosts and other non-address values
 * are skipped.
 * @returns {{reasons: string[], sanctioned: {address: string, list: string, list_date: string}[]}}
 */
export function screenReasonsDetail(addresses, s = sanctions) {
  if (!s.enabled) return { reasons: [], sanctioned: [] };
  if (s.broken) return { reasons: [brokenReason(s)], sanctioned: [] };
  const hits = new Set();
  for (const a of new Set((addresses || []).map((x) => lc(String(x ?? '').trim())).filter((x) => ADDR.test(x)))) if (s.map.has(a)) hits.add(a);
  return { reasons: [...hits].map((a) => sanctionsReason(s.map.get(a))), sanctioned: hitList(hits, s) };
}
/** The reasons of screenReasonsDetail alone. */
export const screenReasons = (addresses, s = sanctions) => screenReasonsDetail(addresses, s).reasons;

/* ---------------- calldata ---------------- */
// known ERC-20 contracts (the curated token list and the pinned x402 USDC, every chain): approve(x, 0) on one of them
// is a plain revoke
const KNOWN_ERC20 = new Set([...Object.values(TOKENS).flatMap((t) => Object.values(t).map(([a]) => lc(a))), ...Object.values(X402_USDC).map((u) => lc(u.address))]);
/** True for a curated ERC-20 token contract (any chain). */
export const knownErc20 = (address) => KNOWN_ERC20.has(lc(address));

const SEL = { approve: '095ea7b3', approvalForAll: 'a22cb465', permit2Approve: '87517c45', lockdown: 'cc53287f', decrease: 'a457c2d7', execute: 'b61d27f6' };
const ZERO_WORD = '0'.repeat(64);
const addrWord = (w) => (/^0{24}[0-9a-f]{40}$/.test(w) ? '0x' + w.slice(24) : null);
/**
 * The revoke a call's calldata has the shape of, or null: approve(spender, 0), setApprovalForAll(operator, false),
 * Permit2 approve(token, spender, 0, 0), Permit2 lockdown([(token, spender)…]), decreaseAllowance(spender, n), or one of
 * those wrapped once in a smart wallet's execute(target, 0, data). Exactly the static arguments, clean address words.
 * @returns {{kind: string, token: string|null, spenders: string[], pairs?: object[], permit2?: string, wrapper?: string}|null}
 */
export function revokeShape(to, data, depth = 0) {
  const d = lc(data).replace(/^0x/, '');
  if (!/^[0-9a-f]*$/.test(d) || d.length % 2 || d.length < 8) return null;
  const sel = d.slice(0, 8), args = d.slice(8);
  const w = (i) => args.slice(i * 64, i * 64 + 64);
  const target = lc(to);
  if (sel === SEL.approve && args.length === 128) { const sp = addrWord(w(0)); return sp && w(1) === ZERO_WORD ? { kind: 'approve0', token: target, spenders: [sp] } : null; }
  if (sel === SEL.approvalForAll && args.length === 128) { const op = addrWord(w(0)); return op && w(1) === ZERO_WORD ? { kind: 'approvalForAll', token: target, spenders: [op] } : null; }
  if (sel === SEL.permit2Approve && args.length === 256) { const tok = addrWord(w(0)), sp = addrWord(w(1)); return tok && sp && w(2) === ZERO_WORD && w(3) === ZERO_WORD ? { kind: 'permit2', token: tok, permit2: target, spenders: [sp] } : null; }
  if (sel === SEL.decrease && args.length === 128) { const sp = addrWord(w(0)); return sp ? { kind: 'decrease', token: target, spenders: [sp] } : null; }
  if (sel === SEL.lockdown) {
    if (w(0) !== '0'.repeat(62) + '20') return null;
    const n = parseInt(w(1), 16);
    if (!Number.isSafeInteger(n) || n < 1 || n > 64 || args.length !== (2 + 2 * n) * 64) return null;
    const pairs = [];
    for (let i = 0; i < n; i++) { const tok = addrWord(w(2 + 2 * i)), sp = addrWord(w(3 + 2 * i)); if (!tok || !sp) return null; pairs.push({ token: tok, spender: sp }); }
    return { kind: 'lockdown', token: null, permit2: target, pairs, spenders: [...new Set(pairs.map((p) => p.spender))] };
  }
  if (sel === SEL.execute && depth === 0) {
    const inner = addrWord(w(0));
    if (!inner || w(1) !== ZERO_WORD || w(2) !== '0'.repeat(62) + '60') return null;
    const len = parseInt(w(3), 16);
    if (!Number.isSafeInteger(len) || len < 4) return null;
    const padded = Math.ceil((len * 2) / 64) * 64;
    if (args.length !== 4 * 64 + padded) return null;
    const shape = revokeShape(inner, '0x' + args.slice(4 * 64, 4 * 64 + len * 2), 1);
    return shape && shape.kind !== 'approvalForAll' ? { ...shape, wrapper: target } : null;
  }
  return null;
}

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
  const shape = revokeShape(to ?? '0x' + '0'.repeat(40), data);
  if (!shape || shape.wrapper) return false;
  if (shape.kind === 'approvalForAll') return true;
  return shape.kind === 'approve0' && to != null && Boolean(erc20(to));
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
 * names. A listed address named only as the spender of a revoke-shaped call (revokeShape) is let through when the
 * call is a plain revoke (isRevoke) or the simulation confirmed it (confirmRevoke); otherwise it is a hit that the
 * executor may still clear from the simulated logs (`deferrable`, execute.js). `extra`: more addresses to screen
 * (the sender's counterparty, a typed-data payload); `erc20`: more known ERC-20 contracts.
 * @returns {{reason: string, sanctioned: object[], deferrable: boolean, deferred: object[]}|null}
 */
export function screenCallsDetail(calls = [], { extra = [], erc20 = null } = {}, s = sanctions) {
  if (!s.enabled) return null;
  if (s.broken) return { reason: brokenReason(s), sanctioned: [], deferrable: false, deferred: [] };
  const isErc20 = (a) => knownErc20(a) || Boolean(erc20 && erc20(a));
  const hard = new Set(), deferred = [];
  for (const c of calls || []) {
    const to = lc(c?.to ?? '');
    if (ADDR.test(to) && s.map.has(to)) hard.add(to);
    const named = namedIn(c?.data ?? '', s);
    if (!named.size) continue;
    const shape = revokeShape(to, c?.data);
    const onlyAsSpender = shape && [...named].every((a) => shape.spenders.includes(a));
    if (onlyAsSpender && (isRevoke(c?.data, { to, erc20: isErc20 }) || isConfirmed(c))) continue;
    if (onlyAsSpender) { deferred.push({ to, data: lc(c?.data), shape, hits: [...named] }); continue; }
    for (const a of named) hard.add(a);
  }
  for (const x of extra) { const a = lc(String(x ?? '').trim()); if (ADDR.test(a) && s.map.has(a)) hard.add(a); }
  const hits = new Set([...hard, ...deferred.flatMap((d) => d.hits)]);
  if (!hits.size) return null;
  return { reason: [...hits].map((a) => sanctionsReason(s.map.get(a))).join('; '), sanctioned: hitList(hits, s), deferrable: hard.size === 0, deferred };
}
/** The reason of screenCallsDetail alone (null when nothing is listed). */
export const screenCalls = (calls = [], opts = {}, s = sanctions) => screenCallsDetail(calls, opts, s)?.reason ?? null;

/**
 * Whether the simulation confirmed every deferred revoke of a screenCallsDetail result: `revoked` (the simulation's
 * allowances_revoked, [{token, spender, via?}]) must take each listed spender's allowance on the call's token to zero,
 * and the simulation must have run with traced logs and not reverted. True: the calls may proceed (confirmRevoke them).
 */
export function revokesConfirmed(detail, sim) {
  if (!detail || !detail.deferrable || !detail.deferred.length) return false;
  if (!sim || sim.status !== 'success' || !sim.traced || !Array.isArray(sim.allowances_revoked)) return false;
  const revoked = sim.allowances_revoked.map((r) => ({ token: lc(r.token), spender: lc(r.spender), via: r.via ?? null }));
  return detail.deferred.every(({ shape, hits }) => hits.every((spender) => {
    const tokens = shape.kind === 'lockdown' ? shape.pairs.filter((p) => p.spender === spender).map((p) => p.token) : [shape.token];
    return tokens.length > 0 && tokens.every((token) => revoked.some((r) => r.spender === spender && r.token === token && (shape.permit2 ? r.via === 'permit2' : r.via == null)));
  }));
}

/* ---------------- typed data and messages ---------------- */
const MASK160 = (1n << 160n) - 1n;
function payloadHits(v, s, hits, depth = 0) {
  if (v == null || depth > 48) return;
  if (typeof v === 'string') {
    // a 0x address, or one without 0x, anywhere in the string, at any byte offset and either nibble alignment
    for (const m of lc(v).matchAll(/[0-9a-f]{40,}/g)) { for (const a of namedIn(m[0], s)) hits.add(a); for (const a of namedIn(m[0].slice(1), s)) hits.add(a); }
    if (/^\d{1,78}$/.test(v)) lowBits(BigInt(v), s, hits);
    return;
  }
  if (typeof v === 'bigint') { lowBits(v, s, hits); return; }
  if (typeof v === 'number') { if (Number.isSafeInteger(v) && v > 0) lowBits(BigInt(v), s, hits); return; }
  if (typeof v === 'object') for (const x of Array.isArray(v) ? v : Object.values(v)) payloadHits(x, s, hits, depth + 1);
}
// a uint field whose low 160 bits are a listed address (an address passed as a number)
function lowBits(n, s, hits) {
  if (n <= 0n) return;
  const a = '0x' + (n & MASK160).toString(16).padStart(40, '0');
  if (s.map.has(a)) hits.add(a);
}
/**
 * Listed addresses anywhere in a typed-data payload or message: any string that is or holds one (with or without 0x,
 * at any offset), and any uint field whose low 160 bits are one (decimal strings, numbers, bigints).
 * @returns {{reason: string, sanctioned: object[]}|null}
 */
export function screenPayloadDetail(payload, s = sanctions) {
  if (!s.enabled) return null;
  if (s.broken) return { reason: brokenReason(s), sanctioned: [] };
  const hits = new Set();
  try { payloadHits(payload, s, hits); } catch { payloadHits(String(payload), s, hits); }
  if (!hits.size) return null;
  return { reason: [...hits].map((a) => sanctionsReason(s.map.get(a))).join('; '), sanctioned: hitList(hits, s) };
}
/** The reason of screenPayloadDetail alone (null when nothing is listed). */
export const screenPayload = (payload, s = sanctions) => screenPayloadDetail(payload, s)?.reason ?? null;

/**
 * For doctor and `leeway-mcp sanctions status`: mode, each list with its date, count, age and whether it is stale
 * (older than STALE_DAYS); `stale` when any list is, and `staleLists` names them.
 */
export function sanctionsStatus(now = Date.now(), s = sanctions) {
  const t = new Date(now).getTime();
  const age = (d) => Math.floor((t - Date.parse(`${d}T00:00:00Z`)) / DAY_MS);
  const lists = s.lists.map(({ list, list_date, url, sha256, fetched_at, count, file, label }) => ({ list, list_date, url, sha256, fetched_at, count, file, label, ageDays: age(list_date), stale: age(list_date) > STALE_DAYS }));
  const newest = lists.reduce((m, l) => (!m || l.list_date > m ? l.list_date : m), null);
  const staleLists = lists.filter((l) => l.stale).map((l) => l.list);
  return { enabled: s.enabled, mode: s.mode, why: s.why, broken: s.broken, errors: s.errors, addresses: s.map.size, lists, newest, ageDays: newest ? age(newest) : null, stale: staleLists.length > 0, staleLists, staleDays: STALE_DAYS };
}
