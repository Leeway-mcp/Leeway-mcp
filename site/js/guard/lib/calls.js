// GENERATED from extension/lib/calls.js by `npm run sync-site`. Do not edit here.
// Calls a site asks you to send, one by one: decoding of the common token and NFT methods, the
// NFT approval rules and the verdict ladder used for EIP-5792 `wallet_sendCalls` batches.
// Pure except `callFacts`, which reads through the same `ctx` data layer as the core (the
// existing RPC and reputation lookups, nothing new). Storage glue lives in background.js.
import { tokenMeta, formatUnits } from './onchain.js';

const lc = (s) => String(s ?? '').toLowerCase();
const short = (a) => (a && a.length > 14 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a || '?');
const big = (v) => { try { return BigInt(v ?? 0); } catch { return 0n; } };
const ADDR = /^0x[0-9a-f]{40}$/;
const ZERO = /^0x0{40}$/;
const UNLIMITED = 2n ** 255n;
const PERMIT2_UNLIMITED = 2n ** 159n; // Permit2 amounts are uint160: type(uint160).max is its "unlimited"
const ERC721_ID = '0x80ac58cd';
/** The canonical Permit2 contract (every chain). Permit2 calldata sent anywhere else is only Permit2-shaped. */
export const PERMIT2 = '0x000000000022d473030f116ddee9f6b43ac78ba3';

/** Worst first: a look-alike or drainer beats a revert, which beats a review. */
export const RANK = { SAFE_TO_SIGN: 0, REVIEW: 1, WILL_REVERT: 2, DO_NOT_SIGN: 3 };
export const worst = (...v) => v.flat().filter((x) => x in RANK).reduce((a, b) => (RANK[b] > RANK[a] ? b : a), 'SAFE_TO_SIGN');

/** What one call does, from its calldata alone. `target` is the recipient, spender or operator. */
export function decodeCall(tx = {}) {
  const to = lc(tx.to);
  const data = lc(tx.data || tx.input || '0x');
  const base = { to, value: big(tx.value), selector: data.length >= 10 ? data.slice(0, 10) : null };
  if (data === '0x' || data === '') return { ...base, kind: 'native', target: ADDR.test(to) ? to : null };
  if (!/^0x[0-9a-f]*$/.test(data)) return { ...base, kind: 'call' };
  const words = Math.floor((data.length - 10) / 64);
  const word = (i) => data.slice(10 + 64 * i, 10 + 64 * (i + 1));
  const addr = (i) => `0x${word(i).slice(24)}`;
  const uint = (i) => BigInt(`0x${word(i)}`);
  switch (base.selector) {
    case '0x095ea7b3': if (words >= 2) return { ...base, kind: 'approve', target: addr(0), amount: uint(1) }; break;
    case '0xa9059cbb': if (words >= 2) return { ...base, kind: 'transfer', target: addr(0), amount: uint(1) }; break;
    case '0x23b872dd': if (words >= 3) return { ...base, kind: 'transfer', target: addr(1), amount: uint(2) }; break;
    case '0xa22cb465': if (words >= 2) return { ...base, kind: 'setApprovalForAll', target: addr(0), approved: uint(1) !== 0n }; break;
    // ERC-20 increaseAllowance / decreaseAllowance(spender, delta): judged like approve, labelled as a change
    case '0x39509351': if (words >= 2) return { ...base, kind: 'approve', delta: 'increase', target: addr(0), amount: uint(1) }; break;
    case '0xa457c2d7': if (words >= 2) return { ...base, kind: 'approve', delta: 'decrease', target: addr(0), amount: uint(1) }; break;
    // Permit2 approve(token, spender, uint160 amount, uint48 expiration) and lockdown((token, spender)[]): allowance
    // changes on Permit2's own books; amount 0 and lockdown are revokes
    case '0x87517c45': if (words >= 4) return { ...base, kind: 'permit2Approve', token: addr(0), target: addr(1), amount: uint(2), expiration: uint(3) }; break;
    case '0xcc53287f': {
      const head = words >= 2 ? uint(0) : -1n;
      const at = head >= 0n && head % 32n === 0n && head / 32n < BigInt(words) ? Number(head / 32n) : -1;
      const n = at >= 0 ? uint(at) : -1n;
      if (n >= 0n && n <= 64n && at + 1 + Number(n) * 2 <= words) {
        return { ...base, kind: 'permit2Lockdown', pairs: Array.from({ length: Number(n) }, (_, i) => ({ token: addr(at + 1 + 2 * i), spender: addr(at + 2 + 2 * i) })) };
      }
      break;
    }
    default:
  }
  return { ...base, kind: 'call' };
}

function abiString(hex) {
  const h = String(hex || '').slice(2);
  if (h.length < 128) return null;
  const len = parseInt(h.slice(64, 128), 16);
  if (!len || len > 96) return null;
  const bytes = (h.slice(128, 128 + len * 2).match(/../g) || []).map((b) => parseInt(b, 16));
  try {
    const s = new TextDecoder('utf-8', { fatal: true }).decode(new Uint8Array(bytes)).replace(/[\u0000-\u001f\u007f]/g, '').trim();
    return s ? s.slice(0, 40) : null;
  } catch { return null; }
}

/**
 * Facts one call needs that calldata cannot tell: is the spender / operator a contract, is the
 * token an ERC-721 (ERC-165), the collection name, token symbol and decimals, reputation flags.
 * Every lookup is best effort: a failed one leaves its fact null.
 */
export async function callFacts(ctx, chain, d) {
  const rpc = (method, params) => ctx.rpc(chain, method, params).catch(() => null);
  const call = (data) => rpc('eth_call', [{ to: d.to, data }, 'latest']);
  const facts = {};
  if (d.kind === 'native') return { symbol: ctx.CHAINS?.[chain]?.symbol };
  if (d.kind === 'transfer' || d.kind === 'approve' || d.kind === 'permit2Approve') {
    const meta = await tokenMeta(ctx, chain, d.kind === 'permit2Approve' ? d.token : d.to).catch(() => null);
    if (meta) Object.assign(facts, { symbol: meta.symbol, decimals: meta.decimals });
  }
  if (d.kind === 'permit2Approve') {
    const code = d.amount > 0n && d.target && !ZERO.test(d.target) ? await rpc('eth_getCode', [d.target, 'latest']) : null;
    facts.isContract = code == null ? null : code !== '0x';
    return facts;
  }
  if (d.kind === 'permit2Lockdown') {
    const metas = await Promise.all(d.pairs.slice(0, 8).map((p) => tokenMeta(ctx, chain, p.token).catch(() => null)));
    facts.symbols = metas.map((m) => m?.symbol ?? null);
    return facts;
  }
  if (d.kind === 'approve' || d.kind === 'setApprovalForAll') {
    const target = d.target && !ZERO.test(d.target) ? d.target : null;
    const [code, is721, name, flags] = await Promise.all([
      target ? rpc('eth_getCode', [target, 'latest']) : null,
      d.kind === 'approve' && facts.decimals == null ? call(`0x01ffc9a7${ERC721_ID.slice(2).padEnd(64, '0')}`) : null,
      d.kind === 'setApprovalForAll' || facts.decimals == null ? call('0x06fdde03') : null,
      d.kind === 'setApprovalForAll' && d.approved && target
        ? ctx.addressSecurity(target).then((r) => Object.entries(r || {}).filter(([k, v]) => v === '1' && k !== 'contract_address').map(([k]) => k.replace(/_/g, ' '))).catch(() => [])
        : [],
    ]);
    facts.isContract = code == null ? null : code !== '0x';
    facts.nft = d.kind === 'setApprovalForAll' || (is721 != null && is721 !== '0x' && big(is721) === 1n);
    facts.collection = abiString(name);
    facts.flags = flags;
  }
  return facts;
}

/**
 * The rules for one call. Returns a short label for the batch list ("approve unlimited USDC to
 * 0x…"), the call's own verdict, a one-line note for that row, and the warnings Guard adds on top
 * of the simulation (NFT approvals; ERC-20 approvals are already judged by the simulation).
 * A revoke-shaped call (approve(x, 0), Permit2 approve(token, x, 0, …), Permit2 lockdown) also returns `revokes`:
 * [{ token, symbol, spender, via?, unconfirmable? }]. These are candidates from calldata alone: background.js shows a
 * calm "Revoke: sets allowance to 0" row only when the simulation confirms the allowance change for the account the
 * call runs as. "via Permit2" is said only for the canonical Permit2 address; Permit2 calldata sent to any other
 * contract is a "Permit2-shaped call" whose revokes can never be confirmed (unconfirmable).
 */
export function assessCall(d, f = {}) {
  const warnings = [];
  const warn = (severity, message) => warnings.push({ severity, message });
  const who = short(d.target);
  const coll = f.collection || short(d.to);
  const amount = (v) => (v >= UNLIMITED ? 'unlimited' : f.decimals != null ? formatUnits(v, f.decimals) : v.toString());
  let label, verdict = 'SAFE_TO_SIGN', note = null, summary = null, revokes = null;
  if (d.kind === 'native') label = `send ${formatUnits(d.value, 18)} ${f.symbol || 'ETH'} to ${who}`;
  else if (d.kind === 'transfer') label = `transfer ${amount(d.amount)} ${f.symbol ?? 'tokens'} to ${who}`;
  else if (d.kind === 'setApprovalForAll' && !d.approved) {
    label = `revoke ${who} for all ${coll} NFTs`;
    warn('info', `Revokes ${who}'s control of your ${coll} NFTs`);
  } else if (d.kind === 'setApprovalForAll') {
    label = `approve ALL ${coll} NFTs to ${who}`;
    const gives = `Gives ${who} control of ALL your ${coll} NFTs`;
    if (f.flags?.length) { warn('high', `${gives}: ${who} is flagged (${f.flags.join(', ')})`); note = 'operator is flagged'; }
    else if (f.isContract === false) { warn('high', `${gives}: ${who} is a plain wallet, not a contract`); note = 'operator is a plain wallet'; }
    else { warn('medium', `${gives}: only continue if you trust this contract, for example a marketplace you use`); note = 'operator is a contract'; }
    if (warnings[0].severity === 'high') summary = 'One approval would hand over every NFT in the collection: a common drainer pattern.';
  } else if (d.kind === 'approve' && f.nft && !d.delta) {
    const id = d.amount.toString();
    if (ZERO.test(d.target)) { label = `clear the approval of ${coll} #${id}`; warn('info', `Clears the approval of your ${coll} NFT #${id}`); }
    else {
      label = `approve ${coll} NFT #${id} to ${who}`;
      if (f.isContract === false) { warn('medium', `Lets ${who} take your ${coll} NFT #${id}: ${who} is a plain wallet, not a contract`); note = 'a plain wallet'; }
      else warn('info', `Lets ${who} transfer your ${coll} NFT #${id}`);
    }
  } else if (d.kind === 'approve' && d.delta === 'decrease') {
    // lowers an allowance: never a grant (when it ends at zero the simulation shows the revoke row)
    label = `lower the ${f.symbol ?? short(d.to)} allowance of ${who} by ${amount(d.amount)}`;
  } else if (d.kind === 'approve' && d.delta === 'increase' && d.amount === 0n) {
    label = `leave the ${f.symbol ?? short(d.to)} allowance of ${who} unchanged (increase by 0)`;
  } else if ((d.kind === 'permit2Approve' || d.kind === 'permit2Lockdown') && d.to !== PERMIT2) {
    // Permit2's selectors on a contract that is not Permit2: whatever it does, it is not a Permit2 allowance change
    label = `Permit2-shaped call on ${short(d.to)} (not the Permit2 contract)`;
    verdict = 'REVIEW'; note = 'not the Permit2 contract';
    const pairs = d.kind === 'permit2Lockdown' ? d.pairs : d.amount === 0n ? [{ token: d.token, spender: d.target }] : [];
    if (pairs.length) revokes = pairs.map((p, i) => ({ token: p.token, symbol: (d.kind === 'permit2Lockdown' ? f.symbols?.[i] : f.symbol) ?? null, spender: p.spender, unconfirmable: true }));
  } else if (d.kind === 'approve' || d.kind === 'permit2Approve') {
    const sym = f.symbol ?? short(d.kind === 'permit2Approve' ? d.token : d.to);
    const via = d.kind === 'permit2Approve' ? 'Permit2' : null;
    const unlimited = via ? d.amount >= PERMIT2_UNLIMITED : d.amount >= UNLIMITED;
    if (d.amount === 0n && !d.delta) {
      label = `revoke the ${via ? 'Permit2 ' : ''}${sym} allowance of ${who}`;
      revokes = [{ token: via ? d.token : d.to, symbol: f.symbol ?? null, spender: d.target, ...(via && { via }) }];
    } else {
      label = `${d.delta === 'increase' ? `raise the ${sym} allowance of ${who} by` : 'approve'} ${unlimited ? 'unlimited' : amount(d.amount)}${d.delta ? '' : ` ${sym}${via ? ' via Permit2' : ''} to ${who}`}`;
      if (f.isContract === false) { verdict = 'DO_NOT_SIGN'; note = 'a plain wallet, not a contract: a classic drainer pattern'; }
      else if (unlimited) { verdict = 'REVIEW'; note = 'unlimited allowance'; }
    }
  } else if (d.kind === 'permit2Lockdown') {
    label = `revoke ${d.pairs.length} Permit2 allowance${d.pairs.length === 1 ? '' : 's'} (lockdown)`;
    revokes = d.pairs.map((p, i) => ({ token: p.token, symbol: f.symbols?.[i] ?? null, spender: p.spender, via: 'Permit2' }));
  } else label = `call ${d.selector ?? '?'} on ${short(d.to)}`;
  const high = warnings.some((w) => w.severity === 'high');
  const medium = warnings.some((w) => w.severity === 'medium');
  return { label, verdict: worst(verdict, high ? 'DO_NOT_SIGN' : medium ? 'REVIEW' : null), note, warnings, ...(summary && { summary }), ...(revokes && { revokes }) };
}

/** Recomputes a simulation verdict after its warnings changed (same ladder as the core). */
export function rejudge(r) {
  if (r.status === 'reverted') return 'WILL_REVERT';
  const ws = r.warnings || [];
  if (ws.some((w) => w.severity === 'high')) return 'DO_NOT_SIGN';
  if (r.policy?.decision === 'needs_approval' || ws.some((w) => w.severity !== 'info')) return 'REVIEW';
  return 'SAFE_TO_SIGN';
}
