// Recipient screening in Leeway Guard: the same bundled OFAC SDN address list as the Leeway MCP server
// (lib/sanctions-list.js, generated from server/src/sanctions-ofac-sdn.json by scripts/sync-core.mjs), applied to what a
// request would send to, approve or sign for. A hit is "Do not sign" whatever the simulation says; a stale list is an
// information line, so the user knows the check is weaker than it could be. Pure: no browser APIs, no network.
import { SANCTIONS } from './sanctions-list.js';

export const STALE_DAYS = 30; // same as the server's doctor warning
const ADDR = /^0x[0-9a-f]{40}$/;
const ZERO = /^0x0{40}$/;
const lc = (s) => String(s ?? '').toLowerCase();
const short = (a) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const sets = new WeakMap();
const setOf = (list) => { let s = sets.get(list); if (!s) { s = new Set((list.addresses || []).map(lc)); sets.set(list, s); } return s; };

/** The list's identity and age: { list, list_date, count, ageDays, stale }. */
export function listStatus(list = SANCTIONS, now = Date.now()) {
  const t = Date.parse(`${list.list_date}T00:00:00Z`);
  const ageDays = Number.isFinite(t) ? Math.max(0, Math.floor((now - t) / 86_400_000)) : null;
  return { list: list.list, list_date: list.list_date, count: list.count ?? (list.addresses || []).length, ageDays, stale: ageDays == null || ageDays > STALE_DAYS };
}

/** True when `address` is on the list (case-insensitive). */
export const isSanctioned = (address, list = SANCTIONS) => { const a = lc(address); return ADDR.test(a) && setOf(list).has(a); };

/**
 * The addresses one call names, for screening: its target (`to`) and every 32-byte word of its calldata that holds an
 * address (12 zero bytes, then 20 non-zero bytes), so a recipient, spender or operator inside any method is seen, as
 * the server's firewall does. Revokes are the exception the server makes too: `approve(x, 0)` and
 * `setApprovalForAll(x, false)` take rights away and move nothing, so only the contract itself is screened.
 */
export function addressesOf(tx = {}) {
  const out = new Set();
  const to = lc(tx.to);
  if (ADDR.test(to) && !ZERO.test(to)) out.add(to);
  const data = lc(tx.data || tx.input || '0x');
  if (!/^0x[0-9a-f]*$/.test(data) || data.length < 10) return [...out];
  const selector = data.slice(0, 10);
  const word = (i) => data.slice(10 + 64 * i, 10 + 64 * (i + 1));
  const revoke = (selector === '0x095ea7b3' && data.length >= 138 && /^0*$/.test(word(1))) || (selector === '0xa22cb465' && data.length >= 138 && /^0*$/.test(word(1)));
  if (revoke) return [...out];
  for (let i = 0; 10 + 64 * (i + 1) <= data.length; i++) {
    const w = word(i);
    if (/^0{24}[0-9a-f]{40}$/.test(w) && !/^0{64}$/.test(w)) out.add(`0x${w.slice(24)}`);
  }
  return [...out];
}

/** The listed addresses among `addresses`, deduplicated: [{ address }]. */
export function screenAddresses(addresses, list = SANCTIONS) {
  const hits = new Set();
  for (const a of addresses || []) { const x = lc(a); if (isSanctioned(x, list)) hits.add(x); }
  return [...hits].map((address) => ({ address }));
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
