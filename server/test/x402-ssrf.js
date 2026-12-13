// x402 / MPP merchant requests go only to public https addresses (THREAT_MODEL S49). x402_quote and x402_pay (and MPP,
// and the paid MCP probe) refuse, before any request: loopback in every spelling, private, CGNAT, link-local and cloud
// metadata addresses, IPv6 unique-local and link-local, IPv4-mapped / translated / 6to4 forms, NAT64 forms of any of them
// (a NAT64 form of a public address passes, N3), *.localhost, a name that resolves to any of them (every answer is
// checked, and the checked address is the one connected to, so a second answer cannot rebind it), plain http to a public
// host, and any scheme but http(s). Redirects are never followed and the Location is not echoed whole; the body is capped
// and the exchange has one deadline. LEEWAY_X402_ALLOW_LOOPBACK=on (environment only) allows this machine for local
// testing, nothing else. Every refusal of a merchant or paid MCP target leaves an owner-visible outbound_refused entry
// (host and class only, capped per class, N5); a name that does not resolve and one that resolves to a refused address
// read the same to the agent, in the tool result and in its own ledger_export (N6).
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
  'loopmix.example': ['127.0.0.1', '10.0.0.5'], // this machine and a private network: the neutral refusal (N6)
  'empty.example': [], // an answer with no address
  'dns64.example': ['64:ff9b::5db8:d70e'], // DNS64: an IPv4-only merchant (93.184.215.14) behind NAT64 (N3)
  'dns64-private.example': ['64:ff9b::a00:1'], 'dns64-meta.example': ['64:ff9b::a9fe:a9fe'],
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
  else if (h === 'tempfail.example') return process.nextTick(() => cb(Object.assign(new Error('stub DNS: try again'), { code: 'EAI_AGAIN' })));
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
const NEUTRAL = /merchant host \S+ does not resolve to a public address: nothing was requested/;
async function refusedOnBoth(label, urls, want = /merchant URL refused|resolves to|does not resolve to a public address/) {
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

/* ================= 0. N5: what the guard refuses is in the owner's ledger (host and class only) ================= */
const Pol = await import('../src/policy.js');
const R = await import('../src/radar.js');
const X = await import('../src/ledgerexport.js');
const ledgerLines = () => (fs.existsSync(process.env.LEEWAY_LEDGER_LOG) ? fs.readFileSync(process.env.LEEWAY_LEDGER_LOG, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const MCP_ACCEPTS = [{ scheme: 'exact', network: 'eip155:84532', asset: USDC_SEPOLIA, payTo: PAY_TO, amount: '1000', maxTimeoutSeconds: 60 }];
// one refusal, and the outbound_refused entries it added
async function refusedEntry(run) {
  const n0 = ledgerLines().length;
  const out = await run();
  return { out, added: ledgerLines().slice(n0) };
}
{
  const cases = [
    // [what, run, expected class, tool, host as named, stage, text that must not be in the entry]
    ['x402_quote, private literal', () => call('x402_quote', { url: 'https://10.0.0.5/admin?key=PATH-CANARY' }), 'private', 'x402', '10.0.0.5', null, /PATH-CANARY|admin|key=/],
    ['x402_pay, loopback literal', () => call('x402_pay', { url: `https://127.0.0.1:${P}/free?q=PATH-CANARY` }), 'loopback', 'x402', '127.0.0.1', null, /PATH-CANARY|\/free/],
    ['x402_quote, metadata literal', () => call('x402_quote', { url: 'https://169.254.169.254/latest/meta-data/iam/' }), 'metadata', 'x402', '169.254.169.254', null, /latest|meta-data|iam/],
    ['x402_quote, reserved literal', () => call('x402_quote', { url: 'https://0.0.0.0/x' }), 'reserved', 'x402', '0.0.0.0', null, null],
    ['x402_pay, plain http to a public host', () => call('x402_pay', { url: 'http://example.com/paid?token=PATH-CANARY' }), 'not_https', 'x402', 'example.com', null, /PATH-CANARY|paid|token/],
    ['x402_quote, file: URL', () => call('x402_quote', { url: 'file:///etc/passwd' }), 'not_https', 'x402', '', null, /passwd|etc/],
    ['x402_quote, a name resolving to a private address', () => call('x402_quote', { url: 'https://intranet.example/secret/PATH-CANARY?x=1' }), 'private', 'x402', 'intranet.example', 'name', /PATH-CANARY|secret|10\.0\.0\.5/],
    ['x402_pay, a name resolving to a metadata address', () => call('x402_pay', { url: 'https://metadata.google.internal/computeMetadata/v1/' }), 'metadata', 'x402', 'metadata.google.internal', 'name', /computeMetadata|169\.254/],
    ['x402_quote, a name that does not resolve', () => call('x402_quote', { url: 'https://nope.example/x' }), 'dns', 'x402', 'nope.example', 'name', null],
    ['MPP, private literal', () => payMPP({ evaluate }, { url: 'https://192.168.1.1/pay?PATH-CANARY', fetchImpl: async () => { throw new Error('not reached'); }, challenge: {}, f: {} }), 'private', 'mpp', '192.168.1.1', null, /PATH-CANARY|pay/],
    ['paid MCP, private literal server_url', () => payMcpTool({ ...toolCtx }, { serverUrl: 'https://10.0.0.6/mcp/PATH-CANARY', tool: 'weather', args: {}, accepts: MCP_ACCEPTS }), 'private', 'x402_mcp', '10.0.0.6', null, /PATH-CANARY|mcp\//],
    ['paid MCP, plain http server_url', () => payMcpTool({ ...toolCtx }, { serverUrl: 'http://mcp.example/mcp', tool: 'weather', args: {}, accepts: MCP_ACCEPTS }), 'not_https', 'x402_mcp', 'mcp.example', null, null],
    ['paid MCP, a server name resolving to a private address', () => payMcpTool({ ...toolCtx }, { serverUrl: 'https://router.example/mcp?k=PATH-CANARY', tool: 'weather', args: {}, accepts: MCP_ACCEPTS }), 'private', 'x402_mcp', 'router.example', 'name', /PATH-CANARY|192\.168/],
    ['paid MCP, a server name that does not resolve', () => payMcpTool({ ...toolCtx }, { serverUrl: 'https://nope-mcp.example/mcp', tool: 'weather', args: {}, accepts: MCP_ACCEPTS }), 'dns', 'x402_mcp', 'nope-mcp.example', 'name', null],
  ];
  const bad = [];
  for (const [what, run, cls, tool, host, stage, secret] of cases) {
    const { added } = await refusedEntry(run);
    const g = added.filter((e) => e.kind === 'outbound_refused');
    const e = g[0];
    const text = JSON.stringify(e ?? {});
    const ok = g.length === 1 && added.length === 1 && e.guard === cls && e.tool === tool && e.usd === 0 && (host ? e.counterparty === Pol.normCounterparty(host) : e.counterparty == null)
      && (stage ? e.stage === stage && /^[0-9a-f]{16}$/.test(e.salt ?? '') : e.stage == null && e.salt == null)
      && Array.isArray(e.reasons) && e.reasons.length === 1 && (!secret || !secret.test(text)) && e.valueUsd == null && (tool !== 'x402_mcp' || e.mcpTool === 'weather');
    if (!ok) bad.push(`${what}: ${added.length} entries ${text}`);
  }
  check('N5: each refusal (private, loopback, metadata, reserved, not https, a refused or unresolvable name) adds one outbound_refused entry: class, tool, host as counterparty, $0, no spend', bad.length === 0, bad.join('\n    '));
  check('N5: ...and the entry never holds the path, the query or the address a name resolved to (see the case list)', bad.length === 0);
  const credsBefore = ledgerLines().length;
  await call('x402_quote', { url: 'https://user:pw@shop.example/x' });
  await call('x402_quote', { url: 'not a url' });
  check('N5: credentials in the URL and a URL that does not parse are refused without an entry (not a destination the guard judged)', ledgerLines().length === credsBefore);

  // redirects: the merchant's answer, refused; the entry names the target's host only
  loopbackOn(true);
  const rq = await refusedEntry(() => call('x402_quote', { url: `${L}/redir` }));
  const rp = await refusedEntry(() => call('x402_pay', { url: `${L}/redir-long` }));
  loopbackOn(false);
  const rqe = rq.added.find((e) => e.kind === 'outbound_refused'), rpe = rp.added.find((e) => e.kind === 'outbound_refused');
  check('N5: a redirect is recorded (class redirect), naming the status and the target host, never the Location path, query or fragment', rqe?.guard === 'redirect' && rqe.tool === 'x402' && /^127\.0\.0\.1:\d+ answered with a redirect \(HTTP 302\) to 127\.0\.0\.1:\d+$/.test(rqe.reasons?.[0] ?? '') && rpe?.guard === 'redirect' && /\(HTTP 307\) to far\.example$/.test(rpe.reasons?.[0] ?? '') && !/after-redirect|LOCATION-SECRET-CANARY|frag|ppp/.test(JSON.stringify([rqe, rpe])), JSON.stringify([rqe, rpe]));

  // what the owner reads: the ledger export, `leeway-mcp radar`, the radar dashboard
  const ownerRows = X.buildExport({}).rows.filter((x) => x.kind === 'outbound_refused');
  const intranet = ownerRows.find((x) => x.counterparty === 'intranet.example'), nope = ownerRows.find((x) => x.counterparty === 'nope.example');
  check('N5: the owner\'s ledger export lists them as refused, with the class and the precise reason', ownerRows.length >= 16 && ownerRows.every((x) => x.decision === 'refused' && /^refused \(outbound guard: /.test(x.approved_by)) && /host name, private/.test(intranet?.approved_by ?? '') && /intranet\.example resolves to a private or link-local address/.test(intranet?.policy_rules ?? '') && /host name, dns/.test(nope?.approved_by ?? '') && /nope\.example does not resolve \(ENOTFOUND\)/.test(nope?.policy_rules ?? ''), JSON.stringify([intranet, nope]));
  const a = R.analyze({ days: 1 });
  check('N5: `leeway-mcp radar` data counts them per class and host', a.guard?.refused >= 16 && a.guard.byClass.private >= 4 && a.guard.byClass.dns === 2 && a.guard.byClass.redirect === 2 && a.guard.byHost.some((h) => h.counterparty === 'intranet.example' && h.count === 1), JSON.stringify(a.guard));
  const txt = R.formatRadar({ days: 1 }).text;
  check('N5: ...and prints a guard line', /\n {2}guard {6}\d+ merchant target\(s\) refused \(.*private x\d+.*\): /.test(txt), txt.split('\n').filter((l) => /guard|denials/.test(l)).join(' / '));
  check('N5: the radar dashboard gets the same numbers (GET /dashboard/radar/data)', R.radarDashboardData({ days: 1 }).guard?.refused === a.guard.refused);
  const burst = R.radarAlerts({ hours: 1, cfg: { ...R.radarConfig, denialBurst: 3, denialWindowMin: 60 } }).alerts ?? [];
  check('N5: not counted as denials: no denial_burst (threshold 3) from 16+ guard refusals, and no policy denial counted', !burst.some((x) => x.rule === 'denial_burst') && a.denials.byPolicy === 0, JSON.stringify(burst.map((x) => x.rule)));

  // N6 in the agent's own view of the ledger (the ledger_export tool): a refused name and a missing name read the same
  const agentJson = X.ledgerExportTool({ format: 'json', rateLimit: false });
  const agentRows = (agentJson.json?.rows ?? []).filter((x) => x.kind === 'outbound_refused');
  const ai = agentRows.find((x) => x.counterparty === 'intranet.example'), an = agentRows.find((x) => x.counterparty === 'nope.example');
  const sameRow = (x, host) => JSON.stringify({ ...x, counterparty: '', policy_rules: String(x?.policy_rules).split(host).join('HOST'), time_utc: '', seq: 0, entry_hash: '' });
  check('N6: in the agent\'s ledger_export a refused name and a name that does not resolve are the same row (host aside), with no class', ai && an && sameRow(ai, 'intranet.example') === sameRow(an, 'nope.example') && agentRows.filter((x) => /host name/.test(x.approved_by)).every((x) => !/private|metadata|dns|ENOTFOUND|link-local|reserved|loopback/.test(JSON.stringify({ ...x, counterparty: '', policy_rules: String(x.policy_rules).split(x.counterparty).join('HOST') }))), JSON.stringify([ai, an]));
  check('N6: ...the salt that keeps the class out of reach of the entry hash is never exported', !/salt/.test(JSON.stringify(agentJson)) && !/salt/.test(JSON.stringify(ownerRows)));
  check('N6: ...while a refusal the agent named itself (a literal, a scheme) keeps its class in its export', agentRows.some((x) => x.counterparty === '10.0.0.5' && /outbound guard: private/.test(x.approved_by)));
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

/* ================= 3b. N3: a NAT64 address is judged by the IPv4 address it carries ================= */
{
  const pub = ['64:ff9b::5db8:d70e', '64:ff9b::93.184.215.14', '0064:ff9b:0000:0000:0000:0000:5db8:d70e', '[64:ff9b::808:808]', '64:ff9b:1::5db8:d70e', '64:ff9b:1::93.184.215.14', '64:ff9b:0:0:0:0:808:808'];
  const pubBad = pub.filter((a) => O.addressError(a, { allowLoopback: false }) !== null);
  check('N3: a NAT64 form of a public IPv4 address passes (64:ff9b::/96, and 64:ff9b:1::/96 in the local-use prefix; any spelling)', pubBad.length === 0, pubBad.join(', '));
  check('N3: nat64Embedded decodes the well-known and local-use /96 forms only', O.nat64Embedded('64:ff9b::5db8:d70e') === '93.184.215.14' && O.nat64Embedded('[64:ff9b:1::808:808]') === '8.8.8.8' && O.nat64Embedded('64:ff9b:1:1::808:808') === null && O.nat64Embedded('64:ff9b:1:0:0:1:808:808') === null && O.nat64Embedded('2002:808:808::1') === null && O.nat64Embedded('::ffff:8.8.8.8') === null && O.nat64Embedded('8.8.8.8') === null);
  const embedded = [['64:ff9b::a00:1', 'private'], ['64:ff9b::10.0.0.1', 'private'], ['64:ff9b::c0a8:101', 'private'], ['64:ff9b::ac10:1', 'private'], ['64:ff9b::6440:1', 'private'], ['64:ff9b::a9fe:1', 'private'],
    ['64:ff9b::7f00:1', 'loopback'], ['64:ff9b::127.0.0.2', 'loopback'], ['64:ff9b::a9fe:a9fe', 'metadata'], ['64:ff9b::a9fe:aa02', 'metadata'], ['64:ff9b::6464:64c8', 'metadata'],
    ['64:ff9b::0:0', 'reserved'], ['64:ff9b::e000:1', 'reserved'], ['64:ff9b::c000:201', 'reserved'], ['64:ff9b::ffff:ffff', 'reserved'],
    ['64:ff9b:1::a00:1', 'private'], ['64:ff9b:1::7f00:1', 'loopback'], ['64:ff9b:1::a9fe:a9fe', 'metadata']];
  const flags = [{ allowLoopback: false }, { allowLoopback: true }, { allowLoopback: true, allowPrivate: true }];
  const embBad = embedded.filter(([a, cls]) => !flags.every((f) => O.addressVerdict(a, f)?.cls === cls && /NAT64/.test(O.addressVerdict(a, f).why)));
  check('N3: a NAT64 form of a private, loopback, metadata or reserved address is refused with its class, with every flag (LEEWAY_X402_ALLOW_LOOPBACK, LEEWAY_PAID_MCP_LOCAL)', embBad.length === 0, embBad.map(([a]) => `${a}: ${JSON.stringify(O.addressVerdict(a, { allowLoopback: true, allowPrivate: true }))}`).join('; '));
  const rest = ['64:ff9b:1:abcd::808:808', '64:ff9b:1:0:0:1:808:808', '64:ff9b:1:ffff:ffff:ffff:5db8:d70e'];
  check('N3: the rest of 64:ff9b:1::/48 stays refused (where the IPv4 address sits depends on the operator\'s prefix length)', rest.every((a) => O.addressVerdict(a, { allowLoopback: true, allowPrivate: true })?.cls === 'reserved'));
  const rest32 = ['64:ff9b::ff:808:808', '64:ff9b:0:0:1::808:808', '64:ff9b:2::808:808', '64:ff9b:ffff:ffff:ffff:ffff:ffff:ffff'];
  check('the rest of 64:ff9b::/32 (outside the decoded /96 forms) is refused as reserved, flags or not (hands-on review 1.5.0, P3-5)', rest32.every((a) => O.nat64Embedded(a) === null && O.addressVerdict(a, { allowLoopback: true, allowPrivate: true })?.cls === 'reserved' && O.addressVerdict(a)?.cls === 'reserved'), rest32.map((a) => `${a}: ${O.addressVerdict(a)?.cls}`).join(', '));
  // 6to4: the IPv4 address in 2002:AABB:CCDD::/48 is the 6to4 router of a site, not the destination: the IPv6 network
  // behind a public 6to4 router (this host's own one included) is reached through it, so a public prefix proves nothing
  const sixto4 = ['2002:5db8:d70e::1', '2002:808:808::', '2002:808:808:1::10', '2002:a00:1::1', '2002:7f00:1::'];
  check('N3: 6to4 (2002::/16) stays refused whole, even with a public IPv4 address in it', sixto4.every((a) => O.addressVerdict(a, { allowLoopback: true, allowPrivate: true })?.cls === 'reserved'));
  check('N3: a NAT64 form of loopback is not "this machine": no plain http to it, even with LEEWAY_X402_ALLOW_LOOPBACK=on', !O.isLoopbackIp('64:ff9b::7f00:1') && Boolean(O.merchantUrlError('http://[64:ff9b::7f00:1]:9/x', { LEEWAY_X402_ALLOW_LOOPBACK: 'on' })) && Boolean(O.merchantUrlError('https://[64:ff9b::7f00:1]/x', { LEEWAY_X402_ALLOW_LOOPBACK: 'on' })));
  check('N3: IPv4-mapped forms are unmapped in any spelling (0:0:0:0:0:ffff:7f00:1 is loopback)', O.addressVerdict('0:0:0:0:0:ffff:7f00:1', { allowLoopback: false })?.cls === 'loopback' && O.addressVerdict('0:0:0:0:0:ffff:a9fe:a9fe', { allowPrivate: true })?.cls === 'metadata' && O.addressError('0:0:0:0:0:ffff:808:808', { allowLoopback: false }) === null);
  // through the tools: the guard lets a public NAT64 merchant through (the fence stops the socket), as a literal and by name
  const before = connects.length;
  const lit = await call('x402_quote', { url: 'https://[64:ff9b::5db8:d70e]/paid' });
  const lit1 = await call('x402_quote', { url: 'https://[64:ff9b:1::5db8:d70e]/paid' });
  const byName = await call('x402_quote', { url: 'https://dns64.example/paid' });
  const c = connects.slice(before);
  check('N3: x402_quote on a public NAT64 literal and on a DNS64 name passes the guard (the socket is given the checked address; the test fence stops it)', /ETESTFENCE|test fence: no connection/.test(lit.text) && /ETESTFENCE|test fence: no connection/.test(lit1.text) && /ETESTFENCE/.test(byName.text) && c.some((x) => x.host === '64:ff9b::5db8:d70e') && c.some((x) => x.host === 'dns64.example' && JSON.stringify(x.to) === '["64:ff9b::5db8:d70e"]'), `${lit.text.slice(0, 160)} | ${byName.text.slice(0, 160)} | ${JSON.stringify(c)}`);
  await refusedOnBoth('N3: a NAT64 form of a private, loopback or metadata address stays refused, as a literal and by name', ['https://[64:ff9b::a00:1]/', 'https://[64:ff9b::7f00:1]/', 'https://[64:ff9b::a9fe:a9fe]/', 'https://[64:ff9b:1::c0a8:101]/', 'https://dns64-private.example/', 'https://dns64-meta.example/']);
  const on = { LEEWAY_PAID_MCP_LOCAL: 'on' };
  check('N3: paid MCP: a public NAT64 server passes; a NAT64 form of a private network is refused even with LEEWAY_PAID_MCP_LOCAL=on, and the refusal does not suggest the flag', serverUrlProblem('https://[64:ff9b::5db8:d70e]/mcp', {}) === null && Boolean(serverUrlProblem('https://[64:ff9b::a00:1]/mcp', on)) && Boolean(serverUrlProblem('https://[64:ff9b::7f00:1]/mcp', on)) && !/allowed only with/.test(serverUrlProblem('https://[64:ff9b::a00:1]/mcp', {}) ?? '') && /allowed only with/.test(serverUrlProblem('https://10.0.0.5/mcp', {}) ?? ''), serverUrlProblem('https://[64:ff9b::a00:1]/mcp', {}));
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
  check('rebinding: the second (private) answer is refused before any connection, on x402_quote and x402_pay (the neutral refusal, N6)', second.json?.status === 'blocked' && /merchant host rebind\.example does not resolve to a public address: nothing was requested/.test(second.json?.reason ?? '') && third.json?.status === 'blocked' && NEUTRAL.test(third.json?.reason ?? ''), `${second.text.slice(0, 200)} | ${third.text.slice(0, 200)}`);
  check('rebinding: one lookup per request, and the socket never resolves the name again (the checked address is the one connected to)', n === 3 && c.length === 1, `lookups ${n}, connects ${c.length}`);
  // the same at the lowest level: guardedLookup hands back exactly the answer it checked
  rebindCalls = 0;
  const gl = O.guardedLookup({ label: 'merchant', lookup: stubLookup });
  const a1 = await new Promise((r) => gl('rebind.example', { all: true }, (e, a) => r(e ? e.code : a.map((x) => x.address).join())));
  const a2 = await new Promise((r) => gl('rebind.example', { all: true }, (e, a) => r(e ? e.code : a.map((x) => x.address).join())));
  check('guardedLookup: public answer passed through unchanged, private answer refused (ELEEWAYSSRF)', a1 === '93.184.215.14' && a2 === 'ELEEWAYSSRF', `${a1} ${a2}`);
}

/* ================= 4b. N6: a name that does not resolve and one that resolves to a refused address read the same ================= */
{
  const norm = (t, host) => String(t).split(host).join('HOST');
  const base = { q: await call('x402_quote', { url: 'https://nope.example/p?x=1' }), p: await call('x402_pay', { url: 'https://nope.example/p?x=1' }) };
  check('N6: a merchant name that does not resolve is a blocked result (not a tool error): "does not resolve to a public address, nothing was requested"', !base.q.isError && base.q.json?.status === 'blocked' && NEUTRAL.test(base.q.json?.reason ?? '') && !base.p.isError && base.p.json?.status === 'blocked' && NEUTRAL.test(base.p.json?.reason ?? ''), `${base.q.text.slice(0, 200)} | ${base.p.text.slice(0, 200)}`);
  const hosts = ['intranet.example', 'router.example', 'carrier.example', 'meta.example', 'metadata.google.internal', 'alibaba-meta.example', 'ula.example', 'll6.example', 'mapped.example', 'nat64.example', 'sixto4.example', 'zero.example', 'unspec6.example', 'mixed.example', 'loopmix.example', 'empty.example', 'tempfail.example', 'dns64-private.example'];
  const diff = [];
  for (const host of hosts) {
    const q = await call('x402_quote', { url: `https://${host}/p?x=1` });
    const p = await call('x402_pay', { url: `https://${host}/p?x=1` });
    if (norm(q.text, host) !== norm(base.q.text, 'nope.example') || norm(p.text, host) !== norm(base.p.text, 'nope.example')) diff.push(`${host}: ${q.text.slice(0, 160)} | ${p.text.slice(0, 160)}`);
  }
  check('N6: x402_quote and x402_pay answer exactly the same (host aside) for a missing name, a name with no address, a DNS failure, and names resolving to private, CGNAT, metadata, ULA, link-local, mapped, NAT64, 6to4, unspecified or mixed addresses', diff.length === 0, diff.join('\n    '));
  const mcp = async (host) => (await payMcpTool({ ...toolCtx }, { serverUrl: `https://${host}/mcp`, tool: 'weather', args: {}, accepts: MCP_ACCEPTS })).reason;
  const mBase = await mcp('nope.example');
  const mDiff = [];
  for (const host of ['intranet.example', 'meta.example', 'ula.example', 'empty.example', 'tempfail.example']) { const r = await mcp(host); if (norm(r, host) !== norm(mBase, 'nope.example')) mDiff.push(`${host}: ${r}`); }
  process.env.LEEWAY_PAID_MCP_LOCAL = 'on';
  const mBaseOn = await mcp('nope.example');
  for (const host of ['meta.example', 'metadata.google.internal', 'mapped.example']) { const r = await mcp(host); if (norm(r, host) !== norm(mBaseOn, 'nope.example')) mDiff.push(`local on, ${host}: ${r}`); }
  process.env.LEEWAY_PAID_MCP_LOCAL = '';
  check('N6: paid MCP: the same reason for a missing server name and one resolving to a private or metadata address (also with LEEWAY_PAID_MCP_LOCAL=on)', mDiff.length === 0 && /does not resolve to a public address/.test(mBase) && /does not resolve to a public address/.test(mBaseOn), `${mBase} || ${mDiff.join(' || ')}`);
  check('N1 still holds: a name that resolves only to this machine keeps the "local merchants are disabled" hint', /local merchants are disabled, see the docs/.test((await call('x402_quote', { url: 'https://loop.example/x' })).json?.reason ?? ''));
  const e = await O.merchantFetch('https://intranet.example/x').then(() => null, (x) => x);
  check('N6: the precise reason rides on the error as a non-enumerable `guard` (class and host, no address), never in its message or its JSON', e?.code === 'ELEEWAYSSRF' && e.guard?.cls === 'private' && e.guard.stage === 'name' && e.guard.reason === 'intranet.example resolves to a private or link-local address' && !/private|guard|10\.0/.test(JSON.stringify(e) + e.message), `${e?.message} ${JSON.stringify(e)} ${JSON.stringify(e?.guard)}`);
  const hookErr = await O.postJson('https://intranet.example/hook', {}, { allowLoopback: false }).then(() => null, (x) => x);
  const hookMissing = await O.postJson('https://nope.example/hook', {}, { allowLoopback: false }).then(() => null, (x) => x);
  check('N6: the operator-facing webhook guard keeps its precise errors (not neutral)', /webhook host intranet\.example resolves to a private, link-local or reserved address/.test(hookErr?.message ?? '') && hookMissing?.code === 'ENOTFOUND', `${hookErr?.message} | ${hookMissing?.code}`);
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
  check('paid MCP: a server NAME that resolves to a private or metadata address is refused when Leeway connects (the AJ-7 name gap; the neutral refusal, N6)', r.status === 'blocked' && /paid MCP server host intranet\.example does not resolve to a public address/.test(r.reason) && r2.status === 'blocked' && /metadata\.google\.internal does not resolve to a public address/.test(r2.reason) && connects.length === before, `${r.reason} | ${r2.reason}`);
  process.env.LEEWAY_PAID_MCP_LOCAL = 'on';
  const r3 = await payMcpTool({ ...toolCtx }, { serverUrl: 'https://intranet.example/mcp', tool: 'weather', args: {}, accepts: [{ scheme: 'exact', network: 'eip155:84532', asset: USDC_SEPOLIA, payTo: PAY_TO, amount: '1000', maxTimeoutSeconds: 60 }] });
  const c3 = connects.length;
  const metaNames = [];
  for (const name of ['meta.example', 'metadata.google.internal', 'alibaba-meta.example', 'mapped.example']) {
    const r4 = await payMcpTool({ ...toolCtx }, { serverUrl: `https://${name}/mcp`, tool: 'weather', args: {}, accepts: [{ scheme: 'exact', network: 'eip155:84532', asset: USDC_SEPOLIA, payTo: PAY_TO, amount: '1000', maxTimeoutSeconds: 60 }] });
    if (!(r4.status === 'blocked' && new RegExp(`${name.replace(/\./g, '\\.')} does not resolve to a public address`).test(r4.reason ?? ''))) metaNames.push(`${name}: ${r4.reason}`);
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

/* ================= 12. N5: the owner's entries are capped per class and hour (an agent cannot flood the ledger) ================= */
{
  // a time three hours ahead: the lanes this file filled in real time are an hour old there
  const T = Date.now() + 3 * 3600_000;
  const cap = Pol.OUTBOUND_REFUSED_MAX_PER_HOUR;
  const since = ledgerLines().length;
  for (let i = 0; i < cap + 5; i++) Pol.recordEvent('outbound_refused', { tool: 'x402', usd: 0, counterparty: `flood${i}.example`, guard: 'redirect', reasons: ['flood'] }, T + i);
  const mid = ledgerLines().slice(since).filter((e) => e.kind === 'outbound_refused' && e.guard === 'redirect');
  Pol.flushDroppedEvents(T + 2 * 3600_000);
  const all = ledgerLines().slice(since).filter((e) => e.kind === 'outbound_refused' && e.guard === 'redirect');
  const agg = all.filter((e) => e.aggregate);
  const count = all.reduce((a, e) => a + (e.aggregate ? 0 : 1) + (e.dropped || 0), 0);
  check(`N5 cap: ${cap + 5} refusals of one class in an hour write ${cap} entries and one more; the rest is counted, not written`, cap === 20 && mid.length === cap + 1, `${mid.length}`);
  check('N5 cap: the count left over is written later as one aggregate entry naming its class (every refusal is accounted for)', agg.length === 1 && agg[0].guard === 'redirect' && agg[0].dropped === 4 && count === cap + 5, JSON.stringify(agg));
  // every refusal of a host name shares one lane: a name that resolves to a private address and one that does not resolve
  // are capped together, so how many entries were written cannot tell them apart either
  const T2 = T + 6 * 3600_000;
  const s2 = ledgerLines().length;
  for (let i = 0; i < cap + 3; i++) Pol.recordEvent('outbound_refused', { tool: 'x402', usd: 0, counterparty: `n${i}.example`, guard: i % 2 ? 'dns' : 'private', stage: 'name', reasons: ['x'] }, T2 + i);
  Pol.recordEvent('outbound_refused', { tool: 'x402', usd: 0, counterparty: '10.9.9.9', guard: 'private', reasons: ['x'] }, T2 + 100);
  const names = ledgerLines().slice(s2).filter((e) => e.kind === 'outbound_refused' && e.stage === 'name' && !e.aggregate);
  const lit = ledgerLines().slice(s2).filter((e) => e.kind === 'outbound_refused' && e.counterparty === '10.9.9.9');
  check('N5 cap: refusals of host names share one lane whatever their class (dns or private), and a full lane does not stop another class', names.length === cap + 1 && names.some((e) => e.guard === 'dns') && names.some((e) => e.guard === 'private') && lit.length === 1, `${names.length} ${lit.length}`);
  const n0 = ledgerLines().length;
  const r1 = Pol.recordEvent('outbound_refused', { tool: 'x402', usd: 0, counterparty: 'x.example', guard: 'dns', reasons: ['x'] }, T2 + 200);
  const r2 = Pol.recordEvent('outbound_refused', { tool: 'x402', usd: 0, counterparty: 'x.example', guard: 'credentials', reasons: ['x'] }, T2 + 300);
  check('N5: an outbound_refused event without a recorded class (dns outside a name refusal, credentials) is not written', r1 === null && r2 === null && ledgerLines().length === n0);
  check('N5: the ledger still verifies with every guard entry in it', Pol.verifyLedger().ok === true, JSON.stringify(Pol.verifyLedger()).slice(0, 200));
}

/* ================= totals ================= */
check('the fence saw no connection to anything but loopback that the guard did not mean to allow', connects.filter((c) => !c.to.every(isLoopbackAddr)).every((c) => ['public.example', 'rebind.example', 'intranet.example', 'dns64.example', '64:ff9b::5db8:d70e', '64:ff9b:1::5db8:d70e'].includes(c.host)), JSON.stringify(connects.filter((c) => !c.to.every(isLoopbackAddr))));
await client.close();
merchant.close();
net.Socket.prototype.connect = realConnect;
try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* Windows */ }
console.log(failed ? `\n${failed} check(s) FAILED` : '\nall x402 SSRF checks passed');
process.exit(failed ? 1 : 0);
