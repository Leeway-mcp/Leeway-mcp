// Paid MCP (LEEWAY_PAID_MCP=preview, 1.12, F3b): a payment that moves a server's pay-to or price pin settles at once every
// open x402_mcp_pay request of that server and agent asked against the old pins (approvals.js voidMovedPins: an
// approval_voided ledger entry, reason "pins moved"), so none of them pays if the pins are moved back within its use-by
// time without it being presented in between (rc2 P6 as written). And the parameters the owner approves are the hash of
// the request's ledger record (the terms hash, the pin keys and the pins), so a forged ledger entry settles nothing (red
// team RT-F3 round 2, N1). Offline: the local paid MCP server fixture (127.0.0.1, stub facilitator, Base Sepolia terms,
// nothing settled) and the chain stub.
//
//   M1 rc2 P6 as written: o1 asked at pins A / 10000 for A / 20000 and approved; the owner moves the pins to B / 10000 (o1
//      is settled then); o1 is presented while the server offers other terms (refused before the gate, as in the PoC);
//      the owner moves the pins back to A / 10000; o1 presented for its terms is refused, nothing signed
//   M2 scenario D: a policy payment that rewrites the pins with the same values settles nothing, and a payment that moves
//      another tool's price pin leaves this tool's approval usable
//   M3 rc2 P7 (decided: it settles): a cheaper policy payment of the same tool moves the price pin down; the approval asked
//      against the old price is settled, refused with the settled note, and the next call asks the owner
//   M4 a pending request is settled too: the owner cannot approve it afterwards, and its idempotency key asks again
//   M5 another server's approval and M6 another agent's approval are not settled
//   M7 the pins moved by another process: the approval asked here is settled by that process
//   M8 N1: a forged first approval_requested (another agent's request id, the attacker's terms) settles nothing, neither
//      when presented for other pins nor when a payment moves the pins
//   M9 an approval asked by 1.11 (the terms with the pins, a top-level termsHash): used as before for the same pins; for
//      other pins refused and left as it is (1.10 behaviour), never settled by a moving payment
//   M10 what the owner signs is the hash of the ledger record, and the views say why the approval was settled
//   M11 with LEEWAY_TEST_OLDER_SRC naming an older server's src folder: that version verifies the ledger with the new
//      fields, counts the same spend and refuses a settled approval
//   M12 a 1.11 approval re-parked by a drift (the reputation service down): the new request is asked in the 1.12 format,
//      settled by a move, refused after the pins return (1.12 review F1)
//   M13 a forged first approval_requested with the true record and a past expiry (also for another agent's request): the
//      sweep still settles it; a request that really lapsed is left alone (1.12 review F2)
process.env.LEEWAY_X402_ALLOW_LOOPBACK = 'on';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { generateKeyPairSync } from 'node:crypto';
import { generatePrivateKey } from 'viem/accounts';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-paidmcp-moved-'));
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

const { startPaidMcpServer, USDC_BASE_SEPOLIA } = await import('./fixtures/paid-mcp-server.mjs');
const { payMcpTool, pinsForTest, challengeFromResult, resourceUrlOf } = await import('../src/paidmcp.js');
const { withIdempotency, toolScope, withoutKeys } = await import('../src/idempotency.js');
const { contextFor } = await import('../src/tools.js');
const { decide, getApproval, getApprovalRecord, createApproval, consume, hashParams, paidMcpApprovalParams, decisionPayload } = await import('../src/approvals.js');
const owner = await import('../src/owner.js');
const P = await import('../src/policy.js');

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${String(extra).slice(0, 300)}` : ''}`); if (cond) passed++; else failed++; };
const why = (r) => [r.reason, ...(r.reasons ?? []), ...(r.policy?.reasons ?? [])].filter(Boolean).join(' | ');
const sec = { addressSecurity: async () => ({ cybercrime: '0', phishing_activities: '0', contract_address: '0' }) };
const ctx = { ...contextFor(null), ...sec };
const approve = (id) => decide(id, 'approve', 'owner', { signer: ownerKey });
const entries = () => fs.readFileSync(process.env.LEEWAY_LEDGER_LOG, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
const voidedEntries = (id) => entries().filter((e) => e.kind === 'approval_voided' && e.approval === String(id).toUpperCase());
const usedEntries = (id) => entries().filter((e) => e.kind === 'approval_used' && e.approval === String(id).toUpperCase());
const requested = (id) => entries().find((e) => e.kind === 'approval_requested' && e.approval === String(id).toUpperCase());
const settledMoved = (id) => voidedEntries(id).length === 1 && voidedEntries(id)[0].reason === 'pins moved' && usedEntries(id).length === 0;
const APP = process.env.LEEWAY_APPROVALS;
const editRec = (id, fn) => { const db = JSON.parse(fs.readFileSync(APP, 'utf8')); db.items = db.items.map((x) => (x.id === id ? fn({ ...x }) : x)); fs.writeFileSync(APP, JSON.stringify(db, null, 2)); };

const A = '0x2222222222222222222222222222222222222222';
const B = '0x7777777777777777777777777777777777777777';
const C = '0x8888888888888888888888888888888888888888';
const opened = [];
async function scenario(state, c = ctx) {
  const srv = await startPaidMcpServer(state);
  const client = new Client({ name: 'pins-moved', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(srv.url)));
  opened.push({ srv, client });
  const accepts = async (tool = 'weather') => challengeFromResult(await client.callTool({ name: tool, arguments: {} })).paymentRequired.accepts;
  const pay = async (approvalId, acc, tool = 'weather', cx = c) => payMcpTool(cx, { serverUrl: srv.url, tool, args: {}, accepts: acc ?? (await accepts(tool)), approvalId });
  const payKeyed = async (key, approvalId, acc, tool = 'weather') => {
    const args = { server_url: srv.url, tool, arguments: {}, accepts: acc ?? (await accepts(tool)), idempotency_key: key, ...(approvalId && { approval_id: approvalId }) };
    return withIdempotency({ key, scope: toolScope(null), tool: 'x402_mcp_pay', params: withoutKeys(args), approvalId: approvalId ?? null, agentId: null }, () => payMcpTool(c, { serverUrl: srv.url, tool, args: {}, accepts: args.accepts, approvalId }));
  };
  const host = new URL(srv.url).host;
  const pins = (tool = 'weather') => {
    const p = pinsForTest();
    const payTo = Object.entries(p.payTo ?? {}).filter(([k]) => k.endsWith(`|${host}`)).map(([, v]) => v.payTo);
    const price = Object.entries(p.price ?? {}).filter(([k]) => k.includes(`|${host}|${tool}|`)).map(([, v]) => v.amount);
    return JSON.stringify({ payTo, price });
  };
  const PN = (payTo, price) => JSON.stringify({ payTo: [payTo], price: [price] });
  // the x402 terms payX402 builds for a GET paid MCP call (execute.js: kind, url, payTo, asset, amount, network)
  const terms = (payTo, amount, tool = 'weather') => ({ kind: 'x402', url: resourceUrlOf(srv.url, tool), payTo: payTo.toLowerCase(), asset: USDC_BASE_SEPOLIA.toLowerCase(), amount: String(amount), network: 'base-sepolia' });
  return { srv, host, accepts, pay, payKeyed, pins, PN, terms };
}
// the owner moves the pins with an approved payment of the current terms
async function ownerMoves(s, state, payTo, amount, tool = 'weather') {
  state.payTo = payTo; state.amount = amount;
  const p = await s.pay(undefined, undefined, tool);
  if (p.status !== 'pending_approval') return p;
  approve(p.approval_id);
  return s.pay(p.approval_id, undefined, tool);
}

/* ---------- M1: rc2 P6 as written ---------- */
console.log('— M1: pins move away and back with no refusal in between (rc2 P6)');
let m1 = null;
{
  const state = { amount: '10000', payTo: A };
  const s = await scenario(state);
  await s.pay(); // pins A / 10000
  state.amount = '20000';
  const acc1 = await s.accepts();
  const o1 = await s.pay(undefined, acc1);
  approve(o1.approval_id);
  check('M1.1 a raised price parks (asked at pins A / 10000) and the owner approves it', o1.status === 'pending_approval' && getApprovalRecord(o1.approval_id).status === 'approved', why(o1));
  const o2 = await ownerMoves(s, state, B, '10000');
  check('M1.2 the owner switches the pay-to with an approved payment: pins B / 10000', o2.status === 'authorized' && s.pins() === s.PN(B, '10000'), `${o2.status} ${s.pins()}`);
  check('M1.3 ... and o1, asked against A / 10000, is settled at once: one approval_voided entry (reason "pins moved"), no approval_used', settledMoved(o1.approval_id) && typeof voidedEntries(o1.approval_id)[0].valueUsd === 'undefined', JSON.stringify(voidedEntries(o1.approval_id)));
  const rec = getApprovalRecord(o1.approval_id);
  check('M1.4 approvals.json reads expired with the void (reason pins moved)', rec.status === 'expired' && rec.used === false && rec.voided?.reason === 'pins moved', JSON.stringify({ status: rec.status, voided: rec.voided }));
  const p61 = await s.pay(o1.approval_id, acc1); // the server offers B / 10000, the client presents A / 20000
  check('M1.5 (P6.1) presented while the server offers other terms: refused before the gate, nothing signed', p61.status === 'blocked' && !p61.result && s.pins() === s.PN(B, '10000'), `${p61.status} ${why(p61).slice(0, 120)}`);
  const o3 = await ownerMoves(s, state, A, '10000');
  check('M1.6 (P6.2) the owner switches back: pins A / 10000 (what o1 was asked against)', o3.status === 'authorized' && s.pins() === s.PN(A, '10000'), `${o3.status} ${s.pins()}`);
  state.amount = '20000';
  const reuse = await s.pay(o1.approval_id, acc1);
  check('M1.7 (F3) o1 presented for its terms is refused (it no longer applies), nothing signed, pins stay A / 10000', reuse.status === 'blocked' && !reuse.result && /no longer applies: a payment moved the pay-to or price pins it was asked against/.test(why(reuse)) && s.pins() === s.PN(A, '10000') && usedEntries(o1.approval_id).length === 0, `${reuse.status} ${why(reuse).slice(0, 160)} ${s.pins()}`);
  check('M1.8 the answer says it is settled and how to ask again (approval_voided, the settled note)', reuse.approval_voided === true && /settled it unused/.test(String(reuse.note)) && /with the same or a new idempotency_key/.test(String(reuse.note)) && /Nothing was signed/.test(String(reuse.note)), String(reuse.note).slice(0, 200));
  check('M1.9 still one approval_voided entry for o1 (moving the pins back wrote none)', voidedEntries(o1.approval_id).length === 1);
  const fresh = await s.pay(undefined, acc1);
  approve(fresh.approval_id);
  const ok = await s.pay(fresh.approval_id, acc1);
  check('M1.10 the same terms ask the owner again, and that approval pays once: pins A / 20000', fresh.status === 'pending_approval' && /price raised/.test(why(fresh)) && ok.status === 'authorized' && s.pins() === s.PN(A, '20000'), `${fresh.status} ${ok.status} ${s.pins()}`);
  m1 = { id: o1.approval_id, s, state };
}

/* ---------- M2: scenario D ---------- */
console.log('— M2: a rewrite with the same values, and another tool\'s price pin moved');
{
  const state = { amount: '10000', payTo: A };
  const s = await scenario(state);
  await s.pay();
  await s.pay(undefined, undefined, 'cf_weather'); // cf_weather pinned at A / 10000
  state.amount = '20000';
  const p = await s.pay();
  approve(p.approval_id);
  state.amount = '10000';
  const same = await s.pay(undefined, undefined, 'cf_weather');
  check('M2.1 (D) cf_weather at its pinned price paid by policy rewrites the pay-to pin with the same address: nothing settled', same.status === 'authorized' && voidedEntries(p.approval_id).length === 0, same.status);
  state.amount = '5000';
  const cheaper = await s.pay(undefined, undefined, 'cf_weather');
  check('M2.2 a cheaper cf_weather call moves cf_weather\'s price pin down (10000 -> 5000): the weather approval is not settled', cheaper.status === 'authorized' && s.pins('cf_weather') === s.PN(A, '5000') && voidedEntries(p.approval_id).length === 0, `${cheaper.status} ${s.pins('cf_weather')}`);
  state.amount = '20000';
  const ok = await s.pay(p.approval_id);
  check('M2.3 (D3) the weather approval still pays: the pins it was asked against did not change', ok.status === 'authorized' && s.pins() === s.PN(A, '20000'), `${ok.status} ${why(ok).slice(0, 160)} ${s.pins()}`);
}

/* ---------- M3: rc2 P7 ---------- */
console.log('— M3: a cheaper policy payment of the same tool moves the price pin down (rc2 P7)');
{
  const state = { amount: '20000', payTo: A };
  const s = await scenario(state);
  await s.pay(); // pins A / 20000
  state.amount = '40000';
  const acc = await s.accepts();
  const o = await s.pay(undefined, acc);
  approve(o.approval_id);
  state.amount = '10000';
  const cheap = await s.pay();
  check('M3.1 (P7.1) a cheaper call pays by policy and pins 10000', cheap.status === 'authorized' && s.pins() === s.PN(A, '10000'), `${cheap.status} ${s.pins()}`);
  check('M3.2 the approval asked against the price pin 20000 is settled (pins moved)', settledMoved(o.approval_id), JSON.stringify(voidedEntries(o.approval_id)));
  state.amount = '40000';
  const r = await s.pay(o.approval_id, acc);
  check('M3.3 presented: refused, nothing signed, with the settled note', r.status === 'blocked' && !r.result && r.approval_voided === true && /no longer applies/.test(why(r)) && /settled it unused/.test(String(r.note)), `${r.status} ${why(r).slice(0, 120)}`);
  const again = await s.pay(undefined, acc);
  check('M3.4 (P7.2) the next call asks the owner (price raised 10000 -> 40000)', again.status === 'pending_approval' && /price raised/.test(why(again)), why(again).slice(0, 120));
}

/* ---------- M4: a pending request ---------- */
console.log('— M4: a request still pending when the pins move');
{
  const state = { amount: '10000', payTo: A };
  const s = await scenario(state);
  await s.pay();
  state.amount = '20000';
  const acc1 = await s.accepts();
  const k = await s.payKeyed('m4-k', null, acc1);
  check('M4.1 a raised price parks under key m4-k (not decided yet)', k.status === 'pending_approval' && getApprovalRecord(k.approval_id).status === 'pending', k.status);
  await ownerMoves(s, state, B, '10000');
  check('M4.2 an approved payment moves the pins: the pending request is settled (pins moved)', settledMoved(k.approval_id) && getApprovalRecord(k.approval_id).status === 'expired', `${getApprovalRecord(k.approval_id).status} ${JSON.stringify(voidedEntries(k.approval_id))}`);
  let err = null;
  try { approve(k.approval_id); } catch (e) { err = e.message; }
  check('M4.3 the owner cannot approve it afterwards, and is told why', /already expired \(settled unused: a payment moved the pay-to or price pins it was asked against/.test(String(err)), err);
  state.payTo = A; state.amount = '20000';
  const again = await s.payKeyed('m4-k', null, acc1);
  check('M4.4 the same idempotency key asks the owner again (a new id, not a replay of the settled request)', again.status === 'pending_approval' && String(again.approval_id).toUpperCase() !== String(k.approval_id).toUpperCase() && !again.idempotency, `${again.status} ${again.approval_id} ${again.idempotency?.state ?? ''}`);
  const view = getApproval(k.approval_id);
  check('M4.5 approval_status shows it expired with the void', view.status === 'expired' && view.voided?.reason === 'pins moved', JSON.stringify({ status: view.status, voided: view.voided }));
}

/* ---------- M5: another server ---------- */
console.log('— M5: an approval for another server');
{
  const st1 = { amount: '10000', payTo: A }, st2 = { amount: '10000', payTo: A };
  const s1 = await scenario(st1), s2 = await scenario(st2);
  await s1.pay(); await s2.pay();
  st2.amount = '20000';
  const o = await s2.pay();
  approve(o.approval_id);
  await ownerMoves(s1, st1, B, '10000');
  check('M5.1 the pins of server 1 move (B / 10000): server 2\'s approval is not settled', s1.pins() === s1.PN(B, '10000') && voidedEntries(o.approval_id).length === 0 && getApprovalRecord(o.approval_id).status === 'approved', `${s1.pins()} ${getApprovalRecord(o.approval_id).status}`);
  const ok = await s2.pay(o.approval_id);
  check('M5.2 ... and it pays on server 2', ok.status === 'authorized' && s2.pins() === s2.PN(A, '20000'), `${ok.status} ${why(ok).slice(0, 120)}`);
}

/* ---------- M6: another agent ---------- */
console.log('— M6: an approval of another agent on the same server');
{
  // agent-b's request as its gate records it (multi-agent mode: its own pin scope "agent-b|host", the agent in the hashes)
  const state = { amount: '10000', payTo: A };
  const s = await scenario(state);
  await s.pay(); // the single-agent scope pins A / 10000
  const pmB = { terms: hashParams({ ...s.terms(A, '20000'), agent: 'agent-b' }), server: `agent-b|${s.host}`, price: `agent-b|${s.host}|weather|base-sepolia|${USDC_BASE_SEPOLIA.toLowerCase()}`, pins: { payTo: A, price: '10000' } };
  const vParams = paidMcpApprovalParams(pmB, 'agent-b');
  const v = createApproval({ kind: 'x402', params: vParams, summary: 'agent-b paid MCP', valueUsd: 0.02, reasons: ['paid MCP price raised'], agentId: 'agent-b', agentName: 'agent-b' });
  P.recordEvent('approval_requested', { approval: v.id, usd: 0.02, paidMcp: pmB, expiresAt: v.expires_at, counterparty: '127.0.0.1', reasons: ['paid MCP price raised'] });
  approve(v.id);
  await ownerMoves(s, state, B, '10000');
  check('M6.1 the single-agent scope\'s pins move (B / 10000): agent-b\'s approval (its own pin scope) is not settled', s.pins().includes(B.toLowerCase()) && voidedEntries(v.id).length === 0 && getApprovalRecord(v.id).status === 'approved', `${s.pins()} ${getApprovalRecord(v.id).status}`);
  const { voidMovedPins } = await import('../src/approvals.js');
  const done = voidMovedPins({ server: `agent-b|${s.host}`, pinsOf: () => ({ payTo: B.toLowerCase(), price: '10000' }) });
  check('M6.2 control: a move of agent-b\'s own pins settles it', done.includes(v.id) && settledMoved(v.id), JSON.stringify(done));
}

/* ---------- M7: another process ---------- */
console.log('— M7: the pins moved by another process');
{
  const state = { amount: '10000', payTo: A };
  const s = await scenario(state);
  await s.pay();
  state.amount = '20000';
  const acc1 = await s.accepts();
  const o = await s.pay(undefined, acc1);
  approve(o.approval_id);
  state.payTo = B; state.amount = '10000';
  const accB = await s.accepts();
  const m = await s.pay(undefined, accB);
  approve(m.approval_id);
  const href = (p) => JSON.stringify(pathToFileURL(path.resolve(p)).href);
  const f = path.join(dir, 'mover.mjs');
  fs.writeFileSync(f, `process.env.LEEWAY_X402_ALLOW_LOOPBACK = 'on';
const realFetch = globalThis.fetch;
await import(${href('test/fixtures/chain-stub.mjs')});
const stubFetch = globalThis.fetch;
globalThis.fetch = (i, n) => (/^http:\\/\\/(127\\.0\\.0\\.1|localhost):/.test(typeof i === 'string' ? i : i?.url ?? String(i)) ? realFetch(i, n) : stubFetch(i, n));
const { payMcpTool } = await import(${href('src/paidmcp.js')});
const { contextFor } = await import(${href('src/tools.js')});
const ctx = { ...contextFor(null), addressSecurity: async () => ({ cybercrime: '0', phishing_activities: '0', contract_address: '0' }) };
const r = await payMcpTool(ctx, { serverUrl: ${JSON.stringify(s.srv.url)}, tool: 'weather', args: {}, accepts: ${JSON.stringify(accB)}, approvalId: ${JSON.stringify(m.approval_id)} });
console.log(JSON.stringify({ status: r.status, pid: process.pid }));
process.exit(0);
`);
  const child = await new Promise((resolve) => {
    const c = spawn(process.execPath, [f], { env: process.env });
    let out = '', err = '';
    c.stdout.on('data', (d) => { out += d; }); c.stderr.on('data', (d) => { err += d; });
    c.on('close', () => { try { resolve(JSON.parse(out.trim().split('\n').pop())); } catch { resolve({ status: 'child-error', why: `${out} ${err}`.slice(0, 400) }); } });
  });
  check('M7.1 another process pays the owner-approved switch: pins B / 10000', child.status === 'authorized' && s.pins() === s.PN(B, '10000'), `${JSON.stringify(child)} ${s.pins()}`);
  check('M7.2 ... and settles the approval asked here against A / 10000 (pins moved)', settledMoved(o.approval_id) && getApprovalRecord(o.approval_id).status === 'expired', JSON.stringify(voidedEntries(o.approval_id)));
  await ownerMoves(s, state, A, '10000');
  state.amount = '20000';
  const r = await s.pay(o.approval_id, acc1);
  check('M7.3 pins back at A / 10000: refused here, nothing signed', r.status === 'blocked' && !r.result && /no longer applies/.test(why(r)), `${r.status} ${why(r).slice(0, 120)}`);
}

/* ---------- M8: N1, a forged first approval_requested ---------- */
console.log('— M8: a forged first approval_requested of another agent\'s request');
{
  const state = { amount: '10000', payTo: A };
  const s = await scenario(state);
  await s.pay(); // pins A / 10000
  // agent-b's paid MCP request (its own terms and pins), created without its gate entry: the attacker's entry comes first
  const pmB = { terms: hashParams({ ...s.terms(A, '30000'), agent: 'agent-b' }), server: `agent-b|${s.host}`, price: `agent-b|${s.host}|weather|base-sepolia|${USDC_BASE_SEPOLIA.toLowerCase()}`, pins: { payTo: A, price: '10000' } };
  const vParams = paidMcpApprovalParams(pmB, 'agent-b');
  const v = createApproval({ kind: 'x402', params: vParams, summary: 'agent-b paid MCP', valueUsd: 0.03, reasons: ['paid MCP price raised'], agentId: 'agent-b', agentName: 'agent-b' });
  // the attacker (single-agent scope) writes the first approval_requested of that id, with its own terms and this server
  const T = hashParams(s.terms(A, '20000'));
  P.recordEvent('approval_requested', { approval: v.id, usd: 0.03, paidMcp: { terms: T, server: `|${s.host}`, price: `|${s.host}|weather|base-sepolia|${USDC_BASE_SEPOLIA.toLowerCase()}`, pins: { payTo: A, price: '10000' } }, expiresAt: v.expires_at, counterparty: '127.0.0.1', reasons: ['forged'] });
  P.recordEvent('approval_requested', { approval: v.id, usd: 0.03, paidMcp: pmB, expiresAt: v.expires_at, counterparty: '127.0.0.1', reasons: ['the real one, second'] });
  approve(v.id);
  check('M8.1 the ledger\'s first entry of agent-b\'s request is the forged one (the attacker\'s terms and scope)', P.ledgerApprovalRequest(v.id)?.paidMcp?.terms === T, JSON.stringify(P.ledgerApprovalRequest(v.id)?.paidMcp ?? null).slice(0, 160));
  const before = JSON.parse(fs.readFileSync(APP, 'utf8')).items.find((x) => x.id === v.id);
  editRec(v.id, (x) => { delete x.agentId; delete x.agentName; return x; });
  // the pins move without a payment of this version, then the attacker presents the id for its own terms
  const p = pinsForTest(); p.payTo[`|${s.host}`] = { payTo: B, at: new Date().toISOString() }; fs.writeFileSync(process.env.LEEWAY_PAID_MCP_PINS, JSON.stringify(p));
  state.amount = '20000';
  const acc = await s.accepts();
  const r = await s.pay(v.id, acc);
  check('M8.2 presented for the attacker\'s terms at other pins: refused, not settled (the owner approved another record)', r.status === 'blocked' && !r.result && !r.approval_voided && voidedEntries(v.id).length === 0, `${r.status} ${r.approval_voided} ${why(r).slice(0, 120)}`);
  // a payment that moves the pins away from what the forged entry records: still nothing for agent-b's request
  await ownerMoves(s, state, C, '10000');
  check('M8.3 an approved payment moves the server\'s pins (C): agent-b\'s request is not settled either', s.pins() === s.PN(C, '10000') && voidedEntries(v.id).length === 0, `${s.pins()} ${voidedEntries(v.id).length}`);
  editRec(v.id, () => before);
  check('M8.4 the owner\'s approval stays usable by agent-b for its own record (consume)', consume(v.id, vParams, 'agent-b') == null && usedEntries(v.id).length === 1);
}

/* ---------- M9: an approval asked by 1.11 ---------- */
console.log('— M9: an approval asked by leeway-mcp 1.11 (the terms with the pins)');
{
  const state = { amount: '10000', payTo: A };
  const s = await scenario(state);
  await s.pay(); // pins A / 10000
  state.amount = '20000';
  const now12 = await s.pay();
  check('M9.0 the terms as 1.11 hashed them are rebuilt here exactly (the 1.12 request records the same terms hash)', requested(now12.approval_id)?.paidMcp?.terms === hashParams(s.terms(A, '20000')), JSON.stringify(requested(now12.approval_id)?.paidMcp ?? null).slice(0, 160));
  const old111 = (amount, pinPrice) => {
    const t = s.terms(A, amount);
    const a = createApproval({ kind: 'x402', params: { ...t, paidMcpPins: { payTo: A, price: pinPrice } }, summary: '1.11 request', valueUsd: Number(amount) / 1e6, reasons: ['paid MCP price raised'] });
    P.recordEvent('approval_requested', { approval: a.id, usd: Number(amount) / 1e6, termsHash: hashParams(t), expiresAt: a.expires_at, counterparty: '127.0.0.1', reasons: ['paid MCP price raised'] });
    approve(a.id);
    return a.id;
  };
  const l1 = old111('20000', '10000');
  const ok = await s.pay(l1);
  check('M9.1 presented at the pins it was asked against: used as before, pays (pins A / 20000)', ok.status === 'authorized' && s.pins() === s.PN(A, '20000'), `${ok.status} ${why(ok).slice(0, 160)} ${s.pins()}`);
  const l2 = old111('30000', '20000');
  await ownerMoves(s, state, B, '10000');
  check('M9.2 a payment moves the pins: the 1.11 approval is not settled (its parameters do not bind a ledger record)', voidedEntries(l2).length === 0 && getApprovalRecord(l2).status === 'approved', getApprovalRecord(l2).status);
  state.payTo = A; state.amount = '30000';
  const r = await s.pay(l2);
  check('M9.3 presented at other pins: refused as granted for different parameters, not settled (as 1.10)', r.status === 'blocked' && !r.result && /granted for different parameters/.test(why(r)) && !r.approval_voided && voidedEntries(l2).length === 0, `${r.status} ${why(r).slice(0, 120)}`);
}

/* ---------- M10: what the owner signs, what the owner sees ---------- */
console.log('— M10: the signed parameters and the views');
{
  const id = m1.id;
  const e = requested(id), rec = getApprovalRecord(id);
  const dec = entries().find((x) => x.kind === 'approval_decided' && x.approval === id);
  check('M10.1 the request records its paid MCP record (terms hash, pin keys, the pins asked against) and no top-level termsHash', /^[0-9a-f]{64}$/.test(e.paidMcp?.terms) && e.paidMcp.server.endsWith(`|${m1.s.host}`) && e.paidMcp.price.includes('|weather|base-sepolia|') && e.paidMcp.pins.payTo === A && e.paidMcp.pins.price === '10000' && !('termsHash' in e), JSON.stringify(e.paidMcp));
  check('M10.2 the approved parameters hash is the hash of that record, and the owner\'s signature covers it', rec.paramsHash === hashParams(paidMcpApprovalParams(e.paidMcp)) && dec?.paramsHash === rec.paramsHash && owner.verifyProof(decisionPayload(id, rec.paramsHash, dec.useBy), dec.proof), JSON.stringify({ ph: rec.paramsHash, dec: dec?.paramsHash }));
  const cli = spawnSync(process.execPath, ['src/index.js', 'approvals', id], { env: process.env, encoding: 'utf8', timeout: 60000 });
  check('M10.3 `leeway-mcp approvals <id>` says voided, and that a payment moved the pins', cli.status === 0 && new RegExp(`^${id}\\s+voided`).test(cli.stdout) && /a payment moved the pins it was asked against \(pins moved\), settled unused/.test(cli.stdout), `${cli.status} ${cli.stdout.slice(0, 300)} ${cli.stderr.slice(0, 200)}`);
  const v = P.verifyLedger();
  check('M10.4 the chain verifies with the new fields', v.ok, JSON.stringify(v).slice(0, 200));
}

/* ---------- M12: a 1.11-format approval re-parked by a drift (1.12 review F1) ---------- */
console.log('— M12: a 1.11-format approval re-parked by a drift asks the new request in the 1.12 format');
{
  const store = (id) => JSON.parse(fs.readFileSync(APP, 'utf8')).items.find((x) => x.id === String(id).toUpperCase());
  const state = { amount: '10000', payTo: A };
  const s = await scenario(state);
  await s.pay(); // pins A / 10000
  state.amount = '20000';
  const now12 = await s.pay();
  const ev = store(now12.approval_id).evaluated;
  const t = s.terms(A, '20000');
  const p111 = { ...t, paidMcpPins: { payTo: A, price: '10000' } };
  // asked as 1.11 asked it (the terms with the pins; top-level termsHash), with the evaluated effect it records
  const L = createApproval({ kind: 'x402', params: p111, summary: '1.11 request', valueUsd: 0.02, reasons: ['paid MCP price raised'], evaluated: ev });
  P.recordEvent('approval_requested', { approval: L.id, usd: 0.02, termsHash: hashParams(t), expiresAt: L.expires_at, counterparty: '127.0.0.1', reasons: ['paid MCP price raised'] });
  approve(L.id);
  // the address reputation service is down when it is presented: a new park reason, so the gate re-parks it
  const down = { ...ctx, addressSecurity: async () => { throw new Error('reputation service down'); } };
  const re = await s.pay(L.id, undefined, 'weather', down);
  const N = re.approval_id;
  check('M12.1 presented while the reputation service is down: re-parked as a new request (a new park reason)', re.status === 'pending_approval' && N && N !== L.id, `${re.status} ${why(re).slice(0, 200)}`);
  const pm = requested(N)?.paidMcp;
  check('M12.2 ... asked in the 1.12 format: its approved parameters are its ledger record, not the 1.11 terms with the pins', Boolean(pm) && store(N)?.paramsHash === hashParams(paidMcpApprovalParams(pm)) && store(N)?.paramsHash !== hashParams(p111), store(N)?.paramsHash);
  approve(N);
  await ownerMoves(s, state, B, '10000');
  check('M12.3 a payment moves the pins to B / 10000: the new request is settled (pins moved)', settledMoved(N) && getApprovalRecord(N).status === 'expired', `${voidedEntries(N).length} ${getApprovalRecord(N).status}`);
  await ownerMoves(s, state, A, '10000');
  state.amount = '20000';
  const aba = await s.pay(N);
  check('M12.4 the pins return to A / 10000: the new request is refused, nothing signed', aba.status === 'blocked' && !aba.result && aba.approval_voided === true, `${aba.status} ${why(aba).slice(0, 160)}`);
}

/* ---------- M13: a forged first approval_requested with the true record and a past expiry (1.12 review F2) ---------- */
console.log('— M13: a forged first entry (the true record, a past expiry) does not stop the sweep');
{
  const usdc = USDC_BASE_SEPOLIA.toLowerCase();
  const state = { amount: '10000', payTo: A };
  const s = await scenario(state);
  await s.pay(); // pins A / 10000
  const pm = { terms: hashParams(s.terms(A, '20000')), server: `|${s.host}`, price: `|${s.host}|weather|base-sepolia|${usdc}`, pins: { payTo: A, price: '10000' } };
  const v = createApproval({ kind: 'x402', params: paidMcpApprovalParams(pm), summary: 'paid MCP', valueUsd: 0.02, reasons: ['paid MCP price raised'] });
  P.recordEvent('approval_requested', { approval: v.id, usd: 0.02, paidMcp: pm, expiresAt: '2020-01-01T00:00:00.000Z', counterparty: '127.0.0.1', reasons: ['forged'] });
  P.recordEvent('approval_requested', { approval: v.id, usd: 0.02, paidMcp: pm, expiresAt: v.expires_at, counterparty: '127.0.0.1', reasons: ['paid MCP price raised'] });
  approve(v.id);
  await ownerMoves(s, state, B, '10000');
  check('M13.1 the ledger\'s first entry says it lapsed in 2020: the request is settled by the move all the same', settledMoved(v.id), `${voidedEntries(v.id).length}`);
  await ownerMoves(s, state, A, '10000');
  state.amount = '20000';
  const r = await s.pay(v.id);
  check('M13.2 the pins return: refused, nothing signed', r.status === 'blocked' && !r.result, `${r.status} ${why(r).slice(0, 160)}`);
  // the same against another agent's request (agent-b's pin scope), forged by someone else
  const { voidMovedPins } = await import('../src/approvals.js');
  const pmB = { terms: hashParams({ ...s.terms(A, '30000'), agent: 'agent-b' }), server: `agent-b|${s.host}`, price: `agent-b|${s.host}|weather|base-sepolia|${usdc}`, pins: { payTo: A, price: '10000' } };
  const w = createApproval({ kind: 'x402', params: paidMcpApprovalParams(pmB, 'agent-b'), summary: 'agent-b paid MCP', valueUsd: 0.03, reasons: ['paid MCP price raised'], agentId: 'agent-b', agentName: 'agent-b' });
  P.recordEvent('approval_requested', { approval: w.id, usd: 0.03, paidMcp: pmB, expiresAt: '2020-01-01T00:00:00.000Z', counterparty: '127.0.0.1', reasons: ['forged by another agent'] });
  P.recordEvent('approval_requested', { approval: w.id, usd: 0.03, paidMcp: pmB, expiresAt: w.expires_at, counterparty: '127.0.0.1', reasons: ['paid MCP price raised'] });
  approve(w.id);
  const done = voidMovedPins({ server: `agent-b|${s.host}`, pinsOf: () => ({ payTo: B.toLowerCase(), price: '10000' }) });
  check('M13.3 another agent\'s request with a forged first entry (past expiry) is settled when its pins move', done.includes(w.id) && settledMoved(w.id) && getApprovalRecord(w.id).status === 'expired', JSON.stringify(done));
  // a request that really lapsed (past its signed use-by and the store's expiry) is left alone
  const x = createApproval({ kind: 'x402', params: paidMcpApprovalParams({ ...pmB, terms: hashParams({ ...s.terms(A, '40000'), agent: 'agent-b' }) }, 'agent-b'), summary: 'agent-b paid MCP', valueUsd: 0.04, reasons: ['paid MCP price raised'], agentId: 'agent-b', agentName: 'agent-b' });
  P.recordEvent('approval_requested', { approval: x.id, usd: 0.04, paidMcp: { ...pmB, terms: hashParams({ ...s.terms(A, '40000'), agent: 'agent-b' }) }, expiresAt: x.expires_at, counterparty: '127.0.0.1', reasons: ['paid MCP price raised'] });
  const late = voidMovedPins({ server: `agent-b|${s.host}`, pinsOf: () => ({ payTo: B.toLowerCase(), price: '10000' }), now: Date.parse(x.expires_at) + 2 * 3_600_000 });
  check('M13.4 control: a request past its expiry and use time in the store and the ledger is not settled', !late.includes(x.id) && voidedEntries(x.id).length === 0, JSON.stringify(late));
}

/* ---------- M11: older versions ---------- */
console.log('— M11: older versions read the new entries');
{
  const older = process.env.LEEWAY_TEST_OLDER_SRC;
  if (!older) console.log('· M11 skipped: set LEEWAY_TEST_OLDER_SRC to an older server src folder to run it');
  else {
    const src = pathToFileURL(path.resolve(older)).href;
    const f = path.join(dir, 'older.mjs');
    fs.writeFileSync(f, `const P = await import('${src}/policy.js'); const Ap = await import('${src}/approvals.js');
      const v = P.verifyLedger(); const rep = P.report ? P.report() : null; const rec = Ap.getApprovalRecord(${JSON.stringify(m1.id)});
      const use = Ap.checkApproval(${JSON.stringify(m1.id)}, {});
      console.log(JSON.stringify({ ok: v.ok, error: v.error ?? null, spent: rep?.spentUsd ?? null, status: rec?.status, use }));`);
    const r = spawnSync(process.execPath, [f], { env: process.env, encoding: 'utf8', timeout: 60000 });
    let o = null;
    try { o = JSON.parse(r.stdout.trim().split('\n').pop()); } catch { o = { error: `${r.stdout}${r.stderr}`.slice(-400) }; }
    check('M11.1 the older version verifies the ledger', o.ok === true, JSON.stringify(o));
    check('M11.2 ... counts the same spend today', o.spent === P.report().spentUsd, `older ${o.spent} · this ${P.report().spentUsd}`);
    check('M11.3 ... reads the settled approval as expired and refuses it', o.status === 'expired' && typeof o.use === 'string' && o.use.length > 0, `${o.status} ${o.use}`);
    // a 1.11 process (it settles approvals refused for changed pins) presented with an approval this version asked: it
    // computes other parameters and refuses it, and never settles it (no top-level termsHash in the 1.12 entry)
    if (/voidApproval/.test(fs.readFileSync(path.join(older, 'approvals.js'), 'utf8'))) {
      const { s, state } = m1;
      state.payTo = A; state.amount = '30000';
      const acc = await s.accepts();
      const q = await s.pay(undefined, acc);
      approve(q.approval_id);
      const g = path.join(dir, 'older-pay.mjs');
      fs.writeFileSync(g, `process.env.LEEWAY_X402_ALLOW_LOOPBACK = 'on';
const realFetch = globalThis.fetch;
await import(${JSON.stringify(pathToFileURL(path.resolve('test/fixtures/chain-stub.mjs')).href)});
const stubFetch = globalThis.fetch;
globalThis.fetch = (i, n) => (/^http:\\/\\/(127\\.0\\.0\\.1|localhost):/.test(typeof i === 'string' ? i : i?.url ?? String(i)) ? realFetch(i, n) : stubFetch(i, n));
const { payMcpTool } = await import('${src}/paidmcp.js');
const { contextFor } = await import('${src}/tools.js');
const ctx = { ...contextFor(null), addressSecurity: async () => ({ cybercrime: '0', phishing_activities: '0', contract_address: '0' }) };
const r = await payMcpTool(ctx, { serverUrl: ${JSON.stringify(s.srv.url)}, tool: 'weather', args: {}, accepts: ${JSON.stringify(acc)}, approvalId: ${JSON.stringify(q.approval_id)} });
console.log(JSON.stringify({ status: r.status, signed: Boolean(r.result), voided: Boolean(r.approval_voided), why: r.reason ?? '' }));
process.exit(0);
`);
      // spawned, not spawnSync: the fixture server runs in this process and must answer the child's probe
      const x = await new Promise((resolve) => {
        const c = spawn(process.execPath, [g], { env: process.env });
        let out = '', err = '';
        c.stdout.on('data', (d) => { out += d; }); c.stderr.on('data', (d) => { err += d; });
        c.on('close', () => { try { resolve(JSON.parse(out.trim().split('\n').pop())); } catch { resolve({ status: 'child-error', why: `${out} ${err}`.slice(-400) }); } });
      });
      check('M11.4 a 1.11 process presented with an approval asked here: refused as granted for other parameters, nothing signed, not settled', x.status === 'blocked' && !x.signed && !x.voided && /granted for different parameters/.test(x.why) && voidedEntries(q.approval_id).length === 0, JSON.stringify(x));
      const ok = await s.pay(q.approval_id, acc);
      check('M11.5 ... and it still pays here', ok.status === 'authorized', `${ok.status} ${why(ok).slice(0, 120)}`);
    }
  }
}

for (const { srv, client } of opened) { await client.close().catch(() => {}); await srv.close?.().catch(() => {}); }
fs.rmSync(dir, { recursive: true, force: true });
console.log(failed ? `\n${failed} FAILED (${passed} passed)` : `\nall ${passed} passed`);
process.exit(failed ? 1 : 0);
