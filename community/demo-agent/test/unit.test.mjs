// Live demo agent, unit level (no leeway-mcp needed): the simulated settlement checks real EIP-3009 signatures, the
// in-process merchants, the network guard (in a child process), the summary wording, and the supervisor's abuse
// limits, TTL, CPU/memory ceilings, cleanup, child environment and HTTP auth with a fake instance.
// Run: node demo-agent/test/unit.test.mjs (from community/; viem from community/node_modules)
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as viem from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { createSettlement } from '../lib/settlement.mjs';
import { createDemoFetch, MERCHANTS, NETWORK, CHAIN_ID } from '../lib/merchants.mjs';
import { summarize, SESSION_TERMS, BURST } from '../lib/script.mjs';
import { createSupervisor, checkMcpDir, DEMO_LIMITS } from '../lib/supervisor.mjs';
import { loopbackEndpoint } from '../lib/netguard.mjs';
import { createPairing, PAIRING_VERSIONS } from '../lib/pairing.mjs';

let failed = 0, passed = 0;
const check = (name, ok, extra = '') => { console.log(`${ok ? '✓' : '✕'} ${name}${!ok && extra ? `  · ${String(extra).slice(0, 300)}` : ''}`); if (ok) passed++; else failed++; };
const throwsCode = async (fn, code) => { try { await fn(); return false; } catch (e) { return e.code === code || e.message === code; } };
const here = path.dirname(fileURLToPath(import.meta.url));
const tmp = fs.mkdtempSync(path.join(process.env.LEEWAY_TEST_TMP || os.tmpdir(), 'leeway-demo-unit-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------- settlement ---------- */
const usdc = { address: '0x036cbd53842c5426634e7929541ec2318f3dcf7e', name: 'USDC', version: '2', decimals: 6 };
const acct = privateKeyToAccount(`0x${'11'.repeat(32)}`);
const payTo = MERCHANTS['weather.example'].payTo;
const ask = { scheme: 'exact', network: NETWORK, amount: '20000', asset: usdc.address, payTo };
async function payment({ value = '20000', to = payTo, nonce = `0x${'ab'.repeat(32)}`, validBefore = Math.floor(Date.now() / 1000) + 60, signer = acct } = {}) {
  const message = { from: acct.address, to, value: BigInt(value), validAfter: 0n, validBefore: BigInt(validBefore), nonce };
  const signature = await signer.signTypedData({ domain: { name: usdc.name, version: usdc.version, chainId: CHAIN_ID, verifyingContract: usdc.address }, types: { TransferWithAuthorization: [{ name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' }] }, primaryType: 'TransferWithAuthorization', message });
  return { x402Version: 2, accepted: { scheme: 'exact', network: NETWORK, payTo }, payload: { signature, authorization: { from: acct.address, to, value, validAfter: '0', validBefore: String(validBefore), nonce } } };
}
{
  const s = createSettlement('simulated', { viem, usdc, chainId: CHAIN_ID });
  const good = await s.verify(await payment(), ask);
  check('settlement: a correctly signed EIP-3009 authorization is accepted, receipt marked simulated', good.ok && good.receipt.success === true && /^sim-[0-9a-f]{16}$/.test(good.receipt.transaction) && good.receipt.payer === acct.address, JSON.stringify(good));
  check('settlement: the same nonce twice is refused (replay)', (await s.verify(await payment(), ask)).ok === false);
  check('settlement: another amount is refused', (await s.verify(await payment({ value: '19999', nonce: `0x${'01'.repeat(32)}` }), ask)).ok === false);
  check('settlement: another payee is refused', (await s.verify(await payment({ to: MERCHANTS['data.example'].payTo, nonce: `0x${'02'.repeat(32)}` }), ask)).ok === false);
  check('settlement: an expired authorization is refused', (await s.verify(await payment({ validBefore: Math.floor(Date.now() / 1000) - 5, nonce: `0x${'03'.repeat(32)}` }), ask)).ok === false);
  const other = privateKeyToAccount(`0x${'22'.repeat(32)}`);
  check('settlement: a signature by another key than the payer is refused', (await s.verify(await payment({ signer: other, nonce: `0x${'04'.repeat(32)}` }), ask)).ok === false);
  check('settlement: no authorization at all is refused', (await s.verify({}, ask)).ok === false);
  check('settlement: base-sepolia is reserved and refused at start-up with the DEPLOY.md pointer', await (async () => { try { createSettlement('base-sepolia', { viem, usdc, chainId: CHAIN_ID }); return false; } catch (e) { return /not implemented/.test(e.message) && /DEPLOY\.md/.test(e.message); } })());
  check('settlement: an unknown backend is refused', await throwsCode(() => createSettlement('mainnet', { viem, usdc, chainId: CHAIN_ID }), 'DEMO_SETTLEMENT must be one of simulated, base-sepolia'));
}

/* ---------- in-process merchants ---------- */
{
  const seen = [];
  let real = 0;
  const d = createDemoFetch({ usdc, rpcUrl: 'https://base-sepolia-rpc.publicnode.com', settlement: createSettlement('simulated', { viem, usdc, chainId: CHAIN_ID }), encode: viem.encodeAbiParameters, relayOrigin: 'http://127.0.0.1:9', realFetch: async () => { real++; return new Response('{}'); }, onMerchant: (m) => seen.push(m) });
  const r402 = await d.fetch('https://weather.example/forecast');
  const req = JSON.parse(Buffer.from(r402.headers.get('payment-required'), 'base64').toString());
  check('merchant: an unpaid GET is a 402 with x402 v2 terms (exact, Base Sepolia, the pinned USDC, its payee)', r402.status === 402 && req.x402Version === 2 && req.accepts[0].network === NETWORK && req.accepts[0].asset === usdc.address && req.accepts[0].payTo === payTo && req.accepts[0].amount === '20000');
  const pay = Buffer.from(JSON.stringify(await payment({ nonce: `0x${'05'.repeat(32)}` }))).toString('base64');
  const r200 = await d.fetch('https://weather.example/forecast', { headers: { 'payment-signature': pay } });
  check('merchant: a valid payment gets the goods and a PAYMENT-RESPONSE receipt', r200.status === 200 && JSON.parse(Buffer.from(r200.headers.get('payment-response'), 'base64').toString()).success === true && (await r200.json()).forecast);
  check('merchant: the timeline hook hears each answer', seen.length === 2 && seen[1].paid && seen[1].ok);
  const rr = await d.fetch('https://base-sepolia-rpc.publicnode.com', { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ to: usdc.address, data: '0x313ce567' }] }) });
  check('chain reads: only the pinned USDC domain reads are answered (decimals = 6), in process', (await rr.json()).result === viem.encodeAbiParameters([{ type: 'uint8' }], [6]));
  const rb = await d.fetch('https://base-sepolia-rpc.publicnode.com', { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'eth_sendRawTransaction', params: ['0x00'] }) });
  check('chain: anything else on the RPC URL (a send) is answered with an error, never forwarded', Boolean((await rb.json()).error) && real === 0);
  await d.fetch('http://127.0.0.1:9/app-api/console/v1/pair/open');
  check('relay: only the relay origin goes to the real fetch', real === 1);
  let refused = false;
  try { await d.fetch('https://api.example.com/x'); } catch (e) { refused = /refused/.test(e.message); }
  check('anything else is refused and counted', refused && d.counts.refused.includes('api.example.com'));
  check('merchant hosts are reserved .example names (RFC 2606): they never resolve anywhere', Object.keys(MERCHANTS).every((h) => h.endsWith('.example')));
}

/* ---------- network guard (in a child: it patches the process) ---------- */
{
  const srv = http.createServer((q, s) => { s.end('ok'); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const script = `
    import { installNetGuard, loopbackEndpoint } from ${JSON.stringify(new URL('../lib/netguard.mjs', import.meta.url).href)};
    import dns from 'node:dns'; import net from 'node:net';
    const g = installNetGuard(loopbackEndpoint('http://127.0.0.1:${port}/app-api/console/v1'));
    const out = {};
    out.loopback = await fetch('http://127.0.0.1:${port}/').then((r) => r.text()).catch((e) => 'ERR ' + e.message);
    out.otherPort = await fetch('http://127.0.0.1:${port === 65000 ? 65001 : 65000}/').then(() => 'reached').catch((e) => String(e.cause?.code || e.message));
    out.ip = await new Promise((ok) => { const s = net.connect(443, '1.1.1.1'); s.on('error', (e) => ok(e.code)); s.on('connect', () => ok('connected')); });
    out.dns = await new Promise((ok) => dns.lookup('example.com', (e) => ok(e ? e.code : 'resolved')));
    out.dnsp = await dns.promises.resolve4('example.com').then(() => 'resolved').catch((e) => e.code);
    out.fetch = await fetch('https://example.com/').then(() => 'reached').catch((e) => String(e.cause?.code || e.message));
    out.n = g.refusedCount();
    console.log(JSON.stringify(out));`;
  // async: the parent must keep serving the loopback port while the child tries it
  const r = await new Promise((ok) => { const c = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'pipe'] }); let stdout = '', stderr = ''; c.stdout.on('data', (b) => { stdout += b; }); c.stderr.on('data', (b) => { stderr += b; }); const t = setTimeout(() => c.kill(), 20_000); c.on('exit', () => { clearTimeout(t); ok({ stdout, stderr }); }); });
  srv.close();
  let o = {};
  try { o = JSON.parse(r.stdout.trim().split('\n').at(-1)); } catch { o = { raw: r.stdout + r.stderr }; }
  check('net guard: the loopback relay port is reachable', o.loopback === 'ok', JSON.stringify(o));
  check('net guard: another loopback port is refused', o.otherPort === 'EDEMONET', JSON.stringify(o));
  check('net guard: a public IP is refused before any packet', o.ip === 'EDEMONET', JSON.stringify(o));
  check('net guard: DNS lookups and queries are refused', o.dns === 'EDEMONET' && o.dnsp === 'EDEMONET', JSON.stringify(o));
  check('net guard: fetch to the internet is refused', o.fetch === 'EDEMONET', JSON.stringify(o));
  check('net guard: every refusal is counted', o.n >= 5, JSON.stringify(o));
  check('relay URL: only http(s) on a loopback address', loopbackEndpoint('http://127.0.0.1:8787/x').port === 8787 && await throwsCode(() => loopbackEndpoint('https://relay.example.com/x'), 'a demo instance only talks to a relay on a loopback address'));
}

/* ---------- summary ---------- */
{
  const s = summarize({ paid: [{ usd: 0.02 }, { usd: 0.03 }, { usd: 4 }], held: [{ outcome: 'approved' }], refused: [{ usd: 0.05 }], stopped: [], failed: [] }, { ok: true, entries: 9 });
  check(`summary: the brief's example reads "${s.line}"`, s.line === '3 paid · 1 held (you approved) · 1 refused by policy' && s.paid.usd === 4.05 && s.ledger.entries === 9);
  const t = summarize({ paid: [{ usd: 1 }], held: [{ outcome: 'approved' }, { outcome: 'denied' }, { outcome: 'pending' }], refused: [], stopped: [{}, {}], failed: [] });
  check(`summary: mixed outcomes and the STOP read "${t.line}"`, t.line === '1 paid · 3 held (1 you approved, 1 you denied, 1 undecided) · 2 refused after your STOP');
  check('script: the session covers exactly the burst (no call falls outside it), within the daily limit', SESSION_TERMS.max_payments === BURST && Math.abs(SESSION_TERMS.per_payment_usd * BURST - SESSION_TERMS.budget_usd) < 1e-9 && 0.1 + 4 + SESSION_TERMS.budget_usd < 10 && SESSION_TERMS.per_payment_usd > 0.1);
}

/* ---------- supervisor with a fake instance ---------- */
const PAIRING = `lc2_${'A'.repeat(196)}`;
function fakeFork(behave = {}) {
  const kids = [];
  const f = (entry, args, opts) => {
    const c = new EventEmitter();
    c.pid = 40000 + kids.length; c.opts = opts; c.sent = []; c.killed = null;
    c.send = (m) => { c.sent.push(m); if (m.t === 'end') setTimeout(() => c.emit('exit', 0), 10); };
    c.kill = (sig) => { c.killed = sig; setTimeout(() => c.emit('exit', null), 5); };
    fs.writeFileSync(path.join(opts.env.DEMO_INSTANCE_DIR, 'ledger.json'), '[]');
    kids.push(c);
    setTimeout(() => { if (behave.fail) { c.emit('message', { t: 'error', code: 'config', message: 'boom' }); c.emit('exit', 1); } else c.emit('message', { t: 'pairing', pairing: PAIRING, exp: Date.now() + 600_000 }); }, 5);
    return c;
  };
  f.kids = kids;
  return f;
}
{
  let t = 1_000_000;
  const now = () => t;
  const fk = fakeFork();
  process.env.DEMO_AGENT_KEY_SHOULD_NOT_LEAK = 'x'; process.env.CREW_BOT_TOKEN = '123456:TEST-fake-token-not-real';
  const sup = createSupervisor({ mcpDir: '/nowhere', relayUrl: 'http://127.0.0.1:1/app-api/console/v1', dataDir: path.join(tmp, 'sup'), key: 'k'.repeat(32), now, log: () => {}, forkImpl: fk, limits: { maxInstances: 2, startsPerMinute: 3, startsPerUserHour: 2, startsPerUserDay: 3, ttlMs: 60_000, cpuMsMax: 1000, rssMax: 1000 } });
  const a = await sup.start('user-aaaaaaaa');
  check('supervisor: start returns the pairing string, DEMO, the demo machine name', a.pairing === PAIRING && a.demo === true && a.machine.label === 'Leeway demo agent' && a.expiresAt === t + 60_000);
  const env = fk.kids[0].opts.env;
  check('supervisor: the instance gets a minimal environment (no keys, no tokens, no CREW_* or DEMO_AGENT_*), its own HOME', !Object.keys(env).some((k) => /^CREW_|DEMO_AGENT_|TOKEN|SECRET/i.test(k)) && env.HOME === env.DEMO_INSTANCE_DIR && env.USERPROFILE === env.DEMO_INSTANCE_DIR, Object.keys(env).join(','));
  check('supervisor: the instance runs with a heap ceiling', fk.kids[0].opts.execArgv.some((x) => /^--max-old-space-size=\d+$/.test(x)));
  check('supervisor: one live demo per visitor (a second start returns the same one)', (await sup.start('user-aaaaaaaa')).id === a.id && fk.kids.length === 1);
  check('supervisor: a bad user id is refused', await throwsCode(() => sup.start('../x'), 'bad_user'));
  check('supervisor: the code before the phone finished is refused', await throwsCode(() => sup.code('user-aaaaaaaa', 'ABCDE-FGHJK'), 'not_now'));
  fk.kids[0].emit('message', { t: 'phase', phase: 'code', device: { id: 'abcdefgh', label: 'p' } });
  check('supervisor: a malformed code is refused and uses no try', await throwsCode(() => sup.code('user-aaaaaaaa', 'abc'), 'bad_code') && sup.status('user-aaaaaaaa').codeTried === false);
  sup.code('user-aaaaaaaa', 'abcde-fghjk');
  check('supervisor: the code goes to the instance (upper-cased), once', fk.kids[0].sent.some((m) => m.t === 'code' && m.code === 'ABCDE-FGHJK') && await throwsCode(() => sup.code('user-aaaaaaaa', 'ABCDE-FGHJK'), 'tried'));
  fk.kids[0].emit('message', { t: 'event', e: { seq: 1, kind: 'leeway', status: 'paid', text: 'x'.repeat(900), usd: 0.02 } });
  fk.kids[0].emit('message', { t: 'event', e: { seq: 2, kind: 'leeway', status: 'held', text: 'held', ref: 'ABCDEF0123456789' } });
  const st = sup.status('user-aaaaaaaa', 1);
  check('supervisor: status returns events after a seq; text is capped', st.events.length === 1 && st.events[0].seq === 2 && sup.status('user-aaaaaaaa').events[0].text.length === 300);
  check('supervisor: the pairing string is shown only while pairing', st.pairing === null);
  check('supervisor: the flow defaults to v2 (the phone shows the code; no machine code)', st.flow.phoneCode === true && st.flow.machineCode === false && st.machineCode === null);
  const b = await sup.start('user-bbbbbbbb');
  check('supervisor: global cap on live instances', await throwsCode(() => sup.start('user-cccccccc'), 'busy'));
  // CPU and memory ceilings
  fk.kids[1].emit('message', { t: 'usage', cpuMs: 5000, rss: 10 });
  await sleep(40);
  check('supervisor: an instance over its CPU budget is ended', fk.kids[1].sent.some((m) => m.t === 'end' && m.why === 'cpu') && sup.status('user-bbbbbbbb').endedAt && sup.status('user-bbbbbbbb').why === 'cpu');
  check('supervisor: its folder is removed on exit', !fs.existsSync(sup._instances.get(b.id).dir));
  t += 61_000;
  const c = await sup.start('user-cccccccc');
  fk.kids[2].emit('message', { t: 'usage', cpuMs: 1, rss: 5000 });
  await sleep(40);
  check('supervisor: an instance over its memory budget is ended', sup.status('user-cccccccc').why === 'memory');
  // the visitor's own limits
  sup.end('user-aaaaaaaa');
  await sleep(40);
  check('supervisor: end stops the instance (it is told to drop its mailbox) and removes its folder', fk.kids[0].sent.some((m) => m.t === 'end' && m.why === 'visitor') && !fs.existsSync(sup._instances.get(a.id).dir));
  check('supervisor: the summary/timeline stays readable after the end', sup.status('user-aaaaaaaa').endedAt > 0 && sup.status('user-aaaaaaaa').events.length === 2);
  await sup.start('user-aaaaaaaa');
  check('supervisor: per-visitor starts per hour (2)', await (async () => { sup.end('user-aaaaaaaa'); await sleep(30); return throwsCode(() => sup.start('user-aaaaaaaa'), 'rate_limited'); })());
  t += 3_601_000;
  await sup.start('user-aaaaaaaa'); sup.end('user-aaaaaaaa'); await sleep(30);
  t += 3_601_000;
  check('supervisor: per-visitor starts per day (3)', await throwsCode(() => sup.start('user-aaaaaaaa'), 'rate_limited'));
  // TTL: the timer ends it (real time: a small TTL)
  const fk2 = fakeFork();
  const sup2 = createSupervisor({ mcpDir: '/nowhere', relayUrl: 'http://127.0.0.1:1/x', dataDir: path.join(tmp, 'sup2'), key: 'k'.repeat(32), log: () => {}, forkImpl: fk2, limits: { ttlMs: 50, pairMs: 10_000 } });
  const d2 = await sup2.start('user-dddddddd');
  await sleep(2300);
  check('supervisor: the TTL ends the instance and removes its folder', sup2.status('user-dddddddd').why === 'ttl' && !fs.existsSync(sup2._instances.get(d2.id).dir));
  const sup3 = createSupervisor({ mcpDir: '/nowhere', relayUrl: 'http://127.0.0.1:1/x', dataDir: path.join(tmp, 'sup3'), key: 'k'.repeat(32), log: () => {}, forkImpl: fakeFork(), limits: { pairMs: 60 } });
  await sup3.start('user-eeeeeeee');
  await sleep(150);
  check('supervisor: a pairing not finished in time ends the instance', sup3.status('user-eeeeeeee').why === 'pair_timeout');
  const sup4 = createSupervisor({ mcpDir: '/nowhere', relayUrl: 'http://127.0.0.1:1/x', dataDir: path.join(tmp, 'sup4'), key: 'k'.repeat(32), log: () => {}, forkImpl: fakeFork({ fail: true }) });
  check('supervisor: an instance that fails to start is a 502 start_failed (with its reason)', await throwsCode(() => sup4.start('user-ffffffff'), 'start_failed'));
  // a leftover folder from a crash is swept at start
  fs.mkdirSync(path.join(tmp, 'sup5', 'instances', 'old'), { recursive: true });
  createSupervisor({ mcpDir: '/nowhere', relayUrl: 'http://127.0.0.1:1/x', dataDir: path.join(tmp, 'sup5'), key: 'k'.repeat(32), log: () => {}, forkImpl: fakeFork() });
  check('supervisor: leftover instance folders (a crash) are removed at start', !fs.existsSync(path.join(tmp, 'sup5', 'instances', 'old')));
  const sup6 = createSupervisor({ mcpDir: '/nowhere', relayUrl: 'http://127.0.0.1:1/x', dataDir: path.join(tmp, 'sup6'), key: 'k'.repeat(32), log: () => {}, forkImpl: fakeFork(), limits: { maxInstances: 10, startsPerMinute: 2 } });
  await sup6.start('user-hhhhhhh1'); await sup6.start('user-hhhhhhh2');
  check('supervisor: the global per-minute start cap holds (kept under the relay\'s pairing rate)', await (async () => { try { await sup6.start('user-hhhhhhh3'); return false; } catch (e) { return e.code === 'busy' && /starting the demo right now/.test(e.message) && e.retryMs > 0; } })());
  // kill switch
  const offS = createSupervisor({ mcpDir: '/nowhere', relayUrl: 'http://127.0.0.1:1/x', dataDir: path.join(tmp, 'off'), key: 'k'.repeat(32), off: true, log: () => {}, forkImpl: fakeFork() });
  check('kill switch: every start is refused, health says off', await throwsCode(() => offS.start('user-gggggggg'), 'demo_off') && offS.health().off === true);
  // HTTP
  const hs = http.createServer((q, s) => sup2.handle(q, s));
  await new Promise((r) => hs.listen(0, '127.0.0.1', r));
  const u = `http://127.0.0.1:${hs.address().port}`;
  const h = await fetch(`${u}/v1/health`);
  const noKey = await fetch(`${u}/v1/status?user=user-dddddddd`);
  const wrongKey = await fetch(`${u}/v1/status?user=user-dddddddd`, { headers: { authorization: `Bearer ${'x'.repeat(32)}` } });
  const okKey = await fetch(`${u}/v1/status?user=user-dddddddd`, { headers: { authorization: `Bearer ${'k'.repeat(32)}` } });
  const big = await fetch(`${u}/v1/start`, { method: 'POST', headers: { authorization: `Bearer ${'k'.repeat(32)}`, 'content-type': 'application/json' }, body: JSON.stringify({ user: 'x'.repeat(5000) }) });
  check('HTTP: health needs no key; everything else needs the bearer key', h.status === 200 && noKey.status === 401 && wrongKey.status === 401 && okKey.status === 200 && (await okKey.json()).demo.why === 'ttl');
  check('HTTP: bodies are capped', big.status === 413);
  hs.close();
  await Promise.all([sup.close(), sup2.close(), sup3.close(), sup4.close(), offS.close(), sup6.close()]);
  delete process.env.DEMO_AGENT_KEY_SHOULD_NOT_LEAK; delete process.env.CREW_BOT_TOKEN;
}
// ---- pairing adapter (lib/pairing.mjs: the only caller of link.js pairing functions) ----
{
  const calls = [];
  const link = {
    openPairing: async (o) => { calls.push(['open', o]); return { pairing: 'lc2_x', exp: 5, machine: { id: 'm' } }; },
    awaitHello: async (o) => { calls.push(['hello', o.waitS]); o.onCommit?.(); return { dev: 'dev0123456789', phoneLabel: 'Phone', fingerprint: 'FP' }; },
    completePairing: async (hello, o) => { calls.push(['complete', o]); },
  };
  const store = { readPending: () => ({ mbox: 'MB', tok: 'TK', exp: 9 }) };
  const p = createPairing({ link, store, wire: { PAIR_V: 2 } });
  const o = await p.open();
  let committed = false;
  const a = await p.awaitPhone({ waitS: 7, onCommit: () => { committed = true; } });
  await p.confirm(a.hello, { code: 'ABCDE-FGHJK', signer: 'S', maxUsd: 10 });
  check('pairing: v2 adapter opens with no label and no app link, hands over mailbox, token and the pending expiry', p.version === 2 && o.mbox === 'MB' && o.tok === 'TK' && o.exp === 9 && calls[0][1].label === null && calls[0][1].appLink === null);
  check('pairing: v2 adapter reports the phone\'s device (id cut to 8) and no machine code', a.device.id === 'dev01234' && a.device.fingerprint === 'FP' && a.machineCode === null && committed && calls[1][1] === 7);
  check('pairing: v2 confirm is `--approve full --max-usd N` with the demo owner\'s signer', calls[2][1].approve.mode === 'full' && calls[2][1].approve.maxUsd === 10 && calls[2][1].signer === 'S' && calls[2][1].code === 'ABCDE-FGHJK');
  check('pairing: v2 flow: the phone shows the code, the machine none', p.flow.phoneCode === true && p.flow.machineCode === false);
  check('pairing: an unknown pairing version is refused (v1, v4)', [1, 4, undefined].every((v) => { try { createPairing({ link, store, wire: { PAIR_V: v } }); return false; } catch (e) { return /pairing v/.test(e.message); } }) && PAIRING_VERSIONS.join() === '2,3');
  // v3: PAIR_PV 3 (the string layout PAIR_V stays 2); confirm = confirmCode -> the machine code to the page -> awaitConfirm -> completePairing
  const calls3 = [];
  const link3 = {
    ...link,
    confirmCode: (h, c) => { calls3.push(['code', c]); if (c !== 'ABCDE-FGHJK') throw new Error('the code does not match the one on the phone'); return 'MNPQR-STUVW'; },
    awaitConfirm: async (h, o) => { calls3.push(['await', o.waitS]); },
    completePairing: async (h, o) => { calls3.push(['complete', o]); },
  };
  const p3 = createPairing({ link: link3, store, wire: { PAIR_V: 2, PAIR_PV: 3 } });
  const shown = [];
  await p3.confirm({ dev: 'd' }, { code: 'ABCDE-FGHJK', signer: 'S', maxUsd: 10, onMachineCode: (c) => { shown.push(c); calls3.push(['shown', c]); } });
  check('pairing: v3 adapter (PAIR_PV 3): confirmCode, then the machine code to the page, then awaitConfirm, then completePairing with --approve full --max-usd N and no code', p3.version === 3 && p3.flow.machineCode === true && calls3.map((c) => c[0]).join() === 'code,shown,await,complete' && shown[0] === 'MNPQR-STUVW' && calls3[3][1].approve.mode === 'full' && calls3[3][1].approve.maxUsd === 10 && calls3[3][1].signer === 'S' && !('code' in calls3[3][1]));
  let mism = '';
  try { await p3.confirm({ dev: 'd' }, { code: 'ZZZZZ-ZZZZZ', signer: 'S', maxUsd: 10, onMachineCode: () => calls3.push(['shown-bad']) }); } catch (e) { mism = e.message; }
  check('pairing: v3 adapter: a wrong phone code throws "does not match" (code_mismatch in instance.mjs) and shows no machine code', /does not match/.test(mism) && !calls3.some((c) => c[0] === 'shown-bad'));
  // the supervisor passes a machine-shown code (v3-shaped instance) on to the page while it is asked for, validated
  const fk = fakeFork();
  const sup = createSupervisor({ mcpDir: '/nowhere', relayUrl: 'http://127.0.0.1:1/x', dataDir: path.join(tmp, 'supflow'), key: 'k'.repeat(32), log: () => {}, forkImpl: fk });
  await sup.start('user-flowflow');
  fk.kids[0].emit('message', { t: 'phase', phase: 'pairing', flow: { phoneCode: true, machineCode: true }, pairV: 3 });
  fk.kids[0].emit('message', { t: 'phase', phase: 'code', device: { id: 'abcdefgh', label: 'p' }, machineCode: 'K7Q2-M9' });
  const s1 = sup.status('user-flowflow');
  fk.kids[0].emit('message', { t: 'phase', phase: 'code', device: { id: 'abcdefgh', label: 'p' }, machineCode: '<script>' });
  const s2 = sup.status('user-flowflow');
  fk.kids[0].emit('message', { t: 'phase', phase: 'paired', rule: { mode: 'full' } });
  const s3 = sup.status('user-flowflow');
  check('supervisor: a machine-shown code (v3 flow) reaches the page while the code is asked for; a malformed one does not; gone once paired', s1.flow.machineCode === true && s1.flow.v === 3 && s1.machineCode === 'K7Q2-M9' && s2.machineCode === null && s3.machineCode === null);
  await sup.close();
}
check('checkMcpDir: a folder without the Owner Console pairing v2 is refused', await throwsCode(() => checkMcpDir(tmp), 'x') === false && (() => { try { checkMcpDir(tmp); return false; } catch (e) { return /not a leeway-mcp tree/.test(e.message); } })());
check('limits: defaults stay under the relay\'s 10 pairings per network per minute', DEMO_LIMITS.startsPerMinute <= 10 && DEMO_LIMITS.ttlMs === 20 * 60_000);

fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
console.log(`\n${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
