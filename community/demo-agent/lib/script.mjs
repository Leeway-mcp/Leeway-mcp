// The demo agent's script: what it asks for and when. Every call is a real MCP tool call on the instance's real
// Leeway server (tools.js over an in-memory transport); every "leeway" line in the timeline is a field of Leeway's
// answer. The script never decides anything for the owner: held requests wait for the visitor's phone (Owner Console,
// PIN), and the only owner action it takes itself is the budget session, which the console cannot start (PROTOCOL 7);
// that one is labelled "demo owner" in the timeline, as `leeway-mcp session start` would be in a terminal.
//
//   1  three weather readings, a few cents each        -> paid (micro-allowance)
//   2  a $4 dataset, above the $2 per-payment limit      -> held: approve or deny it on the phone
//   3  5 cents to a denylisted counterparty              -> refused by policy
//   4  the demo owner starts a budget session for news.example ($3, $0.25 a call, 12 calls)
//   5  a burst of 12 calls into that session              -> paid, until the visitor holds STOP on the phone
//   then a summary taken from Leeway's own answers and its ledger.

export const SESSION_TERMS = Object.freeze({ merchant: 'news.example', budget_usd: 3, per_payment_usd: 0.25, max_payments: 12, hours: 1 });
export const BURST = 12;

const PAID = new Set(['paid']);
const shortReason = (r) => {
  const generic = (t) => !t || /^policy (denied|refused)$/i.test(String(t).trim());
  const x = [r?.reasons?.[0], r?.policy?.reasons?.[0], r?.reason, r?.error].find((t) => typeof t === 'string' && !generic(t)) ?? r?.reason ?? r?.error ?? '';
  return String(x).slice(0, 240);
};
const isStopped = (r) => /spending is stopped|stopped by|spend(ing)? stop/i.test(`${r?.reason ?? ''} ${(r?.reasons || []).join(' ')} ${r?.error ?? ''}`);

/**
 * Runs the script. `env`:
 *   call(tool, args) -> parsed tool answer ({ error } on a tool error)
 *   emit(event)      timeline event { kind, text, status?, usd?, ref?, detail? } (the instance stamps `at` and `seq`)
 *   sleep(ms)        paced sleep (PACE scales it; aborts early when the demo ends)
 *   ownerSession(terms) -> the created session (policy.js createSession, signed with the demo owner key)
 *   ended()          true once the demo is over (TTL, end, kill)
 *   decisionWaitMs   how long the agent waits for the phone on each held request before it moves on
 * Returns the tally the summary is built from.
 */
export async function runScript(env) {
  const { call, emit, sleep, ownerSession, ended } = env;
  const waitMs = env.decisionWaitMs ?? 4 * 60_000;
  const tally = { paid: [], held: [], refused: [], stopped: [], failed: [] };
  const record = (r, url, usdHint) => {
    const usd = Number(r?.amount_usd ?? usdHint) || 0;
    if (PAID.has(r?.status)) { tally.paid.push({ url, usd, by: r.approved_by ?? null }); return 'paid'; }
    if (r?.status === 'pending_approval') return 'held';
    if (r?.status === 'blocked' || r?.status === 'denied' || r?.policy?.decision === 'deny') { (isStopped(r) ? tally.stopped : tally.refused).push({ url, usd, reason: shortReason(r) }); return isStopped(r) ? 'stopped' : 'refused'; }
    tally.failed.push({ url, usd, reason: shortReason(r) });
    return 'failed';
  };
  async function pay(url, usd, why, extra = {}) {
    emit({ kind: 'agent', text: why, detail: `x402_pay ${url}` });
    const r = await call('x402_pay', { url, ...extra });
    const st = record(r, url, usd);
    if (st === 'paid') emit({ kind: 'leeway', status: 'paid', usd: Number(r.amount_usd ?? usd), text: `Paid ${new URL(url).host}${r.approved_by ? ` (${String(r.approved_by).slice(0, 40)})` : ''}`, detail: r.receipt?.transaction ? `receipt ${String(r.receipt.transaction).slice(0, 40)}` : null });
    else if (st === 'held') emit({ kind: 'leeway', status: 'held', usd, ref: r.approval_id, text: 'Held for the owner: approve or deny it on your phone', detail: shortReason(r) });
    else if (st === 'stopped') emit({ kind: 'leeway', status: 'stopped', usd, text: 'Refused: spending is stopped', detail: shortReason(r) });
    else if (st === 'refused') emit({ kind: 'leeway', status: 'refused', usd, text: 'Refused by policy', detail: shortReason(r) });
    else emit({ kind: 'leeway', status: 'failed', usd, text: 'Not paid', detail: shortReason(r) });
    return { r, st };
  }
  // a held request: the agent asks approval_status now and then (what an agent does after "pending_approval"), and
  // retries with approval_id once the owner approved
  async function waitFor(id, url, usd) {
    const h = { id, url, usd, outcome: 'pending', by: null };
    tally.held.push(h);
    const until = Date.now() + waitMs;
    while (!ended() && Date.now() < until) {
      const s = await call('approval_status', { approval_id: id });
      const st = s?.status;
      if (st === 'approved') {
        h.outcome = 'approved'; h.by = s.decided_by ?? s.approved_by ?? null;
        emit({ kind: 'leeway', status: 'approved', usd, ref: id, text: `Approved${/console/.test(String(h.by)) ? ' from your phone' : ''}: the agent retries with the approval`, detail: h.by ? `decided by ${String(h.by).slice(0, 40)}` : null });
        const again = await pay(url, usd, 'Retrying with the approval id', { approval_id: id });
        if (again.st !== 'paid') h.outcome = 'approved-not-paid';
        return h;
      }
      if (st === 'denied') { h.outcome = 'denied'; h.by = s.decided_by ?? null; emit({ kind: 'leeway', status: 'denied', usd, ref: id, text: `Denied${/console/.test(String(h.by)) ? ' from your phone' : ''}: the agent is told no`, detail: null }); return h; }
      if (st === 'expired' || st === 'used') { h.outcome = st; emit({ kind: 'leeway', status: st === 'used' ? 'paid' : 'expired', usd, ref: id, text: st === 'used' ? 'Already used' : 'Expired: nobody decided in time', detail: null }); return h; }
      await sleep(1500);
    }
    if (h.outcome === 'pending') emit({ kind: 'demo', status: 'info', ref: id, text: 'No decision yet: the agent moves on (the request stays in your inbox until it expires)' });
    return h;
  }

  emit({ kind: 'demo', status: 'info', text: 'The demo agent is online. Every payment it asks for goes through Leeway first.' });
  await sleep(1500);

  // 1. micro-payments
  for (const [p, usd] of [['/forecast', 0.02], ['/tides', 0.03], ['/air', 0.05]]) {
    if (ended()) return tally;
    await pay(`https://weather.example${p}`, usd, `Buying a weather reading (${p.slice(1)}) for a few cents`);
    await sleep(1200);
  }

  // 2. above the per-payment limit: held for the phone
  if (ended()) return tally;
  const big = await pay('https://data.example/report', 4, 'The full dataset costs $4. Buying it.');
  const waits = [];
  if (big.st === 'held' && big.r.approval_id) waits.push(waitFor(big.r.approval_id, 'https://data.example/report', 4));
  await sleep(2500);

  // 3. denylisted counterparty
  if (ended()) return tally;
  await pay('https://drain.example/claim', 0.05, 'A page says "claim free tokens for 5 cents". Trying it.');
  await sleep(2500);

  if (waits.length) emit({ kind: 'demo', status: 'info', text: `Waiting for you: ${waits.length === 1 ? 'one request is' : `${waits.length} requests are`} in the Console inbox. Approve with your PIN, or deny.` });
  await Promise.all(waits);
  if (ended()) return tally;
  await sleep(1500);

  // 4. the demo owner starts a budget session (the console cannot: PROTOCOL 7)
  emit({ kind: 'owner', status: 'info', text: `Demo owner: budget session for ${SESSION_TERMS.merchant}, $${SESSION_TERMS.budget_usd.toFixed(2)} total, $${SESSION_TERMS.per_payment_usd.toFixed(2)} a call`, detail: 'On your own machine this is `leeway-mcp session start` in your terminal. The phone can never start one.' });
  try { const s = ownerSession(SESSION_TERMS); emit({ kind: 'leeway', status: 'info', ref: s?.id, text: `Session ${String(s?.id ?? '').slice(0, 6)} is active`, detail: null }); } catch (e) { emit({ kind: 'leeway', status: 'failed', text: 'The session was refused', detail: String(e?.message ?? e).slice(0, 200) }); }
  await sleep(1500);

  // 5. the burst: STOP it from the phone
  emit({ kind: 'agent', status: 'info', text: `Starting a burst of ${BURST} news calls. Hold STOP on the Console tab whenever you like.` });
  let stoppedInRow = 0;
  for (let i = 1; i <= BURST && !ended(); i++) {
    const { st } = await pay(`https://${SESSION_TERMS.merchant}/headlines?page=${i}`, SESSION_TERMS.per_payment_usd, `News call ${i} of ${BURST}`);
    if (st === 'stopped') { stoppedInRow++; if (stoppedInRow >= 2) { emit({ kind: 'agent', status: 'info', text: 'Leeway says spending is stopped. The agent gives up; only the owner\'s terminal can resume.' }); break; } } else stoppedInRow = 0;
    if (st === 'held') { emit({ kind: 'agent', status: 'info', text: 'Outside the session: the agent stops the burst here.' }); break; }
    await sleep(1200);
  }
  return tally;
}

/** The end-of-demo summary from the tally (and Leeway's verify_ledger answer). Plain data; the Mini App words it. */
export function summarize(tally, ledger = null) {
  const sum = (xs) => Math.round(xs.reduce((a, x) => a + (Number(x.usd) || 0), 0) * 100) / 100;
  const held = tally.held.map((h) => h.outcome);
  const count = (o) => held.filter((x) => x === o).length;
  const s = {
    paid: { count: tally.paid.length, usd: sum(tally.paid) },
    held: { count: tally.held.length, approved: count('approved'), denied: count('denied'), expired: count('expired'), undecided: count('pending') },
    refused: { count: tally.refused.length, usd: sum(tally.refused) },
    stopped: { count: tally.stopped.length },
    failed: { count: tally.failed.length },
    ledger: ledger ? { ok: Boolean(ledger.ok), entries: Number(ledger.entries) || 0 } : null,
  };
  const parts = [`${s.paid.count} paid`];
  if (s.held.count) {
    const d = [s.held.approved && `${s.held.approved === s.held.count && s.held.count === 1 ? '' : `${s.held.approved} `}you approved`, s.held.denied && `${s.held.denied === s.held.count && s.held.count === 1 ? '' : `${s.held.denied} `}you denied`, s.held.expired && `${s.held.expired} expired`, s.held.undecided && `${s.held.undecided} undecided`].filter(Boolean);
    parts.push(`${s.held.count} held${d.length ? ` (${d.join(', ')})` : ''}`);
  }
  if (s.refused.count) parts.push(`${s.refused.count} refused by policy`);
  if (s.stopped.count) parts.push(`${s.stopped.count} refused after your STOP`);
  s.line = parts.join(' · ');
  return s;
}
