// Sample files for the Verify screen, made on this phone by leeway-mcp's own engine (site/app/engine/world.js): one
// simulated day of an agent paying through Leeway (micro-payments, a budget session, an owner approval in Telegram, a
// refusal of a sanctioned address), written to the engine's in-memory ledger. Nothing is real: no money, no chain.
// Tampered copies show what the verifier catches: an edited amount, a cut tail against the head marker.
import { createWorld, HOUR } from '../../engine/world.js';

const OFAC = '0x7f367cc41522ce07553e823bf3be79a889debe1b';

/** { ledger, head } texts of a sample ledger written by the engine, ending near `now`. */
export function sampleLedger(now = Date.now()) {
  const w = createWorld({ now: now - 9 * HOUR, seed: 'verify-sample', setup: { sessions: [{ merchants: ['weather.example.com'], budgetUsd: 8, perPaymentUsd: 3, hours: 24, maxPayments: 10 }] } });
  const P = w.engine.policy;
  const step = (ms = 0.6 * HOUR) => w.tick(ms);
  // a payment within the limits, recorded as execute.js records one (policy.js evaluate, reserveSpend, record with the
  // action's tool, chain and asset); one above them goes through world.js (held, decided by the owner in Telegram)
  const spend = (to, usd, chain = 'base') => {
    const now2 = w.now();
    const policy = P.evaluate({ valueUsd: usd, recipient: to, recipients: [to], x402: true, x402Host: to, now: now2 });
    if (policy.decision !== 'allow') return w.pay({ kind: 'x402', to, usd });
    const r = P.reserveSpend(policy, usd, now2);
    if (!r.claim) return null;
    return P.record({ valueUsd: usd, counterparty: policy.counterparty, memo: `x402 ${to}`, policy, claim: r.claim, ...(r.grant && { grant: r.grant }), ...(r.session && { session: r.session }), meta: { tool: 'x402', chain, asset: 'USDC' }, now: now2 });
  };
  spend('search.example.org', 0.05); step();
  spend('weather.example.com', 2.5); step();
  spend('weather.example.com', 1.8); step();
  spend('img.example.net', 0.12, 'polygon'); step();
  const big = { kind: 'x402', to: 'data.example.com', usd: 30 };
  const held = w.pay(big); step(0.2 * HOUR);
  if (held.approval_id) {
    w.ownerDecides(held.approval_id, 'approve'); step(0.1 * HOUR);
    // the approved payment, as world.js pays one (approvals.js consume, then record with approvedBy), with its action
    const now2 = w.now();
    const policy = P.evaluate({ valueUsd: big.usd, recipient: big.to, recipients: [big.to], x402: true, x402Host: big.to, now: now2 });
    const why = w.engine.approvals.consume(held.approval_id, { kind: 'x402', to: big.to, amount: big.usd }, null, { usd: big.usd });
    if (!why) P.record({ valueUsd: big.usd, counterparty: policy.counterparty, memo: `x402 ${big.to}`, policy, approvedBy: held.approval_id, meta: { tool: 'x402', chain: 'base', asset: 'USDC' }, now: now2 });
  }
  step();
  // a transfer to an address on the bundled OFAC list: refused, and recorded as a denial (as execute.js does)
  const ofac = P.evaluate({ valueUsd: 5, recipient: OFAC, recipients: [OFAC], action: { type: 'transfer', chain: 'base', asset: 'usdc' }, now: w.now() });
  if (ofac.decision === 'deny') P.recordEvent('policy_denied', { usd: 5, counterparty: ofac.counterparty || OFAC, reasons: ofac.reasons, tool: 'tx', chain: 'base' }, w.now());
  step();
  const no = w.pay({ kind: 'x402', to: 'llm.example.io', usd: 60 }); step(0.2 * HOUR);
  if (no.approval_id) w.ownerDecides(no.approval_id, 'deny');
  step();
  spend('search.example.org', 0.05, 'arbitrum'); step();
  spend('llm.example.io', 0.75);
  const fs = w.engine.mod('node:fs');
  const ledger = fs.readFileSync(P.ledgerLogFile(), 'utf8');
  let head = null;
  try { head = fs.readFileSync(P.stateFiles.ledgerHead, 'utf8'); } catch { head = null; }
  return { ledger, head };
}

/** The sample with one spend's amount edited in place (its hash kept): the chain breaks at that entry. */
export function tamperedSample(s) {
  const lines = s.ledger.split('\n');
  const i = lines.findIndex((l) => /"valueUsd":30[,}]/.test(l));
  const k = i >= 0 ? i : lines.findIndex((l) => /"valueUsd":/.test(l));
  if (k >= 0) lines[k] = lines[k].replace(/"valueUsd":([0-9.]+)/, (_, v) => `"valueUsd":${Number(v) === 30 ? 3 : Number(v) + 1}`);
  return { ledger: lines.join('\n'), head: s.head, entry: k + 1 };
}
/** The sample with its last two entries cut off, next to the head marker that recorded them. */
export function cutSample(s) {
  const lines = s.ledger.split('\n').filter((l) => l.trim());
  return { ledger: `${lines.slice(0, -2).join('\n')}\n`, head: s.head };
}
