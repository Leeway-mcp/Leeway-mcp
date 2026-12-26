// Paid MCP (LEEWAY_PAID_MCP=preview): an owner approval is bound to the pins (the server's pay-to and the tool's price)
// in force when it was asked. An approval held back while a newer approved payment moved the pins must not move them
// back, and must not pay: it is refused and the owner decides the current terms again. Offline: the local paid MCP
// server fixture (127.0.0.1, stub facilitator, Base Sepolia terms, nothing settled) and the chain stub.
//
//   A. two approvals granted in one order and retried in the other (stale retry refused, pins unchanged, the old
//      terms still park afterwards)
//   B. the stale approval's reasons are a subset of today's (same pay-to switch text): still refused
//   C. the normal flow is unchanged: park, approve, retry pays once and moves the pins
//   D. a policy payment of another tool on the same server between the ask and the retry (same pay-to) leaves the
//      approval usable
//   E. under an idempotency key (as tools.js runs x402_mcp_pay): the refused approval is settled unused (1.11), so the
//      same key asks the owner again (no replay of the request it parked earlier); a new key gets a fresh request too,
//      whose approval pays (more in test/paidmcp-void-stale.js)
//   F. an approval asked in the 1.9.x parameter shape (no pins bound): refused, and the note says it came from an older
//      version (and the stale note of A/B does not)
process.env.LEEWAY_X402_ALLOW_LOOPBACK = 'on';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generateKeyPairSync } from 'node:crypto';
import { generatePrivateKey } from 'viem/accounts';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-paidmcp-stale-'));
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
const { decide } = await import('../src/approvals.js');

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const why = (r) => [r.reason, ...(r.reasons ?? []), ...(r.policy?.reasons ?? [])].filter(Boolean).join(' | ');
const ctx = { ...contextFor(null), addressSecurity: async () => ({ cybercrime: '0', phishing_activities: '0', contract_address: '0' }) };
const approve = (id) => decide(id, 'approve', 'owner', { signer: ownerKey });

const A = '0x2222222222222222222222222222222222222222';
const B = '0x7777777777777777777777777777777777777777';
const opened = [];
// one fresh server (its own host:port, so its own pins) per scenario
async function scenario(state) {
  const srv = await startPaidMcpServer(state);
  const client = new Client({ name: 'stale-agent', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(srv.url)));
  opened.push({ srv, client });
  const accepts = async (tool = 'weather') => challengeFromResult(await client.callTool({ name: tool, arguments: {} })).paymentRequired.accepts;
  const pay = async (approvalId, acc, tool = 'weather') => payMcpTool(ctx, { serverUrl: srv.url, tool, args: {}, accepts: acc ?? (await accepts(tool)), approvalId });
  // as tools.js runs x402_mcp_pay: under the idempotency key, bound to every argument but approval_id and the key
  const payKeyed = async (key, approvalId, acc, tool = 'weather') => {
    const args = { server_url: srv.url, tool, arguments: {}, accepts: acc ?? (await accepts(tool)), idempotency_key: key, ...(approvalId && { approval_id: approvalId }) };
    return withIdempotency({ key, scope: toolScope(null), tool: 'x402_mcp_pay', params: withoutKeys(args), approvalId: approvalId ?? null, agentId: null }, () => payMcpTool(ctx, { serverUrl: srv.url, tool, args: {}, accepts: args.accepts, approvalId }));
  };
  // a request in the 1.9.x shape: payX402 on the same resource URL with the hold and via mcp, without the pins binding
  const payOldShape = async (tool = 'weather') => {
    const pr = challengeFromResult(await client.callTool({ name: tool, arguments: {} })).paymentRequired;
    const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64');
    const fetchImpl = async (_u, init = {}) => (init.headers?.['PAYMENT-SIGNATURE'] ? new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }) : new Response('{}', { status: 402, headers: { 'PAYMENT-REQUIRED': b64({ ...pr, x402Version: 2 }), 'content-type': 'application/json' } }));
    return { pr, r: await payX402({ ...ctx, x402Hold: () => ['paid MCP price raised (1.9.x request shape)'], x402Via: 'mcp' }, { url: resourceUrlOf(srv.url, tool), protocol: 'x402', fetchImpl }) };
  };
  const host = new URL(srv.url).host;
  const pins = () => {
    const p = pinsForTest();
    const payTo = Object.entries(p.payTo ?? {}).filter(([k]) => k.endsWith(`|${host}`)).map(([, v]) => v.payTo);
    const price = Object.entries(p.price ?? {}).filter(([k]) => k.includes(`|${host}|weather|`)).map(([, v]) => v.amount);
    return { payTo, price };
  };
  return { srv, accepts, pay, payKeyed, payOldShape, pins };
}

/* ---------- A: the reported order ---------- */
console.log('— A: two approvals, retried in the other order');
{
  const state = { amount: '10000', payTo: A };
  const { accepts, pay, pins } = await scenario(state);
  const first = await pay();
  check('A1 first payment ($0.01 to A) is authorized by policy and pins A / 10000', first.status === 'authorized' && JSON.stringify(pins()) === JSON.stringify({ payTo: [A], price: ['10000'] }), JSON.stringify(pins()));
  state.amount = '20000';
  const stalePark = await pay();
  check('A2 a raised price parks', stalePark.status === 'pending_approval', why(stalePark));
  approve(stalePark.approval_id);
  const staleAccepts = await accepts();
  state.amount = '30000'; state.payTo = B;
  const newerPark = await pay();
  check('A3 newer terms ($0.03 to B) park', newerPark.status === 'pending_approval', why(newerPark));
  approve(newerPark.approval_id);
  const newer = await pay(newerPark.approval_id);
  check('A4 the newer approval pays and moves the pins to B / 30000', newer.status === 'authorized' && JSON.stringify(pins()) === JSON.stringify({ payTo: [B], price: ['30000'] }), `${newer.status} ${JSON.stringify(pins())}`);
  state.amount = '20000'; state.payTo = A;
  const control = await pay();
  check('A5 control: the older terms without an approval park as a pay-to switch', control.status === 'pending_approval' && /pay-to switch/.test(why(control)), why(control));
  const stale = await pay(stalePark.approval_id, staleAccepts);
  check('A6 the stale approval is not used: nothing signed', stale.status !== 'authorized' && !stale.result, `${stale.status}: ${why(stale).slice(0, 200)}`);
  check('A7 the pins stay at the owner\'s latest decision (B / 30000)', JSON.stringify(pins()) === JSON.stringify({ payTo: [B], price: ['30000'] }), JSON.stringify(pins()));
  const again = await pay();
  check('A8 the older terms still go to the owner afterwards', again.status === 'pending_approval' && /pay-to switch/.test(why(again)), `${again.status} ${again.approved_by ?? ''}`);
}

/* ---------- B: the stale approval's reasons cover today's ---------- */
console.log('— B: stale approval whose reasons are a subset of today\'s');
{
  const state = { amount: '10000', payTo: A };
  const { accepts, pay, pins } = await scenario(state);
  await pay(); // pins A / 10000
  state.amount = '20000'; state.payTo = B; // switch A -> B and raise: reasons [pay-to switch A->B, price raised]
  const x = await pay();
  check('B1 a switch to B with a raised price parks', x.status === 'pending_approval' && /pay-to switch/.test(why(x)) && /price raised/.test(why(x)), why(x));
  approve(x.approval_id);
  const xAccepts = await accepts();
  state.amount = '40000'; state.payTo = A; // only a raise at A
  const y = await pay();
  approve(y.approval_id);
  const yPaid = await pay(y.approval_id);
  check('B2 the newer approval pays and pins A / 40000', yPaid.status === 'authorized' && JSON.stringify(pins()) === JSON.stringify({ payTo: [A], price: ['40000'] }), `${yPaid.status} ${JSON.stringify(pins())}`);
  state.amount = '20000'; state.payTo = B; // the stale terms: today only "pay-to switch A -> B", which X was shown
  const stale = await pay(x.approval_id, xAccepts);
  check('B3 the stale approval is not used: nothing signed', stale.status !== 'authorized' && !stale.result, `${stale.status}: ${why(stale).slice(0, 200)}`);
  check('B4 the refusal says the pins changed since the approval was asked, and what to do', /pinned/.test(String(stale.note)) && /without approval_id/.test(String(stale.note)) && /Nothing was signed/.test(String(stale.note)), String(stale.note).slice(0, 300));
  check('B4b the note is neutral (the pay-to or price pins changed since it was asked; no claim that the owner approved what moved them, no older version), says the approval is settled and that the same or a new idempotency_key asks again', /the pay-to or price pins changed since this approval was asked/.test(String(stale.note)) && /settled it unused/.test(String(stale.note)) && /with the same or a new idempotency_key/.test(String(stale.note)) && stale.approval_voided === true && !/owner approved|approved by the owner/i.test(String(stale.note)) && !/older leeway-mcp version/.test(String(stale.note)), String(stale.note).slice(0, 300));
  check('B5 the pins stay at A / 40000', JSON.stringify(pins()) === JSON.stringify({ payTo: [A], price: ['40000'] }), JSON.stringify(pins()));
  const fresh = await pay();
  check('B6 the same terms without an approval park (a new request for the owner)', fresh.status === 'pending_approval' && /pay-to switch/.test(why(fresh)), why(fresh));
  approve(fresh.approval_id);
  const freshPaid = await pay(fresh.approval_id);
  check('B7 a fresh approval for those terms pays and moves the pins to B / 20000', freshPaid.status === 'authorized' && JSON.stringify(pins()) === JSON.stringify({ payTo: [B], price: ['20000'] }), `${freshPaid.status} ${JSON.stringify(pins())}`);
}

/* ---------- C: the normal flow ---------- */
console.log('— C: park, approve, retry');
{
  const state = { amount: '10000', payTo: A };
  const { pay, pins } = await scenario(state);
  await pay();
  state.payTo = B;
  const p = await pay();
  approve(p.approval_id);
  const ok = await pay(p.approval_id);
  check('C1 an approved pay-to switch pays and moves the pin to B', ok.status === 'authorized' && JSON.stringify(pins().payTo) === JSON.stringify([B]), `${ok.status} ${why(ok).slice(0, 200)} ${JSON.stringify(pins())}`);
  const twice = await pay(p.approval_id);
  check('C2 the same approval is single use', twice.status !== 'authorized', twice.status);
  const next = await pay();
  check('C3 B is paid by policy afterwards', next.status === 'authorized' && next.approved_by === 'policy', `${next.status} ${next.approved_by}`);
}

/* ---------- D: an unrelated policy payment between ask and retry ---------- */
console.log('— D: a policy payment of another tool between the ask and the retry');
{
  const state = { amount: '10000', payTo: A };
  const { pay, pins } = await scenario(state);
  await pay();
  await pay(undefined, undefined, 'cf_weather'); // pins cf_weather at A / 10000
  state.amount = '20000';
  const p = await pay();
  check('D1 a raised price for weather parks', p.status === 'pending_approval', why(p));
  approve(p.approval_id);
  state.amount = '10000';
  const other = await pay(undefined, undefined, 'cf_weather');
  check('D2 cf_weather at its pinned price is paid by policy (rewrites the pay-to pin, same address)', other.status === 'authorized', other.status);
  state.amount = '20000';
  const ok = await pay(p.approval_id);
  check('D3 the approval is still usable: the pins it was asked against did not change', ok.status === 'authorized' && JSON.stringify(pins()) === JSON.stringify({ payTo: [A], price: ['20000'] }), `${ok.status} ${why(ok).slice(0, 200)} ${JSON.stringify(pins())}`);
}

/* ---------- E: under an idempotency key ---------- */
console.log('— E: a stale approval under its idempotency key');
{
  const state = { amount: '10000', payTo: A };
  const { accepts, pay, payKeyed, pins } = await scenario(state);
  await pay(); // pins A / 10000
  state.amount = '20000';
  const acc1 = await accepts();
  const k1 = await payKeyed('e-k1', null, acc1);
  check('E1 a raised price parks under key e-k1', k1.status === 'pending_approval', why(k1));
  approve(k1.approval_id);
  state.amount = '30000'; state.payTo = B;
  const k2 = await payKeyed('e-k2');
  approve(k2.approval_id);
  const k2paid = await payKeyed('e-k2', k2.approval_id);
  check('E2 a newer approval pays under e-k2 and moves the pins to B / 30000', k2paid.status === 'authorized' && JSON.stringify(pins()) === JSON.stringify({ payTo: [B], price: ['30000'] }), `${k2paid.status} ${JSON.stringify(pins())}`);
  state.amount = '20000'; state.payTo = A;
  const stale = await payKeyed('e-k1', k1.approval_id, acc1);
  check('E3 the stale approval under e-k1 is refused, nothing signed, settled, and the note says the same or a new idempotency_key asks again', stale.status === 'blocked' && !stale.result && stale.approval_voided === true && /with the same or a new idempotency_key/.test(String(stale.note)), `${stale.status} ${String(stale.note).slice(0, 160)}`);
  const sameKey = await payKeyed('e-k1', null, acc1);
  check('E4 the same key without approval_id asks the owner again (a new approval id, not a replay of the settled request)', sameKey.status === 'pending_approval' && String(sameKey.approval_id).toUpperCase() !== String(k1.approval_id).toUpperCase() && !sameKey.idempotency && /pay-to switch/.test(why(sameKey)), `${sameKey.status} ${sameKey.approval_id} ${sameKey.idempotency?.state ?? ''}`);
  const fresh = await payKeyed('e-k3', null, acc1);
  check('E5 a new key gets a fresh request for the owner (a new approval id, today\'s reason: pay-to switch), not the stuck replay', fresh.status === 'pending_approval' && String(fresh.approval_id).toUpperCase() !== String(k1.approval_id).toUpperCase() && /pay-to switch/.test(why(fresh)) && !fresh.idempotency, `${fresh.status} ${fresh.approval_id} ${why(fresh).slice(0, 100)}`);
  approve(fresh.approval_id);
  const freshPaid = await payKeyed('e-k3', fresh.approval_id, acc1);
  check('E6 its approval pays under the new key and moves the pins to A / 20000', freshPaid.status === 'authorized' && JSON.stringify(pins()) === JSON.stringify({ payTo: [A], price: ['20000'] }), `${freshPaid.status} ${JSON.stringify(pins())}`);
}

/* ---------- F: an approval asked in the 1.9.x parameter shape ---------- */
console.log('— F: an approval from an older version (no pins bound)');
{
  const state = { amount: '10000', payTo: A };
  const { pay, payOldShape, pins } = await scenario(state);
  await pay(); // pins A / 10000
  state.amount = '20000';
  const { pr, r: old } = await payOldShape();
  check('F1 the 1.9.x-shaped request parks', old.status === 'pending_approval', `${old.status} ${why(old).slice(0, 100)}`);
  approve(old.approval_id);
  const used = await pay(old.approval_id, pr.accepts);
  check('F2 presented to x402_mcp_pay: refused, nothing signed, pins unchanged', used.status === 'blocked' && !used.result && /different parameters/.test(why(used)) && JSON.stringify(pins()) === JSON.stringify({ payTo: [A], price: ['10000'] }), `${used.status} ${JSON.stringify(pins())}`);
  check('F3 the note says the approval came from an older leeway-mcp version, not that the pins changed, and what to do', /asked under an older leeway-mcp version \(1\.9\.x or earlier\)/.test(String(used.note)) && !/pins \(or the terms\) changed/.test(String(used.note)) && /without approval_id and with a new idempotency_key/.test(String(used.note)) && /Nothing was signed/.test(String(used.note)) && !/owner approved/i.test(String(used.note)), String(used.note).slice(0, 300));
  check('F4 the internal marker does not reach the agent', !('x402BindOlder' in used), Object.keys(used).join(','));
  const fresh = await pay(undefined, pr.accepts);
  approve(fresh.approval_id);
  const ok = await pay(fresh.approval_id, pr.accepts);
  check('F5 the next call parks the current terms and its approval pays', fresh.status === 'pending_approval' && ok.status === 'authorized' && JSON.stringify(pins()) === JSON.stringify({ payTo: [A], price: ['20000'] }), `${fresh.status} ${ok.status} ${JSON.stringify(pins())}`);
}

for (const { srv, client } of opened) { await client.close().catch(() => {}); await srv.close?.().catch(() => {}); }
fs.rmSync(dir, { recursive: true, force: true });
console.log(failed ? `\n${failed} FAILED` : '\nall passed');
process.exit(failed ? 1 : 0);
