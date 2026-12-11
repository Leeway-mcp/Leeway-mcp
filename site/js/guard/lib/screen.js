// GENERATED from extension/lib/screen.js by `npm run sync-site`. Do not edit here.
// Recipient screening in Leeway Guard: a thin wrapper around the server's screening core (lib/sanctions-core.js, copied
// from server/src/sanctions-core.js by scripts/sync-core.mjs) over the server's bundled OFAC SDN list and its curated
// ERC-20 set (lib/sanctions-list.js). The decisions are the server's: calldata is scanned at every byte offset (so a
// listed address inside a multicall, a smart-account execute, a Safe execTransaction, a MultiSend or a packed swap path
// is seen without decoding the wrapper), typed data and messages are scanned as strings with or without 0x at any
// offset and as the low 160 bits of numbers, 48 levels deep, and the only revokes let through are
// setApprovalForAll(x, false) and approve(x, 0) on a known ERC-20 (elsewhere the spender is screened until the
// simulation shows the allowance at zero). A hit is "Do not sign" whatever the simulation says; a stale list is an
// information line. Pure: no browser APIs, no network. Parity with the server: test/parity.test.mjs.
import { screenCallsDetail, screenPayloadDetail, screenReasonsDetail, revokesConfirmed, sanctionsReason, ADDR } from './sanctions-core.js';
import { SANCTIONS, KNOWN_ERC20 } from './sanctions-list.js';

export const STALE_DAYS = 30; // same as the server's doctor warning
const lc = (s) => String(s ?? '').toLowerCase();
const short = (a) => `${a.slice(0, 6)}…${a.slice(-4)}`;

/** The loaded screening in the shape the core expects (server: sanctions.js loadSanctions). */
export const LIST = { enabled: true, broken: false, errors: [], map: new Map((SANCTIONS.addresses || []).map((a) => [lc(a), { address: lc(a), list: SANCTIONS.list, list_date: SANCTIONS.list_date }])) };
const ERC20 = new Set(KNOWN_ERC20.map(lc));
/** True for one of the server's curated ERC-20 contracts (any chain). */
export const knownErc20 = (address) => ERC20.has(lc(address));

/** The list's identity and age: { list, list_date, count, ageDays, stale }. */
export function listStatus(list = SANCTIONS, now = Date.now()) {
  const t = Date.parse(`${list.list_date}T00:00:00Z`);
  const ageDays = Number.isFinite(t) ? Math.max(0, Math.floor((now - t) / 86_400_000)) : null;
  return { list: list.list, list_date: list.list_date, count: list.count ?? (list.addresses || []).length, ageDays, stale: ageDays == null || ageDays > STALE_DAYS };
}

/** True when `address` is on the list (case-insensitive). */
export const isSanctioned = (address) => { const a = lc(address); return ADDR.test(a) && LIST.map.has(a); };

/** The listed addresses among `addresses`, deduplicated: [{ address, list, list_date }]. */
export const screenAddresses = (addresses) => screenReasonsDetail(addresses, LIST).sanctioned;

/**
 * Screens calls ({to, data | input}) as the server screens them before signing: the core's result
 * { reason, sanctioned: [{address, list, list_date}], deferrable, deferred } or null. `deferrable`: every hit is the
 * spender of a revoke-shaped call on a contract that is not a known ERC-20; the simulation can still clear it
 * (revokesConfirmed) when it shows the allowance at zero.
 */
export const screenCalls = (calls) => screenCallsDetail((calls || []).map((c) => ({ to: c?.to, data: c?.data || c?.input || '0x' })), { erc20: knownErc20 }, LIST);
/** Screens a typed-data payload or a message (any JSON value or string) as the server's Firewall does. */
export const screenPayload = (payload) => screenPayloadDetail(payload, LIST);
export { revokesConfirmed, sanctionsReason };

/**
 * The policy the simulation core consults (ctx.evaluate): humans decide in the overlay, so it never parks, but it
 * screens what the simulation traced (`screen`: every from and to of every traced transfer and every granting spender,
 * else the parties) and the recipient, as the server's policy does. A hit is a deny with the server's reasons.
 */
export function policyEvaluate({ recipient = '', merchant = '', screen = null, parties = [] } = {}) {
  const who = lc(merchant || recipient);
  const hits = screenAddresses([who, ...(Array.isArray(screen) ? screen : parties || [])]);
  if (hits.length) return { decision: 'deny', reasons: hits.map(sanctionsReason), remainingTodayUsd: null, sanctioned: hits };
  return { decision: 'allow', reasons: ['you decide'], remainingTodayUsd: null };
}

export const sanctionsMessage = (hit, status) => `Sanctioned address: ${short(hit.address)} is on the ${status.list} list (dated ${status.list_date}). Sending to it, approving it or signing for it is a hard no, whatever the simulation shows.`;
export const staleMessage = (status) => `Guard's sanctions list (${status.list}, dated ${status.list_date}) is ${status.ageDays} days old: update Leeway Guard to screen against the current list.`;

/**
 * Folds screening into an analysis result: any hit → DO_NOT_SIGN with a high warning first and a summary; a stale list →
 * an information line (the verdict is unchanged). Returns the result itself when there is nothing to say.
 */
export function withScreening(result, hits, status = listStatus()) {
  if (!hits?.length && !status.stale) return result;
  const warnings = [...(result.warnings || [])];
  let verdict = result.verdict, summary = result.summary;
  if (hits?.length) {
    warnings.unshift(...hits.map((h) => ({ severity: 'high', message: sanctionsMessage(h, status) })));
    verdict = 'DO_NOT_SIGN';
    summary = `This request names a sanctioned address (${status.list}). Do not sign.`;
  }
  if (status.stale) warnings.push({ severity: 'info', message: staleMessage(status) });
  return { ...result, verdict, warnings, ...(summary && { summary }), ...(hits?.length && { sanctioned: hits.map((h) => h.address) }) };
}
