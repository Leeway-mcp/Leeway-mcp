// Wallet Watch rules: strict log decoding and the pure parts of every alert rule. Network lookups (prices, spender
// reputation, token metadata) are done by the engine and passed in, so everything here is testable offline.
import { checkRecipient } from '../../../../extension/lib/poison.js';
import { PERMIT2, TOPIC } from './topics.mjs';

const lc = (s) => String(s ?? '').toLowerCase();
const ZERO = '0x0000000000000000000000000000000000000000';
export const MAX_UINT256 = 2n ** 256n - 1n;
export const MAX_UINT160 = 2n ** 160n - 1n;

/* ---------- decoding ---------- */

// An indexed address must have 12 zero bytes on the left; anything else is malformed and ignored.
function topicAddress(t) {
  const h = lc(t);
  if (!/^0x[0-9a-f]{64}$/.test(h) || !/^0{24}$/.test(h.slice(2, 26))) return null;
  return '0x' + h.slice(26);
}
function dataWords(data) {
  const h = lc(data ?? '0x').replace(/^0x/, '');
  if (!/^[0-9a-f]*$/.test(h) || h.length % 64) return null;
  return h ? h.match(/.{64}/g).map((w) => BigInt('0x' + w)) : [];
}
const num = (v) => { try { return Number(BigInt(v)); } catch { return NaN; } };

/**
 * One raw log -> a typed event, or null when it does not match an expected shape exactly.
 *   erc20_transfer {from,to,value}   nft_transfer {from,to,tokenId}
 *   erc20_approval {owner,spender,value}   nft_approval {owner,spender,tokenId}   approval_for_all {owner,spender,approved}
 *   permit2_approval / permit2_permit {owner,token,spender,amount,expiration}  (only from the Permit2 contract)
 */
export function decodeLog(l) {
  if (!l || !Array.isArray(l.topics)) return null;
  const topics = l.topics.map(lc);
  const w = dataWords(l.data);
  const txHash = lc(l.transactionHash);
  if (!w || !/^0x[0-9a-f]{64}$/.test(txHash) || !/^0x[0-9a-f]{40}$/.test(lc(l.address))) return null;
  const base = { contract: lc(l.address), txHash, logIndex: num(l.logIndex), block: num(l.blockNumber) };
  if (!Number.isInteger(base.logIndex) || !Number.isInteger(base.block)) return null;
  const t0 = topics[0];
  if (t0 === TOPIC.TRANSFER || t0 === TOPIC.APPROVAL) {
    const a = topicAddress(topics[1]), b = topicAddress(topics[2]);
    if (!a || !b) return null;
    const erc20 = topics.length === 3 && w.length === 1;
    const nft = topics.length === 4 && w.length === 0;
    if (!erc20 && !nft) return null;
    if (t0 === TOPIC.TRANSFER) return erc20 ? { ...base, type: 'erc20_transfer', from: a, to: b, value: w[0] } : { ...base, type: 'nft_transfer', from: a, to: b, tokenId: BigInt(topics[3]) };
    return erc20 ? { ...base, type: 'erc20_approval', owner: a, spender: b, value: w[0] } : { ...base, type: 'nft_approval', owner: a, spender: b, tokenId: BigInt(topics[3]) };
  }
  if (t0 === TOPIC.APPROVAL_FOR_ALL) {
    const a = topicAddress(topics[1]), b = topicAddress(topics[2]);
    if (!a || !b || topics.length !== 3 || w.length !== 1 || w[0] > 1n) return null;
    return { ...base, type: 'approval_for_all', owner: a, spender: b, approved: w[0] === 1n };
  }
  if (t0 === TOPIC.PERMIT2_APPROVAL || t0 === TOPIC.PERMIT2_PERMIT) {
    // anyone can emit an event with these topics; only Permit2's own logs are real Permit2 allowances
    if (base.contract !== PERMIT2 || topics.length !== 4) return null;
    const owner = topicAddress(topics[1]), token = topicAddress(topics[2]), spender = topicAddress(topics[3]);
    const words = t0 === TOPIC.PERMIT2_APPROVAL ? 2 : 3;
    if (!owner || !token || !spender || w.length !== words || w[0] > MAX_UINT160 || w[1] >= 2n ** 48n) return null;
    return { ...base, type: t0 === TOPIC.PERMIT2_APPROVAL ? 'permit2_approval' : 'permit2_permit', owner, token, spender, amount: w[0], expiration: Number(w[1]) };
  }
  return null;
}

/* ---------- (a) approvals ---------- */

/** Unlimited: the ERC-20 "infinite" values (>= 2^255) or Permit2's type(uint160).max range (>= 2^159). */
export function isUnlimited(amount, permit2 = false) {
  if (amount === null || amount === undefined) return false;
  return permit2 ? amount >= 2n ** 159n : amount >= 2n ** 255n;
}

/**
 * Huge: not "unlimited" but large enough to take everything: at least the token's total supply, at least $1,000,000
 * when the token is priced, or above 2^128 base units.
 */
export function isHuge(amount, { totalSupply = null, usd = null } = {}) {
  if (amount === null || amount === undefined || amount === 0n) return false;
  if (amount >= 2n ** 128n) return true;
  if (totalSupply !== null && totalSupply > 0n && amount >= totalSupply) return true;
  return usd !== null && usd >= 1_000_000;
}

/**
 * New approvals granted by watched addresses. Revokes (amount 0, operator removed, NFT approval cleared) are not
 * alerts. A bounded, not huge ERC-20 Approval immediately followed (next log) by a Transfer of the same token from the
 * owner MAY be the allowance being spent (OpenZeppelin 4.x transferFrom re-emits Approval with the remainder): it is
 * returned with spendOf = the transfer's value, and the engine skips it only when allowance(owner, spender) one block
 * earlier was at least approval + transfer (one eth_call, only in this case). A permit() followed by a 1-wei
 * transferFrom (USDC never re-emits Approval) fails that check and is alerted. Unlimited and huge approvals are never
 * skipped.
 */
export function findApprovals(events, watched) {
  const transfers = new Map(events.filter((e) => e.type === 'erc20_transfer').map((e) => [`${e.txHash}:${e.logIndex}:${e.contract}:${e.from}`, e]));
  const out = [];
  for (const e of events) {
    if (!watched.has(e.owner)) continue;
    if (e.type === 'erc20_approval') {
      if (e.value === 0n || e.spender === ZERO) continue;
      const next = transfers.get(`${e.txHash}:${e.logIndex + 1}:${e.contract}:${e.owner}`);
      const spendOf = next && !isUnlimited(e.value) && !isHuge(e.value) ? next.value : null;
      out.push({ ...e, approvalType: 'erc20', token: e.contract, amount: e.value, spendOf });
    } else if (e.type === 'nft_approval') {
      if (e.spender === ZERO) continue;
      out.push({ ...e, approvalType: 'nft', token: e.contract, amount: null });
    } else if (e.type === 'approval_for_all') {
      if (!e.approved || e.spender === ZERO) continue;
      out.push({ ...e, approvalType: 'all', token: e.contract, amount: null });
    } else if (e.type === 'permit2_approval' || e.type === 'permit2_permit') {
      if (e.amount === 0n || e.spender === ZERO) continue;
      out.push({ ...e, approvalType: e.type === 'permit2_permit' ? 'permit2_permit' : 'permit2' });
    }
  }
  return out;
}

/* ---------- (b) large outflows ---------- */

/** Outgoing ERC-20 transfers of watched addresses, grouped per (address, transaction). */
export function groupOutflows(events, watched) {
  const groups = new Map();
  for (const e of events) {
    if (e.type !== 'erc20_transfer' || !watched.has(e.from) || e.to === e.from || e.value === 0n) continue;
    const k = `${e.from}:${e.txHash}`;
    if (!groups.has(k)) groups.set(k, { address: e.from, txHash: e.txHash, logIndex: e.logIndex, block: e.block, transfers: [] });
    groups.get(k).transfers.push(e);
  }
  return [...groups.values()];
}

/** USD value of an amount of a curated token, or null when the token is not curated or has no price. */
export function usdOf(amount, decimals, price) {
  if (price === null || price === undefined || !Number.isFinite(price) || decimals === null || decimals === undefined) return null;
  const scale = 10n ** BigInt(decimals);
  const whole = Number(amount / scale) + Number(amount % scale) / Number(scale);
  return whole * price;
}

/* ---------- (c) address poisoning ---------- */

/**
 * Look-alike check for one transfer of a watched address, with Leeway Guard's rule (extension/lib/poison.js):
 * same first 4 and last 4 hex characters as a remembered counterparty (or one of the member's own wallets), but a
 * different address. Incoming: the sender imitates. Outgoing: the recipient imitates (a fake zero-value transfer
 * "from" the wallet, or a real send to the wrong address).
 * @returns {{direction, lookalike, genuine}|null}
 */
export function poisoningCheck(e, address, memoryList, ownAddresses = []) {
  if (e.type !== 'erc20_transfer' && e.type !== 'nft_transfer') return null;
  const direction = e.to === address ? 'incoming' : e.from === address ? 'outgoing' : null;
  if (!direction) return null;
  const other = direction === 'incoming' ? e.from : e.to;
  if (other === ZERO || other === address) return null;
  const now = Date.now();
  const list = [...(memoryList || []), ...ownAddresses.filter((a) => a !== other).map((a) => ({ address: lc(a), lastUsed: now, count: 1 }))];
  const r = checkRecipient(list, other);
  return r?.level === 'lookalike' ? { direction, lookalike: other, genuine: r.match } : null;
}

/**
 * Counterparties Watch remembers for the look-alike check: recipients of non-zero transfers of curated tokens from
 * the watched address. A curated token cannot emit a Transfer "from" the wallet unless the wallet sent it (or an
 * approved spender did), so fake-token and zero-value spoofs never become trusted counterparties.
 */
export function rememberable(e, address, curated) {
  return e.type === 'erc20_transfer' && e.from === address && e.value > 0n && e.to !== ZERO && e.to !== address && curated.has(e.contract);
}

/* ---------- (d) blocklist ---------- */

/** A transfer to or from a blocklisted address, or of a blocklisted token contract. */
export function blocklistCheck(e, address, blocklist) {
  if (e.type !== 'erc20_transfer' && e.type !== 'nft_transfer') return null;
  const direction = e.to === address ? 'incoming' : e.from === address ? 'outgoing' : null;
  if (!direction) return null;
  const other = direction === 'incoming' ? e.from : e.to;
  if (blocklist.has(other)) return { direction, counterparty: other, label: blocklist.get(other).label, via: 'address' };
  if (blocklist.has(e.contract)) return { direction, counterparty: e.contract, label: blocklist.get(e.contract).label, via: 'token' };
  return null;
}

/* ---------- priorities (high first, money first) ---------- */
const KIND_ORDER = { large_outflow: 0, native_outflow: 1, approval: 2, blocklist: 3, flagged_counterparty: 3, poisoning: 4 };
export const byPriority = (a, b) => (a.severity === b.severity ? 0 : a.severity === 'high' ? -1 : 1) || (KIND_ORDER[a.kind] - KIND_ORDER[b.kind]) || (b.curated ? 1 : 0) - (a.curated ? 1 : 0);
