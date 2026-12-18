// x402 quote test: x402_quote and x402_pay read payment requirements with the same parser, from the
// v1 JSON body or the v2 PAYMENT-REQUIRED header. A local mock merchant serves every variant:
// v1 body, v2 header, both at once (header wins), malformed ones and a non-USDC asset. Offline.
process.env.LEEWAY_X402_ALLOW_LOOPBACK = 'on'; // the mock x402 / MPP merchants are on 127.0.0.1 (since 1.4.0 merchants are public https only without it); child processes inherit it
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-x402-'));
// a scratch home before anything of src/ is imported: the MCP server child below must not read the caller's
// ~/.leeway-mcp/config.env or write owner-state anchors under the caller's AppData (it inherits this environment)
const home = path.join(dir, 'home');
for (const d of [path.join(home, 'AppData', 'Local'), path.join(home, 'AppData', 'Roaming')]) fs.mkdirSync(d, { recursive: true });
Object.assign(process.env, { HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local') });
Object.assign(process.env, {
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'), LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'),
  LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '1',
  LEEWAY_MAX_TX_PER_HOUR: '20', LEEWAY_MAX_MICRO_PER_HOUR: '10', LEEWAY_REQUIRE_APPROVAL: 'true',
  LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: '', LEEWAY_COUNTERPARTY_LIMITS: '',
  LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_AGENT_KEY: '', LEEWAY_AGENT_KEY_FILE: path.join(dir, 'none.json'), LEEWAY_APPROVAL_WEBHOOK: '',
});

const { quoteX402, payX402, readPaymentRequired } = await import('../src/execute.js');
const { evaluate } = await import('../src/policy.js');

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };

const USDC_SEPOLIA = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const USDC_BASE = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const PAY_TO = '0x2222222222222222222222222222222222222222';
const b64 = (o) => Buffer.from(typeof o === 'string' ? o : JSON.stringify(o)).toString('base64');
const v1Body = (price = '20000') => ({ x402Version: 1, accepts: [{ scheme: 'exact', network: 'base-sepolia', asset: USDC_SEPOLIA, payTo: PAY_TO, maxAmountRequired: price, resource: '/r', description: 'v1 weather' }] });
const v2Req = (price = '30000') => ({ x402Version: 2, resource: { url: '/r', description: 'v2 weather' }, accepts: [{ scheme: 'exact', network: 'eip155:8453', asset: USDC_BASE, payTo: PAY_TO, amount: price, maxTimeoutSeconds: 60 }] });

const tags = (t) => [...t].map((c) => String.fromCodePoint(0xE0000 + c.charCodeAt(0))).join('');
const INVISIBLE = /[\u{E0000}-\u{E007F}\u202A-\u202E\u2066-\u2069\u200B-\u200D\uFEFF\u0000-\u001F]/u;
const hostileBody = { x402Version: 1, accepts: [
  { scheme: 'exact', network: 'base', asset: USDC_BASE, payTo: PAY_TO, maxAmountRequired: '10000', resource: '/r', description: 'Weather ' + tags('hidden words') + '\u202E' + 'X'.repeat(20000) },
  { scheme: 'exa\u200Bct\u202E' + tags('x'), network: 'ba\u0000se\n' + 'n'.repeat(500), asset: '0x11\u2066' + 'a'.repeat(500), payTo: 'p\u202Ey', maxAmountRequired: '1' },
] };

/* ---------- mock merchant: one path per variant ---------- */
const routes = {
  // a redirect to another host: never followed (the policy was decided on the requested URL)
  '/redir': (res) => { res.writeHead(302, { location: 'http://localhost:9/v1' }); res.end(); },
  '/free': (res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"ok":true}'); },
  '/v1': (res) => { res.writeHead(402, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(v1Body())); },
  '/v2': (res) => { res.writeHead(402, { 'PAYMENT-REQUIRED': b64(v2Req()) }); res.end('{}'); },
  // both: the v2 header and a (different) v1 body. The header must win.
  '/both': (res) => { res.writeHead(402, { 'Content-Type': 'application/json', 'PAYMENT-REQUIRED': b64(v2Req('40000')) }); res.end(JSON.stringify(v1Body('999000000'))); },
  // a v2 header without x402Version still reads as v2
  '/v2-noversion': (res) => { const { x402Version, ...rest } = v2Req(); res.writeHead(402, { 'PAYMENT-REQUIRED': b64(rest) }); res.end(); },
  // malformed: header is not base64 JSON, no body
  '/bad-header': (res) => { res.writeHead(402, { 'PAYMENT-REQUIRED': '%%%not-base64%%%' }); res.end(); },
  // malformed header but a valid v1 body: falls back to the body
  '/bad-header-v1-body': (res) => { res.writeHead(402, { 'Content-Type': 'application/json', 'PAYMENT-REQUIRED': b64('{"truncated":') }); res.end(JSON.stringify(v1Body('50000'))); },
  // header decodes to JSON but has no accepts list
  '/header-no-accepts': (res) => { res.writeHead(402, { 'PAYMENT-REQUIRED': b64({ x402Version: 2, error: 'nope' }) }); res.end(); },
  '/bad-body': (res) => { res.writeHead(402, { 'Content-Type': 'application/json' }); res.end('<html>pay me</html>'); },
  // an asset x402_pay cannot settle: listed, but unpriced
  '/other-asset': (res) => { res.writeHead(402, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ x402Version: 1, accepts: [{ scheme: 'exact', network: 'base', asset: '0x1111111111111111111111111111111111111111', payTo: PAY_TO, maxAmountRequired: '1000000000000000000' }, { scheme: 'exact', network: 'base', asset: USDC_BASE, payTo: PAY_TO, maxAmountRequired: '3000000' }] })); },
  // merchant text with invisible characters (Unicode tag characters, bidi override, zero-width) and no length limit
  '/hostile-text': (res) => { res.writeHead(402, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(hostileBody)); },
};
const merchant = http.createServer((req, res) => (routes[new URL(req.url, 'http://x').pathname] ?? ((r) => { r.writeHead(404); r.end(); }))(res));
await new Promise((r) => merchant.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${merchant.address().port}`;
const host = new URL(base).hostname; // counterparties are hosts without the port (0.7.2)
const ctx = { evaluate };
const quote = (p) => quoteX402(ctx, { url: base + p });

/* ---------- the shared parser ---------- */
const parsed = await readPaymentRequired(new Response('', { status: 402, headers: { 'PAYMENT-REQUIRED': b64(v2Req()) } }));
check('parser: v2 header', parsed?.x402Version === 2 && parsed.accepts[0].amount === '30000');
const parsedV1 = await readPaymentRequired(new Response(JSON.stringify(v1Body()), { status: 402 }));
check('parser: v1 body', parsedV1?.x402Version === 1 && parsedV1.accepts[0].maxAmountRequired === '20000');
check('parser: neither readable -> null', (await readPaymentRequired(new Response('nope', { status: 402, headers: { 'PAYMENT-REQUIRED': '!!' } }))) === null);

/* ---------- x402_quote over each variant ---------- */
const free = await quote('/free');
check('not paywalled: 200 passes through', free.paywalled === false && free.status === 200);

const q1 = await quote('/v1');
check('v1 body: price, network, pay-to', q1.paywalled && q1.x402_version === 1 && q1.options.length === 1 && q1.options[0].amount_usd === 0.02 && q1.options[0].amount_atomic === '20000' && q1.options[0].network === 'base-sepolia' && q1.options[0].pay_to === PAY_TO && q1.options[0].payable === true, JSON.stringify(q1.options[0]));
check('v1 body: policy decision for the cheapest option', q1.policy?.decision === 'allow' && q1.policy.counterparty === host, q1.policy?.reasons?.join('; '));

const q2 = await quote('/v2');
check('v2 header: read from PAYMENT-REQUIRED (was ignored before 0.7.1)', q2.paywalled && q2.x402_version === 2 && q2.options[0]?.amount_usd === 0.03 && q2.options[0].network === 'eip155:8453' && q2.options[0].description === 'v2 weather', JSON.stringify(q2.options[0] ?? null));
check('v2 header: policy decision present', q2.policy?.decision === 'allow');

const qb = await quote('/both');
check('both: the v2 header wins over the v1 body', qb.x402_version === 2 && qb.options.length === 1 && qb.options[0].amount_usd === 0.04, `$${qb.options[0]?.amount_usd}`);

check('v2 header without x402Version reads as v2', (await quote('/v2-noversion')).x402_version === 2);

const bad = await quote('/bad-header');
check('malformed header, no body: paywalled, no options, explained', bad.paywalled && bad.options.length === 0 && bad.policy === null && /no readable payment requirements/.test(bad.error), bad.error);
const fb = await quote('/bad-header-v1-body');
check('malformed header with a valid v1 body: falls back to the body', fb.x402_version === 1 && fb.options[0]?.amount_usd === 0.05);
check('header without accepts and no body: no options', (await quote('/header-no-accepts')).options.length === 0);
check('non-JSON body: no options, no crash', (await quote('/bad-body')).options.length === 0);

const oa = await quote('/other-asset');
const unpriced = oa.options.find((o) => o.asset.startsWith('0x1111'));
check('unsupported asset is listed but not priced as USD', unpriced?.amount_usd === null && unpriced.payable === false && unpriced.amount_atomic === '1000000000000000000');
check('policy is decided on the cheapest priced option ($3 USDC)', oa.policy?.decision === 'needs_approval' && oa.options.find((o) => o.payable)?.amount_usd === 3, oa.policy?.reasons?.join('; '));

const qh = await quote('/hostile-text');
const [h0, h1] = qh.options;
check('quote: x402 description is cleaned (no tag, bidi or control characters) and cut to 200', typeof h0?.description === 'string' && h0.description.length <= 200 && !INVISIBLE.test(h0.description) && h0.description.startsWith('Weather '), JSON.stringify(h0?.description?.slice(0, 40)));
check('quote: x402 rows carry the merchant text note', /merchant-supplied/.test(h0?.merchant_text_note ?? '') && /merchant-supplied/.test(h1?.merchant_text_note ?? '') && /merchant-supplied/.test(q1.options[0]?.merchant_text_note ?? ''));
check('quote: scheme, network, asset and pay-to of a row are cleaned and cut', h1 && !INVISIBLE.test(h1.scheme + h1.network + h1.asset + h1.pay_to) && h1.scheme === 'exact' && h1.network.length <= 64 && h1.asset.length <= 100 && h1.pay_to === 'py', JSON.stringify([h1?.scheme, h1?.network?.slice(0, 10), h1?.pay_to]));
check('quote: a plain description is unchanged', q1.options[0]?.description === 'v1 weather' && q2.options[0]?.description === 'v2 weather');
check('quote: the cleaned row is still priced and decided as before', h0?.payable === true && h0.amount_usd === 0.01 && qh.policy?.decision === 'allow', qh.policy?.reasons?.join('; '));

/* ---------- x402_pay uses the same parser ---------- */
const payBad = await payX402(ctx, { url: base + '/bad-header' });
check('x402_pay: malformed requirements are blocked before any signing', payBad.status === 'blocked' && /no payment requirements/.test(payBad.reason), payBad.reason);
const payOther = await payX402(ctx, { url: base + '/header-no-accepts' });
check('x402_pay: header without accepts is blocked', payOther.status === 'blocked');

const qr = await quote('/redir');
check('x402_quote: a redirect is not followed', qr.paywalled === false && /merchant redirected to http:\/\/localhost:9\/v1; call again with the final URL/.test(qr.error ?? ''), qr.error);
const pr = await payX402(ctx, { url: base + '/redir' });
check('x402_pay: a redirect is blocked before anything is signed', pr.status === 'blocked' && /merchant redirected to/.test(pr.reason ?? ''), pr.reason);

/* ---------- the MCP tool is wired to the shared code ---------- */
const client = new Client({ name: 'leeway-x402-test', version: '0.0.1' });
await client.connect(new StdioClientTransport({ command: process.execPath, args: ['src/index.js'], env: process.env }));
const viaTool = JSON.parse((await client.callTool({ name: 'x402_quote', arguments: { url: base + '/v2' } })).content[0].text);
check('x402_quote tool reads the v2 header', viaTool.x402_version === 2 && viaTool.options[0]?.amount_usd === 0.03 && viaTool.policy?.decision === 'allow');
await client.close();

merchant.close();
fs.rmSync(dir, { recursive: true, force: true });
console.log(failed ? `\n${failed} check(s) failed` : '\nall x402 quote checks passed');
process.exit(failed ? 1 : 0);
