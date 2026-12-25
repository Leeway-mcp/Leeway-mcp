// Child process of replay.test.mjs, against leeway-mcp's own server/src, with a scratch state folder (HOME, USERPROFILE,
// APPDATA, LOCALAPPDATA and TEMP under a temp directory, no LEEWAY_* from the caller but the case's). Not run on its own.
//
//   PARITY_SRC   the server/src folder to import
//   REPLAY_JOB   a JSON file: { mode: 'gen', start, ops } | { mode: 'replay', start, plan, trace }
//
// gen: runs the scripted agent activity the way execute.js writes the ledger (an allowed x402 payment or transfer is
//   recorded by P.record with the executor's meta; a refusal is a policy_denied event; a held one is an approval request,
//   created and recorded as payX402 does, decided by the owner over Telegram and, once approved, used and paid), and prints
//   { ledger: <ledger.jsonl text>, decisions: [...] }.
// replay: runs site/app/engine/ledger-replay.js on server/src and prints its results.
// The clock: Date.now() and new Date() read a simulated time that only the job moves; the modules load at `start`.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const job = JSON.parse(fs.readFileSync(process.env.REPLAY_JOB, 'utf8'));
const clock = { t: job.start };
const RealDate = globalThis.Date;
globalThis.Date = class extends RealDate {
  constructor(...a) { if (a.length === 0) super(clock.t); else super(...a); }
  static now() { return clock.t; }
};
const imp = (f) => import(pathToFileURL(path.join(process.env.PARITY_SRC, f)).href);
const P = await imp('policy.js'), A = await imp('approvals.js');
const setNow = (t) => { clock.t = t; };
const { TOKEN } = await import('./replay-cases.mjs');

if (job.mode === 'replay') {
  const { replay } = await import('../ledger-replay.js');
  const out = replay({ P, setNow }, job.plan, { trace: job.trace !== false });
  process.stdout.write(`${JSON.stringify({ ...out, digest: P.envPolicyDigest(), policyFileSha256: P.activePolicyFile().doc?.sha256 ?? null })}\n`);
} else {
  const decisions = [];
  const sessions = [];
  const later = []; // owner decisions and paid approvals, run when the clock passes them
  const runDue = (t) => {
    later.sort((a, b) => a.t - b.t);
    while (later.length && later[0].t <= t) { const x = later.shift(); setNow(x.t); x.fn(); }
    setNow(t);
  };
  const allowReason = (r) => /^within micro-payment allowance|^moves no priced value/.test(r);
  for (const o of job.ops) {
    if (o.op === 'clock') { runDue(o.t); continue; }
    const now = clock.t;
    try {
      if (o.op === 'session') { const s = P.createSession({ merchants: o.merchants, budgetUsd: o.budgetUsd, perPaymentUsd: o.perPaymentUsd, hours: o.hours, ...(o.maxPayments && { maxPayments: o.maxPayments }), signer: 'telegram', now }); sessions.push(s.id); decisions.push({ op: 'session', status: s.status }); continue; }
      if (o.op === 'endSession') { if (sessions[o.slot]) P.endSession(sessions[o.slot], 'owner', now); continue; }
      if (o.op === 'grant') { const g = P.createGrant({ counterparty: o.counterparty, maxUsdTotal: o.maxUsdTotal, hours: o.hours, signer: 'telegram', now }); decisions.push({ op: 'grant', status: g.status }); continue; }
      if (o.op === 'stop') { P.stopSpending({ by: 'telegram', reason: 'replay test' }, now); continue; }
    } catch (e) { decisions.push({ op: o.op, error: String(e.message).slice(0, 200) }); continue; }
    // a payment: x402 (execute.js payX402) or a transfer (the transaction path, simplified: no simulation here)
    const isX = o.op === 'x402';
    const asset = 'USDC';
    const args = isX
      ? { valueUsd: o.usd, merchant: o.host, parties: [o.payTo], recipients: [], x402: true, x402Host: o.host, action: { type: 'x402', chain: o.chain, assets: [asset.toLowerCase(), TOKEN[o.chain]], protocol: 'x402' } }
      : { valueUsd: o.usd, recipient: o.to, parties: [], action: { chain: o.chain } };
    const meta = isX ? { tool: 'x402', chain: o.chain, asset, sessionHost: o.host, payTo: o.payTo, amount: String(o.usd), token: TOKEN[o.chain] } : { tool: 'tx', chain: o.chain, asset, to: o.to };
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
    const td = now + o.decideAfter;
    later.push({ t: td, fn: () => {
      try { A.decide(a.id, o.owner, 'telegram', { signer: 'telegram' }); } catch { return; }
      if (o.owner !== 'approve') return;
      later.push({ t: td + o.payAfter, fn: () => {
        try { const why = A.consume(a.id, params, null, { usd: o.usd }); if (why) return; pay(td + o.payAfter, { approval: a.id, approvedBy: a.id }); } catch { /* a refusal at use time: not paid */ }
      } });
    } });
  }
  runDue(Number.MAX_SAFE_INTEGER / 2);
  const file = P.ledgerPaths().log;
  process.stdout.write(`${JSON.stringify({ ledger: fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '', decisions })}\n`);
}
