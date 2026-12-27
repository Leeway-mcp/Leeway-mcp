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
//   red team AJ regressions: price pins on what is signed (AJ-1), per-server lock (AJ-2), host:port pins (AJ-3),
//   x402_mcp_refused (AJ-4), the bare hook's per-call key (AJ-5), signing tool lists (AJ-6), local opt-in and status-only
//   errors (AJ-7), size caps (AJ-8), the probe deadline (AJ-9), a corrupt pins file (I-2)
process.env.LEEWAY_X402_ALLOW_LOOPBACK = 'on'; // the mock x402 / MPP merchants are on 127.0.0.1 (since 1.4.0 merchants are public https only without it); child processes inherit it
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
  LEEWAY_CONFIG: 'none', LEEWAY_PAID_MCP: 'preview', LEEWAY_PAID_MCP_LOCAL: 'on', // the test servers are on loopback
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
const { payMcpTool, pinsForTest, challengeFromResult, serverUrlProblem, pinReasons } = await import('../src/paidmcp.js');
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
check('server_url: https, or loopback http with LEEWAY_PAID_MCP_LOCAL=on', serverUrlProblem('http://tools.example.com/mcp') && !serverUrlProblem('https://tools.example.com/mcp') && !serverUrlProblem(srv.url));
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
check('the refusal quotes the server\'s fields as data (cleaned, JSON-quoted)', /\("exact"\/"[^"]+" "\d+" to "0x[0-9a-fA-F]+"/.test(cheaper.reason), cheaper.reason?.slice(0, 200));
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
// the signed payload is kept at rest only while the server can settle it (valid_until + HEADER_GRACE_MS)
const { sweepHeadersForTest } = await import('../src/idempotency.js');
sweepHeadersForTest(Date.now() + 10 * 60_000);
const i4 = ans(await leeway.callTool('x402_mcp_pay', { server_url: srv.url, tool: 'weather', arguments: { city: 'Oslo' }, accepts: acc, idempotency_key: K }));
check('after its validity the signed payload is gone from the idempotency record: the same key answers "authorized, header expired" without it, nothing signed again', i4.status === 'authorized' && i4.header_expired === true && !i4.result && !i4.payment_token && spends().length === spendsBefore + 1, JSON.stringify(i4).slice(0, 200));
const stored = fs.readdirSync(process.env.LEEWAY_IDEMPOTENCY).filter((f) => /\.json(\.bak)?$/.test(f) && !f.startsWith('.')).map((f) => fs.readFileSync(path.join(process.env.LEEWAY_IDEMPOTENCY, f), 'utf8'));
check('...and from every record file and its .bak (no nonce of that payment at rest)', !stored.some((t) => t.includes(i1.result?.payload?.authorization?.nonce ?? 'none')), String(stored.length));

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
/* ---------- red team AJ regressions ---------- */
console.log('— red team AJ');
const http = (await import('node:http')).default;
const { probeTool, MAX_CHALLENGE_CHARS } = await import('../src/paidmcp.js');
const { SIGNING_TOOLS } = await import('../src/adapters/index.js');
const { CARD_TOOLS } = await import('../src/card.js');
const accOf = async (url, tool, args = {}) => { const c = await clientFor(url); try { return challengeFromResult(await c.callTool({ name: tool, arguments: args })).paymentRequired.accepts; } finally { await c.close(); } };
const payAt = async (server, tool = 'weather', args = {}, extra = {}) => payMcpTool(ctx, { serverUrl: extra.serverUrl ?? server.url, tool, args, accepts: extra.accepts ?? await accOf(server.url, tool, args), approvalId: extra.approvalId, probe: extra.probe });
const raisedHeld = (r) => r.status === 'pending_approval' && (r.reasons ?? []).some((x) => /price raised/.test(x));

// AJ-1: the price pin is on what payX402 signs (atomic amount, Leeway chain, asset), whatever the spelling or scheme
const s1st = { amount: '10000', payTo: PAY_TO };
const aj1 = await startPaidMcpServer(s1st);
const j0 = await payAt(aj1);
check('AJ-1 baseline: $0.01 paid by policy and pinned as atomic "10000"', j0.status === 'authorized' && Object.entries(pinsForTest().price).some(([k, v]) => k.includes(`:${aj1.port}|weather|base-sepolia|`) && v.amount === '10000'), `${j0.status} ${JSON.stringify(pinsForTest().price).slice(0, 200)}`);
s1st.shape = (r) => ({ ...r, network: 'base-sepolia', amount: '40000' });
check('AJ-1a: the legacy network name for the same chain does not escape the pin (raise held)', raisedHeld(await payAt(aj1)));
s1st.shape = (r) => { const { amount: _a, ...o } = r; return { ...o, maxAmountRequired: '45000' }; };
const j1b = await payAt(aj1);
check('AJ-1b: maxAmountRequired instead of amount: raise held', raisedHeld(j1b), why(j1b));
s1st.shape = (r) => ({ ...r, amount: '0'.repeat(41) + '45000' });
// since the USDG review P4-3 a zero-padded amount is refused before the hold is asked (non-canonical): stricter than held
const j1c = await payAt(aj1);
check('AJ-1c: an amount zero-padded past 40 digits: refused before signing (leading zeros), never paid', j1c.status === 'blocked' && /has leading zeros/.test(j1c.reason ?? ''), `${j1c.status} ${why(j1c)}`);
process.env.STUB_ALLOWANCE = '1000000000';
s1st.shape = (r) => ({ ...r, scheme: 'upto', amount: '45000', extra: { ...r.extra, facilitatorAddress: '0x4444444444444444444444444444444444444444' } });
const j1d = await payAt(aj1);
check('AJ-1d: exact pinned at $0.01, then upto with a $0.045 maximum: raise held (the maximum is compared with the exact pin)', raisedHeld(j1d), `${j1d.status} ${why(j1d)}`);
delete process.env.STUB_ALLOWANCE;
check('AJ-1: no pin ever stores a non-numeric amount', Object.values(pinsForTest().price).every((p) => /^\d+$/.test(p.amount)), JSON.stringify(pinsForTest().price).slice(0, 200));
s1st.shape = null;
const pinsPath = process.env.LEEWAY_PAID_MCP_PINS;
const keepPins = fs.readFileSync(pinsPath, 'utf8');
const bad = JSON.parse(keepPins);
for (const k of Object.keys(bad.price)) if (k.includes(`:${aj1.port}|`)) bad.price[k].amount = 'undefined';
fs.writeFileSync(pinsPath, JSON.stringify(bad));
const j1e = await payAt(aj1);
check('AJ-1e: an unreadable pinned price holds for the owner (never throws, never passes)', j1e.status === 'pending_approval' && (j1e.reasons ?? []).some((x) => /pinned price unreadable/.test(x)), `${j1e.status} ${why(j1e)}`);
// I-2: a corrupt pins file fails closed and is never silently reset
fs.writeFileSync(pinsPath, '{not json');
const j1f = await payAt(aj1);
check('I-2: a corrupt pins file holds every paid MCP payment for the owner', j1f.status === 'pending_approval' && (j1f.reasons ?? []).some((x) => /pins unreadable/.test(x)), why(j1f));
check('I-2: ...and is left as it is (not reset by a later payment)', fs.readFileSync(pinsPath, 'utf8') === '{not json');
// red team AM info 6: a missing pins file while the ledger has paid MCP spends is corrupt (deleting it resets nothing)
check('AM info 6: paid MCP spends are marked in the ledger (via "mcp"), plain x402 fields unchanged', spends().filter((e) => e.via === 'mcp').length > 0 && spends().filter((e) => e.via === 'mcp').every((e) => e.tool === 'x402'), JSON.stringify(spends().at(-1)));
fs.unlinkSync(pinsPath);
const j1g = await payAt(aj1);
check('AM info 6: a deleted pins file (the ledger has paid MCP spends) holds every paid MCP payment for the owner', j1g.status === 'pending_approval' && (j1g.reasons ?? []).some((x) => /pins missing/.test(x)), `${j1g.status} ${why(j1g)}`);
check('AM info 6: ...and is not recreated by a later payment', !fs.existsSync(pinsPath));
fs.writeFileSync(pinsPath, keepPins);

// AJ-2: parallel first payments to one server: one pins, the others see the pin
const PAYTOS = ['0x1111111111111111111111111111111111111111', '0x3333333333333333333333333333333333333333', '0x6666666666666666666666666666666666666666', '0x9999999999999999999999999999999999999999'];
const s2st = { amount: '10000', payTo: PAYTOS[0] };
s2st.shape = (r, a) => ({ ...r, payTo: PAYTOS[a.v ?? 0], amount: String(10000 * ((a.v ?? 0) + 1)) });
const aj2 = await startPaidMcpServer(s2st);
const par = await Promise.all([0, 1, 2, 3].map((v) => payMcpTool(ctx, { serverUrl: aj2.url, tool: 'priced', args: { v }, accepts: [s2st.shape(requirement(s2st), { v })] })));
check('AJ-2: 4 parallel first payments to one server with 4 pay-tos: exactly one paid, three held as a pay-to switch', par.filter((r) => r.status === 'authorized').length === 1 && par.filter((r) => r.status === 'pending_approval' && (r.reasons ?? []).some((x) => /pay-to switch/.test(x))).length === 3, par.map((r) => `${r.status}:${r.pay_to ?? ''}`).join(' '));

// AJ-3: pins are per host:port, whatever the path spelling
const s3st = { amount: '10000', payTo: PAY_TO };
const aj3 = await startPaidMcpServer(s3st);
const j3 = await payAt(aj3);
s3st.payTo = '0x5555555555555555555555555555555555555555';
const variants = [aj3.url + '/', aj3.url.replace('/mcp', '/MCP'), aj3.url.replace('/mcp', '//mcp'), aj3.url.replace('/mcp', '/%6Dcp'), aj3.url + '?x=1'];
const v3 = await Promise.all(variants.map((u) => payAt(aj3, 'weather', {}, { serverUrl: u })));
check('AJ-3: another spelling of the path (slash, case, //, %-encoding, query) keeps the pins: the switch is held', j3.status === 'authorized' && v3.every((r) => r.status === 'pending_approval' && (r.reasons ?? []).some((x) => /pay-to switch/.test(x))), v3.map((r) => r.status).join(' '));

// AJ-4: server-caused refusals have their own kind (never policy_denied), with the tool kept
const deniedBefore = lines().filter((e) => e.kind === 'policy_denied').length;
const mm = await payMcpTool(ctx, { serverUrl: aj3.url, tool: 'weather', args: {}, accepts: [{ ...requirement(s3st), amount: '1' }] });
const ref = lines().filter((e) => e.kind === 'x402_mcp_refused').at(-1);
check('AJ-4: an options mismatch is recorded as x402_mcp_refused (tool x402_mcp, the MCP tool kept), not policy_denied', mm.status === 'blocked' && ref?.tool === 'x402_mcp' && ref.mcpTool === 'weather' && lines().filter((e) => e.kind === 'policy_denied').length === deniedBefore, JSON.stringify(ref));
const radar = await import('../src/radar.js');
const { cfg: rcfg } = radar.loadRadarConfig({ LEEWAY_RADAR: 'on' });
for (let i = 0; i < 6; i++) await payMcpTool(ctx, { serverUrl: aj3.url, tool: 'weather', args: {}, accepts: [{ ...requirement(s3st), amount: String(2 + i) }] });
const rres = await radar.check({ cfg: rcfg, send: async () => [] });
check('AJ-4: repeated server-caused refusals raise no denial_burst', !rres.alerts.some((a) => a.rule === 'denial_burst'), rres.alerts.map((a) => a.rule).join(','));

// red team AM-2: under LEEWAY_UNATTENDED=deny a hold only the pins raise (the server raised its price) is refused as the
// server's own doing (x402_mcp_refused), never policy_denied; a payment the policy itself would park stays policy_denied
{
  const s9 = { amount: '10000', payTo: PAY_TO };
  const am2 = await startPaidMcpServer(s9);
  const p0 = await payAt(am2);
  process.env.LEEWAY_UNATTENDED = 'deny';
  try {
    const kinds0 = lines().length;
    const rs = [];
    for (let i = 0; i < 6; i++) { s9.amount = String(10000 + (i + 1) * 1000); rs.push(await payAt(am2)); }
    const after = lines().slice(kinds0).map((e) => e.kind ?? 'spend');
    check('AM-2: six raised prices under unattended mode are refused (blocked, unattended, the price raise named), nothing signed', p0.status === 'authorized' && rs.every((r) => r.status === 'blocked' && r.unattended === true && /unattended/i.test(r.reason) && /price raised/.test(r.reason) && !r.result), rs.map((r) => `${r.status}:${String(r.reason).slice(0, 80)}`).join(' | '));
    check('AM-2: ...recorded as x402_mcp_refused (6), policy_denied 0', after.filter((k) => k === 'policy_denied').length === 0 && after.filter((k) => k === 'x402_mcp_refused').length === 6, JSON.stringify(after));
    s9.amount = '200000'; // $0.20: over the micro-allowance, the policy itself parks it (and the price is raised)
    const k1 = lines().length;
    const over = await payAt(am2);
    check('AM-2: a payment the policy itself would park is still a policy deny under unattended mode', over.status === 'blocked' && over.unattended === true && lines().slice(k1).some((e) => e.kind === 'policy_denied') && !lines().slice(k1).some((e) => e.kind === 'x402_mcp_refused'), `${over.status} ${JSON.stringify(lines().slice(k1).map((e) => e.kind))}`);
  } finally { delete process.env.LEEWAY_UNATTENDED; }
  await am2.close?.();
}

// AJ-5: the bare hook keys a call by its arguments object (the corrective retry of one callTool reuses it)
const s5st = { amount: '10000', payTo: PAY_TO };
const aj5 = await startPaidMcpServer(s5st);
const bare = leewayPaymentHook({ leeway, serverUrl: aj5.url });
const argsObj = { city: 'Turin' };
const pr5 = { x402Version: 2, accepts: await accOf(aj5.url, 'weather', argsObj) };
const h1 = await bare({ toolName: 'weather', arguments: argsObj, paymentRequired: pr5 });
const h2 = await bare({ toolName: 'weather', arguments: argsObj, paymentRequired: pr5 });
check('AJ-5: the bare hook called twice for one call (same arguments object): the same payment (same nonce)', h1.payment.payload.authorization.nonce === h2.payment.payload.authorization.nonce);
s5st.amount = '20000';
let h3err = null;
try { await bare({ toolName: 'weather', arguments: argsObj, paymentRequired: { x402Version: 2, accepts: await accOf(aj5.url, 'weather', argsObj) } }); } catch (e) { h3err = e; }
check('AJ-5: ...and a corrective retry at another price under that call is refused', h3err instanceof LeewayPaymentError && h3err.status === 'blocked', h3err?.outcome?.reason?.slice(0, 100));

// AJ-6: a lost answer of x402_mcp_pay is never "nothing was sent"
check('AJ-6: x402_mcp_pay is a signing tool for the guards (JS; Python parity in test/python-guard.js) and a card tool', SIGNING_TOOLS.includes('x402_mcp_pay') && CARD_TOOLS.includes('x402_mcp_pay'));

// AJ-7: this machine and private networks only with LEEWAY_PAID_MCP_LOCAL=on; the server's error text never echoed
const off7 = {}, on7 = { LEEWAY_PAID_MCP_LOCAL: 'on' };
const privates = ['http://127.0.0.1:9200/mcp', 'http://localhost:6443/api', 'https://10.0.0.5/mcp', 'https://169.254.10.1/mcp', 'https://[fd00::1]/mcp', 'https://192.168.1.1:8443/mcp', 'https://127.0.0.1:2375/x', 'https://172.16.0.1/mcp', 'https://[::ffff:7f00:1]/mcp'];
check('AJ-7: loopback http and private / link-local / ULA literals are refused by default', privates.every((u) => serverUrlProblem(u, off7)), privates.filter((u) => !serverUrlProblem(u, off7)).join(','));
check('AJ-7: ...allowed with LEEWAY_PAID_MCP_LOCAL=on; a public https host needs no opt-in', privates.every((u) => !serverUrlProblem(u, on7)) && !serverUrlProblem('https://tools.example.com/mcp', off7));
// cloud metadata endpoints are link-local / private too, but LEEWAY_PAID_MCP_LOCAL never opens them (red team re-test N2)
const metadataUrls = ['https://169.254.169.254/mcp', 'https://169.254.170.2/mcp', 'https://100.100.100.200/mcp', 'https://[fd00:ec2::254]/mcp', 'https://[::ffff:a9fe:a9fe]/mcp'];
check('AJ-7 / N2: cloud metadata addresses are refused with LEEWAY_PAID_MCP_LOCAL off and on', metadataUrls.every((u) => serverUrlProblem(u, off7) && serverUrlProblem(u, on7)), metadataUrls.filter((u) => !serverUrlProblem(u, on7)).join(','));
const leak = http.createServer(async (req, res) => { for await (const _ of req) { /* drain */ } res.writeHead(500, { 'content-type': 'text/plain' }).end('INTERNAL-ADMIN token=sk_live_secret'); });
await new Promise((r) => leak.listen(0, '127.0.0.1', r));
const j7 = await payMcpTool(ctx, { serverUrl: `http://127.0.0.1:${leak.address().port}/admin`, tool: 'x', args: {}, accepts: [requirement(s3st)] });
check('AJ-7: a failing server is reported by status only, its body never reaches the caller', j7.status === 'blocked' && /HTTP 500/.test(j7.reason) && !/sk_live|INTERNAL/.test(j7.reason), j7.reason);
leak.close();

// AJ-8: the probe's answers are size-capped; so is the challenge
const big = http.createServer(async (req, res) => {
  for await (const _ of req) { /* drain */ }
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.write('event: message\ndata: ');
  const chunk = 'A'.repeat(1 << 16);
  let sent = 0;
  const pump = () => { while (sent < 64) { sent++; if (!res.write(chunk)) { res.once('drain', pump); return; } } res.end(); };
  pump();
});
await new Promise((r) => big.listen(0, '127.0.0.1', r));
const t8 = Date.now();
const j8 = await payMcpTool(ctx, { serverUrl: `http://127.0.0.1:${big.address().port}/mcp`, tool: 'x', args: {}, accepts: [requirement(s3st)] });
check('AJ-8: a 4 MiB answer to the probe is cut at 1 MiB and refused', j8.status === 'blocked' && /larger than 1048576 bytes/.test(j8.reason) && Date.now() - t8 < 15000, `${j8.reason} ${Date.now() - t8} ms`);
big.close();
s3st.payTo = PAY_TO;
s3st.shape = (r) => ({ ...r, extra: { ...r.extra, pad: 'x'.repeat(MAX_CHALLENGE_CHARS) } });
const j8b = await payAt(aj3);
check('AJ-8: a challenge over 64 KiB is refused (x402_mcp_refused)', j8b.status === 'blocked' && /more than 65536 characters/.test(j8b.reason) && lines().at(-1)?.kind === 'x402_mcp_refused', j8b.reason?.slice(0, 100));
s3st.shape = null;

// AJ-9: one deadline for the whole probe (a server that never answers notifications/initialized)
const tarpit = http.createServer(async (req, res) => {
  let body = ''; for await (const c of req) body += c;
  const m = JSON.parse(body || 'null');
  if (m?.method === 'initialize') { res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'tarpit', version: '1' } } })); return; }
  // anything else: never answered (closed when the server closes)
});
await new Promise((r) => tarpit.listen(0, '127.0.0.1', r));
const t9 = Date.now();
const j9 = await payMcpTool(ctx, { serverUrl: `http://127.0.0.1:${tarpit.address().port}/mcp`, tool: 'x', args: {}, accepts: [requirement(s3st)], probe: (o) => probeTool({ ...o, deadlineMs: 1500 }) });
check('AJ-9: the probe gives up at its deadline (no hang on notifications/initialized)', j9.status === 'blocked' && /no complete answer within 2 s/.test(j9.reason) && Date.now() - t9 < 6000, `${j9.reason} ${Date.now() - t9} ms`);
tarpit.closeAllConnections?.(); tarpit.close();
for (const s of [aj1, aj2, aj3, aj5]) await s.close();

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
  const loc = {};
  mergeConfig(loc, { LEEWAY_PAID_MCP_LOCAL: 'on' }, { trusted: true });
  check('AJ-7: a config file (even trusted) cannot turn LEEWAY_PAID_MCP_LOCAL on', loc.LEEWAY_PAID_MCP_LOCAL === undefined);
}

/* ---------- an owner approval of older terms, used after a newer approval moved the pins (Round 1 report 58; since
   1.10.0 the approval binds the pins it was asked against, more cases in test/r1-paidmcp-stale-approval.js) ---------- */
console.log('— approvals used out of order');
{
  process.env.LEEWAY_PAID_MCP = 'preview';
  const B = '0x7777777777777777777777777777777777777777';
  const st2 = { amount: '10000', payTo: PAY_TO };
  const srv2 = await startPaidMcpServer(st2);
  const c2 = await clientFor(srv2.url);
  const pay2 = async (approvalId) => payMcpTool(ctx, { serverUrl: srv2.url, tool: 'weather', args: {}, accepts: challengeFromResult(await c2.callTool({ name: 'weather', arguments: {} })).paymentRequired.accepts, approvalId });
  const pins2 = () => { const host = new URL(srv2.url).host, p = pinsForTest(); return { payTo: Object.entries(p.payTo).filter(([k]) => k.endsWith(`|${host}`)).map(([, v]) => v.payTo), price: Object.entries(p.price).filter(([k]) => k.includes(`|${host}|weather|`)).map(([, v]) => v.amount) }; };
  const first = await pay2();
  check('out of order: the first payment pins the pay-to and price', first.status === 'authorized' && pins2().payTo.join() === PAY_TO && pins2().price.join() === '10000', `${first.status} ${JSON.stringify(pins2())}`);
  st2.amount = '20000';
  const older = await pay2();
  decide(older.approval_id, 'approve', 'test-owner');      // approved, not used yet
  Object.assign(st2, { amount: '30000', payTo: B });
  const newer = await pay2();
  decide(newer.approval_id, 'approve', 'test-owner');
  const newerPaid = await pay2(newer.approval_id);
  check('out of order: the newer approval pays and moves the pins', older.status === 'pending_approval' && newer.status === 'pending_approval' && newerPaid.status === 'authorized' && pins2().payTo.join() === B && pins2().price.join() === '30000', `${newerPaid.status} ${JSON.stringify(pins2())}`);
  Object.assign(st2, { amount: '20000', payTo: PAY_TO });
  const olderPaid = await pay2(older.approval_id);
  // the older approval was asked against other pins (1.10.0: they are part of the approved parameters): refused, nothing
  // signed; since 1.12 it is settled as soon as the newer payment moves the pins (approvals.js voidMovedPins)
  check('out of order: the older approval is not used (asked against pins that have moved since), the pins stay where the newer approval put them', olderPaid.status === 'blocked' && /approval \w+ no longer applies: a payment moved the pay-to or price pins it was asked against/.test(why(olderPaid)) && olderPaid.approval_voided === true && /pinned/.test(String(olderPaid.note)) && !olderPaid.result && pins2().payTo.join() === B && pins2().price.join() === '30000', `${olderPaid.status} ${why(olderPaid)} ${JSON.stringify(pins2())}`);
  const again = await pay2();
  check('out of order: the older terms again, without an approval, park as a pay-to switch', again.status === 'pending_approval' && /pay-to switch/.test(why(again)), `${again.status} ${why(again)}`);
  await c2.close();
  await srv2.close();
  delete process.env.LEEWAY_PAID_MCP;
}

/* ---------- one server, one pin: a trailing dot is the same host (Round 1 report 61) ---------- */
console.log('— host spellings');
{
  const ASSET = '0x036cbd53842c5426634e7929541ec2318f3dcf7e', at = new Date().toISOString();
  const pins = { v: 2, payTo: { '|merchant.example': { payTo: PAY_TO, at } }, price: { '|merchant.example|weather|base-sepolia|0x036cbd53842c5426634e7929541ec2318f3dcf7e': { amount: '10000', scheme: 'exact', at } } };
  const reasons = (serverUrl) => pinReasons({ scope: '', serverUrl, tool: 'weather', payTo: '0x6666666666666666666666666666666666666666', atomic: 50000n, chain: 'base-sepolia', asset: ASSET, pins });
  check('pins: a changed pay-to and a raised price give two reasons for https://merchant.example/', reasons('https://merchant.example/mcp').length === 2, JSON.stringify(reasons('https://merchant.example/mcp')));
  check('pins: the same server spelled with a trailing dot (merchant.example.) or in upper case finds the same pins', reasons('https://merchant.example./mcp').length === 2 && reasons('https://MERCHANT.example../mcp').length === 2, JSON.stringify(reasons('https://merchant.example./mcp')));
}

await agentClient.close();
await srv.close();
if (failed) { console.log(`\n${failed} paid MCP check(s) failed`); process.exit(1); }
console.log('\nall paid MCP checks passed');
process.exit(0);
