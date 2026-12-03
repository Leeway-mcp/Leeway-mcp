// Execution: the only code path that signs. Every action runs the same gate:
//   1. simulate on live state   2. policy decision   3. human approval when asked
//   4. sign + broadcast         5. record the spend in the ledger
import { simulateTx, swapQuote, resolveToken, parseUnits, NATIVE } from './onchain.js';
import { assertCanExecute, publicClient, agentAddress, sendCalls, accountMode } from './wallet.js';
import { findTokenized, equityGuard } from './equities.js';
import { createApproval, consume } from './approvals.js';
import { telegramEnabled } from './telegram.js';
import { notifyApproval, webhookEnabled } from './notify.js';
import { record, reserveSpend, releaseClaim, normCounterparty } from './policy.js';
import { CHAINS } from './data.js';
import { randomBytes } from 'node:crypto';

const lc = (s) => String(s).toLowerCase();

// 0.8 on-chain limits (LEEWAY_ONCHAIN_LIMITS=spend-permissions). With the flag off, onchain() is null and
// every path below is exactly the 0.7 one; the module is not even loaded. With it on, USDC spends on the
// permission's chain are funded by the owner's spend permission or routed to owner approval
// (src/onchainFunding.js). `ctx.onchainFunding` lets tests inject a planner (only when the flag is on).
const OL_FLAG = String(process.env.LEEWAY_ONCHAIN_LIMITS ?? 'off').trim().toLowerCase();
const OL_ON = !['', 'off', 'false', '0'].includes(OL_FLAG);
let olDefault = null;
async function onchain(ctx) {
  if (!OL_ON) return null;
  if (ctx.onchainFunding) return ctx.onchainFunding;
  olDefault ??= import('./onchainFunding.js').then((m) => m.defaultFunding());
  return olDefault;
}
const olBlocked = (ol, f) => ({ status: 'blocked', reason: `on-chain limits: ${f.reason}`, onchain: ol.view(f), next: 'LEEWAY_SP_FALLBACK=block: spends the on-chain permission does not cover are refused. The owner can pay directly.' });
const howToApprove = (id) => [
  telegramEnabled ? 'tap Approve in the Telegram message' : null,
  webhookEnabled() ? 'use the approval notification (webhook)' : null,
  `run \`npx leeway-mcp approve ${id}\``,
  'or POST /approvals/' + id + '/approve on the admin endpoint',
].filter(Boolean).join(', ');

// What the owner sees in the approval message: assets out / in, allowances granted, risk.
const side = (sim, dir) => (sim?.asset_changes || []).filter((x) => x.direction === dir).map(({ amount, symbol, value_usd }) => ({ amount, symbol, value_usd }));
const simDetails = (sim, risk) => ({
  out: side(sim, 'out'), in: side(sim, 'in'),
  approvals: (sim?.approvals || []).map((a) => (a.type === 'all_nfts' ? `all NFTs of ${a.collection} → ${a.operator}` : `${a.amount} ${a.symbol} → ${a.spender}`)),
  warnings: (sim?.warnings || []).map((w) => w.message),
  risk: risk ?? sim?.verdict ?? null,
});

async function gate({ kind, params, summary, valueUsd, policy, verdict, approvalId, details = {}, grantable = false }) {
  if (approvalId) {
    const why = consume(approvalId, params);
    if (why) return { ok: false, out: { status: 'blocked', reason: why } };
    return { ok: true, approvedBy: approvalId };
  }
  if (policy.decision === 'deny') return { ok: false, out: { status: 'blocked', reason: 'policy denied', policy } };
  let needsHuman = policy.decision === 'needs_approval' || verdict === 'REVIEW' || verdict === 'NEEDS_APPROVAL';
  if (!needsHuman && valueUsd > 0) {
    // Allowed at evaluation time: re-check against the ledger plus every in-flight spend (this and other
    // processes) and reserve it, atomically, right before signing. Parallel requests that each fit the
    // remaining budget on their own cannot all pass; a covering grant's room is reserved the same way.
    const r = reserveSpend(policy, valueUsd);
    if (r.claim) return { ok: true, claim: r.claim, ...(r.grant && { grant: r.grant, approvedBy: `grant:${r.grant}` }) };
    if (r.policy.decision === 'deny') return { ok: false, out: { status: 'blocked', reason: 'policy denied', policy: r.policy } };
    policy = { ...r.policy, reasons: [...r.policy.reasons, policy.grant ? `grant ${policy.grant} no longer covers this spend` : 'other spends in flight changed the decision'] };
    needsHuman = true;
  }
  if (!needsHuman) return { ok: true };
  const reasons = [...policy.reasons, ...(verdict === 'REVIEW' ? ['simulation raised warnings'] : [])];
  // swaps carry a grant scope (kyberswap:<chain>:<sellToken>): a grant made from this approval covers only that
  const a = createApproval({ kind, params, summary, valueUsd, reasons, counterparty: policy.counterparty || null, grantScope: policy.grantScope || null, grantable });
  const notified = await notifyApproval({ ...a, details });
  return { ok: false, out: { status: 'pending_approval', approval_id: a.id, expires_at: a.expires_at, reasons, notified_via: notified, next: `Ask the owner to approve (${howToApprove(a.id)}), then call this tool again with the same arguments and approval_id: "${a.id}". Do not retry without it.` } };
}

/** send_transaction: any call or transfer from the agent (EOA or smart account). */
export async function executeTx(ctx, { chain, to, data = '0x', valueWei = 0n, approvalId }) {
  assertCanExecute(chain);
  const from = await agentAddress(chain);
  const params = { kind: 'tx', chain, to: lc(to), data: lc(data || '0x'), value: valueWei.toString() };
  const ol = await onchain(ctx);
  if (ol) return executeTxFunded(ctx, ol, { chain, from, to, data, valueWei, approvalId, params });
  const sim = await simulateTx(ctx, { chain, from, to, data, valueWei });
  if (['WILL_REVERT', 'DO_NOT_SIGN'].includes(sim.verdict)) return { status: 'blocked', reason: sim.verdict, simulation: sim };
  const summary = `${sim.method} → ${to} on ${chain}` + (sim.value_out_usd ? `, sends $${sim.value_out_usd}` : '');
  // a grant from this approval would cover any call to `to`; only plain transfers name the real recipient
  const g = await gate({ kind: 'tx', params, summary, valueUsd: sim.value_out_usd, policy: sim.policy, verdict: sim.verdict, approvalId, details: simDetails(sim), grantable: params.data === '0x' });
  if (!g.ok) return { ...g.out, simulation: sim };
  let sent;
  try { [sent] = await sendCalls(chain, [{ to, data, valueWei }]); } catch (e) { releaseClaim(g.claim); throw e; }
  if (sim.value_out_usd) record({ valueUsd: sim.value_out_usd, counterparty: sim.policy?.counterparty || lc(to), memo: `tx ${sent.hash || sent.user_op_hash} on ${chain}`, grant: g.grant, claim: g.claim });
  return { status: 'sent', ...sent, from, account_mode: accountMode, asset_changes: sim.asset_changes, value_usd: sim.value_out_usd, approved_by: g.approvedBy ?? 'policy' };
}

/** USDC transfer(to, value) on the permission's chain -> the pull it needs; anything else -> null (0.7 path). */
function transferOf(ol, chain, to, data, valueWei) {
  if (valueWei !== 0n || !ol.covers(chain, to)) return null;
  const d = String(data || '').toLowerCase();
  if (!d.startsWith('0xa9059cbb') || d.length !== 138) return null;
  return { recipient: '0x' + d.slice(34, 74), amount: BigInt('0x' + d.slice(74, 138)) };
}

/**
 * send_transaction with on-chain limits on. Same gate as executeTx; a USDC transfer is funded by the
 * permission ([approveWithSignature?, spend, transfer], simulated together first) or goes to the owner.
 */
async function executeTxFunded(ctx, ol, { chain, from, to, data, valueWei, approvalId, params }) {
  const t = transferOf(ol, chain, to, data, valueWei);
  let f = t ? await ol.plan({ chain, token: to, amount: t.amount, spender: from }) : null;
  if (t && lc(t.recipient) === lc(f?.account || f?.permission?.account || '')) f = null; // paying the owner back: never funded by the owner's permission
  if (f?.route === 'block') return olBlocked(ol, f);
  const funded = f?.route === 'permission';
  const sim = await simulateTx(ctx, { chain, from, to, data, valueWei, ...(funded && { preCalls: f.calls, funding: ol.simFunding(f) }) });
  // not covered and the agent wallet cannot pay it yet: still ask the owner (approving never signs an unsimulated
  // call: the approved retry is simulated again and blocked if it would still revert)
  const askAnyway = f?.route === 'approval' && sim.verdict === 'WILL_REVERT' && !approvalId;
  if (['WILL_REVERT', 'DO_NOT_SIGN'].includes(sim.verdict) && !askAnyway) return { status: 'blocked', reason: sim.verdict, simulation: sim, ...(f && { onchain: ol.view(f) }) };
  let policy = sim.policy, valueUsd = sim.value_out_usd;
  if (f?.route === 'approval') ({ policy, valueUsd } = ol.fallbackPolicy(ctx, f, { policy, valueUsd, recipient: to, parties: [t.recipient], reverted: sim.status === 'reverted' }));
  const summary = `${sim.method} → ${to} on ${chain}` + (valueUsd ? `, sends $${valueUsd}` : '') + (funded ? ', from your wallet via the on-chain permission' : '');
  const g = await gate({ kind: 'tx', params, summary, valueUsd, policy, verdict: sim.verdict, approvalId, details: { ...simDetails(sim), ...(f && { onchain: ol.note(f) }) }, grantable: params.data === '0x' && !f });
  if (!g.ok) return { ...g.out, simulation: sim, ...(f && { onchain: ol.view(f) }) };
  let calls = [{ to, data, valueWei }];
  if (funded) {
    const again = await ol.recheck(f, from);
    if (!again.ok) { releaseClaim(g.claim); return { status: 'blocked', reason: `on-chain allowance changed before sending: ${again.reason}`, onchain: ol.view(f), next: 'Nothing was sent. Call again without approval_id: the spend will be routed to the owner.' }; }
    calls = [...again.plan.calls, ...calls];
  }
  let results;
  try { results = await ol.send(chain, calls); } catch (e) { releaseClaim(g.claim); throw e; }
  const done = settle(results, calls, funded ? f.calls.length : 0);
  if (!done.ok) { releaseClaim(g.claim); return { status: 'failed', ...done.out, ...(f && { onchain: ol.view(f) }) }; }
  const sent = done.last;
  if (valueUsd) record({ valueUsd, counterparty: policy?.counterparty || lc(to), memo: `tx ${sent.hash || sent.user_op_hash} on ${chain}${funded ? ' (spend permission)' : ''}`, grant: g.grant, claim: g.claim, ...(funded && { funding: ol.ledgerMeta(f) }) });
  return { status: 'sent', ...sent, from, account_mode: accountMode, asset_changes: sim.asset_changes, value_usd: valueUsd, approved_by: g.approvedBy ?? 'policy', ...(f && { onchain: ol.view(f) }), ...(results.length > 1 && { steps: results }) };
}

/**
 * Outcome of a funded batch. Smart mode: one atomic UserOperation, so a revert changed nothing. EOA mode:
 * one transaction per call, stopping at the first that did not confirm. If the pull confirmed and the payment
 * did not, the pulled USDC stays in the agent wallet (reported as pulled_unspent; reconciliation shows it).
 */
function settle(results, calls, pulls) {
  const last = results.at(-1);
  if (accountMode === 'smart') return last.onchain_status === 'reverted' ? { ok: false, out: { step: 'batch', result: last, note: 'the user operation reverted as a whole: nothing changed, nothing was pulled' } } : { ok: true, last };
  if (results.length === calls.length && last.onchain_status !== 'reverted') return { ok: true, last };
  const failedAt = results.length - 1;
  const pulled = pulls > 0 && failedAt >= pulls;
  return { ok: false, out: { step: failedAt < pulls ? 'pull' : 'payment', results, ...(pulled && { pulled_unspent: true }), note: pulled ? 'EOA mode is not atomic: the USDC was pulled from the owner wallet but the payment did not confirm. It is in the agent wallet; nothing was paid' : 'the pull did not confirm: nothing was paid' } };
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
  // on-chain limits: selling USDC on the permission's chain pulls it from the owner first (same batch)
  const ol = await onchain(ctx);
  let f = null;
  if (ol) {
    const tin = await resolveToken(ctx, chain, sell);
    f = tin.native ? null : await ol.plan({ chain, token: tin.address, amount: parseUnits(amount, tin.decimals), spender: sender });
    if (f?.route === 'block') return olBlocked(ol, f);
  }
  const funded = f?.route === 'permission';
  const q = await swapQuote(ctx, { chain, sell, buy, amount, slippageBps, sender, ...(funded && { fundingCalls: f.calls, funding: ol.simFunding(f) }) });
  const askAnyway = f?.route === 'approval' && !approvalId && q.simulation?.status === 'reverted' && q.checks.filter((c) => c.status === 'fail').every((c) => c.check === 'simulation');
  if ((q.verdict === 'DO_NOT_SWAP' || q.simulation?.status !== 'success') && !askAnyway) {
    const sim = q.simulation;
    const reason = sim?.status === 'reverted' ? `simulation reverts: ${sim.revert_reason}${sim.hint ? ` (${sim.hint})` : ''}` : sim?.note || q.verdict;
    return { status: 'blocked', reason, plan: q.plan, quote: q, ...(f && { onchain: ol.view(f) }) };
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
  if (ol) return executeSwapFunded(ctx, ol, f, { chain, sell, buy, amount, slippageBps, sender, approvalId, params, q, policy, equity, stock });
  const steps = q.plan?.length > 1 ? `approve exactly ${q.plan[0].amount} ${q.plan[0].symbol}, then swap` : 'swap';
  const g = await gate({ kind: 'swap', params, summary: `Swap ${amount} ${q.sell.symbol} → ≥${q.buy.min_out} ${q.buy.symbol} on ${chain} via ${q.route.aggregator} (${steps}${accountMode === 'smart' ? ', atomic' : ''})`, valueUsd: q.value_in_usd, policy, verdict: q.verdict === 'REVIEW' ? 'REVIEW' : 'OK', approvalId, details: simDetails(q.simulation, `${q.verdict}${q.token_risk ? `, token risk ${q.token_risk.risk_score}/100` : ''}`), grantable: !stock });
  if (!g.ok) return { ...g.out, plan: q.plan, ...(equity && { equity }), quote: q };
  // rebuild right before sending so the route is fresh; min_out still protects the trade
  const fresh = await swapQuote(ctx, { chain, sell, buy, amount, slippageBps, sender, includeTx: true }).catch((e) => { releaseClaim(g.claim); throw e; });
  // the rebuilt route must simulate cleanly and grant no allowance beyond its own exact approve
  const tx = fresh.simulation?.status === 'success' && !fresh.simulation.granted_allowances?.length ? fresh.tx : null;
  if (!tx) { releaseClaim(g.claim); return { status: 'blocked', reason: 'could not rebuild a route that simulates cleanly', plan: fresh.plan, quote: fresh }; }
  const calls = [
    ...(fresh.approve_tx ? [{ to: fresh.approve_tx.to, data: fresh.approve_tx.data, valueWei: 0n }] : []),
    { to: tx.to, data: tx.data, valueWei: BigInt(tx.value) },
  ];
  let results;
  try { results = await sendCalls(chain, calls); } catch (e) { releaseClaim(g.claim); throw e; }
  const last = results.at(-1);
  // nothing was spent: give a reserved grant's room back
  if ((accountMode === 'eoa' && calls.length > 1 && results.length === 1) || last.onchain_status === 'reverted') releaseClaim(g.claim);
  if (accountMode === 'eoa' && calls.length > 1 && results.length === 1) return { status: 'failed', step: 'approve', approve: results[0], note: 'the exact approve did not confirm; the swap was not sent' };
  if (last.onchain_status === 'reverted') return { status: 'failed', step: 'swap', result: last, ...(accountMode === 'eoa' && calls.length > 1 && { note: 'the swap reverted after the exact approve was mined; that allowance only covers this amount' }), ...(accountMode === 'smart' && { note: 'the user operation reverted as a whole: nothing changed' }) };
  record({ valueUsd: q.value_in_usd ?? 0, counterparty: policy.counterparty || q.route?.aggregator, memo: `swap ${last.hash || last.user_op_hash} on ${chain}`, grant: g.grant, claim: g.claim });
  return { status: 'sent', ...last, ...(results.length > 1 && { approve: results[0] }), account_mode: accountMode, plan: fresh.plan, sold: q.sell, bought_min: q.buy.min_out, symbol: q.buy.symbol, ...(equity && { equity }), approved_by: g.approvedBy ?? 'policy' };
}

/**
 * execute_swap with on-chain limits on, after the quote and the equity guardrails. Selling USDC covered by
 * the permission: [approveWithSignature?, spend, approve exact?, swap], simulated together, one atomic
 * UserOperation in smart mode. Not covered: owner approval, then the 0.7 swap from the agent wallet.
 */
async function executeSwapFunded(ctx, ol, f, { chain, sell, buy, amount, slippageBps, sender, approvalId, params, q, policy, equity, stock }) {
  const funded = f?.route === 'permission';
  let valueUsd = q.value_in_usd;
  if (f?.route === 'approval') ({ policy, valueUsd } = ol.fallbackPolicy(ctx, f, { policy, valueUsd, merchant: 'kyberswap' }));
  const steps = (funded ? `pull ${amount} ${q.sell.symbol} from your wallet via the on-chain permission, ` : '') + (q.plan?.length > 1 ? `approve exactly ${q.plan[0].amount} ${q.plan[0].symbol}, then swap` : 'swap');
  const g = await gate({ kind: 'swap', params, summary: `Swap ${amount} ${q.sell.symbol} → ≥${q.buy.min_out} ${q.buy.symbol} on ${chain} via ${q.route.aggregator} (${steps}${accountMode === 'smart' ? ', atomic' : ''})`, valueUsd, policy, verdict: q.verdict === 'REVIEW' ? 'REVIEW' : 'OK', approvalId, details: { ...simDetails(q.simulation, `${q.verdict}${q.token_risk ? `, token risk ${q.token_risk.risk_score}/100` : ''}`), ...(f && { onchain: ol.note(f) }) }, grantable: !stock && !f });
  if (!g.ok) return { ...g.out, plan: q.plan, ...(equity && { equity }), quote: q, ...(f && { onchain: ol.view(f) }) };
  let pull = [];
  if (funded) {
    const again = await ol.recheck(f, sender);
    if (!again.ok) { releaseClaim(g.claim); return { status: 'blocked', reason: `on-chain allowance changed before sending: ${again.reason}`, onchain: ol.view(f), next: 'Nothing was sent. Call again without approval_id: the swap will be routed to the owner.' }; }
    pull = again.plan.calls;
  }
  // rebuild right before sending so the route is fresh; min_out still protects the trade
  const fresh = await swapQuote(ctx, { chain, sell, buy, amount, slippageBps, sender, includeTx: true, ...(funded && { fundingCalls: pull, funding: ol.simFunding(f) }) }).catch((e) => { releaseClaim(g.claim); throw e; });
  const tx = fresh.simulation?.status === 'success' && !fresh.simulation.granted_allowances?.length ? fresh.tx : null;
  if (!tx) { releaseClaim(g.claim); return { status: 'blocked', reason: 'could not rebuild a route that simulates cleanly', plan: fresh.plan, quote: fresh, ...(f && { onchain: ol.view(f) }) }; }
  const calls = [
    ...pull,
    ...(fresh.approve_tx ? [{ to: fresh.approve_tx.to, data: fresh.approve_tx.data, valueWei: 0n }] : []),
    { to: tx.to, data: tx.data, valueWei: BigInt(tx.value) },
  ];
  let results;
  try { results = await ol.send(chain, calls); } catch (e) { releaseClaim(g.claim); throw e; }
  const done = settle(results, calls, pull.length);
  if (!done.ok) { releaseClaim(g.claim); return { status: 'failed', ...done.out, ...(f && { onchain: ol.view(f) }) }; }
  const last = done.last;
  record({ valueUsd: q.value_in_usd ?? f?.amountUsd ?? 0, counterparty: policy.counterparty || q.route?.aggregator, memo: `swap ${last.hash || last.user_op_hash} on ${chain}${funded ? ' (spend permission)' : ''}`, grant: g.grant, claim: g.claim, ...(funded && { funding: ol.ledgerMeta(f) }) });
  return { status: 'sent', ...last, ...(results.length > 1 && { steps: results }), account_mode: accountMode, plan: fresh.plan, sold: q.sell, bought_min: q.buy.min_out, symbol: q.buy.symbol, ...(equity && { equity }), approved_by: g.approvedBy ?? 'policy', ...(f && { onchain: ol.view(f) }) };
}

/* ---------------- x402 ---------------- */
// Payment networks we can settle on (EIP-3009 USDC); execution must also be enabled for the chain.
const X402_NETWORKS = { base: 'base', 'eip155:8453': 'base', 'base-sepolia': 'base-sepolia', 'eip155:84532': 'base-sepolia' };
const USDC = { base: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', 'base-sepolia': '0x036cbd53842c5426634e7929541ec2318f3dcf7e' };
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64');
const unb64 = (s) => { try { return JSON.parse(Buffer.from(s, 'base64').toString('utf8')); } catch { return null; } };
const ERC20_META = [
  { type: 'function', name: 'name', stateMutability: 'view', inputs: [], outputs: [{ type: 'string' }] },
  { type: 'function', name: 'version', stateMutability: 'view', inputs: [], outputs: [{ type: 'string' }] },
  { type: 'function', name: 'decimals', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint8' }] },
];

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
const supportedOption = (o) => o?.scheme === 'exact' && X402_NETWORKS[o.network] && lc(o.asset) === USDC[X402_NETWORKS[o.network]];
const atomicAmount = (o) => o.amount ?? o.maxAmountRequired; // v2: amount, v1: maxAmountRequired

/** x402_quote: request a URL and, if it answers 402, list its payment options and the policy decision. Never pays. */
export async function quoteX402(ctx, { url, fetchImpl = fetch }) {
  const res = await fetchImpl(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(12000) });
  if (res.status !== 402) return { url, status: res.status, paywalled: false };
  const req = await readPaymentRequired(res);
  if (!req) return { url, status: 402, paywalled: true, x402_version: null, options: [], policy: null, error: 'the 402 response carried no readable payment requirements (neither a PAYMENT-REQUIRED header nor a JSON body with accepts)' };
  const options = req.accepts.filter((a) => a && typeof a === 'object').map((a) => {
    const raw = atomicAmount(a);
    const atomic = /^\d+$/.test(String(raw ?? '')) ? String(raw) : null;
    // only USDC on a network x402_pay settles on is priced (6 decimals); other assets are listed unpriced
    const payable = Boolean(supportedOption(a));
    return { scheme: a.scheme, network: a.network, asset: a.asset, pay_to: a.payTo, amount_atomic: atomic, amount_usd: payable && atomic ? Number(atomic) / 1e6 : null, payable, description: a.description ?? req.resource?.description };
  });
  const cheapest = options.filter((o) => o.amount_usd != null).sort((a, b) => a.amount_usd - b.amount_usd)[0];
  const merchant = normCounterparty(new URL(url).host);
  return { url, status: 402, paywalled: true, x402_version: req.x402Version, options, policy: cheapest ? ctx.evaluate({ valueUsd: cheapest.amount_usd, merchant }) : null };
}

/** x402_pay: fetch a paywalled URL, pay it in USDC if policy allows, return the content. */
export async function payX402(ctx, { url, maxUsd, approvalId, fetchImpl = fetch }) {
  const first = await fetchImpl(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(15000) });
  if (first.status !== 402) return { status: 'free', http_status: first.status, body: (await first.text()).slice(0, 4000) };
  const req = await readPaymentRequired(first);
  if (!req?.accepts?.length) return { status: 'blocked', reason: '402 response had no payment requirements' };
  const version = req.x402Version === 2 ? 2 : 1;
  const option = req.accepts.find(supportedOption);
  if (!option) return { status: 'blocked', reason: `no supported payment option (need scheme "exact", USDC on Base or Base Sepolia); offered: ${req.accepts.map((o) => `${o.scheme}/${o.network}`).join(', ')}` };
  const chain = X402_NETWORKS[option.network];
  const account = assertCanExecute(chain);
  const client = publicClient(chain);
  const [name, ver, decimals] = await Promise.all(ERC20_META.map((f) => client.readContract({ address: option.asset, abi: ERC20_META, functionName: f.name })));
  const atomic = BigInt(atomicAmount(option));
  const usd = Number(atomic) / 10 ** Number(decimals);
  const merchant = normCounterparty(new URL(url).host);
  if (/^0x[0-9a-f]{40}$/.test(merchant)) return { status: 'blocked', reason: 'merchant host looks like an address: x402 merchants are identified by their domain' };
  if (maxUsd != null && usd > maxUsd) return { status: 'blocked', reason: `price $${usd} is above max_usd $${maxUsd}` };
  // the merchant chooses where the money goes: check that address like any other counterparty
  let flags = [];
  try { flags = Object.entries((await ctx.addressSecurity(option.payTo)) || {}).filter(([k, v]) => v === '1' && k !== 'contract_address').map(([k]) => k.replace(/_/g, ' ')); } catch { /* reputation service down: limits still apply */ }
  const policy = ctx.evaluate({ valueUsd: usd, merchant, flagged: flags.length > 0, parties: [option.payTo] });
  if (policy.decision === 'deny') return { status: 'blocked', reason: 'policy denied', policy, ...(flags.length && { pay_to_flags: flags }) };
  const params = { kind: 'x402', url, payTo: lc(option.payTo), asset: lc(option.asset), amount: atomic.toString(), network: chain };
  const ol = await onchain(ctx);
  if (ol) return payX402Funded(ctx, ol, { name, ver, url, req, option, version, chain, account, atomic, usd, merchant, policy, params, approvalId, fetchImpl });
  const g = await gate({ kind: 'x402', params, summary: `Pay $${usd} USDC to ${merchant} for ${url}`, valueUsd: usd, policy, verdict: 'OK', approvalId, details: { out: [{ amount: String(usd), symbol: 'USDC', value_usd: usd }], in: [], approvals: [], warnings: [], risk: `x402 on ${chain}, pay-to ${option.payTo} not flagged` }, grantable: true });
  if (!g.ok) return g.out;
  return signAndPay({ name, ver, url, req, option, version, chain, account, atomic, usd, merchant, g, fetchImpl });
}

/**
 * x402_pay with on-chain limits on. The merchant settles an EIP-3009 authorization signed by the agent
 * EOA, so the pull and the payment cannot be one atomic operation. Safest available order: dry-run the
 * pull, gate, pull exactly the price into the payer (smart mode: [approveWithSignature?, spend, transfer to
 * the EOA] as one UserOperation; EOA mode: the spend transaction), wait until it is confirmed, and only then
 * sign the authorization (valid for at most 5 minutes) for exactly that amount.
 */
async function payX402Funded(ctx, ol, { name, ver, url, req, option, version, chain, account, atomic, usd, merchant, policy, params, approvalId, fetchImpl }) {
  const spender = await agentAddress(chain);
  const f = await ol.plan({ chain, token: option.asset, amount: atomic, spender });
  if (f?.route === 'block') return olBlocked(ol, f);
  let pol = policy;
  if (f?.route === 'approval') ({ policy: pol } = ol.fallbackPolicy(ctx, f, { policy, valueUsd: usd, merchant, parties: [option.payTo] }));
  const funded = f?.route === 'permission';
  const g = await gate({ kind: 'x402', params, summary: `Pay $${usd} USDC to ${merchant} for ${url}${funded ? ', from your wallet via the on-chain permission' : ''}`, valueUsd: usd, policy: pol, verdict: 'OK', approvalId, details: { out: [{ amount: String(usd), symbol: 'USDC', value_usd: usd }], in: [], approvals: [], warnings: [], risk: `x402 on ${chain}, pay-to ${option.payTo} not flagged`, ...(f && { onchain: ol.note(f) }) }, grantable: !f });
  if (!g.ok) return { ...g.out, ...(f && { onchain: ol.view(f) }) };
  const pay = (extra) => signAndPay({ name, ver, url, req, option, version, chain, account, atomic, usd, merchant, g, fetchImpl, ...extra });
  if (!funded) return { ...(await pay({})), ...(f && { onchain: ol.view(f) }) };
  const again = await ol.recheck(f, spender);
  if (!again.ok) { releaseClaim(g.claim); return { status: 'blocked', reason: `on-chain allowance changed before paying: ${again.reason}`, onchain: ol.view(f), next: 'Nothing was paid. Call again without approval_id: the payment will be routed to the owner.' }; }
  const toPayer = lc(spender) === lc(account.address) ? [] : [{ to: option.asset, data: '0xa9059cbb' + account.address.slice(2).toLowerCase().padStart(64, '0') + atomic.toString(16).padStart(64, '0'), valueWei: 0n }];
  const calls = [...again.plan.calls, ...toPayer];
  let results;
  try { results = await ol.send(chain, calls); } catch (e) { releaseClaim(g.claim); throw e; }
  const confirmed = results.length === (accountMode === 'smart' ? 1 : calls.length) && results.every((r) => r.onchain_status === 'confirmed');
  if (!confirmed) { releaseClaim(g.claim); return { status: 'failed', step: 'pull', results, note: 'the pull from the owner wallet did not confirm, so no payment authorization was signed', onchain: ol.view(f) }; }
  return { ...(await pay({ funding: ol.ledgerMeta(f) })), onchain: ol.view(f), pull: results.at(-1) };
}

/** Signs the EIP-3009 authorization (domain read from the token), sends it to the merchant, records the spend. */
async function signAndPay({ name, ver, url, req, option, version, chain, account, atomic, usd, merchant, g, fetchImpl, funding }) {
  // EIP-3009 TransferWithAuthorization, domain read from the token contract itself
  const now = Math.floor(Date.now() / 1000);
  const authorization = {
    from: account.address, to: option.payTo, value: atomic.toString(),
    validAfter: String(now - 30), validBefore: String(now + Math.min(300, Math.max(10, Number(option.maxTimeoutSeconds) || 60))), // never sign a long-lived authorization
    nonce: '0x' + randomBytes(32).toString('hex'),
  };
  const signature = await account.signTypedData({
    domain: { name, version: ver, chainId: CHAINS[chain].id, verifyingContract: option.asset },
    types: { TransferWithAuthorization: [{ name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' }] },
    primaryType: 'TransferWithAuthorization',
    message: { ...authorization, value: atomic, validAfter: BigInt(authorization.validAfter), validBefore: BigInt(authorization.validBefore) },
  });
  const payload = { signature, authorization };
  const headers = version === 2
    ? { 'PAYMENT-SIGNATURE': b64({ x402Version: 2, resource: req.resource, accepted: option, payload }) }
    : { 'X-PAYMENT': b64({ x402Version: 1, scheme: 'exact', network: option.network, payload }) };
  // Once the signed authorization has left this process, the merchant can settle it until validBefore,
  // whatever it answers. So the spend is recorded whether or not the response looks paid: a merchant
  // that answers "failed" and settles anyway cannot make payments invisible to the limits.
  const spent = (note) => record({ valueUsd: usd, counterparty: merchant, memo: `x402 ${merchant} ${note}`.trim(), grant: g.grant, claim: g.claim, ...(funding && { funding }) });
  let paid;
  try { paid = await fetchImpl(url, { headers: { Accept: 'application/json', ...headers }, signal: AbortSignal.timeout(30000) }); } catch (e) { spent(`authorization sent, no response (valid until ${authorization.validBefore})`); throw e; }
  const receipt = unb64(paid.headers.get('payment-response') || paid.headers.get('x-payment-response') || '');
  const ok = paid.ok && (receipt ? receipt.success !== false : true);
  spent(ok ? receipt?.transaction || '' : `unconfirmed: HTTP ${paid.status}, authorization valid until ${authorization.validBefore}`);
  return {
    status: ok ? 'paid' : 'payment_failed', http_status: paid.status, amount_usd: usd, network: chain, pay_to: option.payTo,
    receipt, approved_by: g.approvedBy ?? 'policy', content_type: paid.headers.get('content-type'), body: (await paid.text()).slice(0, 4000),
  };
}
export { NATIVE };
