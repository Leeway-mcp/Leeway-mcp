// The operations the parity test replays, the same way against server/src (parity-child.mjs, a child process with a
// scratch state folder) and against the browser bundle (leeway-engine.js, in memory). `api`: { P: policy.js,
// A: approvals.js, O: owner.js, setNow(ms), privateKey(pkcs8 base64) -> that platform's key object }. Returns one plain result per operation, with the ids both sides draw at
// random replaced by #1, #2, ... in the order they first appear, so the two runs can be compared as JSON.

const pick = (r) => (r && typeof r === 'object' ? {
  decision: r.decision, reasons: r.reasons, remainingTodayUsd: r.remainingTodayUsd, counterparty: r.counterparty,
  ...(r.grant && { grant: r.grant }), ...(r.session && { session: r.session }), ...(r.coveredReasons && { coveredReasons: r.coveredReasons }),
  ...(r.lookalike && { lookalike: r.lookalike }), ...(r.newRecipients && { newRecipients: r.newRecipients }), ...(r.recipientStatus && { recipientStatus: r.recipientStatus }),
  ...(r.lastHour && { lastHour: r.lastHour }), ...(r.policy_file && { matched: r.policy_file.matched }),
} : r);
const err = (e) => ({ error: String(e?.message ?? e) });
const tryDo = (fn) => { try { return fn(); } catch (e) { return err(e); } };

export function run(api, ops) {
  const { P, A, O, setNow } = api;
  const slots = [];
  let now = 0;
  const out = [];
  for (const o of ops) {
    if (o.op === 'clock') { now = o.t; setNow(now); out.push(null); continue; }
    switch (o.op) {
      case 'eval': out.push(tryDo(() => pick(P.evaluate({ ...o.args, now })))); break;
      case 'pay': {
        // what the executor does with a decision (execute.js): an allowed spend is recorded, anything else is not
        out.push(tryDo(() => {
          const r = P.evaluate({ ...o.args, now });
          if (r.decision === 'allow') P.record({ valueUsd: o.args.valueUsd, counterparty: r.counterparty, memo: 'parity', policy: r, ...(r.grant && { grant: r.grant }), ...(r.session && { session: r.session }), ...(o.args.parties && { parties: o.args.parties }), now });
          return pick(r);
        }));
        break;
      }
      case 'session': out.push(tryDo(() => { const s = P.createSession({ ...o.args, signer: o.ownerKey ? api.privateKey(o.ownerKey) : o.signer ?? 'telegram', now }); return { id: s.id, status: s.status, left: s.left }; })); break;
      case 'grant': out.push(tryDo(() => { const g = P.createGrant({ ...o.args, signer: o.ownerKey ? api.privateKey(o.ownerKey) : o.signer ?? 'telegram', now }); return { id: g.id, status: g.status, remainingUsd: g.remainingUsd }; })); break;
      case 'ask': out.push(tryDo(() => { const a = A.createApproval({ kind: 'x402', params: o.params, summary: `x402 payment of $${o.usd}`, valueUsd: o.usd, reasons: o.reasons ?? ['parity'], counterparty: o.cp }); slots.push(a.id); return { id: a.id, status: a.status, expires_at: a.expires_at }; })); break;
      case 'decide': out.push(tryDo(() => { const signer = o.ownerKey ? api.privateKey(o.ownerKey) : o.signer === undefined ? 'telegram' : o.signer; const a = A.decide(slots[o.slot], o.decision, o.by ?? (o.ownerKey ? 'cli' : 'telegram'), { signer }); return { status: a.status }; })); break;
      case 'consume': out.push(tryDo(() => ({ why: A.consume(slots[o.slot] ?? o.id, o.params, null, { usd: o.usd }) }))); break;
      case 'check': out.push(tryDo(() => ({ why: A.checkApproval(slots[o.slot], o.params) }))); break;
      case 'drift': out.push(tryDo(() => A.approvalDrift(slots[o.slot], { valueUsd: o.valueUsd, verdict: o.verdict, reasons: o.reasons ?? [], warnings: o.warnings ?? [] }))); break;
      case 'setPolicy': P.policy[o.key] = o.value; out.push(null); break;
      case 'budget': out.push(tryDo(() => { const b = P.agentBudget(null, now); return { spentTodayUsd: b.spentTodayUsd, remainingTodayUsd: b.remainingTodayUsd, microSpentTodayUsd: b.microSpentTodayUsd, microDailyUsd: b.microDailyUsd }; })); break;
      case 'grants': out.push(tryDo(() => P.listGrants({ now }).map((g) => ({ id: g.id, status: g.status, remainingUsd: g.remainingUsd })))); break;
      case 'sessions': out.push(tryDo(() => P.listSessions({ now }).map((s) => ({ id: s.id, status: s.status, remainingUsd: s.remainingUsd, paymentsLeft: s.paymentsLeft })))); break;
      case 'ownerKey': out.push(tryDo(() => { O.requireOwnerKey(o.what); return { ok: true }; })); break;
      case 'stop': out.push(tryDo(() => { P.stopSpending({ by: 'cli', reason: o.reason ?? 'parity' }, now); return { stopped: true }; })); break;
      default: throw new Error(`unknown op ${o.op}`);
    }
  }
  return normalizeIds(out);
}

const ID_RE = /\b[GS]?[0-9A-F]{16}\b/g;
/** The results as JSON with random ids replaced by #n in order of appearance. */
export function normalizeIds(v) {
  const map = new Map();
  return JSON.parse(JSON.stringify(v).replace(ID_RE, (id) => { if (!map.has(id)) map.set(id, `#${map.size + 1}`); return map.get(id); }));
}
