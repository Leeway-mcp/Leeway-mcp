// Allowance hygiene: list the ERC-20 approvals a wallet already granted, and revoke the risky ones.
// Listing reads GoPlus (token approval security) plus live allowance() calls; revoking is a plain
// approve(spender, 0) that goes through the same simulate -> policy -> approval gate as send_transaction.
import { encodeFunctionData } from 'viem';
import { tokenMeta, formatUnits, parseUnits, unsupported } from './onchain.js';
import { executeTx } from './execute.js';
import { signerFor, assertSignerReady } from './signers/index.js';

export const UNLIMITED = 2n ** 255n;
const MAX_ROWS = 100;
const ERC20 = [
  { type: 'function', name: 'approve', stateMutability: 'nonpayable', inputs: [{ name: 'spender', type: 'address' }, { name: 'amount', type: 'uint256' }], outputs: [{ type: 'bool' }] },
  { type: 'function', name: 'allowance', stateMutability: 'view', inputs: [{ name: 'owner', type: 'address' }, { name: 'spender', type: 'address' }], outputs: [{ type: 'uint256' }] },
];
const lc = (s) => String(s).toLowerCase();
const RANK = { REVOKE: 0, REVIEW: 1, OK: 2 };

export const revokeCalldata = (spender) => encodeFunctionData({ abi: ERC20, functionName: 'approve', args: [spender, 0n] });
export const isUnlimited = (raw) => raw != null && raw >= UNLIMITED;

/** Live allowance(owner, spender), or null when the call fails (not a token, RPC down). */
export async function readAllowance(ctx, chain, token, owner, spender) {
  const data = encodeFunctionData({ abi: ERC20, functionName: 'allowance', args: [owner, spender] });
  const hex = await ctx.rpc(chain, 'eth_call', [{ to: token, data }, 'latest']).catch(() => null);
  return hex && hex !== '0x' ? BigInt(hex) : null;
}

/** GoPlus token_approval_security `result` -> one row per (token, spender). */
export function parseGoPlusApprovals(result) {
  const rows = [];
  for (const t of Array.isArray(result) ? result : []) {
    const decimals = Number(t.decimals ?? 18);
    for (const a of t.approved_list || []) {
      if (!a?.approved_contract) continue;
      const info = a.address_info || {};
      const unlimited = /^unlimited$/i.test(String(a.approved_amount));
      let raw = null;
      if (!unlimited) try { raw = parseUnits(a.approved_amount, decimals); } catch { /* odd formatting: rely on the live read */ }
      rows.push({
        token: { address: lc(t.token_address), symbol: t.token_symbol || '???', decimals },
        spender: lc(a.approved_contract),
        spender_name: info.contract_name || info.tag || null,
        raw, unlimited,
        is_contract: info.is_contract == null ? null : Number(info.is_contract) === 1,
        verified: info.is_open_source == null ? null : Number(info.is_open_source) === 1,
        flags: [...(info.malicious_behavior || []), ...(Number(info.doubt_list) === 1 ? ['doubt list'] : [])].map((f) => String(f).replace(/_/g, ' ')),
        approved_at: a.approved_time ? new Date(a.approved_time * 1000).toISOString() : null,
      });
    }
  }
  return rows;
}

/**
 * Per-row verdict. REVOKE: flagged spender, unlimited approval to a wallet, or an unverified contract.
 * REVIEW: unlimited to a contract, or any approval to a wallet. OK: limited approval to a contract.
 */
export function allowanceVerdict({ unlimited, isContract, flags = [], verified = null, reputationUnavailable = false }) {
  const reasons = [];
  if (flags.length) reasons.push(`spender is flagged: ${flags.join(', ')}`);
  if (isContract === false && unlimited) reasons.push('unlimited approval to a wallet (not a contract)');
  if (isContract && verified === false) reasons.push('spender contract source is not verified');
  if (reasons.length) return { verdict: 'REVOKE', reasons };
  if (isContract === false) return { verdict: 'REVIEW', reasons: ['approval to a wallet (not a contract): a classic drainer pattern'] };
  if (unlimited) return { verdict: 'REVIEW', reasons: ['unlimited approval to a contract'] };
  // unknown is not clean: a spender whose reputation could not be read is never OK
  if (reputationUnavailable) return { verdict: 'REVIEW', reasons: ['spender reputation unavailable (reputation service down or rate-limited)'] };
  return { verdict: 'OK', reasons: [isContract == null ? 'limited approval; spender type unknown' : 'limited approval to a contract'] };
}

async function reputation(ctx, addrs) {
  const out = {}, unavailable = new Set();
  const all = [...new Set(addrs)];
  for (const a of all.slice(20)) unavailable.add(a);
  await Promise.all(all.slice(0, 20).map(async (a) => {
    try {
      const r = await ctx.addressSecurity(a);
      if (!r || typeof r !== 'object' || r.unavailable) { unavailable.add(a); return; }
      const bad = Object.entries(r).filter(([k, v]) => v === '1' && k !== 'contract_address').map(([k]) => k.replace(/_/g, ' '));
      if (bad.length) out[a] = bad;
    } catch { unavailable.add(a); } // reputation unavailable: GoPlus approval flags still apply, the row is never OK
  }));
  return { flagged: out, unavailable };
}

/** list_allowances: active ERC-20 approvals of `owner`, with spender risk and a verdict per row. */
export async function listAllowances(ctx, { chain, owner, pairs = [] }) {
  const c = ctx.CHAINS[chain];
  let goplus = unsupported(chain, 'goplus_approvals') ?? 'not checked';
  let rows = [];
  if (goplus === 'not checked') try {
    const d = await ctx.getJSON(`https://api.gopluslabs.io/api/v2/token_approval_security/${c.id}?addresses=${owner}`);
    if (d?.code === 1) { rows = parseGoPlusApprovals(d.result); goplus = rows.length ? `ok (${rows.length} approvals)` : 'ok (no approvals on record)'; }
    else goplus = `no data: ${d?.message ?? 'unknown response'}`;
  } catch (e) { goplus = `unavailable: ${e.message}`; }
  const key = (t, s) => `${lc(t)}:${lc(s)}`;
  const seen = new Set(rows.map((r) => key(r.token.address, r.spender)));
  for (const p of pairs) {
    if (seen.has(key(p.token, p.spender))) continue;
    seen.add(key(p.token, p.spender));
    rows.push({ token: { address: lc(p.token) }, spender: lc(p.spender), raw: null, unlimited: false, is_contract: null, verified: null, flags: [], source: 'rpc' });
  }
  const truncated = rows.length > MAX_ROWS;
  rows = rows.slice(0, MAX_ROWS);

  // live state wins over the index: GoPlus can lag a revoke by a while
  await Promise.all(rows.map(async (r) => {
    const [live, meta, code] = await Promise.all([
      readAllowance(ctx, chain, r.token.address, owner, r.spender),
      r.token.symbol ? r.token : tokenMeta(ctx, chain, r.token.address).catch(() => ({ address: r.token.address, symbol: '???', decimals: 18 })),
      ctx.rpc(chain, 'eth_getCode', [r.spender, 'latest']).catch(() => null),
    ]);
    r.token = { address: r.token.address, symbol: meta.symbol, decimals: meta.decimals };
    if (live != null) { r.raw = live; r.unlimited = isUnlimited(live); r.live = true; }
    // chain code beats the index (GoPlus mislabels some proxies as wallets); EIP-7702 delegated
    // wallets carry 0xef0100 code but are still wallets
    if (code != null) {
      const isContract = code !== '0x' && !code.startsWith('0xef0100');
      if (r.is_contract === false && isContract) r.verified = null; // the index's verification flag is unreliable here too
      r.is_contract = isContract;
    }
  }));
  const active = rows.filter((r) => r.raw !== 0n && (r.raw != null || r.unlimited));
  const unreadable = rows.filter((r) => r.raw == null && !r.unlimited).map((r) => ({ token: r.token.address, spender: r.spender, error: 'allowance() call failed: not an ERC-20 token, or RPC unavailable' }));
  const { flagged, unavailable } = await reputation(ctx, active.map((r) => r.spender));

  const out = active.map((r) => {
    const flags = [...new Set([...r.flags, ...(flagged[r.spender] || [])])];
    const v = allowanceVerdict({ unlimited: r.unlimited, isContract: r.is_contract, flags, verified: r.verified, reputationUnavailable: unavailable.has(r.spender) });
    return {
      verdict: v.verdict, reasons: v.reasons,
      token: r.token, spender: r.spender, ...(r.spender_name && { spender_name: r.spender_name }),
      allowance: { raw: r.raw?.toString() ?? null, human: r.unlimited ? 'unlimited' : formatUnits(r.raw, r.token.decimals, r.token.decimals) },
      spender_risk: { is_contract: r.is_contract, verified: r.verified, flagged: flags.length > 0 ? true : unavailable.has(r.spender) ? null : false, flags, ...(unavailable.has(r.spender) && { reputation: 'unavailable' }) },
      source: r.source || 'goplus', live_checked: Boolean(r.live), ...(r.approved_at && { approved_at: r.approved_at }),
    };
  }).sort((a, b) => RANK[a.verdict] - RANK[b.verdict]);

  const count = (v) => out.filter((r) => r.verdict === v).length;
  return {
    chain, owner,
    summary: { active: out.length, revoke: count('REVOKE'), review: count('REVIEW'), ok: count('OK'), ...(truncated && { truncated_at: MAX_ROWS }) },
    allowances: out,
    sources: { goplus, rpc_pairs: pairs.length },
    ...(unreadable.length && { unreadable }),
    ...(c.testnet ? !pairs.length && { note: 'GoPlus has no approval index for testnets: pass `pairs` ({token, spender}) to read allowances on-chain.' }
      : goplus.startsWith('not supported') ? { warning: `${goplus}. Only \`pairs\` were checked.` }
      : !goplus.startsWith('ok') ? { warning: `GoPlus approval index unavailable (${goplus}): only \`pairs\` were checked. Retry later, or pass pairs.` }
      : out.length === 0 && { note: 'No active ERC-20 approvals found.' }),
    ...(count('REVOKE') && { next: 'Call revoke_allowance with the token and spender of each REVOKE row.' }),
  };
}

/** revoke_allowance: approve(spender, 0) from the agent wallet, through the send_transaction gate. */
export async function revokeAllowance(ctx, { chain, token, spender, approvalId }) {
  // the account whose allowance is revoked: the agent wallet, or the Safe with a Safe signer (signers/)
  const signer = assertSignerReady(signerFor(ctx), chain);
  const owner = await signer.getAddress(chain);
  const [before, meta] = await Promise.all([
    readAllowance(ctx, chain, token, owner, spender),
    tokenMeta(ctx, chain, token).catch(() => ({ symbol: '???', decimals: 18 })),
  ]);
  const data = revokeCalldata(spender);
  const revoke = {
    token: lc(token), symbol: meta.symbol, spender: lc(spender), calldata: data,
    previous_allowance: before == null ? 'unknown' : isUnlimited(before) ? 'unlimited' : formatUnits(before, meta.decimals, meta.decimals),
  };
  if (before === 0n) return { status: 'nothing_to_revoke', revoke, note: 'Allowance is already 0. Nothing was signed.' };
  const r = await executeTx(ctx, { chain, to: token, data, valueWei: 0n, approvalId });
  return {
    ...r, revoke,
    ...(r.status === 'pending_approval' && { note: 'A revoke moves no value, but it is still a signing action: the policy gate asked for owner approval. Call revoke_allowance again with the same token, spender and chain plus approval_id once approved.' }),
  };
}
