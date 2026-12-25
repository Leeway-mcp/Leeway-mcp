// Ledger replay: every action a Leeway ledger recorded, decided again by leeway-mcp's own policy engine under another
// policy. Nothing here decides anything: decisions come from `P.evaluate` (policy.js), totals from `P.agentBudget`, and
// what an allowed action spends is written with `P.record`, the executor's own path, so the next decision sees it. The
// same code runs against the browser bundle (leeway-engine.js, replay-engine.js) and, in the parity test, against
// server/src itself: both must give byte-identical results (test/replay.test.mjs).
//
//   planOf(entries)          a verified ledger's entries -> { steps, actions, notes }: what can be replayed, with the
//                            inputs the executor gave policy.js rebuilt from the entry, and what cannot (listed, never
//                            guessed)
//   replay(api, plan, opts)  runs the plan on one engine: api = { P: policy.js, setNow(ms) }. -> { results, sessions }
//
// What the ledger does not hold is named per action (`missing`), and an action whose decision depends on it is either
// replayed as "approximate" (an input inferred from what was recorded, said so) or not replayed at all ("kept": the
// recorded outcome stays on both sides). Times are the recorded ones, in UTC: the daily limit, the hourly velocity
// limits and sessions count exactly as they did.

export const REPLAY_FORMAT = 'leeway-policy-lab-replay/1';
const DAY_MS = 86_400_000, HOUR_MS = 3_600_000;
const isObj = (x) => x != null && typeof x === 'object' && !Array.isArray(x);
const lc = (s) => String(s ?? '').toLowerCase();
const tms = (v) => { const t = Date.parse(v); return Number.isFinite(t) ? t : null; };
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const ADDR = /^0x[0-9a-f]{40}$/;

/** A spend entry (policy.js: a valueUsd and no kind, or an intent mandate's mandate_used). */
export const isSpend = (e) => isObj(e) && typeof e.valueUsd === 'number' && (!e.kind || e.kind === 'mandate_used');

// Reasons that do not come from policy.js evaluate(): the executor adds them, or another gate refused before the policy.
// An action they decided cannot be replayed by the policy alone.
const OUTSIDE = [
  [/^spending is stopped/, 'stopped', 'Spending was stopped by the owner then: a policy does not change that'],
  [/^simulation raised warnings/, 'simulation', 'The transaction simulation raised warnings (the simulation is not in the ledger)'],
  [/^firewall /, 'firewall', 'Decided by the transaction firewall, not the policy'],
  [/^equity guardrails/, 'equity', 'Decided by the equity guardrails, not the policy'],
  [/^unattended mode/i, 'unattended', 'Unattended mode refused what would have been held'],
  [/^DO_NOT_SIGN|^WILL_REVERT|^SIMULATION_UNAVAILABLE/, 'simulation', 'The simulation stopped it'],
  [/^spend radar pause/, 'radar', 'The spend radar pause (not replayed)'],
  [/^the spend ledger/, 'ledger', 'The ledger could not be trusted then'],
  [/recipient screening|sanctions list|OFAC/i, null, null], // screening is in the engine (bundled lists): replayed
];
const outsideOf = (reasons) => {
  for (const r of reasons) for (const [re, key, why] of OUTSIDE) if (re.test(String(r))) return key ? { key, why } : null;
  return null;
};
// Facts the executor read from outside (address reputation, prices) and passed in: taken as recorded
const FACTS = [
  [/^counterparty is flagged as malicious$/, 'flagged'],
  [/reputation unavailable/, 'reputationUnavailable'],
  [/could not be priced/, 'unpriced'],
];
/** A reason about a spend grant that did not cover the payment (grants are not replayed). */
export const isGrantReason = (r) => /\bgrants? G[0-9A-F]{6,16}\b/.test(String(r)) && /do(es)? not cover this payment/.test(String(r));
/** Reasons that depend on who the owner knows (new recipient, look-alike): a spend grant names a counterparty the ledger does not. */
export const isKnownReason = (r) => /^new recipient: |^look-alike address: /.test(String(r));
/** The caveat on a replayed decision of a ledger with grants, when it rests on who the owner knows. */
export const GRANT_KNOWN_CAVEAT = 'This ledger has spend grants, and a grant makes its counterparty known to the owner; the ledger does not say which counterparty, so this new-recipient or look-alike decision may differ from what Leeway would have decided';
const NOT_POLICY_KINDS = { x402_mcp_refused: 'A paid MCP server\u2019s answer was refused (not a policy decision)', x402_unsupported: 'The merchant offered no x402 option Leeway can pay (not a policy decision)', outbound_refused: 'The outbound guard refused the host (not a policy decision)' };

/** The x402 action as execute.js x402Action builds it, from what the entry kept (meta: chain, asset symbol, token). */
function x402ActionOf(e) {
  const assets = [typeof e.asset === 'string' ? e.asset.toLowerCase() : null, typeof e.token === 'string' ? lc(e.token) : null].filter(Boolean);
  return { type: 'x402', ...(e.chain && { chain: e.chain }), ...(assets.length && { assets }), protocol: 'x402' };
}
const stripParties = (a) => { if (!isObj(a)) return null; const { parties, ...rest } = a; return rest; }; // eslint-disable-line no-unused-vars

/**
 * The evaluate() arguments the executor gave policy.js for this entry, rebuilt from it, and what could not be.
 * -> { args, meta, missing: [text], exact }
 */
function inputsOf(e, reasons) {
  const tool = typeof e.tool === 'string' ? e.tool : '';
  const usd = isSpend(e) ? e.valueUsd : num(e.usd) ?? 0;
  const cp = typeof e.counterpartyExact === 'string' && lc(e.counterpartyExact) === e.counterparty ? e.counterpartyExact : String(e.counterparty ?? '');
  const missing = [];
  const facts = {};
  for (const r of reasons) for (const [re, k] of FACTS) if (re.test(String(r))) facts[k] = true;
  if (e.unpriced === true) facts.unpriced = true;
  if (facts.flagged) missing.push('The address reputation check flagged it then: taken as recorded');
  if (facts.reputationUnavailable) missing.push('Address reputation could not be read then: taken as recorded');
  if (facts.unpriced) missing.push('The value could not be priced then: taken as recorded');
  const recorded = isObj(e.action) ? e.action : null;
  const meta = {};
  for (const k of ['tool', 'chain', 'asset', 'payTo', 'sessionHost', 'to', 'token', 'amount', 'method']) if (typeof e[k] === 'string') meta[k] = e[k];
  let args, exact = true;
  if (tool === 'x402' || tool === 'mpp') {
    const payTo = typeof e.payTo === 'string' && ADDR.test(e.payTo) ? e.payTo : null;
    const parties = Array.isArray(recorded?.parties) ? recorded.parties : payTo ? [payTo] : [];
    if (tool === 'mpp' && !recorded) { exact = false; missing.push('An MPP request\u2019s action (payment method) is not in the ledger: replayed as an x402-style payment'); }
    if (!payTo && !recorded?.parties) { exact = false; missing.push('The address the merchant named to receive the payment is not in the entry'); }
    if (typeof e.sessionHost !== 'string') { exact = false; missing.push('The merchant host a budget session matches is not in the entry (older Leeway)'); }
    args = { valueUsd: usd, merchant: cp, parties, recipients: [], x402: true, x402Host: typeof e.sessionHost === 'string' ? e.sessionHost : '', action: recorded ? stripParties(recorded) : x402ActionOf(e) };
  } else {
    // a transaction, a swap, an MCP gateway spend: the simulation's look-alike candidates, every traced recipient and the
    // screening set are not in the ledger; the recorded counterparty and parties stand in for them
    exact = false;
    missing.push(tool === 'swap' ? 'A swap\u2019s quote and scope are not in the ledger: replayed with the recorded counterparty and value'
      : tool === 'mcp_upstream' ? 'An MCP gateway call\u2019s arguments are not in the ledger: replayed with the recorded counterparty and value'
        : 'The transaction simulation (traced recipients, look-alike candidates) is not in the ledger: replayed with the recorded counterparty');
    if (!recorded) missing.push('The action (type, assets) is not in the entry: only its chain is known');
    args = { valueUsd: usd, recipient: cp, parties: Array.isArray(recorded?.parties) ? recorded.parties : [], action: recorded ? stripParties(recorded) : { ...(e.chain && { chain: e.chain }) } };
  }
  if (facts.flagged) args.flagged = true;
  if (facts.reputationUnavailable) args.reputationUnavailable = true;
  if (facts.unpriced) args.unpriced = true;
  if (typeof e.agentId === 'string') { exact = false; missing.push(`Agent ${e.agentId}\u2019s own limits (the agent registry) are not in the ledger: replayed against the global limits`); }
  return { args, meta, missing, exact: exact && !facts.flagged && !facts.reputationUnavailable && !facts.unpriced, usd, counterparty: cp, tool };
}

/**
 * The replay plan of a ledger (its verified entries, in order). -> { steps, actions, notes, counts }
 * steps: { op: 'act', a } | { op: 'session', ... } | { op: 'end', session } | { op: 'paid', approval, t, usd } in ledger
 * order. actions: what Leeway decided, with the recorded outcome and the rebuilt inputs.
 */
export function planOf(entries) {
  const list = (Array.isArray(entries) ? entries : []).filter((e) => isObj(e) && tms(e.at) != null);
  const requests = new Map(), decided = new Map(), paidBy = new Map();
  for (const e of list) {
    if (e.kind === 'approval_requested' && typeof e.approval === 'string' && !requests.has(e.approval)) requests.set(e.approval, e);
    else if (e.kind === 'approval_decided' && typeof e.approval === 'string' && !decided.has(e.approval)) decided.set(e.approval, { decision: e.decision === 'approve' ? 'approve' : 'deny', t: tms(e.at), by: typeof e.by === 'string' ? e.by : '' });
    else if (isSpend(e) && typeof e.approval === 'string' && !paidBy.has(e.approval)) paidBy.set(e.approval, e);
  }
  const steps = [], actions = [], notes = [];
  let grants = 0, mandates = 0;
  const push = (a) => { a.i = actions.length; actions.push(a); steps.push({ op: 'act', i: a.i, t: a.t }); };
  for (const e of list) {
    const t = tms(e.at);
    if (e.kind === 'session_started' && typeof e.session === 'string') {
      const exp = tms(e.expiresAt);
      steps.push({ op: 'session', t, session: e.session, merchants: Array.isArray(e.merchants) ? e.merchants.filter((m) => typeof m === 'string').slice(0, 32) : [], budgetUsd: num(e.maxUsdTotal), perPaymentUsd: num(e.maxUsdPerPayment), maxPayments: Number.isSafeInteger(e.maxPayments) ? e.maxPayments : null, hours: exp != null ? Math.round(((exp - t) / HOUR_MS) * 1e6) / 1e6 : null, agentId: typeof e.agentId === 'string' ? e.agentId : null });
      continue;
    }
    if (e.kind === 'session_ended' && typeof e.session === 'string') { steps.push({ op: 'end', t, session: e.session }); continue; }
    if (e.kind === 'grant_created') { grants++; continue; }
    const base = { seq: Number.isSafeInteger(e.seq) ? e.seq : null, at: new Date(t).toISOString(), t, agent: typeof e.agentId === 'string' ? e.agentId : null, chain: typeof e.chain === 'string' ? e.chain : typeof e.action?.chain === 'string' ? e.action.chain : '' };
    if (isSpend(e)) {
      const ap = typeof e.approval === 'string' ? e.approval : null;
      if (ap && requests.has(ap)) { steps.push({ op: 'paid', t, approval: ap, usd: e.valueUsd, seq: base.seq }); continue; }
      const via = typeof e.grant === 'string' ? 'grant' : typeof e.session === 'string' ? 'session' : e.kind === 'mandate_used' ? 'mandate' : ap ? 'approval' : null;
      const inp = inputsOf(e, []);
      const a = { ...base, id: `s${base.seq ?? actions.length}`, kind: 'spend', tool: inp.tool, usd: inp.usd, counterparty: inp.counterparty, args: inp.args, meta: inp.meta, missing: [...inp.missing], status: inp.exact ? 'exact' : 'approximate',
        recorded: { decision: ap ? 'needs_approval' : 'allow', outcome: 'paid', via, reasons: [], owner: ap ? decided.get(ap)?.decision ?? 'approve' : null, approval: ap, session: typeof e.session === 'string' ? e.session : null, paid: { t, usd: e.valueUsd },
          tags: { ...(typeof e.grant === 'string' && { grant: e.grant }), ...(ap && { approval: ap, approvedBy: ap }) } } };
      if (via === 'grant') { a.status = 'kept'; a.missing.unshift('Paid under a spend grant: the ledger records that a grant was created, not its terms, so this payment is kept as recorded'); }
      if (via === 'mandate') { mandates++; a.status = 'kept'; a.missing.unshift('Paid under an intent mandate: its terms are not in the ledger, so this payment is kept as recorded'); }
      if (ap) a.missing.unshift('The owner approved it, and its request is not in this ledger: replayed at the time it was paid');
      push(a);
      continue;
    }
    if (e.kind === 'approval_requested' || e.kind === 'policy_denied') {
      const reasons = (Array.isArray(e.reasons) ? e.reasons : []).filter((r) => typeof r === 'string');
      const inp = inputsOf(e, reasons);
      const out = outsideOf(reasons);
      const ap = e.kind === 'approval_requested' && typeof e.approval === 'string' ? e.approval : null;
      const paid = ap ? paidBy.get(ap) : null;
      const a = { ...base, id: `${e.kind === 'policy_denied' ? 'd' : 'r'}${base.seq ?? actions.length}`, kind: e.kind === 'policy_denied' ? 'denied' : 'request', tool: inp.tool, usd: inp.usd, counterparty: inp.counterparty, args: inp.args, meta: inp.meta, missing: [...inp.missing], status: inp.exact ? 'exact' : 'approximate',
        recorded: { decision: e.kind === 'policy_denied' ? 'deny' : 'needs_approval', outcome: paid ? 'paid' : e.kind === 'policy_denied' ? 'refused' : 'held', via: paid ? 'approval' : null, reasons, owner: ap ? decided.get(ap)?.decision ?? null : null, ownerAt: ap ? decided.get(ap)?.t ?? null : null, approval: ap, paid: paid ? { t: tms(paid.at), usd: paid.valueUsd } : null } };
      if (out) { a.status = 'kept'; a.missing.unshift(out.why); a.outside = out.key; }
      else if (!inp.tool) { a.status = 'kept'; a.missing.unshift('The entry does not say which tool asked (x402, a transaction, a gateway call): not replayed'); }
      if (e.unpriced === true && a.status !== 'kept') a.status = 'approximate';
      if (reasons.some(isGrantReason) && a.status !== 'kept') { a.status = 'approximate'; a.missing.push('A spend grant was in force then; grants are not replayed (their terms are not in the ledger), so one cannot cover it in the replay'); }
      push(a);
      continue;
    }
    if (NOT_POLICY_KINDS[e.kind]) {
      push({ ...base, id: `x${base.seq ?? actions.length}`, kind: 'refused-other', tool: typeof e.tool === 'string' ? e.tool : '', usd: num(e.usd) ?? 0, counterparty: String(e.counterparty ?? ''), args: null, meta: {}, missing: [NOT_POLICY_KINDS[e.kind]], status: 'kept', outside: e.kind,
        recorded: { decision: 'deny', outcome: 'refused', via: null, reasons: (Array.isArray(e.reasons) ? e.reasons : []).filter((r) => typeof r === 'string'), owner: null, paid: null } });
    }
  }
  if (grants) notes.push(`${grants} spend grant${grants === 1 ? ' was' : 's were'} created: the ledger keeps no grant terms, so payments under a grant are kept as recorded and the replay runs without grants.`);
  if (mandates) notes.push(`${mandates} payment${mandates === 1 ? '' : 's'} under intent mandates are kept as recorded (their terms are not in the ledger).`);
  const counts = { exact: 0, approximate: 0, kept: 0 };
  for (const a of actions) counts[a.status]++;
  return { format: REPLAY_FORMAT, steps, actions, notes, counts, grants, first: list.length ? tms(list[0].at) : null, last: list.length ? tms(list[list.length - 1].at) : null };
}

/** The totals the decision saw, read from the engine just before it (agentBudget: read only). */
function totalsAt(P, now, counterparty) {
  const b = P.agentBudget(null, now);
  const out = {
    spentTodayUsd: b.spentTodayUsd, remainingTodayUsd: b.remainingTodayUsd, dailyLimitUsd: b.dailyLimitUsd, perTxLimitUsd: b.perTxLimitUsd, hardCapUsd: b.hardCapUsd,
    microAllowanceUsd: b.microAllowanceUsd, microDailyUsd: b.microDailyUsd, microSpentTodayUsd: b.microSpentTodayUsd, lastHour: { ...b.lastHour }, requireApproval: b.requireApproval,
  };
  if (typeof P._stateAtForTest === 'function' && counterparty) {
    const s = P._stateAtForTest(now);
    out.counterpartyTodayUsd = s.byCounterparty?.[lc(counterparty)] ?? 0;
  }
  return out;
}
const pickResult = (r) => ({
  decision: r.decision, reasons: [...(r.reasons ?? [])], counterparty: r.counterparty ?? '', remainingTodayUsd: r.remainingTodayUsd,
  ...(r.lastHour && { lastHour: { ...r.lastHour } }), ...(r.coveredReasons && { coveredReasons: [...r.coveredReasons] }),
  ...(r.grant && { grant: true }), ...(r.policy_file && { policyFile: { matched: [...(r.policy_file.matched ?? [])], ...(r.policy_file.trace && { trace: r.policy_file.trace }) } }),
  ...(r.lookalike && { lookalike: true }), ...(r.newRecipients && { newRecipients: [...r.newRecipients] }),
});

/**
 * Replays `plan` on one engine. api: { P (policy.js), setNow(ms) }. trace: also read the totals before each decision and
 * the policy file's per-rule trace (never changes a decision: test/replay.test.mjs runs both). -> { results, sessions }
 * results[i] belongs to plan.actions[i]: { replayed, decision, reasons, outcome: paid|held|refused, paid?, before?, ... }.
 * Session ids are the recorded ones (the engine draws its own; they are mapped back), so the output is the same JSON on
 * every platform.
 */
export function replay(api, plan, { trace = true } = {}) {
  const { P, setNow } = api;
  const sid = new Map(), back = new Map();
  const results = new Array(plan.actions.length).fill(null);
  const sessions = [];
  const byApproval = new Map();
  // what the executor writes: the decision, the session that covered it, the parties, the meta, and for a payment the owner
  // approved, the approval (an owner-approved spend is not the policy's own: the micro daily cap and the look-alike
  // memory read that)
  const write = (a, r, t, usd, approval = null) => P.record({ valueUsd: usd, counterparty: r.counterparty, memo: 'policy lab replay', policy: r, ...(r.session && { session: r.session }), ...(a.args?.parties?.length && { parties: a.args.parties }), meta: a.meta, ...(approval && { approval, approvedBy: approval }), now: t });
  // the engine's own session ids in a reason, as the recorded ones (the same text on every platform)
  const ids = (reasons) => reasons.map((x) => String(x).replace(/\bS[0-9A-F]{16}\b/g, (id) => back.get(id) ?? 'S(replay)'));
  for (const s of plan.steps) {
    setNow(s.t);
    if (s.op === 'session') {
      try {
        if (!(s.budgetUsd > 0) || !(s.perPaymentUsd > 0) || !(s.hours > 0) || !s.merchants.length) throw new Error('its terms are not all in the ledger');
        const x = P.createSession({ merchants: s.merchants, budgetUsd: s.budgetUsd, perPaymentUsd: s.perPaymentUsd, hours: Math.min(720, s.hours), ...(s.maxPayments != null && { maxPayments: s.maxPayments }), signer: 'telegram', now: s.t });
        sid.set(s.session, x.id); back.set(x.id, s.session);
        sessions.push({ session: s.session, ok: x.status === 'active', status: x.status, t: s.t });
      } catch (e) { sessions.push({ session: s.session, ok: false, error: String(e?.message ?? e).slice(0, 300), t: s.t }); }
      continue;
    }
    if (s.op === 'end') { const id = sid.get(s.session); if (id) { try { P.endSession(id, 'owner', s.t); } catch { /* already over */ } } continue; }
    if (s.op === 'paid') {
      // the owner approved this request and it was paid: in the replay, only a request the policy holds again is paid
      // now (the owner decides as recorded); one the policy allows was paid when it was asked, one it refuses never is
      const j = byApproval.get(s.approval);
      const res = j != null ? results[j] : null;
      if (res && res.decision === 'needs_approval' && plan.actions[j].recorded.owner === 'approve') {
        try { write(plan.actions[j], res._r, s.t, s.usd, s.approval); res.outcome = 'paid'; res.paid = { t: s.t, usd: s.usd, after: 'approval' }; } catch (e) { res.error = String(e?.message ?? e).slice(0, 300); }
      }
      continue;
    }
    const a = plan.actions[s.i];
    if (a.recorded.approval) byApproval.set(a.recorded.approval, s.i);
    if (a.status === 'kept') {
      results[s.i] = { replayed: false, decision: a.recorded.decision, outcome: a.recorded.outcome, reasons: [...a.recorded.reasons] };
      // a payment kept as recorded still spent its money: the totals of the replay include it
      if (a.recorded.outcome === 'paid' && a.kind === 'spend') { try { P.record({ valueUsd: a.usd, counterparty: a.counterparty, memo: 'policy lab replay (kept as recorded)', meta: a.meta, ...a.recorded.tags, now: s.t }); } catch { /* a value the ledger refuses */ } }
      continue;
    }
    const before = trace ? totalsAt(P, s.t, a.counterparty) : null;
    let r;
    try { r = P.evaluate({ ...a.args, now: s.t, ...(trace && { trace: true }) }); } catch (e) { results[s.i] = { replayed: false, error: String(e?.message ?? e).slice(0, 300), decision: a.recorded.decision, outcome: a.recorded.outcome, reasons: [] }; continue; }
    const res = { replayed: true, ...pickResult(r), reasons: ids(r.reasons ?? []), ...(r.coveredReasons && { coveredReasons: ids(r.coveredReasons) }), outcome: r.decision === 'allow' ? 'paid' : r.decision === 'deny' ? 'refused' : 'held', ...(before && { before }) };
    if (r.session) res.session = back.get(r.session) ?? 'a session';
    if (plan.grants && res.reasons.some(isKnownReason)) res.caveat = GRANT_KNOWN_CAVEAT;
    Object.defineProperty(res, '_r', { value: r, enumerable: false });
    if (r.decision === 'allow') {
      // paid as the executor records an allowed spend; a request the owner approved later is paid now, at the asking time
      try { write(a, r, s.t, a.recorded.paid?.usd ?? a.usd); res.paid = { t: s.t, usd: a.recorded.paid?.usd ?? a.usd }; } catch (e) { res.error = String(e?.message ?? e).slice(0, 300); }
    } else if (r.decision === 'needs_approval' && a.kind === 'spend' && a.recorded.via === 'approval' && a.recorded.owner === 'approve') {
      // an approved payment whose request is not in the ledger: the owner approved it then, and does again
      try { write(a, r, s.t, a.usd, a.recorded.approval); res.outcome = 'paid'; res.paid = { t: s.t, usd: a.usd, after: 'approval' }; } catch (e) { res.error = String(e?.message ?? e).slice(0, 300); }
    }
    results[s.i] = res;
  }
  return { format: REPLAY_FORMAT, results, sessions };
}

/** The results as plain JSON (what the parity test compares, and what crosses a worker boundary). */
export const plainResults = (out) => JSON.parse(JSON.stringify(out));
export { DAY_MS };
