// leeway-x402 (packages/x402-guard) against Leeway's x402_authorize (LEEWAY_X402_CLIENT=preview), offline.
//
// The x402 SDKs are NOT installed or run: test/standins/ re-implements the parts of @x402/fetch, @x402/axios and
// @x402/core 2.35.0 the hook relies on, from their published code (see the README). The merchant is local
// (test/fixtures/merchant.mjs, Leeway's stub facilitator) and chain reads go to Leeway's chain stub; loopback HTTP is
// the only real traffic. Run with HOME / USERPROFILE / APPDATA / LOCALAPPDATA / TEMP in a scratch folder.
//
//   in-process Leeway (MCP in memory): allow / hold / deny, v1 and v2, POST, provenance, approve-then-pay exactly once,
//     waiting for the owner, idempotent retries, the SDK signer never used, Leeway unreachable, the flag off, ledger
//     rows identical in shape to x402_pay's, the same approval hash as x402_pay, axios
//   local mode (leeway-mcp child over stdio, the same state files): budget shared with the in-process MCP calls
//   remote mode (`leeway-mcp http` on 127.0.0.1, its own state): allow, hold, owner approves in the CLI, pays once,
//     the micro daily budget shared between x402_pay and the hook, verify_ledger ok
process.env.LEEWAY_X402_ALLOW_LOOPBACK = 'on'; // the test merchant is on 127.0.0.1
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, '..', '..', '..', 'server');
const SERVER_ENTRY = path.join(SERVER, 'src', 'index.js');
const PRELOAD = pathToFileURL(path.join(HERE, 'fixtures', 'server-preload.mjs')).href;
const requireServer = createRequire(path.join(SERVER, 'package.json'));
const { generatePrivateKey, privateKeyToAccount } = requireServer('viem/accounts');
const sdkPath = (p) => pathToFileURL(requireServer.resolve(p)).href;
const { Client } = await import(sdkPath('@modelcontextprotocol/sdk/client/index.js'));
const { InMemoryTransport } = await import(sdkPath('@modelcontextprotocol/sdk/inMemory.js'));

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-x402guard-'));
// every payment from code asks the owner (red team 2 N1) unless a policy allow rule names via sdk and the merchant: this
// suite's owner lifts it for the test merchant up to $0.015, so a $0.01 payment from code goes inside the micro-allowance
// and a $0.02 one (still inside it) asks the owner
const POLICY = path.join(dir, 'leeway.policy.json');
fs.writeFileSync(POLICY, JSON.stringify({ version: 2, description: 'x402 guard test', rules: [{ name: 'from-code-test-merchant', effect: 'allow', when: { action: 'x402', via: ['sdk'], merchant: ['127.0.0.1'], usd: { max: 0.015 } } }] }));
const agentKey = generatePrivateKey();
const AGENT = privateKeyToAccount(agentKey).address.toLowerCase();
const stateEnv = (d) => ({
  LEEWAY_CONFIG: 'none', LEEWAY_X402_CLIENT: 'preview',
  // no owner key in this test: the CLI and decide() are the owner (the opt-out scripts/run-tests.mjs sets for every suite)
  LEEWAY_UNKEYED_OWNER: 'agent-can-approve',
  LEEWAY_LEDGER: path.join(d, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(d, 'ledger.jsonl'), LEEWAY_GRANTS: path.join(d, 'grants.json'), LEEWAY_SESSIONS: path.join(d, 'sessions.json'), LEEWAY_APPROVALS: path.join(d, 'approvals.json'), LEEWAY_INTENTS: path.join(d, 'intents.json'), LEEWAY_IDEMPOTENCY: path.join(d, 'idem'),
  LEEWAY_OWNER_KEY_FILE: path.join(d, 'owner-key.json'), LEEWAY_OWNER_PUBKEY: '', LEEWAY_POLICY_FILE: POLICY, LEEWAY_DECISION_SECRET_FILE: path.join(d, 'decision.key'), LEEWAY_VERIFIED_DIR: path.join(d, 'verified'), LEEWAY_SP_FILE: path.join(d, 'sp.json'),
  LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '0.05',
  LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', LEEWAY_REQUIRE_APPROVAL: 'true',
  LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: 'localhost', LEEWAY_COUNTERPARTY_LIMITS: '', LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_APPROVAL_WEBHOOK: '', LEEWAY_SLACK_WEBHOOK_URL: '', LEEWAY_DISCORD_WEBHOOK_URL: '', LEEWAY_SMTP_HOST: '',
  LEEWAY_AGENT_KEY: agentKey, LEEWAY_AGENT_KEY_FILE: path.join(d, 'none.json'), LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_ACCOUNT: 'eoa',
  LEEWAY_AGENTS: '', LEEWAY_AGENTS_FILE: '', LEEWAY_AGENT_ID: '', LEEWAY_X402_INDEX: '', LEEWAY_SANCTIONS: 'off', LEEWAY_X402_ALLOW_LOOPBACK: 'on',
  LEEWAY_PROXY_TOKEN: '', LEEWAY_PROXY_CLIENT_TOKENS: '', LEEWAY_APPROVERS: '', LEEWAY_APPROVERS_FILE: '', LEEWAY_QUORUM: '', LEEWAY_SIGNER: '', LEEWAY_PAID_MCP: '',
});
const A_DIR = path.join(dir, 'a'), B_DIR = path.join(dir, 'b');
fs.mkdirSync(A_DIR, { recursive: true }); fs.mkdirSync(B_DIR, { recursive: true });
for (const k of Object.keys(process.env)) if (k.startsWith('LEEWAY_') && k !== 'LEEWAY_X402_ALLOW_LOOPBACK') delete process.env[k];
Object.assign(process.env, stateEnv(A_DIR));

// chain stub in this process, loopback through (the merchant)
const realFetch = globalThis.fetch;
await import(pathToFileURL(path.join(SERVER, 'test', 'fixtures', 'chain-stub.mjs')).href);
const stubFetch = globalThis.fetch;
globalThis.fetch = (input, init) => (/^http:\/\/(127\.0\.0\.1|localhost):/.test(typeof input === 'string' ? input : input?.url ?? String(input)) ? realFetch(input, init) : stubFetch(input, init));

const srcUrl = (p) => pathToFileURL(path.join(SERVER, 'src', p)).href;
const { createServer, contextFor } = await import(srcUrl('tools.js'));
const { decide } = await import(srcUrl('approvals.js'));
const { catalogue } = await import(srcUrl('profiles.js'));
const { authorizeX402 } = await import(srcUrl('x402client.js'));
const { hashParams } = await import(srcUrl('approvals.js'));
const { connectLeeway, SIGNING_TOOLS } = await import(srcUrl('adapters/index.js'));
const G = await import(pathToFileURL(path.join(HERE, '..', 'src', 'index.js')).href);
// the local stand-ins, or the real SDK when X402_GUARD_SDK_DIR names a folder the owner allowed it in (fixtures/sdk.mjs)
const { loadSdks, spySdk } = await import('./fixtures/sdk.mjs');
const { fetchSdk, axiosSdk } = await loadSdks();
const { startMerchant, OTHER_PAY_TO } = await import('./fixtures/merchant.mjs');

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (cond) passed++; else failed++; return Boolean(cond); };
const readLines = (d) => { try { return fs.readFileSync(path.join(d, 'ledger.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const spends = (d = A_DIR) => readLines(d).filter((e) => typeof e.valueUsd === 'number' && e.valueUsd > 0 && !e.kind);
const approvalsOf = (d = A_DIR) => { try { return JSON.parse(fs.readFileSync(path.join(d, 'approvals.json'), 'utf8')).items ?? []; } catch { return []; } };
const text = (r) => JSON.parse(r.content[0].text);
// the SDK module as the app passes it, with a probe: every x402Client the guard builds, and whether it ever signed
const { spy: spyX402, instances, signed: sdkSigned } = spySdk();

const PAY_TO = '0x2222222222222222222222222222222222222222';
const m = await startMerchant({ amount: '10000', payTo: PAY_TO });           // $0.01 under the $0.05 micro-allowance
// every payment from code goes only to a host the owner lists (red team 1.11 RT-1: the method is the caller's statement)
const LISTED = `127.0.0.1:${m.port},localhost:${m.port}`;
process.env.LEEWAY_X402_POST_HOSTS = LISTED;
const settled = () => m.settlements.length;
const paidHits = () => m.log.filter((x) => x.paid).length;

// in-process Leeway: the real MCP server of this checkout over an in-memory transport
async function inProcess() {
  const [a, b] = InMemoryTransport.createLinkedPair();
  const server = createServer();
  await server.connect(b);
  const c = new Client({ name: 'x402-guard-test', version: '1.0.0' });
  await c.connect(a);
  const calls = [];
  return { calls, callTool: (name, args = {}, opts = {}) => { calls.push({ name, args }); return c.callTool({ name, arguments: args }, undefined, { timeout: opts.timeoutMs ?? 120000 }); }, listTools: async () => (await c.listTools()).tools, close: () => c.close() };
}
const leeway = await inProcess();

try {
  /* ---------- the tool and the flag ---------- */
  console.log('— the tool');
  const toolNames = (await leeway.listTools()).map((t) => t.name);
  check('LEEWAY_X402_CLIENT=preview: x402_authorize is offered', toolNames.includes('x402_authorize'));
  const off = catalogue({}), on = catalogue({ LEEWAY_X402_CLIENT: 'preview' });
  check('flag off: no x402_authorize in any profile; on: payments and full, never readonly', !off.all.includes('x402_authorize') && on.profiles.payments.includes('x402_authorize') && on.profiles.full.includes('x402_authorize') && !on.profiles.readonly.includes('x402_authorize'));
  check('x402_authorize is a signing tool for the adapters (a lost answer is never "nothing was sent")', SIGNING_TOOLS.includes('x402_authorize'));
  process.env.LEEWAY_X402_CLIENT = 'off';
  const disabled = await authorizeX402(contextFor(null), { url: `${m.url}/v2/x`, accepts: [{}] });
  process.env.LEEWAY_X402_CLIENT = 'preview';
  check('flag off at call time: refused, nothing requested', disabled.status === 'blocked' && /LEEWAY_X402_CLIENT is off/.test(disabled.reason) && !m.log.length, disabled.reason);

  // the local-mode child starts first, on the still empty state: it anchors the owner state at its first start, as a
  // fresh install does (a child started on a ledger that already has entries is on probation: execution off)
  const injected = (o) => connectLeeway({ ...o, args: ['--import', PRELOAD, SERVER_ENTRY], stderr: 'ignore' });
  const local = await G.connect({ mode: 'local', connectLeeway: injected });

  /* ---------- allow ---------- */
  console.log('— allow (fetch, v2 and v1, POST)');
  const pay = await G.withLeeway(globalThis.fetch, { x402: spyX402(fetchSdk), leeway });
  const s0 = spends().length;
  const r1 = await pay(`${m.url}/v2/weather`);
  const b1 = await r1.json();
  check('allow: the SDK retries with Leeway\'s header and gets the resource', r1.status === 200 && b1.ok === true && settled() === 1, `${r1.status} ${JSON.stringify(b1)}`);
  check('the payment is signed by Leeway\'s agent wallet, to the merchant\'s pay-to, for the price', m.settlements[0]?.from === AGENT && m.settlements[0].to === PAY_TO && m.settlements[0].value === '10000');
  check('the SDK\'s own signer never ran (no scheme registered, nothing signed by the x402Client)', instances.length >= 1 && sdkSigned() === 0);
  const row = spends().at(-1);
  check('one ledger spend: tool x402, via sdk, the merchant host, pay-to, amounts, chain', spends().length === s0 + 1 && row.tool === 'x402' && row.via === 'sdk' && row.counterparty === '127.0.0.1' && row.payTo === PAY_TO && row.amountRaw === '10000' && row.valueUsd === 0.01 && row.chain === 'base-sepolia', JSON.stringify(row));
  check('Leeway read the price itself: the merchant saw the client\'s request, Leeway\'s own request and one paid request', m.log.filter((x) => x.path === '/v2/weather').map((x) => (x.paid ? 'paid' : 'ask')).join() === 'ask,ask,paid', JSON.stringify(m.log));

  // x402_pay through MCP to the same merchant: the row the hook's row must match in shape
  const viaMcp = text(await leeway.callTool('x402_pay', { url: `${m.url}/v2/mcp-row` }));
  const mcpRow = spends().at(-1);
  // rosterCutover marks the first entry a version writes to a ledger (policy.js), whichever tool wrote it
  const keys = (e) => Object.keys(e).filter((k) => k !== 'via' && k !== 'declaredMethod' && k !== 'rosterCutover').sort().join();
  check('x402_pay pays the same merchant over MCP', viaMcp.status === 'paid', JSON.stringify(viaMcp).slice(0, 300));
  check('ledger rows identical in shape: the hook\'s x402 row has the same fields as x402_pay\'s (plus via: "sdk" and the declared method)', keys(row) === keys(mcpRow) && !('via' in mcpRow) && row.declaredMethod === 'GET', `${keys(row)} | ${keys(mcpRow)}`);

  const r1b = await pay(`${m.url}/v1/item`);
  check('x402 v1 (JSON body, X-PAYMENT): paid through Leeway', r1b.status === 200 && m.log.at(-1).version === 1 && m.log.at(-1).ok === true, JSON.stringify(m.log.at(-1)));

  // 1.10 x402 POST rules on this path, for every payment from code (red team 1.11 RT-1): only to a listed host
  delete process.env.LEEWAY_X402_POST_HOSTS;
  const postLog0 = m.log.length;
  let pu = null, gu = null;
  try { await pay(`${m.url}/post-only`, { method: 'POST', body: JSON.stringify({ q: 0 }), headers: { 'content-type': 'application/json' } }); } catch (e) { pu = e; }
  try { await pay(`${m.url}/v2/weather`); } catch (e) { gu = e; }
  check('a host not in LEEWAY_X402_POST_HOSTS: a POST and a GET from code are both refused, Leeway sent nothing (the merchant saw only the client\'s requests)', pu instanceof G.LeewayPaymentDenied && /LEEWAY_X402_POST_HOSTS/.test(pu.message) && gu instanceof G.LeewayPaymentDenied && /caller's statement/.test(gu.message) && m.log.length === postLog0 + 2, `${pu?.message} | ${gu?.message}`);
  check('...and the refusals are in the ledger (outbound_refused, guard post_host)', readLines(A_DIR).filter((e) => e.kind === 'outbound_refused' && e.guard === 'post_host').length >= 2);
  process.env.LEEWAY_X402_POST_HOSTS = LISTED;
  // RT-5 / N1: a payment from code the policy file does not lift (here: above its $0.015) never goes without the owner,
  // also inside the micro-allowance, whatever method it declares
  m.state.amount = '20000';
  let pg = null;
  try { await pay(`${m.url}/v2/owner-hold`); } catch (e) { pg = e; }
  const getCard = approvalsOf().find((a) => a.id === pg?.approvalId);
  check('a $0.02 GET from code inside the $0.05 micro-allowance, not lifted by the policy file: parked for the owner (red team 2 N1), the card says Leeway does not see the request', pg instanceof G.LeewayApprovalRequired && pg.outcome?.reasons?.some((r) => /every payment from code asks the owner/i.test(r)) && /Leeway does not see that request/.test(getCard?.summary ?? ''), `${pg?.message} | ${getCard?.summary}`);
  const payP = await G.withLeeway(globalThis.fetch, { x402: fetchSdk, leeway });
  let pp = null;
  try { await payP(`${m.url}/post-only`, { method: 'POST', body: JSON.stringify({ q: 1 }), headers: { 'content-type': 'application/json' }, leeway: { idempotencyKey: 'post-1' } }); } catch (e) { pp = e; }
  const postCard = approvalsOf().find((a) => a.id === pp?.approvalId);
  check('POST from code inside the micro-allowance: parked for the owner, the card says the body is your app\'s (red team 1.11 RT-5)', pp instanceof G.LeewayApprovalRequired && /not seen by Leeway/.test(postCard?.summary ?? '') && /your app's HTTP client/.test(postCard?.summary ?? ''), `${pp?.message} | ${postCard?.summary}`);
  decide(pp.approvalId, 'approve', 'test-owner');
  const r1c = await payP(`${m.url}/post-only`, { method: 'POST', body: JSON.stringify({ q: 1 }), headers: { 'content-type': 'application/json' }, leeway: { idempotencyKey: 'post-1', approvalId: pp.approvalId } });
  check('POST: Leeway repeats the POST (without the body) to read the price, and the approved paid POST goes through', r1c.status === 200 && m.log.filter((x) => x.path === '/post-only').every((x) => x.method === 'POST'), JSON.stringify(m.log.filter((x) => x.path === '/post-only')));
  const postRow = spends().at(-1);
  m.state.amount = '10000';
  check('the POST row: httpMethod POST, via sdk, declared POST, no body digest (Leeway never saw the body)', postRow.httpMethod === 'POST' && postRow.via === 'sdk' && postRow.declaredMethod === 'POST' && !('bodyDigest' in postRow), JSON.stringify(postRow));

  const callsBefore = leeway.calls.length;
  const rf = await pay(`${m.url}/free`);
  check('a free resource: no 402, Leeway is not asked', rf.status === 200 && leeway.calls.length === callsBefore);

  /* ---------- deny ---------- */
  console.log('— deny');
  const paidBefore = paidHits();
  let de = null;
  try { await pay(`${m.url.replace('127.0.0.1', 'localhost')}/v2/weather`); } catch (e) { de = e; }
  check('a denylisted merchant: LeewayPaymentDenied with Leeway\'s reason, nothing paid', de instanceof G.LeewayPaymentDenied && /policy denied/.test(de.message) && paidHits() === paidBefore, de?.message);
  check('the deny is in the ledger (policy_denied, counterparty localhost)', readLines(A_DIR).some((e) => e.kind === 'policy_denied' && e.counterparty === 'localhost'));
  const capped = await G.withLeeway(globalThis.fetch, { x402: fetchSdk, leeway, maxUsd: 0.001 });
  let ce = null;
  try { await capped(`${m.url}/v2/weather`); } catch (e) { ce = e; }
  check('maxUsd is enforced by Leeway (above max_usd)', ce instanceof G.LeewayPaymentDenied && /above max_usd/.test(ce.message), ce?.message);

  /* ---------- provenance ---------- */
  console.log('— provenance');
  const guard = G.createX402Guard({ leeway });
  const real = { x402Version: 2, accepts: [{ scheme: 'exact', network: 'eip155:84532', asset: '0x036CbD53842c5426634e7929541eC2318f3dCF7e', amount: '10000', payTo: PAY_TO, maxTimeoutSeconds: 60, extra: { name: 'USDC', version: '2' } }] };
  let pe = null;
  const sp = spends().length;
  try { await guard.authorize({ url: `${m.url}/v2/weather`, paymentRequired: { ...real, accepts: [{ ...real.accepts[0], payTo: '0x9999999999999999999999999999999999999999' }] } }); } catch (e) { pe = e; }
  check('a 402 the caller wrote (another pay-to): refused, Leeway pays only what the merchant told Leeway too', pe instanceof G.LeewayPaymentDenied && /not the ones the client saw/.test(pe.message) && spends().length === sp, pe?.message);
  try { pe = null; await guard.authorize({ url: `${m.url}/v2/weather`, paymentRequired: { ...real, accepts: [{ ...real.accepts[0], amount: '1' }] } }); } catch (e) { pe = e; }
  check('...another price: refused', pe instanceof G.LeewayPaymentDenied && /not the ones the client saw/.test(pe.message));
  m.state.flip = true;
  try { pe = null; await pay(`${m.url}/v2/weather`); } catch (e) { pe = e; }
  m.state.flip = false;
  check('a merchant that answers the client and Leeway with different pay-tos: refused, nothing paid', pe instanceof G.LeewayPaymentDenied && /not the ones the client saw/.test(pe.message) && spends().length === sp, pe?.message);

  /* ---------- the SDK cannot fall through to its own signer ---------- */
  console.log('— no fall-through');
  m.state.rejectAll = true;
  const st0 = settled(), sp0 = spends().length;
  let fe = null;
  try { await pay(`${m.url}/v2/weather`); } catch (e) { fe = e; }
  m.state.rejectAll = false;
  check('the merchant rejects Leeway\'s header (402 again): the SDK falls back to its own x402Client, which cannot sign', /Failed to create payment payload/.test(fe?.message ?? '') && sdkSigned() === 0 && settled() === st0, fe?.message);
  check('...and Leeway recorded that one header as spent (it left Leeway; the merchant could still settle it)', spends().length === sp0 + 1);
  const failedRow = readLines(A_DIR).filter((e) => e.kind === 'x402_client_failed').at(-1);
  check('...and the hook reported the merchant\'s 402 (x402_authorize_outcome): an x402_client_failed entry for the breaker and radar (red team 1.11 RT-6)', failedRow?.httpStatus === 402 && failedRow.counterparty === '127.0.0.1' && failedRow.via === 'sdk' && failedRow.usd === 0.01, JSON.stringify(failedRow));
  const down = G.createX402Guard({ leeway: { callTool: async () => { throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:1'), { code: 'ECONNREFUSED' }); } } });
  let ue = null;
  try { await down.authorize({ url: `${m.url}/v2/weather`, paymentRequired: real }); } catch (e) { ue = e; }
  check('Leeway unreachable: LeewayUnavailable, fail closed', ue instanceof G.LeewayUnavailable, ue?.message);
  const lost = G.createX402Guard({ leeway: { callTool: async () => { throw new Error('Request timed out'); } } });
  try { ue = null; await lost.authorize({ url: `${m.url}/v2/weather`, paymentRequired: real, idempotencyKey: 'lost-1' }); } catch (e) { ue = e; }
  check('a lost answer: LeewayOutcomeUnknown, retry with the same key', ue instanceof G.LeewayOutcomeUnknown && ue.idempotencyKey === 'lost-1' && /same idempotencyKey/.test(ue.message), ue?.message);

  /* ---------- hold, approve, pay exactly once ---------- */
  console.log('— hold / approve / pay once');
  m.state.amount = '200000';                                                  // $0.20 > micro-allowance
  const seen = [];
  const payH = await G.withLeeway(globalThis.fetch, { x402: fetchSdk, leeway, onApprovalRequired: (e) => seen.push(e.approvalId) });
  const ph0 = paidHits(), sph0 = spends().length;
  let he = null;
  try { await payH(`${m.url}/v2/report`, { leeway: { idempotencyKey: 'report-1' } }); } catch (e) { he = e; }
  check('over the micro-allowance: LeewayApprovalRequired with the approval id, nothing signed or sent', he instanceof G.LeewayApprovalRequired && /^[0-9A-F]{16}$/.test(he.approvalId) && he.idempotencyKey === 'report-1' && paidHits() === ph0 && spends().length === sph0, he?.message);
  check('onApprovalRequired saw the id once (to show it)', seen.length === 1 && seen[0] === he?.approvalId);
  const ap = approvalsOf().find((a) => a.id === he?.approvalId);
  check('the approval is Leeway\'s own x402 approval (kind x402, the merchant host, $0.20)', ap?.kind === 'x402' && ap.counterparty === '127.0.0.1' && ap.valueUsd === 0.2 && ap.status === 'pending', JSON.stringify(ap));
  const base = { kind: 'x402', url: `${m.url}/v2/report`, payTo: PAY_TO, asset: '0x036cbd53842c5426634e7929541ec2318f3dcf7e', amount: '200000', network: 'base-sepolia' };
  check('the approval hash has its own domain (x402_pay\'s parameters plus via "sdk", red team 1.11 RT-4), and the card says the header goes to your app', ap?.paramsHash === hashParams({ ...base, via: 'sdk' }) && /your app's HTTP client/.test(ap?.summary ?? ''), ap?.summary);
  const viaPay = text(await leeway.callTool('x402_pay', { url: `${m.url}/v2/report` }));
  const ap2 = approvalsOf().find((a) => a.id === viaPay.approval_id);
  check('...and x402_pay parks the same payment under its own hash (an approval never crosses between the two)', viaPay.status === 'pending_approval' && ap2?.paramsHash === hashParams(base) && ap2.paramsHash !== ap?.paramsHash, JSON.stringify(viaPay).slice(0, 200));
  let early = null;
  try { await payH(`${m.url}/v2/report`, { leeway: { idempotencyKey: 'report-1', approvalId: he.approvalId } }); } catch (e) { early = e; }
  check('the approval id before the owner decided: still parked, nothing paid', early instanceof G.LeewayApprovalRequired && paidHits() === ph0, early?.message);
  decide(he.approvalId, 'approve', 'test-owner');
  const ra = await payH(`${m.url}/v2/report`, { leeway: { idempotencyKey: 'report-1', approvalId: he.approvalId } });
  check('after the owner approved: the same key and the approval id pay', ra.status === 200 && paidHits() === ph0 + 1 && m.log.at(-1).ok === true, `${ra.status} ${JSON.stringify(m.log.at(-1))}`);
  check('one spend of $0.20, approved by the approval', spends().length === sph0 + 1 && spends().at(-1).valueUsd === 0.2 && spends().at(-1).via === 'sdk');
  let again = null;
  try { await payH(`${m.url}/v2/report`, { leeway: { idempotencyKey: 'report-1', approvalId: he.approvalId } }); } catch (e) { again = e; }
  check('repeating that request: Leeway replays the same header (no second signature), the merchant refuses the used nonce, nothing more is paid', /Failed to create payment payload/.test(again?.message ?? '') && spends().length === sph0 + 1 && m.log.at(-1).reason === 'nonce_already_used' && m.settlements.filter((x) => x.value === '200000').length === 1, again?.message ?? 'no error');

  /* ---------- waiting for the owner ---------- */
  console.log('— waiting for the owner');
  const payW = await G.withLeeway(globalThis.fetch, { x402: fetchSdk, leeway, waitForApprovalMs: 10000, pollMs: 50, onApprovalRequired: (e) => setTimeout(() => decide(e.approvalId, 'approve', 'test-owner'), 200) });
  const sw = settled();
  const rw = await payW(`${m.url}/v2/wait`);
  check('waitForApprovalMs: the hook waits, the owner approves, the request is paid once', rw.status === 200 && settled() === sw + 1);
  const payD = await G.withLeeway(globalThis.fetch, { x402: fetchSdk, leeway, waitForApprovalMs: 10000, pollMs: 50, onApprovalRequired: (e) => setTimeout(() => decide(e.approvalId, 'deny', 'test-owner'), 200) });
  let dd = null;
  try { await payD(`${m.url}/v2/wait-deny`); } catch (e) { dd = e; }
  check('the owner denies while the hook waits: LeewayPaymentDenied, nothing paid', dd instanceof G.LeewayPaymentDenied && /"denied"/.test(dd.message) && settled() === sw + 1, dd?.message);
  const payT = await G.withLeeway(globalThis.fetch, { x402: fetchSdk, leeway, waitForApprovalMs: 300, pollMs: 50 });
  let tt = null;
  try { await payT(`${m.url}/v2/wait-timeout`); } catch (e) { tt = e; }
  check('no decision within waitForApprovalMs: LeewayApprovalRequired (resume later with the key and id)', tt instanceof G.LeewayApprovalRequired && tt.approvalId);
  m.state.amount = '10000';

  /* ---------- idempotent retries ---------- */
  console.log('— idempotent retries');
  const spi = spends().length;
  const pr = { x402Version: 2, accepts: [{ ...real.accepts[0] }] };
  const h1 = await guard.authorize({ url: `${m.url}/v2/idem`, paymentRequired: pr, idempotencyKey: 'idem-1' });
  const h2 = await guard.authorize({ url: `${m.url}/v2/idem`, paymentRequired: pr, idempotencyKey: 'idem-1' });
  check('the same key twice: the same header (same signature and nonce), one ledger spend', h1.headers['PAYMENT-SIGNATURE'] && h1.headers['PAYMENT-SIGNATURE'] === h2.headers['PAYMENT-SIGNATURE'] && spends().length === spi + 1);
  const sendWith = (h) => realFetch(`${m.url}/v2/idem`, { headers: h.headers });
  const [x1, x2] = [await sendWith(h1), await sendWith(h2)];
  check('sent twice, the merchant settles it once', x1.status === 200 && x2.status === 402 && m.settlements.filter((s) => s.nonce === m.settlements.at(-1).nonce).length === 1);
  let ke = null;
  try { await guard.authorize({ url: `${m.url}/v2/idem-other`, paymentRequired: pr, idempotencyKey: 'idem-1' }); } catch (e) { ke = e; }
  check('the same key for another request: refused by Leeway, nothing signed', ke instanceof G.LeewayX402Error && spends().length === spi + 1, ke?.message);

  /* ---------- axios ---------- */
  console.log('— axios');
  const api = await G.withLeewayAxios(axiosSdk.createAxios(), { x402: spyX402(axiosSdk), leeway });
  const sa = settled();
  const ax1 = await api.get(`${m.url}/v2/axios`);
  check('@x402/axios: paid through Leeway', ax1.status === 200 && ax1.data.ok === true && settled() === sa + 1 && sdkSigned() === 0);
  let axp = null;
  m.state.amount = '20000';
  try { await api.post(`${m.url}/post-only`, { q: 2 }, { leeway: { idempotencyKey: 'axios-post-1' } }); } catch (e) { axp = e; }
  check('@x402/axios POST: the method reaches Leeway, and a POST from code is parked for the owner', axp instanceof G.LeewayApprovalRequired && axp.outcome?.method === 'POST', axp?.message);
  decide(axp.approvalId, 'approve', 'test-owner');
  const ax2 = await api.post(`${m.url}/post-only`, { q: 2 }, { leeway: { idempotencyKey: 'axios-post-1', approvalId: axp.approvalId } });
  m.state.amount = '10000';
  check('@x402/axios POST: approved, paid through Leeway (POST probe)', ax2.status === 200 && settled() === sa + 2);
  let ad = null;
  try { await api.get(`${m.url.replace('127.0.0.1', 'localhost')}/v2/axios`); } catch (e) { ad = e; }
  check('@x402/axios deny: LeewayPaymentDenied propagates out of the interceptor', ad instanceof G.LeewayPaymentDenied, ad?.message);

  /* ---------- local mode: a leeway-mcp child on the same state files ---------- */
  console.log('— local mode (same state as the in-process server)');
  check('connect(local) labels itself: not a boundary', local.mode === 'local' && /same OS user/.test(local.isolation) && /not a boundary/.test(local.isolation));
  const spentBefore = text(await leeway.callTool('spending_report', {})).spentUsd;
  const payL = await G.withLeeway(globalThis.fetch, { x402: fetchSdk, leeway: local.leeway });
  const rl = await payL(`${m.url}/v2/local`);
  const spentAfter = text(await leeway.callTool('spending_report', {})).spentUsd;
  check('local mode pays, and the in-process server sees the child\'s spend (one budget)', rl.status === 200 && Math.round((spentAfter - spentBefore) * 1e6) === 10000, `${spentBefore} -> ${spentAfter}`);
  const childView = text(await local.leeway.callTool('spending_report', {})).spentUsd;
  check('...and the child sees the in-process spends', childView === spentAfter, `${childView} vs ${spentAfter}`);
  await local.close();

  const vl = text(await leeway.callTool('verify_ledger', {}));
  check('verify_ledger: the hash chain verifies after all of the above', vl.ok === true, JSON.stringify(vl).slice(0, 300));

  /* ---------- remote mode: leeway-mcp http on 127.0.0.1 ---------- */
  console.log('— remote mode (leeway-mcp http)');
  const port = await new Promise((ok) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); });
  const TOKEN = 'x402-guard-test-token-0123456789';
  const remoteEnv = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_'))), ...stateEnv(B_DIR), LEEWAY_HTTP_TOKEN: TOKEN, LEEWAY_MICRO_DAILY_USD: '0.03', LEEWAY_X402_POST_HOSTS: LISTED };
  const child = spawn(process.execPath, ['--import', PRELOAD, SERVER_ENTRY, 'http', '--port', String(port)], { env: remoteEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  let childErr = '';
  child.stderr.setEncoding('utf8').on('data', (d) => { childErr += d; });
  try {
    const base = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 100; i++) { try { const h = await realFetch(`${base}/health`); if (h.ok) break; } catch { /* starting */ } await new Promise((ok) => setTimeout(ok, 100)); }
    let noTok = null;
    try { await G.connect({ mode: 'remote', url: `${base}/mcp`, token: 'wrong-token-0123456789', connectLeeway }); } catch (e) { noTok = e; }
    check('remote mode with a wrong token: refused by the server', Boolean(noTok), String(noTok?.message));
    const remote = await G.connect({ mode: 'remote', url: `${base}/mcp`, token: TOKEN, connectLeeway });
    check('connect(remote) labels itself: no wallet key in this process', remote.mode === 'remote' && /holds no wallet key/.test(remote.isolation));
    const payR = await G.withLeeway(globalThis.fetch, { x402: fetchSdk, leeway: remote.leeway });
    // micro daily cap $0.03, shared: x402_pay over MCP $0.02, then the hook $0.01, then the hook again (over the cap)
    m.state.amount = '20000';
    const mcpPay = text(await remote.leeway.callTool('x402_pay', { url: `${m.url}/v2/remote-mcp` }));
    m.state.amount = '10000';
    const rr = await payR(`${m.url}/v2/remote-1`);
    check('remote: x402_pay ($0.02) and the hook ($0.01) both pass inside the $0.03 micro daily cap', mcpPay.status === 'paid' && rr.status === 200, `${mcpPay.status} ${mcpPay.reason ?? ''} / ${rr.status}`);
    let over = null;
    try { await payR(`${m.url}/v2/remote-2`, { leeway: { idempotencyKey: 'remote-2' } }); } catch (e) { over = e; }
    check('the next $0.01 through the hook: parked, because x402_pay used the shared micro budget', over instanceof G.LeewayApprovalRequired && over.outcome?.reasons?.some((r) => /micro/i.test(r)), `${over?.message}`);
    const ph = paidHits();
    const appr = await new Promise((resolve) => {
      const c = spawn(process.execPath, [SERVER_ENTRY, 'approve', over.approvalId], { env: remoteEnv, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      c.stdout.setEncoding('utf8').on('data', (d) => { out += d; });
      c.stderr.setEncoding('utf8').on('data', (d) => { out += d; });
      c.on('close', (status) => resolve({ status, out }));
    });
    check('the owner approves in the CLI (another process, the server\'s state)', appr.status === 0, appr.out.slice(-300));
    const rr2 = await payR(`${m.url}/v2/remote-2`, { leeway: { idempotencyKey: 'remote-2', approvalId: over.approvalId } });
    check('remote: the approved request is paid, once', rr2.status === 200 && paidHits() === ph + 1);
    const bSpends = spends(B_DIR);
    check('the remote ledger: 3 spends (x402_pay, hook, approved hook), the hook rows via sdk', bSpends.length === 3 && bSpends.filter((e) => e.via === 'sdk').length === 2 && !bSpends[0].via, JSON.stringify(bSpends.map((e) => [e.valueUsd, e.via ?? null])));
    const vr = text(await remote.leeway.callTool('verify_ledger', {}));
    check('remote verify_ledger ok', vr.ok === true, JSON.stringify(vr).slice(0, 200));
    check('the in-process state did not see the remote spends (separate state folder)', !spends(A_DIR).some((e) => bSpends.some((b) => b.hash && b.hash === e.hash)));
    await remote.close();
  } finally {
    child.kill();
    await new Promise((ok) => (child.exitCode != null ? ok() : child.once('exit', ok)));
    if (failed) console.log(childErr.slice(-1500));
  }
} finally {
  await leeway.close().catch(() => {});
  await m.close();
}

console.log(`\n${passed} passed, ${failed} failed`);
try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* Windows: a child may still hold a file */ }
process.exit(failed ? 1 : 0);
