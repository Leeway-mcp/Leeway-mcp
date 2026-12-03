// Execution: the only code path that signs. Every action runs the same gate:
//   1. simulate on live state   2. policy decision   3. human approval when asked
//   4. sign + broadcast         5. record the spend in the ledger
import { simulateTx, swapQuote, NATIVE } from './onchain.js';
import { assertCanExecute, publicClient, agentAddress, sendCalls, accountMode } from './wallet.js';
import { findTokenized, equityGuard } from './equities.js';
import { createApproval, consume } from './approvals.js';
import { telegramEnabled } from './telegram.js';
import { notifyApproval, webhookEnabled, slackEnabled, discordEnabled, emailEnabled } from './notify.js';
import { decisionLinksEnabled } from './decisions.js';
import { record, reserveSpend, releaseClaim, normCounterparty } from './policy.js';
import { CHAINS } from './data.js';
import { randomBytes } from 'node:crypto';

const lc = (s) => String(s).toLowerCase();
const howToApprove = (id) => [
  telegramEnabled ? 'tap Approve in the Telegram message' : null,
  decisionLinksEnabled() && (slackEnabled() || discordEnabled() || emailEnabled()) ? `open the decision link in the ${[slackEnabled() && 'Slack', discordEnabled() && 'Discord', emailEnabled() && 'email'].filter(Boolean).join(' / ')} message` : null,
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
  const g = await gate({ kind: 'x402', params, summary: `Pay $${usd} USDC to ${merchant} for ${url}`, valueUsd: usd, policy, verdict: 'OK', approvalId, details: { out: [{ amount: String(usd), symbol: 'USDC', value_usd: usd }], in: [], approvals: [], warnings: [], risk: `x402 on ${chain}, pay-to ${option.payTo} not flagged` }, grantable: true });
  if (!g.ok) return g.out;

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
  const spent = (note) => record({ valueUsd: usd, counterparty: merchant, memo: `x402 ${merchant} ${note}`.trim(), grant: g.grant, claim: g.claim });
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
