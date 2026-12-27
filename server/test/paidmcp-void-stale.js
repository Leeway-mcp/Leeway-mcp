// Paid MCP (LEEWAY_PAID_MCP=preview, 1.11): an x402_mcp_pay approval refused because the pay-to or price pins it was asked
// against changed is settled unused (an approval_voided ledger entry, reason "stale pins"), so it never pays later, also
// when the pins return to those values within its use-by time (rc2 review F3). Offline: the local paid MCP server fixture
// (127.0.0.1, stub facilitator, Base Sepolia terms, nothing settled) and the chain stub.
//
//   V1 the ABA order (rc2 P6, with the stale refusal reached): o1 asked at pins A / 10000 for A / 20000; the owner moves
//      the pins to B / 10000; o1 presented for its terms is refused and settled; the owner moves the pins back to A / 10000;
//      o1 presented again is refused, nothing signed, the pins stay
//   V2 under an idempotency key: the same key afterwards asks the owner again (a new approval id, not a replay of the
//      parked request); presenting the settled id under it is still refused; the new approval pays under the same key
//   V3 the refusal without the key releases the request parked under the key too
//   V4 nothing else is settled: an x402_pay approval presented to x402_mcp_pay, an x402_mcp_pay approval presented for
//      another tool, and one presented with other terms stay usable for what they were asked for
//   V5 the ledger is the record: approvals.json rolled back to "approved" still reads settled (healed from the ledger) and
//      the ledger refuses the use (markApprovalUsed), also in a second process
//   V6 what the owner sees: approval_status (agent view), `leeway-mcp approvals` (list and one id), the dashboard data and
//      page, the Owner Console's recent list, the ledger export row, spend radar (a settled approval is not "expired unused")
//   V7 older versions: the entry is not a spend (no valueUsd) and the chain verifies. With LEEWAY_TEST_OLDER_SRC naming an
//      older server's src folder (with its dependencies reachable, e.g. a `git archive` of release/1.10 with node_modules
//      next to it), that version reads the same state: its ledger verifies, today's spend is the same, the approval reads
//      expired and is refused, and its export lists the entry
//   V8 nothing in approvals.json decides a void (red team RT-F3): forged kind / agent / status on another agent's approval,
//      a pending request, a request whose ledger entry records no terms (asked before 1.11); a store rolled back to its
//      pending copy still shows the void everywhere and releases the key; a pins file another program holds open is a
//      plain refusal, never a void; a `voided` written into approvals.json releases nothing and is not shown
//
// Since 1.12 an approved or policy payment that moves the pins settles the approvals asked against the old ones at once
// (approvals.js voidMovedPins, test/paidmcp-pins-moved.js). The refusal path tested here is for pins that moved without
// that: here the test writes the pins file itself (`pinsAside`), as a leeway-mcp 1.11 process paying the same server, or
// a pins file restored from a backup, would leave it.
process.env.LEEWAY_X402_ALLOW_LOOPBACK = 'on';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { generateKeyPairSync } from 'node:crypto';
import { generatePrivateKey } from 'viem/accounts';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-paidmcp-void-'));
const { publicKey, privateKey: ownerKey } = generateKeyPairSync('ed25519');
Object.assign(process.env, {
  LEEWAY_CONFIG: 'none', LEEWAY_PAID_MCP: 'preview', LEEWAY_PAID_MCP_LOCAL: 'on',
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'), LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_INTENTS: path.join(dir, 'intents.json'), LEEWAY_IDEMPOTENCY: path.join(dir, 'idem'), LEEWAY_PAID_MCP_PINS: path.join(dir, 'pins.json'),
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_OWNER_PUBKEY: publicKey.export({ format: 'der', type: 'spki' }).toString('base64'), LEEWAY_POLICY_FILE: '',
  LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '0.05',
  LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', LEEWAY_REQUIRE_APPROVAL: 'true',
  LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: '', LEEWAY_COUNTERPARTY_LIMITS: '', LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_APPROVAL_WEBHOOK: '',
  LEEWAY_AGENT_KEY: generatePrivateKey(), LEEWAY_AGENT_KEY_FILE: path.join(dir, 'none.json'), LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_ACCOUNT: 'eoa',
  LEEWAY_AGENTS: '', LEEWAY_AGENTS_FILE: '', LEEWAY_AGENT_ID: '', LEEWAY_X402_INDEX: '', LEEWAY_SANCTIONS: 'off',
});
for (const k of Object.keys(process.env)) if (k.startsWith('LEEWAY_RADAR') || k.startsWith('LEEWAY_SESSION_') || k.startsWith('LEEWAY_GRANT_MAX') || k.startsWith('LEEWAY_PROFILE') || k === 'LEEWAY_TOOLS' || k === 'LEEWAY_UNKEYED_OWNER' || k === 'LEEWAY_UNATTENDED') delete process.env[k];

const realFetch = globalThis.fetch;
await import('./fixtures/chain-stub.mjs');
const stubFetch = globalThis.fetch;
globalThis.fetch = (input, init) => (/^http:\/\/(127\.0\.0\.1|localhost):/.test(typeof input === 'string' ? input : input?.url ?? String(input)) ? realFetch(input, init) : stubFetch(input, init));

const { startPaidMcpServer } = await import('./fixtures/paid-mcp-server.mjs');
const { payMcpTool, pinsForTest, challengeFromResult, resourceUrlOf } = await import('../src/paidmcp.js');
const { payX402 } = await import('../src/execute.js');
const { withIdempotency, toolScope, withoutKeys } = await import('../src/idempotency.js');
const { contextFor } = await import('../src/tools.js');
const { decide, getApproval, getApprovalRecord, agentApprovalView, listApprovals, createApproval, consume, checkApproval, voidApproval, hashParams } = await import('../src/approvals.js');
const P = await import('../src/policy.js');
const { buildExport } = await import('../src/ledgerexport.js');
const { analyze } = await import('../src/radar.js');
const { serveDashboard } = await import('../src/console.js');
const { stateShared, stateBody } = await import('../src/ownerconsole/core.js');

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${String(extra).slice(0, 300)}` : ''}`); if (cond) passed++; else failed++; };
const why = (r) => [r.reason, ...(r.reasons ?? []), ...(r.policy?.reasons ?? [])].filter(Boolean).join(' | ');
const ctx = { ...contextFor(null), addressSecurity: async () => ({ cybercrime: '0', phishing_activities: '0', contract_address: '0' }) };
const approve = (id) => decide(id, 'approve', 'owner', { signer: ownerKey });
const entries = () => fs.readFileSync(process.env.LEEWAY_LEDGER_LOG, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
const voidedEntries = (id) => entries().filter((e) => e.kind === 'approval_voided' && e.approval === String(id).toUpperCase());
const usedEntries = (id) => entries().filter((e) => e.kind === 'approval_used' && e.approval === String(id).toUpperCase());

const A = '0x2222222222222222222222222222222222222222';
const B = '0x7777777777777777777777777777777777777777';
const opened = [];
async function scenario(state) {
  const srv = await startPaidMcpServer(state);
  const client = new Client({ name: 'void-stale', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(srv.url)));
  opened.push({ srv, client });
  const challenge = async (tool = 'weather') => challengeFromResult(await client.callTool({ name: tool, arguments: {} })).paymentRequired;
  const accepts = async (tool = 'weather') => (await challenge(tool)).accepts;
  const pay = async (approvalId, acc, tool = 'weather') => payMcpTool(ctx, { serverUrl: srv.url, tool, args: {}, accepts: acc ?? (await accepts(tool)), approvalId });
  const payKeyed = async (key, approvalId, acc, tool = 'weather') => {
    const args = { server_url: srv.url, tool, arguments: {}, accepts: acc ?? (await accepts(tool)), idempotency_key: key, ...(approvalId && { approval_id: approvalId }) };
    return withIdempotency({ key, scope: toolScope(null), tool: 'x402_mcp_pay', params: withoutKeys(args), approvalId: approvalId ?? null, agentId: null }, () => payMcpTool(ctx, { serverUrl: srv.url, tool, args: {}, accepts: args.accepts, approvalId }));
  };
  const payPlain = async (approvalId, pr, tool = 'weather') => {
    const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64');
    const fetchImpl = async (_u, init = {}) => (init.headers?.['PAYMENT-SIGNATURE'] ? new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } }) : new Response('{}', { status: 402, headers: { 'PAYMENT-REQUIRED': b64({ ...pr, x402Version: 2 }), 'content-type': 'application/json' } }));
    return payX402(ctx, { url: resourceUrlOf(srv.url, tool), approvalId, protocol: 'x402', fetchImpl });
  };
  const host = new URL(srv.url).host;
  const pins = (tool = 'weather') => {
    const p = pinsForTest();
    const payTo = Object.entries(p.payTo ?? {}).filter(([k]) => k.endsWith(`|${host}`)).map(([, v]) => v.payTo);
    const price = Object.entries(p.price ?? {}).filter(([k]) => k.includes(`|${host}|${tool}|`)).map(([, v]) => v.amount);
    return JSON.stringify({ payTo, price });
  };
  const PN = (payTo, price) => JSON.stringify({ payTo: [payTo], price: [price] });
  return { srv, challenge, accepts, pay, payKeyed, payPlain, pins, PN };
}
// the pins move without a payment of this version (a 1.11 process paid the server, a backup of the file was restored):
// nothing is settled then, and an approval asked against the old pins is refused (and settled) when it is presented
function pinsAside(s, payTo, amount, tool = 'weather') {
  const p = pinsForTest(), host = new URL(s.srv.url).host, at = new Date().toISOString();
  for (const k of Object.keys(p.payTo)) if (k.endsWith(`|${host}`)) p.payTo[k] = { payTo: payTo.toLowerCase(), at };
  for (const k of Object.keys(p.price)) if (k.includes(`|${host}|${tool}|`)) p.price[k] = { ...p.price[k], amount, at };
  fs.writeFileSync(process.env.LEEWAY_PAID_MCP_PINS, JSON.stringify(p));
  return s.pins() === s.PN(payTo, amount);
}
// the owner moves the pins with an approved payment of the current terms
async function ownerMoves(s, state, payTo, amount) {
  state.payTo = payTo; state.amount = amount;
  const p = await s.pay();
  if (p.status !== 'pending_approval') return p;
  approve(p.approval_id);
  return s.pay(p.approval_id);
}

/* ---------- V1: the ABA order ---------- */
console.log('— V1: pins return to what a refused approval was asked against');
let v1 = null;
{
  const state = { amount: '10000', payTo: A };
  const s = await scenario(state);
  await s.pay(); // pins A / 10000
  state.amount = '20000';
  const acc1 = await s.accepts();
  const o1 = await s.pay(undefined, acc1);
  check('V1.1 a raised price parks (asked at pins A / 10000)', o1.status === 'pending_approval', why(o1));
  approve(o1.approval_id);
  const asked = entries().find((e) => e.kind === 'approval_requested' && e.approval === String(o1.approval_id).toUpperCase());
  // 1.12: in its paidMcp record (with the pin keys and the pins it was asked against), no longer as a top-level termsHash
  check('V1.1b the ledger records the hash of its terms (without the pins) and the pins with the request, approvals.json does not', /^[0-9a-f]{64}$/.test(String(asked?.paidMcp?.terms)) && !('termsHash' in asked) && asked.paidMcp.pins?.payTo === A && asked.paidMcp.pins?.price === '10000' && !('termsHash' in getApprovalRecord(o1.approval_id)) && !('paidMcp' in getApprovalRecord(o1.approval_id)), JSON.stringify(asked?.paidMcp));
  check('V1.2 the pins move to B / 10000 without a payment of this version (nothing settled)', pinsAside(s, B, '10000') && voidedEntries(o1.approval_id).length === 0, s.pins());
  state.payTo = A; state.amount = '20000'; // the server offers o1's terms again
  const stale = await s.pay(o1.approval_id, acc1);
  check('V1.3 o1 presented for its own terms is refused as granted for different parameters, nothing signed', stale.status === 'blocked' && !stale.result && /granted for different parameters/.test(why(stale)) && s.pins() === s.PN(B, '10000'), `${stale.status} ${why(stale).slice(0, 120)} ${s.pins()}`);
  check('V1.4 ... and settled: approval_voided in the answer, one approval_voided ledger entry (reason "stale pins"), no approval_used', stale.approval_voided === true && voidedEntries(o1.approval_id).length === 1 && voidedEntries(o1.approval_id)[0].reason === 'stale pins' && typeof voidedEntries(o1.approval_id)[0].valueUsd === 'undefined' && usedEntries(o1.approval_id).length === 0, JSON.stringify(voidedEntries(o1.approval_id)));
  check('V1.5 the note says it is settled, is neutral, and says the same or a new idempotency_key asks again', /settled it unused/.test(String(stale.note)) && /never used later, also if the pins return/.test(String(stale.note)) && /with the same or a new idempotency_key/.test(String(stale.note)) && /Nothing was signed/.test(String(stale.note)) && !/owner approved|older leeway-mcp version/i.test(String(stale.note)), String(stale.note).slice(0, 300));
  const rec = getApprovalRecord(o1.approval_id);
  check('V1.6 approvals.json reads expired with the void (not approved, not used)', rec.status === 'expired' && rec.used === false && rec.voided?.reason === 'stale pins' && Number.isFinite(Date.parse(rec.voided.at)), JSON.stringify({ status: rec.status, used: rec.used, voided: rec.voided }));
  const o3 = await ownerMoves(s, state, A, '10000');
  check('V1.7 the owner switches back: pins A / 10000 (what o1 was asked against)', o3.status === 'authorized' && s.pins() === s.PN(A, '10000'), `${o3.status} ${s.pins()}`);
  state.amount = '20000';
  const reuse = await s.pay(o1.approval_id, acc1);
  check('V1.8 o1 presented again is refused (it no longer applies), nothing signed, pins stay A / 10000', reuse.status === 'blocked' && !reuse.result && /no longer applies/.test(why(reuse)) && s.pins() === s.PN(A, '10000') && usedEntries(o1.approval_id).length === 0, `${reuse.status} ${why(reuse).slice(0, 160)} ${s.pins()}`);
  check('V1.9 only one approval_voided entry for o1 (a second refusal writes none)', voidedEntries(o1.approval_id).length === 1, voidedEntries(o1.approval_id).length);
  const fresh = await s.pay(undefined, acc1);
  check('V1.10 the same terms without an approval go to the owner (price raised)', fresh.status === 'pending_approval' && /price raised/.test(why(fresh)), why(fresh).slice(0, 120));
  approve(fresh.approval_id);
  const ok = await s.pay(fresh.approval_id, acc1);
  check('V1.11 and that new approval pays once: pins A / 20000', ok.status === 'authorized' && s.pins() === s.PN(A, '20000'), `${ok.status} ${s.pins()}`);
  v1 = { id: o1.approval_id };
}

/* ---------- V2: under an idempotency key ---------- */
console.log('— V2: the same idempotency key after the approval was settled');
{
  const state = { amount: '10000', payTo: A };
  const s = await scenario(state);
  await s.pay();
  state.amount = '20000';
  const acc1 = await s.accepts();
  const k1 = await s.payKeyed('v2-k1', null, acc1);
  check('V2.1 a raised price parks under key v2-k1', k1.status === 'pending_approval', why(k1));
  approve(k1.approval_id);
  const replay = await s.payKeyed('v2-k1', null, acc1);
  check('V2.2 control: before anything is settled, the same key replays the parked request', replay.status === 'pending_approval' && String(replay.approval_id).toUpperCase() === String(k1.approval_id).toUpperCase() && replay.idempotency?.state === 'replayed', `${replay.status} ${replay.approval_id} ${replay.idempotency?.state}`);
  pinsAside(s, B, '10000');
  state.payTo = A; state.amount = '20000';
  const stale = await s.payKeyed('v2-k1', k1.approval_id, acc1);
  check('V2.3 the approval under its key is refused and settled', stale.status === 'blocked' && !stale.result && stale.approval_voided === true && voidedEntries(k1.approval_id).length === 1, `${stale.status} ${stale.approval_voided}`);
  const again = await s.payKeyed('v2-k1', null, acc1);
  check('V2.4 the same key without approval_id asks the owner again: a new approval id, not a replay', again.status === 'pending_approval' && String(again.approval_id).toUpperCase() !== String(k1.approval_id).toUpperCase() && !again.idempotency && /pay-to switch/.test(why(again)), `${again.status} ${again.approval_id} ${again.idempotency?.state ?? ''} ${why(again).slice(0, 80)}`);
  const sameAgain = await s.payKeyed('v2-k1', null, acc1);
  check('V2.5 ... and the key now holds that new request (replayed, no third request)', sameAgain.status === 'pending_approval' && sameAgain.approval_id === again.approval_id && sameAgain.idempotency?.state === 'replayed', `${sameAgain.status} ${sameAgain.approval_id}`);
  const oldId = await s.payKeyed('v2-k1', k1.approval_id, acc1);
  check('V2.6 the settled id under the key is refused as belonging to another call (the key is the new request now)', oldId.status === 'blocked' && !oldId.result, `${oldId.status} ${why(oldId).slice(0, 120)}`);
  approve(again.approval_id);
  const paid = await s.payKeyed('v2-k1', again.approval_id, acc1);
  check('V2.7 the new approval pays under the same key: pins A / 20000', paid.status === 'authorized' && paid.result && s.pins() === s.PN(A, '20000'), `${paid.status} ${s.pins()}`);
  const lost = await s.payKeyed('v2-k1', again.approval_id, acc1);
  check('V2.8 a lost answer retried with the key returns the same payment, never a second one', lost.status === 'authorized' && lost.idempotency?.state === 'replayed' && JSON.stringify(lost.result) === JSON.stringify(paid.result), `${lost.status} ${lost.idempotency?.state}`);
}

/* ---------- V3: settled without the key, the keyed request is released ---------- */
console.log('— V3: settled by a call without the key');
{
  const state = { amount: '10000', payTo: A };
  const s = await scenario(state);
  await s.pay();
  state.amount = '20000';
  const acc1 = await s.accepts();
  const k = await s.payKeyed('v3-k', null, acc1);
  approve(k.approval_id);
  pinsAside(s, B, '10000');
  state.payTo = A; state.amount = '20000';
  const stale = await s.pay(k.approval_id, acc1);
  check('V3.1 presented without the key: refused and settled', stale.status === 'blocked' && stale.approval_voided === true, `${stale.status} ${stale.approval_voided}`);
  const again = await s.payKeyed('v3-k', null, acc1);
  check('V3.2 the key it was parked under asks the owner again', again.status === 'pending_approval' && String(again.approval_id).toUpperCase() !== String(k.approval_id).toUpperCase() && !again.idempotency, `${again.status} ${again.approval_id} ${again.idempotency?.state ?? ''}`);
}

/* ---------- V4: nothing else is settled ---------- */
console.log('— V4: approvals of other requests are not settled');
{
  const state = { amount: '10000', payTo: A };
  const s = await scenario(state);
  await s.pay();
  await s.pay(undefined, undefined, 'cf_weather');
  // an x402_pay approval on the same resource URL and terms, presented to x402_mcp_pay
  state.amount = '100000';
  const pr = await s.challenge();
  const plain = await s.payPlain(undefined, pr);
  approve(plain.approval_id);
  const viaMcp = await s.pay(plain.approval_id, pr.accepts);
  check('V4.1 an x402_pay approval presented to x402_mcp_pay is refused, not settled', viaMcp.status === 'blocked' && !viaMcp.approval_voided && voidedEntries(plain.approval_id).length === 0 && getApprovalRecord(plain.approval_id).status === 'approved', `${viaMcp.status} ${getApprovalRecord(plain.approval_id).status}`);
  const plainOk = await s.payPlain(plain.approval_id, pr);
  check('V4.2 ... and still pays through x402_pay', plainOk.status === 'paid', `${plainOk.status} ${why(plainOk).slice(0, 120)}`);
  // an x402_mcp_pay approval for weather, presented for cf_weather (another tool, its own resource URL)
  state.amount = '20000';
  const accW = await s.accepts();
  const w = await s.pay(undefined, accW);
  approve(w.approval_id);
  const asOther = await s.pay(w.approval_id, await s.accepts('cf_weather'), 'cf_weather');
  check('V4.3 a weather approval presented for cf_weather is refused, not settled', asOther.status !== 'authorized' && !asOther.approval_voided && voidedEntries(w.approval_id).length === 0 && getApprovalRecord(w.approval_id).status === 'approved', `${asOther.status} ${why(asOther).slice(0, 100)}`);
  // the same approval presented with other terms (the server's price moved meanwhile)
  state.amount = '25000';
  const otherTerms = await s.pay(w.approval_id);
  check('V4.4 presented with other terms (the pins unchanged): refused, not settled', otherTerms.status !== 'authorized' && !otherTerms.approval_voided && voidedEntries(w.approval_id).length === 0 && getApprovalRecord(w.approval_id).status === 'approved', `${otherTerms.status} ${why(otherTerms).slice(0, 100)}`);
  state.amount = '20000';
  const wOk = await s.pay(w.approval_id, accW);
  check('V4.5 ... and it still pays for weather at its own terms', wOk.status === 'authorized' && s.pins() === s.PN(A, '20000'), `${wOk.status} ${s.pins()}`);
}

/* ---------- V5: the ledger is the record ---------- */
console.log('— V5: approvals.json rolled back, and a second process');
{
  const state = { amount: '10000', payTo: A };
  const s = await scenario(state);
  await s.pay();
  state.amount = '20000';
  const acc1 = await s.accepts();
  const o = await s.pay(undefined, acc1);
  approve(o.approval_id);
  const before = fs.readFileSync(process.env.LEEWAY_APPROVALS, 'utf8'); // o approved, unused
  pinsAside(s, B, '10000');
  state.payTo = A; state.amount = '20000';
  const stale = await s.pay(o.approval_id, acc1);
  check('V5.1 refused and settled', stale.approval_voided === true, stale.status);
  // roll approvals.json back to the copy where o reads approved and unused (other requests written since are lost too)
  const now = JSON.parse(fs.readFileSync(process.env.LEEWAY_APPROVALS, 'utf8'));
  const old = JSON.parse(before).items.find((x) => x.id === o.approval_id);
  now.items = now.items.map((x) => (x.id === o.approval_id ? old : x));
  fs.writeFileSync(process.env.LEEWAY_APPROVALS, JSON.stringify(now, null, 2));
  const healed = getApprovalRecord(o.approval_id);
  check('V5.2 the rolled-back record reads settled again (completed from the ledger)', healed.status === 'expired' && healed.voided?.reason === 'stale pins', JSON.stringify({ status: healed.status, voided: healed.voided }));
  check('V5.3 the ledger refuses its use whatever the store says (markApprovalUsed)', /no longer applies/.test(String(P.markApprovalUsed(o.approval_id, healed.paramsHash))) && usedEntries(o.approval_id).length === 0, String(P.markApprovalUsed(o.approval_id, healed.paramsHash)));
  await ownerMoves(s, state, A, '10000');
  state.amount = '20000';
  // a second process presents it (a fresh module state: nothing remembered in memory); loopback (the fixture server)
  // stays on the real fetch, every other host on the chain stub, as here
  const href = (p) => JSON.stringify(pathToFileURL(path.resolve(p)).href);
  const f = path.join(dir, 'second.mjs');
  fs.writeFileSync(f, `process.env.LEEWAY_X402_ALLOW_LOOPBACK = 'on';
const realFetch = globalThis.fetch;
await import(${href('test/fixtures/chain-stub.mjs')});
const stubFetch = globalThis.fetch;
globalThis.fetch = (i, n) => (/^http:\\/\\/(127\\.0\\.0\\.1|localhost):/.test(typeof i === 'string' ? i : i?.url ?? String(i)) ? realFetch(i, n) : stubFetch(i, n));
const { payMcpTool } = await import(${href('src/paidmcp.js')});
const { contextFor } = await import(${href('src/tools.js')});
const ctx = { ...contextFor(null), addressSecurity: async () => ({ cybercrime: '0', phishing_activities: '0', contract_address: '0' }) };
const r = await payMcpTool(ctx, { serverUrl: ${JSON.stringify(s.srv.url)}, tool: 'weather', args: {}, accepts: ${JSON.stringify(acc1)}, approvalId: ${JSON.stringify(o.approval_id)} });
console.log(JSON.stringify({ status: r.status, signed: Boolean(r.result), why: [r.reason, ...(r.reasons ?? [])].filter(Boolean).join(' | ') }));
process.exit(0);
`);
  const child = await new Promise((resolve) => {
    const c = spawn(process.execPath, [f], { env: process.env });
    let out = '', err = '';
    c.stdout.on('data', (d) => { out += d; }); c.stderr.on('data', (d) => { err += d; });
    c.on('close', () => { try { resolve(JSON.parse(out.trim().split('\n').pop())); } catch { resolve({ status: 'child-error', why: `${out} ${err}`.slice(0, 400) }); } });
  });
  check('V5.4 a second process, pins back at A / 10000: refused (no longer applies), nothing signed', child.status === 'blocked' && !child.signed && /no longer applies/.test(child.why) && s.pins() === s.PN(A, '10000'), `${child.status} ${String(child.why).slice(0, 160)} ${s.pins()}`);
}

/* ---------- V6: what the owner sees ---------- */
console.log('— V6: approval_status, the CLI, the dashboard, the Owner Console, the export, spend radar');
{
  const id = v1.id;
  const view = agentApprovalView(getApproval(id));
  check('V6.1 approval_status (agent view): status expired, not used, the void with its reason', view.status === 'expired' && view.used === false && view.voided?.reason === 'stale pins', JSON.stringify({ status: view.status, used: view.used, voided: view.voided }));
  check('V6.2 list_approvals carries the same', listApprovals().find((a) => a.id === id)?.voided?.reason === 'stale pins');
  const cli = (...args) => spawnSync(process.execPath, ['src/index.js', ...args], { env: process.env, encoding: 'utf8', timeout: 60000 });
  const list = cli('approvals');
  check('V6.3 `leeway-mcp approvals` lists it as voided', list.status === 0 && new RegExp(`${id}\\s+voided`).test(list.stdout), `${list.status} ${list.stdout.split('\n').find((l) => l.includes(id)) ?? list.stderr.slice(0, 200)}`);
  const one = cli('approvals', id);
  check('V6.4 `leeway-mcp approvals <id>` says voided, and why', one.status === 0 && new RegExp(`^${id}\\s+voided`).test(one.stdout) && /refused for other pins than it was asked against \(stale pins\), settled unused/.test(one.stdout), `${one.status} ${one.stdout.slice(0, 300)} ${one.stderr.slice(0, 200)}`);
  let body = null, page = null;
  await serveDashboard({ method: 'GET', headers: { authorization: 'Bearer owner-token-0123456789' } }, { writeHead() {}, end(b) { body = b; } }, new URL('http://x/dashboard/data'), 'owner-token-0123456789', 'test');
  const d = JSON.parse(body);
  // the dashboard and the Owner Console show the latest requests only: the latest settled one (V5's)
  const last = entries().filter((e) => e.kind === 'approval_voided').at(-1).approval;
  check('V6.5 dashboard data: the recent approval carries the void', d.approvals.recent.find((a) => a.id === last)?.voided?.reason === 'stale pins', JSON.stringify(d.approvals.recent.map((a) => [a.id, a.status, Boolean(a.voided)])).slice(0, 300));
  await serveDashboard({ method: 'GET', headers: { authorization: 'Bearer owner-token-0123456789' } }, { writeHead() {}, end(b) { page = b; } }, new URL('http://x/dashboard'), 'owner-token-0123456789', 'test');
  check('V6.6 dashboard page: the approvals table tags a voided request', /a\.voided\?' <span class="muted">voided<\/span>'/.test(String(page)));
  let recent = null;
  try { recent = stateBody('no-such-device', Date.now(), stateShared()).recent ?? null; } catch (e) { recent = { error: e.message }; }
  const item = Array.isArray(recent) ? recent.find((a) => a.id === last) : null;
  check('V6.7 Owner Console recent list: status expired with voided: true', item && item.status === 'expired' && item.voided === true, JSON.stringify(item ?? recent).slice(0, 200));
  const x = buildExport({ now: Date.now() });
  const row = x.rows.find((r) => r.kind === 'approval_voided' && r.approved_by === `voided ${id}`);
  check('V6.8 ledger export: an approval_voided row (decision voided, the reason, no USD value, not in the spend total)', row && row.decision === 'voided' && row.policy_rules === 'stale pins' && row.usd_value === '', JSON.stringify(row));
  const later = Date.now() + 3 * 3600_000; // past every use-by
  // two UTC days: from 21:00 UTC on, `later` falls on the next UTC day, and a one-day window would leave out the requests made now
  const r = analyze({ days: 2, now: later });
  const reqs = entries().filter((e) => e.kind === 'approval_requested').map((e) => e.approval);
  const voidedIds = new Set(entries().filter((e) => e.kind === 'approval_voided').map((e) => e.approval));
  const unusedNotVoided = reqs.filter((a) => !voidedIds.has(a) && !entries().some((e) => (e.kind === 'approval_used' || (e.kind === 'approval_decided' && e.decision === 'deny')) && e.approval === a));
  check('V6.9 spend radar: settled approvals are not counted as expired unused', r.approvals.expiredUnused === unusedNotVoided.length && voidedIds.size >= 4, `expiredUnused=${r.approvals.expiredUnused} expected=${unusedNotVoided.length} voided=${voidedIds.size}`);
}

/* ---------- V7: older versions ---------- */
console.log('— V7: older versions read the ledger with approval_voided entries');
{
  const v = P.verifyLedger();
  check('V7.1 the chain verifies with the new entries', v.ok, JSON.stringify(v).slice(0, 200));
  const vs = entries().filter((e) => e.kind === 'approval_voided');
  check('V7.2 an approval_voided entry is not a spend (no valueUsd, no usd) and names only id, hash, reason and agent (and the 1.12 ledger marker)', vs.length >= 4 && vs.every((e) => !('valueUsd' in e) && !('usd' in e) && Object.keys(e).every((k) => ['seq', 'lw', 'at', 'day', 'kind', 'approval', 'paramsHash', 'reason', 'agentId', 'prev', 'hash', 'rosterCutover'].includes(k))), JSON.stringify(vs[0]));
  const older = process.env.LEEWAY_TEST_OLDER_SRC;
  if (!older) console.log('· V7.3-V7.6 skipped: set LEEWAY_TEST_OLDER_SRC to an older server src folder to run them');
  else {
    const src = pathToFileURL(path.resolve(older)).href;
    const f = path.join(dir, 'older.mjs');
    fs.writeFileSync(f, `const P = await import('${src}/policy.js'); const Ap = await import('${src}/approvals.js'); let X = null; try { X = await import('${src}/ledgerexport.js'); } catch {}
      const v = P.verifyLedger(); const rep = P.report ? P.report() : null; const rec = Ap.getApprovalRecord(${JSON.stringify(v1.id)});
      const use = Ap.checkApproval(${JSON.stringify(v1.id)}, {});
      let rows = null; try { rows = X ? X.buildExport({ now: Date.now() }).rows.filter((r) => r.kind === 'approval_voided').length : null; } catch (e) { rows = 'error: ' + e.message; }
      console.log(JSON.stringify({ ok: v.ok, entries: v.entries, error: v.error ?? null, spent: rep?.spentUsd ?? null, status: rec?.status, use, rows }));`);
    const r = spawnSync(process.execPath, [f], { env: process.env, encoding: 'utf8', timeout: 60000 });
    let o = null;
    try { o = JSON.parse(r.stdout.trim().split('\n').pop()); } catch { o = { error: `${r.stdout}${r.stderr}`.slice(-400) }; }
    const ours = P.report().spentUsd;
    check('V7.3 the older version verifies the ledger', o.ok === true, JSON.stringify(o));
    check('V7.4 ... counts the same spend today', o.spent === ours, `older ${o.spent} · this ${ours}`);
    check('V7.5 ... reads the settled approval as expired and refuses it', o.status === 'expired' && typeof o.use === 'string' && o.use.length > 0, `${o.status} ${o.use}`);
    check('V7.6 ... and its export lists the entries', typeof o.rows === 'number' && o.rows === vs.length, String(o.rows));
  }
}

/* ---------- V8: nothing in approvals.json decides a void (red team RT-F3) ---------- */
console.log('— V8: forged approvals.json fields, a rolled-back store, a pins file held open, a forged voided flag');
const APP = process.env.LEEWAY_APPROVALS;
const editRec = (id, fn) => { const db = JSON.parse(fs.readFileSync(APP, 'utf8')); db.items = db.items.map((x) => (x.id === id ? fn({ ...x }) : x)); fs.writeFileSync(APP, JSON.stringify(db, null, 2)); };
const rawRec = (id) => JSON.parse(fs.readFileSync(APP, 'utf8')).items.find((x) => x.id === id);
const cliRun = (...args) => spawnSync(process.execPath, ['src/index.js', ...args], { env: process.env, encoding: 'utf8', timeout: 60000 });
const recentOf = (id) => { try { return (stateBody('no-such-device', Date.now(), stateShared()).recent ?? []).find((a) => a.id === id) ?? null; } catch (e) { return { error: e.message }; } };
{
  // R1: another agent's owner-approved transfer, rewritten in approvals.json as this caller's x402 request
  const state = { amount: '10000', payTo: A };
  const s = await scenario(state);
  await s.pay();
  const vParams = { to: '0x1111111111111111111111111111111111111111', amount: '5', chain: 'base-sepolia', agent: 'agent-b' };
  const v = createApproval({ kind: 'transfer', params: vParams, summary: 'agent-b transfer 5 USDC', valueUsd: 5, reasons: ['over per-tx'], agentId: 'agent-b', agentName: 'agent-b' });
  approve(v.id);
  state.amount = '20000';
  const acc1 = await s.accepts();
  const own = await s.pay(undefined, acc1);
  const T = entries().find((e) => e.kind === 'approval_requested' && e.approval === String(own.approval_id).toUpperCase())?.paidMcp?.terms;
  const before = rawRec(v.id);
  editRec(v.id, (x) => { x.kind = 'x402'; delete x.agentId; delete x.agentName; x.termsHash = T; return x; });
  const r = await s.pay(v.id, acc1);
  check('V8.1 forged kind, agent and terms on another agent\'s approval: refused, not settled, no ledger entry', r.status !== 'authorized' && !r.result && !r.approval_voided && voidedEntries(v.id).length === 0, `${r.status} voided=${r.approval_voided} ${why(r).slice(0, 120)}`);
  editRec(v.id, () => before);
  check('V8.2 ... and the owner\'s approval stays usable by the agent that asked (checkApproval, then consume)', checkApproval(v.id, vParams, 'agent-b') === null && consume(v.id, vParams, 'agent-b') == null && usedEntries(v.id).length === 1, String(checkApproval(v.id, vParams, 'agent-b')));
  // R1b: a pending request of another agent, shown approved in approvals.json for the presentation, then put back
  const qParams = { to: '0x3333333333333333333333333333333333333333', amount: '7', chain: 'base-sepolia', agent: 'agent-b' };
  const q = createApproval({ kind: 'x402', params: qParams, summary: 'agent-b pending x402', valueUsd: 7, reasons: ['over per-tx'], agentId: 'agent-b', agentName: 'agent-b' });
  const qBefore = rawRec(q.id);
  editRec(q.id, (x) => { x.status = 'approved'; x.decidedBy = 'owner'; delete x.agentId; delete x.agentName; x.termsHash = T; return x; });
  const r2 = await s.pay(q.id, acc1);
  editRec(q.id, () => qBefore);
  check('V8.3 a pending request forged approved: refused, not settled', r2.status !== 'authorized' && !r2.approval_voided && voidedEntries(q.id).length === 0 && getApprovalRecord(q.id).status === 'pending', `${r2.approval_voided} ${getApprovalRecord(q.id).status}`);
  approve(q.id);
  check('V8.4 ... the owner approves it later and the agent that asked uses it', consume(q.id, qParams, 'agent-b') == null && usedEntries(q.id).length === 1);
  // the caller's own paid MCP request, still pending in the ledger, forged approved: no owner decision, no void
  editRec(own.approval_id, (x) => { x.status = 'approved'; x.decidedBy = 'owner'; return x; });
  pinsAside(s, B, '10000');
  state.payTo = A; state.amount = '20000';
  const r3 = await s.pay(own.approval_id, acc1);
  check('V8.5 its own request with the recorded terms, undecided in the ledger (forged approved): refused, not settled', r3.status !== 'authorized' && !r3.result && !r3.approval_voided && voidedEntries(own.approval_id).length === 0, `${r3.status} ${r3.approval_voided} ${why(r3).slice(0, 120)}`);
  // a request whose ledger entry records no terms (asked by a version before 1.11, or not through the gate)
  const terms = { url: 'http://older.example/w', amount: '1', chain: 'base-sepolia' };
  const old = createApproval({ kind: 'x402', params: { ...terms, paidMcpPins: { payTo: A, price: '1' } }, summary: 'older request', valueUsd: 1, reasons: ['r'] });
  approve(old.id);
  const vo = voidApproval(old.id, { termsHash: hashParams(terms), pins: { payTo: B, price: '1' } });
  check('V8.6 no terms recorded in the ledger for the request: not settled (refused as in 1.10), still approved', vo === false && voidedEntries(old.id).length === 0 && getApprovalRecord(old.id).status === 'approved', `${vo} ${getApprovalRecord(old.id).status}`);
  check('V8.7 malformed hashes settle nothing', voidApproval(old.id, { termsHash: 'x', paramsHash: 'y' }) === false && voidApproval(old.id, {}) === false && voidedEntries(old.id).length === 0);
  await ownerMoves(s, state, A, '10000');
}
{
  // R2: approvals.json rolled back to its copy from before the owner approved
  const state = { amount: '10000', payTo: A };
  const s = await scenario(state);
  await s.pay();
  state.amount = '20000';
  const acc1 = await s.accepts();
  const k = await s.payKeyed('v8-r2', null, acc1);
  const id = String(k.approval_id).toUpperCase();
  const pendingSnap = rawRec(id);
  approve(id);
  pinsAside(s, B, '10000');
  state.payTo = A; state.amount = '20000';
  const stale = await s.payKeyed('v8-r2', id, acc1);
  check('V8.8 refused and settled (control)', stale.approval_voided === true && voidedEntries(id).length === 1, stale.status);
  editRec(id, () => pendingSnap);
  const rec = getApprovalRecord(id), view = getApproval(id);
  check('V8.9 rolled back to pending: approvals.json and approval_status read expired with the ledger\'s void', rec.status === 'expired' && rec.voided?.reason === 'stale pins' && view.status === 'expired' && view.voided?.reason === 'stale pins', JSON.stringify({ rec: rec.status, view: view.status, voided: view.voided }));
  editRec(id, () => pendingSnap);
  const line = cliRun('approvals').stdout.split('\n').find((l) => l.includes(id)) ?? '';
  check('V8.10 ... `leeway-mcp approvals` lists it as voided', new RegExp(`${id}\\s+voided`).test(line), line);
  editRec(id, () => pendingSnap);
  const it = recentOf(id);
  check('V8.11 ... the Owner Console recent list shows it expired, voided', it && it.status === 'expired' && it.voided === true, JSON.stringify(it));
  editRec(id, () => pendingSnap);
  const again = await s.payKeyed('v8-r2', null, acc1);
  check('V8.12 ... and the key is released: the same key asks the owner again (a new id, not a replay)', again.status === 'pending_approval' && String(again.approval_id).toUpperCase() !== id && !again.idempotency, `${again.status} ${again.approval_id} ${again.idempotency?.state ?? ''}`);
  // a reason written into approvals.json is not what the owner sees: the ledger's is
  editRec(id, (x) => { x.voided = { at: 'forged', reason: `${'x'.repeat(500)} forged` }; return x; });
  const shown = getApproval(id).voided;
  check('V8.13 the reason shown is the ledger\'s, cut, never the one in approvals.json', shown?.reason === 'stale pins' && shown.at !== 'forged', JSON.stringify(shown).slice(0, 120));
}
{
  // R3: the pins file held open without sharing (a scanner, a backup tool) while an approval is presented
  const state = { amount: '10000', payTo: A };
  const s = await scenario(state);
  await s.pay();
  state.amount = '20000';
  const acc1 = await s.accepts();
  const o = await s.pay(undefined, acc1);
  approve(o.approval_id);
  const pf = process.env.LEEWAY_PAID_MCP_PINS;
  if (process.platform !== 'win32') console.log('· V8.14-V8.15 skipped: holding a file open without sharing needs Windows');
  else {
    const holder = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `$f=[System.IO.File]::Open('${pf.replace(/'/g, "''")}','Open','Read','None'); Start-Sleep -Milliseconds 3500; $f.Close()`], { stdio: 'ignore' });
    let held = false;
    for (let i = 0; i < 100 && !held; i++) { try { fs.readFileSync(pf); await new Promise((res) => setTimeout(res, 50)); } catch (e) { held = e.code !== 'ENOENT'; } }
    const r = held ? await s.pay(o.approval_id, acc1) : { status: 'not-held' };
    await new Promise((res) => holder.on('close', res));
    check('V8.14 presented while the pins file was held open: refused, not settled', held && r.status !== 'authorized' && !r.result && !r.approval_voided && voidedEntries(o.approval_id).length === 0, `held=${held} ${r.status} voided=${r.approval_voided} ${why(r).slice(0, 160)}`);
    const after = await s.pay(o.approval_id, acc1);
    check('V8.15 ... a moment later (pins readable, unchanged A / 10000) the owner\'s approval pays', after.status === 'authorized' && s.pins() === s.PN(A, '20000'), `${after.status} ${why(after).slice(0, 120)} ${s.pins()}`);
  }
}
{
  // R5: a voided flag written into approvals.json over a parked, approved request
  const state = { amount: '10000', payTo: A };
  const s = await scenario(state);
  await s.pay();
  state.amount = '20000';
  const acc1 = await s.accepts();
  const k = await s.payKeyed('v8-r5', null, acc1);
  const id = String(k.approval_id).toUpperCase();
  approve(id);
  editRec(id, (x) => { x.voided = { at: new Date().toISOString(), reason: 'forged' }; return x; });
  const again = await s.payKeyed('v8-r5', null, acc1);
  check('V8.16 a forged voided flag releases nothing: the key replays the parked request', again.status === 'pending_approval' && String(again.approval_id).toUpperCase() === id && again.idempotency?.state === 'replayed' && voidedEntries(id).length === 0, `${again.status} ${again.approval_id} ${again.idempotency?.state}`);
  check('V8.17 ... and is not shown as a void', !getApproval(id).voided && getApproval(id).status === 'approved', JSON.stringify(getApproval(id).voided ?? null));
  const paid = await s.payKeyed('v8-r5', id, acc1);
  check('V8.18 ... the owner\'s approval pays under its key, once', paid.status === 'authorized' && usedEntries(id).length === 1, `${paid.status} ${why(paid).slice(0, 120)}`);
}

for (const { srv, client } of opened) { await client.close().catch(() => {}); await srv.close?.().catch(() => {}); }
fs.rmSync(dir, { recursive: true, force: true });
console.log(failed ? `\n${failed} FAILED (${passed} passed)` : `\nall ${passed} passed`);
process.exit(failed ? 1 : 0);
