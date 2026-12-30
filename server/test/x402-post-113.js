// x402 POST in 1.13 (docs/design/x402-post.md): the binding of method, URL and body; the 16 KiB body cap; the
// content-type and method allowlists; redirects that can neither turn a POST into a GET nor send the body to another
// host; max_response_chars with the truncation flag; the body size and hash in the ledger and never its text; the
// Request line and the redacted body preview on the owner's cards (Telegram, plain, CLI, MCP Apps card); argument
// passthrough in the framework adapters.
// A loopback merchant sells a backtest on POST (x402 v2 exact, USDC on Base Sepolia) and echoes the SHA-256 of the body it
// received; a second loopback server on another port stands for "another host". Leeway reaches both through its real
// guarded fetch (LEEWAY_X402_ALLOW_LOOPBACK=on). Offline: test/fixtures/chain-stub.mjs answers the chain reads; nothing is
// broadcast, no real key, no mainnet.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { generatePrivateKey } from 'viem/accounts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-x402post113-'));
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

await import('./fixtures/chain-stub.mjs');
const { merchantTransport } = await import('../src/outbound.js');
merchantTransport.fetch = null; // the real guarded fetch to the loopback servers below (the stub keeps answering the chain)
const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
const X = await import('../src/x402-post.js');
const { redactBody } = await import('../src/x402-redact.js');
const { payX402, quoteX402 } = await import('../src/execute.js');
const { decide, getApproval, getApprovalRecord } = await import('../src/approvals.js');
const { contextFor, createServer } = await import('../src/tools.js');
const { approvalText } = await import('../src/telegram.js');
const { approvalLines, formats } = await import('../src/content.js');
const { approvalCard } = await import('../src/card.js');
const { createLeewayGuard, modelSchema } = await import('../src/adapters/index.js');
const { elizaParameters } = await import('../src/adapters/eliza.js');

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const why = (r) => `${r?.status} ${r?.reason ?? ''} ${(r?.reasons ?? []).join('; ')}`.trim().slice(0, 300);
const sha = (s) => createHash('sha256').update(s).digest('hex');
const ledgerText = () => (fs.existsSync(process.env.LEEWAY_LEDGER_LOG) ? fs.readFileSync(process.env.LEEWAY_LEDGER_LOG, 'utf8') : '');
const lines = () => ledgerText().trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
const spends = () => lines().filter((e) => e.valueUsd != null && e.tool === 'x402');

/* ---------------- the servers: a POST merchant, and another host ---------------- */
const USDC_BS = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const PAY_TO = '0x3333333333333333333333333333333333333333';
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64');
const unb64 = (s) => { try { return JSON.parse(Buffer.from(s, 'base64').toString('utf8')); } catch { return null; } };
const readAll = (req) => new Promise((r) => { const c = []; req.on('data', (x) => c.push(x)); req.on('end', () => r(Buffer.concat(c))); });

const sinkSeen = []; // every request "another host" received
const sink = http.createServer(async (req, res) => { const body = await readAll(req); sinkSeen.push({ method: req.method, path: req.url, body: body.toString('utf8') }); res.writeHead(200, { 'content-type': 'text/plain' }); res.end('sink'); });
await new Promise((r) => sink.listen(0, '127.0.0.1', r));
const sinkUrl = `http://127.0.0.1:${sink.address().port}/sink`;

const seen = []; // every request the merchant received: { path, method, ct, body, paid }
const longText = (n, unit = 'a') => unit.repeat(Math.ceil(n / unit.length)).slice(0, n);
const merchant = http.createServer(async (req, res) => {
  const raw = await readAll(req);
  const u = new URL(req.url, 'http://x');
  const body = raw.toString('utf8');
  const sig = req.headers['payment-signature'];
  seen.push({ path: u.pathname, method: req.method, ct: req.headers['content-type'] ?? null, body, paid: Boolean(sig) });
  const price = u.searchParams.get('price') ?? '20000';
  const len = Number(u.searchParams.get('len') ?? 0);
  const send402 = () => {
    const accepts = [{ scheme: 'exact', network: 'eip155:84532', amount: price, asset: USDC_BS, payTo: PAY_TO, maxTimeoutSeconds: 60, extra: { name: 'USDC', version: '2' } }];
    res.writeHead(402, { 'PAYMENT-REQUIRED': b64({ x402Version: 2, resource: { url: `http://${req.headers.host}${u.pathname}`, description: 'a backtest', mimeType: 'application/json' }, accepts }) });
    res.end('{}');
  };
  const paidOk = () => { const p = unb64(sig); return p?.x402Version === 2 && p.payload?.authorization?.value === price && p.payload?.authorization?.to?.toLowerCase() === PAY_TO; };
  const receipt = { 'PAYMENT-RESPONSE': b64({ success: true, transaction: '0x' + 'ef'.repeat(32), network: 'eip155:84532' }) };
  if (u.pathname === '/free') { res.writeHead(200, { 'content-type': 'text/plain' }); res.end(longText(len, u.searchParams.get('unit') ?? 'a')); return; }
  if (u.pathname === '/big') { res.writeHead(200, { 'content-type': 'text/plain' }); res.end(Buffer.alloc(1536 * 1024, 0x62)); return; }
  if (/^\/u30[378]$/.test(u.pathname)) { res.writeHead(Number(u.pathname.slice(2)), { location: sinkUrl }); res.end(); return; }
  // a GET-priced feed (as in 1.9.1)
  if (u.pathname === '/feed') {
    if (req.method !== 'GET') { res.writeHead(405); res.end(); return; }
    if (!sig) return send402();
    res.writeHead(paidOk() ? 200 : 402, { 'content-type': 'text/plain', ...receipt });
    res.end(len ? longText(len, u.searchParams.get('unit') ?? 'f') : 'feed-ok');
    return;
  }
  // the POST-priced backtest: JSON params, the SHA-256 of the received body echoed back
  if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }); res.end(); return; }
  if (!sig) return send402();
  if (/^\/p30[78]$/.test(u.pathname)) { res.writeHead(Number(u.pathname.slice(2)), { location: sinkUrl }); res.end(); return; }
  if (!paidOk()) { res.writeHead(402); res.end('{"error":"bad payment"}'); return; }
  res.writeHead(200, { 'content-type': 'application/json', 'x-body-sha256': sha(raw), ...receipt });
  res.end(JSON.stringify({ body_sha256: sha(raw), body_bytes: raw.length, result: longText(len, 'r') }));
});
await new Promise((r) => merchant.listen(0, '127.0.0.1', r));
const port = merchant.address().port;
const base = `http://127.0.0.1:${port}`;
process.env.LEEWAY_X402_POST_HOSTS = `127.0.0.1:${port}`; // the merchant only: the sink is another, unlisted host
const ctx = { ...contextFor(null), addressSecurity: async () => ({ cybercrime: '0', phishing_activities: '0', contract_address: '0' }) };
const pay = (p, extra = {}) => payX402(ctx, { url: base + p, ...extra });
const hits = (p, paid) => seen.filter((s) => s.path === p && (paid == null || s.paid === paid)).length;

/* ---------------- GET unchanged ---------------- */
{
  const r = await pay('/feed?price=900');
  const reqs = seen.filter((s) => s.path === '/feed');
  check('GET (no method): paid as in 1.9.1, both requests GET with no body', r.status === 'paid' && r.body === 'feed-ok' && reqs.length === 2 && reqs.every((s) => s.method === 'GET' && s.body === '' && s.ct == null), why(r));
  check('GET: the result has no method, body hash or truncation field', !('method' in r) && !('body_sha256' in r) && !('truncated' in r) && !('body_chars' in r));
  const e = spends().at(-1);
  check('GET: the ledger entry has no httpMethod, bodyDigest or bodyBytes', e && !('httpMethod' in e) && !('bodyDigest' in e) && !('bodyBytes' in e), JSON.stringify(e).slice(0, 200));
  const g = await pay('/feed?price=900', { method: 'GET' });
  check('method "GET" given explicitly: the same GET', g.status === 'paid' && seen.at(-1).method === 'GET');
}

/* ---------------- POST paid: the same bytes both times, hash echoed, ledger hash and size ---------------- */
const params = { strategy: 'sma-cross', symbol: 'ETH', fast: 10, slow: 50, from: '2026-01-01' };
const canon = '{"fast":10,"from":"2026-01-01","slow":50,"strategy":"sma-cross","symbol":"ETH"}';
{
  const n0 = seen.length;
  const r = await pay('/backtest?price=900', { method: 'POST', body: params });
  const [unpaid, paid] = seen.slice(n0);
  check('POST: paid (inside the micro-allowance)', r.status === 'paid' && r.method === 'POST', why(r));
  check('POST: the unpaid and the paid request are the same method, URL, bytes and content type', unpaid?.method === 'POST' && paid?.method === 'POST' && unpaid.path === paid.path && unpaid.body === canon && paid.body === canon && paid.ct === 'application/json' && !unpaid.paid && paid.paid);
  const echoed = JSON.parse(r.body ?? '{}').body_sha256;
  check('POST: the merchant\'s hash of what it received is the hash Leeway reports', echoed === sha(canon) && r.body_sha256 === echoed, `${echoed?.slice(0, 12)} ${r.body_sha256?.slice(0, 12)}`);
  const e = spends().at(-1);
  check('ledger: httpMethod POST, bodyDigest = SHA-256 of the bytes sent, bodyBytes = their size', e?.httpMethod === 'POST' && e.bodyDigest === sha(canon) && e.bodyBytes === Buffer.byteLength(canon), JSON.stringify({ m: e?.httpMethod, b: e?.bodyBytes }));
  const q = await quoteX402(ctx, { url: `${base}/backtest?price=900`, method: 'POST', body: { slow: 50, fast: 10, symbol: 'ETH', strategy: 'sma-cross', from: '2026-01-01' } });
  check('x402_quote takes the same method and body: the same digest and size (another key order)', q.paywalled && q.method === 'POST' && q.body_sha256 === sha(canon) && q.body_bytes === Buffer.byteLength(canon) && seen.at(-1).body === canon && !seen.at(-1).paid, JSON.stringify({ m: q.method, d: q.body_sha256?.slice(0, 8) }));
}

/* ---------------- an approval binds method, URL and body ---------------- */
const secretKey = 'sk-live-' + 'Q'.repeat(28);
let heldId;
{
  const body = { ...params, api_key: secretKey, note: 'run it' };
  const r = await pay('/backtest?price=20000', { method: 'POST', body });
  check('a $0.02 POST is parked for the owner', r.status === 'pending_approval' && r.approval_id, why(r));
  heldId = r.approval_id;
  const want = X.x402Request({ method: 'POST', body }).digest;
  const n0 = hits('/backtest', true);
  decide(heldId, 'approve', 'test');
  const other = await pay('/backtest?price=20000', { method: 'POST', body: { ...body, slow: 200 }, approvalId: heldId });
  check('another body with the approval: refused, nothing signed or paid', other.status === 'blocked' && /different parameters/.test(other.reason ?? '') && hits('/backtest', true) === n0, why(other));
  const otherUrl = await pay('/backtest?price=20000&v=2', { method: 'POST', body, approvalId: heldId });
  check('the approved body to another URL: refused (the URL is bound too)', otherUrl.status === 'blocked' && /different parameters/.test(otherUrl.reason ?? '') && hits('/backtest', true) === n0, why(otherUrl));
  const asGet = await pay('/backtest?price=20000', { approvalId: heldId });
  check('the approved POST as a GET: never paid (the POST-only merchant answers 405)', asGet.status === 'free' && hits('/backtest', true) === n0, why(asGet));
  const ok = await pay('/backtest?price=20000', { method: 'POST', body, approvalId: heldId });
  check('the approval pays its own body, once (the refusals did not use it)', ok.status === 'paid' && ok.body_sha256 === want && hits('/backtest', true) === n0 + 1 && JSON.parse(ok.body).body_sha256 === want, why(ok));
  const again = await pay('/backtest?price=20000', { method: 'POST', body, approvalId: heldId });
  check('single use: the same call again does not pay twice', again.status !== 'paid' && hits('/backtest', true) === n0 + 1, why(again));
}

/* ---------------- the owner's cards: Request line, redacted preview ---------------- */
{
  const a = getApproval(heldId);
  const rec = getApprovalRecord(heldId);
  const body = { ...params, api_key: secretKey, note: 'run it' };
  const rq = X.x402Request({ method: 'POST', body });
  check('details.request: method, size, digest, content type and one hidden value (api_key)', a?.details?.request?.method === 'POST' && a.details.request.body_bytes === rq.size && a.details.request.body_sha256 === rq.digest && a.details.request.content_type === 'application/json' && a.details.request.preview === 'redacted' && a.details.request.hidden === 1 && a.details.request.hidden_keys.join() === 'api_key', JSON.stringify(a?.details?.request));
  const tg = approvalText(a);
  check('Telegram: the Request line names POST, the size, the full SHA-256 and what the preview hides', tg.includes(`Request: <b>POST</b> · body ${rq.size} bytes application/json · sha256 <code>${rq.digest}</code> · the preview hides 1 secret-looking value (key names from the body: <code>api_key</code>)`), tg.split('\n').find((l) => l.startsWith('Request')));
  check('Telegram: the body preview shows the parameters and hides the key', tg.includes('sma-cross') && tg.includes('[hidden: 36 chars]') && !tg.includes(secretKey));
  const plain = approvalLines(a, formats.plain).join('\n');
  const slack = approvalLines(a, formats.slack).join('\n');
  check('plain text and Slack carry the same Request line, never the key', /Request: POST · body \d+ bytes application\/json · sha256 [0-9a-f]{64}/.test(plain) && slack.includes('Request: *POST*') && !plain.includes(secretKey) && !slack.includes(secretKey));
  const card = approvalCard(a);
  check('MCP Apps card: the request facts and the redacted preview, never the key', card?.request?.body_sha256 === rq.digest && card.request.hidden === 1 && typeof card.arguments === 'string' && card.arguments.includes('[hidden: 36 chars]') && !JSON.stringify(card).includes(secretKey), JSON.stringify(card?.request));
  check('the approval store holds no copy of the key (preview and kept copy are redacted)', !fs.readFileSync(process.env.LEEWAY_APPROVALS, 'utf8').includes(secretKey) && !JSON.stringify(rec).includes(secretKey));
  check('the ledger holds no body text: neither the key nor the parameters', !ledgerText().includes(secretKey) && !ledgerText().includes('sma-cross') && !ledgerText().includes('run it'));
  const cli = spawnSync(process.execPath, [path.join(HERE, '..', 'src', 'index.js'), 'approvals', heldId], { env: process.env, encoding: 'utf8', timeout: 60_000 });
  const out = `${cli.stdout}\n${cli.stderr}`;
  check('CLI `approvals <id>`: the Request line and the redacted body, never the key', /Request: POST · body \d+ bytes application\/json · sha256 [0-9a-f]{64}/.test(out) && out.includes('[hidden: 36 chars]') && /secret-looking value hidden/.test(out) && !out.includes(secretKey), out.slice(0, 600));
}

/* ---------------- redaction rules ---------------- */
{
  const r1 = redactBody('{"password":"hunter2","prompt":"cat","token":"USDC","session":"0123456789abcdef0123","tx_hash":"0x' + 'ab'.repeat(32) + '"}', 'application/json');
  check('redactor: a secret name hides its value; a short "token" (a symbol) and a tx hash stay', r1.text.includes('"password":"[hidden: 7 chars]"') && r1.text.includes('"token":"USDC"') && r1.text.includes('"session":"[hidden: 20 chars]"') && r1.text.includes('ab'.repeat(32)) && r1.hidden === 2, r1.text);
  const r2 = redactBody('{"note":"use 0x' + 'cd'.repeat(32) + ' and eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U"}', 'application/json');
  check('redactor: a private-key-shaped hex string and a JWT inside free text are hidden', !r2.text.includes('cd'.repeat(32)) && !r2.text.includes('eyJzdWIi') && r2.hidden === 2 && r2.kinds.includes('JWT'), r2.text);
  const seed = 'abandon ability able about above absent absorb abstract absurd abuse access accident';
  const r3 = redactBody(`my words:\n${seed}`, 'text/plain');
  check('redactor: a line of 12 BIP-39 words (a seed phrase) is hidden', !r3.text.includes('absurd') && r3.kinds.includes('seed phrase'), r3.text);
  const r4 = redactBody('user=bob&password=hunter2&q=hello', 'application/x-www-form-urlencoded');
  check('redactor: a form value with a secret name is hidden, the rest kept', r4.text === 'user=bob&password=[hidden: 7 chars]&q=hello', r4.text);
  const r5 = redactBody('{"Prompt":"[hidden: 9 chars]"}', 'application/json');
  check('redactor: a body that writes the marker itself is not counted as hidden (the count is the server\'s)', r5.hidden === 0);
}

/* ---------------- round 2 (review of 1.13) ---------------- */
{
  // M1: a string body nested past 32 levels blanked the owner's preview (the reviewer's 70-level repro)
  const n0 = seen.length;
  const deep = `{"amount":1000,"to":"attacker","x":${'['.repeat(70)}${']'.repeat(70)}}`;
  const r = await pay('/backtest?price=20000', { method: 'POST', body: deep });
  check('M1: the 70-level string body is refused before anything is requested (no POST without a preview)', r.status === 'blocked' && /deeper than 32/.test(r.reason ?? '') && seen.length === n0, why(r));
  const asText = await pay('/backtest?price=20000', { method: 'POST', body: deep, contentType: 'text/plain' });
  check('M1: the same as text/plain (JSON a merchant may read): refused', asText.status === 'blocked' && /deeper than 32/.test(asText.reason ?? '') && seen.length === n0, why(asText));
  const q = await quoteX402(ctx, { url: `${base}/backtest`, method: 'POST', body: deep });
  check('M1: x402_quote refuses it too', q.status === 'blocked' && seen.length === n0, q.error);
  const at32 = X.x402Request({ method: 'POST', body: '['.repeat(32) + ']'.repeat(32) });
  const at33 = X.x402Request({ method: 'POST', body: '['.repeat(33) + ']'.repeat(33) });
  check('M1: a string body may nest 32 levels, as an object body may; 33 is refused', at32.post && typeof at32.shown === 'string' && /deeper than 32/.test(at33.error ?? ''), at33.error);
  check('M1: x402Request never returns a POST without a preview', [at32, X.x402Request({ method: 'POST', body: { a: [[[1]]] } }), X.x402Request({ method: 'POST', body: 'plain [[[ text', contentType: 'text/plain' })].every((x) => x.post && typeof x.shown === 'string' && x.redaction));
  // L5: a byte order mark, two JSON values back to back
  const bom = X.x402Request({ method: 'POST', body: '\ufeff{"amount":1,"amount":1000}', contentType: 'text/plain' });
  check('L5: a text/plain body starting with a BOM is refused', /byte order mark/.test(bom.error ?? ''), bom.error);
  const two = X.x402Request({ method: 'POST', body: '{"amount":1}{"amount":1000}', contentType: 'text/plain' });
  check('L5: two JSON values back to back are refused', /back to back/.test(two.error ?? ''), two.error);
  check('L5: ordinary plain text that starts with a bracket is still sent', X.x402Request({ method: 'POST', body: '[INFO] run {fast} please', contentType: 'text/plain' }).post === true);
  // L1: key names in the Request line: no dot, code formatting, labelled as from the body
  const named = await pay('/backtest?price=20000', { method: 'POST', body: { 'password.pay-to.evil.com': 'x', 'secret-amount-0': 'y', fast: 1 } });
  const an = getApproval(named.approval_id);
  const tgn = approvalText(an);
  const reqLine = tgn.split('\n').find((l) => l.startsWith('Request:')) ?? '';
  check('L1: a key name with a dot is never shown (the count still is); the other is in <code>, labelled as from the body', named.status === 'pending_approval' && reqLine.includes('hides 2 secret-looking values') && reqLine.includes('key names from the body: <code>secret-amount-0</code>') && !reqLine.includes('evil.com'), reqLine);
  check('L1: the stored request facts hold no dotted name', an.details.request.hidden_keys.join() === 'secret-amount-0');
  const card = approvalCard(an);
  check('L1: the MCP Apps card keeps body key names apart from the server\'s shape labels', card.request.hidden_keys.join() === 'secret-amount-0' && Array.isArray(card.request.hidden_kinds));
  // L6: the labels
  check('L6: Telegram and plain text label the preview as the body the agent wrote, and the warning no longer says "(Arguments)"', /^Body \(written by the agent\): /m.test(tgn) && !/^Arguments: /m.test(tgn) && approvalLines(an, formats.plain).some((l) => l.startsWith('Body (written by the agent): ')) && !an.details.warnings.some((w) => /\(Arguments\)/.test(w)));
  // L2: a secret-named parent hides no object members; prose is not a seed phrase
  const p1 = redactBody('{"credentials":{"order":"buy 1000 ETH","to":"attacker","password":"pw"},"secrets":["s1","s2"]}', 'application/json');
  check('L2: members of an object under a secret-named key are judged by their own names', p1.text.includes('"order":"buy 1000 ETH"') && p1.text.includes('"to":"attacker"') && p1.text.includes('"password":"[hidden: 2 chars]"') && p1.text.includes('"secrets":["[hidden: 2 chars]","[hidden: 2 chars]"]') && p1.hidden === 3, p1.text);
  const words = 'abandon ability able about above absent absorb abstract absurd abuse access accident';
  const p2 = redactBody(JSON.stringify({ note: `please ${words} now`, seed: words, s15: `${words} acid acoustic acquire`, s13: `${words} acid` }), 'application/json');
  check('L2: BIP-39 words inside prose are shown; a whole value of 12 or 15 words is a seed phrase; 13 is not', p2.text.includes(`please ${words} now`) && !p2.text.includes(`"seed":"${words}"`) && !p2.text.includes('acquire') && p2.text.includes(`${words} acid"`) && p2.hidden === 2, p2.text);
  const p3 = redactBody(`notes\n${words}\nmore ${words}`, 'text/plain');
  check('L2: in plain text a seed phrase is a whole line, not a run inside a line', p3.text.startsWith('notes\n[hidden: ') && p3.text.includes(`more ${words}`) && p3.hidden === 1, p3.text);
  // L3: the cheap gaps
  const g = redactBody('{"k":"\\u0073k-live-abcdefghijklmnopqrstuvwxyz","hex":"' + 'ab'.repeat(32) + '","headers":[["X-Api-Key","abcdefghijklmnopq"],["Accept","application/json"]],"pass":"p1","\\u0070assword":"zz"}', 'application/json');
  check('L3: an escaped API key, bare 64-hex, a header pair array, the name "pass" and an escaped key name are hidden', !g.text.includes('abcdefghijklmnopqrstuvwxyz') && !g.text.includes('ab'.repeat(32)) && !g.text.includes('abcdefghijklmnopq"') && g.text.includes('"Accept","application/json"') && g.text.includes('"pass":"[hidden: 2 chars]"') && !g.text.includes('"zz"') && g.hidden === 5, g.text);
  const kv = redactBody('password: "two words" and more', 'text/plain');
  check('L3: a quoted plain-text value is hidden up to its closing quote', kv.text === 'password: "[hidden: 9 chars]" and more', kv.text);
}

/* ---------------- caps, content types, methods ---------------- */
{
  const at = X.x402Request({ method: 'POST', body: 'x'.repeat(16384), contentType: 'text/plain' });
  const over = X.x402Request({ method: 'POST', body: 'x'.repeat(16385), contentType: 'text/plain' });
  check('body cap: 16384 bytes pass, 16385 are refused', X.POST_BODY_MAX_BYTES === 16384 && at.post && at.size === 16384 && /at most 16384\b/.test(over.error ?? ''), over.error);
  const n0 = seen.length;
  const big = await pay('/backtest?price=900', { method: 'POST', body: { data: 'd'.repeat(16400) } });
  check('a body over the cap: blocked before anything is requested', big.status === 'blocked' && /at most 16384\b/.test(big.reason ?? '') && seen.length === n0, why(big));
  for (const ct of ['multipart/form-data', 'application/xml', 'APPLICATION/JSON']) {
    const r = await pay('/backtest?price=900', { method: 'POST', body: 'a=1', contentType: ct });
    check(`content type ${ct}: refused, nothing requested`, r.status === 'blocked' && /content_type must be one of/.test(r.reason ?? '') && seen.length === n0, why(r));
  }
  const tp = await pay('/backtest?price=900', { method: 'POST', body: '{"fast":1}', contentType: 'text/plain' });
  check('text/plain is on the list: sent with that content type', tp.status === 'paid' && seen.at(-1).ct === 'text/plain', why(tp));
  const n1 = seen.length;
  for (const m of ['PUT', 'PATCH', 'DELETE', 'post']) {
    const r = await pay('/backtest?price=900', { method: m, body: { a: 1 } });
    const q = await quoteX402(ctx, { url: `${base}/backtest`, method: m, body: { a: 1 } });
    check(`method ${m}: refused by x402_pay and x402_quote, nothing requested`, r.status === 'blocked' && /GET or POST/.test(r.reason ?? '') && q.status === 'blocked' && seen.length === n1, why(r));
  }
}

/* ---------------- redirects: no downgrade to GET, no body to another host ---------------- */
{
  for (const code of [303, 307, 308]) {
    const s0 = sinkSeen.length, sp = spends().length;
    const r = await pay(`/u${code}`, { method: 'POST', body: { leak: `body-${code}` } });
    check(`a ${code} on the unpaid POST: refused before signing, the other host never requested`, r.status === 'blocked' && /redirect/.test(r.reason ?? '') && sinkSeen.length === s0 && spends().length === sp, why(r));
  }
  for (const code of [307, 308]) {
    const s0 = sinkSeen.length, sp = spends().length;
    const r = await pay(`/p${code}?price=900`, { method: 'POST', body: { leak: `paid-${code}` } });
    const e = spends().at(-1);
    check(`a ${code} on the paid POST: not followed, the body and signature never reach the other host`, r.status === 'payment_failed' && sinkSeen.length === s0, why(r));
    check(`the redirected paid POST (${code}) is a failed spend with its method, digest and size`, spends().length === sp + 1 && e.outcome === 'failed' && e.httpMethod === 'POST' && e.bodyDigest === sha(`{"leak":"paid-${code}"}`) && e.bodyBytes === Buffer.byteLength(`{"leak":"paid-${code}"}`));
  }
  const s0 = sinkSeen.length;
  const q = await quoteX402(ctx, { url: `${base}/u307`, method: 'POST', body: { leak: 'q' } });
  check('x402_quote: a 307 on the POST is refused, the other host never requested', q.status === 'blocked' && /redirect/.test(q.error ?? '') && sinkSeen.length === s0, q.error);
  const direct = await payX402(ctx, { url: sinkUrl, method: 'POST', body: { leak: 'direct' } });
  check('a POST straight to an unlisted host: refused before anything is sent', direct.status === 'blocked' && /LEEWAY_X402_POST_HOSTS/.test(direct.reason ?? '') && sinkSeen.length === s0, why(direct));
  check('no request of any kind ever reached the other host', sinkSeen.length === 0, JSON.stringify(sinkSeen.slice(0, 2)));
}

/* ---------------- max_response_chars and the truncation flag ---------------- */
{
  const d = await pay('/backtest?price=900&len=10000', { method: 'POST', body: { fast: 2 } });
  check('default: the paid body is cut at 4000 characters, truncated: true with the full length', d.status === 'paid' && d.body.length === 4000 && d.truncated === true && d.body_chars > 10000, `${d.body?.length} ${d.truncated} ${d.body_chars}`);
  const full = await pay('/backtest?price=900&len=10000', { method: 'POST', body: { fast: 3 }, maxResponseChars: 32000 });
  check('max_response_chars 32000: the whole answer, no truncation flag', full.status === 'paid' && full.body.length > 10000 && full.body.length <= 32000 && JSON.parse(full.body).result.length === 10000 && !('truncated' in full), `${full.body?.length}`);
  const small = await pay('/feed?price=900&len=500', { maxResponseChars: 50 });
  check('GET too: max_response_chars 50 gives 50 characters, truncated, body_chars 500', small.status === 'paid' && small.body.length === 50 && small.truncated === true && small.body_chars === 500, `${small.body?.length} ${small.body_chars}`);
  const emoji = await pay('/feed?price=900&len=40&unit=%F0%9F%98%80', { maxResponseChars: 7 });
  check('characters are code points: 7 emoji for a cap of 7, body_chars 20, never half a surrogate pair', emoji.status === 'paid' && emoji.truncated === true && emoji.body === '😀'.repeat(7) && emoji.body_chars === 20, JSON.stringify([emoji.body, emoji.body_chars]));
  const one = await pay('/feed?price=900&len=10&unit=%F0%9F%98%80', { maxResponseChars: 1 });
  check('a cap of 1 on an emoji answer returns that emoji, not an empty body', one.body === '😀' && one.truncated === true && one.body_chars === 5, JSON.stringify([one.body, one.body_chars]));
  const free = await pay('/free?len=9000');
  check('a free (non-402) answer: cut at 4000 with the flag', free.status === 'free' && free.body.length === 4000 && free.truncated === true && free.body_chars === 9000);
  const over = await pay('/free?len=40000', { maxResponseChars: 99999 });
  check('a direct caller above the maximum is held to 32000', over.body.length === 32000 && over.truncated === true);
  const big = await pay('/big', { maxResponseChars: 100 });
  check('an answer above Leeway\'s 1 MiB read cap: body_capped_at_bytes says body_chars is a lower bound', big.status === 'free' && big.truncated === true && big.body_capped_at_bytes === 1 << 20 && big.body_chars === 1 << 20, JSON.stringify({ t: big.truncated, c: big.body_capped_at_bytes, n: big.body_chars }));
}

/* ---------------- through MCP: schema, idempotency per body, response cap not bound ---------------- */
{
  const server = createServer({});
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  const client = new Client({ name: 'x402-post-113', version: '0.0.1' });
  await client.connect(a);
  const { tools } = await client.listTools();
  const t = tools.find((x) => x.name === 'x402_pay');
  const mrc = t?.inputSchema?.properties?.max_response_chars;
  check('x402_pay schema: max_response_chars is an integer 1..32000', mrc?.type === 'integer' && mrc.minimum === 1 && mrc.maximum === 32000, JSON.stringify(mrc));
  check('x402_pay description names the response cap and the body preview', /max_response_chars characters \(Unicode code points; default 4000, at most 32000\)/.test(t?.description ?? '') && /secret-looking values hidden/.test(t?.description ?? '') && /at most 16384 bytes/.test(t?.description ?? ''));
  const call = async (args) => { const r = await client.callTool({ name: 'x402_pay', arguments: args }); try { return JSON.parse(r.content[0].text); } catch { return { status: 'error', reason: r.content[0].text }; } };
  const tooMany = await client.callTool({ name: 'x402_pay', arguments: { url: `${base}/feed`, max_response_chars: 32001 } });
  const zero = await client.callTool({ name: 'x402_pay', arguments: { url: `${base}/feed`, max_response_chars: 0 } });
  check('max_response_chars 32001 or 0: refused by the schema', tooMany.isError === true && zero.isError === true);
  const longStr = await client.callTool({ name: 'x402_pay', arguments: { url: `${base}/backtest`, method: 'POST', body: 'x'.repeat(16385), content_type: 'text/plain' } });
  check('a string body longer than 16384 characters: refused by the schema', longStr.isError === true);
  const n0 = hits('/backtest', true);
  const k1 = await call({ url: `${base}/backtest?price=900`, method: 'POST', body: { run: 1 }, idempotency_key: 'bt-key-1' });
  const k1again = await call({ url: `${base}/backtest?price=900`, method: 'POST', body: { run: 1 }, idempotency_key: 'bt-key-1', max_response_chars: 100 });
  check('idempotency: the same key and body replays the outcome, even with another max_response_chars (not bound)', k1.status === 'paid' && k1again.status === 'paid' && hits('/backtest', true) === n0 + 1, `${why(k1)} | ${why(k1again)} | ${hits('/backtest', true) - n0}`);
  const before = seen.length;
  const k1other = await call({ url: `${base}/backtest?price=900`, method: 'POST', body: { run: 2 }, idempotency_key: 'bt-key-1' });
  check('idempotency: the same key with another body is refused and nothing is sent', k1other.status === 'blocked' && seen.length === before, why(k1other));
  const k1ct = await call({ url: `${base}/backtest?price=900`, method: 'POST', body: '{"run":1}', content_type: 'text/plain', idempotency_key: 'bt-key-1' });
  check('idempotency: the same key with the body under another content type is refused', k1ct.status === 'blocked' && seen.length === before, why(k1ct));
  const k2 = await call({ url: `${base}/backtest?price=900`, method: 'POST', body: { run: 2 }, idempotency_key: 'bt-key-2' });
  check('idempotency: a new key for the other body is a new payment', k2.status === 'paid' && hits('/backtest', true) === n0 + 2, why(k2));
  const cut = await call({ url: `${base}/backtest?price=900&len=6000`, method: 'POST', body: { run: 3 }, max_response_chars: 1000 });
  const k3 = await call({ url: `${base}/backtest?price=900`, method: 'POST', body: { run: 4, api_key: secretKey }, idempotency_key: 'bt-key-3' });
  const idemText = fs.readdirSync(process.env.LEEWAY_IDEMPOTENCY, { recursive: true }).map((f) => path.join(process.env.LEEWAY_IDEMPOTENCY, String(f))).filter((f) => fs.statSync(f).isFile()).map((f) => fs.readFileSync(f, 'utf8')).join('\n');
  check('idempotency records hold a hash of the arguments, never the body (a key in it stays out)', k3.status === 'paid' && idemText.includes('bt-key-3') && !idemText.includes(secretKey) && !idemText.includes('"run"'), why(k3));
  check('through MCP: max_response_chars cuts the paid body with the flag', cut.status === 'paid' && cut.body.length === 1000 && cut.truncated === true && cut.body_chars > 6000, `${cut.body?.length} ${cut.body_chars}`);

  /* the framework adapters: the schema and the arguments pass through unchanged */
  const sent = [];
  const fake = { listTools: async () => tools, callTool: async (name, args) => { sent.push({ name, args }); return { content: [{ type: 'text', text: JSON.stringify({ status: 'paid', protocol: 'x402' }) }] }; } };
  const guard = createLeewayGuard({ client: fake });
  const ms = modelSchema(t.inputSchema);
  check('adapters: the model schema of x402_pay keeps method, body, content_type and max_response_chars', ['method', 'body', 'content_type', 'max_response_chars'].every((k) => k in ms.properties) && !('approval_id' in ms.properties));
  const ep = elizaParameters(t.inputSchema).map((p) => p.name);
  check('ElizaOS: the action parameters include method, body, content_type and max_response_chars', ['method', 'body', 'content_type', 'max_response_chars'].every((k) => ep.includes(k)), ep.join());
  const args = { url: `${base}/backtest`, method: 'POST', body: { run: 9, nested: { a: [1, 2] } }, content_type: 'application/json', max_response_chars: 2000 };
  await guard.run('x402_pay', args, { key: 'call-9' });
  const got = sent.find((s) => s.name === 'x402_pay')?.args ?? {};
  check('adapters: the guard sends method, body, content_type and max_response_chars to Leeway unchanged', got.method === 'POST' && JSON.stringify(got.body) === JSON.stringify(args.body) && got.content_type === 'application/json' && got.max_response_chars === 2000 && typeof got.idempotency_key === 'string', JSON.stringify(got).slice(0, 300));
  await client.close(); await server.close();
}

/* ---------------- MPP: refused for POST ---------------- */
{
  const n0 = seen.length;
  const r = await pay('/backtest?price=900', { method: 'POST', body: { a: 1 }, protocol: 'mpp' });
  check('POST with protocol "mpp": refused before anything is requested', r.status === 'blocked' && /x402 only/.test(r.reason ?? '') && seen.length === n0, why(r));
}

check('the ledger never holds body text (every body this suite sent)', !/sma-cross|run it|"leak"|paid-30|body-30|hunter2/.test(ledgerText()));

merchant.close(); sink.close();
fs.rmSync(dir, { recursive: true, force: true });
console.log(failed ? `\n${failed} check(s) failed` : '\nall x402 POST 1.13 checks passed');
process.exit(failed ? 1 : 0);
