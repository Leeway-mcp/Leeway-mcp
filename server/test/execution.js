// Phase 3 test: wallet, policy-gated execution, approvals, x402 payments and the HTTP transport.
// No real funds: a throwaway key, a local x402 merchant that verifies the EIP-3009 signature,
// and Base Sepolia only for reading the USDC EIP-712 domain. When Base Sepolia or Base is unreachable or
// rate-limited, the checks from the first chain read on are skipped with the reason (test/fixtures/live-checks.mjs;
// LEEWAY_LIVE_TESTS=1 counts them): the x402 and approval flow below builds on those reads.
process.env.LEEWAY_X402_ALLOW_LOOPBACK = 'on'; // the mock x402 / MPP merchants are on 127.0.0.1 (since 1.4.0 merchants are public https only without it); child processes inherit it
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { verifyTypedData } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { spawn, execFileSync } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { liveSection } from './fixtures/live-checks.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-exec-'));
const key = generatePrivateKey();
const agent = privateKeyToAccount(key).address;
const ENV = {
  ...process.env, LEEWAY_AGENT_KEY: key, LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'),
  LEEWAY_EXECUTION_CHAINS: 'base-sepolia,base', LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_ALLOWLIST: '',
  LEEWAY_APPROVAL_WEBHOOK_SECRET: 'whsec-test-secret',
  // execution on a chain that is not a testnet (base): since 1.5.2 the owner-key opt-out is refused there (the server does
  // not start), so this suite runs with a real owner key and signs its CLI decisions with the passphrase (fake terminal)
  LEEWAY_UNKEYED_OWNER: '', LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'),
};
const OWNER_PASS = 'execution suite owner passphrase';
execFileSync(process.execPath, ['--input-type=module', '-e', "const m = await import('./src/owner.js'); m.initOwnerKey(process.env.OWNER_PASS);"], { env: { ...ENV, OWNER_PASS } });
const FAKE_TTY = './test/fixtures/fake-tty.mjs';
const ownerCli = (...args) => execFileSync(process.execPath, ['--import', FAKE_TTY, 'src/index.js', ...args], { env: ENV, encoding: 'utf8', input: `${OWNER_PASS}\n` });
const USDC_SEPOLIA = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const PAY_TO = '0x2222222222222222222222222222222222222222';
let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };

/* ---------- local x402 merchant (v1 body + v2 header variants) ---------- */
const verified = [];
const merchant = http.createServer(async (req, res) => {
  const price = req.url.includes('big') ? '5000000' : '20000'; // 5 USDC or 0.02 USDC
  const v2 = req.url.includes('v2');
  const requirement = { scheme: 'exact', network: v2 ? 'eip155:84532' : 'base-sepolia', asset: USDC_SEPOLIA, payTo: PAY_TO, maxTimeoutSeconds: 60, extra: { name: 'USDC', version: '2' } };
  const header = req.headers[v2 ? 'payment-signature' : 'x-payment'];
  if (!header) {
    if (v2) {
      res.writeHead(402, { 'PAYMENT-REQUIRED': Buffer.from(JSON.stringify({ x402Version: 2, resource: { url: req.url }, accepts: [{ ...requirement, amount: price }] })).toString('base64') });
      return res.end('{}');
    }
    res.writeHead(402, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ x402Version: 1, accepts: [{ ...requirement, maxAmountRequired: price, resource: req.url, description: 'weather' }] }));
  }
  const p = JSON.parse(Buffer.from(header, 'base64').toString());
  const { signature, authorization: a } = p.payload;
  const ok = await verifyTypedData({
    address: a.from, signature, primaryType: 'TransferWithAuthorization',
    domain: { name: 'USDC', version: '2', chainId: 84532, verifyingContract: USDC_SEPOLIA },
    types: { TransferWithAuthorization: [{ name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' }] },
    message: { ...a, value: BigInt(a.value), validAfter: BigInt(a.validAfter), validBefore: BigInt(a.validBefore) },
  });
  const right = ok && a.to.toLowerCase() === PAY_TO.toLowerCase() && a.value === price && (v2 ? p.x402Version === 2 && Boolean(p.accepted) : p.x402Version === 1 && p.scheme === 'exact');
  verified.push(right);
  const receipt = Buffer.from(JSON.stringify({ success: right, transaction: right ? '0x' + 'ab'.repeat(32) : '', network: requirement.network, payer: a.from })).toString('base64');
  res.writeHead(right ? 200 : 402, { 'Content-Type': 'application/json', [v2 ? 'PAYMENT-RESPONSE' : 'X-PAYMENT-RESPONSE']: receipt });
  res.end(JSON.stringify(right ? { city: 'Dubai', temp_c: 31 } : { error: 'bad payment' }));
});
await new Promise((r) => merchant.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${merchant.address().port}`;

/* ---------- approval webhook receiver (stands in for Zapier / Make / an email sender) ---------- */
const hooks = [];
const hookSrv = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    const want = 'sha256=' + crypto.createHmac('sha256', 'whsec-test-secret').update(raw).digest('hex');
    hooks.push({ body: JSON.parse(raw), sigOk: req.headers['x-leeway-signature'] === want });
    res.writeHead(200); res.end('ok');
  });
});
await new Promise((r) => hookSrv.listen(0, '127.0.0.1', r));
ENV.LEEWAY_APPROVAL_WEBHOOK = `http://127.0.0.1:${hookSrv.address().port}/hook`;
ENV.LEEWAY_WEBHOOK_ALLOW_LOOPBACK = 'on'; // the receiver is a local mock over plain http (SSRF guard, outbound.js)

/* ---------- stdio client ---------- */
const client = new Client({ name: 'leeway-exec-test', version: '0.0.1' });
await client.connect(new StdioClientTransport({ command: process.execPath, args: ['--import', './test/fixtures/goplus-clean.mjs', 'src/index.js'], env: ENV }));
const call = async (name, args) => {
  const r = await client.callTool({ name, arguments: args });
  const text = r.content?.[0]?.text ?? '';
  try { return r.isError ? { error: text } : JSON.parse(text); } catch { return { error: text }; }
};

const { tools } = await client.listTools();
check('36 tools registered', tools.length === 36, tools.map((t) => t.name).slice(11).join(', '));

const w = await call('wallet_info', {});
check('wallet_info shows the agent address, never the key', w.address === agent && !JSON.stringify(w).includes(key.slice(2, 20)), `${w.address} · executes on ${w.execution_chains}`);

const main = await call('send_transaction', { chain: 'ethereum', to: PAY_TO, value: '0.001' });
check('mainnet execution is off by default', /not enabled/.test(main.error || ''), (main.error || '').slice(7, 70));

const live = liveSection(check, 'execution');
await live.probe('https://base-sepolia-rpc.publicnode.com', { rpc: true });
await live.probe('https://base-rpc.publicnode.com', { rpc: true });
const empty = await call('send_transaction', { chain: 'base-sepolia', to: PAY_TO, value: '0.001' });
live('unfunded transfer is blocked by simulation, nothing broadcast', empty.status === 'blocked' && empty.reason === 'WILL_REVERT', empty.simulation?.revert_reason);

const small = await call('x402_pay', { url: `${base}/weather` });
live('x402 v1: $0.02 paid automatically within the micro-allowance', small.status === 'paid' && small.receipt?.success && verified.at(-1) === true, `${small.amount_usd} USDC · ${small.body}`);

const v2 = await call('x402_pay', { url: `${base}/v2/weather` });
live('x402 v2: PAYMENT-SIGNATURE header, signature verified by merchant', v2.status === 'paid' && verified.at(-1) === true, v2.receipt?.network);

const cap = await call('x402_pay', { url: `${base}/big`, max_usd: 1 });
live('max_usd guard refuses a $5 price', cap.status === 'blocked' && /above max_usd/.test(cap.reason));

const pending = await call('x402_pay', { url: `${base}/big` });
live('$5 payment parks as pending_approval', pending.status === 'pending_approval' && /^[0-9A-F]{16}$/.test(pending.approval_id), `id ${pending.approval_id} · ${pending.reasons?.join('; ')}`);
const hook = hooks.find((h) => h.body.approval?.id === pending.approval_id);
live('webhook receives the approval request, HMAC-signed', Boolean(hook) && hook.sigOk && hook.body.type === 'approval_requested' && hook.body.approval.value_usd === 5, hook ? hook.body.approve_hint : 'no webhook call');
live('pending response lists the webhook channel', Array.isArray(pending.notified_via) && pending.notified_via.includes('webhook'), JSON.stringify(pending.notified_via));

const st = await call('approval_status', { approval_id: pending.approval_id });
live('approval_status: pending', st.status === 'pending');

const early = await call('x402_pay', { url: `${base}/big`, approval_id: pending.approval_id });
live('using an approval before the owner decides is refused', early.status === 'blocked' && /pending/.test(early.reason));

if (pending.approval_id) ownerCli('approve', pending.approval_id); // no id: the payment above never parked (a skipped live check)
const st2 = await call('approval_status', { approval_id: pending.approval_id });
live('owner approves from the CLI', st2.status === 'approved' && st2.decided_by === 'cli');

const mismatch = await call('x402_pay', { url: `${base}/big?other`, approval_id: pending.approval_id });
live('approval cannot be reused for different parameters', mismatch.status === 'blocked' && /different parameters/.test(mismatch.reason));

const paid = await call('x402_pay', { url: `${base}/big`, approval_id: pending.approval_id });
live('approved $5 payment goes through', paid.status === 'paid' && paid.approved_by === pending.approval_id && verified.at(-1) === true);

const replay = await call('x402_pay', { url: `${base}/big`, approval_id: pending.approval_id });
live('approval cannot be replayed', replay.status === 'blocked' && /already used/.test(replay.reason));

// spend grant: an x402 approval offers none (the budget-session button is the narrow version), and a grant the owner
// makes for the host from the CLI covers only https on the default port: never this plain-http merchant on another port
live('an x402 approval offers no spend grant', st.grantable === false && st.counterparty === new URL(base).hostname);
const grantOut = ownerCli('grant', new URL(base).host, '6', '1');
const grantId = grantOut.match(/^(G[0-9A-F]{16})/)?.[1];
const covered = await call('x402_pay', { url: `${base}/big?grant` });
live('a grant for the host does not cover plain http on another port: it asks again', Boolean(grantId) && covered.status === 'pending_approval' && !covered.approved_by, `${covered.status} · ${covered.approved_by}`);
const beyond = await call('x402_pay', { url: `${base}/big?again` });
live('beyond the grant room it asks again', beyond.status === 'pending_approval', beyond.reasons?.join('; '));

// ERC-20 sell with an unfunded wallet on Base: the plan must be exact approve + swap, simulated
// together, and blocked before anything is signed (no hash, nothing broadcast)
const erc = await call('execute_swap', { chain: 'base', sell: 'USDC', buy: 'ETH', amount: '5' });
const ercJson = JSON.stringify(erc);
live('ERC-20 sell plans two steps: exact approve, then swap', erc.plan?.length === 2 && erc.plan[0].step === 'approve' && erc.plan[0].exact === true && erc.plan[0].amount === '5' && erc.plan[1].step === 'swap', erc.plan ? `approve ${erc.plan[0]?.amount} ${erc.plan[0]?.symbol} → ${erc.plan[0]?.spender?.slice(0, 10)}…` : erc.error || erc.reason);
live('both steps simulated together: approve succeeds, swap needs funds', erc.quote?.simulation?.steps?.length === 2 && erc.quote.simulation.steps[0].status === 'success' && erc.quote.simulation.steps[1].status === 'reverted', erc.quote?.simulation?.steps?.map((x) => `${x.method.split('(')[0]}:${x.status}`).join(' → '));
live('unfunded ERC-20 sell is blocked before signing, never unlimited', erc.status === 'blocked' && !erc.hash && !/unlimited/i.test(ercJson), erc.reason?.slice(0, 90));
const nat = await call('execute_swap', { chain: 'base', sell: 'ETH', buy: 'USDC', amount: '0.001' });
live('native sell keeps working: single step, blocked when unfunded', nat.status === 'blocked' && nat.plan?.length === 1 && nat.plan[0].step === 'swap' && !nat.hash, nat.reason?.slice(0, 70));

const rep = await call('spending_report', {});
live('ledger recorded the spends', Math.abs(rep.spentUsd - 5.04) < 1e-6, `$${rep.spentUsd} spent today`);
live('no spend was charged to the grant', rep.entries.filter((e) => e.grant === grantId).length === 0);
live('spends are recorded per counterparty', rep.entries.length === 3 && rep.entries.every((e) => e.counterparty === new URL(base).hostname), rep.entries.map((e) => e.counterparty).join(', '));
const proof = await call('verify_ledger', {});
// 3 spends + 1 record of the owner approval that was used (single use is kept in the ledger since 0.7.4)
// + 1 grant_created entry (a grant is recorded in the ledger since 0.7.5) + exactly 1 approval_decided entry (the
// owner's decision, recorded once since 0.7.5: D-6 rewind signal and spend radar alike)
// + spend radar entries (0.7.5): approval_requested / approval_decided / policy_denied, which carry no valueUsd
const radarKinds = new Set(['approval_requested', 'approval_decided', 'policy_denied']);
const lines = fs.readFileSync(proof.file, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
// + the first start's owner bookkeeping (1.9.0): owner_trust_seen (where 1.9.0 first saw this ledger) and
// owner_limits_recorded (the limits in force), once each, no valueUsd either
const ownerKinds = new Set(['owner_trust_seen', 'owner_limits_recorded']);
live('verify_ledger: hash chain intact', proof.ok === true && lines.filter((e) => !radarKinds.has(e.kind) && !ownerKinds.has(e.kind)).length === 5 && [...ownerKinds].every((k) => lines.filter((e) => e.kind === k).length === 1) && proof.entries === lines.length, `${proof.entries} entries · ${proof.head?.slice(0, 16)} · ${lines.map((e) => e.kind ?? 'spend').join(',')}`);
live('the owner decision is recorded exactly once (one approval_decided entry, with decision, by and paramsHash)', lines.filter((e) => e.kind === 'approval_decided').length === 1 && lines.filter((e) => e.kind === 'approval_decided').every((e) => e.decision === 'approve' && e.by && e.paramsHash && e.approval), lines.filter((e) => e.kind === 'approval_decided').map((e) => JSON.stringify(e)).join(' '));
live('radar entries are never spends (no valueUsd)', lines.filter((e) => radarKinds.has(e.kind)).every((e) => !('valueUsd' in e)) && lines.some((e) => e.kind === 'approval_requested'), lines.map((e) => e.kind || 'spend').join(','));
await client.close();

/* ---------- HTTP transport ---------- */
const port = 39000 + Math.floor(Math.random() * 500);
const agentToken = 'agent-token-0123456789', adminToken = 'admin-token-9876543210';
const srv = spawn(process.execPath, ['--import', './test/fixtures/goplus-clean.mjs', 'src/index.js', 'http', '--port', String(port)], { env: { ...ENV, LEEWAY_HTTP_TOKEN: agentToken, LEEWAY_ADMIN_TOKEN: adminToken }, stdio: ['ignore', 'ignore', 'pipe'] });
await new Promise((r, j) => { srv.stderr.on('data', (d) => { if (String(d).includes('ready')) r(); }); setTimeout(() => j(new Error('http server did not start')), 40000); });
const url = `http://127.0.0.1:${port}`;
const noAuth = await fetch(`${url}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' });
check('HTTP: request without token is rejected', noAuth.status === 401);
const hc = new Client({ name: 'leeway-http-test', version: '0.0.1' });
await hc.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${agentToken}` } } }));
const ht = await hc.listTools();
const hw = await hc.callTool({ name: 'wallet_info', arguments: {} });
check('HTTP: remote agent lists tools and calls them', ht.tools.length === 36 && JSON.parse(hw.content[0].text).address === agent);
await hc.close();
const agentAsAdmin = await fetch(`${url}/approvals`, { headers: { Authorization: `Bearer ${agentToken}` } });
check('HTTP: the agent token cannot reach the approval endpoint', agentAsAdmin.status === 401);
// the approvals listed come from the x402 flow above (live)
const asAdmin = await fetch(`${url}/approvals`, { headers: { Authorization: `Bearer ${adminToken}` } });
const listed = asAdmin.status === 200 ? await asAdmin.json() : null;
check('HTTP: the owner token reaches the approval endpoint', asAdmin.status === 200, String(asAdmin.status));
live('HTTP: the owner token lists approvals', listed?.length >= 1);
srv.kill();
merchant.close();
hookSrv.close();
live.summary();

console.log(failed ? `\n${failed} check(s) failed` : '\nall execution checks passed');
process.exit(failed ? 1 : 0);
