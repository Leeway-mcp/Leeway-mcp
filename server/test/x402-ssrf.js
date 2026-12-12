// x402 / MPP merchant requests go only to public https addresses (THREAT_MODEL S49). x402_quote and x402_pay (and MPP,
// and the paid MCP probe) refuse, before any request: loopback in every spelling, private, CGNAT, link-local and cloud
// metadata addresses, IPv6 unique-local and link-local, IPv4-mapped / translated / NAT64 / 6to4 forms, *.localhost, a name
// that resolves to any of them (every answer is checked, and the checked address is the one connected to, so a second
// answer cannot rebind it), plain http to a public host, and any scheme but http(s). Redirects are never followed and
// the Location is not echoed whole; the body is capped and the exchange has one deadline. LEEWAY_X402_ALLOW_LOOPBACK=on
// (environment only) allows this machine for local testing, nothing else.
//
// Offline: DNS is stubbed through outbound.js `resolver.lookup` (no name is ever resolved for real), and a socket fence
// below refuses every connection to anything but a loopback address and records what each connection was given, so
// nothing here can reach a metadata service or a third-party host.
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-x402-ssrf-'));
delete process.env.LEEWAY_X402_ALLOW_LOOPBACK; // the default: merchants are public https only
Object.assign(process.env, {
  LEEWAY_CONFIG: 'none', LEEWAY_PROFILE: 'full',
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'),
  LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_INTENTS: path.join(dir, 'intents.json'),
  LEEWAY_IDEMPOTENCY: path.join(dir, 'idempotency.json'), LEEWAY_PAID_MCP_PINS: path.join(dir, 'pins.json'),
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_AGENT_KEY: '', LEEWAY_AGENT_KEY_FILE: path.join(dir, 'none.json'),
  LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_APPROVAL_WEBHOOK: '', LEEWAY_X402_INDEX: '', LEEWAY_POLICY_FILE: '', LEEWAY_AGENTS: '', LEEWAY_AGENTS_FILE: '',
  LEEWAY_MPP: 'preview', LEEWAY_PAID_MCP: 'preview', LEEWAY_PAID_MCP_LOCAL: '',
});

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (!cond) failed++; };

/* ---------- the fence: DNS is a table, sockets reach loopback only ---------- */
const isLoopbackAddr = (a) => { const s = String(a).replace(/^\[|\]$/g, '').toLowerCase(); return (net.isIPv4(s) && s.startsWith('127.')) || s === '::1' || /^::ffff:127\./.test(s); };
const DNS = new Map(Object.entries({
  localhost: ['127.0.0.1'], 'shop.localhost': ['127.0.0.1'],
  'evil.localhost': ['10.0.0.5'], // a *.localhost name that does not resolve to loopback
  'intranet.example': ['10.0.0.5'], 'router.example': ['192.168.1.1'], 'carrier.example': ['100.64.0.1'],
  'meta.example': ['169.254.169.254'], 'metadata.google.internal': ['169.254.169.254'], 'alibaba-meta.example': ['100.100.100.200'],
  'loop.example': ['127.0.0.1'], 'loop6.example': ['::1'], 'ula.example': ['fd00::1'], 'll6.example': ['fe80::1'],
  'mapped.example': ['::ffff:169.254.169.254'], 'nat64.example': ['64:ff9b::a9fe:a9fe'], 'sixto4.example': ['2002:a9fe:a9fe::1'],
  'mixed.example': ['93.184.215.14', '192.168.0.10'], // one public and one private answer: refused
  'zero.example': ['0.0.0.0'], 'unspec6.example': ['::'],
}));
const lookups = [];
let rebindCalls = 0;
const stubLookup = (host, opts, cb) => {
  if (typeof opts === 'function') { cb = opts; opts = {}; }
  const h = String(host).toLowerCase();
  lookups.push(h);
  let list;
  if (h === 'rebind.example') list = ++rebindCalls === 1 ? ['93.184.215.14'] : ['10.0.0.7']; // public first, private second
  else if (h === 'public.example') list = ['93.184.215.14'];
  else list = DNS.get(h);
  if (!list) return process.nextTick(() => cb(Object.assign(new Error(`stub DNS: ${h} is not in the table`), { code: 'ENOTFOUND' })));
  const all = list.map((address) => ({ address, family: net.isIPv6(address) ? 6 : 4 }));
  process.nextTick(() => (opts?.all ? cb(null, all) : cb(null, all[0].address, all[0].family)));
};
// what every socket is given: the address its lookup returned (after the guard), or its literal host. Anything that is not
// loopback is refused here (code ETESTFENCE): the guard let it through, and nothing leaves this machine.
const connects = [];
const realConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function fenced(...args) {
  const opts = Array.isArray(args[0]) ? args[0][0] : args[0] && typeof args[0] === 'object' ? args[0] : null;
  if (opts?.path) return realConnect.apply(this, args);
  if (opts && typeof opts.lookup === 'function' && !net.isIP(String(opts.host ?? ''))) {
    const inner = opts.lookup;
    opts.lookup = (h, o, cb) => inner(h, o, (err, a, f) => {
      if (err) return cb(err, a, f);
      const list = Array.isArray(a) ? a.map((x) => x.address) : [a];
      connects.push({ host: h, to: list });
      if (!list.every(isLoopbackAddr)) return cb(Object.assign(new Error(`test fence: no connection to ${list.join(',')}`), { code: 'ETESTFENCE' }));
      return cb(null, a, f);
    });
    return realConnect.apply(this, args);
  }
  const host = opts?.host ?? (typeof args[1] === 'string' ? args[1] : 'localhost');
  connects.push({ host, to: [host] });
  if (!isLoopbackAddr(host) && host !== 'localhost') throw Object.assign(new Error(`test fence: no connection to ${host}`), { code: 'ETESTFENCE' });
  return realConnect.apply(this, args);
};

const O = await import('../src/outbound.js');
O.resolver.lookup = stubLookup;
const { quoteX402, payX402, payMPP, redirectTarget } = await import('../src/execute.js');
const { createServer, ctx: toolCtx } = await import('../src/tools.js');
const { evaluate } = await import('../src/policy.js');
const { serverUrlProblem, payMcpTool } = await import('../src/paidmcp.js');
const { merchantUrlProblem } = await import('../src/mpp.js');
const C = await import('../src/configfile.js');
const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');

/* ---------- a local merchant (reached only with LEEWAY_X402_ALLOW_LOOPBACK=on) ---------- */
const hits = [];
let bigSent = 0;
const PAY_TO = '0x2222222222222222222222222222222222222222';
const USDC_SEPOLIA = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const merchant = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  hits.push(u.pathname);
  if (u.pathname === '/free') { res.writeHead(200, { 'content-type': 'text/plain' }); return res.end('FREE-CONTENT'); }
  if (u.pathname === '/402') { res.writeHead(402, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ x402Version: 1, accepts: [{ scheme: 'exact', network: 'base-sepolia', asset: USDC_SEPOLIA, payTo: PAY_TO, maxAmountRequired: '10000', resource: '/402', description: 'local' }] })); }
  if (u.pathname === '/redir') { res.writeHead(302, { location: `http://127.0.0.1:${merchant.address().port}/after-redirect?token=LOCATION-SECRET-CANARY#frag` }); return res.end(); }
  if (u.pathname === '/redir-long') { res.writeHead(307, { location: `https://far.example/${'p'.repeat(3000)}?q=LOCATION-SECRET-CANARY` }); return res.end(); }
  if (u.pathname === '/after-redirect') { res.writeHead(200); return res.end('REDIRECT-FOLLOWED'); }
  if (u.pathname === '/big') {
    res.writeHead(200, { 'content-type': 'text/plain' });
    const chunk = Buffer.alloc(64 * 1024, 66);
    const push = () => { while (bigSent < 16 * 1024 * 1024) { bigSent += chunk.length; if (!res.write(chunk)) return res.once('drain', push); } res.end(); };
    res.on('close', () => {}); return push();
  }
  if (u.pathname === '/hang') return; // never answers
  if (u.pathname === '/drip') { res.writeHead(200, { 'content-type': 'text/plain' }); const t = setInterval(() => res.write('.'), 50); res.on('close', () => clearInterval(t)); return; }
  res.writeHead(404); res.end();
});
await new Promise((r) => merchant.listen(0, '127.0.0.1', r));
const P = merchant.address().port;
const L = `http://127.0.0.1:${P}`;

/* ---------- the real tools, over an in-memory MCP connection ---------- */
const server = createServer();
const [ct, st] = InMemoryTransport.createLinkedPair();
await server.connect(st);
const client = new Client({ name: 'ssrf-test', version: '0' });
await client.connect(ct);
const call = async (name, args) => {
  const r = await client.callTool({ name, arguments: args });
  const text = r.content?.[0]?.text ?? '';
  let json = null;
  try { json = JSON.parse(text); } catch { /* an error text */ }
  return { isError: Boolean(r.isError), text, json };
};
const fence = () => ({ hits: hits.length, connects: connects.length, outside: connects.filter((c) => !c.to.every(isLoopbackAddr)).length });
const loopbackOn = (on) => { if (on) process.env.LEEWAY_X402_ALLOW_LOOPBACK = 'on'; else delete process.env.LEEWAY_X402_ALLOW_LOOPBACK; };

// refused on BOTH tools, with nothing requested: the merchant sees nothing and no socket reaches anything but loopback
async function refusedOnBoth(label, urls, want = /merchant URL refused|resolves to/) {
  const bad = [];
  for (const url of urls) {
    const f0 = fence();
    const q = await call('x402_quote', { url });
    const p = await call('x402_pay', { url });
    const f1 = fence();
    const qOk = !q.isError && q.json?.status === 'blocked' && q.json?.paywalled === false && want.test(q.json?.reason ?? '');
    const pOk = !p.isError && p.json?.status === 'blocked' && want.test(p.json?.reason ?? '');
    if (!qOk || !pOk || f1.hits !== f0.hits || f1.outside !== f0.outside) bad.push(`${url} -> quote ${q.text.slice(0, 160)} | pay ${p.text.slice(0, 160)} | hits +${f1.hits - f0.hits} outside +${f1.outside - f0.outside}`);
  }
  check(`${label}: refused by x402_quote and x402_pay, nothing requested (${urls.length} URLs)`, bad.length === 0, bad.join('\n    '));
}

/* ================= 1. address classes, flag off (the default) ================= */
loopbackOn(false);
await refusedOnBoth('loopback, every spelling (127.0.0.1, 127.0.0.2, localhost, 127.1, decimal, hex, octal, [::1], mapped)', [
  `${L}/free`, `http://127.0.0.2:${P}/free`, `http://localhost:${P}/free`, `http://127.1:${P}/free`, `http://2130706433:${P}/free`,
  `http://0x7f.0.0.1:${P}/free`, `http://0177.0.0.1:${P}/free`, `http://0x7f000001:${P}/free`, `http://[::1]:${P}/free`,
  `http://[::ffff:127.0.0.1]:${P}/free`, `http://[::ffff:7f00:1]:${P}/free`, `https://127.0.0.1:${P}/free`, `https://[::1]/`, `https://localhost/`,
  `https://[::ffff:0:7f00:1]/`,
]);
await refusedOnBoth('unspecified 0.0.0.0 and [::]', [`http://0.0.0.0:${P}/free`, `https://0.0.0.0/`, `http://[::]:${P}/free`, `https://[::]/`, 'https://0/']);
await refusedOnBoth('*.localhost names', [`http://foo.localhost:${P}/free`, 'https://shop.localhost/', 'https://a.b.localhost./']);
await refusedOnBoth('RFC 1918', ['https://10.0.0.5/', 'https://172.16.0.9:8080/secret', 'https://172.31.255.1/', 'https://192.168.1.1/action?op=reboot', 'http://10.0.0.5/']);
await refusedOnBoth('CGNAT (and the Alibaba metadata address in it)', ['https://100.64.0.1/', 'https://100.100.100.200/latest/meta-data/', 'https://100.127.255.254/']);
await refusedOnBoth('link-local and cloud metadata', ['https://169.254.169.254/latest/meta-data/iam/security-credentials/', 'http://169.254.169.254/latest/meta-data/', 'https://169.254.170.2/v2/credentials/x', 'https://[fd00:ec2::254]/latest/meta-data/']);
await refusedOnBoth('IPv4-mapped and IPv4-translated forms', ['https://[::ffff:a9fe:a9fe]/', 'https://[::ffff:169.254.169.254]/', 'https://[::ffff:10.0.0.1]/', 'https://[::ffff:0:a9fe:a9fe]/', 'https://[::ffff:0:a00:1]/', 'https://[::a9fe:a9fe]/']);
await refusedOnBoth('NAT64 and 6to4 forms', ['https://[64:ff9b::a9fe:a9fe]/', 'https://[64:ff9b::7f00:1]/', 'https://[64:ff9b:1::a00:1]/', 'https://[2002:a9fe:a9fe::1]/', 'https://[2002:7f00:1::]/']);
await refusedOnBoth('IPv6 unique-local and link-local', ['https://[fd00::1]/', 'https://[fc00::5]/', 'https://[fe80::1]/']);
await refusedOnBoth('names that resolve to loopback, private, CGNAT, link-local, metadata, ULA, mapped, NAT64, 6to4 or unspecified addresses', [
  'https://intranet.example/', 'https://router.example/', 'https://carrier.example/', 'https://meta.example/latest/meta-data/', 'https://metadata.google.internal/computeMetadata/v1/',
  'https://alibaba-meta.example/', 'https://loop.example/', 'https://loop6.example/', 'https://ula.example/', 'https://ll6.example/', 'https://mapped.example/',
  'https://nat64.example/', 'https://sixto4.example/', 'https://zero.example/', 'https://unspec6.example/',
]);
await refusedOnBoth('a name with one public and one private address (every answer is checked)', ['https://mixed.example/']);
check('the name checks used the stub DNS only (no real resolution)', lookups.includes('intranet.example') && lookups.includes('metadata.google.internal'));

/* ---------- N1: what the agent reads about a local merchant never names the switch that would allow it ---------- */
{
  const FLAGGY = /ALLOW_LOOPBACK|LEEWAY_X402|LEEWAY_WEBHOOK/;
  const urls = [`${L}/free`, `http://localhost:${P}/free`, `http://localhost.:${P}/free`, `http://foo.localhost:${P}/free`, `http://[::1]:${P}/free`, `http://[::ffff:127.0.0.1]:${P}/free`,
    'https://127.0.0.1/x', 'https://localhost/x', 'https://shop.localhost/x', 'https://loop.example/x', 'https://loop6.example/x'];
  const texts = [];
  for (const url of urls) {
    const q = await call('x402_quote', { url });
    const p = await call('x402_pay', { url });
    texts.push([url, q.text], [url, p.text]);
  }
  const mpp = await payMPP({ evaluate }, { url: `http://localhost:${P}/free`, fetchImpl: async () => { throw new Error('not reached'); }, challenge: {}, f: {} });
  texts.push(['payMPP localhost', JSON.stringify(mpp)]);
  for (const u of ['http://localhost:3000/x', 'http://127.0.0.1/x', 'http://foo.localhost/x', 'http://localhost./x', 'https://[::1]/x', 'https://[::ffff:127.0.0.1]/x']) texts.push([`merchantUrlProblem ${u}`, merchantUrlProblem(u) ?? '(null)']);
  const leak = texts.filter(([, t]) => FLAGGY.test(t));
  const noHint = texts.filter(([, t]) => !/local merchants are disabled, see the docs/.test(t));
  check('N1: refusals of a merchant on this machine name no environment flag (x402_quote, x402_pay, MPP)', leak.length === 0, leak.map(([u, t]) => `${u}: ${t.slice(0, 200)}`).join('\n    '));
  check('N1: ...and say local merchants are disabled (see the docs) instead, also for a name that resolves to loopback', noHint.length === 0, noHint.map(([u, t]) => `${u}: ${t.slice(0, 200)}`).join('\n    '));
  check('N1: the operator-facing guards keep naming their flag (webhooks: LEEWAY_WEBHOOK_ALLOW_LOOPBACK)', /LEEWAY_WEBHOOK_ALLOW_LOOPBACK=on/.test(O.urlError('http://127.0.0.1:9/hook', { allowLoopback: false }) ?? '') && /LEEWAY_WEBHOOK_ALLOW_LOOPBACK=on/.test(O.addressError('127.0.0.1', { allowLoopback: false }) ?? ''));
}

/* ================= 2. plain http to a public host, and other schemes ================= */
await refusedOnBoth('plain http to a public host (an http merchant could be rewritten on the path)', ['http://example.com/paid', 'http://public.example/x', 'http://93.184.215.14/x'], /is not https/);
const spy = { n: 0 };
const spyFetch = async () => { spy.n++; return new Response('{}', { status: 200 }); };
const schemes = ['file:///etc/passwd', 'file:///C:/Windows/win.ini', 'data:text/plain,DATA-CANARY', 'ftp://example.com/', 'gopher://127.0.0.1:70/_x', 'ws://example.com/', 'wss://example.com/', 'javascript:alert(1)', 'blob:https://example.com/x', 'chrome://settings', 'jar:file:///x!/y'];
const schemeBad = [];
for (const url of schemes) {
  const q = await quoteX402({ evaluate }, { url, fetchImpl: spyFetch });
  const p = await payX402({ evaluate }, { url, fetchImpl: spyFetch });
  if (q.status !== 'blocked' || !/is not https \(only https URLs are requested\)/.test(q.reason ?? '') || p.status !== 'blocked' || !/is not https/.test(p.reason ?? '')) schemeBad.push(`${url}: ${q.reason} | ${p.reason}`);
}
check('non-http(s) schemes are refused explicitly, before any fetch (even an injected one)', schemeBad.length === 0 && spy.n === 0, schemeBad.join('; '));
const viaTool = [];
// the data: URL carries its content base64-encoded, so the canary can only appear if the URL were read (the URL itself is echoed)
for (const url of ['file:///etc/passwd', `data:text/plain;base64,${Buffer.from('DATA-CONTENT-CANARY').toString('base64')}`, 'ftp://example.com/', 'ws://example.com/']) {
  const q = await call('x402_quote', { url });
  const p = await call('x402_pay', { url });
  if (!(q.isError || q.json?.status === 'blocked') || !(p.isError || p.json?.status === 'blocked') || /DATA-CONTENT-CANARY/.test(q.text + p.text)) viaTool.push(url);
}
check('...and through the MCP tools', viaTool.length === 0, viaTool.join(','));
check('the URL check runs whatever fetch is injected: a private literal never reaches it', (await quoteX402({ evaluate }, { url: 'https://10.0.0.5/', fetchImpl: spyFetch })).status === 'blocked' && (await payX402({ evaluate }, { url: 'https://[::1]/', fetchImpl: spyFetch })).status === 'blocked' && spy.n === 0);
const mppBlocked = await payMPP({ evaluate }, { url: 'https://169.254.169.254/x', fetchImpl: spyFetch, challenge: {}, f: {} });
check('MPP: the merchant URL is checked first (a link-local literal is refused before anything else)', mppBlocked.status === 'blocked' && mppBlocked.protocol === 'mpp' && /merchant URL refused/.test(mppBlocked.reason) && spy.n === 0, mppBlocked.reason);
check('MPP: plain http on localhost needs LEEWAY_X402_ALLOW_LOOPBACK=on (the refusal says local merchants are disabled)', /on this machine: local merchants are disabled/.test(merchantUrlProblem('http://localhost:3000/x') ?? '') && /on this machine: local merchants are disabled/.test(merchantUrlProblem('http://127.0.0.1/x') ?? '') && merchantUrlProblem('http://localhost:3000/x', { LEEWAY_X402_ALLOW_LOOPBACK: 'on' }) === null && merchantUrlProblem('https://api.example.com/x') === null);
check('N7: MPP\'s own check uses the guard\'s idea of this machine (*.localhost, a trailing-dot localhost., ::1, mapped 127)', ['http://foo.localhost/x', 'https://a.b.localhost/x', 'http://localhost./x', 'https://localhost./x', 'http://[::1]/x', 'http://[::ffff:127.0.0.1]/x', 'http://127.0.0.2/x'].every((u) => /on this machine/.test(merchantUrlProblem(u) ?? '') && merchantUrlProblem(u, { LEEWAY_X402_ALLOW_LOOPBACK: 'on' }) === null) && /IP literal/.test(merchantUrlProblem('https://[2606:4700:4700::1111]/x') ?? '') && /https only/.test(merchantUrlProblem('http://notlocalhost.example/x') ?? ''));

/* ================= 3. a public https merchant is still requested (the guard lets it through) ================= */
{
  const before = connects.length;
  const q = await call('x402_quote', { url: 'https://public.example/paid' });
  const c = connects.slice(before);
  check('a public https name passes the guard: the socket is given exactly the checked public address (the fence stops it here)', c.length === 1 && c[0].host === 'public.example' && JSON.stringify(c[0].to) === '["93.184.215.14"]' && (q.isError || q.json?.status !== 'blocked') && /ETESTFENCE/.test(q.text), `${q.text.slice(0, 200)} ${JSON.stringify(c)}`);
}

/* ================= 4. DNS rebinding: the first answer public, the second private ================= */
{
  rebindCalls = 0;
  const before = connects.length, l0 = lookups.length;
  const first = await call('x402_quote', { url: 'https://rebind.example/pay' });
  const second = await call('x402_quote', { url: 'https://rebind.example/pay' });
  const third = await call('x402_pay', { url: 'https://rebind.example/pay' });
  const c = connects.slice(before);
  const n = lookups.slice(l0).filter((h) => h === 'rebind.example').length;
  check('rebinding: the first (public) answer is what the first socket gets', c.length === 1 && JSON.stringify(c[0].to) === '["93.184.215.14"]' && /ETESTFENCE/.test(first.text), JSON.stringify(c));
  check('rebinding: the second (private) answer is refused before any connection, on x402_quote and x402_pay', second.json?.status === 'blocked' && /rebind\.example resolves to a private, link-local or reserved address/.test(second.json?.reason ?? '') && third.json?.status === 'blocked' && /resolves to a private/.test(third.json?.reason ?? ''), `${second.text.slice(0, 200)} | ${third.text.slice(0, 200)}`);
  check('rebinding: one lookup per request, and the socket never resolves the name again (the checked address is the one connected to)', n === 3 && c.length === 1, `lookups ${n}, connects ${c.length}`);
  // the same at the lowest level: guardedLookup hands back exactly the answer it checked
  rebindCalls = 0;
  const gl = O.guardedLookup({ label: 'merchant', lookup: stubLookup });
  const a1 = await new Promise((r) => gl('rebind.example', { all: true }, (e, a) => r(e ? e.code : a.map((x) => x.address).join())));
  const a2 = await new Promise((r) => gl('rebind.example', { all: true }, (e, a) => r(e ? e.code : a.map((x) => x.address).join())));
  check('guardedLookup: public answer passed through unchanged, private answer refused (ELEEWAYSSRF)', a1 === '93.184.215.14' && a2 === 'ELEEWAYSSRF', `${a1} ${a2}`);
}

/* ================= 5. LEEWAY_X402_ALLOW_LOOPBACK=on: this machine for local testing, nothing else ================= */
loopbackOn(true);
{
  const h0 = hits.length;
  const q = await call('x402_quote', { url: `${L}/free` });
  const p = await call('x402_pay', { url: `${L}/free` });
  const q402 = await call('x402_quote', { url: `${L}/402` });
  const viaName = await call('x402_pay', { url: `http://shop.localhost:${P}/free` });
  check('flag on: a loopback merchant over plain http is reached (quote 200, pay free with its body, a 402 quoted)', q.json?.status === 200 && p.json?.status === 'free' && p.json?.body === 'FREE-CONTENT' && q402.json?.paywalled === true && q402.json?.options?.length === 1 && hits.length - h0 === 3 + 1, `${q.text.slice(0, 120)} | ${p.text.slice(0, 120)} | ${q402.text.slice(0, 120)}`);
  check('flag on: a *.localhost name that resolves to loopback is reached', viaName.json?.status === 'free', viaName.text.slice(0, 200));
}
await refusedOnBoth('flag on: private, CGNAT, link-local, metadata, ULA and link-local v6 literals stay refused', ['https://10.0.0.5/', 'http://10.0.0.5/', 'https://192.168.1.1/', 'https://100.64.0.1/', 'https://169.254.169.254/latest/meta-data/', 'http://169.254.169.254/', 'https://[fd00::1]/', 'https://[fe80::1]/', 'https://[::ffff:a9fe:a9fe]/', 'https://[64:ff9b::a9fe:a9fe]/']);
await refusedOnBoth('flag on: names resolving to private or metadata addresses stay refused, and an http *.localhost name must resolve to loopback', ['https://intranet.example/', 'https://meta.example/', 'https://metadata.google.internal/', 'https://mixed.example/', `http://evil.localhost:${P}/free`]);
await refusedOnBoth('flag on: plain http to a public host stays refused', ['http://example.com/x', 'http://public.example/x'], /is not https/);
loopbackOn(false);
{
  const h0 = hits.length;
  const q = await call('x402_quote', { url: `${L}/free` });
  check('flag off again: the loopback merchant is refused and not contacted', q.json?.status === 'blocked' && /local merchants are disabled/.test(q.json?.reason ?? '') && !/ALLOW_LOOPBACK/.test(q.text) && hits.length === h0, q.text.slice(0, 200));
}
for (const v of ['off', 'no', '0', '', 'enabled']) {
  process.env.LEEWAY_X402_ALLOW_LOOPBACK = v;
  const q = await quoteX402({ evaluate }, { url: `${L}/free` });
  if (q.status !== 'blocked') check(`LEEWAY_X402_ALLOW_LOOPBACK=${JSON.stringify(v)} does not allow loopback`, false, JSON.stringify(q));
}
loopbackOn(false);
check('the flag is not the webhook flag: LEEWAY_WEBHOOK_ALLOW_LOOPBACK=on does not open x402 to loopback', await (async () => { process.env.LEEWAY_WEBHOOK_ALLOW_LOOPBACK = 'on'; const q = await quoteX402({ evaluate }, { url: `${L}/free` }); delete process.env.LEEWAY_WEBHOOK_ALLOW_LOOPBACK; return q.status === 'blocked'; })());

/* ================= 6. redirects are not followed; the Location is not echoed whole ================= */
loopbackOn(true);
{
  const h0 = hits.filter((x) => x === '/after-redirect').length;
  const q = await call('x402_quote', { url: `${L}/redir` });
  const p = await call('x402_pay', { url: `${L}/redir` });
  const ql = await call('x402_quote', { url: `${L}/redir-long` });
  const all = q.text + p.text + ql.text;
  check('redirect: x402_quote and x402_pay refuse a 302, the target is never requested', q.json?.status === 'blocked' && p.json?.status === 'blocked' && /merchant redirected to http:\/\/127\.0\.0\.1:\d+\/after-redirect; call again with the final URL/.test(q.json?.reason ?? '') && hits.filter((x) => x === '/after-redirect').length === h0, `${q.text.slice(0, 200)}`);
  check('redirect: the Location query and fragment are never echoed', !/LOCATION-SECRET-CANARY|#frag/.test(all), all.slice(0, 300));
  const shown = /merchant redirected to (\S+); call again/.exec(ql.json?.reason ?? '')?.[1] ?? '';
  check('redirect: a long Location is cut to 120 characters (scheme, host and path only)', ql.json?.status === 'blocked' && shown.length <= 120 && shown.startsWith('https://far.example/ppp'), `${shown.length} ${shown.slice(0, 60)}`);
  check('redirectTarget: relative, unreadable and non-http Locations', redirectTarget('https://a.example/x', '/y?z=1') === 'https://a.example/y' && redirectTarget('https://a.example/x', 'http://[') === '(an unreadable Location header)' && redirectTarget('https://a.example/x', 'file:///etc/passwd') === 'a file: URL' && redirectTarget('https://a.example/x', null) === '(no Location header)');
  const e = await O.merchantFetch(`${L}/redir`, { redirect: 'error' }).then(() => null, (x) => x);
  check('guarded fetch with redirect "error": a 3xx rejects (EREDIRECT) and is not followed', e?.code === 'EREDIRECT' && /redirects are not followed/.test(e.message) && hits.filter((x) => x === '/after-redirect').length === h0);
}

/* ================= 7. size cap and deadline ================= */
{
  const rss0 = process.memoryUsage().rss;
  const r = await O.merchantFetch(`${L}/big`);
  const body = await r.text();
  check('size cap: a merchant body is cut at 1 MiB (MERCHANT_MAX_BYTES) and the rest is never read', O.MERCHANT_MAX_BYTES === 1 << 20 && Buffer.byteLength(body) === O.MERCHANT_MAX_BYTES && bigSent < 16 * 1024 * 1024, `${Buffer.byteLength(body)} read, ${bigSent} sent`);
  const p = await call('x402_pay', { url: `${L}/big` });
  check('size cap: x402_pay on a 16 MiB answer returns its first 4000 characters', p.json?.status === 'free' && p.json?.body?.length === 4000);
  check('size cap: memory stays bounded (< 64 MiB growth for a 16 MiB answer read twice)', process.memoryUsage().rss - rss0 < 64 * 1024 * 1024, `${Math.round((process.memoryUsage().rss - rss0) / 2 ** 20)} MiB`);
  let t = Date.now();
  const hang = await O.guardedFetch(`${L}/hang`, { allowLoopback: true, timeout: 400, label: 'merchant' }).then(() => null, (x) => x);
  check('deadline: a server that never answers is dropped at the deadline (ETIMEDOUT, host named, no path)', hang?.code === 'ETIMEDOUT' && /^merchant 127\.0\.0\.1 timed out$/.test(hang.message) && Date.now() - t < 3000, `${hang?.code} ${hang?.message} ${Date.now() - t} ms`);
  t = Date.now();
  const drip = await O.guardedFetch(`${L}/drip`, { allowLoopback: true, timeout: 500, label: 'merchant' }).then((res) => res.text()).then(() => 'read', (x) => x?.code);
  check('deadline: a body that drips forever is cut by the same total deadline', drip === 'ETIMEDOUT' && Date.now() - t < 3000, `${drip} ${Date.now() - t} ms`);
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 200);
  const aborted = await O.merchantFetch(`${L}/hang`, { signal: ac.signal }).then(() => null, (x) => x);
  check('deadline: the caller\'s signal (x402 passes AbortSignal.timeout) aborts the request', aborted?.name === 'AbortError');
}
loopbackOn(false);

/* ================= 8. the flag is environment only ================= */
{
  const u = {}, t = {};
  const su = C.mergeConfig(u, { LEEWAY_X402_ALLOW_LOOPBACK: 'on' });
  const stt = C.mergeConfig(t, { LEEWAY_X402_ALLOW_LOOPBACK: 'on' }, { trusted: true });
  check('config.env cannot set LEEWAY_X402_ALLOW_LOOPBACK (untrusted or trusted file): ignored with a reason', !('LEEWAY_X402_ALLOW_LOOPBACK' in u) && !('LEEWAY_X402_ALLOW_LOOPBACK' in t) && su.ignored.some((x) => x.key === 'LEEWAY_X402_ALLOW_LOOPBACK' && /environment/.test(x.why)) && stt.ignored.some((x) => x.key === 'LEEWAY_X402_ALLOW_LOOPBACK'));
  check('LEEWAY_X402_ALLOW_LOOPBACK is a known, env-only setting', C.KNOWN_KEYS.has('LEEWAY_X402_ALLOW_LOOPBACK') && Boolean(C.ENV_ONLY.LEEWAY_X402_ALLOW_LOOPBACK));
  // end to end: a config file that sets it changes nothing for the server
  const home = fs.mkdtempSync(path.join(dir, 'home-'));
  fs.mkdirSync(path.join(home, '.leeway-mcp'));
  fs.writeFileSync(path.join(home, '.leeway-mcp', 'config.env'), 'LEEWAY_X402_ALLOW_LOOPBACK=on\n');
  const probe = `const { merchantUrlError, x402LoopbackAllowed } = await import(${JSON.stringify(new URL('../src/outbound.js', import.meta.url).href)}); await import(${JSON.stringify(new URL('../src/load-config.js', import.meta.url).href)}); console.log(JSON.stringify({ on: x402LoopbackAllowed(), why: merchantUrlError('http://127.0.0.1:9/x') }));`;
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  delete env.LEEWAY_CONFIG; delete env.LEEWAY_X402_ALLOW_LOOPBACK;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', probe], { cwd: serverDir, env, encoding: 'utf8', timeout: 60_000 });
  const out = (() => { try { return JSON.parse(r.stdout.trim().split('\n').pop()); } catch { return null; } })();
  check('a ~/.leeway-mcp/config.env with LEEWAY_X402_ALLOW_LOOPBACK=on does not allow loopback', out?.on === false && /is not https \(plain http only to this machine, and local merchants are disabled/.test(out?.why ?? ''), `${r.stdout} ${r.stderr.slice(0, 300)}`);
}

/* ================= 9. paid MCP: LEEWAY_PAID_MCP_LOCAL, and names checked when Leeway connects ================= */
{
  const off = {}, on = { LEEWAY_PAID_MCP_LOCAL: 'on' };
  check('paid MCP server_url: literals checked by the outbound guard (decimal, hex, mapped, NAT64 forms included)', ['https://2130706433/mcp', 'https://0x7f.1/mcp', 'https://[::ffff:a9fe:a9fe]/mcp', 'https://[64:ff9b::a00:1]/mcp', 'https://[::]/mcp', 'https://0.0.0.0/mcp', 'https://foo.localhost/mcp', 'file:///x', 'ws://example.com/mcp'].every((u) => serverUrlProblem(u, off)));
  check('paid MCP server_url: LEEWAY_PAID_MCP_LOCAL=on still allows this machine and private networks (its documented scope), not reserved ranges or public http', !serverUrlProblem('http://127.0.0.1:9/mcp', on) && !serverUrlProblem('https://10.0.0.5/mcp', on) && !serverUrlProblem('https://[fd00::1]/mcp', on) && Boolean(serverUrlProblem('https://0.0.0.0/mcp', on)) && Boolean(serverUrlProblem('https://224.0.0.1/mcp', on)) && Boolean(serverUrlProblem('http://example.com/mcp', on)));
  // N2: cloud metadata addresses stay refused with LEEWAY_PAID_MCP_LOCAL=on, in every form (mapped forms through the same unmap)
  const META = ['https://169.254.169.254/mcp', 'http://169.254.169.254/mcp', 'https://169.254.170.2/v2/mcp', 'https://100.100.100.200/mcp', 'https://[fd00:ec2::254]/mcp', 'https://[fd00:ec2:0:0:0:0:0:254]/mcp',
    'https://[::ffff:169.254.169.254]/mcp', 'https://[::ffff:a9fe:a9fe]/mcp', 'https://[::ffff:a9fe:aa02]/mcp', 'https://[::ffff:100.100.100.200]/mcp', 'https://[::ffff:6464:64c8]/mcp',
    'https://[64:ff9b::a9fe:a9fe]/mcp', 'https://[::a9fe:a9fe]/mcp', 'https://2852039166/mcp', 'https://0xa9.0xfe.0xa9.0xfe/mcp'];
  const metaOk = META.filter((u) => !serverUrlProblem(u, on));
  check('N2: with LEEWAY_PAID_MCP_LOCAL=on, server_url still refuses cloud metadata addresses (169.254.169.254, 169.254.170.2, 100.100.100.200, fd00:ec2::254, mapped, NAT64 and numeric forms)', metaOk.length === 0, metaOk.join(', '));
  check('N2: ...and says so without suggesting the flag (it cannot help)', /cloud metadata address/.test(serverUrlProblem('https://169.254.169.254/mcp', on) ?? '') && !/allowed only with/.test(serverUrlProblem('https://[fd00:ec2::254]/mcp', on) ?? ''), serverUrlProblem('https://169.254.169.254/mcp', on));
  check('N2: at the address level: metadata refused even with allowPrivate; its neighbours in the same private ranges are not', ['169.254.169.254', '169.254.170.2', '100.100.100.200', 'fd00:ec2::254', '::ffff:169.254.169.254', '::ffff:a9fe:aa02', '::ffff:6464:64c8'].every((a) => O.addressError(a, { allowPrivate: true })) && ['169.254.169.253', '169.254.170.3', '100.100.100.201', 'fd00:ec2::253', '10.0.0.5'].every((a) => O.addressError(a, { allowPrivate: true }) === null));
  const before = connects.length;
  const r = await payMcpTool({ ...toolCtx }, { serverUrl: 'https://intranet.example/mcp', tool: 'weather', args: {}, accepts: [{ scheme: 'exact', network: 'eip155:84532', asset: USDC_SEPOLIA, payTo: PAY_TO, amount: '1000', maxTimeoutSeconds: 60 }] });
  const r2 = await payMcpTool({ ...toolCtx }, { serverUrl: 'https://metadata.google.internal/mcp', tool: 'weather', args: {}, accepts: [{ scheme: 'exact', network: 'eip155:84532', asset: USDC_SEPOLIA, payTo: PAY_TO, amount: '1000', maxTimeoutSeconds: 60 }] });
  check('paid MCP: a server NAME that resolves to a private or metadata address is refused when Leeway connects (the AJ-7 name gap)', r.status === 'blocked' && /intranet\.example resolves to a private, link-local or reserved address/.test(r.reason) && r2.status === 'blocked' && /resolves to a private/.test(r2.reason) && connects.length === before, `${r.reason} | ${r2.reason}`);
  process.env.LEEWAY_PAID_MCP_LOCAL = 'on';
  const r3 = await payMcpTool({ ...toolCtx }, { serverUrl: 'https://intranet.example/mcp', tool: 'weather', args: {}, accepts: [{ scheme: 'exact', network: 'eip155:84532', asset: USDC_SEPOLIA, payTo: PAY_TO, amount: '1000', maxTimeoutSeconds: 60 }] });
  const c3 = connects.length;
  const metaNames = [];
  for (const name of ['meta.example', 'metadata.google.internal', 'alibaba-meta.example', 'mapped.example']) {
    const r4 = await payMcpTool({ ...toolCtx }, { serverUrl: `https://${name}/mcp`, tool: 'weather', args: {}, accepts: [{ scheme: 'exact', network: 'eip155:84532', asset: USDC_SEPOLIA, payTo: PAY_TO, amount: '1000', maxTimeoutSeconds: 60 }] });
    if (!(r4.status === 'blocked' && /resolves to a cloud metadata address/.test(r4.reason ?? ''))) metaNames.push(`${name}: ${r4.reason}`);
  }
  const c4 = connects.length;
  process.env.LEEWAY_PAID_MCP_LOCAL = '';
  check('paid MCP: with LEEWAY_PAID_MCP_LOCAL=on a private name passes the guard (the fence stops it), as documented', r3.status === 'blocked' && connects.slice(before).some((c) => c.host === 'intranet.example'), r3.reason);
  check('N2: with LEEWAY_PAID_MCP_LOCAL=on a server NAME that resolves to a metadata address (also mapped) is refused when Leeway connects, no socket given', metaNames.length === 0 && c4 === c3, `${metaNames.join(' | ')} connects +${c4 - c3}`);
}

/* ================= 10. the webhook sender still works on top of the guarded fetch ================= */
{
  const got = [];
  const hook = http.createServer((req, res) => { let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => { got.push({ method: req.method, ct: req.headers['content-type'], b }); res.writeHead(200); res.end('ok'); }); });
  await new Promise((r) => hook.listen(0, '127.0.0.1', r));
  const ok = await O.postJson(`http://127.0.0.1:${hook.address().port}/hook`, { a: 1 }, { allowLoopback: true });
  const refused = await O.postJson('https://intranet.example/hook', { a: 1 }, { allowLoopback: false }).then(() => 'sent', (e) => e.code);
  check('webhook: postJson posts JSON through the guard and returns { ok, status, text }', ok.ok === true && ok.status === 200 && ok.text === 'ok' && got[0]?.method === 'POST' && got[0]?.ct === 'application/json' && got[0]?.b === '{"a":1}');
  check('webhook: a name resolving to a private address is refused (ELEEWAYSSRF), error names the host only', refused === 'ELEEWAYSSRF');
  hook.close();
}

/* ================= 11. `leeway-mcp try` still runs (its in-process merchants reach the x402 path) ================= */
{
  const home = fs.mkdtempSync(path.join(dir, 'try-'));
  const env = { ...process.env, HOME: home, USERPROFILE: home, TEMP: home, TMP: home, TMPDIR: home };
  for (const k of Object.keys(env)) if (k.toUpperCase().startsWith('LEEWAY_')) delete env[k];
  const r = spawnSync(process.execPath, ['src/index.js', 'try', '--yes', '--json'], { cwd: serverDir, env, encoding: 'utf8', timeout: 120_000 });
  let t = null;
  try { t = JSON.parse(r.stdout); } catch { /* checked below */ }
  const leeway = (t?.steps ?? []).flatMap((s) => s.events ?? []).filter((e) => e.role === 'leeway').map((e) => JSON.stringify(e)).join('\n');
  check('try --yes --json: exit 0, merchants answered in process, nothing refused or sent out, payments made', r.status === 0 && t?.offline === true && t.network?.refused?.length === 0 && t.network?.merchant > 0 && /paid/.test(leeway), `${r.status} ${r.stderr.slice(0, 300)}`);
}

/* ================= totals ================= */
check('the fence saw no connection to anything but loopback that the guard did not mean to allow', connects.filter((c) => !c.to.every(isLoopbackAddr)).every((c) => ['public.example', 'rebind.example', 'intranet.example'].includes(c.host)), JSON.stringify(connects.filter((c) => !c.to.every(isLoopbackAddr))));
await client.close();
merchant.close();
net.Socket.prototype.connect = realConnect;
try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* Windows */ }
console.log(failed ? `\n${failed} check(s) FAILED` : '\nall x402 SSRF checks passed');
process.exit(failed ? 1 : 0);
