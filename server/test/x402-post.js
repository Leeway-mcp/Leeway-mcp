// x402 POST bodies (1.10 preview, LEEWAY_X402_POST=preview, src/x402-post.js). A local mock merchant on 127.0.0.1 sells
// only on POST with a JSON body and x402 v2 "exact" (EIP-3009, USDC on Base Sepolia); Leeway reaches it through its real
// guarded fetch (LEEWAY_X402_ALLOW_LOOPBACK=on), so the method, the bytes, the content type and the redirect rules are
// the ones a public merchant would see. Covered: the request normaliser; flag off = tool list unchanged and POST refused;
// session-covered POST payments; a held POST approved and paid with the same body; a different body after approval
// refused; a redirect on the unpaid or the paid POST never followed (no method change, nothing re-sent); the body cap;
// never a second paid POST; the ledger entry carries the method and the body digest; the idempotency key binds the body.
// Offline: test/fixtures/chain-stub.mjs answers the token reads; nothing is broadcast, no real key, no mainnet.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { generatePrivateKey } from 'viem/accounts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-x402post-'));
const home = path.join(dir, 'home');
for (const d of [path.join(home, 'AppData', 'Local'), path.join(home, 'AppData', 'Roaming')]) fs.mkdirSync(d, { recursive: true });
Object.assign(process.env, { HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local') });
Object.assign(process.env, {
  LEEWAY_CONFIG: 'none', LEEWAY_UNKEYED_OWNER: 'agent-can-approve', LEEWAY_MPP: 'off', LEEWAY_X402_INDEX: '', LEEWAY_POLICY_FILE: '',
  LEEWAY_X402_ALLOW_LOOPBACK: 'on', LEEWAY_X402_POST: 'preview',
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'), LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_INTENTS: path.join(dir, 'intents.json'),
  LEEWAY_IDEMPOTENCY: path.join(dir, 'idempotency'), LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_OWNER_PUBKEY: '',
  LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '0.001',
  LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', LEEWAY_REQUIRE_APPROVAL: 'true',
  LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: '', LEEWAY_COUNTERPARTY_LIMITS: '', LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_APPROVAL_WEBHOOK: '',
  LEEWAY_AGENT_KEY: generatePrivateKey(), LEEWAY_AGENT_KEY_FILE: path.join(dir, 'none.json'), LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_ACCOUNT: 'eoa',
  LEEWAY_AGENTS: '', LEEWAY_AGENTS_FILE: '', LEEWAY_AGENT_ID: '', LEEWAY_TOOLS: '', LEEWAY_PROFILE: '',
});
for (const k of Object.keys(process.env)) if (k.startsWith('LEEWAY_RADAR') || k.startsWith('LEEWAY_INTENT_') || k.startsWith('LEEWAY_SESSION_') || k.startsWith('LEEWAY_GRANT_MAX') || k === 'STUB_TOKEN_VERSION') delete process.env[k];
process.env.LEEWAY_SESSION_HTTP_LOOPBACK = 'on'; // budget sessions cover the plain-http loopback merchant (tests only)

await import('./fixtures/chain-stub.mjs');
const { merchantTransport } = await import('../src/outbound.js');
merchantTransport.fetch = null; // the real guarded fetch to the loopback merchant below (the stub keeps answering the chain)
const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
const X = await import('../src/x402-post.js');
const { payX402, quoteX402 } = await import('../src/execute.js');
const { createSession, stopSpending, resumeSpending } = await import('../src/policy.js');
const { decide, getApprovalRecord } = await import('../src/approvals.js');
const { contextFor, createServer } = await import('../src/tools.js');

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const why = (r) => `${r?.status} ${r?.reason ?? ''} ${(r?.reasons ?? []).join('; ')}`.trim().slice(0, 300);
const sha = (s) => createHash('sha256').update(s).digest('hex');
const lines = () => (fs.existsSync(path.join(dir, 'ledger.jsonl')) ? fs.readFileSync(path.join(dir, 'ledger.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const spends = () => lines().filter((e) => e.valueUsd != null && e.tool === 'x402');

/* ---------------- the request normaliser ---------------- */
{
  const get = X.x402Request({});
  check('no method, body or content type: a GET exactly as in 1.9.0', get.post === false && get.method === 'GET' && !get.error);
  check('flag off: method POST is refused (never silently sent as a GET)', /disabled/.test(X.x402Request({ method: 'POST', body: {} }, { enabled: false }).error ?? ''));
  check('flag off: even method GET as an argument is refused', /disabled/.test(X.x402Request({ method: 'GET' }, { enabled: false }).error ?? ''));
  check('method other than GET / POST refused', /GET or POST/.test(X.x402Request({ method: 'PUT', body: 'x' }).error ?? '') && /GET or POST/.test(X.x402Request({ method: 'post' }).error ?? ''));
  check('a body without method POST refused', /need method "POST"/.test(X.x402Request({ body: { a: 1 } }).error ?? ''));
  check('GET with a body refused', /carries no body/.test(X.x402Request({ method: 'GET', body: 'x' }).error ?? ''));
  const a = X.x402Request({ method: 'POST', body: { prompt: 'cat', model: 'flux', n: 1, opts: { z: true, a: null } } });
  const b = X.x402Request({ method: 'POST', body: { opts: { a: null, z: true }, n: 1, model: 'flux', prompt: 'cat' } });
  check('object body: canonical JSON (keys sorted), application/json', a.bytes.toString() === '{"model":"flux","n":1,"opts":{"a":null,"z":true},"prompt":"cat"}' && a.contentType === 'application/json', a.bytes?.toString());
  check('the same object in another key order: the same bytes and digest', a.digest === b.digest && a.digest === sha(a.bytes));
  const s = X.x402Request({ method: 'POST', body: '{"b":1, "a":2}' });
  check('a JSON string body is sent as it is (not re-serialised)', s.bytes.toString() === '{"b":1, "a":2}' && s.digest === sha('{"b":1, "a":2}'));
  check('a string that is not JSON with content type application/json is refused', /not JSON/.test(X.x402Request({ method: 'POST', body: 'hello' }).error ?? ''));
  check('a text/plain string is accepted', X.x402Request({ method: 'POST', body: 'hello', contentType: 'text/plain' }).contentType === 'text/plain');
  check('a content type off the list (multipart) is refused', /must be one of/.test(X.x402Request({ method: 'POST', body: 'x', contentType: 'multipart/form-data' }).error ?? ''));
  check('an object body with content type text/plain is refused', /sent as JSON/.test(X.x402Request({ method: 'POST', body: { a: 1 }, contentType: 'text/plain' }).error ?? ''));
  check('an array body is refused (object or string only)', /JSON object or a string/.test(X.x402Request({ method: 'POST', body: [1, 2] }).error ?? ''));
  let deep = {}; const root = deep; for (let i = 0; i < 40; i++) { deep.x = {}; deep = deep.x; }
  check('nesting deeper than 32 refused', /nests deeper/.test(X.x402Request({ method: 'POST', body: root }).error ?? ''));
  check('a "__proto__" key refused', /__proto__/.test(X.x402Request({ method: 'POST', body: JSON.parse('{"__proto__":{"x":1}}') }).error ?? ''));
  check('a lone surrogate refused', /lone surrogate/.test(X.x402Request({ method: 'POST', body: 'a\ud800b', contentType: 'text/plain' }).error ?? ''));
  const atCap = X.x402Request({ method: 'POST', body: 'x'.repeat(X.POST_BODY_MAX_BYTES), contentType: 'text/plain' });
  const overCap = X.x402Request({ method: 'POST', body: 'x'.repeat(X.POST_BODY_MAX_BYTES + 1), contentType: 'text/plain' });
  check(`body cap: ${X.POST_BODY_MAX_BYTES} bytes pass, one more is refused`, atCap.post && atCap.size === X.POST_BODY_MAX_BYTES && new RegExp(`at most ${X.POST_BODY_MAX_BYTES}\\b`).test(overCap.error ?? ''), overCap.error);
  const multi = X.x402Request({ method: 'POST', body: 'é'.repeat(X.POST_BODY_MAX_BYTES / 2 + 1), contentType: 'text/plain' });
  check('the cap counts UTF-8 bytes, not characters', /at most/.test(multi.error ?? ''));
  check('the card shows at most 4096 characters, the size counts all bytes', atCap.shown.length === X.BODY_SHOWN_MAX && atCap.size === X.POST_BODY_MAX_BYTES);
  const e = X.x402Request({ method: 'POST' });
  check('POST without a body: empty bytes, no content type', e.post && e.size === 0 && e.contentType === null && e.digest === sha(''));
  check('GET adds nothing to the approval parameters or the ledger entry (1.9.0 hashes unchanged)', JSON.stringify(X.requestParams(get)) === '{}' && JSON.stringify(X.requestMeta(get)) === '{}' && JSON.stringify(X.requestInit(get)) === JSON.stringify({ headers: { Accept: 'application/json' } }));
}

/* ---------------- the mock merchant: POST + JSON body + x402 v2 exact ---------------- */
const USDC_BS = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const PAY_TO = '0x2222222222222222222222222222222222222222';
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64');
const unb64 = (s) => { try { return JSON.parse(Buffer.from(s, 'base64').toString('utf8')); } catch { return null; } };
const seen = []; // every request: { path, method, ct, body, paid }
const merchant = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const u = new URL(req.url, 'http://x');
    const body = Buffer.concat(chunks).toString('utf8');
    const sig = req.headers['payment-signature'];
    seen.push({ path: u.pathname, method: req.method, ct: req.headers['content-type'] ?? null, body, paid: Boolean(sig) });
    const price = u.searchParams.get('price') ?? '20000';
    if (u.pathname === '/target') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"target":"reached"}'); return; }
    if (u.pathname === '/redir303') { res.writeHead(303, { location: '/target' }); res.end(); return; }
    if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }); res.end(); return; }
    // JSON is read from application/json, and (leniently, like some real servers) from text/plain
    if (!['application/json', 'text/plain'].includes(req.headers['content-type'])) { res.writeHead(415); res.end(); return; }
    let parsed;
    try { parsed = JSON.parse(body); } catch { res.writeHead(400); res.end('{"error":"json"}'); return; }
    if (!parsed || typeof parsed.prompt !== 'string') { res.writeHead(400); res.end('{"error":"prompt"}'); return; }
    if (!sig) {
      const accepts = [{ scheme: 'exact', network: 'eip155:84532', amount: price, asset: USDC_BS, payTo: PAY_TO, maxTimeoutSeconds: 60, extra: { name: 'USDC', version: '2' } }];
      res.writeHead(402, { 'PAYMENT-REQUIRED': b64({ x402Version: 2, resource: { url: `http://${req.headers.host}${u.pathname}`, description: 'one image', mimeType: 'application/json' }, accepts }) });
      res.end('{}');
      return;
    }
    const p = unb64(sig);
    if (u.pathname === '/paid307') { res.writeHead(307, { location: '/target' }); res.end(); return; }
    if (u.pathname === '/paid500') { res.writeHead(500); res.end('{"error":"busy"}'); return; }
    const ok = p?.x402Version === 2 && p.accepted?.scheme === 'exact' && p.payload?.authorization?.value === price && p.payload?.authorization?.to?.toLowerCase() === PAY_TO;
    res.writeHead(ok ? 200 : 402, { 'content-type': 'application/json', ...(ok && { 'PAYMENT-RESPONSE': b64({ success: true, transaction: '0x' + 'cd'.repeat(32), network: 'eip155:84532' }) }) });
    res.end(JSON.stringify(ok ? { image: `img-for-${parsed.prompt}` } : { error: 'bad payment' }));
  });
});
await new Promise((r) => merchant.listen(0, '127.0.0.1', r));
const port = merchant.address().port;
const base = `http://127.0.0.1:${port}`;
process.env.LEEWAY_X402_POST_HOSTS = `127.0.0.1:${port}`; // the owner lists the merchant for POST (red team F3)
const ctx = { ...contextFor(null), addressSecurity: async () => ({ cybercrime: '0', phishing_activities: '0', contract_address: '0' }) };
const pay = (p, extra = {}) => payX402(ctx, { url: base + p, ...extra });
const hits = (p, paid) => seen.filter((s) => s.path === p && (paid == null || s.paid === paid)).length;

/* ---------------- flag off: the tool list is unchanged ---------------- */
async function toolsWith(flag) {
  const before = process.env.LEEWAY_X402_POST;
  if (flag == null) delete process.env.LEEWAY_X402_POST; else process.env.LEEWAY_X402_POST = flag;
  try {
    const server = createServer({});
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(b);
    const client = new Client({ name: 'x402-post-test', version: '0.0.1' });
    await client.connect(a);
    const { tools } = await client.listTools();
    return { tools, client, close: async () => { await client.close(); await server.close(); } };
  } finally { process.env.LEEWAY_X402_POST = before; }
}
{
  const off = await toolsWith(null);
  const on = await toolsWith('preview');
  const props = (t, n) => Object.keys(t.tools.find((x) => x.name === n)?.inputSchema?.properties ?? {}).sort().join(',');
  check(`flag off and on: the same tools (${off.tools.length})`, off.tools.length === on.tools.length && off.tools.map((t) => t.name).join() === on.tools.map((t) => t.name).join(), String(off.tools.length));
  // 1.13: x402_pay takes max_response_chars whatever the preview (the response cap, GET included)
  check('flag off: x402_pay and x402_quote take no method, body or content_type', props(off, 'x402_pay') === 'approval_id,idempotency_key,max_response_chars,max_usd,url' && props(off, 'x402_quote') === 'url', `${props(off, 'x402_pay')} | ${props(off, 'x402_quote')}`);
  check('flag off: no tool description mentions POST bodies', !off.tools.some((t) => /x402 POST/.test(t.description ?? '')));
  check('flag on: x402_pay and x402_quote take method, body, content_type', props(on, 'x402_pay') === 'approval_id,body,content_type,idempotency_key,max_response_chars,max_usd,method,url' && props(on, 'x402_quote') === 'body,content_type,method,url', `${props(on, 'x402_pay')} | ${props(on, 'x402_quote')}`);
  check('flag on: every other tool schema is unchanged', off.tools.filter((t) => !/^x402_(pay|quote)$/.test(t.name)).every((t) => JSON.stringify(t) === JSON.stringify(on.tools.find((x) => x.name === t.name))));
  // the idempotency key binds the body (S39): the same key with another body is refused as "outcome unknown", never run
  const call = async (args) => JSON.parse((await on.client.callTool({ name: 'x402_pay', arguments: args })).content[0].text);
  const n0 = seen.length;
  const k1 = await call({ url: `${base}/gen?price=900`, method: 'POST', body: { prompt: 'idem' }, idempotency_key: 'post-key-1' });
  const k2 = await call({ url: `${base}/gen?price=900`, method: 'POST', body: { prompt: 'other' }, idempotency_key: 'post-key-1' });
  check('MCP tool (flag on): a POST inside the micro-allowance is paid', k1.status === 'paid' && k1.method === 'POST', why(k1));
  check('idempotency: the same key with another body is refused and sends nothing', k2.status === 'blocked' && /idempotency|other arguments|different/i.test(JSON.stringify(k2)) && seen.length === n0 + 2, `${why(k2)} · ${seen.length - n0} requests`);
  await off.close(); await on.close();
}
{
  delete process.env.LEEWAY_X402_POST;
  const n0 = seen.length;
  const r = await pay('/gen', { method: 'POST', body: { prompt: 'x' } });
  check('flag off: payX402 with method POST is blocked before anything is requested', r.status === 'blocked' && /disabled/.test(r.reason) && seen.length === n0, why(r));
  const g = await pay('/gen');
  check('flag off: a plain call is a GET, as in 1.9.0 (the POST-only merchant answers 405: free, nothing paid)', g.status === 'free' && g.http_status === 405 && seen.at(-1).method === 'GET', why(g));
  process.env.LEEWAY_X402_POST = 'preview';
}

/* ---------------- quote ---------------- */
{
  const q = await quoteX402(ctx, { url: `${base}/gen?price=30000`, method: 'POST', body: { prompt: 'q' } });
  check('x402_quote with POST: the 402 is read and priced, the digest shown', q.paywalled && q.method === 'POST' && q.body_sha256 === sha('{"prompt":"q"}') && q.options[0]?.amount_usd === 0.03, JSON.stringify({ s: q.status, m: q.method, o: q.options?.[0]?.amount_usd }));
  check('x402_quote sent a POST with the JSON body and content type', seen.at(-1).method === 'POST' && seen.at(-1).body === '{"prompt":"q"}' && seen.at(-1).ct === 'application/json' && !seen.at(-1).paid);
  const qg = await quoteX402(ctx, { url: `${base}/gen` });
  check('x402_quote without method: GET (405 from a POST-only merchant)', qg.status === 405 && qg.paywalled === false);
}

/* ---------------- session-covered POST payments ---------------- */
const host = `127.0.0.1:${port}`;
const s = createSession({ merchants: [host], budgetUsd: 0.1, perPaymentUsd: 0.03, hours: 1, maxPayments: 5 });
{
  const r1 = await pay('/gen?price=20000', { method: 'POST', body: { prompt: 'fox', size: '512' } });
  check('session: a $0.02 POST is covered by the session and paid', r1.status === 'paid' && r1.approved_by === `session:${s.id}` && r1.method === 'POST' && r1.body?.includes('img-for-fox'), why(r1));
  const unpaid = seen.at(-2), paid = seen.at(-1);
  check('the unpaid and the paid request are the same POST, bytes and content type', unpaid.method === 'POST' && paid.method === 'POST' && unpaid.body === paid.body && paid.body === '{"prompt":"fox","size":"512"}' && paid.ct === 'application/json' && !unpaid.paid && paid.paid);
  const e = spends().at(-1);
  check('ledger: the spend records method POST and the SHA-256 of the body sent', e?.httpMethod === 'POST' && e.bodyDigest === sha('{"prompt":"fox","size":"512"}') && e.session === s.id && e.valueUsd === 0.02, JSON.stringify({ m: e?.httpMethod, d: e?.bodyDigest?.slice(0, 8), s: e?.session }));
  check('ledger: never the body itself', !JSON.stringify(lines()).includes('"fox"') && !JSON.stringify(lines()).includes('img-for'));
  const r2 = await pay('/gen?price=20000', { method: 'POST', body: { prompt: 'owl' } });
  check('session: a second POST with another body is covered too (the session prices the merchant, not the body)', r2.status === 'paid' && r2.approved_by === `session:${s.id}`, why(r2));
}

/* ---------------- held POST: approval, then paid with the same body ---------------- */
let approvedId;
{
  const body = { prompt: 'lighthouse at dusk', model: 'flux-schnell', steps: 4 };
  const r = await pay('/gen?price=50000', { method: 'POST', body });
  check('a $0.05 POST above the session\'s per-payment cap is parked for the owner', r.status === 'pending_approval' && r.approval_id, why(r));
  approvedId = r.approval_id;
  const a = getApprovalRecord(approvedId);
  const canon = '{"model":"flux-schnell","prompt":"lighthouse at dusk","steps":4}', want = sha(canon), size = Buffer.byteLength(canon);
  check('approval card: the summary names the method, the size and the digest', new RegExp(` for POST http\\S+ \\(body ${size} bytes application/json, sha256 ${want.slice(0, 12)}…${want.slice(-4)}\\)`).test(a?.summary ?? ''), a?.summary);
  check('approval card: the body is shown (Arguments) with its full size, and a warning carries the full digest', a?.details?.arguments === canon && a.details.arguments_bytes === size && a.details.warnings.some((w) => w.includes(want)), JSON.stringify(a?.details));
  decide(approvedId, 'approve', 'test');
  const n0 = hits('/gen', true);
  // the agent sends the same body again, keys in another order: the same canonical bytes, the same digest
  const p = await pay('/gen?price=50000', { method: 'POST', body: { steps: 4, model: 'flux-schnell', prompt: 'lighthouse at dusk' }, approvalId: approvedId });
  check('approved: paid with the same body (another key order is the same canonical body)', p.status === 'paid' && p.approved_by === approvedId && p.body_sha256 === want && hits('/gen', true) === n0 + 1, why(p));
  check('approved: the paid POST carried exactly the approved bytes', seen.at(-1).paid && sha(seen.at(-1).body) === want);
  const e = spends().at(-1);
  check('ledger: the approved spend records the approval, the method and the digest', e?.approval === approvedId && e.httpMethod === 'POST' && e.bodyDigest === want, JSON.stringify({ a: e?.approval, m: e?.httpMethod }));
  const again = await pay('/gen?price=50000', { method: 'POST', body, approvalId: approvedId });
  check('the approval is single use: the same call again does not pay twice', again.status !== 'paid' && hits('/gen', true) === n0 + 1, why(again));
}

/* ---------------- a different body after approval is refused ---------------- */
{
  const r = await pay('/gen?price=50000', { method: 'POST', body: { prompt: 'a small boat' } });
  check('second held POST parked', r.status === 'pending_approval', why(r));
  decide(r.approval_id, 'approve', 'test');
  const paidBefore = hits('/gen', true);
  const swapped = await pay('/gen?price=50000', { method: 'POST', body: { prompt: 'a small boat', n: 50 }, approvalId: r.approval_id });
  check('another body with the approval: refused, nothing signed or paid', swapped.status === 'blocked' && /different parameters/.test(swapped.reason ?? '') && hits('/gen', true) === paidBefore, why(swapped));
  const asText = await pay('/gen?price=50000', { method: 'POST', body: '{"prompt":"a small boat"}', contentType: 'text/plain', approvalId: r.approval_id });
  check('the same bytes under another content type: refused (the content type is bound too)', asText.status === 'blocked' && /different parameters/.test(asText.reason ?? '') && hits('/gen', true) === paidBefore, why(asText));
  const asGet = await pay('/gen?price=50000', { approvalId: r.approval_id });
  check('the approved POST used as a GET: not paid (405, free)', asGet.status === 'free' && hits('/gen', true) === paidBefore, why(asGet));
  const same = await pay('/gen?price=50000', { method: 'POST', body: { prompt: 'a small boat' }, approvalId: r.approval_id });
  check('the approval still pays its own body afterwards (the refusals did not use it)', same.status === 'paid' && hits('/gen', true) === paidBefore + 1, why(same));
}

/* ---------------- redirects: never followed, the method never changes ---------------- */
{
  const t0 = hits('/target');
  const r = await pay('/redir303', { method: 'POST', body: { prompt: 'x' } });
  check('a 303 on the unpaid POST: refused, nothing signed, the target (as a GET) never requested', r.status === 'blocked' && /redirect/.test(r.reason ?? '') && hits('/target') === t0, why(r));
  const sp = spends().length;
  const r2 = await pay('/paid307?price=20000', { method: 'POST', body: { prompt: 'y' } });
  check('a 307 on the paid POST: not followed, the body and the authorization never reach the target', r2.status === 'payment_failed' && /redirect/.test(r2.reason ?? '') && hits('/target') === t0, why(r2));
  const e = spends().at(-1);
  check('the redirected paid POST is recorded as a failed spend with its method and digest (it may still settle)', spends().length === sp + 1 && e.outcome === 'failed' && e.httpMethod === 'POST' && e.bodyDigest === sha('{"prompt":"y"}'), JSON.stringify({ o: e?.outcome, m: e?.httpMethod }));
  const q = await quoteX402(ctx, { url: base + '/redir303', method: 'POST', body: { prompt: 'x' } });
  check('x402_quote: a 303 on POST is refused too', q.status === 'blocked' && /redirect/.test(q.error ?? '') && hits('/target') === t0, q.error);
}

/* ---------------- never a second paid POST ---------------- */
{
  const n0 = hits('/paid500', true);
  const r = await pay('/paid500?price=20000', { method: 'POST', body: { prompt: 'z' } });
  check('a 500 on the paid POST: payment_failed, recorded, and the paid POST is sent exactly once', r.status === 'payment_failed' && hits('/paid500', true) === n0 + 1 && spends().at(-1).outcome === 'failed', why(r));
}

/* ---------------- the body cap and other refusals before any request ---------------- */
{
  const n0 = seen.length;
  const big = await pay('/gen', { method: 'POST', body: { prompt: 'p'.repeat(X.POST_BODY_MAX_BYTES) } });
  check('a body over the cap: blocked, nothing requested', big.status === 'blocked' && new RegExp(`at most ${X.POST_BODY_MAX_BYTES}\\b`).test(big.reason ?? '') && seen.length === n0, why(big));
  const mpp = await pay('/gen', { method: 'POST', body: { prompt: 'p' }, protocol: 'mpp' });
  check('POST with protocol mpp: blocked, nothing requested (POST is x402 only)', mpp.status === 'blocked' && /x402 only/.test(mpp.reason ?? '') && seen.length === n0, why(mpp));
  stopSpending({ by: 'test', reason: 'x402 post test' });
  const stopped = await pay('/gen', { method: 'POST', body: { prompt: 'p' } });
  const qs = await quoteX402(ctx, { url: base + '/gen', method: 'POST', body: { prompt: 'p' } });
  check('spending stopped: no POST is sent (pay or quote)', stopped.status === 'blocked' && /POST was not sent/.test(stopped.reason ?? '') && qs.status === 'blocked' && seen.length === n0, why(stopped));
  resumeSpending({ by: 'test' });
  const free = await pay('/target', { method: 'POST', body: { prompt: 'p' } });
  check('a POST the merchant answers without 402: returned as free (nothing paid), method shown', free.status === 'free' && free.method === 'POST' && free.http_status === 200, why(free));
}

/* ---------------- GET payments are unchanged ---------------- */
{
  const gets = spends().filter((e) => !e.httpMethod);
  check('no GET or 1.9.0-shaped entry carries POST fields', lines().every((e) => (e.httpMethod == null || e.httpMethod === 'POST') && (e.bodyDigest == null || e.httpMethod === 'POST')) && gets.length === 0);
}

merchant.close();
fs.rmSync(dir, { recursive: true, force: true });
if (failed) { console.log(`\n${failed} x402 POST check(s) failed`); process.exit(1); }
console.log('\nall x402 POST checks passed');
process.exit(0);
