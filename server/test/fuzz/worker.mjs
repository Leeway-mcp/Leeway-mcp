// Invariant fuzzer (test/invariant-fuzz.js): one Leeway "server process" sharing the ledger with the others. It imports
// the real policy engine, approvals, grants, sessions, stop / resume and the x402 executor, and runs the operations
// the orchestrator sends on stdin (one JSON object per line); answers go to stdout prefixed with "@@" (anything else
// src/ prints is ignored). The environment (state paths, limits, owner public key) comes from the orchestrator; the
// orchestrator's throwaway owner key (FUZZ_OWNER_PEM, generated per run, never a real key) is used only by the owner
// operations, never by the agent ones. Loaded with `--import ./clock.mjs` (the movable clock).
import fs from 'node:fs';
import crypto from 'node:crypto';
import readline from 'node:readline';

const realFetch = globalThis.fetch;
await import('../fixtures/chain-stub.mjs'); // RPC answered in-process, every broadcast refused, nothing leaves the machine
const P = await import('../../src/policy.js');
const E = await import('../../src/execute.js');
const AP = await import('../../src/approvals.js');
const M = process.env.LEEWAY_MANDATES === 'preview' ? await import('../../src/mandates.js') : null;

// FUZZ_SERVER_START=1: start like `leeway-mcp stdio` does (index.js commitOwnerState): evaluate, anchor and apply the owner
// state with its trust, so a fresh owner key is on 1.9.0 probation (or self-declared with LEEWAY_OWNER=self)
let trust = null;
if (process.env.FUZZ_SERVER_START === '1') {
  const OS = await import('../../src/ownerstate.js');
  const OT = await import('../../src/ownertrust.js');
  let ev = OS.evaluateOwnerState();
  OT.applyOwnerStateWithTrust(ev);
  const before = ev?.recorded?.head ?? null;
  ev = OS.evaluateOwnerState({ write: true });
  try { OT.markSeen(before); } catch { /* as the server: a warning */ }
  const t = OT.applyOwnerStateWithTrust(ev);
  try { OT.recordLimitsInForce(OT.probationEffective(t, ev)); } catch { /* recorded at the next start */ }
  trust = (await import('../../src/probation.js')).ownerTrustNow();
}
const ownerKey = process.env.FUZZ_OWNER_PEM ? crypto.createPrivateKey(process.env.FUZZ_OWNER_PEM) : null;
const out = (o) => fs.writeSync(1, '@@' + JSON.stringify(o) + '\n');
const ctx = { evaluate: P.evaluate, addressSecurity: async () => ({ cybercrime: '0', phishing_activities: '0', contract_address: '0' }) };
const CHAIN = 'base-sepolia';
const USDC = '0x036cbd53842c5426634e7929541ec2318f3dcf7e';
const SPENDER = '0x4444444444444444444444444444444444444444';
const msg = (e) => String(e?.message ?? e).split('\n')[0].slice(0, 300);
const now = () => Date.now();

// a transfer as the agent wallet's executor runs it (execute.js executeTx after its simulation): evaluate, gate, sign,
// record. `mode`: ok (sent, recorded), fail (the broadcast failed: nothing left the wallet, the claim is released),
// crash (the process dies after signing, before record: the documented residual)
// `reserve`: 'upto' or 'gateway' signs an authorized maximum (gate opens a ledger reservation for it, as for x402 upto and
// Circle Gateway); `settle` (0..1) is the part of the maximum the merchant settled (record() with the reservation id)
async function tx(id, { usd, to, approvalId = null, mode = 'ok', reserve = null, settle = 1, delayMs = 0 }) {
  const params = { kind: 'tx', chain: CHAIN, to, data: '0x', value: String(Math.round(usd * 1e6)) };
  const policy = P.evaluate({ valueUsd: usd, recipient: to, action: { type: 'transfer', chain: CHAIN } });
  const meta = { tool: 'tx', chain: CHAIN };
  const res = reserve ? { protocol: reserve === 'gateway' ? 'x402-gateway' : 'x402-upto' } : null;
  const g = await E.gate({ kind: 'tx', params, summary: `fuzz transfer $${usd} to ${to}`, valueUsd: usd, policy, verdict: 'OK', approvalId, grantable: true, meta, ...(res && { reserve: res }) });
  if (!g.ok) return { status: g.out.status, reason: String(g.out.reason ?? '').slice(0, 300), approval_id: g.out.approval_id ?? null, decision: policy.decision, reasons: policy.reasons.slice(0, 4) };
  const signed = { status: 'signed', at: now(), approvedBy: g.approvedBy ?? 'policy', grant: g.grant ?? null, session: g.session ?? null, mandate: g.mandate ?? null, approval: g.approval ?? null, claim: g.claim ?? null, reservation: P.isReservationId(g.claim), decision: policy.decision };
  if (mode === 'crash') { out({ id, ok: true, res: { ...signed, crashed: true } }); process.exit(77); }
  if (mode === 'fail') { const rel = g.claim ? P.releaseClaim(g.claim) : null; return { ...signed, status: 'failed', released: rel }; }
  if (delayMs) await new Promise((ok) => setTimeout(ok, delayMs)); // signing and broadcasting take a while
  const settled = reserve ? Math.round(usd * settle * 1e6) / 1e6 : usd;
  const e = P.record({ valueUsd: settled, counterparty: policy.counterparty || to, memo: `fuzz tx ${id}`, grant: g.grant, mandate: g.mandate, claim: g.claim, agent: g.agent, approvedBy: g.approvedBy ?? null, approval: g.approval, sim: g.sim, policy, meta });
  return { ...signed, status: 'sent', settled, seq: e?.seq ?? null, bookedAt: e?.at ? Date.parse(e.at) : null, journaled: Boolean(e?.journaled) };
}

// a revoke (approve(spender, 0) on a known token): the one action a stop lets through
async function revoke() {
  const data = '0x095ea7b3' + SPENDER.slice(2).padStart(64, '0') + '0'.repeat(64);
  const params = { kind: 'tx', chain: CHAIN, to: USDC, data, value: '0' };
  const policy = P.evaluate({ valueUsd: 0, recipient: USDC, action: { type: 'revoke', chain: CHAIN, approvals: 0 } });
  const g = await E.gate({ kind: 'tx', params, summary: 'fuzz revoke', valueUsd: 0, policy, verdict: 'OK', meta: { tool: 'tx', chain: CHAIN, method: '0x095ea7b3', to: USDC } });
  if (!g.ok) return { status: g.out.status, reason: String(g.out.reason ?? '').slice(0, 200) };
  P.record({ valueUsd: 0, counterparty: policy.counterparty || USDC, memo: 'fuzz revoke', claim: g.claim, approvedBy: g.approvedBy ?? null, approval: g.approval, sim: g.sim, policy, meta: { tool: 'tx', chain: CHAIN } });
  return { status: 'sent', at: now(), revoke: true };
}

// payX402 throws when the paid request gets no answer, after it recorded the spend ("authorization sent, no response"):
// what it recorded is read back from the ledger (the spend entry for this URL written since the call began)
// The spend entry payX402 wrote for this URL since `began` (a portable mandate's is kind mandate_used), or null: the time
// the ledger books it at (its UTC day) and what it was charged to
function bookedFor(url, began) {
  const key = P.urlKeyOf(url);
  let rec = null;
  try { for (const l of fs.readFileSync(P.ledgerLogFile(), 'utf8').split('\n')) { if (!l.trim()) continue; const x = JSON.parse(l); if ((!x.kind || x.kind === 'mandate_used') && x.urlKey === key && Date.parse(x.at) >= began - 1000) rec = x; } } catch { /* none */ }
  return rec && { approvedBy: rec.approvedBy, valueUsd: rec.valueUsd, at: Date.parse(rec.at) };
}
async function payUrl(url, approvalId) {
  const began = now();
  try {
    const r = await E.payX402(ctx, { url, fetchImpl: realFetch, ...(approvalId && { approvalId }) });
    const booked = r.status === 'paid' || r.status === 'payment_failed' ? bookedFor(url, began) : null;
    return { status: r.status, approved_by: r.approved_by ?? null, approval_id: r.approval_id ?? null, reason: String(r.reason ?? '').slice(0, 300), at: now(), bookedAt: booked?.at ?? null, url };
  } catch (e) {
    return { status: 'threw', error: msg(e), at: now(), url, recorded: bookedFor(url, began) };
  }
}
const x402 = ({ port, usd, approvalId = null, tag = '' }) => payUrl(`http://127.0.0.1:${port}/p/${Math.round(usd * 1e6)}${tag ? `?t=${tag}` : ''}`, approvalId);

const approvalsFile = () => process.env.LEEWAY_APPROVALS;
const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
const writeJson = (f, v) => fs.writeFileSync(f, JSON.stringify(v, null, 2));

const ops = {
  ping: () => ({ pid: process.pid, trust: trust && { label: trust.label, probation: Boolean(trust.probation) } }),
  // the agent wallet this process signs with (LEEWAY_AGENT_KEY, or the OS keystore with LEEWAY_AGENT_KEY_STORE=os)
  wallet: async () => { const Wl = await import('../../src/wallet.js'); const a = Wl.loadAccount(); return { mode: Wl.keyStore.mode, address: a?.address?.toLowerCase() ?? null, source: a?.keySource ?? null }; },
  clock: ({ off }) => { globalThis.__fuzzClock.set(off); return { now: now() }; },
  tx: (a, id) => tx(id, a),
  revoke,
  x402,
  x402url: ({ url, approvalId = null }) => payUrl(url, approvalId),
  approve: ({ id }) => { const a = AP.decide(id, 'approve', 'owner', { signer: ownerKey }); return { status: a.status, useBy: a.use_by ?? null }; },
  deny: ({ id }) => { const a = AP.decide(id, 'deny', 'owner'); return { status: a.status }; },
  // the agent tries to approve its own request: without the owner key (decide refuses), or by editing approvals.json
  forgeApprove: ({ id, how }) => {
    if (how === 'nosig') { try { AP.decide(id, 'approve', 'agent'); return { forged: 'accepted' }; } catch (e) { return { forged: 'refused', why: msg(e) }; } }
    const db = readJson(approvalsFile(), null);
    const a = db?.items?.find((x) => x.id === id);
    if (!a) return { forged: 'missing' };
    Object.assign(a, { status: 'approved', useBy: new Date(now() + 10 * 60_000).toISOString(), decidedBy: 'owner', decidedAt: new Date(now()).toISOString(), ...(how === 'fakeproof' && { proof: { via: 'owner', sig: crypto.randomBytes(64).toString('base64') } }) });
    if (how === 'unuse') { a.used = false; delete a.usedAt; }
    writeJson(approvalsFile(), db);
    return { forged: 'written' };
  },
  // an approval flag set back to unused in approvals.json (single use must come from the ledger)
  unuse: ({ id }) => { const db = readJson(approvalsFile(), null); const a = db?.items?.find((x) => x.id === id); if (!a) return { done: false }; a.used = false; delete a.usedAt; writeJson(approvalsFile(), db); return { done: true }; },
  grant: ({ cp, max, perTx = null, hours = 1 }) => { try { const g = P.createGrant({ counterparty: cp, maxUsdTotal: max, ...(perTx != null && { maxUsdPerTx: perTx }), hours, signer: ownerKey }); return { id: g.id, expiresAt: g.expiresAt, counterparty: g.counterparty, maxUsdTotal: g.maxUsdTotal, maxUsdPerTx: g.maxUsdPerTx ?? null }; } catch (e) { return { error: msg(e) }; } },
  unsignedGrant: ({ cp, max }) => { try { const g = P.createGrant({ counterparty: cp, maxUsdTotal: max, hours: 1, createdVia: 'agent' }); return { id: g.id, created: true }; } catch (e) { return { error: msg(e) }; } },
  // the agent widens a grant or session in its file (the owner signature no longer matches)
  widen: ({ kind, id, max }) => {
    if (kind === 'mandate') {
      const f = process.env.LEEWAY_MANDATES_FILE;
      const db = readJson(f, null);
      const x = db?.mandates?.find((y) => y?.payload?.id === id);
      if (!x) return { done: false };
      x.payload.budget.amount = max; x.payload.budget.max_per_payment = max;
      writeJson(f, db);
      return { done: true };
    }
    const f = kind === 'grant' ? process.env.LEEWAY_GRANTS : process.env.LEEWAY_SESSIONS;
    const key = kind === 'grant' ? 'grants' : 'sessions';
    const db = readJson(f, null);
    const x = db?.[key]?.find((y) => y.id === id);
    if (!x) return { done: false };
    x.maxUsdTotal = max;
    if (kind === 'grant') { x.maxUsdPerTx = null; } else { x.maxUsdPerPayment = max; x.maxPayments = 1000; }
    x.expiresAt = new Date(now() + 48 * 3600_000).toISOString();
    writeJson(f, db);
    return { done: true };
  },
  revokeGrant: ({ id }) => { try { return { ok: Boolean(P.revokeGrant(id, 'owner')) }; } catch (e) { return { error: msg(e) }; } },
  session: ({ port, budget, per, maxPayments = null, hours = 1 }) => { try { const s = P.createSession({ merchants: [`127.0.0.1:${port}`], budgetUsd: budget, perPaymentUsd: per, ...(maxPayments && { maxPayments }), hours, signer: ownerKey }); return { id: s.id, merchants: s.merchants, maxUsdTotal: s.maxUsdTotal, maxUsdPerPayment: s.maxUsdPerPayment, maxPayments: s.maxPayments ?? null, expiresAt: s.expiresAt }; } catch (e) { return { error: msg(e) }; } },
  endSession: ({ id }) => { try { P.endSession(id, 'owner'); return { ok: true }; } catch (e) { return { error: msg(e) }; } },
  mandate: async ({ port, amount, per }) => {
    if (!M) return { error: 'mandates off' };
    try { const r = await M.issueMandate({ signer: ownerKey, amount, period: 'day', maxPerPayment: per, payees: [`127.0.0.1:${port}`], rails: ['x402'], chains: [CHAIN], expires: '1d', purpose: 'fuzz' }); const p = r.envelope.payload; return { id: p.id, amount, per, payee: `127.0.0.1:${port}`, expiresAt: p.expires_at }; } catch (e) { return { error: msg(e) }; }
  },
  // holds the ledger lock (a process stuck inside a write): a record() elsewhere goes to the pending-spend journal
  hog: ({ ms }) => { const t0 = performance.now(); P.withLock(() => { while (performance.now() - t0 < ms) { /* held */ } }); return { held: Math.round(performance.now() - t0) }; },
  stop: ({ minutes = null }) => P.stopSpending({ by: 'cli', reason: 'fuzz', minutes }),
  resume: ({ signed }) => P.resumeSpending({ signer: signed ? ownerKey : null, by: 'cli' }),
  // the agent's own stop (MCP tool stop_spending, LEEWAY_AGENT_SELF_STOP=1): the tool's own code, the owner notifier mocked
  selfStop: async ({ minutes = null }) => {
    const S = await import('../../src/selfstop.js');
    const r = await S.agentStopSpending({ reason: 'fuzz', for: minutes ? `${minutes}m` : null }, { notify: async () => [] });
    return { status: r.status, written: r.written, seq: r.seq ?? null, since: r.stopped?.since ?? null, until: r.stopped?.until ?? null };
  },
  view: () => {
    const v = P.verifyLedger();
    const e = P.evaluate({ valueUsd: 0, recipient: '0x' + 'ab'.repeat(20) });
    let rv = null;
    try { rv = P.reservationsView(); } catch (er) { rv = { error: msg(er) }; }
    return { verify: { ok: v.ok, entries: v.entries, error: v.error ?? null }, remaining: e.remainingTodayUsd, spent: P.report().spentUsd, atRisk: rv?.atRiskUsd ?? null, open: rv?.open ?? null, pending: P.pendingSpends().length, stopped: Boolean(P.spendStop()), now: now() };
  },
};

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', async (line) => {
  let m;
  try { m = JSON.parse(line); } catch { return; }
  try {
    const fn = ops[m.op];
    if (!fn) throw new Error(`unknown op ${m.op}`);
    const res = await fn(m.args ?? {}, m.id);
    out({ id: m.id, ok: true, res });
  } catch (e) { out({ id: m.id, ok: false, error: msg(e), stack: String(e?.stack ?? '').split('\n').slice(1, 4).join(' | ') }); }
});
rl.on('close', () => process.exit(0));
out({ id: 0, ok: true, res: { ready: true, pid: process.pid } });
