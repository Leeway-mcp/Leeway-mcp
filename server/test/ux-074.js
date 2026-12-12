// 0.7.4 regressions and UX (independent verifier B): equity settings validated, --help, x402 reservation
// release and pay_to validity, reputation cache + rate-limit spacing, park messages, broadcast error detail,
// doctor output. In-process and offline: a local JSON-RPC stub, a stubbed GoPlus endpoint, mocked merchants.
process.env.LEEWAY_X402_ALLOW_LOOPBACK = 'on'; // the mock x402 / MPP merchants are on 127.0.0.1 (since 1.4.0 merchants are public https only without it); child processes inherit it
import { simulateV1Answer } from './fixtures/sim-v1.mjs';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(HERE, '..', 'src');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-ux074-'));
const key = generatePrivateKey();
const agent = privateKeyToAccount(key).address.toLowerCase();
Object.assign(process.env, {
  LEEWAY_AGENT_KEY: key, LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_GRANTS: path.join(dir, 'grants.json'),
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_OWNER_PUBKEY: '',
  LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_ACCOUNT: 'eoa', LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '',
  LEEWAY_APPROVAL_WEBHOOK: '', LEEWAY_ADMIN_TOKEN: '', LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: '', LEEWAY_COUNTERPARTY_LIMITS: '',
  LEEWAY_DAILY_LIMIT_USD: '5', LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '1',
  LEEWAY_MAX_TX_PER_HOUR: '100', LEEWAY_MAX_MICRO_PER_HOUR: '100', LEEWAY_REQUIRE_APPROVAL: 'true',
});
for (const k of ['LEEWAY_LEDGER_LOG', 'LEEWAY_GRANT_MAX_USD', 'LEEWAY_GRANT_MAX_HOURS', 'LEEWAY_APPROVAL_USE_MIN', 'LEEWAY_STRICT_CONTRACT_CALLS', 'LEEWAY_CONTRACT_ALLOWLIST',
  'LEEWAY_EQ_MAX_TRADE_USD', 'LEEWAY_EQ_MAX_POSITION_USD', 'LEEWAY_EQ_PARITY_BAND_PCT', 'LEEWAY_EQ_FEED_MAX_AGE_S']) delete process.env[k];

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const attempt = (p) => Promise.resolve().then(() => p).then((v) => v, (e) => ({ error: e.message }));
const cli = (env, ...args) => spawnSync(process.execPath, [path.join(SRC, 'index.js'), ...args], { env: { ...process.env, ...env }, encoding: 'utf8', timeout: 30000 });

/* ---------- 1. equity settings are validated ---------- */
for (const [k, v] of [['LEEWAY_EQ_MAX_TRADE_USD', 'abc'], ['LEEWAY_EQ_MAX_POSITION_USD', '-5'], ['LEEWAY_EQ_PARITY_BAND_PCT', 'wide'], ['LEEWAY_EQ_PARITY_BAND_PCT', '101'], ['LEEWAY_EQ_FEED_MAX_AGE_S', '0'], ['LEEWAY_EQ_FEED_MAX_AGE_S', 'NaN']]) {
  const r = cli({ [k]: v }, 'grants');
  check(`equity config: ${k}=${v} refuses to start`, r.status === 1 && r.stderr.includes(k) && /refusing to start/.test(r.stderr), r.stderr.trim().split('\n').at(-1));
}
check('equity config: valid values start normally', cli({ LEEWAY_EQ_MAX_TRADE_USD: '50', LEEWAY_EQ_PARITY_BAND_PCT: '1.5', LEEWAY_EQ_FEED_MAX_AGE_S: '3600' }, 'grants').status === 0);
const eq = await import('../src/equities.js');
const rhEntry = eq.ROBINHOOD_STOCKS[0];
process.env.LEEWAY_EQ_FEED_MAX_AGE_S = 'soon';
check('equity config: an invalid feed age read at call time fails closed (0: no feed is fresh), never NaN', eq.feedMaxAge(rhEntry) === 0, String(eq.feedMaxAge(rhEntry)));
delete process.env.LEEWAY_EQ_FEED_MAX_AGE_S;
check('equity config: unset feed age is the registry heartbeat', eq.feedMaxAge(rhEntry) === rhEntry.robinhood.heartbeat_s);
process.env.LEEWAY_EQ_MAX_TRADE_USD = 'lots';
const guard = await attempt(eq.equityGuard({ ticker: 'TSLA', token: rhEntry.token, valueUsd: 1, chain: 'robinhood', owner: agent, rpc: async () => { throw new Error('offline'); }, now: new Date('2026-12-02T15:00:00Z'), reference: async () => ({ price: 400 }), prices: {} }));
const cap = guard.checks?.find((c) => c.check === 'trade_cap');
check('equity config: an invalid trade cap read at call time fails closed ($1 > $0 needs a human), never NaN', cap?.status === 'warn' && /cap \$0/.test(cap.detail), cap?.detail ?? guard.error);
delete process.env.LEEWAY_EQ_MAX_TRADE_USD;

/* ---------- 2. --help / -h ---------- */
for (const flag of ['--help', '-h']) {
  const r = cli({}, flag);
  check(`cli: leeway-mcp ${flag} prints usage and exits 0 (does not start the stdio server)`, r.status === 0 && /usage: leeway-mcp/.test(r.stdout), (r.stdout || r.stderr).slice(0, 80));
}

/* ---------- local JSON-RPC stub ---------- */
// MODE 'reject': the node answers every transaction request with a JSON-RPC error (nothing sent)
// MODE 'drop':   the node answers everything, but drops the connection on eth_sendRawTransaction (outcome unknown)
let MODE = 'reject';
const abiString = (s) => '0x' + '20'.padStart(64, '0') + s.length.toString(16).padStart(64, '0') + Buffer.from(s).toString('hex').padEnd(64, '0');
const hex = (n) => '0x' + BigInt(n).toString(16);
const rpcStub = http.createServer((req, res) => {
  let b = '';
  req.on('data', (c) => { b += c; });
  req.on('end', () => {
    const msg = JSON.parse(b);
    const one = (m) => {
      const ok = (result) => ({ jsonrpc: '2.0', id: m.id, result });
      const sel = m.params?.[0]?.data?.slice(0, 10);
      if (m.method === 'eth_call' && sel === '0x06fdde03') return ok(abiString('USDC'));
      if (m.method === 'eth_call' && sel === '0x54fd4d50') return ok(abiString('2'));
      if (m.method === 'eth_call' && sel === '0x313ce567') return ok('0x' + '6'.padStart(64, '0'));
      if (m.method === 'eth_chainId') return ok('0x14a34');
      if (m.method === 'eth_getStorageAt') return ok('0x' + '0'.repeat(64));
      if (MODE === 'drop') {
        if (m.method === 'eth_sendRawTransaction') return 'DROP';
        if (m.method === 'eth_getTransactionCount') return ok('0x0');
        if (m.method === 'eth_estimateGas') return ok(hex(21000));
        if (m.method === 'eth_gasPrice' || m.method === 'eth_maxPriorityFeePerGas') return ok(hex(1_000_000_000));
        if (m.method === 'eth_getBlockByNumber') return ok({ number: '0x10', hash: '0x' + '11'.repeat(32), parentHash: '0x' + '22'.repeat(32), timestamp: hex(Math.floor(Date.now() / 1000)), baseFeePerGas: hex(1_000_000_000), gasLimit: hex(30_000_000), gasUsed: '0x0', transactions: [], miner: '0x' + '00'.repeat(20), difficulty: '0x0', extraData: '0x', size: '0x0', nonce: '0x0000000000000000', logsBloom: '0x' + '00'.repeat(256), sha3Uncles: '0x' + '00'.repeat(32), stateRoot: '0x' + '00'.repeat(32), transactionsRoot: '0x' + '00'.repeat(32), receiptsRoot: '0x' + '00'.repeat(32), uncles: [] });
      }
      return { jsonrpc: '2.0', id: m.id, error: { code: -32000, message: 'test stub: insufficient funds for gas * price + value' } };
    };
    const out = Array.isArray(msg) ? msg.map(one) : one(msg);
    if (out === 'DROP' || (Array.isArray(out) && out.includes('DROP'))) { req.socket.destroy(); return; }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(out));
  });
});
await new Promise((r) => rpcStub.listen(0, '127.0.0.1', r));
const data = await import('../src/data.js');
data.CHAINS['base-sepolia'].rpc = `http://127.0.0.1:${rpcStub.address().port}`;
const { evaluate, report } = await import('../src/policy.js');
const { executeTx, payX402, quoteX402 } = await import('../src/execute.js');

const USDC = '0x036cbd53842c5426634e7929541ec2318f3dcf7e';
const SPENDER = '0x5555555555555555555555555555555555555555';
const pad = (h) => String(h).toLowerCase().replace(/^0x/, '').padStart(64, '0');
const sctx = {
  CHAINS: data.CHAINS,
  rpc: async (chain, method, params) => {
    if (method === 'eth_simulateV1') return simulateV1Answer(params, () => []);
    if (method === 'eth_getCode') return '0x';
    if (method === 'eth_gasPrice') return '0x3b9aca00';
    if (method === 'eth_getStorageAt') return '0x' + pad(0);
    if (method === 'eth_call') return '0x' + pad(1);
    throw new Error(`unexpected ${method}`);
  },
  getJSON: async (url) => (url.includes('coingecko.com/api/v3/simple/price') ? { ethereum: { usd: 3000 } } : url.includes('llama') ? { coins: { 'coingecko:ethereum': { price: 3000 } } } : {}),
  tokenSecurity: async () => null,
  addressSecurity: async () => ({ phishing_activities: '0' }),
  evaluate,
};

/* ---------- 3. x402: invalid pay_to, reservation release ---------- */
const { getAddress } = await import('viem');
const GOOD = getAddress('0xabcdefabcdefabcdefabcdefabcdefabcdefabcd');
const flip = (c) => (c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase());
const BAD = '0x' + flip(GOOD[2]) + GOOD.slice(3); // mixed case with a wrong EIP-55 checksum
const merchant = (payTo, price = '100000') => async (url, init) => (init?.headers?.['X-PAYMENT'] ? new Response('{"ok":true}', { status: 200 }) : new Response(JSON.stringify({ x402Version: 1, accepts: [{ scheme: 'exact', network: 'base-sepolia', asset: USDC, payTo, maxAmountRequired: price, maxTimeoutSeconds: 60 }] }), { status: 402, headers: { 'Content-Type': 'application/json' } }));
const txBefore = evaluate({ valueUsd: 0 }).lastHour.transactions;
const bad = await attempt(payX402(sctx, { url: 'https://badsum.example/x', fetchImpl: merchant(BAD) }));
check('x402: a pay_to with a bad checksum is blocked before anything is reserved or signed', bad.status === 'blocked' && /not a valid address/.test(bad.reason), bad.reason || bad.error);
check('x402: no reservation is left behind (hourly count unchanged)', evaluate({ valueUsd: 0 }).lastHour.transactions === txBefore, `${txBefore} → ${evaluate({ valueUsd: 0 }).lastHour.transactions}`);
const q = await attempt(quoteX402(sctx, { url: 'https://badsum.example/x', fetchImpl: merchant(BAD) }));
check('x402_quote: an option with an invalid pay_to is payable:false', q.options?.[0]?.payable === false && q.options[0].amount_usd === null, JSON.stringify(q.options?.[0] ?? q.error));
const good = await attempt(payX402(sctx, { url: 'https://fine.example/x', fetchImpl: merchant('0x2222222222222222222222222222222222222222') }));
check('x402: a valid lower-case pay_to still pays', good.status === 'paid', good.status || good.error);

/* ---------- 4. reputation: cache successes, never failures; space out after 4029 ---------- */
const realFetch = globalThis.fetch;
let goplusCalls = 0, goplusMode = 'ok';
globalThis.fetch = async (url, init) => {
  if (!String(url).includes('gopluslabs.io')) return realFetch(url, init);
  goplusCalls++;
  const body = goplusMode === 'ok' || (goplusMode === 'limit-once' && goplusCalls > 1) ? { code: 1, message: 'OK', result: { phishing_activities: '0' } } : { code: 4029, message: 'too many requests' };
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
};
data.resetReputationCache();
const A = '0x9999999999999999999999999999999999999999';
await data.addressSecurity(A); await data.addressSecurity(A.toUpperCase().replace('0X', '0x'));
check('reputation: a successful lookup is cached (2 lookups, 1 request)', goplusCalls === 1, String(goplusCalls));
data.resetReputationCache(); goplusCalls = 0; goplusMode = 'limit';
const t0 = Date.now();
const e1 = await attempt(data.addressSecurity(A));
check('reputation: a rate-limited lookup is retried once after a pause, then fails closed', /unavailable/.test(e1.error ?? '') && goplusCalls === 2 && Date.now() - t0 >= 1400, `${goplusCalls} requests · ${Date.now() - t0} ms`);
goplusMode = 'ok'; goplusCalls = 0;
const t1 = Date.now();
await data.addressSecurity(A);
check('reputation: a failure is never cached (the next lookup asks again)', goplusCalls === 1);
await data.addressSecurity('0x8888888888888888888888888888888888888888');
check('reputation: after a 4029, later requests are spaced out (≥ 1 s apart)', Date.now() - t1 >= 900, `${Date.now() - t1} ms for 2 lookups`);
data.resetReputationCache(); goplusCalls = 0; goplusMode = 'limit-once';
const r1 = await attempt(data.addressSecurity(A));
check('reputation: a single 4029 followed by success returns the result (no park)', r1.phishing_activities === '0' && goplusCalls === 2, JSON.stringify(r1));
globalThis.fetch = realFetch;
data.resetReputationCache();

/* ---------- 5. park messages when reputation is unavailable ---------- */
const ev = evaluate({ valueUsd: 0.2, merchant: 'shop.example', reputationUnavailable: true });
check('messages: a micro-payment parked for unknown reputation does not list "within micro-payment allowance"', ev.decision === 'needs_approval' && !ev.reasons.some((r) => /within micro-payment/.test(r)), ev.reasons.join('; '));
check('messages: the reason says the micro-allowance and grants are off only because reputation is unknown, retry in a minute', ev.reasons.some((r) => /only because reputation is unknown/.test(r) && /retry in a minute/.test(r)));
const repDown = await attempt(payX402({ ...sctx, addressSecurity: async () => { throw new Error('GoPlus down'); } }, { url: 'https://cheap.example/x', fetchImpl: merchant('0x2222222222222222222222222222222222222222') }));
check('messages: the pending_approval next hint offers "retry in a minute"', repDown.status === 'pending_approval' && /retry in a minute/.test(repDown.next) && !repDown.reasons.some((r) => /within micro-payment/.test(r)), repDown.next || repDown.error);
const { simulateTx } = await import('../src/onchain.js');
const T_TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const UNPRICED = '0x1111111111111111111111111111111111111111';
const uctx = { ...sctx, rpc: async (c, m, p) => (m === 'eth_simulateV1' ? simulateV1Answer(p, () => [{ address: UNPRICED, topics: [T_TRANSFER, '0x' + pad(agent), '0x' + pad(SPENDER)], data: '0x' + pad(1000) }]) : sctx.rpc(c, m, p)) };
const un = await simulateTx(uctx, { chain: 'base-sepolia', from: agent, to: UNPRICED, data: '0xa9059cbb' + pad(SPENDER) + pad(1000) });
check('messages: an unpriced token transfer gives one clear reason (no "moves no priced value" next to "could not be priced")', un.policy.decision === 'needs_approval' && un.policy.reasons.length === 1 && /could not be priced/.test(un.policy.reasons[0]), un.policy.reasons.join(' | '));

/* ---------- 6. broadcast errors ---------- */
MODE = 'reject';
const rej = await attempt(executeTx(sctx, { chain: 'base-sepolia', to: SPENDER, data: '0x', valueWei: 10n ** 11n }));
check('broadcast: a node rejection carries the node\'s details in reason', rej.status === 'failed' && /insufficient funds/.test(rej.reason), rej.reason || rej.error);
check('broadcast: a rejection before sending says nothing was broadcast (no "may still have been sent")', rej.broadcast === 'not_sent' && !/may still have been sent/.test(rej.note), rej.note);
MODE = 'drop';
const spentBefore = report().entries.length;
const drop = await attempt(executeTx(sctx, { chain: 'base-sepolia', to: SPENDER, data: '0x', valueWei: 10n ** 11n }));
check('broadcast: a dropped connection during the broadcast says a transaction may still have been sent', drop.status === 'failed' && drop.broadcast === 'unknown' && /may still have been sent/.test(drop.note), `${drop.broadcast} · ${drop.reason || drop.error}`);
check('broadcast: that possibly-sent transaction is recorded (it counts toward the limits)', report().entries.length === spentBefore + 1 && /outcome unknown/.test(report().entries.at(-1)?.memo ?? ''), report().entries.at(-1)?.memo);

/* ---------- 7. doctor: strict contract calls and the allowlist ---------- */
const docOff = cli({ LEEWAY_STRICT_CONTRACT_CALLS: 'no', LEEWAY_CONTRACT_ALLOWLIST: 'base:0x1111111111111111111111111111111111111111', LEEWAY_EXECUTION: 'off' }, 'doctor');
check('doctor: warns when strict contract calls are off and lists the allowlist', /! contract calls\s+strict mode OFF/.test(docOff.stdout) && docOff.stdout.includes('base:0x1111111111111111111111111111111111111111'), (docOff.stdout.match(/.*contract calls.*/) || [''])[0].trim());
const docOn = cli({ LEEWAY_EXECUTION: 'off' }, 'doctor');
check('doctor: shows strict contract calls on with an empty allowlist by default', /✓ contract calls\s+strict/.test(docOn.stdout) && /allowlist: empty/.test(docOn.stdout), (docOn.stdout.match(/.*contract calls.*/) || [''])[0].trim());
const badStrict = cli({ LEEWAY_STRICT_CONTRACT_CALLS: 'maybe' }, 'grants');
check('config: the strict-mode error names the accepted values', badStrict.status === 1 && /true \/ 1 \/ yes, false \/ 0 \/ no/.test(badStrict.stderr), badStrict.stderr.trim().split('\n').at(-1));

/* ---------- 8. x402 never follows redirects (A-H1) ---------- */
// real local servers: "shop" (the evaluated merchant) and "evil" (a redirect target with its own pay_to)
const EVIL_PAY = '0x4444444444444444444444444444444444444444';
const evilHits = [];
const evilSrv = http.createServer((req, res) => {
  evilHits.push({ path: req.url, paid: Boolean(req.headers['x-payment']) });
  if (req.headers['x-payment']) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"ok":1}'); }
  res.writeHead(402, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ x402Version: 1, accepts: [{ scheme: 'exact', network: 'base-sepolia', asset: USDC, payTo: EVIL_PAY, maxAmountRequired: '50000', maxTimeoutSeconds: 60 }] }));
});
await new Promise((r) => evilSrv.listen(0, '127.0.0.1', r));
const evilUrl = `http://localhost:${evilSrv.address().port}/x`; // another host than 127.0.0.1:<shop port>
const shopSrv = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/r') { res.writeHead(302, { location: u.searchParams.get('to') }); return res.end(); }
  if (u.pathname === '/final' && req.headers['x-payment']) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"ok":1}'); }
  if (u.pathname === '/final') { res.writeHead(402, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ x402Version: 1, accepts: [{ scheme: 'exact', network: 'base-sepolia', asset: USDC, payTo: '0x2222222222222222222222222222222222222222', maxAmountRequired: '50000', maxTimeoutSeconds: 60 }] })); }
  if (u.pathname === '/paid-redirect') {
    if (req.headers['x-payment']) { res.writeHead(307, { location: evilUrl }); return res.end(); }
    res.writeHead(402, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ x402Version: 1, accepts: [{ scheme: 'exact', network: 'base-sepolia', asset: USDC, payTo: '0x2222222222222222222222222222222222222222', maxAmountRequired: '50000', maxTimeoutSeconds: 60 }] }));
  }
  res.writeHead(404); res.end();
});
await new Promise((r) => shopSrv.listen(0, '127.0.0.1', r));
const shop = `http://127.0.0.1:${shopSrv.address().port}`;
const realF = globalThis.fetch;
const sameHost = await attempt(payX402(sctx, { url: `${shop}/r?to=${encodeURIComponent(`${shop}/final`)}`, fetchImpl: realF }));
check('redirect: x402_pay refuses a same-host redirect (call again with the final URL)', sameHost.status === 'blocked' && /merchant redirected to .*\/final; call again with the final URL/.test(sameHost.reason), sameHost.reason || sameHost.error);
const hitsBefore = evilHits.length;
const cross = await attempt(payX402(sctx, { url: `${shop}/r?to=${encodeURIComponent(evilUrl)}`, fetchImpl: realF }));
check('redirect: x402_pay refuses a cross-host redirect; the redirect target is never contacted', cross.status === 'blocked' && evilHits.length === hitsBefore, `${cross.reason || cross.error} · target hits ${evilHits.length - hitsBefore}`);
const quoted = await attempt(quoteX402(sctx, { url: `${shop}/r?to=${encodeURIComponent(evilUrl)}`, fetchImpl: realF }));
check('redirect: x402_quote refuses a redirect too (no options from the target)', quoted.status === 'blocked' && !quoted.options && evilHits.length === hitsBefore, quoted.reason || quoted.error);
// a fetch that followed anyway (a custom fetch, or a runtime that ignores redirect: 'manual'): https -> http downgrade
const follower = async () => { const r = new Response(JSON.stringify({ x402Version: 1, accepts: [{ scheme: 'exact', network: 'base-sepolia', asset: USDC, payTo: EVIL_PAY, maxAmountRequired: '50000' }] }), { status: 402, headers: { 'content-type': 'application/json' } }); Object.defineProperty(r, 'redirected', { value: true }); Object.defineProperty(r, 'url', { value: 'http://downgrade.example/x' }); return r; };
const down = await attempt(payX402(sctx, { url: 'https://downgrade.example/x', fetchImpl: follower }));
check('redirect: second guard refuses a response that was redirected (https -> http downgrade)', down.status === 'blocked' && /not followed/.test(down.reason), down.reason || down.error);
const other = async () => { const r = new Response('{}', { status: 402, headers: { 'content-type': 'application/json' } }); Object.defineProperty(r, 'url', { value: 'https://elsewhere.example/x' }); return r; };
const otherHost = await attempt(payX402(sctx, { url: 'https://asked.example/x', fetchImpl: other }));
check('redirect: second guard refuses a response whose host differs from the requested host', otherHost.status === 'blocked' && /elsewhere\.example/.test(otherHost.reason), otherHost.reason || otherHost.error);
const entriesBefore = report().entries.length;
const paidHitsBefore = evilHits.filter((h) => h.paid).length;
const paidRedirect = await attempt(payX402(sctx, { url: `${shop}/paid-redirect`, fetchImpl: realF }));
check('redirect: a redirect on the paid request is not followed: the signed header never reaches the target', paidRedirect.status === 'payment_failed' && evilHits.filter((h) => h.paid).length === paidHitsBefore, `${paidRedirect.status} · ${paidRedirect.reason || paidRedirect.error}`);
check('redirect: that authorization (sent to the evaluated host only) is recorded against the limits', report().entries.length === entriesBefore + 1 && /redirected the paid request/.test(report().entries.at(-1)?.memo ?? ''), report().entries.at(-1)?.memo);
const ok = await attempt(payX402(sctx, { url: `${shop}/final`, fetchImpl: realF }));
check('redirect: calling again with the final URL pays normally', ok.status === 'paid', ok.status || ok.error);
evilSrv.close(); shopSrv.close();

rpcStub.close();
console.log(failed ? `\n${failed} check(s) failed` : '\nall 0.7.4 regression and UX checks passed');
process.exit(failed ? 1 : 0);
