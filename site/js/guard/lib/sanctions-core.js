// GENERATED from extension/lib/sanctions-core.js by `npm run sync-site`. Do not edit here.
// GENERATED from server/src/sanctions-core.js by extension/scripts/sync-core.mjs. Do not edit here.
// Recipient screening, the isomorphic core: how a list of sanctioned addresses is applied to calls (targets and
// calldata at every byte offset, so nested calls, batches, Safe and smart-account wrappers and packed paths are seen
// without decoding them), to typed data and messages (strings with or without 0x at any offset, the low 160 bits of
// uint fields, 48 levels deep), and which revoke shapes are let through. No imports and no Node APIs: the same file runs
// in the server (server/src/sanctions.js wraps it with the loaded list, the curated ERC-20 set and the simulation's
// confirmations) and in Leeway Guard (extension/lib/sanctions-core.js, copied by extension/scripts/sync-core.mjs).
//
// `s` is the loaded screening: { enabled, broken, errors, map: Map<address, {address, list, list_date, …}> }.

export const ADDR = /^0x[0-9a-f]{40}$/;
const lc = (s) => String(s ?? '').toLowerCase();

/**
 * Why a spend is refused for a listed address: names the list and its date (the text every channel and the agent see).
 * An entry of the bundled malicious-address list (`kind: 'malicious'`, server/src/malicious-addresses.json) reads like a
 * GoPlus malicious flag and names its source.
 */
export const sanctionsReason = (h) => (h.kind === 'malicious'
  ? `counterparty is flagged as malicious (${h.list}, ${h.list_date}): ${h.address} is on the bundled malicious-address list; deny: no approval, grant, session or mandate covers it`
  : `sanctioned address (${h.list}, list dated ${h.list_date}): ${h.address} is on the list; hard deny: no approval, grant, session or mandate covers it`);
/**
 * The text the malicious-address list's `sources_sha256` is the SHA-256 of: one JSON line per source with what a hit
 * shows or relies on (id, name, description, published, reports, url, license, license_text), sorted. Both sides hash
 * it (the server with node:crypto, Leeway Guard with lib/lists.js), so a renamed, re-described, re-dated or swapped
 * source fails the pin.
 */
export const sourcesCanonical = (sources) => (Array.isArray(sources) ? sources : [])
  .map((x) => JSON.stringify([x?.id ?? null, x?.name ?? null, x?.description ?? null, x?.published ?? null, x?.reports ?? null, x?.url ?? null, x?.license ?? null, x?.license_text ?? null]))
  .sort().join('\n');
/** Why everything is refused while the list cannot be used (the first error, up to 400 characters: a pin mismatch names a path and two hashes). */
export const brokenReason = (s) => `recipient screening is on but its list cannot be used (${(s.errors?.[0] ?? 'unknown error').slice(0, 400)}): every spend is refused until the list is fixed or refreshed (fail closed)`;
/** The structured record of the hits a refusal carries (ledger `sanctioned`, radar): [{address, list, list_date, kind?}]. */
export const hitList = (hits, s) => [...hits].map((a) => { const h = s.map.get(a); return { address: a, list: h.list, list_date: h.list_date, ...(h.kind === 'malicious' && { kind: 'malicious' }) }; });

/**
 * Policy reasons for a set of addresses (the counterparty and every party), with the structured hits: one
 * sanctionsReason per listed address, or brokenReason when the list cannot be used. Hosts and other non-address values
 * are skipped.
 * @returns {{reasons: string[], sanctioned: {address: string, list: string, list_date: string}[]}}
 */
export function screenReasonsDetail(addresses, s) {
  if (!s.enabled) return { reasons: [], sanctioned: [] };
  if (s.broken) return { reasons: [brokenReason(s)], sanctioned: [] };
  const hits = new Set();
  for (const a of new Set((addresses || []).map((x) => lc(String(x ?? '').trim())).filter((x) => ADDR.test(x)))) if (s.map.has(a)) hits.add(a);
  return { reasons: [...hits].map((a) => sanctionsReason(s.map.get(a))), sanctioned: hitList(hits, s) };
}

/* ---------------- calldata ---------------- */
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

/**
 * A plain revoke that is never screened: setApprovalForAll(operator, false), or approve(spender, 0) on a known ERC-20
 * (`erc20(to)`). approve(spender, 0) on any other contract is not: on an ERC-721 it grants token id 0 (the simulation
 * decides, see screenCallsDetail).
 */
export function isRevoke(data, { to = null, erc20 = () => false } = {}) {
  const shape = revokeShape(to ?? '0x' + '0'.repeat(40), data);
  if (!shape || shape.wrapper) return false;
  if (shape.kind === 'approvalForAll') return true;
  return shape.kind === 'approve0' && to != null && Boolean(erc20(to));
}

/** Listed addresses a hex blob names anywhere, at any byte offset (ABI words, packed paths, nested calldata). */
export function namedIn(hex, s) {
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
 * call is a plain revoke (isRevoke) or `isConfirmed(call)` (the simulation confirmed it); otherwise it is a hit that the
 * caller may still clear from the simulated logs (`deferrable`, revokesConfirmed). `extra`: more addresses to screen
 * (the sender's counterparty, a typed-data payload); `erc20`: the known ERC-20 contracts.
 * @returns {{reason: string, sanctioned: object[], deferrable: boolean, deferred: object[]}|null}
 */
export function screenCallsDetail(calls = [], { extra = [], erc20 = () => false, isConfirmed = () => false } = {}, s) {
  if (!s.enabled) return null;
  if (s.broken) return { reason: brokenReason(s), sanctioned: [], deferrable: false, deferred: [] };
  const hard = new Set(), deferred = [];
  for (const c of calls || []) {
    const to = lc(c?.to ?? '');
    if (ADDR.test(to) && s.map.has(to)) hard.add(to);
    const named = namedIn(c?.data ?? '', s);
    if (!named.size) continue;
    const shape = revokeShape(to, c?.data);
    const onlyAsSpender = shape && [...named].every((a) => shape.spenders.includes(a));
    if (onlyAsSpender && (isRevoke(c?.data, { to, erc20 }) || isConfirmed(c))) continue;
    if (onlyAsSpender) { deferred.push({ to, data: lc(c?.data), shape, hits: [...named] }); continue; }
    for (const a of named) hard.add(a);
  }
  for (const x of extra) { const a = lc(String(x ?? '').trim()); if (ADDR.test(a) && s.map.has(a)) hard.add(a); }
  const hits = new Set([...hard, ...deferred.flatMap((d) => d.hits)]);
  if (!hits.size) return null;
  return { reason: [...hits].map((a) => sanctionsReason(s.map.get(a))).join('; '), sanctioned: hitList(hits, s), deferrable: hard.size === 0, deferred };
}

/**
 * Whether the simulation confirmed every deferred revoke of a screenCallsDetail result: `revoked` (the simulation's
 * allowances_revoked, [{token, spender, via?, permit2?}]) must take each listed spender's allowance on the call's token to
 * zero (a Permit2 event counts only when the contract the call went to emitted it),
 * and the simulation must have run with traced logs and not reverted. True: the calls may proceed.
 */
export function revokesConfirmed(detail, sim) {
  if (!detail || !detail.deferrable || !detail.deferred.length) return false;
  if (!sim || sim.status !== 'success' || !sim.traced || !Array.isArray(sim.allowances_revoked)) return false;
  const revoked = sim.allowances_revoked.map((r) => ({ token: lc(r.token), spender: lc(r.spender), via: r.via ?? null, permit2: r.permit2 == null ? null : lc(r.permit2) }));
  return detail.deferred.every(({ shape, hits }) => hits.every((spender) => {
    const tokens = shape.kind === 'lockdown' ? shape.pairs.filter((p) => p.spender === spender).map((p) => p.token) : [shape.token];
    return tokens.length > 0 && tokens.every((token) => revoked.some((r) => r.spender === spender && r.token === token && (shape.permit2 ? r.via === 'permit2' && (r.permit2 == null || r.permit2 === shape.permit2) : r.via == null)));
  }));
}

/* ---------------- typed data and messages ---------------- */
const MASK160 = (1n << 160n) - 1n;
function payloadHits(v, s, hits, depth = 0) {
  if (v == null || depth > 48) return;
  if (typeof v === 'string') {
    // a 0x address, or one without 0x, anywhere in the string, at any byte offset and either nibble alignment
    for (const m of lc(v).matchAll(/[0-9a-f]{40,}/g)) { for (const a of namedIn(m[0], s)) hits.add(a); for (const a of namedIn(m[0].slice(1), s)) hits.add(a); }
    // a uint written as a number: decimal, or hex of any length (a wallet accepts "0x…" for uint fields, and an address
    // whose first nibbles are 0 is shorter than 40 hex characters then)
    if (/^\d{1,78}$/.test(v) || /^0[xX][0-9a-fA-F]{1,64}$/.test(v)) lowBits(BigInt(v), s, hits);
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
 * at any offset), and any uint field whose low 160 bits are one (decimal or 0x hex strings of any length, numbers, bigints).
 * @returns {{reason: string, sanctioned: object[]}|null}
 */
export function screenPayloadDetail(payload, s) {
  if (!s.enabled) return null;
  if (s.broken) return { reason: brokenReason(s), sanctioned: [] };
  const hits = new Set();
  try { payloadHits(payload, s, hits); } catch { payloadHits(String(payload), s, hits); }
  if (!hits.size) return null;
  return { reason: [...hits].map((a) => sanctionsReason(s.map.get(a))).join('; '), sanctioned: hitList(hits, s) };
}
