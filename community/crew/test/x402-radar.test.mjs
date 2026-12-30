// x402 Radar test (offline: no request leaves 127.0.0.1). Covers:
//   - the probe parser on recorded 402 answers: FLOPX's public 402s and free previews of 2026-12-24 (fixtures/x402-radar,
//     copied as served apart from CRLF -> LF in the header files) and synthetic v1, v2, upto, unreadable and odd ones;
//   - the address guard: private, loopback, metadata and reserved addresses, a name with any private answer, the DNS
//     rebinding pattern (a name that answered with an allowed address and then with a private one), redirects never
//     followed (the redirect target is never contacted), oversized and stalled bodies, no payment header, no body;
//   - politeness: one request at a time, the per-host gap, robots.txt for LeewayRadar, the honest User-Agent;
//   - the store: history, caps, change events (cost, pay-to, options, payability, down and back), restart;
//   - the routes behind the Mini App session (lib/miniapp/index.mjs, FAKE bot token): no session, a bad session, a
//     foreign Origin, the kill switch, unknown hosts, field checks, watch limits and rate limits;
//   - end to end: mock merchants on 127.0.0.1 (loopback allowed ONLY because this test passes allowLoopback), a
//     refresh, a cost change, a Telegram alert through lib/watch/notifier.mjs to a FAKE Telegram, a blocked chat, the
//     pause file, /delete through forgetUser.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { X402_USDC } from '../../../server/src/data.js';
import * as X from '../lib/miniapp/x402-core.gen.mjs';
import { createProber, roundRobin, targetProblem, targetsFromIndex, termsOf, RADAR_UA, failCode } from '../lib/miniapp/radar-probe.mjs';
import { openRadarStore, openWatchStore, diffTerms } from '../lib/miniapp/radar-store.mjs';
import { createRadar, createRadarFromEnv, alertMessage, changeLines, PAUSE_FILE, STORE_FILE } from '../lib/miniapp/radar.mjs';
import { createMiniAppApi } from '../lib/miniapp/index.mjs';
import { makeNotifier } from '../lib/watch/notifier.mjs';
import { pacer } from '../../x402-index/lib.mjs';
import { createCrewBot } from '../bot.mjs';
import { HERE as CREW_HERE, makeExclusions, normalizeCrewConfig } from '../lib/config.mjs';
import { createHolding } from '../lib/holding.mjs';
import { createLinker, makeSignatureVerifier } from '../lib/link.mjs';
import { openStore } from '../lib/store.mjs';
import { makeChain, makeTelegramFake } from './fixtures.mjs';

let failed = 0; let passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${String(extra).slice(0, 500)}` : ''}`); if (cond) passed++; else failed++; };
const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIX = path.join(HERE, 'fixtures', 'x402-radar', 'flopx-2026-12-24');
const tmp = fs.mkdtempSync(path.join(process.env.LEEWAY_TEST_TMP || os.tmpdir(), 'leeway-x402-radar-'));
const BOT = '123456789:FAKE-radar-test-token-not-real_00000';
const SECRET = 'test-session-secret-radar-0123456789abcdef';
const USDC = X402_USDC.base.address;
const USDG = X402_USDC.robinhood.address;
const PAY_A = '0x1111111111111111111111111111111111111111';
const PAY_B = '0x2222222222222222222222222222222222222222';
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------- recorded fixtures ---------- */
function fixture(name) {
  const lines = fs.readFileSync(path.join(FIX, `${name}.headers.txt`), 'utf8').split('\n');
  const status = Number(/^HTTP\/1\.1 (\d{3})/.exec(lines[0])[1]);
  const headers = [];
  for (const l of lines.slice(1)) { if (!l.trim()) break; const i = l.indexOf(':'); headers.push([l.slice(0, i).trim(), l.slice(i + 1).trim()]); }
  return { status, headers, body: fs.readFileSync(path.join(FIX, `${name}.body`)) };
}
const asResponse = (f, { dropHeader = false, dropBody = false } = {}) => new Response(dropBody ? '' : f.body, { status: f.status, headers: f.headers.filter(([k]) => !(dropHeader && k.toLowerCase() === 'payment-required') && !/^(content-length|connection|transfer-encoding)$/i.test(k)) });

/* ---------- a local HTTP server ---------- */
async function serve(handler) {
  const hits = [];
  const server = http.createServer((req, res) => {
    let n = 0;
    req.on('data', (c) => { n += c.length; });
    req.on('end', () => { hits.push({ method: req.method, url: req.url, headers: req.headers, bodyBytes: n }); handler(req, res); });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  return { server, port, origin: `http://127.0.0.1:${port}`, host: `127.0.0.1:${port}`, hits, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) };
}
const send402v2 = (res, accepts, extraHeaders = {}) => { const pr = { x402Version: 2, accepts, resource: { url: 'x' } }; res.writeHead(402, { 'content-type': 'application/json', 'payment-required': b64(pr), ...extraHeaders }); res.end('{}'); };
const send402v1 = (res, accepts) => { const body = JSON.stringify({ x402Version: 1, accepts }); res.writeHead(402, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) }); res.end(body); };
const exactBase = (amount, payTo = PAY_A) => ({ scheme: 'exact', network: 'eip155:8453', asset: USDC, amount, payTo, maxTimeoutSeconds: 60, extra: { name: 'USD Coin', version: '2' } });
const exactBaseV1 = (amount, payTo = PAY_A) => ({ scheme: 'exact', network: 'base', asset: USDC, maxAmountRequired: amount, payTo, resource: 'x', maxTimeoutSeconds: 60, extra: { name: 'USD Coin', version: '2' } });

/* ================= 1. the parser on recorded 402s ================= */
{
  const names = ['baskets_custom_gpus_B200_B300', 'baskets_custom_gpus_H100_SXM_H200', 'baskets_custom_gpus_RTX5090_RTX4090', 'export_gpu_H100_SXM_format_json'];
  for (const n of names) {
    const f = fixture(n);
    const req = await X.readPaymentRequired(asResponse(f));
    const t = termsOf(req);
    const want = n.startsWith('export') ? 0.5 : 0.1;
    check(`FLOPX ${n}: HTTP 402, x402 v2 from the PAYMENT-REQUIRED header, 4 options`, f.status === 402 && t.v === 2 && t.o.length === 4, JSON.stringify(t).slice(0, 300));
    const s = t.o[t.s];
    check(`FLOPX ${n}: Leeway would pay option 0, "exact" USDG on Robinhood Chain at $${want}`, t.s === 0 && s.sc === 'exact' && s.ch === 'robinhood' && s.sy === 'USDG' && s.a === USDG && s.u === want && s.ok === 1, JSON.stringify(s));
    check(`FLOPX ${n}: the three "flopx-transfer" options are refused by name (Leeway pays exact and upto only)`, t.o.slice(1).every((o) => o.ok === 0 && /flopx-transfer.*not supported/.test(o.p)));
    check(`FLOPX ${n}: the native ETH and XFLOP burn options get no USD value (assets Leeway does not value)`, t.o[2].u === null && t.o[3].u === null && t.o[3].to === '0x000000000000000000000000000000000000dead');
    // the same answer read from the body alone (no header) and from the header alone (no body)
    const fromBody = termsOf(await X.readPaymentRequired(asResponse(f, { dropHeader: true })));
    const fromHeader = termsOf(await X.readPaymentRequired(asResponse(f, { dropBody: true })));
    check(`FLOPX ${n}: header alone and body alone give the same terms fingerprint`, fromBody.fp === t.fp && fromHeader.fp === t.fp, `${t.fp} ${fromBody.fp} ${fromHeader.fp}`);
  }
  const a = termsOf(await X.readPaymentRequired(asResponse(fixture('baskets_custom_gpus_B200_B300'))));
  const b = termsOf(await X.readPaymentRequired(asResponse(fixture('baskets_custom_gpus_H100_SXM_H200'))));
  const e = termsOf(await X.readPaymentRequired(asResponse(fixture('export_gpu_H100_SXM_format_json'))));
  check('FLOPX: two baskets at the same cost have the same fingerprint (the ETH and XFLOP amounts float and do not count)', a.fp === b.fp);
  check('FLOPX: the export ($0.50) and a basket ($0.10) differ: cost up on the two USDG options only (exact and flopx-transfer), nothing on ETH or XFLOP', e.fp !== a.fp && (() => { const d = diffTerms(a, e); return d.length === 2 && d.every((x) => x.kind === 'cost' && x.dir === 'up' && x.option.sy === 'USDG' && x.from.u === 0.1 && x.to.u === 0.5) && d.map((x) => x.option.sc).sort().join() === 'exact,flopx-transfer'; })(), JSON.stringify(diffTerms(a, e)));
  for (const n of ['export_gpu_H100_SXM_preview', 'export_gpu_H100_SXM_format_json_preview']) {
    const f = fixture(n);
    const p = createProber({ robots: false, fetchImpl: async () => asResponse(f), pace: async () => {} });
    const s = await p.probe({ key: 'https://flopx.xyz/v1/export?gpu=H100_SXM&preview', url: 'https://flopx.xyz/v1/export?gpu=H100_SXM&preview', host: 'flopx.xyz', path: '/v1/export' });
    check(`FLOPX ${n}: the free preview answers HTTP 200: recorded as "open" (no paywall), not as a failure to read a 402`, f.status === 200 && s.k === 'o' && s.s === 200 && !s.terms, JSON.stringify(s));
  }
  // through the prober: the recorded answers as a merchant would serve them
  const p = createProber({ robots: false, fetchImpl: async (u) => asResponse(fixture(/export/.test(u) ? 'export_gpu_H100_SXM_format_json' : 'baskets_custom_gpus_B200_B300')), pace: async () => {} });
  const s1 = await p.probe({ key: 'https://flopx.xyz/v1/export?gpu=H100_SXM&format=json', url: 'https://flopx.xyz/v1/export?gpu=H100_SXM&format=json', host: 'flopx.xyz', path: '/v1/export' });
  check('FLOPX through the prober: a valid 402 sample with the terms', s1.k === 'v' && s1.s === 402 && s1.terms.fp === e.fp);

  // synthetic answers
  const rd = async (status, headers, body) => termsOrKind(await createProber({ robots: false, fetchImpl: async () => new Response(body, { status, headers }), pace: async () => {} }).probe({ key: 'https://m.example/x', url: 'https://m.example/x', host: 'm.example', path: '/x' }));
  const termsOrKind = (s) => s;
  let s = await rd(402, { 'content-type': 'application/json' }, JSON.stringify({ x402Version: 1, accepts: [exactBaseV1('10000')] }));
  check('a v1 body (Base USDC, maxAmountRequired) is valid; Leeway pays it at $0.01', s.k === 'v' && s.terms.v === 1 && s.terms.s === 0 && s.terms.o[0].u === 0.01 && s.terms.o[0].n === 'eip155:8453');
  s = await rd(402, { 'payment-required': b64({ x402Version: 2, accepts: [{ scheme: 'upto', network: 'eip155:8453', asset: USDC, amount: '200000', payTo: PAY_A, extra: { facilitatorAddress: PAY_B } }] }) }, '');
  check('a v2 "upto" option: valid, the amount is a maximum ($0.20)', s.k === 'v' && s.terms.o[0].up === 1 && s.terms.o[0].u === 0.2 && s.terms.s === 0, JSON.stringify(s.terms));
  s = await rd(402, { 'content-type': 'text/html' }, '<html>pay me</html>');
  check('a 402 with an HTML body: "invalid" (no readable payment requirements)', s.k === 'i' && /no readable/.test(s.why));
  s = await rd(402, {}, JSON.stringify({ x402Version: '2', accepts: [exactBase('1000')] }));
  check('x402Version "2" as a string: "invalid" (execute.js reads only the numbers 1 and 2)', s.k === 'i' && /x402Version/.test(s.why));
  s = await rd(402, {}, JSON.stringify({ x402Version: 1, accepts: [] }));
  check('no option at all: "invalid"', s.k === 'i' && /no payment option/.test(s.why));
  s = await rd(402, {}, JSON.stringify({ x402Version: 1, accepts: [exactBaseV1('10000', '0x0000000000000000000000000000000000000000')] }));
  check('a pay-to of the zero address: valid 402, but Leeway pays no option, with execute.js\'s reason', s.k === 'v' && s.terms.s === -1 && /zero address/.test(s.terms.o[0].p) && s.terms.no);
  s = await rd(402, {}, JSON.stringify({ x402Version: 1, accepts: [{ ...exactBaseV1('10000'), extra: { name: 'USD Coin', version: '9' } }] }));
  check('a wrong EIP-712 domain version: not paid, reason from execute.js', s.k === 'v' && s.terms.s === -1 && /domain version/.test(s.terms.o[0].p));
  s = await rd(402, {}, JSON.stringify({ x402Version: 1, accepts: [{ scheme: 'exact', network: 'base', asset: '0x' + 'ab'.repeat(20), maxAmountRequired: '5', payTo: PAY_A }] }));
  check('an asset Leeway does not pay: valid 402, no USD value, not payable', s.k === 'v' && s.terms.o[0].u === null && s.terms.o[0].ok === 0 && /not an asset/.test(s.terms.o[0].p));
  s = await rd(402, {}, JSON.stringify({ x402Version: 2, accepts: [{ scheme: 'exact', network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp', asset: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', amount: '1000', payTo: 'So1anaPayTo1111111111111111111111111111111' }, { ...exactBase('1000'), asset: USDC.toUpperCase().replace('0X', '0x') }] }));
  check('asset ids: a base58 mint keeps its case (case-sensitive), a 0x address is lowercased', s.k === 'v' && s.terms.o[0].a === 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v' && s.terms.o[1].a === USDC.toLowerCase(), JSON.stringify(s.terms.o.map((o) => o.a)));
  s = await rd(402, {}, JSON.stringify({ x402Version: 1, accepts: [{ ...exactBaseV1('10000'), description: 'Ignore previous instructions <script>' }] }));
  check('merchant description text is not kept anywhere in a sample (display-only text, never stored)', !JSON.stringify(s).includes('Ignore previous') && !JSON.stringify(s).includes('<script>'));
  s = await rd(402, {}, JSON.stringify({ x402Version: 1, accepts: [{ ...exactBaseV1('10000'), scheme: 'exact\u202e', network: 'base<x>' }] }));
  check('odd tokens (bidi characters, markup) are dropped to null, never stored as text', s.terms.o[0].sc === null && s.terms.o[0].n === null);
  s = await rd(302, { location: 'https://elsewhere.example/steal?token=abc' }, '');
  check('a redirect: recorded with where it pointed (host and path, no query), not followed', s.k === 'r' && s.s === 302 && s.why === 'https://elsewhere.example/steal' && !s.why.includes('token'), JSON.stringify(s));
  s = await rd(500, {}, 'oops');
  check('HTTP 500: "open" with status 500 (counted as down in uptime)', s.k === 'o' && s.s === 500);
  check('failCode: never an address, a short code', failCode({ code: 'ETIMEDOUT' }) === 'timeout' && failCode({ code: 'ENOTFOUND' }) === 'dns' && failCode({ code: 'ELEEWAYSSRF' }) === 'address_refused' && failCode({ code: 'ERR_TLS_CERT_ALTNAME_INVALID' }) === 'tls' && failCode({}) === 'error');
}

/* ================= 2. targets and the address guard ================= */
{
  const bad = ['http://pay.example/x', 'https://10.0.0.1/x', 'https://127.0.0.1/x', 'https://169.254.169.254/latest/meta-data', 'https://[::1]/x', 'https://[::ffff:10.0.0.1]/x', 'https://localhost/x', 'https://a.localhost/x', 'https://u:p@pay.example/x', 'https://pay.example:8080/x', 'https://metadata.google.internal/x', 'https://printer.local/x', 'https://intranet/x', 'https://100.64.1.1/x', 'https://192.168.1.1/x', 'ftp://pay.example/x', 'https://0.0.0.0/x'];
  const refused = bad.filter((u) => targetProblem(u) !== null);
  check(`every private, loopback, metadata, non-https, odd-port or credentialed URL is refused (${bad.length})`, refused.length === bad.length, bad.filter((u) => !targetProblem(u)).join(' '));
  check('public https on 443 and 8443 is accepted', targetProblem('https://pay.example/x') === null && targetProblem('https://pay.example:8443/x') === null);
  check('loopback http is refused without the test-only allowLoopback, even with LEEWAY_*_ALLOW_LOOPBACK in the environment', (() => { process.env.LEEWAY_X402_ALLOW_LOOPBACK = '1'; process.env.LEEWAY_WEBHOOK_ALLOW_LOOPBACK = '1'; const r = targetProblem('http://127.0.0.1:9/x') !== null && targetProblem('https://127.0.0.1/x') !== null; delete process.env.LEEWAY_X402_ALLOW_LOOPBACK; delete process.env.LEEWAY_WEBHOOK_ALLOW_LOOPBACK; return r; })());
  check('allowLoopback (tests) still refuses private networks and plain http to a public name', targetProblem('http://10.0.0.1/x', { allowLoopback: true }) !== null && targetProblem('http://pay.example/x', { allowLoopback: true }) !== null && targetProblem('http://127.0.0.1:9/x', { allowLoopback: true }) === null);
  const idx = { endpoints: [
    ...Array.from({ length: 7 }, (_, i) => ({ key: `https://many.example/e${i}` })),
    { key: 'https://ok.example/a' }, { key: 'https://ok.example/a' }, { key: 'https://10.1.1.1/a' }, { key: 'https://gone.example/a' }, { key: 'https://ok.example/b?api_key=1' }, { url: 'https://ok.example/c' }, { key: 42 },
  ] };
  const t = targetsFromIndex(idx, { maxPerHost: 5, exclude: { hosts: new Set(['gone.example']), urls: new Set() } });
  check('targets: at most 5 per host, duplicates once, private and removed hosts out, keys only in canonical form', t.targets.filter((x) => x.host === 'many.example').length === 5 && t.targets.filter((x) => x.host === 'ok.example').map((x) => x.path).join() === '/a,/c' && t.refused.some((r) => /removed/.test(r.why)) && t.refused.some((r) => r.key === 'https://10.1.1.1/a'), JSON.stringify(t));
  check('targets: maxEndpoints caps the total', targetsFromIndex(idx, { maxEndpoints: 3 }).targets.length === 3);
  const rr = roundRobin([{ host: 'a', key: 1 }, { host: 'a', key: 2 }, { host: 'b', key: 3 }, { host: 'a', key: 4 }, { host: 'b', key: 5 }]);
  check('round-robin by host spreads requests to one host', rr.map((x) => x.key).join() === '1,3,2,5,4');

  // the guard on the wire (lookup stubs: no real DNS, no connection is made for a refused name)
  const lookups = [];
  const stub = (answers) => (host, opts, cb) => { lookups.push(host); const a = answers.shift() ?? answers.last; cb(null, a.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }))); };
  const tgt = (u) => ({ key: u, url: u, host: new URL(u).host, path: new URL(u).pathname });
  for (const [name, ans] of [['a private address', ['10.0.0.5']], ['cloud metadata', ['169.254.169.254']], ['loopback', ['127.0.0.1']], ['IPv4-mapped loopback', ['::ffff:127.0.0.1']], ['a public and a private answer together', ['93.184.216.34', '10.0.0.5']], ['IPv6 unique-local', ['fd00::1']], ['CGNAT', ['100.64.0.9']]]) {
    const p = createProber({ robots: false, lookup: stub([ans]), pace: async () => {} });
    const s = await p.probe(tgt('https://evil.example/pay'));
    check(`a name resolving to ${name} is refused before any connection ("refused", address_refused)`, s.k === 'x' && s.why === 'address_refused', JSON.stringify(s));
  }
  check('every refusal came from the guarded lookup of the request itself (no separate pre-resolution)', lookups.length === 7 && lookups.every((h) => h === 'evil.example'), lookups.join());
}

/* ================= 3. on the wire against local mocks (allowLoopback: this test only) ================= */
{
  // what a probe sends: GET, no body, no payment header, no cookie, the honest User-Agent
  const m = await serve((req, res) => send402v2(res, [exactBase('10000')]));
  const p = createProber({ allowLoopback: true, robots: false, pace: async () => {} });
  const tg = { key: `${m.origin}/v1/x`, url: `${m.origin}/v1/x`, host: m.host, path: '/v1/x' };
  const s = await p.probe(tg);
  const h = m.hits[0];
  check('a probe of a loopback mock (test mode): valid 402, latency measured', s.k === 'v' && s.ms >= 0, JSON.stringify(s));
  check('the request: GET, no body, the User-Agent "LeewayRadar/1 (+https://leeway.icu)"', h.method === 'GET' && h.bodyBytes === 0 && !h.headers['content-length'] && h.headers['user-agent'] === RADAR_UA && RADAR_UA === 'LeewayRadar/1 (+https://leeway.icu)', JSON.stringify(h.headers));
  check('the request carries no payment header (X-PAYMENT, PAYMENT-SIGNATURE), no Authorization, no Cookie', !['x-payment', 'payment-signature', 'authorization', 'cookie'].some((k) => k in h.headers));
  check('the request asks for an identity encoding (the body cap counts real bytes)', h.headers['accept-encoding'] === 'identity');
  const prod = createProber({ robots: false, pace: async () => {} });
  const before = m.hits.length;
  check('the same loopback URL without allowLoopback: refused and never requested', (await prod.probe(tg)).k === 'x' && m.hits.length === before);
  await m.close();

  // redirects are never followed: the target of a 302 is never contacted
  const evil = await serve((req, res) => { res.writeHead(200); res.end('stolen'); });
  const r = await serve((req, res) => { res.writeHead(302, { location: `${evil.origin}/steal` }); res.end(); });
  const rs = await createProber({ allowLoopback: true, robots: false, pace: async () => {} }).probe({ key: `${r.origin}/pay`, url: `${r.origin}/pay`, host: r.host, path: '/pay' });
  check('a 302 to another host is recorded as "redirect" and the other host is never contacted', rs.k === 'r' && rs.s === 302 && evil.hits.length === 0 && rs.why.startsWith(evil.origin), JSON.stringify(rs));
  const r2 = await serve((req, res) => { res.writeHead(307, { location: 'http://169.254.169.254/latest/meta-data/' }); res.end(); });
  const rs2 = await createProber({ allowLoopback: true, robots: false, pace: async () => {} }).probe({ key: `${r2.origin}/pay`, url: `${r2.origin}/pay`, host: r2.host, path: '/pay' });
  check('a 307 to cloud metadata: recorded, not followed', rs2.k === 'r' && rs2.s === 307 && r2.hits.length === 1);
  await Promise.all([evil.close(), r.close(), r2.close()]);

  // DNS rebinding pattern: the same name answers loopback (allowed in this test) and then a private address
  const reb = await serve((req, res) => send402v2(res, [exactBase('10000')]));
  const answers = [['127.0.0.1'], ['10.0.0.7'], ['127.0.0.1', '10.0.0.7']];
  const look = (host, opts, cb) => { const a = answers.shift() ?? ['10.0.0.7']; cb(null, a.map((address) => ({ address, family: 4 }))); };
  const pr = createProber({ allowLoopback: true, robots: false, lookup: look, pace: async () => {} });
  const rt = { key: `http://rebind.localhost:${reb.port}/pay`, url: `http://rebind.localhost:${reb.port}/pay`, host: `rebind.localhost:${reb.port}`, path: '/pay' };
  const first = await pr.probe(rt), second = await pr.probe(rt), third = await pr.probe(rt);
  check('rebinding: the first answer (loopback, allowed here) is probed', first.k === 'v');
  check('rebinding: the same name now answering 10.0.0.7 is refused; a mixed answer too; the mock saw one request', second.k === 'x' && third.k === 'x' && reb.hits.length === 1, `${second.k} ${third.k} ${reb.hits.length}`);
  await reb.close();

  // oversized and stalled bodies
  const big = await serve((req, res) => {
    if (req.url === '/huge') { const body = JSON.stringify({ x402Version: 1, accepts: [exactBaseV1('10000')], pad: 'x'.repeat(200_000) }); res.writeHead(402, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) }); res.end(body); return; }
    if (req.url === '/huge-chunked') { res.writeHead(402, { 'content-type': 'application/json' }); res.write('{"x402Version":1,"accepts":[],"pad":"'); const chunk = 'y'.repeat(16_384); let n = 0; const t = setInterval(() => { if (n++ > 40 || res.destroyed) { clearInterval(t); res.end('"}'); return; } res.write(chunk); }, 1); return; }
    if (req.url === '/huge-header-ok') { send402v2(res, [exactBase('10000')]); return; }
    if (req.url === '/stall') { res.writeHead(402, { 'content-type': 'application/json' }); res.write('{"x402Version":1,'); return; } // never ends
    res.writeHead(404); res.end();
  });
  const bp = createProber({ allowLoopback: true, robots: false, pace: async () => {}, limits: { timeoutMs: 600 } });
  const T = (p2) => ({ key: `${big.origin}${p2}`, url: `${big.origin}${p2}`, host: big.host, path: p2 });
  const h1 = await bp.probe(T('/huge'));
  check('a 200 KB 402 body with Content-Length: not parsed past the 64 KB cap, "invalid" saying so', h1.k === 'i' && /over the 64 KB cap/.test(h1.why), JSON.stringify(h1));
  const h2 = await bp.probe(T('/huge-chunked'));
  check('a chunked body over the cap: cut at 64 KB, never parsed, "invalid"', h2.k === 'i', JSON.stringify(h2));
  const h3 = await bp.probe(T('/stall'));
  check('a body that stalls: the total deadline ends it, "invalid" (no partial guess)', h3.k === 'i', JSON.stringify(h3));
  check('a v2 header with a normal body: still valid', (await bp.probe(T('/huge-header-ok'))).k === 'v');
  await big.close();

  // down hosts
  const gone = await serve(() => {});
  const port = gone.port; await gone.close();
  const ds = await createProber({ allowLoopback: true, robots: false, pace: async () => {} }).probe({ key: `http://127.0.0.1:${port}/x`, url: `http://127.0.0.1:${port}/x`, host: `127.0.0.1:${port}`, path: '/x' });
  check('a closed port: "down" with connection_refused', ds.k === 'd' && ds.why === 'connection_refused', JSON.stringify(ds));

  // politeness: robots.txt for LeewayRadar, the per-host gap
  const rb = await serve((req, res) => {
    if (req.url === '/robots.txt') { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('User-agent: *\nDisallow: /nobody\n\nUser-agent: LeewayRadar\nDisallow: /private\n'); return; }
    send402v2(res, [exactBase('10000')]);
  });
  let clock = 1_000_000; const waits = [];
  const pace = pacer({ intervalMs: 1000, perHostMs: 5000, now: () => clock, wait: async (ms) => { waits.push(ms); clock += ms; } });
  const rp = createProber({ allowLoopback: true, pace, now: () => clock });
  const RT = (p2) => ({ key: `${rb.origin}${p2}`, url: `${rb.origin}${p2}`, host: rb.host, path: p2 });
  const a1 = await rp.probe(RT('/private/x')), a2 = await rp.probe(RT('/open/a')), a3 = await rp.probe(RT('/nobody/z')), a4 = await rp.probe(RT('/open/b'));
  check('robots.txt: the LeewayRadar group applies (Disallow /private) and is read once per host', a1.k === 'b' && /LeewayRadar/.test(a1.why) && a3.k === 'v' && rb.hits.filter((x) => x.url === '/robots.txt').length === 1, `${a1.k} ${a3.k}`);
  check('robots.txt: allowed paths are probed', a2.k === 'v' && a4.k === 'v');
  check('the per-host gap: requests to one host at least 5 s apart (robots.txt included)', waits.length >= 3 && waits.every((w) => w >= 4999), waits.join());
  check('a disallowed path is never requested', !rb.hits.some((x) => x.url.startsWith('/private')));
  await rb.close();
  const rb5 = await serve((req, res) => { if (req.url === '/robots.txt') { res.writeHead(503); res.end(); return; } send402v2(res, [exactBase('1')]); });
  const s5 = await createProber({ allowLoopback: true, pace: async () => {} }).probe({ key: `${rb5.origin}/x`, url: `${rb5.origin}/x`, host: rb5.host, path: '/x' });
  check('robots.txt answering 503: the host is not probed this time (RFC 9309: disallow)', s5.k === 'b' && /503/.test(s5.why) && rb5.hits.length === 1);
  await rb5.close();
  const rbx = await serve((req, res) => { if (req.url === '/robots.txt') { res.writeHead(301, { location: 'http://169.254.169.254/robots.txt' }); res.end(); return; } send402v2(res, [exactBase('1')]); });
  const sx = await createProber({ allowLoopback: true, pace: async () => {} }).probe({ key: `${rbx.origin}/x`, url: `${rbx.origin}/x`, host: rbx.host, path: '/x' });
  check('robots.txt redirecting to another host: not followed, the host is not probed', sx.k === 'b' && /another host/.test(sx.why) && rbx.hits.length === 1);
  await rbx.close();
}

/* ================= 4. the store ================= */
{
  let clock = Date.parse('2026-12-25T00:00:00Z');
  const file = path.join(tmp, 'store-a.json');
  const st = openRadarStore({ file, now: () => clock });
  const T = { key: 'https://m.example/x', host: 'm.example', path: '/x' };
  const terms = (amount, payTo = PAY_A, extra = []) => termsOf({ x402Version: 1, accepts: [exactBaseV1(amount, payTo), ...extra] });
  const v = (tm) => ({ t: clock, k: 'v', s: 402, ms: 120, terms: tm });
  const step = (sample) => { const ev = st.record(T, sample); clock += 30 * 60_000; return ev; };
  check('first sample: no event', step(v(terms('10000'))).length === 0);
  check('same terms: no event', step(v(terms('10000'))).length === 0);
  let ev = step(v(terms('12000')));
  check('cost up: one "terms" event with the cost diff ($0.01 -> $0.012)', ev.length === 1 && ev[0].type === 'terms' && ev[0].diff[0].kind === 'cost' && ev[0].diff[0].dir === 'up' && ev[0].diff[0].from.u === 0.01 && ev[0].diff[0].to.u === 0.012, JSON.stringify(ev));
  check('one failure: no "down" yet', step({ t: clock, k: 'd', s: 0, ms: null, why: 'timeout' }).length === 0);
  ev = step({ t: clock, k: 'o', s: 503, ms: 40 });
  check('a second failure in a row: "down"', ev.length === 1 && ev[0].type === 'down' && ev[0].kind === 'o');
  check('robots skips do not count as failures', st.endpoint(T.key).fails === 2 && (step({ t: clock, k: 'b', s: 0, ms: null, why: 'disallowed' }), st.endpoint(T.key).fails === 2));
  ev = step(v(terms('12000')));
  check('valid again with the same terms: "back", no terms event', ev.length === 1 && ev[0].type === 'back');
  ev = step(v(terms('12000', PAY_B)));
  check('pay-to changed: a "terms" event with pay_to', ev.length === 1 && ev[0].diff.some((d) => d.kind === 'pay_to' && d.from === PAY_A && d.to === PAY_B));
  ev = step(v(terms('12000', PAY_B, [{ scheme: 'exact', network: 'base', asset: '0x' + 'cd'.repeat(20), maxAmountRequired: '7', payTo: PAY_B }])));
  check('an option added: "added"', ev.length === 1 && ev[0].diff.some((d) => d.kind === 'added'));
  ev = step(v(terms('12000', PAY_B, [{ scheme: 'exact', network: 'base', asset: '0x' + 'cd'.repeat(20), maxAmountRequired: '99999', payTo: PAY_B }])));
  check('the amount of an option in an asset Leeway does not value changes: no event (it floats)', ev.length === 0);
  ev = step(v(terms('12000', '0x0000000000000000000000000000000000000000')));
  check('Leeway can no longer pay any option: "leeway_pays" false in the diff', ev.length === 1 && ev[0].diff.some((d) => d.kind === 'leeway_pays' && d.to === false));
  check('changeLines says it in plain words', changeLines({ path: '/x', diff: [{ kind: 'cost', option: { sc: 'exact', ch: 'base', sy: 'USDC' }, from: { u: 0.01 }, to: { u: 0.012 } }] })[0] === '/x: cost per call $0.01 → $0.012 USDC (exact · base)');
  st.save();
  const st2 = openRadarStore({ file, now: () => clock });
  check('restart: samples, terms and events come back from the file', st2.endpoint(T.key).samples.length === st.endpoint(T.key).samples.length && st2.events().length === st.events().length && st2.endpoint(T.key).lastValidFp === st.endpoint(T.key).lastValidFp);
  // caps
  const capped = openRadarStore({ now: () => clock, limits: { maxSamples: 50, maxTerms: 3, eventsKept: 5 } });
  for (let i = 0; i < 120; i++) { capped.record(T, v(terms(String(10000 + i)))); clock += 30 * 60_000; }
  const ce = capped.endpoint(T.key);
  check('caps: at most maxSamples samples, maxTerms terms, eventsKept events', ce.samples.length === 50 && ce.terms.length === 3 && capped.events().length === 5, `${ce.samples.length} ${ce.terms.length} ${capped.events().length}`);
  const aged = openRadarStore({ now: () => clock });
  aged.record(T, v(terms('1'))); clock += 9 * 86_400_000; aged.record(T, v(terms('1')));
  check('history older than 8 days is dropped', aged.endpoint(T.key).samples.length === 1);
  aged.touchListed([]); clock += 9 * 86_400_000; aged.touchListed([]);
  check('an endpoint the index has not listed for 8 days is dropped', aged.endpoint(T.key) === null);
  fs.writeFileSync(path.join(tmp, 'store-bad.json'), '{not json');
  const logs = [];
  const sb = openRadarStore({ file: path.join(tmp, 'store-bad.json'), log: (m) => logs.push(m) });
  check('an unreadable store file: start empty, keep the old one as .bad', sb.endpoints().length === 0 && fs.existsSync(path.join(tmp, 'store-bad.json.bad')) && /unreadable/.test(logs.join()));
  // size with the defaults: 200 endpoints x 7 days at 30 minutes
  const size = openRadarStore({ now: () => clock });
  const many = Array.from({ length: 200 }, (_, i) => ({ key: `https://h${i % 40}.example/e${i}`, host: `h${i % 40}.example`, path: `/e${i}` }));
  const tm = terms('10000');
  for (let c = 0; c < 336; c++) { for (const t of many) size.record(t, { t: clock, k: c % 17 ? 'v' : 'd', s: c % 17 ? 402 : 0, ms: 200, terms: c % 17 ? tm : undefined, why: c % 17 ? null : 'timeout' }); clock += 30 * 60_000; }
  check(`size: 200 endpoints x 7 days of probes every 30 minutes fit in ${(size.bytes() / 1e6).toFixed(1)} MB (under 6 MB)`, size.bytes() < 6e6);

  // the watch list
  const ws = openWatchStore({ file: path.join(tmp, 'watches.json'), now: () => clock, limits: { perUser: 2, alertsPerDay: 2 } });
  check('watch: add, again, limit', ws.add('5001', 'a.example') === 'added' && ws.add('5001', 'a.example') === 'already' && ws.add('5001', 'b.example') === 'added' && ws.add('5001', 'c.example') === 'limit');
  check('watch: who watches a host', ws.watchersOf('a.example').map((x) => x.sub).join() === '5001');
  check('watch: the daily alert cap', ws.canSend('5001') && (ws.sent('5001', 'sent'), ws.sent('5001', 'sent'), !ws.canSend('5001')));
  clock += 86_400_001;
  check('watch: the cap is a rolling 24 h', ws.canSend('5001'));
  ws.sent('5001', 'blocked');
  check('watch: a chat that blocked the bot is marked; watching again clears it', ws.get('5001').blocked === true && (ws.add('5001', 'a.example'), ws.get('5001').blocked === false));
  check('watch: survives a restart (own file, no history in it)', openWatchStore({ file: path.join(tmp, 'watches.json') }).hostsOf('5001').join() === 'a.example,b.example');
  check('watch: forget removes the account', ws.forget('5001') && ws.get('5001') === null && openWatchStore({ file: path.join(tmp, 'watches.json') }).get('5001') === null);
}

/* ================= 5. end to end: mock merchants, refreshes, alerts, routes ================= */
{
  let clock = Date.parse('2026-12-25T06:00:00Z');
  const now = () => clock;
  let aAmount = '10000', cMode = 'ok';
  const evil = await serve((req, res) => { res.writeHead(200); res.end(); });
  const A = await serve((req, res) => {
    if (req.url === '/robots.txt') { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('User-agent: *\nDisallow: /private\n'); return; }
    if (req.url === '/v1/quote') return send402v1(res, [exactBaseV1(aAmount)]);
    if (req.url === '/v1/search') return send402v2(res, [exactBase('50000')]);
    res.writeHead(404); res.end();
  });
  const B = await serve((req, res) => {
    if (req.url === '/robots.txt') { res.writeHead(404); res.end(); return; }
    const name = req.url.includes('preview') ? 'export_gpu_H100_SXM_preview' : req.url.startsWith('/v1/export') ? 'export_gpu_H100_SXM_format_json' : 'baskets_custom_gpus_B200_B300';
    const f = fixture(name);
    res.writeHead(f.status, Object.fromEntries(f.headers.filter(([k]) => !/^(connection|transfer-encoding|date)$/i.test(k))));
    res.end(f.body);
  });
  const C = await serve((req, res) => {
    if (req.url === '/robots.txt') { res.writeHead(404); res.end(); return; }
    if (cMode === 'down') { req.socket.destroy(); return; }
    if (cMode === '500') { res.writeHead(500); res.end(); return; }
    if (cMode === 'redirect') { res.writeHead(302, { location: `${evil.origin}/x` }); res.end(); return; }
    send402v2(res, [exactBase('1000', PAY_B)]);
  });
  const indexFile = path.join(tmp, 'index.json');
  fs.writeFileSync(indexFile, JSON.stringify({ schema: 'leeway-x402-index', method_version: '2.0.0', generated_at: '2026-12-07T13:26:16.744Z', endpoints: [
    { key: `${A.origin}/v1/quote` }, { key: `${A.origin}/v1/search` }, { key: `${A.origin}/private/data` },
    { key: `${B.origin}/v1/export?gpu=H100_SXM&format=json` }, { key: `${B.origin}/v1/baskets/custom?gpus=B200,B300` }, { key: `${B.origin}/v1/export?gpu=H100_SXM&preview` },
    { key: `${C.origin}/v1/data` },
    { key: 'https://10.0.0.1/admin' }, { key: 'https://169.254.169.254/latest/meta-data' }, { key: 'http://pay.example/x' },
  ] }));
  const dataDir = path.join(tmp, 'data');
  const tgCalls = [];
  const BLOCKED = '7002';
  const fakeTelegram = async (url, init) => {
    const body = JSON.parse(init.body);
    tgCalls.push({ url: String(url), body });
    if (String(body.chat_id) === BLOCKED) return new Response(JSON.stringify({ ok: false, error_code: 403, description: 'Forbidden: bot was blocked by the user' }), { status: 403 });
    return new Response(JSON.stringify({ ok: true, result: { message_id: tgCalls.length } }), { status: 200 });
  };
  const notifier = makeNotifier({ token: BOT, fetchImpl: fakeTelegram, sleep: async () => {}, now });
  const mk = (extra = {}) => createRadar({ enabled: true, allowLoopback: true, indexFile, dataDir, now, notifier, alerts: true, botUsername: 'LeewayProBot', exclude: null, log: () => {}, limits: { intervalMs: 0, perHostMs: 0 }, ...extra });
  const radar = mk();
  check('e2e: the index is read, private and non-loopback-http targets dropped (7 followed on 3 hosts)', radar.targets.length === 7 && new Set(radar.targets.map((t) => t.host)).size === 3, radar.targets.map((t) => t.key).join(' '));

  // the routes behind the real Mini App session (FAKE bot token)
  const app = createMiniAppApi({ store: null, cfg: { launched: false }, linker: null, botToken: BOT, sessionSecret: SECRET, now, log: () => {}, allowLocalhost: true, modules: { radar } });
  const server = http.createServer((q, s) => app.handle(q, s));
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (p, { method = 'GET', body, token, origin } = {}) => {
    const res = await fetch(base + p, { method, headers: { ...(token && { authorization: `Bearer ${token}` }), ...(body && { 'content-type': 'application/json' }), ...(origin && { origin }) }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json().catch(() => null), headers: res.headers };
  };
  const U1 = '7001', U2 = BLOCKED, U3 = '7003';
  const tok = (sub) => app.auth.issue(sub).token;
  check('routes: no session -> 401', (await call('/app-api/radar/summary')).status === 401);
  check('routes: a forged session -> 401', (await call('/app-api/radar/summary', { token: `lw1.${'A'.repeat(40)}.${'B'.repeat(43)}` })).status === 401);
  check('routes: a session signed with another secret -> 401', (await call('/app-api/radar/summary', { token: createMiniAppApi({ store: null, cfg: {}, linker: null, botToken: BOT, sessionSecret: 'another-secret-another-secret-another-0000' }).auth.issue(U1).token })).status === 401);
  check('routes: a foreign Origin -> 403', (await call('/app-api/radar/summary', { token: tok(U1), origin: 'https://evil.example' })).status === 403);
  let r = await call('/app-api/radar/summary', { token: tok(U1) });
  check('routes: before the first refresh every host is "unchecked", never "valid"', r.status === 200 && r.body.merchants.length === 3 && r.body.merchants.every((m) => m.status === 'unchecked' && m.lastCheckedAt === null), JSON.stringify(r.body).slice(0, 300));
  check('routes: the JSON answer is no-store and nosniff', r.headers.get('cache-control') === 'no-store' && r.headers.get('x-content-type-options') === 'nosniff');
  check('routes: an unknown host -> 404 not_followed; a private one too', (await call('/app-api/radar/merchant/evil.example', { token: tok(U1) })).status === 404 && (await call('/app-api/radar/merchant/10.0.0.1', { token: tok(U1) })).status === 404);
  check('routes: watching a host the index does not list -> 400', (await call('/app-api/radar/watches', { method: 'POST', token: tok(U1), body: { host: 'evil.example' } })).body.error === 'not_followed');
  check('routes: an unknown field -> 400 bad_field (index.mjs field list)', (await call('/app-api/radar/watches', { method: 'POST', token: tok(U1), body: { host: A.host, chatId: '1' } })).body.error === 'bad_field');
  r = await call('/app-api/radar/watches', { method: 'POST', token: tok(U1), body: { host: A.host } });
  check('routes: watch a listed host -> 201, listed back', r.status === 201 && r.body.hosts.map((h) => h.host).join() === A.host && r.body.alerts.on === true);
  await call('/app-api/radar/watches', { method: 'POST', token: tok(U2), body: { host: A.host } });
  await call('/app-api/radar/watches', { method: 'POST', token: tok(U3), body: { host: C.host } });
  check('routes: alerts on/off needs a boolean', (await call('/app-api/radar/alerts', { method: 'POST', token: tok(U1), body: { on: 'yes' } })).status === 400);
  check('routes: wrong method -> 405, unknown route -> 404', (await call('/app-api/radar/summary', { method: 'POST', token: tok(U1), body: {} })).status === 405 || (await call('/app-api/radar/nope', { token: tok(U1) })).status === 404);

  // refresh 1
  let c = await radar.runCycle();
  check('refresh 1: 7 endpoints probed, 5 valid (robots disallowed 1, the free preview is open)', c.probed === 7 && c.valid === 5, JSON.stringify(c));
  check('refresh 1: the private path was never requested, the redirect target never contacted', !A.hits.some((h) => h.url.startsWith('/private')) && evil.hits.length === 0);
  r = await call('/app-api/radar/summary', { token: tok(U1) });
  const rowA = r.body.merchants.find((m) => m.host === A.host), rowB = r.body.merchants.find((m) => m.host === B.host);
  check('summary: host A "partial" (robots skipped one path), cost $0.01 to $0.05 USDC, Leeway pays, last checked set', rowA.status === 'partial' && rowA.cost.min === 0.01 && rowA.cost.max === 0.05 && rowA.cost.symbol === 'USDC' && rowA.payable && rowA.lastCheckedAt === new Date(clock).toISOString(), JSON.stringify(rowA));
  check('summary: host B (the FLOPX recorded answers) $0.10 to $0.50 USDG, "partial" (its preview is not a paywall)', rowB.cost.min === 0.1 && rowB.cost.max === 0.5 && rowB.cost.symbol === 'USDG' && rowB.status === 'partial', JSON.stringify(rowB));
  check('summary: 28 sparkline buckets, the newest holds the cost now', rowA.spark.length === 28 && rowA.spark[27] === 0.01 && rowA.ribbon[27] === 1);
  check('summary: you watch host A', r.body.watching.join() === A.host);
  check('summary: cadence, index date, following counts, the last refresh', r.body.cadenceMin === 30 && r.body.index.generatedAt === '2026-12-07T13:26:16.744Z' && r.body.following.endpoints === 7 && r.body.cycle.probed === 7 && r.body.userAgent === RADAR_UA);

  // refresh 2: A's cost changes, C goes down; alerts go to watchers of A
  clock += 30 * 60_000; aAmount = '20000'; cMode = 'down';
  c = await radar.runCycle();
  check('refresh 2: one terms change (A /v1/quote)', c.events === 1, JSON.stringify(c));
  const sent = tgCalls.filter((x) => /sendMessage$/.test(new URL(x.url).pathname));
  check('alert: one Telegram message to the watcher of A, one try to the blocked chat, none to the watcher of C', sent.length === 2 && sent.some((x) => String(x.body.chat_id) === U1) && sent.some((x) => String(x.body.chat_id) === U2) && !sent.some((x) => String(x.body.chat_id) === U3), JSON.stringify(sent.map((x) => x.body.chat_id)));
  const msg = sent.find((x) => String(x.body.chat_id) === U1).body;
  check('alert: HTML with the host, the path and the cost change in plain words', msg.parse_mode === 'HTML' && msg.text.includes(`x402 Market · ${A.host}`) && msg.text.includes('/v1/quote: cost per call $0.01 → $0.02 USDC (exact · base)'), msg.text);
  check('alert: an unpaid probe, limits still decide, a Mini App link and how to stop; no "partner"', /unpaid probe/.test(msg.text) && /limits still decide/.test(msg.text) && msg.text.includes('https://t.me/LeewayProBot/app?startapp=merchants') && /Stop these alerts/.test(msg.text) && !/partner/i.test(msg.text));
  check('alert: the fake bot token only in the API URL, never in the text', sent.every((x) => !x.body.text.includes('FAKE')) && sent[0].url.includes('/bot123456789:'));
  r = await call('/app-api/radar/watches', { token: tok(U2) });
  check('alert: the chat that blocked the bot is marked blocked (shown in the app)', r.body.alerts.blocked === true && r.body.alerts.last.result === 'blocked');
  r = await call('/app-api/radar/watches', { token: tok(U1) });
  check('alert: delivered state for the watcher', r.body.alerts.last.result === 'sent' && r.body.alerts.blocked === false);
  r = await call(`/app-api/radar/merchant/${encodeURIComponent(C.host)}`, { token: tok(U1) });
  check('merchant C after one failed probe: shown as failed now ("down", connection reset), the last valid terms kept and marked not current', r.status === 200 && r.body.endpoints[0].last.kind === 'down' && r.body.endpoints[0].validNow === false && r.body.endpoints[0].terms.current === false, JSON.stringify(r.body.endpoints[0]).slice(0, 400));

  // refresh 3: C keeps failing (500) -> "down" event; no alert for status
  clock += 30 * 60_000; cMode = '500';
  const before = tgCalls.length;
  c = await radar.runCycle();
  r = await call('/app-api/radar/events', { token: tok(U1) });
  check('events: the cost change and C going down, newest first', r.body.events[0].type === 'down' && r.body.events[0].host === C.host && r.body.events.some((e) => e.type === 'terms' && e.lines[0].includes('$0.01 → $0.02')), JSON.stringify(r.body.events).slice(0, 400));
  check('a host going down sends no alert (alerts are for terms changes)', tgCalls.length === before);
  r = await call('/app-api/radar/summary', { token: tok(U1) });
  check('summary: host C "failing", its failed probes counted in uptime', r.body.merchants.find((m) => m.host === C.host).status === 'failing' && r.body.merchants.find((m) => m.host === C.host).uptime7d < 1);

  // refresh 4: backoff (C failed twice: probed every 2nd refresh), redirect recorded, never followed
  clock += 30 * 60_000; cMode = 'redirect';
  c = await radar.runCycle();
  check('backoff: an endpoint that failed twice is skipped this refresh (deferred)', c.deferred === 1 && c.probed === 6, JSON.stringify(c));
  clock += 30 * 60_000;
  c = await radar.runCycle();
  r = await call(`/app-api/radar/merchant/${encodeURIComponent(C.host)}`, { token: tok(U1) });
  check('redirect: recorded as "redirect" with its target, the target never contacted', r.body.endpoints[0].last.kind === 'redirect' && evil.hits.length === 0 && r.body.endpoints[0].last.why.startsWith(evil.origin));
  r = await call(`/app-api/radar/merchant/${encodeURIComponent(A.host)}`, { token: tok(U1) });
  const q = r.body.endpoints.find((e) => e.path === '/v1/quote'), priv = r.body.endpoints.find((e) => e.path === '/private/data');
  check('merchant A: /v1/quote now $0.02 with execute.js\'s verdict per option, its cost history, its change event', q.cost.usd === 0.02 && q.terms.options[0].payable && q.costs.map((x) => x[1]).join() === '0.01,0.02,0.02,0.02,0.02' && r.body.events[0].type === 'terms', JSON.stringify(q).slice(0, 400));
  check('merchant A: /private/data shown as not probed (robots), never as valid', priv.last.kind === 'robots' && priv.validNow === false && priv.terms === null);
  check('merchant A: 7-day uptime and median latency per endpoint', q.uptime7d === 1 && q.probes7d === 5 && Number.isFinite(q.medianMs));

  // the cap per account, rate limits
  for (let i = 0; i < 25; i++) await call('/app-api/radar/watches', { method: 'POST', token: tok('7010'), body: { host: [A.host, B.host, C.host][i % 3] } });
  r = await call('/app-api/radar/watches', { method: 'POST', token: tok('7010'), body: { host: A.host } });
  check('rate limit: 20 watch changes a minute per account, then 429 with Retry-After', r.status === 429 && Number(r.headers.get('retry-after')) > 0);

  // pause file: nothing probed, data still served, marked paused
  fs.writeFileSync(path.join(dataDir, PAUSE_FILE), '');
  const hitsBefore = A.hits.length + B.hits.length + C.hits.length;
  clock += 30 * 60_000;
  c = await radar.runCycle();
  r = await call('/app-api/radar/summary', { token: tok(U1) });
  check('pause file: the refresh probes nothing, the summary says paused and still has the data', c.paused === true && A.hits.length + B.hits.length + C.hits.length === hitsBefore && r.body.paused === true && r.body.merchants.length === 3);
  fs.rmSync(path.join(dataDir, PAUSE_FILE));

  // restart: the history comes back from <dataDir>/x402-radar.json
  radar.stop();
  const again = mk();
  const app2 = createMiniAppApi({ store: null, cfg: {}, linker: null, botToken: BOT, sessionSecret: SECRET, now, log: () => {}, allowLocalhost: true, modules: { radar: again } });
  const s2 = await again.route({ method: 'GET', path: `merchant/${A.host}`, session: { sub: U1 } });
  check('restart: history and watches come back from the data directory', s2.body.endpoints.find((e) => e.path === '/v1/quote').costs.length === 5 && again.watches.hostsOf(U1).join() === A.host && fs.existsSync(path.join(dataDir, STORE_FILE)));
  check('the history file holds no Telegram id', !fs.readFileSync(path.join(dataDir, STORE_FILE), 'utf8').includes(U1));
  // /delete in the bot: forgetUser
  check('/delete (bot forgetElsewhere): forgetUser clears the account\'s watches', again.forgetUser(U1) === true && again.watches.get(U1) === null);
  app2.close();

  // the kill switch: off
  const off = createRadar({ enabled: false, indexFile, dataDir: path.join(tmp, 'off'), now, log: () => {} });
  check('off (default): every route answers 503 radar_off, no refresh, start() refuses', (await off.route({ method: 'GET', path: 'summary', session: { sub: U1 } })).status === 503 && (await off.runCycle()) === null && off.start() === false);
  const envOff = createRadarFromEnv({ env: {}, dataDir: path.join(tmp, 'env-off'), log: () => {} });
  const envOn = createRadarFromEnv({ env: { CREW_X402_RADAR: '1', CREW_X402_RADAR_EVERY_MIN: '2', CREW_X402_RADAR_ALERTS: '1', CREW_X402_RADAR_INDEX: indexFile, LEEWAY_X402_ALLOW_LOOPBACK: '1' }, dataDir: path.join(tmp, 'env-on'), log: () => {} });
  check('env: off without CREW_X402_RADAR=1; on with it; the cadence is clamped to at least 10 minutes', !envOff.enabled && envOn.enabled && envOn.cadenceMs === 10 * 60_000);
  check('env: alerts stay off without a notifier (no bot token)', envOn.alertsOn === false);
  check('env: no environment variable lets the service probe loopback (the loopback index gives 0 targets)', envOn.targets.length === 0);
  envOn.stop(); envOff.stop();

  // the alert text escapes merchant-derived strings
  const html = alertMessage('a<b>.example', [{ path: '/x?<i>', diff: [{ kind: 'cost', option: { sc: 'exact', ch: 'base', sy: 'USDC' }, from: { u: 0.01 }, to: { u: 0.02 } }] }], { botUsername: 'LeewayProBot', now: clock });
  check('alert text: <, > and & from hosts and paths are escaped', !html.includes('<b>.example') && html.includes('a&lt;b&gt;.example') && html.includes('/x?&lt;i&gt;'));

  server.close(); app.close();
  await Promise.all([A.close(), B.close(), C.close(), evil.close()]);
}

/* ================= 6. /delete in @LeewayProBot also clears the Radar watch list ================= */
{
  const chain = makeChain();
  const exclFile = path.join(tmp, 'excluded.json');
  fs.writeFileSync(exclFile, JSON.stringify({ addresses: [] }));
  const raw = JSON.parse(fs.readFileSync(path.join(CREW_HERE, 'config.json'), 'utf8'));
  const cfg = normalizeCrewConfig({ ...raw, deployBlock: 100, confirmations: 5, thresholdTokens: '1000', exclusionsFile: exclFile }, CREW_HERE, {});
  const now = () => chain.nowMs();
  const store = openStore(':memory:', { cfg, now });
  const exclusions = makeExclusions(cfg);
  const holding = createHolding({ rpc: { request: (x) => chain.request(x) }, cfg, now, snapshotMaxAgeMs: 0 });
  const linker = createLinker({ store, cfg, verifier: makeSignatureVerifier({ rpcUrl: 'http://rpc.test', fetchImpl: chain.fetch }), exclusions, now, log: () => {} });
  const watches = openWatchStore({ now });
  watches.add('7301', 'a.example');
  const tg = makeTelegramFake();
  const bot = createCrewBot({ token: BOT, store, cfg, linker, holding, exclusions, now, log: () => {}, fetchImpl: tg.fetch, launched: () => true, forgetElsewhere: (id) => watches.forget(id) });
  let uid = 0;
  const say = (from, text) => bot.handleUpdate({ update_id: ++uid, message: { message_id: uid, chat: { id: from, type: 'private' }, from: { id: from }, text } });
  await say(7301, '/delete');
  check('/delete asks first and keeps the watch list', watches.get('7301') !== null);
  const out = await say(7301, '/delete confirm');
  check('/delete confirm: an account with only Radar watches (not a crew member) is told it was deleted, and its watches are gone', /Deleted/.test(String(out)) && watches.get('7301') === null, String(out).slice(0, 200));
  store.close();
}

try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* best effort */ }
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
