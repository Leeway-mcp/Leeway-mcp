// Execution: the only code path that signs. Every action runs the same gate:
//   1. simulate on live state   2. policy decision   3. human approval when asked
//   4. sign + broadcast         5. record the spend in the ledger
import { simulateTx, swapQuote, NATIVE } from './onchain.js';
import { assertCanExecute, publicClient, agentAddress, sendCalls, accountMode, loadAccount } from './wallet.js';
import { ownerKeyConfigured } from './owner.js';
import { findTokenized, equityGuard } from './equities.js';
import { createApproval, consume } from './approvals.js';
import { telegramEnabled } from './telegram.js';
import { notifyApproval, webhookEnabled } from './notify.js';
import { record, reserveSpend, releaseClaim, normCounterparty, sessionHostOf, policy as limits } from './policy.js';
import { CHAINS, X402_USDC } from './data.js';
import { contractCallCheck } from './contracts.js';
import { randomBytes } from 'node:crypto';
import { isAddress, getAddress } from 'viem';

const lc = (s) => String(s).toLowerCase();
const howToApprove = (id) => [
  telegramEnabled ? 'tap Approve in the Telegram message' : null,
  webhookEnabled() ? 'use the approval notification (webhook)' : null,
  `run \`npx leeway-mcp approve ${id}\``,
  // the admin endpoint exists only with an owner token, and cannot approve once an owner key is configured
  process.env.LEEWAY_ADMIN_TOKEN && !ownerKeyConfigured() ? 'or POST /approvals/' + id + '/approve on the admin endpoint' : null,
].filter(Boolean).join(', ');

// Contracts that manage the agent's own account. A call to any of them can add an owner, swap the code,
// re-enter the account with arbitrary calls or withdraw its gas deposit: a full takeover, and never
// something an agent needs. send_transaction refuses them outright, whatever the policy says.
const ENTRYPOINTS = ['0x5ff137d4b0fdcd49dca30c7cf57e578a026d2789', '0x0000000071727de22e5e9d8baf0edac6f37da032', '0x4337084d9e255ff0702461cf8895ce9e3b5ff108']; // ERC-4337 v0.6 / v0.7 / v0.8
const CBSW_FACTORIES = ['0xba5ed110efdba3d005bfc882d75358acbbb85842', '0x0ba5ed0c6aa8c49038f819e587e2633c4a9f428a']; // Coinbase Smart Wallet factory 1.1 / 1
const CBSW_IMPLEMENTATION = '0x000100abaad02f1cfc8bbe32bd5a564817339e72'; // Coinbase Smart Wallet implementation
const SLOT_IMPL = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc'; // ERC-1967 implementation slot
async function accountTargets(ctx, chain, from) {
  const owner = loadAccount()?.address;
  // value: [what it is, whether a plain value transfer (no calldata) to it is fine]
  const t = new Map([[lc(from), ['the agent\'s own account', true]]]);
  if (owner) t.set(lc(owner), [accountMode === 'smart' ? 'the key that owns the agent\'s smart account' : 'the agent\'s own account', true]);
  if (accountMode === 'smart') {
    for (const e of ENTRYPOINTS) t.set(e, ['the ERC-4337 EntryPoint (holds the account\'s gas deposit)', false]);
    for (const f of CBSW_FACTORIES) t.set(f, ['the smart account factory', false]);
    t.set(CBSW_IMPLEMENTATION, ['the smart account implementation', false]);
    // the live implementation, wherever it points (an upgraded account)
    const w = await ctx.rpc(chain, 'eth_getStorageAt', [from, SLOT_IMPL, 'latest']).catch(() => null);
    if (w && /^0x[0-9a-fA-F]{64}$/.test(w) && BigInt(w) !== 0n) t.set('0x' + w.slice(-40).toLowerCase(), ['the smart account implementation', false]);
  }
  return t;
}

/**
 * Why send_transaction would refuse this call outright (the agent's own account and the contracts that manage
 * it), or null. Shared with simulate_tx so its preview matches what execution enforces.
 */
export async function accountRefusal(ctx, chain, from, to, data = '0x') {
  const [target, valueOk] = (await accountTargets(ctx, chain, from)).get(lc(to)) ?? [];
  if (!target || (valueOk && lc(data || '0x') === '0x')) return null;
  return `refused: the call targets ${target}. Account management (owners, upgrades, re-entering the account, its gas deposit) is never signed by the agent; the owner does this directly`;
}

// A broadcast that threw may still have reached the network: the approval stays used, the claim is released.
// The reason carries viem's short message and the node's details. wallet.js tags each error with `broadcast`:
// 'not_sent' (failed while preparing or signing, or the node answered the broadcast with an error) or
// 'maybe' (the broadcast request itself failed without an answer: the transaction may be on its way).
export const broadcastReason = (e) => {
  const first = (v) => String(v ?? '').split('\n')[0].replace(/^Error: /, '').trim();
  const parts = [first(e?.shortMessage || e?.message || e), first(e?.details)].filter(Boolean);
  return [...new Set(parts)].join(': ');
};
const failed = (e, extra = {}) => ({
  status: 'failed', reason: broadcastReason(e), broadcast: e?.broadcast === 'not_sent' ? 'not_sent' : 'unknown',
  note: e?.broadcast === 'not_sent' ? 'nothing was broadcast: the transaction was rejected before it was sent; fix the cause, then retry' : 'the broadcast request failed without an answer: a transaction may still have been sent; check the explorer before retrying',
  ...extra,
});
// After a failed broadcast: a transaction that may have been sent is recorded (it may spend), otherwise the reservation is released.
const settleFailed = (e, g, entry) => { if (e?.broadcast === 'not_sent') releaseClaim(g.claim); else record({ ...entry, grant: g.grant, claim: g.claim }); };

// What the owner sees in the approval message: assets out / in, allowances granted, risk.
const side = (sim, dir) => (sim?.asset_changes || []).filter((x) => x.direction === dir).map(({ amount, symbol, value_usd }) => ({ amount, symbol, value_usd }));
const simDetails = (sim, risk) => ({
  out: side(sim, 'out'), in: side(sim, 'in'),
  approvals: (sim?.approvals || []).map((a) => (a.type === 'all_nfts' ? `all NFTs of ${a.collection} → ${a.operator}` : `${a.amount} ${a.symbol} → ${a.spender}`)),
  warnings: (sim?.warnings || []).map((w) => w.message),
  risk: risk ?? sim?.verdict ?? null,
});

async function gate({ kind, params, summary, valueUsd, policy, verdict, approvalId, details = {}, grantable = false, sessionHost = null }) {
  // a deny (denylist, flagged counterparty, hard cap, allowlist) holds even with an owner approval
  if (policy.decision === 'deny') return { ok: false, out: { status: 'blocked', reason: 'policy denied', policy } };
  if (approvalId) {
    // the owner approved this exact action once: it may exceed the daily budget that one time (single use
    // is recorded in the ledger), and the spend is recorded like any other
    const why = consume(approvalId, params);
    if (why) return { ok: false, out: { status: 'blocked', reason: why } };
    return { ok: true, approvedBy: approvalId };
  }
  let needsHuman = policy.decision === 'needs_approval' || verdict === 'REVIEW' || verdict === 'NEEDS_APPROVAL';
  if (!needsHuman) {
    // Allowed at evaluation time: re-check against the ledger plus every in-flight spend (this and other
    // processes) and reserve it, atomically, right before signing. Parallel requests that each fit the
    // remaining budget on their own cannot all pass; a covering grant's room is reserved the same way.
    // A $0 action (a call that moves no priced value) is reserved and recorded too: it uses no daily budget
    // but counts toward the hourly transaction limit, so a loop of $0 calls cannot run (or burn gas) unseen.
    const r = reserveSpend(policy, Number(valueUsd) || 0);
    if (r.claim) return { ok: true, claim: r.claim, ...(r.grant && { grant: r.grant, approvedBy: `grant:${r.grant}` }), ...(r.session && { session: r.session, approvedBy: `session:${r.session}` }) };
    if (r.policy.decision === 'deny') return { ok: false, out: { status: 'blocked', reason: 'policy denied', policy: r.policy } };
    policy = { ...r.policy, reasons: [...r.policy.reasons, policy.session ? `session ${policy.session} no longer covers this payment` : policy.grant ? `grant ${policy.grant} no longer covers this spend` : 'other spends in flight changed the decision'] };
    needsHuman = true;
  }
  if (!needsHuman) return { ok: true };
  const reasons = [...policy.reasons, ...(verdict === 'REVIEW' ? ['simulation raised warnings'] : [])]
    .filter((r) => !/^within micro-payment allowance|^moves no priced value/.test(r)); // allow reasons are never park reasons
  const repDown = reasons.some((r) => /reputation unavailable/.test(r));
  // swaps carry a grant scope (kyberswap:<chain>:<sellToken>): a grant made from this approval covers only that
  // x402 only: sessionHost lets the owner start a budget session for this merchant from the approval (Telegram)
  const a = createApproval({ kind, params, summary, valueUsd, reasons, counterparty: policy.counterparty || null, grantScope: policy.grantScope || null, grantable, sessionHost: kind === 'x402' ? sessionHost : null });
  const notified = await notifyApproval({ ...a, details });
  return { ok: false, out: { status: 'pending_approval', approval_id: a.id, expires_at: a.expires_at, reasons, notified_via: notified, next: `Ask the owner to approve (${howToApprove(a.id)}), then call this tool again with the same arguments and approval_id: "${a.id}". Do not retry without it.${repDown ? ' The reputation service was unavailable: alternatively retry in a minute without approval_id.' : ''}` } };
}

/** send_transaction: any call or transfer from the agent (EOA or smart account). */
export async function executeTx(ctx, { chain, to, data = '0x', valueWei = 0n, approvalId }) {
  assertCanExecute(chain);
  // `to` is validated and normalised before anything else (above all before an approval is used): all lower or all
  // upper case hex, or a valid EIP-55 checksum. A mixed-case address with a bad checksum is likely a typo: refused.
  if (!/^0x[0-9a-fA-F]{40}$/.test(String(to)) || !isAddress(String(to), { strict: !/^0x([0-9a-f]{40}|[0-9A-F]{40})$/.test(String(to)) })) {
    return { status: 'blocked', reason: `"to" is not a valid address (${String(to)}): use the EIP-55 checksummed form or all lower case. Nothing was signed and no approval was used` };
  }
  to = getAddress(String(to));
  const from = await agentAddress(chain);
  const params = { kind: 'tx', chain, to: lc(to), data: lc(data || '0x'), value: valueWei.toString() };
  // the agent's own account and the contracts that manage it: refused, never parked (only plain value to itself passes)
  const refusal = await accountRefusal(ctx, chain, from, to, params.data);
  if (refusal) return { status: 'blocked', reason: refusal, account_mode: accountMode };
  const sim = await simulateTx(ctx, { chain, from, to, data, valueWei });
  // fail closed: a transaction that could not be simulated is never signed
  if (sim.status === 'unavailable') return { status: 'blocked', reason: `SIMULATION_UNAVAILABLE: ${sim.error}`, next: 'The transaction was not checked. Retry later; nothing was signed.', simulation: sim };
  if (['WILL_REVERT', 'DO_NOT_SIGN'].includes(sim.verdict)) return { status: 'blocked', reason: sim.verdict, simulation: sim };
  // strict contract calls: calldata to a contract that is not allowlisted needs a human whatever its USD value
  // (enforced here as well, whatever the simulation context did); no spend grant covers it
  const strict = await contractCallCheck(chain, to, data, { from, rpc: ctx.rpc });
  let policy = sim.policy;
  if (strict && policy.decision !== 'deny') {
    const { grant, coveredReasons, ...rest } = policy;
    policy = { ...rest, decision: 'needs_approval', reasons: [...(policy.decision === 'allow' ? [] : coveredReasons ?? policy.reasons).filter((r) => r !== strict), strict] };
  }
  const summary = `${sim.method} → ${to} on ${chain}` + (sim.value_out_usd ? `, sends $${sim.value_out_usd}` : '');
  // a grant from this approval would cover any call to `to`; only plain transfers name the real recipient
  const g = await gate({ kind: 'tx', params, summary, valueUsd: sim.value_out_usd, policy, verdict: sim.verdict, approvalId, details: simDetails(sim), grantable: params.data === '0x' });
  if (!g.ok) return { ...g.out, simulation: sim };
  let sent;
  try { [sent] = await sendCalls(chain, [{ to, data, valueWei }]); } catch (e) { settleFailed(e, g, { valueUsd: sim.value_out_usd || 0, counterparty: policy?.counterparty || lc(to), memo: `tx on ${chain}: broadcast outcome unknown (${broadcastReason(e)})` }); return failed(e, { approved_by: g.approvedBy ?? 'policy' }); }
  // every executed transaction is recorded, $0 calls included (velocity), whoever approved it
  record({ valueUsd: sim.value_out_usd || 0, counterparty: policy?.counterparty || lc(to), memo: `tx ${sent.hash || sent.user_op_hash} on ${chain}`, grant: g.grant, claim: g.claim });
  return { status: 'sent', ...sent, from, account_mode: accountMode, asset_changes: sim.asset_changes, value_usd: sim.value_out_usd, approved_by: g.approvedBy ?? 'policy' };
}

/**
 * execute_swap: quote → build → simulate → policy (+ equity guardrails for tokenized stocks) → approval → send.
 * ERC-20 sells whose router allowance is short become a two-step plan: approve the EXACT amount, then swap.
 * Both steps are simulated together before anything is signed, and one human approval covers both.
 * Smart account mode sends both as ONE atomic user operation. EOA mode sends them in order; if the swap
 * fails after the approve was mined, the exact allowance stays (it only covers this amount).
 */
export async function executeSwap(ctx, { chain, sell, buy, amount, slippageBps = 50, approvalId }) {
  assertCanExecute(chain);
  const sender = await agentAddress(chain);
  const params = { kind: 'swap', chain, sell: lc(sell), buy: lc(buy), amount: String(amount), slippageBps };
  const q = await swapQuote(ctx, { chain, sell, buy, amount, slippageBps, sender });
  if (q.verdict === 'DO_NOT_SWAP' || q.simulation?.status !== 'success') {
    const sim = q.simulation;
    const reason = sim?.status === 'reverted' ? `simulation reverts: ${sim.revert_reason}${sim.hint ? ` (${sim.hint})` : ''}` : sim?.note || q.verdict;
    return { status: 'blocked', reason, plan: q.plan, quote: q };
  }
  // buying a tokenized share: equity guardrails on top of the normal policy
  let policy = q.policy, equity = null;
  const stock = q.buy.token !== 'native' ? findTokenized(chain, q.buy.token) : null;
  if (stock) {
    // spend grants never cover equity buys: decide on the plain policy
    if (policy.grant) policy = ctx.evaluate({ valueUsd: q.value_in_usd ?? 0, merchant: 'kyberswap', grants: false });
    equity = await equityGuard({ ticker: stock.ticker, token: stock.token, valueUsd: q.value_in_usd ?? 0, chain, owner: sender, rpc: ctx.rpc });
    if (equity.decision === 'deny') return { status: 'blocked', reason: 'equity guardrails', equity, quote: q };
    if (equity.decision === 'needs_approval' && policy.decision === 'allow') {
      policy = { ...policy, decision: 'needs_approval', reasons: [...policy.reasons, ...equity.checks.filter((c) => c.status === 'warn').map((c) => c.detail)] };
    }
  }
  const steps = q.plan?.length > 1 ? `approve exactly ${q.plan[0].amount} ${q.plan[0].symbol}, then swap` : 'swap';
  const g = await gate({ kind: 'swap', params, summary: `Swap ${amount} ${q.sell.symbol} → ≥${q.buy.min_out} ${q.buy.symbol} on ${chain} via ${q.route.aggregator} (${steps}${accountMode === 'smart' ? ', atomic' : ''})`, valueUsd: q.value_in_usd, policy, verdict: q.verdict, approvalId, details: simDetails(q.simulation, `${q.verdict}${q.token_risk ? `, token risk ${q.token_risk.risk_score}/100` : ''}`), grantable: !stock });
  if (!g.ok) return { ...g.out, plan: q.plan, ...(equity && { equity }), quote: q };
  // rebuild right before sending so the route is fresh; min_out still protects the trade
  const fresh = await swapQuote(ctx, { chain, sell, buy, amount, slippageBps, sender, includeTx: true }).catch((e) => { releaseClaim(g.claim); throw e; });
  // The rebuilt route is checked again, as strictly as the one that was approved: it must simulate cleanly
  // (traced, unless the owner approved this swap), call the pinned router, grant no allowance beyond its own exact approve, and fail no check.
  // A swap that went through without a human must also pass every check except the policy line (the
  // in-flight reservation of this very spend can change that line), i.e. still be OK_TO_SWAP.
  const human = Boolean(approvalId); // a grant-covered swap counts as automatic
  const freshIssues = (fresh.checks || []).filter((c) => c.check !== 'policy' && (c.status === 'fail' || (!human && c.status !== 'pass')));
  const tx = fresh.simulation?.status === 'success' && (fresh.simulation.traced || human) && !fresh.simulation.granted_allowances?.length && fresh.verdict !== 'DO_NOT_SWAP' && !freshIssues.length ? fresh.tx : null;
  if (!tx) { releaseClaim(g.claim); return { status: 'blocked', reason: `could not rebuild a route that passes the checks again${freshIssues.length ? `: ${freshIssues.map((c) => `${c.check} ${c.status} (${c.detail})`).join('; ')}` : ''}`, plan: fresh.plan, quote: fresh }; }
  const calls = [
    ...(fresh.approve_tx ? [{ to: fresh.approve_tx.to, data: fresh.approve_tx.data, valueWei: 0n }] : []),
    { to: tx.to, data: tx.data, valueWei: BigInt(tx.value) },
  ];
  let results;
  try { results = await sendCalls(chain, calls); } catch (e) { settleFailed(e, g, { valueUsd: q.value_in_usd ?? 0, counterparty: policy.counterparty || q.route?.aggregator, memo: `swap on ${chain}: broadcast outcome unknown (${broadcastReason(e)})` }); return failed(e, { plan: fresh.plan, approved_by: g.approvedBy ?? 'policy' }); }
  const last = results.at(-1);
  // nothing was spent: give a reserved grant's room back
  if ((accountMode === 'eoa' && calls.length > 1 && results.length === 1) || last.onchain_status === 'reverted') releaseClaim(g.claim);
  if (accountMode === 'eoa' && calls.length > 1 && results.length === 1) return { status: 'failed', step: 'approve', approve: results[0], note: 'the exact approve did not confirm; the swap was not sent' };
  if (last.onchain_status === 'reverted') return { status: 'failed', step: 'swap', result: last, ...(accountMode === 'eoa' && calls.length > 1 && { note: 'the swap reverted after the exact approve was mined; that allowance only covers this amount' }), ...(accountMode === 'smart' && { note: 'the user operation reverted as a whole: nothing changed' }) };
  record({ valueUsd: q.value_in_usd ?? 0, counterparty: policy.counterparty || q.route?.aggregator, memo: `swap ${last.hash || last.user_op_hash} on ${chain}`, grant: g.grant, claim: g.claim });
  return { status: 'sent', ...last, ...(results.length > 1 && { approve: results[0] }), account_mode: accountMode, plan: fresh.plan, sold: q.sell, bought_min: q.buy.min_out, symbol: q.buy.symbol, ...(equity && { equity }), approved_by: g.approvedBy ?? 'policy' };
}

/* ---------------- x402 ---------------- */
// Payment networks: Circle USDC pinned per chain in data.js (X402_USDC). x402 v2 names networks in CAIP-2 form
// (eip155:<chainId>, decimal, no leading zero); the x402 v1 legacy names are accepted too. Execution must also be
// enabled for the chain (mainnets only with LEEWAY_EXECUTION_CHAINS).
const X402_LEGACY = ['base', 'base-sepolia', 'polygon', 'polygon-amoy', 'ethereum', 'sepolia', 'avalanche'];
const X402_NETWORKS = Object.freeze(Object.fromEntries([
  ...Object.keys(X402_USDC).map((c) => [`eip155:${CHAINS[c].id}`, c]),
  ...X402_LEGACY.map((c) => [c, c]),
]));
/** The Leeway chain an x402 network id names (CAIP-2 or legacy), or null. */
export const x402Chain = (network) => (typeof network === 'string' && Object.hasOwn(X402_NETWORKS, network) ? X402_NETWORKS[network] : null);
// upto (x402 v2, EVM): Permit2 permitWitnessTransferFrom to the x402UptoPermit2Proxy. Both pinned; the proxy is
// deployed with CREATE2 at the same address on every chain (code checked on chain for every pinned network, 2026-12-04).
const PERMIT2 = '0x000000000022D473030F116dDEE9F6B43aC78BA3';
const UPTO_PROXY = '0x4020A4f3b7b90ccA423B9fabCc0CE57C6C240002';
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64');
const unb64 = (s) => { try { return JSON.parse(Buffer.from(s, 'base64').toString('utf8')); } catch { return null; } };
const ERC20_META = [
  { type: 'function', name: 'name', stateMutability: 'view', inputs: [], outputs: [{ type: 'string' }] },
  { type: 'function', name: 'version', stateMutability: 'view', inputs: [], outputs: [{ type: 'string' }] },
  { type: 'function', name: 'decimals', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint8' }] },
];
const ERC20_PERMIT2 = [
  { type: 'function', name: 'allowance', stateMutability: 'view', inputs: [{ type: 'address' }, { type: 'address' }], outputs: [{ type: 'uint256' }] },
  { type: 'function', name: 'nonces', stateMutability: 'view', inputs: [{ type: 'address' }], outputs: [{ type: 'uint256' }] },
];
const UPTO_TYPES = {
  PermitWitnessTransferFrom: [{ name: 'permitted', type: 'TokenPermissions' }, { name: 'spender', type: 'address' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }, { name: 'witness', type: 'Witness' }],
  TokenPermissions: [{ name: 'token', type: 'address' }, { name: 'amount', type: 'uint256' }],
  Witness: [{ name: 'to', type: 'address' }, { name: 'facilitator', type: 'address' }, { name: 'validAfter', type: 'uint256' }],
};
const PERMIT_TYPES = { Permit: [{ name: 'owner', type: 'address' }, { name: 'spender', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }] };
const EIP2612_EXT = 'eip2612GasSponsoring';
// batch-settlement is refused, not merely unsupported (THREAT_MODEL.md, x402 section)
export const BATCH_REFUSAL = 'scheme "batch-settlement" is refused: it starts with an escrow deposit into a payment channel sized by the merchant (minDeposit), which leaves the wallet before any service and is drawn down later by cumulative vouchers, while the unspent part comes back only through a merchant refund or a timed withdrawal. Per-payment limits, budget sessions and grants could not bound what leaves the wallet per request, so Leeway pays only "exact" and "upto" (one bounded authorization per request)';

/**
 * Payment requirements of a 402 response, shared by x402_quote and x402_pay. x402 v2 sends them
 * base64-encoded in the PAYMENT-REQUIRED header, v1 as the JSON body. The header wins when it decodes
 * to an object with `accepts`; otherwise the body is read. Returns null when neither parses.
 * `x402Version` is filled in (2 for the header, 1 for the body) when the merchant left it out.
 */
export async function readPaymentRequired(res) {
  const header = res.headers.get('payment-required');
  const fromHeader = header ? unb64(header.trim()) : null;
  if (fromHeader && typeof fromHeader === 'object' && Array.isArray(fromHeader.accepts)) return { ...fromHeader, x402Version: fromHeader.x402Version ?? 2 };
  const body = await res.json().catch(() => null);
  if (body && typeof body === 'object' && Array.isArray(body.accepts)) return { ...body, x402Version: body.x402Version ?? 1 };
  return null;
}
/**
 * Redirects are never followed for x402. Policy, grants, lists, budgets and budget sessions are decided on the
 * requested URL, so a redirect (an open redirect on an allowed merchant, or an https -> http downgrade) would let
 * a host nobody evaluated set the price and pay-to and receive the signed authorization. Requests are made with
 * redirect 'manual' (quote and first request) or 'error' (paid request). Refused here: any 3xx, an opaque
 * redirect, a response that says it was redirected, and a response whose host or protocol differs from the
 * requested URL (a second guard for a fetch that followed anyway). The agent may call again with the final URL,
 * which is then evaluated itself.
 * @returns {string|null} why the response may not be used
 */
export function redirectProblem(url, res) {
  if ((res.status >= 300 && res.status < 400) || res.type === 'opaqueredirect') return `merchant redirected to ${res.headers?.get?.('location') || '(no Location header)'}; call again with the final URL`;
  const want = new URL(url);
  let got = null;
  try { got = res.url ? new URL(res.url) : null; } catch { got = null; }
  if (res.redirected || (got && (got.host !== want.host || got.protocol !== want.protocol))) return `merchant response came from ${res.url || 'another location'}, not ${want.origin}: redirects are not followed; call again with the final URL`;
  return null;
}
const atomicAmount = (o) => o.amount ?? o.maxAmountRequired; // v2: amount (upto: the maximum), v1: maxAmountRequired
const atomicOf = (o) => (/^\d+$/.test(String(atomicAmount(o) ?? '')) ? BigInt(atomicAmount(o)) : null);
const pinOf = (o) => X402_USDC[x402Chain(o?.network)] ?? null;
const usdOf = (o) => Number(atomicOf(o)) / 10 ** pinOf(o).decimals;
// pinned USDC on a known network, in a scheme Leeway signs
const settleable = (o) => Boolean(o && typeof o === 'object' && (o.scheme === 'exact' || o.scheme === 'upto') && pinOf(o) && lc(o.asset) === pinOf(o).address);
/**
 * Why a settleable option still cannot be paid, or null. Shared by x402_quote and x402_pay, so the option quote
 * prices is the option pay settles. upto: the amount is the authorised MAXIMUM, and the maximum is what is charged.
 */
function optionProblem(o, version) {
  const pin = pinOf(o);
  // a pay_to that is not a valid address (wrong length, bad EIP-55 checksum) can never be paid
  if (!isAddress(String(o.payTo ?? ''))) return `the merchant's pay_to address is not a valid address (wrong length or bad checksum): ${String(o.payTo)}`;
  const atomic = atomicOf(o);
  if (o.scheme === 'upto') {
    if (version !== 2) return 'scheme "upto" is defined for x402 v2 only (PAYMENT-REQUIRED header); this 402 is x402 v1';
    if (atomic == null || atomic === 0n) return 'the "upto" option names no maximum amount (amount must be a positive whole number of atomic units): an unbounded authorization is never signed';
    if (usdOf(o) > limits.hardCapUsd) return `the "upto" maximum $${usdOf(o)} is above the hard cap of $${limits.hardCapUsd}: refused`;
    if (!isAddress(String(o.extra?.facilitatorAddress ?? ''))) return 'the "upto" option has no valid extra.facilitatorAddress (the facilitator the Permit2 witness binds)';
  } else {
    if (atomic == null) return 'the option names no amount';
    if (o.extra?.assetTransferMethod != null && o.extra.assetTransferMethod !== 'eip3009') return `"exact" with assetTransferMethod "${o.extra.assetTransferMethod}" is not supported: USDC is paid with EIP-3009 only`;
  }
  // the merchant's view of the EIP-712 domain, when it states one, must be the pinned domain
  if (o.extra?.name != null && String(o.extra.name) !== pin.name) return `EIP-712 domain name "${o.extra.name}" does not match the pinned USDC domain name "${pin.name}" on ${x402Chain(o.network)}: refused`;
  if (o.extra?.version != null && String(o.extra.version) !== pin.version) return `EIP-712 domain version "${o.extra.version}" does not match the pinned USDC domain version "${pin.version}" on ${x402Chain(o.network)}: refused`;
  return null;
}
const supportedOption = (version) => (o) => settleable(o) && !optionProblem(o, version);
// why no option of a 402 can be paid: the problems of the settleable ones, else what Leeway pays
function noOptionReason(req, version) {
  const accepts = req.accepts.filter((o) => o && typeof o === 'object');
  const problems = accepts.filter(settleable).map((o) => `${o.scheme}/${o.network}: ${optionProblem(o, version)}`);
  if (problems.length) return problems.join('; ');
  if (accepts.some((o) => o.scheme === 'batch-settlement')) return BATCH_REFUSAL;
  return `no supported payment option (need scheme "exact" or "upto", Circle USDC at its pinned address on ${Object.keys(X402_USDC).join(', ')}; network as eip155:<chainId> or a legacy name); offered: ${accepts.map((o) => `${o.scheme}/${o.network}`).join(', ')}`;
}

/** x402_quote: request a URL and, if it answers 402, list its payment options and the policy decision. Never pays. */
export async function quoteX402(ctx, { url, fetchImpl = fetch }) {
  const res = await fetchImpl(url, { headers: { Accept: 'application/json' }, redirect: 'manual', signal: AbortSignal.timeout(12000) });
  const moved = redirectProblem(url, res);
  if (moved) return { url, status: 'blocked', http_status: res.status, paywalled: false, reason: moved, error: moved };
  if (res.status !== 402) return { url, status: res.status, paywalled: false };
  const req = await readPaymentRequired(res);
  if (!req) return { url, status: 402, paywalled: true, x402_version: null, options: [], policy: null, error: 'the 402 response carried no readable payment requirements (neither a PAYMENT-REQUIRED header nor a JSON body with accepts)' };
  const version = req.x402Version === 2 ? 2 : 1;
  const options = req.accepts.filter((a) => a && typeof a === 'object').map((a) => {
    const raw = atomicAmount(a);
    const atomic = /^\d+$/.test(String(raw ?? '')) ? String(raw) : null;
    // only an option x402_pay can settle (pinned USDC on a supported network, no problem) is priced; others are listed unpriced
    const problem = settleable(a) ? optionProblem(a, version) : a.scheme === 'batch-settlement' ? BATCH_REFUSAL : null;
    const priced = settleable(a) && !problem;
    return {
      scheme: a.scheme, network: a.network, chain: x402Chain(a.network), asset: a.asset, pay_to: a.payTo, amount_atomic: atomic, amount_usd: priced ? usdOf(a) : null,
      ...(a.scheme === 'upto' && { amount_is: 'maximum', charged_usd: priced ? usdOf(a) : null }),
      payable: priced, ...(problem && { problem }), description: a.description ?? req.resource?.description,
    };
  });
  // the option x402_pay would settle (the first supported one, not the cheapest), with its pay-to as a party, so
  // the verdict matches what pay decides (denylist included), except for the pay-to's reputation, which only pay
  // reads. upto: decided and charged at the maximum, exactly like pay.
  const settle = req.accepts.find(supportedOption(version));
  const merchant = normCounterparty(new URL(url).host);
  const decision = settle ? ctx.evaluate({ valueUsd: usdOf(settle), merchant, parties: [settle.payTo], x402: true, x402Host: sessionHostOf(url) || '' }) : null;
  return {
    url, status: 402, paywalled: true, x402_version: req.x402Version, options,
    ...(settle && { settles: { scheme: settle.scheme, network: settle.network, chain: x402Chain(settle.network), pay_to: settle.payTo, amount_usd: usdOf(settle), charged_usd: usdOf(settle), ...(settle.scheme === 'upto' && { note: 'upto: the merchant may settle less, but limits, sessions, grants and the ledger are charged the full maximum' }) } }),
    ...(!settle && options.length && { reason: noOptionReason(req, version) }),
    policy: decision,
    ...(decision && { policy_note: 'decided for the option x402_pay settles, without the pay-to reputation check that x402_pay runs before paying' }),
  };
}

/** x402_pay: fetch a paywalled URL, pay it in USDC if policy allows, return the content. */
export async function payX402(ctx, { url, maxUsd, approvalId, fetchImpl = fetch }) {
  const first = await fetchImpl(url, { headers: { Accept: 'application/json' }, redirect: 'manual', signal: AbortSignal.timeout(15000) });
  const moved = redirectProblem(url, first);
  if (moved) return { status: 'blocked', reason: moved };
  if (first.status !== 402) return { status: 'free', http_status: first.status, body: (await first.text()).slice(0, 4000) };
  const req = await readPaymentRequired(first);
  if (!req?.accepts?.length) return { status: 'blocked', reason: '402 response had no payment requirements' };
  const version = req.x402Version === 2 ? 2 : 1;
  const option = req.accepts.find(supportedOption(version));
  if (!option) return { status: 'blocked', reason: noOptionReason(req, version) };
  const upto = option.scheme === 'upto';
  const chain = x402Chain(option.network);
  const pin = X402_USDC[chain];
  const account = assertCanExecute(chain);
  const client = publicClient(chain);
  const asset = getAddress(pin.address);
  // the pinned EIP-712 domain must be what the contract on chain reports (a wrong name or version signs for nothing,
  // or for a different token behind the same address)
  const [name, ver, decimals] = await Promise.all(ERC20_META.map((f) => client.readContract({ address: asset, abi: ERC20_META, functionName: f.name })));
  if (name !== pin.name || String(ver) !== pin.version || Number(decimals) !== pin.decimals) return { status: 'blocked', reason: `USDC on ${chain} reports domain "${name}" version "${ver}" with ${decimals} decimals, not the pinned "${pin.name}" version "${pin.version}" with ${pin.decimals}: refused, nothing signed` };
  const atomic = atomicOf(option);
  const usd = usdOf(option); // upto: the authorised maximum, the amount every limit is charged
  const merchant = normCounterparty(new URL(url).host);
  if (/^0x[0-9a-f]{40}$/.test(merchant)) return { status: 'blocked', reason: 'merchant host looks like an address: x402 merchants are identified by their domain' };
  if (maxUsd != null && usd > maxUsd) return { status: 'blocked', reason: `${upto ? 'upto maximum' : 'price'} $${usd} is above max_usd $${maxUsd}` };
  // upto: Permit2 and the pinned proxy must exist on this chain, and Permit2 must be able to move up to the maximum:
  // either an allowance the wallet already has, or a gasless EIP-2612 permit for exactly the maximum when the
  // merchant's facilitator offers eip2612GasSponsoring. Leeway never sends a standing approval for x402.
  let permitNonce = null;
  if (upto) {
    const [p2, proxy] = await Promise.all([client.getCode({ address: PERMIT2 }), client.getCode({ address: UPTO_PROXY })]);
    if (!p2 || p2 === '0x' || !proxy || proxy === '0x') return { status: 'blocked', reason: `Permit2 or the x402 upto proxy (${UPTO_PROXY}) has no code on ${chain}: refused, nothing signed` };
    const allowance = await client.readContract({ address: asset, abi: ERC20_PERMIT2, functionName: 'allowance', args: [account.address, PERMIT2] });
    if (allowance < atomic) {
      if (!req.extensions || typeof req.extensions !== 'object' || !req.extensions[EIP2612_EXT]) return { status: 'blocked', reason: `scheme "upto" pays through Permit2, and Permit2 may not move this wallet's USDC on ${chain} (allowance ${allowance}, maximum ${atomic}); the merchant offers no ${EIP2612_EXT}. Leeway does not send standing approvals for x402: nothing was signed` };
      permitNonce = await client.readContract({ address: asset, abi: ERC20_PERMIT2, functionName: 'nonces', args: [account.address] });
    }
  }
  // the merchant chooses where the money goes: check that address like any other counterparty
  // reputation that cannot be read is unknown, never clean: the payment then needs a human (no grant covers it)
  let flags = [], reputationUnavailable = false;
  try {
    const r = await ctx.addressSecurity(option.payTo);
    if (!r || typeof r !== 'object' || r.unavailable) reputationUnavailable = true;
    else flags = Object.entries(r).filter(([k, v]) => v === '1' && k !== 'contract_address').map(([k]) => k.replace(/_/g, ' '));
  } catch { reputationUnavailable = true; }
  // budget sessions: only x402 passes the exact merchant host a session can match (null: no session may cover this URL)
  const x402Host = sessionHostOf(url);
  const decision = ctx.evaluate({ valueUsd: usd, merchant, flagged: flags.length > 0, reputationUnavailable, parties: [option.payTo], x402: true, x402Host: x402Host || '' });
  if (decision.decision === 'deny') return { status: 'blocked', reason: 'policy denied', policy: decision, ...(flags.length && { pay_to_flags: flags }) };
  // an approval is bound to the scheme (and, for upto, the facilitator the witness names) as well as the amount
  const params = { kind: 'x402', url, payTo: lc(option.payTo), asset: lc(option.asset), amount: atomic.toString(), network: chain, ...(upto && { scheme: 'upto', facilitator: lc(option.extra.facilitatorAddress) }) };
  const what = upto ? `up to $${usd} USDC (upto, charged at the maximum)` : `$${usd} USDC`;
  const g = await gate({ kind: 'x402', params, summary: `Pay ${what} to ${merchant} for ${url}`, valueUsd: usd, policy: decision, verdict: 'OK', approvalId, details: { out: [{ amount: String(usd), symbol: 'USDC', value_usd: usd }], in: [], approvals: permitNonce != null ? [`${usd} USDC → Permit2 (EIP-2612 permit for this payment's maximum only)`] : [], warnings: upto ? ['upto: the merchant decides the final amount, up to this maximum'] : [], risk: `x402 ${option.scheme} on ${chain}, pay-to ${option.payTo} ${reputationUnavailable ? 'reputation unavailable' : 'not flagged'}` }, grantable: false, sessionHost: x402Host });
  if (!g.ok) return g.out;

  // Anything that throws before the signed authorization leaves this process spent nothing: release the reservation.
  let headers, validUntil;
  try {
    const now = Math.floor(Date.now() / 1000);
    validUntil = String(now + Math.min(300, Math.max(10, Number(option.maxTimeoutSeconds) || 60))); // never sign a long-lived authorization
    let payload, extensions;
    if (!upto) {
      // EIP-3009 TransferWithAuthorization, pinned domain (checked against the contract above)
      const authorization = { from: account.address, to: option.payTo, value: atomic.toString(), validAfter: String(now - 30), validBefore: validUntil, nonce: '0x' + randomBytes(32).toString('hex') };
      const signature = await account.signTypedData({
        domain: { name: pin.name, version: pin.version, chainId: CHAINS[chain].id, verifyingContract: asset },
        types: { TransferWithAuthorization: [{ name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' }] },
        primaryType: 'TransferWithAuthorization',
        message: { ...authorization, value: atomic, validAfter: BigInt(authorization.validAfter), validBefore: BigInt(authorization.validBefore) },
      });
      payload = { signature, authorization };
    } else {
      // Permit2 witness transfer: at most `atomic` of the pinned USDC, only to pay_to, only through the pinned proxy,
      // only by the named facilitator, single use (random Permit2 nonce), until validUntil
      const permit2Authorization = {
        from: account.address, permitted: { token: asset, amount: atomic.toString() }, spender: UPTO_PROXY,
        nonce: BigInt('0x' + randomBytes(32).toString('hex')).toString(), deadline: validUntil,
        witness: { to: getAddress(option.payTo), facilitator: getAddress(option.extra.facilitatorAddress), validAfter: String(now - 30) },
      };
      const signature = await account.signTypedData({
        domain: { name: 'Permit2', chainId: CHAINS[chain].id, verifyingContract: PERMIT2 }, types: UPTO_TYPES, primaryType: 'PermitWitnessTransferFrom',
        message: { permitted: { token: asset, amount: atomic }, spender: UPTO_PROXY, nonce: BigInt(permit2Authorization.nonce), deadline: BigInt(validUntil), witness: { ...permit2Authorization.witness, validAfter: BigInt(permit2Authorization.witness.validAfter) } },
      });
      payload = { signature, permit2Authorization };
      if (permitNonce != null) {
        // EIP-2612 permit for Permit2, for exactly the maximum (the proxy requires value == permitted.amount), same deadline
        const permitSig = await account.signTypedData({
          domain: { name: pin.name, version: pin.version, chainId: CHAINS[chain].id, verifyingContract: asset }, types: PERMIT_TYPES, primaryType: 'Permit',
          message: { owner: account.address, spender: PERMIT2, value: atomic, nonce: permitNonce, deadline: BigInt(validUntil) },
        });
        extensions = { [EIP2612_EXT]: { info: { from: account.address, asset, spender: PERMIT2, amount: atomic.toString(), nonce: permitNonce.toString(), deadline: validUntil, signature: permitSig, version: '1' } } };
      }
    }
    headers = version === 2
      ? { 'PAYMENT-SIGNATURE': b64({ x402Version: 2, resource: req.resource, accepted: option, payload, ...(extensions && { extensions }) }) }
      : { 'X-PAYMENT': b64({ x402Version: 1, scheme: 'exact', network: option.network, payload }) };
  } catch (e) {
    releaseClaim(g.claim);
    return { status: 'failed', reason: broadcastReason(e), note: 'the payment could not be signed; nothing was sent and the reservation was released' };
  }
  // Once the signed authorization has left this process, the merchant can settle it until it expires, whatever it
  // answers. So the spend is recorded whether or not the response looks paid: a merchant that answers "failed" and
  // settles anyway cannot make payments invisible to the limits. upto: always recorded at the authorised maximum.
  const spent = (note) => record({ valueUsd: usd, counterparty: merchant, memo: `x402 ${upto ? 'upto ' : ''}${merchant} ${note}`.trim(), grant: g.grant, session: g.session, claim: g.claim });
  const common = { scheme: option.scheme, amount_usd: usd, charged_usd: usd, network: chain, pay_to: option.payTo, approved_by: g.approvedBy ?? 'policy', ...(g.session && { session: g.session }) };
  let paid;
  // the paid request never follows a redirect: the signed authorization goes to the evaluated host only
  const redirectedPaid = (why) => {
    spent(`unconfirmed: merchant redirected the paid request, authorization valid until ${validUntil}`);
    return { status: 'payment_failed', reason: `${why}. The signed authorization was sent only to ${new URL(url).host} (it may still be settled until it expires) and is recorded against the limits`, ...common };
  };
  try { paid = await fetchImpl(url, { headers: { Accept: 'application/json', ...headers }, redirect: 'error', signal: AbortSignal.timeout(30000) }); } catch (e) {
    // redirect: 'error' makes fetch throw on a 3xx: not followed, nothing went to the redirect target
    if (/redirect/i.test(`${e?.message} ${e?.cause?.message ?? ''}`)) return redirectedPaid('merchant redirected the paid request; redirects are not followed');
    spent(`authorization sent, no response (valid until ${validUntil})`); throw e;
  }
  const movedPaid = redirectProblem(url, paid);
  if (movedPaid) return redirectedPaid(movedPaid);
  const receipt = unb64(paid.headers.get('payment-response') || paid.headers.get('x-payment-response') || '');
  const ok = paid.ok && (receipt ? receipt.success !== false : true);
  // upto: the settled amount the merchant reports is information only. It is not provable from here, so the ledger
  // entry, the session, the grant and the daily budget stay charged at the maximum (no reconciliation entry).
  let reported = null;
  if (upto && receipt && /^\d+$/.test(String(receipt.amount ?? ''))) {
    const s = BigInt(receipt.amount);
    reported = s <= atomic ? { settled_reported_usd: Number(s) / 10 ** pin.decimals } : { settled_reported_note: `merchant reported ${receipt.amount} atomic units, above the authorised maximum ${atomic}: ignored` };
  }
  const info = reported?.settled_reported_usd != null ? ` merchant reports $${reported.settled_reported_usd} settled (information only, charged at the $${usd} maximum)` : '';
  spent(ok ? `${upto ? `max $${usd}` : ''}${info} ${receipt?.transaction || ''}`.trim() : `unconfirmed: HTTP ${paid.status}, authorization valid until ${validUntil}`);
  return {
    status: ok ? 'paid' : 'payment_failed', http_status: paid.status, ...common, ...(reported ?? {}),
    receipt, content_type: paid.headers.get('content-type'), body: (await paid.text()).slice(0, 4000),
  };
}
export { NATIVE };
