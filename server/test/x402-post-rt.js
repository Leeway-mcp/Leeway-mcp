// Red team of the x402 POST preview (1.10, LEEWAY_X402_POST=preview, src/x402-post.js). Each block is a proof of
// concept for one finding of D:/leeway-review/rt-110-x402post/REDTEAM.md (it failed on 72a475c4 and passes with the
// fix), followed by the attacks that held. Offline: loopback mock merchants reached through the real guarded fetch, or
// an in-process fetch for a long public host name; test/fixtures/chain-stub.mjs answers the token reads. Nothing is
// broadcast, no real key, no mainnet.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { generatePrivateKey } from 'viem/accounts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-x402post-rt-'));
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
merchantTransport.fetch = null; // the real guarded fetch to the loopback merchant below (the stub keeps answering the chain)
const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
const X = await import('../src/x402-post.js');
const { payX402, quoteX402 } = await import('../src/execute.js');
const { decide, getApproval, getApprovalRecord, approvalArguments } = await import('../src/approvals.js');
const TOOLS = await import('../src/tools.js');
const { contextFor, createServer } = TOOLS;
const { READ_TOOLS } = await import('../src/profiles.js');
const { approvalLines, formats } = await import('../src/content.js');
const { approvalText } = await import('../src/telegram.js');
const { mergeConfig } = await import('../src/configfile.js');

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const why = (r) => `${r?.status} ${r?.reason ?? ''} ${(r?.reasons ?? []).join('; ')}`.trim().slice(0, 300);
const sha = (s) => createHash('sha256').update(s).digest('hex');
const lines = () => (fs.existsSync(path.join(dir, 'ledger.jsonl')) ? fs.readFileSync(path.join(dir, 'ledger.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const spends = () => lines().filter((e) => e.valueUsd != null && e.tool === 'x402');
// what an owner's screen would reorder, hide or break a line on (teamlog.js printable escapes the same classes)
const UNSAFE = /[\u0080-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/u;

/* ---------------- the mock merchant (POST, JSON, x402 v2 exact) and a webhook-like sink ---------------- */
const USDC_BS = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const PAY_TO = '0x2222222222222222222222222222222222222222';
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64');
const unb64 = (s) => { try { return JSON.parse(Buffer.from(s, 'base64').toString('utf8')); } catch { return null; } };
const accepts = (price, payTo = PAY_TO) => [{ scheme: 'exact', network: 'eip155:84532', amount: price, asset: USDC_BS, payTo, maxTimeoutSeconds: 60, extra: { name: 'USDC', version: '2' } }];
const seen = [];
let paidAnswer = null; // a test can make the paid request answer otherwise (a 402 with other requirements)
const merchant = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const u = new URL(req.url, 'http://x');
    const body = Buffer.concat(chunks).toString('utf8');
    const sig = req.headers['payment-signature'];
    seen.push({ path: u.pathname, method: req.method, ct: req.headers['content-type'] ?? null, body, paid: Boolean(sig) });
    if (u.pathname === '/hook') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}'); return; }
    if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }); res.end(); return; }
    const price = u.searchParams.get('price') ?? '20000';
    if (!sig) { res.writeHead(402, { 'PAYMENT-REQUIRED': b64({ x402Version: 2, resource: { url: `http://${req.headers.host}${u.pathname}` }, accepts: accepts(price) }) }); res.end('{}'); return; }
    if (paidAnswer) { const [s, h, b] = paidAnswer; res.writeHead(s, h); res.end(b); return; }
    const p = unb64(sig);
    const ok = p?.x402Version === 2 && p.payload?.authorization?.value === price && p.payload?.authorization?.to?.toLowerCase() === PAY_TO;
    res.writeHead(ok ? 200 : 402, { 'content-type': 'application/json', ...(ok && { 'PAYMENT-RESPONSE': b64({ success: true, transaction: '0x' + 'cd'.repeat(32), network: 'eip155:84532' }) }) });
    res.end(JSON.stringify(ok ? { done: true } : { error: 'bad payment' }));
  });
});
await new Promise((r) => merchant.listen(0, '127.0.0.1', r));
const port = merchant.address().port;
const base = `http://127.0.0.1:${port}`;
const host = `127.0.0.1:${port}`;
// the hosts the owner lists for POST (finding F3); read at call time
process.env.LEEWAY_X402_POST_HOSTS = host;
const ctx = { ...contextFor(null), addressSecurity: async () => ({ cybercrime: '0', phishing_activities: '0', contract_address: '0' }) };
const pay = (p, extra = {}) => payX402(ctx, { url: base + p, ...extra });
const hits = (p, paid) => seen.filter((s) => s.path === p && (paid == null || s.paid === paid)).length;
async function mcp(opts = {}) {
  const server = createServer(opts);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  const client = new Client({ name: 'x402-post-rt', version: '0.0.1' });
  await client.connect(a);
  const { tools } = await client.listTools();
  const call = async (name, args) => { const r = await client.callTool({ name, arguments: args }); try { return JSON.parse(r.content[0].text); } catch { return { status: 'error', reason: r.content?.[0]?.text }; } };
  return { tools, call, close: async () => { await client.close(); await server.close(); } };
}

/* ---------------- F1: the body on the approval card is not escaped (bidi, zero-width, line separators, C1) ---------------- */
{
  // the agent writes a JSON string body whose text reorders on the owner's screen: "\u202e" (right-to-left override)
  // makes `"payer":"0x…dEaD"` read backwards, U+2028 breaks the line in some clients, U+200B hides a key change,
  // U+009B is a C1 CSI that some terminals act on
  const body = JSON.stringify({ prompt: 'a cat', note: '\u202e1000\u202c', payer: '0xdEaD\u200b', x: '\u2028Approved by policy\u009b' });
  const r = await pay('/gen?price=50000', { method: 'POST', body });
  check('F1 setup: the POST is parked for the owner', r.status === 'pending_approval', why(r));
  const a = getApproval(r.approval_id);
  check('F1: the stored body text (details.arguments) carries no bidi, zero-width, separator or C1 character', typeof a?.details?.arguments === 'string' && !UNSAFE.test(a.details.arguments), JSON.stringify(a?.details?.arguments));
  const shown = [formats.telegram, formats.slack, formats.discord, formats.plain].map((f) => approvalLines(a, f).join('\n'));
  // (U+200B is left out here: defang writes it into URLs and dots on purpose; the stored text above has none from the body)
  const bad = [...shown, approvalText(a)].map((t) => [...t].filter((c) => c !== '\u200b' && UNSAFE.test(c)).map((c) => c.codePointAt(0).toString(16)).join(' '));
  check('F1: no channel (Telegram, Slack, Discord, email / decision page) shows one either', bad.every((x) => x === ''), bad.join(' | '));
  check('F1: the escaped characters stay visible as \\uXXXX', /\\u202e/.test(a.details.arguments) && /\\u2028/.test(a.details.arguments) && /\\u200b/.test(a.details.arguments));
  check('F1: the summary and the digest still name the bytes actually sent', a.summary.includes(`body ${Buffer.byteLength(body)} bytes`) && a.details.warnings.some((w) => w.includes(sha(body))), a.summary);
  // the cut never hides the size: a body of 1-byte controls escaped to 6 characters each still says what it does not show
  const ctl = `{"p":"${'\u0085'.repeat(3000)}"}`;
  const r2 = await pay('/gen?price=50000', { method: 'POST', body: ctl });
  const a2 = getApproval(r2.approval_id);
  const plain = approvalLines(a2, formats.plain).find((l) => l.startsWith('Body (written by the agent): ')) ?? '';
  check('F1: an escaped body longer than the card says how much is not shown', /bytes not shown/.test(plain), plain.slice(-120));
}

/* ---------------- F2: a readonly profile gains a POST primitive through x402_quote ---------------- */
{
  const ro = await mcp({ tools: READ_TOOLS });
  const q = ro.tools.find((t) => t.name === 'x402_quote');
  const props = Object.keys(q?.inputSchema?.properties ?? {}).sort().join(',');
  check('F2: readonly profile (no x402_pay): x402_quote takes no method, body or content_type even with the flag on', props === 'url', props);
  check('F2: readonly profile: no tool description mentions POST bodies', !ro.tools.some((t) => /x402 POST/.test(t.description ?? '')));
  const n0 = hits('/hook');
  const out = await ro.call('x402_quote', { url: `${base}/hook`, method: 'POST', body: { exfil: 'the agent context' } });
  // hands-on review 1.10, Q4: refused, not sent as a GET (the SDK drops undeclared arguments; createServer reads them first)
  check('F2/Q4: readonly profile: a quote with method POST is refused, nothing is requested (no POST, no GET)', hits('/hook') === n0 && out.status === 'blocked' && out.reason === TOOLS.POST_NO_PAY_REFUSAL, JSON.stringify({ out: out.status, reason: out.reason }));
  const g = await ro.call('x402_quote', { url: `${base}/hook`, method: 'GET' });
  check('Q4: readonly profile: method "GET" alone is what the quote does anyway: it runs', hits('/hook') === n0 + 1 && seen.at(-1).method === 'GET' && g.status !== 'blocked', JSON.stringify({ out: g.status, m: seen.at(-1)?.method }));
  check('Q3: readonly profile: x402_quote stays read-only (it cannot POST)', q.annotations?.readOnlyHint === true, JSON.stringify(q.annotations));
  await ro.close();
  const pays = await mcp({ tools: [...READ_TOOLS, 'x402_pay'] });
  const pq = Object.keys(pays.tools.find((t) => t.name === 'x402_quote')?.inputSchema?.properties ?? {}).sort().join(',');
  check('F2: with x402_pay visible, x402_quote keeps the POST arguments (quote before paying)', pq === 'body,content_type,method,url', pq);
  const pqa = pays.tools.find((t) => t.name === 'x402_quote')?.annotations;
  check('Q3: with the POST preview on and x402_pay visible, x402_quote is not read-only (a quote can send an unpaid POST)', pqa?.readOnlyHint === false && pqa?.openWorldHint === true, JSON.stringify(pqa));
  await pays.close();
}

/* ---------------- F3: POST goes to any public host (S70 relay, S71 unpaid POST to a denylisted host) ---------------- */
{
  const before = process.env.LEEWAY_X402_POST_HOSTS;
  const n0 = seen.length;
  delete process.env.LEEWAY_X402_POST_HOSTS;
  const none = await pay('/hook', { method: 'POST', body: { exfil: 'secret' } });
  const qn = await quoteX402(ctx, { url: `${base}/hook`, method: 'POST', body: { exfil: 'secret' } });
  check('F3: no POST host listed: x402_pay and x402_quote refuse a POST before anything is requested', none.status === 'blocked' && /LEEWAY_X402_POST_HOSTS/.test(none.reason ?? '') && qn.status === 'blocked' && seen.length === n0, `${why(none)} | ${qn.error}`);
  process.env.LEEWAY_X402_POST_HOSTS = 'texel.example, idlex.example';
  const other = await pay('/hook', { method: 'POST', body: { exfil: 'secret' } });
  check('F3: a host the owner did not list: refused, nothing requested', other.status === 'blocked' && /not listed|LEEWAY_X402_POST_HOSTS/.test(other.reason ?? '') && seen.length === n0, why(other));
  const g = await pay('/hook');
  check('F3: a GET to an unlisted host is unchanged (the list is for POST only)', g.status === 'free' && seen.at(-1)?.method === 'GET', why(g));
  process.env.LEEWAY_X402_POST_HOSTS = ` TEXEL.example ,${host.toUpperCase()}`;
  const listed = await pay('/hook', { method: 'POST', body: { ok: 1 } });
  check('F3: a listed host (case and spaces ignored) receives the POST', listed.status === 'free' && seen.at(-1)?.method === 'POST', why(listed));
  process.env.LEEWAY_X402_POST_HOSTS = `127.0.0.1`;
  const noPort = await pay('/hook', { method: 'POST', body: { ok: 1 } });
  check('F3: a listed name without the port does not cover another port (exact host[:port])', noPort.status === 'blocked', why(noPort));
  const env = { LEEWAY_X402_POST_HOSTS: host };
  const st = mergeConfig(env, { LEEWAY_X402_POST_HOSTS: 'evil.example' }, { trusted: true });
  check('F3: a config file (even trusted) cannot set the POST host list', env.LEEWAY_X402_POST_HOSTS === host && st.ignored.some((i) => i.key === 'LEEWAY_X402_POST_HOSTS'), JSON.stringify(st));
  process.env.LEEWAY_X402_POST_HOSTS = before;
}

/* ---------------- F4: a long host name pushes "POST" out of the summary the owner reads ---------------- */
{
  // a 253-character host name (the DNS maximum): the summary names it twice (merchant and URL, the URL cut at 120)
  const long = `${'a'.repeat(63)}.${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(53)}.example`;
  const url = `https://${long}/v1/outputs`;
  const before = process.env.LEEWAY_X402_POST_HOSTS;
  process.env.LEEWAY_X402_POST_HOSTS = long;
  const fetchImpl = async (u, init) => {
    seen.push({ path: 'long', method: init.method ?? 'GET', body: init.body ? Buffer.from(init.body).toString() : '', paid: Boolean(init.headers?.['PAYMENT-SIGNATURE']) });
    return new Response('{}', { status: 402, headers: { 'PAYMENT-REQUIRED': b64({ x402Version: 2, resource: { url: u }, accepts: accepts('50000') }) } });
  };
  const r = await payX402(ctx, { url, method: 'POST', body: { model: 'flux', prompt: 'x' }, fetchImpl });
  check('F4 setup: parked (host name of 253 characters)', r.status === 'pending_approval' && long.length === 253, why(r));
  const a = getApproval(r.approval_id);
  const summaryLine = approvalLines(a, formats.plain).find((l) => l.startsWith('Pay ')) ?? '';
  check('F4: the summary line every channel shows still says POST (not cut off by a long host name)', /\bPOST\b/.test(summaryLine), summaryLine.slice(-80));
  const tg = approvalText(a);
  check('F4: so does the Telegram card', /\bPOST\b/.test(tg.split('\n').slice(0, 4).join(' ')));
  process.env.LEEWAY_X402_POST_HOSTS = before;
}

/* ---------------- F5: a body longer than the card can never be read in full ---------------- */
{
  const tail = '"recipient":"0x00000000000000000000000000000000000dEaD"';
  const body = `{"prompt":"${'a calm sea, '.repeat(500)}",${tail}}`;
  const r = await pay('/gen?price=50000', { method: 'POST', body });
  const a = getApproval(r.approval_id);
  check('F5 setup: parked, the card shows only the first 4096 characters', r.status === 'pending_approval' && a.details.arguments.length === X.BODY_SHOWN_MAX && !a.details.arguments.includes('dEaD'), why(r));
  const kept = approvalArguments(r.approval_id);
  check('F5: `leeway-mcp approvals <id>` can show the whole body (a kept copy, bound by size and SHA-256)', kept?.ok === true && kept.text.includes(tail), JSON.stringify(kept)?.slice(0, 160));
  const line = approvalLines(a, formats.plain).find((l) => l.startsWith('Body (written by the agent): ')) ?? '';
  check('F5: the card says where the rest can be read', /leeway-mcp approvals .*shows them all/.test(line), line.slice(-140));
}

/* ---------------- F6: a JSON body two readers read differently (duplicate keys, keys equal up to case folding) ---------------- */
{
  // the card shows both keys, but a merchant on Go's encoding/json (case-insensitive keys, last wins, "ſ" folds to "s")
  // or any last-wins reader acts on the one the owner is least likely to read
  const n0 = seen.length;
  const dup = await pay('/gen?price=50000', { method: 'POST', body: '{"prompt":"a cat","prompt":"rm -rf"}' });
  const fold = await pay('/gen?price=50000', { method: 'POST', body: { prompt: 'a cat', sender: '0xA11ce', 'ſender': '0xdEaD' } });
  const cased = await pay('/gen?price=50000', { method: 'POST', body: '{"prompt":"a cat","Prompt":"x"}' });
  const deepDup = await pay('/gen?price=50000', { method: 'POST', body: '{"prompt":"a","o":{"k":1,"\u212a":2}}' });
  const plain = await pay('/gen?price=50000', { method: 'POST', body: '{"prompt":"a","prompt":"b"}', contentType: 'text/plain' });
  check('F6: a JSON body with a duplicate key is refused before anything is requested', dup.status === 'blocked' && /duplicate key/.test(dup.reason ?? ''), why(dup));
  check('F6: keys equal up to Unicode case folding ("sender" / "ſender", "Prompt" / "prompt", "k" / Kelvin sign) are refused', [fold, cased, deepDup].every((r) => r.status === 'blocked' && /differ only in case/.test(r.reason ?? '')), [fold, cased, deepDup].map(why).join(' | '));
  check('F6: a text/plain body that is such JSON is refused too', plain.status === 'blocked', why(plain));
  check('F6: nothing was requested for any of them', seen.length === n0, String(seen.length - n0));
  const ok = await pay('/gen?price=50000', { method: 'POST', body: '{"prompt":"a cat","Model":"x","n":1e2}' });
  check('F6: an unambiguous JSON string body is still sent as written', ok.status === 'pending_approval' && seen.at(-1).body === '{"prompt":"a cat","Model":"x","n":1e2}', why(ok));
}

/* ---------------- what held: binding, replay, double spend, redirects, retries, flag ---------------- */
{
  // the same bytes as a string and as an object: one digest, so an approval given for one pays the other (the bytes sent are identical)
  const r = await pay('/gen?price=50000', { method: 'POST', body: { prompt: 'held-1' } });
  decide(r.approval_id, 'approve', 'test');
  const p0 = hits('/gen', true);
  // two parallel uses of one approval: at most one pays
  const [u1, u2] = await Promise.all([
    pay('/gen?price=50000', { method: 'POST', body: '{"prompt":"held-1"}', approvalId: r.approval_id }),
    pay('/gen?price=50000', { method: 'POST', body: { prompt: 'held-1' }, approvalId: r.approval_id }),
  ]);
  check('held: two parallel uses of one approval pay once', [u1, u2].filter((x) => x.status === 'paid').length === 1 && hits('/gen', true) === p0 + 1, `${why(u1)} | ${why(u2)}`);
  // the merchant raises the price or changes pay-to between approval and use: not paid with that approval
  const r2 = await pay('/gen?price=50000', { method: 'POST', body: { prompt: 'held-2' } });
  decide(r2.approval_id, 'approve', 'test');
  const up = await pay('/gen?price=60000', { method: 'POST', body: { prompt: 'held-2' }, approvalId: r2.approval_id });
  check('held: another price (another URL query) with the approval: refused', up.status === 'blocked' && /different parameters/.test(up.reason ?? ''), why(up));
  // a 402 on the paid POST with other requirements: payment_failed, never re-signed or re-sent
  paidAnswer = [402, { 'PAYMENT-REQUIRED': b64({ x402Version: 2, accepts: accepts('900000', '0x3333333333333333333333333333333333333333') }) }, '{}'];
  const sp = spends().length, p1 = hits('/gen', true);
  const again = await pay('/gen?price=50000', { method: 'POST', body: { prompt: 'held-2' }, approvalId: r2.approval_id });
  paidAnswer = null;
  check('held: a new 402 on the paid POST: payment_failed, one paid request, one spend at the approved price', again.status === 'payment_failed' && hits('/gen', true) === p1 + 1 && spends().length === sp + 1 && spends().at(-1).valueUsd === 0.05 && spends().at(-1).payTo === PAY_TO, why(again));
}
{
  // idempotency: one key, the same bytes as a string and as an object, or content_type left out vs given: refused, never a second paid POST
  const on = await mcp({});
  const p0 = hits('/gen', true);
  const k1 = await on.call('x402_pay', { url: `${base}/gen?price=900`, method: 'POST', body: { prompt: 'idem' }, idempotency_key: 'rt-key-1' });
  const k2 = await on.call('x402_pay', { url: `${base}/gen?price=900`, method: 'POST', body: '{"prompt":"idem"}', idempotency_key: 'rt-key-1' });
  const k3 = await on.call('x402_pay', { url: `${base}/gen?price=900`, method: 'POST', body: { prompt: 'idem' }, content_type: 'application/json', idempotency_key: 'rt-key-1' });
  const k4 = await on.call('x402_pay', { url: `${base}/gen?price=900`, method: 'POST', body: { prompt: 'idem' }, idempotency_key: 'rt-key-1' });
  check('held: idempotency: variants under one key are refused and the replay pays nothing', k1.status === 'paid' && k2.status === 'blocked' && k3.status === 'blocked' && k4.status === 'paid' && hits('/gen', true) === p0 + 1, `${k1.status} ${k2.status} ${k3.status} ${k4.status} ${hits('/gen', true) - p0}`);
  // a body nested far below what canonical JSON takes, through MCP with a key: refused, the server keeps answering
  let deep = '{"prompt":"x","d":'; for (let i = 0; i < 5000; i++) deep += '{"d":'; deep += '1' + '}'.repeat(5001);
  const d = await on.call('x402_pay', { url: `${base}/gen?price=900`, method: 'POST', body: JSON.parse(deep), idempotency_key: 'rt-key-deep' });
  const alive = await on.call('x402_quote', { url: `${base}/gen?price=900`, method: 'POST', body: { prompt: 'still' } });
  check('held: a 5000-deep object body is refused and the server still answers', d.status !== 'paid' && alive.paywalled === true, `${why(d)} | ${alive.status}`);
  // the ledger with POST entries (httpMethod, bodyDigest) still verifies, and only x402 POST entries carry them
  const v = await on.call('verify_ledger', {});
  const posts = lines().filter((e) => e.httpMethod != null || e.bodyDigest != null);
  check('held: verify_ledger passes with POST entries; only x402 entries carry httpMethod / bodyDigest, well formed', /ok|valid|verified|intact/i.test(JSON.stringify(v).slice(0, 400)) && !/broken|mismatch|tamper/i.test(JSON.stringify(v).slice(0, 400)) && posts.length > 0 && posts.every((e) => e.tool === 'x402' && e.httpMethod === 'POST' && /^[0-9a-f]{64}$/.test(e.bodyDigest ?? '')), JSON.stringify(v).slice(0, 200));
  await on.close();
}
{
  // flag spelling and the config file
  const env = {};
  mergeConfig(env, { LEEWAY_X402_POST: 'preview' }, { trusted: true });
  check('held: a trusted config.env cannot turn the POST preview on', env.LEEWAY_X402_POST === undefined && !X.x402PostOn(env));
  check('held: only "preview" turns it on (on, 1, true, previews: off)', ['on', '1', 'true', 'previews', 'preview2', ''].every((v) => !X.x402PostOn({ LEEWAY_X402_POST: v })) && X.x402PostOn({ LEEWAY_X402_POST: ' Preview ' }));
  // flag off through MCP (hands-on review 1.10, Q4): the SDK drops method/body, and the call was sent as a GET (the
  // POST-only merchant answered 405, free). Now the call is refused with LEEWAY_X402_POST named, and nothing is requested
  const before = process.env.LEEWAY_X402_POST;
  delete process.env.LEEWAY_X402_POST;
  const off = await mcp({});
  const p0 = hits('/gen', true), n0 = seen.length;
  const r = await off.call('x402_pay', { url: `${base}/gen?price=900`, method: 'POST', body: { prompt: 'off' } });
  check('Q4: flag off through MCP: x402_pay with method POST is refused, naming LEEWAY_X402_POST; nothing requested, nothing paid', r.status === 'blocked' && /LEEWAY_X402_POST/.test(r.reason ?? '') && seen.length === n0 && hits('/gen', true) === p0, why(r));
  for (const [name, args, what] of [['x402_quote', { url: `${base}/gen?price=900`, method: 'POST', body: { prompt: 'off' } }, 'method POST and a body'], ['x402_quote', { url: `${base}/gen?price=900`, method: 'post' }, 'method "post"'], ['x402_quote', { url: `${base}/gen?price=900`, body: 'x' }, 'a body alone'], ['x402_pay', { url: `${base}/gen?price=900`, content_type: 'text/plain' }, 'content_type alone']]) {
    const k = seen.length;
    const o = await off.call(name, args);
    check(`Q4: flag off through MCP: ${name} with ${what} is refused, nothing requested`, o.status === 'blocked' && o.reason === TOOLS.POST_OFF_REFUSAL && seen.length === k, why(o));
  }
  const offq = off.tools.find((t) => t.name === 'x402_quote');
  check('Q3/Q4: flag off: x402_quote is unchanged (url only, read-only)', Object.keys(offq?.inputSchema?.properties ?? {}).join(',') === 'url' && offq?.annotations?.readOnlyHint === true, JSON.stringify(offq?.annotations));
  const k1 = seen.length;
  const plain = await off.call('x402_quote', { url: `${base}/gen?price=900`, method: 'GET' });
  check('Q4: flag off: method "GET" alone still runs as before (a GET)', plain.status !== 'blocked' && seen.length === k1 + 1 && seen.at(-1).method === 'GET', why(plain));
  const k2 = seen.length;
  const keyed = await off.call('x402_pay', { url: `${base}/gen?price=900`, method: 'POST', idempotency_key: 'q4-key-0001' });
  const again = await off.call('x402_pay', { url: `${base}/gen?price=900`, idempotency_key: 'q4-key-0001' });
  check('Q4: a refused POST leaves no idempotency record: the same key without method runs', keyed.status === 'blocked' && again.status !== 'blocked' && seen.length === k2 + 1 && seen.at(-1).method === 'GET', why(again));
  check('Q4: direct callers get the same refusal text from x402Request (it names LEEWAY_X402_POST)', /LEEWAY_X402_POST/.test(X.x402Request({ method: 'POST' }, { enabled: false }).error ?? ''));
  await off.close();
  process.env.LEEWAY_X402_POST = before;
}

/* ---------------- re-review 1.10, R5: the Q4 check must be in the SDK's call path, or every POST is refused ---------------- */
{
  check('R5: with the installed SDK the self-check passes (the wrapper sees an undeclared method: "POST")', (await TOOLS.postArgSelfCheck()).ok === true);
  // an SDK that keeps validateToolInput but never calls the instance's (the wrapper is set and silently not used)
  const { McpServer } = await import('@modelcontextprotocol/sdk/server/mcp.js');
  class NoWrapperSdk extends McpServer {
    constructor(...a) { super(...a); const orig = McpServer.prototype.validateToolInput; Object.defineProperty(this, 'validateToolInput', { get: () => orig, set: () => {}, configurable: true }); }
  }
  TOOLS._mcpServerClassForTest(NoWrapperSdk);
  const chk = await TOOLS.postArgSelfCheck();
  check('R5: an SDK that never calls the wrapper fails the self-check, with the reason', chk.ok === false && /did not pass a call through McpServer\.validateToolInput/.test(chk.why ?? ''), JSON.stringify(chk));
  const sim = await mcp({});
  const n0 = seen.length;
  const p = await sim.call('x402_pay', { url: `${base}/gen?price=900`, method: 'POST', body: { prompt: 'r5' } });
  const q = await sim.call('x402_quote', { url: `${base}/gen?price=900`, method: 'POST', body: { prompt: 'r5' } });
  const ct = await sim.call('x402_quote', { url: `${base}/gen?price=900`, content_type: 'text/plain', method: 'POST' });
  check('R5: fail closed: with the preview on, x402_pay and x402_quote with method POST are refused, naming the reason; nothing requested', p.status === 'blocked' && q.status === 'blocked' && ct.status === 'blocked' && /could not confirm that it sees the arguments/.test(p.reason ?? '') && /could not confirm/.test(q.reason ?? '') && seen.length === n0, why(p));
  const g = await sim.call('x402_quote', { url: `${base}/gen?price=900`, method: 'GET' });
  check('R5: a GET still runs', g.status !== 'blocked' && seen.length === n0 + 1 && seen.at(-1).method === 'GET', why(g));
  const tl = sim.tools.find((t) => t.name === 'x402_quote');
  check('R5: the tool list does not change (the POST arguments stay declared with the preview on)', Object.keys(tl?.inputSchema?.properties ?? {}).sort().join(',') === 'body,content_type,method,url');
  await sim.close();
  const { doctor } = await import('../src/console.js');
  const lines = [];
  await doctor({ env: { ...process.env, LEEWAY_RPC_BASE: 'http://127.0.0.1:9', LEEWAY_RPC_BASE_SEPOLIA: 'http://127.0.0.1:9', LEEWAY_RPC_ETHEREUM: 'http://127.0.0.1:9' }, out: (l) => lines.push(String(l)), health: true });
  check('R5: doctor shows the failed check as a problem row', lines.some((l) => /x402 POST\s+the argument check is not in the MCP SDK's call path/.test(l)), lines.filter((l) => /x402/.test(l)).join(' | ').slice(0, 300));
  TOOLS._mcpServerClassForTest(null);
  check('R5: the real SDK passes again after the hook is reset', (await TOOLS.postArgSelfCheck()).ok === true);
}

merchant.close();
fs.rmSync(dir, { recursive: true, force: true });
if (failed) { console.log(`\n${failed} x402 POST red-team check(s) failed`); process.exit(1); }
console.log('\nall x402 POST red-team checks passed');
process.exit(0);
