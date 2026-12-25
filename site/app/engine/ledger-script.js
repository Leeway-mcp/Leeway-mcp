// Scripted agent activity, written to a ledger the way execute.js writes it: an allowed x402 payment or transfer is
// recorded by P.record with the executor's meta; a refusal is a policy_denied event; a held one is an approval request
// (approvals.js createApproval and an approval_requested event, as payX402 does), decided by the owner over Telegram and,
// once approved, used and paid. Sessions, grants and the stop switch through policy.js itself.
//
// Two users: the replay parity test (test/replay-child.mjs, against server/src: the fixture ledgers) and the Policy Lab's
// labelled sample (screens/lab/sample.js, against the bundle: a ledger Leeway's own code wrote, nothing invented).
// Transfers here skip the simulation (no chain): their inputs are the recipient and the chain, as the replay rebuilds them.
//
// ops: { op: 'clock', t } | { op: 'x402', usd, host, payTo, chain, owner: 'approve'|'deny'|null, decideAfter, payAfter }
//      | { op: 'tx', usd, to, chain, owner, decideAfter, payAfter } | { op: 'session', merchants, budgetUsd, perPaymentUsd,
//      hours, maxPayments? } | { op: 'endSession', slot } | { op: 'grant', counterparty, maxUsdTotal, hours } | { op: 'stop' }
export const SCRIPT_TOKEN = Object.freeze({ base: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', arbitrum: '0xaf88d065e77c8cc2239327c5edb3a432268e5831' });

/** Runs `ops` on api = { P, A, setNow, now() }. -> decisions (one per payment or owner action, for the tests). */
export function runScript(api, ops, { token = SCRIPT_TOKEN } = {}) {
  const { P, A, setNow } = api;
  let clock = api.now();
  const set = (t) => { clock = t; setNow(t); };
  const decisions = [], sessions = [], later = [];
  const runDue = (t) => {
    // an owner decision schedules its payment: sorted again after each one
    for (;;) { later.sort((a, b) => a.t - b.t); if (!later.length || later[0].t > t) break; const x = later.shift(); set(x.t); x.fn(); }
    set(t);
  };
  const allowReason = (r) => /^within micro-payment allowance|^moves no priced value/.test(r);
  for (const o of ops) {
    if (o.op === 'clock') { runDue(o.t); continue; }
    const now = clock;
    try {
      if (o.op === 'session') { const s = P.createSession({ merchants: o.merchants, budgetUsd: o.budgetUsd, perPaymentUsd: o.perPaymentUsd, hours: o.hours, ...(o.maxPayments && { maxPayments: o.maxPayments }), signer: 'telegram', now }); sessions.push(s.id); decisions.push({ op: 'session', status: s.status }); continue; }
      if (o.op === 'endSession') { if (sessions[o.slot]) P.endSession(sessions[o.slot], 'owner', now); continue; }
      if (o.op === 'grant') { const g = P.createGrant({ counterparty: o.counterparty, maxUsdTotal: o.maxUsdTotal, hours: o.hours, signer: 'telegram', now }); decisions.push({ op: 'grant', status: g.status }); continue; }
      if (o.op === 'stop') { P.stopSpending({ by: 'telegram', reason: o.reason ?? 'owner stop' }, now); continue; }
    } catch (e) { decisions.push({ op: o.op, error: String(e.message).slice(0, 200) }); continue; }
    const isX = o.op === 'x402';
    const asset = 'USDC';
    const args = isX
      ? { valueUsd: o.usd, merchant: o.host, parties: [o.payTo], recipients: [], x402: true, x402Host: o.host, action: { type: 'x402', chain: o.chain, assets: [asset.toLowerCase(), token[o.chain]], protocol: 'x402' } }
      : { valueUsd: o.usd, recipient: o.to, parties: [], action: { chain: o.chain } };
    const meta = isX ? { tool: 'x402', chain: o.chain, asset, sessionHost: o.host, payTo: o.payTo, amount: String(o.usd), token: token[o.chain] } : { tool: 'tx', chain: o.chain, asset, to: o.to };
    let r;
    try { r = P.evaluate({ ...args, now }); } catch (e) { decisions.push({ op: o.op, error: String(e.message).slice(0, 200) }); continue; }
    decisions.push({ op: o.op, decision: r.decision, reasons: r.reasons });
    const pay = (t, extra = {}) => P.record({ valueUsd: o.usd, counterparty: r.counterparty, memo: isX ? `x402 ${o.host}` : 'transfer', policy: r, ...(r.grant && { grant: r.grant }), ...(r.session && { session: r.session }), ...(args.parties.length && { parties: args.parties }), meta, now: t, ...extra });
    if (r.decision === 'allow') { pay(now); continue; }
    if (r.decision === 'deny') { P.recordEvent('policy_denied', { ...meta, usd: o.usd, counterparty: r.counterparty, reasons: r.reasons }, now); continue; }
    const reasons = r.reasons.filter((x) => !allowReason(x));
    const params = isX ? { kind: 'x402', url: `https://${o.host}/r`, usd: o.usd } : { kind: 'tx', to: o.to, usd: o.usd };
    const a = A.createApproval({ kind: isX ? 'x402' : 'tx', params, summary: `${isX ? 'x402 payment' : 'transfer'} of $${o.usd}`, valueUsd: o.usd, reasons, counterparty: r.counterparty || null, sessionHost: isX ? o.host : null });
    P.recordEvent('approval_requested', { ...meta, approval: a.id, usd: o.usd, counterparty: r.counterparty || '', expiresAt: a.expires_at, reasons }, now);
    if (!o.owner) continue;
    const td = now + (o.decideAfter ?? 240_000);
    later.push({ t: td, fn: () => {
      try { A.decide(a.id, o.owner, 'telegram', { signer: 'telegram' }); } catch { return; }
      if (o.owner !== 'approve') return;
      const tp = td + (o.payAfter ?? 60_000);
      later.push({ t: tp, fn: () => {
        try { const why = A.consume(a.id, params, null, { usd: o.usd }); if (why) return; pay(tp, { approval: a.id, approvedBy: a.id }); } catch { /* refused at use time: not paid */ }
      } });
    } });
  }
  while (later.length) runDue(Math.max(clock, ...later.map((x) => x.t)));
  return decisions;
}
