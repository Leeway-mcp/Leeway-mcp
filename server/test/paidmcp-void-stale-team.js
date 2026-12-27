// Paid MCP in team mode (LEEWAY_PAID_MCP=preview with LEEWAY_APPROVERS_FILE, 1.12): an x402_mcp_pay approval the team
// approved (its quorum of signed votes, recorded in the ledger) and that is then refused because the pay-to or price pins
// it was asked against changed is settled unused, as an owner's is (paidmcp-void-stale.js): one approval_voided entry,
// so it never pays later, also when the pins return. Only from what the ledger records and the votes prove: no quorum,
// no settle. Offline: the local paid MCP server fixture (127.0.0.1, stub facilitator, Base Sepolia terms) and the chain
// stub. In T1-T7 the pins move by a direct write of the pins file (`pinsAside`, as another program or an older version
// paying the same server would), so they test the refusal path; T8 moves them with team-approved payments (the sweep).
//
//   T1 the team flow: asked at pins A / 10000 for A / 20000; one vote of two (pending), the pins move to B / 10000;
//      presented while pending: refused as waiting, nothing settled; the second vote meets the quorum; presented for its
//      terms: refused and settled; a vote after that is refused and logged; voteRef reads expired; the pins return to
//      A / 10000: still refused, nothing signed
//   T2 quorum respected: a request with one vote forged as approved in approvals.json, and an approved one with a vote
//      removed from approvals.json, are refused and never settled; restored, they keep their normal course
//   T3 another agent: ops presenting treasury's approval (also with approvals.json forged to name ops) settles nothing,
//      and treasury still pays with it
//   T4 one member: a deny after the quorum is refused (the request is decided) and settles nothing; the approval pays
//   T5 the parked idempotency key is released by the team void: the same key asks the team again (a new id)
//   T6 approvals.json rolled back to its approved copy still reads settled (healed from the ledger), the ledger refuses
//      the use, and the ledger verifies
//   T7 an unsigned first approval_decided (a forged deny before the team's, a forged approve before the quorum) neither
//      blocks nor allows a settle on the refusal path
//   T8 the sweep after a payment that moves the pins (1.12, voidMovedPins) in team mode: its reference is the quorum
//      record, so a forged first deny keeps neither an approved nor a pending team request open; a request an approver
//      denied with a signed vote is left alone; without a forged entry it is swept as before
process.env.LEEWAY_X402_ALLOW_LOOPBACK = 'on';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { generatePrivateKey } from 'viem/accounts';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-paidmcp-void-team-'));
const keypair = () => crypto.generateKeyPairSync('ed25519');
const spki = (k) => k.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
const sha = (t) => crypto.createHash('sha256').update(t).digest('hex');
const K = { alice: keypair(), bob: keypair(), carol: keypair() };
const approversFile = path.join(dir, 'approvers.json');
fs.writeFileSync(approversFile, JSON.stringify({ approvers: ['alice', 'bob', 'carol'].map((id) => ({ id, name: id, publicKey: spki(K[id]) })) }, null, 2), { mode: 0o600 });
Object.assign(process.env, {
  LEEWAY_CONFIG: 'none', LEEWAY_PAID_MCP: 'preview', LEEWAY_PAID_MCP_LOCAL: 'on',
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'), LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_INTENTS: path.join(dir, 'intents.json'), LEEWAY_IDEMPOTENCY: path.join(dir, 'idem'), LEEWAY_PAID_MCP_PINS: path.join(dir, 'pins.json'),
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'no-owner-key.json'), LEEWAY_OWNER_PUBKEY: '', LEEWAY_POLICY_FILE: '',
  LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '0.05',
  LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', LEEWAY_REQUIRE_APPROVAL: 'true',
  LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: '', LEEWAY_COUNTERPARTY_LIMITS: '', LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_APPROVAL_WEBHOOK: '',
  LEEWAY_AGENT_KEY: generatePrivateKey(), LEEWAY_AGENT_KEY_FILE: path.join(dir, 'none.json'), LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_ACCOUNT: 'eoa',
  LEEWAY_AGENTS: JSON.stringify({ agents: [{ id: 'ops', tokenHash: sha('o-token'), profile: 'full' }, { id: 'treasury', tokenHash: sha('t-token'), profile: 'full' }] }), LEEWAY_AGENTS_FILE: '', LEEWAY_AGENT_ID: '',
  LEEWAY_X402_INDEX: '', LEEWAY_SANCTIONS: 'off',
  // team mode: three approvers, every request needs two of them
  LEEWAY_APPROVERS_FILE: approversFile, LEEWAY_APPROVERS: '', LEEWAY_QUORUM: 'default=2', LEEWAY_QUORUM_DENY_VETO: '',
  // without an owner key the team counts only with the owner's explicit opt-out (team.js signedOk), as team-approvals.js runs
  LEEWAY_UNKEYED_OWNER: 'agent-can-approve',
});
for (const k of Object.keys(process.env)) if (k.startsWith('LEEWAY_RADAR') || k.startsWith('LEEWAY_SESSION_') || k.startsWith('LEEWAY_GRANT_MAX') || k.startsWith('LEEWAY_PROFILE') || k.startsWith('LEEWAY_INTENT_') || k === 'LEEWAY_TOOLS' || k === 'LEEWAY_UNATTENDED') delete process.env[k];

const realFetch = globalThis.fetch;
await import('./fixtures/chain-stub.mjs');
const stubFetch = globalThis.fetch;
globalThis.fetch = (input, init) => (/^http:\/\/(127\.0\.0\.1|localhost):/.test(typeof input === 'string' ? input : input?.url ?? String(input)) ? realFetch(input, init) : stubFetch(input, init));

const { configErrors } = await import('../src/config.js');
const AG = await import('../src/agents.js');
const T = await import('../src/team.js');
const { startPaidMcpServer } = await import('./fixtures/paid-mcp-server.mjs');
const { payMcpTool, pinsForTest, challengeFromResult } = await import('../src/paidmcp.js');
const { withIdempotency, toolScope, withoutKeys } = await import('../src/idempotency.js');
const { contextFor } = await import('../src/tools.js');
const { decide, getApproval, getApprovalRecord, voteRef } = await import('../src/approvals.js');
const P = await import('../src/policy.js');

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${String(extra).slice(0, 300)}` : ''}`); if (cond) passed++; else failed++; };
const why = (r) => [r.reason, ...(r.reasons ?? []), ...(r.policy?.reasons ?? [])].filter(Boolean).join(' | ');
const throwsLike = (fn, re) => { try { fn(); return false; } catch (e) { return re.test(e.message) || (console.log(`    (threw: ${e.message})`), false); } };
const entries = () => fs.readFileSync(process.env.LEEWAY_LEDGER_LOG, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
const of = (kind, id) => entries().filter((e) => e.kind === kind && (e.approval ?? e.target) === String(id).toUpperCase());
const vote = (id, who, decision = 'approve') => decide(id, decision, who, { signer: K[who].privateKey, approver: who });
const storeText = () => fs.readFileSync(process.env.LEEWAY_APPROVALS, 'utf8');
const editItem = (id, fn) => { const d = JSON.parse(storeText()); fn(d.items.find((x) => x.id === String(id).toUpperCase())); fs.writeFileSync(process.env.LEEWAY_APPROVALS, JSON.stringify(d, null, 2)); };
const clean = async () => ({ cybercrime: '0', phishing_activities: '0', contract_address: '0' });
const ops = AG.getAgent('ops'), treasury = AG.getAgent('treasury');
const ctxOf = (agent) => ({ ...contextFor(agent), addressSecurity: clean });

const A = '0x2222222222222222222222222222222222222222';
const B = '0x7777777777777777777777777777777777777777';
const opened = [];
async function scenario(state, agent = ops) {
  const srv = await startPaidMcpServer(state);
  const client = new Client({ name: 'void-stale-team', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(srv.url)));
  opened.push({ srv, client });
  const accepts = async (tool = 'weather') => challengeFromResult(await client.callTool({ name: tool, arguments: {} })).paymentRequired.accepts;
  const pay = async (approvalId, acc, who = agent, tool = 'weather') => payMcpTool(ctxOf(who), { serverUrl: srv.url, tool, args: {}, accepts: acc ?? (await accepts(tool)), approvalId });
  const payKeyed = async (key, approvalId, acc, who = agent, tool = 'weather') => {
    const args = { server_url: srv.url, tool, arguments: {}, accepts: acc ?? (await accepts(tool)), idempotency_key: key, ...(approvalId && { approval_id: approvalId }) };
    return withIdempotency({ key, scope: toolScope(who.bindId), tool: 'x402_mcp_pay', params: withoutKeys(args), approvalId: approvalId ?? null, agentId: who.bindId }, () => payMcpTool(ctxOf(who), { serverUrl: srv.url, tool, args: {}, accepts: args.accepts, approvalId }));
  };
  const host = new URL(srv.url).host;
  // the pins of one agent scope for this server (keys start with the scope)
  const pins = (who = agent, tool = 'weather') => {
    const p = pinsForTest();
    const payTo = Object.entries(p.payTo ?? {}).filter(([k]) => k === `${who.bindId}|${host}`).map(([, v]) => v.payTo);
    const price = Object.entries(p.price ?? {}).filter(([k]) => k.startsWith(`${who.bindId}|${host}|${tool}|`)).map(([, v]) => v.amount);
    return JSON.stringify({ payTo, price });
  };
  const PN = (payTo, price) => JSON.stringify({ payTo: [payTo.toLowerCase()], price: [price] });
  // the pins move without a payment of this server (another program, an older version paying the same server)
  const pinsAside = (payTo, amount, who = agent, tool = 'weather') => {
    const p = pinsForTest(), at = new Date().toISOString();
    for (const k of Object.keys(p.payTo)) if (k === `${who.bindId}|${host}`) p.payTo[k] = { payTo: payTo.toLowerCase(), at };
    for (const k of Object.keys(p.price)) if (k.startsWith(`${who.bindId}|${host}|${tool}|`)) p.price[k] = { ...p.price[k], amount, at };
    fs.writeFileSync(process.env.LEEWAY_PAID_MCP_PINS, JSON.stringify(p));
    return pins(who, tool) === PN(payTo, amount);
  };
  return { srv, accepts, pay, payKeyed, pins, PN, pinsAside };
}
// one request asked at pins A / 10000 for A / 20000 (a raised price parks it)
async function asked(s, state, who) {
  await s.pay(undefined, undefined, who); // pins A / 10000
  state.amount = '20000';
  const acc = await s.accepts();
  const r = await s.pay(undefined, acc, who);
  return { acc, r, id: r.approval_id };
}

try {
  check('start-up: no configuration error, team mode on', configErrors.length === 0 && T.teamEnabled() && T.teamErrors().length === 0, [...configErrors, ...T.teamErrors()].join('; '));

  /* ---------- T1: the team flow ---------- */
  console.log('— T1: a team approval refused for changed pins is settled');
  {
    const state = { amount: '10000', payTo: A };
    const s = await scenario(state);
    const { acc, r, id } = await asked(s, state, ops);
    check('T1.1 a raised price parks for the team (two votes needed)', r.status === 'pending_approval' && getApproval(id)?.quorum?.required === 2, `${r.status} ${JSON.stringify(getApproval(id)?.quorum)}`);
    vote(id, 'alice');
    check('T1.2 one vote of two: still pending', getApprovalRecord(id).status === 'pending' && of('approval_vote', id).length === 1, getApprovalRecord(id).status);
    check('T1.3 the pins move to B / 10000 (no payment of this server)', s.pinsAside(B, '10000'), s.pins());
    state.amount = '20000';
    const waiting = await s.pay(id, acc);
    check('T1.4 presented while the quorum is not met: refused as waiting, nothing settled, nothing signed', waiting.status !== 'authorized' && !waiting.result && !waiting.approval_voided && of('approval_voided', id).length === 0 && getApprovalRecord(id).status === 'pending', `${waiting.status} ${why(waiting).slice(0, 140)}`);
    vote(id, 'bob');
    check('T1.5 the second vote meets the quorum: approved, one approval_decided (approve) in the ledger', getApprovalRecord(id).status === 'approved' && of('approval_decided', id).length === 1 && of('approval_decided', id)[0].decision === 'approve' && getApproval(id).quorum?.met === true, JSON.stringify(getApproval(id).quorum));
    const stale = await s.pay(id, acc);
    check('T1.6 presented for its own terms: refused as granted for different parameters, nothing signed', stale.status === 'blocked' && !stale.result && /granted for different parameters/.test(why(stale)) && s.pins() === s.PN(B, '10000'), `${stale.status} ${why(stale).slice(0, 140)}`);
    const v = of('approval_voided', id);
    check('T1.7 ... and settled: approval_voided in the answer, one approval_voided entry (stale pins, the agent named, not a spend), no approval_used', stale.approval_voided === true && v.length === 1 && v[0].reason === 'stale pins' && v[0].agentId === 'ops' && v[0].valueUsd === undefined && of('approval_used', id).length === 0, JSON.stringify(v));
    check('T1.8 the note says it is settled and the next call goes to the approvers', /settled it unused/.test(String(stale.note)) && /without approval_id/.test(String(stale.note)), String(stale.note).slice(0, 200));
    const rec = getApprovalRecord(id), view = getApproval(id);
    check('T1.9 approvals.json reads expired with the void; the votes stay as they were', rec.status === 'expired' && rec.used === false && rec.voided?.reason === 'stale pins' && rec.votes.length === 2, JSON.stringify({ status: rec.status, voided: rec.voided, votes: rec.votes?.length }));
    check('T1.10 approval_status shows it expired with the void, not usable', view.status === 'expired' && view.voided?.reason === 'stale pins' && view.usable !== true, JSON.stringify({ status: view.status, voided: view.voided, usable: view.usable }));
    const before = of('vote_refused', id).length;
    check('T1.11 a vote after the void is refused (the request is expired) and logged as vote_refused', throwsLike(() => vote(id, 'carol'), /already expired/) && of('vote_refused', id).length === before + 1 && of('approval_vote', id).length === 2, `${of('vote_refused', id).map((e) => e.reason).join(',')}`);
    check('T1.12 a deny after the void is refused the same way: the void is never turned into a team decision', throwsLike(() => vote(id, 'carol', 'deny'), /already expired/) && of('approval_decided', id).length === 1 && getApprovalRecord(id).status === 'expired');
    check('T1.13 what a remote approver signs reads expired (teamhttp voteRef)', voteRef(id)?.status === 'expired', JSON.stringify(voteRef(id)));
    check('T1.14 the pins return to A / 10000 (what it was asked against)', s.pinsAside(A, '10000'), s.pins());
    state.amount = '20000';
    const reuse = await s.pay(id, acc);
    check('T1.15 presented again: refused (no longer applies), nothing signed, still one approval_voided and no approval_used', reuse.status === 'blocked' && !reuse.result && /no longer applies/.test(why(reuse)) && of('approval_voided', id).length === 1 && of('approval_used', id).length === 0 && s.pins() === s.PN(A, '10000'), `${reuse.status} ${why(reuse).slice(0, 140)}`);
    const fresh = await s.pay(undefined, acc);
    check('T1.16 the same terms without an approval go to the team again (a new request)', fresh.status === 'pending_approval' && String(fresh.approval_id).toUpperCase() !== String(id).toUpperCase(), `${fresh.status} ${fresh.approval_id}`);
    vote(fresh.approval_id, 'alice'); vote(fresh.approval_id, 'carol');
    const ok = await s.pay(fresh.approval_id, acc);
    check('T1.17 ... and that new team approval pays once: pins A / 20000', ok.status === 'authorized' && s.pins() === s.PN(A, '20000'), `${ok.status} ${why(ok).slice(0, 120)} ${s.pins()}`);
  }

  /* ---------- T2: quorum respected ---------- */
  console.log('— T2: no quorum, no settle');
  {
    const state = { amount: '10000', payTo: A };
    const s = await scenario(state);
    const { acc, id } = await asked(s, state, ops);
    vote(id, 'alice');
    const snap = storeText();
    // one vote of two, written as approved in approvals.json (the agent can write that file)
    editItem(id, (a) => { a.status = 'approved'; a.decidedAt = new Date().toISOString(); a.decidedBy = 'quorum'; });
    s.pinsAside(B, '10000');
    state.amount = '20000';
    const forged = await s.pay(id, acc);
    check('T2.1 one vote forged as approved: refused, never settled (the quorum is not met), nothing signed', forged.status === 'blocked' && !forged.result && !forged.approval_voided && of('approval_voided', id).length === 0, `${forged.status} ${why(forged).slice(0, 140)}`);
    fs.writeFileSync(process.env.LEEWAY_APPROVALS, snap);
    s.pinsAside(A, '10000');
    vote(id, 'bob');
    state.amount = '20000';
    const paid = await s.pay(id, acc);
    check('T2.2 restored: the team completes the quorum and the approval pays at its pins (A / 20000)', paid.status === 'authorized' && s.pins() === s.PN(A, '20000') && of('approval_voided', id).length === 0, `${paid.status} ${why(paid).slice(0, 140)} ${s.pins()}`);

    // an approved request with one of its two votes removed from approvals.json
    state.amount = '30000';
    const acc2 = await s.accepts();
    const r2 = await s.pay(undefined, acc2);
    vote(r2.approval_id, 'alice'); vote(r2.approval_id, 'carol');
    const snap2 = storeText();
    editItem(r2.approval_id, (a) => { a.votes = a.votes.slice(0, 1); });
    s.pinsAside(B, '20000');
    state.payTo = A; state.amount = '30000';
    const thin = await s.pay(r2.approval_id, acc2);
    check('T2.3 a vote removed from approvals.json: refused, never settled (its signatures no longer carry the quorum)', thin.status === 'blocked' && !thin.approval_voided && of('approval_voided', r2.approval_id).length === 0, `${thin.status} ${why(thin).slice(0, 140)}`);
    // a forged signature in place of the removed vote counts for nothing
    editItem(r2.approval_id, (a) => { a.votes = [...a.votes, { ...a.votes[0], approver: 'carol', sig: Buffer.alloc(64, 7).toString('base64') }]; });
    const fake = await s.pay(r2.approval_id, acc2);
    check('T2.4 ... a forged vote signature in its place counts for nothing: still not settled', fake.status === 'blocked' && !fake.approval_voided && of('approval_voided', r2.approval_id).length === 0, `${fake.status} ${why(fake).slice(0, 140)}`);
    fs.writeFileSync(process.env.LEEWAY_APPROVALS, snap2);
    const settled = await s.pay(r2.approval_id, acc2);
    check('T2.5 restored (both signed votes): refused for the changed pins and settled', settled.status === 'blocked' && settled.approval_voided === true && of('approval_voided', r2.approval_id).length === 1, `${settled.status} ${settled.approval_voided}`);
  }

  /* ---------- T3: another agent ---------- */
  console.log('— T3: another agent cannot settle a team approval');
  {
    const state = { amount: '10000', payTo: A };
    const s = await scenario(state, treasury);
    const { acc, id } = await asked(s, state, treasury);
    vote(id, 'alice'); vote(id, 'bob');
    // ops builds its own pins on this server, then the treasury pins move
    state.amount = '10000';
    await s.pay(undefined, undefined, ops);
    s.pinsAside(B, '10000', treasury);
    state.amount = '20000';
    const byOps = await s.pay(id, acc, ops);
    check('T3.1 ops presents treasury\'s approval: refused, not settled', byOps.status !== 'authorized' && !byOps.result && !byOps.approval_voided && of('approval_voided', id).length === 0, `${byOps.status} ${why(byOps).slice(0, 140)}`);
    const snap = storeText();
    editItem(id, (a) => { a.agentId = 'ops'; a.agentName = 'ops'; });
    const forged = await s.pay(id, acc, ops);
    check('T3.2 ... also with approvals.json forged to name ops: the ledger records treasury\'s terms, nothing settled', forged.status !== 'authorized' && !forged.result && !forged.approval_voided && of('approval_voided', id).length === 0, `${forged.status} ${why(forged).slice(0, 140)}`);
    fs.writeFileSync(process.env.LEEWAY_APPROVALS, snap);
    s.pinsAside(A, '10000', treasury);
    state.amount = '20000';
    const own = await s.pay(id, acc, treasury);
    check('T3.3 treasury still pays with its approval at its pins', own.status === 'authorized' && s.pins(treasury) === s.PN(A, '20000'), `${own.status} ${why(own).slice(0, 140)}`);
  }

  /* ---------- T4: one member ---------- */
  console.log('— T4: one member cannot settle what the team approved');
  {
    const state = { amount: '10000', payTo: A };
    const s = await scenario(state);
    const { acc, id } = await asked(s, state, ops);
    vote(id, 'alice'); vote(id, 'bob');
    const refusedBefore = of('vote_refused', id).length;
    check('T4.1 carol denies after the quorum: refused (already approved), logged, nothing settled', throwsLike(() => vote(id, 'carol', 'deny'), /already approved/) && of('vote_refused', id).length === refusedBefore + 1 && of('approval_voided', id).length === 0 && getApprovalRecord(id).status === 'approved');
    state.amount = '20000';
    const paid = await s.pay(id, acc);
    check('T4.2 the team approval pays at its pins (A / 20000)', paid.status === 'authorized' && s.pins() === s.PN(A, '20000') && of('approval_voided', id).length === 0, `${paid.status} ${why(paid).slice(0, 140)}`);
  }

  /* ---------- T5: idempotency ---------- */
  console.log('— T5: the parked key is released by the team void');
  {
    const state = { amount: '10000', payTo: A };
    const s = await scenario(state);
    await s.pay();
    state.amount = '20000';
    const acc = await s.accepts();
    const k = await s.payKeyed('t5-k', null, acc);
    check('T5.1 a raised price parks under key t5-k', k.status === 'pending_approval', why(k));
    vote(k.approval_id, 'alice'); vote(k.approval_id, 'carol');
    const replay = await s.payKeyed('t5-k', null, acc);
    check('T5.2 control: the same key replays the parked request', replay.status === 'pending_approval' && replay.approval_id === k.approval_id && replay.idempotency?.state === 'replayed', `${replay.status} ${replay.idempotency?.state}`);
    s.pinsAside(B, '10000');
    state.amount = '20000';
    const stale = await s.payKeyed('t5-k', k.approval_id, acc);
    check('T5.3 presented under its key: refused and settled', stale.status === 'blocked' && stale.approval_voided === true && of('approval_voided', k.approval_id).length === 1, `${stale.status} ${stale.approval_voided}`);
    const again = await s.payKeyed('t5-k', null, acc);
    check('T5.4 the same key without approval_id asks the team again: a new id, not a replay', again.status === 'pending_approval' && String(again.approval_id).toUpperCase() !== String(k.approval_id).toUpperCase() && !again.idempotency && getApproval(again.approval_id)?.quorum?.required === 2, `${again.status} ${again.approval_id} ${again.idempotency?.state ?? ''}`);
  }

  /* ---------- T6: rollback ---------- */
  console.log('— T6: approvals.json rolled back');
  {
    const state = { amount: '10000', payTo: A };
    const s = await scenario(state);
    const { acc, id } = await asked(s, state, ops);
    vote(id, 'alice'); vote(id, 'bob');
    const snap = storeText();
    s.pinsAside(B, '10000');
    state.amount = '20000';
    const stale = await s.pay(id, acc);
    check('T6.1 settled', stale.approval_voided === true && of('approval_voided', id).length === 1, `${stale.status}`);
    fs.writeFileSync(process.env.LEEWAY_APPROVALS, snap);
    const rec = getApprovalRecord(id);
    check('T6.2 rolled back to its approved copy, it still reads expired with the ledger\'s void', rec.status === 'expired' && rec.voided?.reason === 'stale pins', JSON.stringify({ status: rec.status, voided: rec.voided }));
    check('T6.3 the ledger refuses the use whatever approvals.json says', /no longer applies/.test(String(P.markApprovalUsed(String(id).toUpperCase(), getApprovalRecord(id).paramsHash, Date.now(), 'ops'))));
    s.pinsAside(A, '10000');
    state.amount = '20000';
    const back = await s.pay(id, acc);
    check('T6.4 the pins back: refused, nothing signed, no approval_used', back.status === 'blocked' && !back.result && of('approval_used', id).length === 0, `${back.status} ${why(back).slice(0, 140)}`);
    const v = P.verifyLedger();
    check('T6.5 the ledger verifies', v.ok, JSON.stringify(v).slice(0, 200));
  }

  /* ---------- T7: the team's decision is its signed votes ---------- */
  console.log('— T7: an unsigned first approval_decided neither blocks nor allows a team settle');
  {
    const state = { amount: '10000', payTo: A };
    const s = await scenario(state);
    const { acc, id } = await asked(s, state, ops);
    // the agent (it can write the ledger) appends a first approval_decided "deny" for its own request before the team
    // decides: in team mode that entry carries no signature, and the use goes by the signed votes
    const ph = getApprovalRecord(id).paramsHash;
    P.recordApprovalDecision({ approval: String(id).toUpperCase(), paramsHash: ph, decision: 'deny', by: 'alice', agentId: 'ops' });
    vote(id, 'alice'); vote(id, 'bob');
    check('T7.1 the team approves (its quorum of signed votes); the first approval_decided in the ledger is the forged deny', getApprovalRecord(id).status === 'approved' && of('approval_decided', id)[0]?.decision === 'deny' && getApproval(id).quorum?.met === true, JSON.stringify(of('approval_decided', id).map((e) => e.decision)));
    s.pinsAside(B, '10000');
    state.amount = '20000';
    const stale = await s.pay(id, acc);
    check('T7.2 refused for the changed pins and settled all the same (the votes are the decision)', stale.status === 'blocked' && stale.approval_voided === true && of('approval_voided', id).length === 1, `${stale.status} ${stale.approval_voided} ${why(stale).slice(0, 120)}`);
    s.pinsAside(A, '10000');
    state.amount = '20000';
    const back = await s.pay(id, acc);
    check('T7.3 the pins back: refused, nothing signed (the ABA order stays closed)', back.status === 'blocked' && !back.result && of('approval_used', id).length === 0, `${back.status} ${why(back).slice(0, 140)}`);
    // the other way round: a forged first "approve" on a request the team has not decided settles nothing
    state.amount = '30000';
    const acc2 = await s.accepts();
    const r2 = await s.pay(undefined, acc2);
    P.recordApprovalDecision({ approval: String(r2.approval_id).toUpperCase(), paramsHash: getApprovalRecord(r2.approval_id).paramsHash, decision: 'approve', by: 'alice', agentId: 'ops' });
    vote(r2.approval_id, 'alice');
    editItem(r2.approval_id, (a) => { a.status = 'approved'; a.decidedAt = new Date().toISOString(); });
    s.pinsAside(B, '20000');
    state.payTo = A; state.amount = '30000';
    const early = await s.pay(r2.approval_id, acc2);
    check('T7.4 a forged first approve with one vote of two (approvals.json forged too): not settled', early.status === 'blocked' && !early.approval_voided && of('approval_voided', r2.approval_id).length === 0, `${early.status} ${why(early).slice(0, 140)}`);
  }

  /* ---------- T8: the sweep after a payment that moves the pins ---------- */
  console.log('— T8: the sweep in team mode goes by the quorum record, never by an unsigned approval_decided');
  {
    const state = { amount: '10000', payTo: A };
    const s = await scenario(state);
    await s.pay(); // pins A / 10000
    // three requests asked against A / 10000, each for its own price
    const ask = async (amount) => { state.payTo = A; state.amount = amount; const acc = await s.accepts(); const r = await s.pay(undefined, acc); return { acc, id: r.approval_id, status: r.status }; };
    const forge = (id) => P.recordApprovalDecision({ approval: String(id).toUpperCase(), paramsHash: getApprovalRecord(id).paramsHash, decision: 'deny', by: 'alice', agentId: 'ops' });
    const ap = await ask('20000'); // approved by the team after a forged first deny
    forge(ap.id); vote(ap.id, 'alice'); vote(ap.id, 'bob');
    const pe = await ask('30000'); // pending (one vote of two) after a forged first deny
    forge(pe.id); vote(pe.id, 'alice');
    const dn = await ask('40000'); // denied by an approver's signed vote
    vote(dn.id, 'carol', 'deny');
    const pl = await ask('50000'); // approved, nothing forged (control)
    vote(pl.id, 'alice'); vote(pl.id, 'bob');
    check('T8.1 set up: approved with a forged first deny, pending with a forged first deny, denied by carol, approved (control)', [ap, pe, dn, pl].every((x) => x.status === 'pending_approval') && getApprovalRecord(ap.id).status === 'approved' && of('approval_decided', ap.id)[0]?.decision === 'deny' && getApprovalRecord(pe.id).status === 'pending' && getApprovalRecord(dn.id).status === 'denied' && getApprovalRecord(pl.id).status === 'approved', JSON.stringify([ap, pe, dn, pl].map((x) => getApprovalRecord(x.id).status)));
    // a payment the team approves moves the pay-to pin to B: the sweep runs for this server
    state.payTo = B; state.amount = '10000';
    const mv = await s.pay();
    vote(mv.approval_id, 'alice'); vote(mv.approval_id, 'bob');
    const moved = await s.pay(mv.approval_id);
    check('T8.2 a team-approved payment moves the pins to B / 10000', moved.status === 'authorized' && s.pins() === s.PN(B, '10000'), `${moved.status} ${s.pins()}`);
    const pm = (id) => of('approval_voided', id).filter((e) => e.reason === 'pins moved').length;
    check('T8.3 the approved request with a forged first deny is swept (one approval_voided, pins moved)', pm(ap.id) === 1 && getApprovalRecord(ap.id).status === 'expired', `${pm(ap.id)} ${getApprovalRecord(ap.id).status}`);
    check('T8.4 the pending request with a forged first deny is swept too; a vote on it now is refused and logged', pm(pe.id) === 1 && throwsLike(() => vote(pe.id, 'bob'), /already expired/) && of('vote_refused', pe.id).length >= 1, `${pm(pe.id)} ${getApprovalRecord(pe.id).status}`);
    check('T8.5 the request carol denied with a signed vote is left alone (no approval_voided, still denied)', of('approval_voided', dn.id).length === 0 && getApprovalRecord(dn.id).status === 'denied');
    check('T8.6 control: the approved request with nothing forged is swept as before', pm(pl.id) === 1);
    // the pins return to A / 10000 with another team-approved payment
    state.payTo = A; state.amount = '10000';
    const bk = await s.pay();
    vote(bk.approval_id, 'alice'); vote(bk.approval_id, 'bob');
    const back = await s.pay(bk.approval_id);
    check('T8.7 a team-approved payment moves the pins back to A / 10000', back.status === 'authorized' && s.pins() === s.PN(A, '10000'), `${back.status} ${s.pins()}`);
    state.amount = '20000';
    const aba = await s.pay(ap.id, ap.acc);
    check('T8.8 the swept approval (forged first deny) presented after the pins returned: refused, nothing signed, no approval_used (the ABA order stays closed)', aba.status === 'blocked' && !aba.result && /no longer applies/.test(why(aba)) && of('approval_used', ap.id).length === 0, `${aba.status} ${why(aba).slice(0, 160)}`);
    state.amount = '50000';
    const ctl = await s.pay(pl.id, pl.acc);
    check('T8.9 ... and so is the control', ctl.status === 'blocked' && !ctl.result && of('approval_used', pl.id).length === 0, `${ctl.status} ${why(ctl).slice(0, 120)}`);
    check('T8.10 the ledger verifies', P.verifyLedger().ok);
  }
} catch (e) {
  failed++;
  console.log(`✕ threw: ${e.stack ?? e}`);
} finally {
  for (const { srv, client } of opened) { try { await client.close(); } catch {} try { await srv.close?.(); } catch {} }
}

console.log(`\n${passed} passed, ${failed} failed`);
fs.rmSync(dir, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
