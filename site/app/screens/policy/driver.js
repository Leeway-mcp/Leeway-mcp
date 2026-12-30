// The Policy Builder's simulator, on leeway-mcp's own modules. Platform-free: the screen runs it on the browser bundle
// (site/app/engine/leeway-engine.js, see sim.js) and the export round-trip test runs the very same code on server/src in
// a child process started with the exported configuration (test/roundtrip-child.mjs). Every verdict and every reason is
// what policy.js / approvals.js answer; this file only strings the calls together the way the server does:
//
//   an x402 payment    execute.js payX402: evaluate({ valueUsd, merchant, parties: [payTo], recipients: [], x402: true,
//                      x402Host, action: x402Action }) with the pinned USDC of the chain (data.js X402_USDC)
//   a token transfer   onchain.js checkTx: evaluate({ valueUsd, recipient, parties, screen, lookalike, recipients,
//                      called, movesValue, action: txAction }) for an ERC-20 transfer() or a native transfer
//   then, as execute.js gate() does with the decision:
//     allow            reserveSpend() then record() (a session that covered it is charged)
//     needs_approval   createApproval() and the approval_requested event: held for the owner
//     deny             refused, nothing recorded
//
// Not modelled (said on screen): signing and sending, the transaction simulation, reputation lookups (taken as clean),
// the spend radar (radar.js), price feeds (the USD value is given). Nothing is signed or sent and no money exists.
//
// api: { P: policy.js, A: approvals.js, D: data.js, setNow(ms), env (the LEEWAY_* settings in force, for the checks
// before the policy), precheck?(action) (the round-trip child answers it from the server's own profiles.js tool list and
// signers/index.js gate; else precheck(env) below) }.

export const DAY_MS = 86_400_000;
export const HOUR_MS = 3_600_000;
export const MIN_MS = 60_000;
/** The sample day: 09:00 UTC on a fixed date, so a run never depends on the device clock. */
export const SIM_START = Date.UTC(2026, 11, 24, 9);
// the ERC-20 transfer(address,uint256) selector (onchain.js SEL_TRANSFER)
const SEL_TRANSFER = '0xa9059cbb';

const round2 = (n) => Math.round(n * 100) / 100;
const lc = (s) => String(s ?? '').toLowerCase();

/** The pinned x402 asset of a chain (data.js X402_USDC), or null when x402 does not settle there. */
export function pinOf(D, chain) {
  const p = D.X402_USDC[chain];
  return p ? { address: lc(p.address), symbol: lc(D.pinSymbol(p)) } : null;
}

/** The arguments the server passes to policy.js evaluate() for this action (see the top of the file). */
export function evalArgs(D, a, now) {
  const usd = Number(a.usd) || 0;
  if (a.kind === 'x402') {
    const pin = pinOf(D, a.chain);
    const host = lc(a.host).replace(/\.+$/, '');
    return {
      valueUsd: usd, merchant: host, parties: [a.payTo], recipients: [], x402: true, x402Host: host, now,
      action: { type: 'x402', chain: a.chain, assets: pin ? [pin.symbol, pin.address] : [], protocol: 'x402' },
    };
  }
  if (a.kind === 'swap') {
    // onchain.js swap: the sold value, merchant kyberswap, a grant scope for the sold token, the swap action
    const side = (x) => (x === 'native' ? ['native', lc(D.CHAINS[a.chain]?.symbol || 'native')] : D.X402_USDC_ONLY[a.chain] ? [lc(D.X402_USDC_ONLY[a.chain]), 'usdc'] : ['usdc']);
    const sell = side(a.sell || 'usdc'), buy = side(a.buy || 'native');
    return { valueUsd: usd, merchant: 'kyberswap', grantScope: `kyberswap:${a.chain}:${sell[0]}`, now, action: { type: 'swap', chain: a.chain, slippageBps: a.slippageBps ?? 50, assets: [...new Set([...sell, ...buy])] } };
  }
  // a transfer: USDC (an ERC-20 transfer() to the token contract) or the chain's native coin
  const to = a.to;
  if (a.asset === 'native') {
    const sym = lc(D.CHAINS[a.chain]?.symbol || 'native');
    return { valueUsd: usd, recipient: to, merchant: '', parties: [to], screen: [to], lookalike: [to], recipients: [to], called: [], movesValue: usd > 0, now, action: { type: 'transfer', chain: a.chain, assets: ['native', sym] } };
  }
  const token = D.X402_USDC_ONLY[a.chain] ? lc(D.X402_USDC_ONLY[a.chain]) : null;
  return {
    valueUsd: usd, recipient: to, merchant: '', parties: [to], screen: [to], lookalike: [to], recipients: [to], called: token ? [token] : [], movesValue: usd > 0, now,
    action: { type: 'transfer', chain: a.chain, ...(token && { contract: token, method: SEL_TRANSFER }), assets: token ? [token, 'usdc'] : ['usdc'] },
  };
}

// what an approval is bound to (approvals.js hashes these): the action itself
const paramsOf = (a) => (a.kind === 'x402' ? { kind: 'x402', host: lc(a.host), payTo: a.payTo, chain: a.chain, amount: a.usd }
  : a.kind === 'swap' ? { kind: 'swap', chain: a.chain, sell: a.sell || 'usdc', buy: a.buy || 'native', amount: a.usd }
  : { kind: 'transfer', to: a.to, chain: a.chain, asset: a.asset || 'usdc', amount: a.usd });
const summaryOf = (a) => (a.kind === 'x402' ? `x402 payment of $${round2(a.usd)} to ${lc(a.host)}`
  : a.kind === 'swap' ? `swap of $${round2(a.usd)} on ${a.chain}`
  : `transfer of $${round2(a.usd)} ${a.asset === 'native' ? 'in the native coin' : 'USDC'} to ${a.to} on ${a.chain}`);

// What stops an action before the policy is asked (execute.js payX402 / onchain.js: the signer check runs first):
// the tool is not in the agent's tool list (profiles.js), or Leeway does not sign on that chain (wallet.js execution,
// signers/index.js assertSignerReady; the texts are the server's own). `env`: the settings in force.
const PROFILE_MONEY = { readonly: [], payments: ['x402_pay'], full: ['x402_pay', 'send_transaction', 'execute_swap'] };
export const MONEY_TOOL = Object.freeze({ x402: 'x402_pay', transfer: 'send_transaction', swap: 'execute_swap' });
export const toolRefusal = (tool, source) => ({ verdict: 'refused', source: 'tools', reasons: [`the agent has no ${tool} tool (${source})`], line: `${tool} is not one of the agent's tools: it cannot try this` });
export const executionRefusal = (m) => ({ verdict: 'refused', source: 'execution', reasons: [m], line: m });
// wallet.js EXECUTION_OFF_TEXT (leeway-mcp 1.10.0): the refusal names what the owner changes to let the agent pay
export const EXECUTION_OFF_TEXT = 'execution is turned off (LEEWAY_EXECUTION=off): nothing can sign. To let the agent pay, the owner removes LEEWAY_EXECUTION=off from the env block of the Leeway entry in the MCP client config and restarts the client (`leeway-mcp doctor` shows the setting and what else is needed)';
export function precheck(env, a, known) {
  if (!env) return null;
  const tool = MONEY_TOOL[a.kind];
  const list = String(env.LEEWAY_TOOLS ?? '').trim();
  const prof = String(env.LEEWAY_PROFILE ?? '').trim().toLowerCase() || 'full';
  const tools = list ? list.split(/[,\s]+/).filter(Boolean) : PROFILE_MONEY[prof] ?? [];
  if (!tools.includes(tool)) return toolRefusal(tool, list ? 'LEEWAY_TOOLS' : `profile ${prof}`);
  const sw = String(env.LEEWAY_EXECUTION ?? '').trim().toLowerCase();
  if (['off', 'false', '0', 'no'].includes(sw)) return executionRefusal(EXECUTION_OFF_TEXT);
  // wallet.js: a name that is not a chain of data.js is dropped without a word
  const chains = String(env.LEEWAY_EXECUTION_CHAINS ?? 'base-sepolia').split(',').map((c) => c.trim().toLowerCase()).filter((c) => c && (!known || Object.prototype.hasOwnProperty.call(known, c)));
  if (!chains.includes(a.chain)) return executionRefusal(`execution on ${a.chain} is not enabled. Enabled: ${chains.join(', ') || 'none'}. Set LEEWAY_EXECUTION_CHAINS to opt in`);
  return null;
}
// the reasons a held request shows the owner: the allowance lines are not reasons to hold (world.js parkIt)
const holdReasons = (rs) => rs.filter((r) => !/^within micro-payment allowance|^moves no priced value/.test(r));

/**
 * One payment through the policy, as execute.js gate() handles the decision. Returns
 * { verdict: 'paid'|'held'|'refused', decision, reasons, line, covered_by?, approval_id? }.
 */
export function pay(api, a, now) {
  const { P, A, D } = api;
  const pre = api.precheck ? api.precheck(a) : precheck(api.env, a, D.CHAINS);
  if (pre) return { decision: null, ...pre };
  const args = evalArgs(D, a, now);
  const policy = P.evaluate(args);
  const parties = args.parties ?? [];
  const base = { decision: policy.decision, reasons: [...policy.reasons], source: 'policy' };
  if (policy.decision === 'allow') {
    const r = P.reserveSpend(policy, Number(a.usd) || 0, now);
    if (r.claim) {
      P.record({ valueUsd: a.usd, counterparty: policy.counterparty, memo: 'policy builder', policy, claim: r.claim, ...(r.grant && { grant: r.grant }), ...(r.session && { session: r.session }), ...(parties.length && { parties }), now });
      const by = r.session ? `session:${r.session}` : r.grant ? `grant:${r.grant}` : 'policy';
      return { ...base, verdict: 'paid', approved_by: by, ...(r.session && { covered_by: r.session }), line: `paid: ${JSON.stringify({ status: 'paid', amount_usd: a.usd, approved_by: by })}` };
    }
    if (r.policy.decision === 'deny') return { ...base, decision: 'deny', reasons: [...r.policy.reasons], verdict: 'refused', line: `blocked: ${r.policy.reasons.join('; ')}` };
    return hold(api, a, r.policy, base);
  }
  if (policy.decision === 'deny') return { ...base, verdict: 'refused', line: `blocked: ${policy.reasons.join('; ')}` };
  return hold(api, a, policy, base);
}
function hold({ A, P }, a, policy, base) {
  const reasons = holdReasons(policy.reasons);
  const params = paramsOf(a);
  const ap = A.createApproval({ kind: params.kind, params, summary: summaryOf(a), valueUsd: a.usd, reasons, counterparty: policy.counterparty || null });
  P.recordEvent('approval_requested', { approval: ap.id, usd: Number(a.usd) || 0, counterparty: policy.counterparty || '', expiresAt: ap.expires_at, reasons });
  return { ...base, decision: policy.decision, reasons, verdict: 'held', approval_id: ap.id, line: `pending_approval: ${reasons.join('; ')}` };
}

/**
 * The owner's earlier days: payments they approved in the Telegram owner chat (the approval path of execute.js: the
 * request is held, the owner approves, the approval is used once for exactly these parameters, the spend is recorded).
 * An address the owner approved is known to the owner from then on (policy.js recipientKnown). A payment the policy
 * refuses outright (above the hard cap, a chain the policy file refuses) is not recorded: nobody can approve it.
 */
function pastPayment(api, a, now) {
  const { P, A, D } = api;
  const pre = api.precheck ? api.precheck(a) : precheck(api.env, a, D.CHAINS);
  if (pre) return { at: now, ok: false, reasons: pre.reasons };
  const args = evalArgs(D, a, now);
  const policy = P.evaluate(args);
  if (policy.decision === 'deny') return { at: now, ok: false, reasons: policy.reasons };
  const params = paramsOf(a);
  const ap = A.createApproval({ kind: params.kind, params, summary: summaryOf(a), valueUsd: a.usd, reasons: holdReasons(policy.reasons).length ? holdReasons(policy.reasons) : ['earlier payment'], counterparty: policy.counterparty || null });
  A.decide(ap.id, 'approve', 'telegram', { signer: 'telegram' });
  const why = A.consume(ap.id, params, null, { usd: a.usd });
  if (why) return { at: now, ok: false, reasons: [why] };
  P.record({ valueUsd: a.usd, counterparty: policy.counterparty, memo: 'earlier', policy, approvedBy: ap.id, ...(args.parties?.length && { parties: args.parties }), now });
  return { at: now, ok: true };
}

/**
 * The sample day. `plan`: { start, history: [{ action, daysAgo }], sessions: [{ merchant, budgetUsd, perPaymentUsd,
 * hours, maxPayments? }], actions: [{ ...action, at }] } with `at` in ms from `start`; an action of kind 'stop' is the
 * owner pressing the stop switch (leeway-mcp stop / Telegram /stop). startDay() runs the history and the sessions and
 * returns { out, push(action) }: push runs one more action (the screen adds cards one by one). out: { history,
 * sessions, results: [{ at, action, verdict, decision, source, reasons, line, spent, micro, remaining, microDaily }] }.
 */
export function startDay(api, plan) {
  const { P, setNow } = api;
  const start = plan.start ?? SIM_START;
  const out = { history: [], sessions: [], results: [] };
  for (const h of plan.history ?? []) {
    const t = start - (h.daysAgo ?? 1) * DAY_MS;
    setNow(t);
    try { out.history.push({ ...pastPayment(api, h.action, t), action: h.action }); } catch (e) { out.history.push({ at: t, ok: false, reasons: [String(e.message)], action: h.action }); }
  }
  // the budget sessions the owner started this morning (signed in the Telegram owner chat)
  const t0 = start - HOUR_MS;
  setNow(t0);
  for (const s of plan.sessions ?? []) {
    try {
      const r = P.createSession({ merchants: [s.merchant], budgetUsd: s.budgetUsd, perPaymentUsd: s.perPaymentUsd, hours: s.hours, ...(s.maxPayments && { maxPayments: s.maxPayments }), signer: 'telegram', now: t0 });
      out.sessions.push({ ok: true, merchant: s.merchant, id: r.id, status: r.status, left: r.left });
    } catch (e) { out.sessions.push({ ok: false, merchant: s.merchant, error: String(e.message) }); }
  }
  function push(a) {
    const t = start + (a.at ?? 0);
    setNow(t);
    let r;
    if (a.kind === 'stop') {
      try { P.stopSpending({ by: 'telegram', reason: 'the owner pressed stop' }, t); r = { verdict: 'stopped', decision: null, source: 'owner', reasons: ['spending stopped by the owner (Telegram /stop)'], line: 'stopped' }; } catch (e) { r = { verdict: 'error', source: 'owner', reasons: [String(e.message)], line: String(e.message) }; }
    } else {
      try { r = pay(api, a, t); } catch (e) { r = { verdict: 'error', decision: null, source: 'policy', reasons: [String(e.message)], line: `error: ${e.message}` }; }
    }
    const b = P.agentBudget(null, t);
    const res = { at: a.at ?? 0, action: a, ...r, spent: b.spentTodayUsd, micro: b.microSpentTodayUsd, remaining: b.remainingTodayUsd, microDaily: b.microDailyUsd };
    out.results.push(res);
    return res;
  }
  return { out, push };
}
/** The whole day at once (the round-trip test). */
export function simulate(api, plan) {
  const d = startDay(api, plan);
  for (const a of plan.actions ?? []) d.push(a);
  return d.out;
}

const ID_RE = /\b[GSR]?[0-9A-F]{16}\b/g;
/** Results as JSON with the random ids (approvals, sessions, reservations) replaced by #n in order of appearance. */
export function normalizeIds(v) {
  const map = new Map();
  return JSON.parse(JSON.stringify(v).replace(ID_RE, (id) => { if (!map.has(id)) map.set(id, `#${map.size + 1}`); return map.get(id); }));
}
