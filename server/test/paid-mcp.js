// Paid MCP tools preview (LEEWAY_PAID_MCP=preview, src/paidmcp.js, docs/design/paid-mcp-tools.md). Offline: a local
// paid MCP server (test/fixtures/paid-mcp-server.mjs, Streamable HTTP on 127.0.0.1, stub facilitator, Base Sepolia
// terms, nothing settled) and test/fixtures/chain-stub.mjs for the USDC reads; loopback HTTP is the only real traffic.
//
//   allow under the limit, park over it, deny a denylisted host; the same scheme / splits refusals as x402_pay
//   provenance: Leeway pays only what the server told Leeway AND the client saw
//   a raised price between calls is parked; a different price inside one call (same key) is refused
//   a pay-to switch is parked, a look-alike pay-to too (the existing look-alike rule)
//   idempotent retries pay once (same payload, same nonce, one ledger spend, one settlement)
//   the @x402/mcp hook and the generic client path (spec form and Cloudflare form)
//   preview off: no tool, no profile change, payMcpTool refuses, a config file cannot turn it on
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-paidmcp-'));
const agentKey = generatePrivateKey();
const AGENT = privateKeyToAccount(agentKey).address.toLowerCase();
Object.assign(process.env, {
  LEEWAY_CONFIG: 'none', LEEWAY_PAID_MCP: 'preview',
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'), LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_INTENTS: path.join(dir, 'intents.json'), LEEWAY_IDEMPOTENCY: path.join(dir, 'idem'), LEEWAY_PAID_MCP_PINS: path.join(dir, 'pins.json'),
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_OWNER_PUBKEY: '', LEEWAY_POLICY_FILE: '',
  LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '0.05',
  LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', LEEWAY_REQUIRE_APPROVAL: 'true',
  LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: 'localhost', LEEWAY_COUNTERPARTY_LIMITS: '', LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_APPROVAL_WEBHOOK: '',
  LEEWAY_AGENT_KEY: agentKey, LEEWAY_AGENT_KEY_FILE: path.join(dir, 'none.json'), LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_ACCOUNT: 'eoa',
  LEEWAY_AGENTS: '', LEEWAY_AGENTS_FILE: '', LEEWAY_AGENT_ID: '', LEEWAY_X402_INDEX: '', LEEWAY_SANCTIONS: 'off',
});
for (const k of Object.keys(process.env)) if (k.startsWith('LEEWAY_RADAR') || k.startsWith('LEEWAY_SESSION_') || k.startsWith('LEEWAY_GRANT_MAX') || k.startsWith('LEEWAY_PROFILE') || k === 'LEEWAY_TOOLS') delete process.env[k];

// the chain stub blocks every request it does not know; the local paid MCP server is on loopback, so loopback goes out
const realFetch = globalThis.fetch;
await import('./fixtures/chain-stub.mjs');
const stubFetch = globalThis.fetch;
globalThis.fetch = (input, init) => (/^http:\/\/(127\.0\.0\.1|localhost):/.test(typeof input === 'string' ? input : input?.url ?? String(input)) ? realFetch(input, init) : stubFetch(input, init));

const { startPaidMcpServer, requirement } = await import('./fixtures/paid-mcp-server.mjs');
const { payMcpTool, pinsForTest, challengeFromResult, serverUrlProblem } = await import('../src/paidmcp.js');
const { BATCH_REFUSAL } = await import('../src/execute.js');
const { contextFor, createServer } = await import('../src/tools.js');
const { decide } = await import('../src/approvals.js');
const { catalogue } = await import('../src/profiles.js');
const { mergeConfig } = await import('../src/configfile.js');
const { leewayPaymentHook, callPaidTool, LeewayPaymentError } = await import('../src/adapters/x402-mcp.js');

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const lines = () => { try { return fs.readFileSync(process.env.LEEWAY_LEDGER_LOG, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const spends = () => lines().filter((e) => typeof e.valueUsd === 'number' && e.valueUsd > 0 && !e.kind);
const why = (r) => [r.reason, ...(r.reasons ?? []), ...(r.policy?.reasons ?? [])].filter(Boolean).join(' | ');

const PAY_TO = '0x2222222222222222222222222222222222222222';
const state = { amount: '10000', payTo: PAY_TO };          // $0.01, under the $0.05 micro-allowance
const srv = await startPaidMcpServer(state);
const ctx = { ...contextFor(null), addressSecurity: async () => ({ cybercrime: '0', phishing_activities: '0', contract_address: '0' }) };
let keyN = 0;
const key = () => `t-${++keyN}`;

// what a client saw: the server's own answer to an unpaid call, through the MCP SDK
async function clientFor(url = srv.url) {
  const c = new Client({ name: 'test-agent', version: '1.0.0' });
  await c.connect(new StreamableHTTPClientTransport(new URL(url)));
  return c;
}
const agentClient = await clientFor();
async function seen(tool, args = {}) { return challengeFromResult(await agentClient.callTool({ name: tool, arguments: args })).paymentRequired; }
const pay = async (tool, args = {}, extra = {}) => payMcpTool(ctx, { serverUrl: extra.serverUrl ?? srv.url, tool, args, accepts: extra.accepts ?? (await seen(tool, args)).accepts, approvalId: extra.approvalId, maxUsd: extra.maxUsd });
// a paid retry with the payload Leeway returned
const paidCall = (tool, args, payment, client = agentClient) => client.callTool({ name: tool, arguments: args, _meta: { 'x402/payment': payment } });

/* ---------- input checks ---------- */
console.log('— input');
check('server_url: https or loopback http only', serverUrlProblem('http://tools.example.com/mcp') && !serverUrlProblem('https://tools.example.com/mcp') && !serverUrlProblem(srv.url));
check('server_url: no credentials, no fragment', serverUrlProblem('https://u:p@tools.example.com/mcp') && serverUrlProblem('https://tools.example.com/mcp#x'));
const noAccepts = await payMcpTool(ctx, { serverUrl: srv.url, tool: 'weather', args: {}, accepts: [] });
check('accepts are required (what the client saw)', noAccepts.status === 'blocked' && /accepts must list/.test(noAccepts.reason), noAccepts.reason);

/* ---------- allow under the limit ---------- */
console.log('— allow / park / deny');
const before = srv.settlements.length;
const a1 = await pay('weather', { city: 'Paris' });
check('under the micro-allowance: authorized by policy', a1.status === 'authorized' && a1.approved_by === 'policy' && a1.charged_usd === 0.01, `${a1.status} ${why(a1)}`);
check('the payload is an x402 v2 PaymentPayload for the server\'s own requirement', a1.result?.x402Version === 2 && a1.result.accepted?.payTo === PAY_TO && a1.result.accepted.amount === '10000' && a1.result.payload?.authorization?.to?.toLowerCase() === PAY_TO && a1.result.payload.authorization.from.toLowerCase() === AGENT);
check('payment_token is the base64 form of the payload', JSON.stringify(JSON.parse(Buffer.from(a1.payment_token ?? '', 'base64').toString())) === JSON.stringify(a1.result));
const r1 = await paidCall('weather', { city: 'Paris' }, a1.result);
check('the paid server accepts it (stub facilitator verified the signature) and runs the tool', !r1.isError && /sunny/.test(r1.content[0].text) && r1._meta?.['x402/payment-response']?.success === true && srv.settlements.length === before + 1, JSON.stringify(r1.content));
const s1 = spends().at(-1);
check('the ledger records the spend: counterparty is the server host, pay-to the server\'s pay-to', s1?.valueUsd === 0.01 && s1.counterparty === '127.0.0.1' && s1.payTo === PAY_TO && typeof s1.urlKey === 'string', JSON.stringify(s1));
check('the pins hold the server\'s pay-to and the tool\'s price', Object.values(pinsForTest().payTo).some((p) => p.payTo === PAY_TO) && Object.values(pinsForTest().price).some((p) => p.amount === '10000'));

/* ---------- park over the limit, then the owner approves ---------- */
state.amount = '200000';                                 // $0.20 > $0.05 micro-allowance
const askedPrice = (await seen('weather')).accepts;
const p1 = await payMcpTool(ctx, { serverUrl: srv.url, tool: 'weather', args: {}, accepts: askedPrice });
check('over the micro-allowance: parked for the owner, nothing signed', p1.status === 'pending_approval' && /^[0-9A-F]{16}$/.test(p1.approval_id ?? '') && !p1.result, `${p1.status} ${why(p1)}`);
check('a raised price is part of the reason (pinned at $0.01)', (p1.reasons ?? []).some((r) => /price raised/.test(r)), why(p1));
decide(p1.approval_id, 'approve', 'test-owner');
const p2 = await payMcpTool(ctx, { serverUrl: srv.url, tool: 'weather', args: {}, accepts: askedPrice, approvalId: p1.approval_id });
check('the approved retry is authorized once (approved_by the approval)', p2.status === 'authorized' && p2.approved_by === p1.approval_id && p2.charged_usd === 0.2, `${p2.status} ${why(p2)}`);
check('the approved price updates the pin', Object.values(pinsForTest().price).some((p) => p.amount === '200000'));
const p3 = await payMcpTool(ctx, { serverUrl: srv.url, tool: 'weather', args: {}, accepts: askedPrice, approvalId: p1.approval_id });
check('the approval is single use', p3.status === 'blocked' || p3.status === 'pending_approval', `${p3.status} ${why(p3)}`);

/* ---------- deny a denylisted host ---------- */
state.amount = '10000';
const localhostUrl = srv.url.replace('127.0.0.1', 'localhost');
const dn = await pay('weather', {}, { serverUrl: localhostUrl });
check('a denylisted server host is denied (policy denied), nothing signed', dn.status === 'blocked' && dn.reason === 'policy denied' && !dn.result, `${dn.status} ${why(dn)}`);
check('the deny is recorded (policy_denied, counterparty localhost)', lines().some((e) => e.kind === 'policy_denied' && e.counterparty === 'localhost'));

/* ---------- the same refusals as x402_pay ---------- */
console.log('— x402 refusals');
const bt = await pay('batch');
check('scheme batch-settlement: refused with the x402_pay reason', bt.status === 'blocked' && bt.reason.includes(BATCH_REFUSAL.slice(0, 60)), bt.reason?.slice(0, 120));
const sp = await pay('split');
check('exact with extra.splits: refused', sp.status === 'blocked' && /extra\.splits/.test(sp.reason), sp.reason?.slice(0, 120));
const over = await pay('weather', {}, { maxUsd: 0.001 });
check('max_usd is honoured', over.status === 'blocked' && /above max_usd/.test(over.reason), over.reason);

/* ---------- provenance ---------- */
console.log('— provenance');
const realAccepts = (await seen('weather')).accepts;
const cheaper = await payMcpTool(ctx, { serverUrl: srv.url, tool: 'weather', args: {}, accepts: [{ ...realAccepts[0], amount: '1' }] });
check('the client claims another price than the server tells Leeway: refused', cheaper.status === 'blocked' && /not the ones the client saw/.test(cheaper.reason), cheaper.reason?.slice(0, 120));
const otherPayTo = await payMcpTool(ctx, { serverUrl: srv.url, tool: 'weather', args: {}, accepts: [{ ...realAccepts[0], payTo: '0x9999999999999999999999999999999999999999' }] });
check('the client names another pay-to than the server tells Leeway: refused', otherPayTo.status === 'blocked' && /not the ones the client saw/.test(otherPayTo.reason));
const free = await payMcpTool(ctx, { serverUrl: srv.url, tool: 'free_echo', args: { text: 'hi' }, accepts: realAccepts });
check('a tool that does not ask Leeway for payment: status free, nothing signed', free.status === 'free' && !free.result);

/* ---------- price change between calls ---------- */
console.log('— price change and pay-to switch');
state.amount = '200000';
const base1 = await pay('weather');                     // at the approved pin ($0.20): not raised, but over the micro-allowance
check('at the pinned price, over the allowance: parked for the limit only', base1.status === 'pending_approval' && !(base1.reasons ?? []).some((r) => /price raised/.test(r)), why(base1));
state.amount = '30000';                                  // pin is now $0.20; $0.03 is lower: allowed
const lower = await pay('weather');
check('a lower price than the pin: allowed by policy', lower.status === 'authorized' && lower.approved_by === 'policy', `${lower.status} ${why(lower)}`);
state.amount = '40000';                                  // $0.04 > pin $0.03 (the pin follows the last paid price), still under $0.05
const raised = await pay('weather');
check('a raised price mid-session is parked even under the micro-allowance', raised.status === 'pending_approval' && (raised.reasons ?? []).some((r) => /price raised: tool weather/.test(r)), `${raised.status} ${why(raised)}`);

/* ---------- pay-to switch ---------- */
state.amount = '10000';
state.payTo = '0x7777777777777777777777777777777777777777';
const sw = await pay('weather');
check('a pay-to switch is parked (under the micro-allowance, no grant or session covers it)', sw.status === 'pending_approval' && (sw.reasons ?? []).some((r) => /pay-to switch/.test(r)), `${sw.status} ${why(sw)}`);
const pinsBefore = JSON.stringify(pinsForTest().payTo);
check('a parked switch does not move the pin', pinsBefore.includes(PAY_TO) && !pinsBefore.includes('0x7777'));
state.payTo = '0x2222000000000000000000000000000000002222'; // same first and last 4 hex as the pay-to paid before
const la = await pay('weather');
check('a look-alike of the pay-to paid before: parked by the look-alike rule as well', la.status === 'pending_approval' && (la.reasons ?? []).some((r) => /looks like a counterparty known/.test(r)) && (la.reasons ?? []).some((r) => /pay-to switch/.test(r)), why(la));
state.payTo = PAY_TO;

/* ---------- idempotent retries ---------- */
console.log('— idempotency');
const leewayServer = createServer();
const [ct, st] = InMemoryTransport.createLinkedPair();
await leewayServer.connect(st);
const leewayMcp = new Client({ name: 'adapter', version: '1.0.0' });
await leewayMcp.connect(ct);
// the leeway server's own ctx has no addressSecurity stub: the chain stub answers GoPlus as clean
const leeway = { callTool: (name, args, opts = {}) => leewayMcp.callTool({ name, arguments: args }, undefined, { timeout: opts.timeoutMs ?? 120000 }) };
const toolNames = (await leewayMcp.listTools()).tools.map((t) => t.name);
check('preview on: x402_mcp_pay is listed', toolNames.includes('x402_mcp_pay'));
const ans = (r) => JSON.parse(r.content[0].text);
const acc = (await seen('weather', { city: 'Oslo' })).accepts;
const K = key();
const spendsBefore = spends().length, settledBefore = srv.settlements.length;
const i1 = ans(await leeway.callTool('x402_mcp_pay', { server_url: srv.url, tool: 'weather', arguments: { city: 'Oslo' }, accepts: acc, idempotency_key: K }));
const i2 = ans(await leeway.callTool('x402_mcp_pay', { server_url: srv.url, tool: 'weather', arguments: { city: 'Oslo' }, accepts: acc, idempotency_key: K }));
check('first call with a key: authorized', i1.status === 'authorized', `${i1.status} ${why(i1)}`);
check('a retry with the same key returns the same payment (same nonce), marked replayed', i2.status === 'authorized' && i2.result?.payload?.authorization?.nonce === i1.result?.payload?.authorization?.nonce && /Replayed/.test(i2.note ?? ''), `${i2.status} ${i2.note}`);
check('one spend in the ledger for the two calls', spends().length === spendsBefore + 1, `${spends().length - spendsBefore}`);
await paidCall('weather', { city: 'Oslo' }, i1.result);
const again = await paidCall('weather', { city: 'Oslo' }, i2.result);
check('the replayed payment cannot be settled twice: one settlement, the second paid call is refused by the server', srv.settlements.length === settledBefore + 1 && again.isError === true && /nonce_already_used/.test(again.content[0].text), JSON.stringify(again.content).slice(0, 120));
state.amount = '20000';
const acc2 = (await seen('weather', { city: 'Oslo' })).accepts;
const i3 = ans(await leeway.callTool('x402_mcp_pay', { server_url: srv.url, tool: 'weather', arguments: { city: 'Oslo' }, accepts: acc2, idempotency_key: K }));
check('the same key with another price (a server asking again inside one call): refused, nothing signed', i3.status === 'blocked' && !i3.result && /idempotency|key/i.test(i3.reason ?? ''), `${i3.status} ${i3.reason}`);
state.amount = '10000';

/* ---------- the @x402/mcp hook and the generic client path ---------- */
console.log('— adapter');
const hook = leewayPaymentHook({ leeway, serverUrl: srv.url });
const hpr = await seen('weather', { city: 'Rome' });
const hr = await hook({ toolName: 'weather', arguments: { city: 'Rome' }, paymentRequired: hpr });
check('the hook returns { payment } for @x402/mcp', hr?.payment?.x402Version === 2 && hr.payment.accepted.payTo === PAY_TO);
state.amount = '200000';
let parkedErr = null;
try { await hook({ toolName: 'weather', arguments: {}, paymentRequired: await seen('weather') }); } catch (e) { parkedErr = e; }
check('the hook never returns nothing: a parked payment throws LeewayPaymentError with the approval id', parkedErr instanceof LeewayPaymentError && parkedErr.status === 'pending_approval' && /^[0-9A-F]{16}$/.test(parkedErr.approvalId ?? ''), parkedErr?.message);
state.amount = '10000';
const g1 = await callPaidTool(agentClient, { leeway, serverUrl: srv.url, name: 'weather', args: { city: 'Lima' } });
check('callPaidTool (spec form): paid through Leeway, tool output returned with the settlement', g1.paymentMade && /Lima/.test(g1.result.content[0].text) && g1.paymentResponse?.success === true);
const g2 = await callPaidTool(agentClient, { leeway, serverUrl: srv.url, name: 'cf_weather', args: { city: 'Kyiv' } });
check('callPaidTool (Cloudflare form: _meta x402/error, base64 payment): paid', g2.paymentMade && /cloudy/.test(g2.result.content[0].text), JSON.stringify(g2.result?.content).slice(0, 100));
const g3 = await callPaidTool(agentClient, { leeway, serverUrl: srv.url, name: 'free_echo', args: { text: 'x' } });
check('callPaidTool on a free tool: no payment', g3.paymentMade === false && g3.result.content[0].text === 'x');
// a server that asks again inside one call at a higher price: the second payment under the same key is refused
const settled = srv.settlements.length, sp0 = spends().length;
state.corrective = { amount: '30000' };
let corr = null;
try { await callPaidTool(agentClient, { leeway, serverUrl: srv.url, name: 'weather', args: { city: 'Bern' } }); } catch (e) { corr = e; }
check('price change mid-call (corrective challenge at $0.03 under the same key): refused, paid once', corr instanceof LeewayPaymentError && corr.status === 'blocked' && spends().length === sp0 + 1 && srv.settlements.length === settled, `${corr?.status} ${corr?.outcome?.reason?.slice(0, 100)} spends+${spends().length - sp0}`);
state.corrective = { payTo: '0x8888888888888888888888888888888888888888' };
let corr2 = null;
try { await callPaidTool(agentClient, { leeway, serverUrl: srv.url, name: 'weather', args: { city: 'Riga' } }); } catch (e) { corr2 = e; }
check('pay-to switch mid-call (corrective challenge under the same key): refused', corr2 instanceof LeewayPaymentError && corr2.status === 'blocked', `${corr2?.status} ${corr2?.outcome?.reason?.slice(0, 100)}`);
state.corrective = null;
await leewayMcp.close(); await leewayServer.close();

/* ---------- preview off ---------- */
console.log('— preview off');
process.env.LEEWAY_PAID_MCP = 'off';
const off = await payMcpTool(ctx, { serverUrl: srv.url, tool: 'weather', args: {}, accepts: realAccepts });
check('payMcpTool refuses with the flag off, before any request', off.status === 'blocked' && /LEEWAY_PAID_MCP is off/.test(off.reason));
const offServer = createServer();
const [c2, s2] = InMemoryTransport.createLinkedPair();
await offServer.connect(s2);
const offClient = new Client({ name: 'off', version: '1.0.0' });
await offClient.connect(c2);
const offTools = (await offClient.listTools()).tools.map((t) => t.name);
check('flag off: x402_mcp_pay is not registered; x402_pay still is', !offTools.includes('x402_mcp_pay') && offTools.includes('x402_pay'), `${offTools.length} tools`);
await offClient.close(); await offServer.close();
const catOff = catalogue({}), catOn = catalogue({ LEEWAY_PAID_MCP: 'preview' });
check('flag off: the catalogue and profiles are unchanged (36 tools)', catOff.all.length === 36 && !catOff.all.includes('x402_mcp_pay') && Object.values(catOff.profiles).every((p) => !p.includes('x402_mcp_pay')));
check('flag on: x402_mcp_pay in payments and full, never readonly', catOn.profiles.payments.includes('x402_mcp_pay') && catOn.profiles.full.includes('x402_mcp_pay') && !catOn.profiles.readonly.includes('x402_mcp_pay'));
delete process.env.LEEWAY_PAID_MCP;
check('flag unset: off', (await payMcpTool(ctx, { serverUrl: srv.url, tool: 'weather', args: {}, accepts: realAccepts })).status === 'blocked');
{
  const on = {}, offEnv = { LEEWAY_PAID_MCP: 'preview' };
  mergeConfig(on, { LEEWAY_PAID_MCP: 'preview' }, { trusted: true });
  mergeConfig(offEnv, { LEEWAY_PAID_MCP: 'off' }, { trusted: true });
  check('a config file (even trusted) cannot turn the preview on; it can turn it off', on.LEEWAY_PAID_MCP === undefined && offEnv.LEEWAY_PAID_MCP === 'off', JSON.stringify([on.LEEWAY_PAID_MCP ?? null, offEnv.LEEWAY_PAID_MCP]));
}

await agentClient.close();
await srv.close();
if (failed) { console.log(`\n${failed} paid MCP check(s) failed`); process.exit(1); }
console.log('\nall paid MCP checks passed');
process.exit(0);
