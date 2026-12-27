// GENERATED from extension/lib/screen.js by `npm run sync-site`. Do not edit here.
// Recipient screening in Leeway Guard: a thin wrapper around the server's screening core (lib/sanctions-core.js, copied
// from server/src/sanctions-core.js by scripts/sync-core.mjs) over the server's two bundled lists, the OFAC SDN list and
// its curated ERC-20 set (lib/sanctions-list.js) and the malicious-address list (lib/malicious-list.js: addresses the
// FBI IC3 and the MyEtherWallet darklist name for stolen funds or scams), each checked on load (lib/lists.js). The decisions are the server's: calldata is scanned at every byte offset (so a
// listed address inside a multicall, a smart-account execute, a Safe execTransaction, a MultiSend or a packed swap path
// is seen without decoding the wrapper), typed data and messages are scanned as strings with or without 0x at any
// offset and as the low 160 bits of numbers, 48 levels deep, and the only revokes let through are
// setApprovalForAll(x, false) and approve(x, 0) on a known ERC-20 (elsewhere the spender is screened until the
// simulation shows the allowance at zero). A hit on either list is "Do not sign" whatever the simulation says, and the
// card names the list (and for the malicious list its source and date, so the user can judge it); an address on both
// lists reads as sanctioned, as on the server. A stale OFAC list is an information line. A list that fails its check on
// load is not used, and every card stays at "Review carefully" or worse with a line saying so (fail closed). Pure: no
// browser APIs, no network. Parity with the server: test/parity.test.mjs. Tests: test/screening.test.mjs, lists.test.mjs.
import { screenCallsDetail, screenPayloadDetail, screenReasonsDetail, revokesConfirmed, sanctionsReason, ADDR } from './sanctions-core.js';
import { SANCTIONS, SANCTIONS_PIN, KNOWN_ERC20 } from './sanctions-list.js';
import { MALICIOUS, MALICIOUS_PIN } from './malicious-list.js';
import { buildScreening } from './lists.js';

export const STALE_DAYS = 30; // same as the server's doctor warning
const lc = (s) => String(s ?? '').toLowerCase();
const short = (a) => `${a.slice(0, 6)}…${a.slice(-4)}`;

const loaded = buildScreening({ sanctions: SANCTIONS, sanctionsPin: SANCTIONS_PIN, malicious: MALICIOUS, pin: MALICIOUS_PIN });
/** The loaded screening in the shape the core expects (server: sanctions.js loadSanctions): both lists, OFAC first. */
export const LIST = loaded.list;
/** Each bundled list's load check: { sanctions: {ok, errors}, malicious: {ok, errors} } (lib/lists.js). */
export const INTEGRITY = loaded.integrity;
const ERC20 = new Set(KNOWN_ERC20.map(lc));
/** True for one of the server's curated ERC-20 contracts (any chain). */
export const knownErc20 = (address) => ERC20.has(lc(address));

/**
 * The OFAC list's identity and age, { list, list_date, count, ageDays, stale } (the popup's sanctions line), plus
 * `lists`: both bundled lists for display, each { id, kind, list, list_date, count, stale, ok, error? } (the OFAC entry
 * also has ageDays; the malicious entry has its sources [{ id, name, published, count, url }]), and `broken`: a list
 * failed its load check (every card is then at least "Review carefully"). The malicious list is a snapshot of sources
 * that do not refresh on a schedule: like on the server it is never "stale".
 */
export function listStatus(list = SANCTIONS, now = Date.now(), integrity = INTEGRITY) {
  const t = Date.parse(`${list.list_date}T00:00:00Z`);
  const ageDays = Number.isFinite(t) ? Math.max(0, Math.floor((now - t) / 86_400_000)) : null;
  const ofac = { list: list.list, list_date: list.list_date, count: list.count ?? (list.addresses || []).length, ageDays, stale: ageDays == null || ageDays > STALE_DAYS };
  const ok = (k) => integrity?.[k]?.ok !== false;
  const err = (k) => (ok(k) ? {} : { error: String(integrity[k].errors?.[0] ?? 'failed its check') });
  const lists = [
    { id: 'ofac-sdn', kind: 'sanctions', ...ofac, ok: ok('sanctions'), ...err('sanctions') },
    { id: 'malicious', kind: 'malicious', list: MALICIOUS.list, list_date: MALICIOUS.list_date, count: MALICIOUS.count, stale: false, ok: ok('malicious'), ...err('malicious'),
      sources: (MALICIOUS.sources || []).map(({ id, name, published, count, url }) => ({ id, name, published, count, url })) },
  ];
  return { ...ofac, lists, broken: lists.some((l) => !l.ok) };
}

/** The bundled-list entry for `address` ({ address, list, list_date, kind? }; kind 'malicious' for the malicious list), or null. */
export const listedEntry = (address) => { const a = lc(address); return (ADDR.test(a) && LIST.map.get(a)) || null; };
/** 'sanctions' or 'malicious' when `address` is on a bundled list (an address on both reads 'sanctions'), else null. */
export const listedKind = (address) => { const e = listedEntry(address); return e ? (e.kind === 'malicious' ? 'malicious' : 'sanctions') : null; };
/** True when `address` is on the OFAC list (case-insensitive). */
export const isSanctioned = (address) => listedKind(address) === 'sanctions';
/** True when `address` is on either bundled list (the OFAC list or the malicious-address list). */
export const isListed = (address) => listedKind(address) != null;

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

/**
 * How a card names a malicious-list source: its name and date ("FBI IC3 PSA I-022625-PSA, 2025-02-26"), or, for a
 * source whose reports span years, those years and the date the list last changed ("MyEtherWallet darklist, reports from
 * 2017–2020, list last updated 2020-11-17"), so the list's date is never read as the date of the flag. A hit from the
 * core carries no years: they come from the loaded entry.
 */
export function sourceLabel(hit) {
  const e = { ...(LIST.map.get(lc(hit?.address)) || {}), ...hit };
  const reports = e.reports ?? LIST.map.get(lc(hit?.address))?.reports;
  return reports ? `${e.list}, reports from ${reports}, list last updated ${e.list_date}` : `${e.list}, ${e.list_date}`;
}
const isSelf = (hit, self) => Boolean(self) && lc(hit?.address) === lc(self);
/**
 * The card line for a hit: a sanctions line, or for the malicious list a line that names the source and its date.
 * `self`: the account the request is for; when the hit is that account, the line says so (the verdict is the same).
 */
export const sanctionsMessage = (hit, status, self = null) => (hit?.kind === 'malicious'
  ? maliciousMessage(hit, self)
  : isSelf(hit, self)
    ? `Your account ${short(hit.address)} is on the ${status.list} list (dated ${status.list_date}). Guard keeps every request that names it at Do not sign, whatever the simulation shows.`
    : `Sanctioned address: ${short(hit.address)} is on the ${status.list} list (dated ${status.list_date}). Sending to it, approving it or signing for it is a hard no, whatever the simulation shows.`);
export const maliciousMessage = (hit, self = null) => (isSelf(hit, self)
  ? `Your account ${short(hit.address)} is flagged as malicious (${sourceLabel(hit)}): it is on Guard's bundled list of addresses that public sources name for stolen funds or scams, so Guard keeps every request that names it at Do not sign. If you think the flag is wrong, check the source.`
  : `Flagged as malicious (${sourceLabel(hit)}): ${short(hit.address)} is on Guard's bundled list of addresses that public sources name for stolen funds or scams. Do not send to it, approve it or sign for it, whatever the simulation shows. If you think the flag is wrong, check the source.`);
/** The card line when a bundled list failed its load check (it was not used). */
export const brokenListMessage = (l) => `Guard's ${l.kind === 'malicious' ? 'malicious-address list' : `${l.list} sanctions list`} failed its integrity check on load (${l.error}), so it was not used: Guard cannot tell whether this request names an address on it. Reinstall Leeway Guard.`;
export const staleMessage = (status) => `Guard's sanctions list (${status.list}, dated ${status.list_date}) is ${status.ageDays} days old: update Leeway Guard to screen against the current list.`;

const RANK = { SAFE_TO_SIGN: 0, UNSUPPORTED: 0, REVIEW: 1, ERROR: 1, WILL_REVERT: 2, DO_NOT_SIGN: 3 };

/**
 * Folds screening into an analysis result: any hit → DO_NOT_SIGN with a high warning first (sanctions hits before
 * malicious ones) and a summary (a sanctions hit names the OFAC list; otherwise the malicious source and its date); a
 * stale OFAC list → an information line (the verdict is unchanged); a list that failed its load check → at least
 * REVIEW with a high line saying so. `sanctioned` lists the OFAC hits and `malicious` the malicious-list hits.
 * `self`: the account the request is for (a hit on it is worded as "your account"). Returns the result itself when
 * there is nothing to say.
 */
export function withScreening(result, hits, status = listStatus(), self = null) {
  const broken = (status.lists || []).filter((l) => l.ok === false);
  if (!hits?.length && !status.stale && !broken.length) return result;
  const warnings = [...(result.warnings || [])];
  let verdict = result.verdict, summary = result.summary;
  const ofac = (hits || []).filter((h) => h?.kind !== 'malicious'), flagged = (hits || []).filter((h) => h?.kind === 'malicious');
  if (hits?.length) {
    warnings.unshift(...[...ofac, ...flagged].map((h) => ({ severity: 'high', message: sanctionsMessage(h, status, self) })));
    verdict = 'DO_NOT_SIGN';
    // the summary names a hit on someone else first (OFAC before malicious), else the user's own account
    const otherOfac = ofac.find((h) => !isSelf(h, self)), otherFlagged = flagged.find((h) => !isSelf(h, self));
    summary = otherOfac ? `This request names a sanctioned address (${status.list}). Do not sign.`
      : otherFlagged ? `This request names an address flagged as malicious (${sourceLabel(otherFlagged)}). Do not sign.`
        : `Your account is on ${ofac.length ? `the ${status.list} list` : `a list of addresses flagged as malicious (${sourceLabel(flagged[0])})`}. Do not sign.`;
  }
  if (broken.length) {
    warnings.splice(hits?.length ?? 0, 0, ...broken.map((l) => ({ severity: 'high', message: brokenListMessage(l) }))); // after the hit lines
    if (!(RANK[verdict] >= RANK.REVIEW)) { verdict = 'REVIEW'; summary = 'A screening list Guard ships failed its integrity check, so this request was not fully screened. Review carefully.'; }
  }
  if (status.stale) warnings.push({ severity: 'info', message: staleMessage(status) });
  // a failed simulation raised to Review or Do not sign is still a card without a simulation
  return { ...result, verdict, warnings, ...(summary && { summary }), ...(result.verdict === 'ERROR' && verdict !== 'ERROR' && { simulated: false }), ...(ofac.length && { sanctioned: ofac.map((h) => h.address) }), ...(flagged.length && { malicious: flagged.map((h) => h.address) }) };
}
