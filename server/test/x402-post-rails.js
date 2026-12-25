// x402 POST over the rails the red team did not attack (1.10 preview, LEEWAY_X402_POST=preview, src/x402-post.js): x402
// v1 (a 402 body, answered with X-PAYMENT), the "upto" scheme (Permit2 witness, the authorized maximum held as a ledger
// reservation) and Circle Gateway batched settlement (LEEWAY_CIRCLE=preview; the spend is written ahead of the paid
// request). For each: the unpaid and the paid request are the same POST with the same bytes; the approval binds the
// method, the body digest and the rail's own fields; another body after approval is refused and the approval still pays
// its own body; the ledger carries the method and the digest, never the body; the paid POST is sent once.
// A loopback mock merchant reached through the real guarded fetch (LEEWAY_X402_ALLOW_LOOPBACK=on); test/fixtures/
// chain-stub.mjs answers the token reads, and the GatewayWallet views are answered here. Offline: nothing is broadcast,
// no real key, no mainnet.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { generatePrivateKey } from 'viem/accounts';
import { toFunctionSelector } from 'viem';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-x402post-rails-'));
const home = path.join(dir, 'home');
for (const d of [path.join(home, 'AppData', 'Local'), path.join(home, 'AppData', 'Roaming')]) fs.mkdirSync(d, { recursive: true });
Object.assign(process.env, { HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local') });
Object.assign(process.env, {
  LEEWAY_CONFIG: 'none', LEEWAY_UNKEYED_OWNER: 'agent-can-approve', LEEWAY_MPP: 'off', LEEWAY_X402_INDEX: '', LEEWAY_POLICY_FILE: '',
  LEEWAY_X402_ALLOW_LOOPBACK: 'on', LEEWAY_X402_POST: 'preview', LEEWAY_CIRCLE: 'preview',
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'), LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_INTENTS: path.join(dir, 'intents.json'),
  LEEWAY_IDEMPOTENCY: path.join(dir, 'idempotency'), LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_OWNER_PUBKEY: '',
  LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '0.01',
  LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', LEEWAY_REQUIRE_APPROVAL: 'true',
  LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: '', LEEWAY_COUNTERPARTY_LIMITS: '', LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_APPROVAL_WEBHOOK: '',
  LEEWAY_AGENT_KEY: generatePrivateKey(), LEEWAY_AGENT_KEY_FILE: path.join(dir, 'none.json'), LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_ACCOUNT: 'eoa',
  LEEWAY_AGENTS: '', LEEWAY_AGENTS_FILE: '', LEEWAY_AGENT_ID: '', LEEWAY_TOOLS: '', LEEWAY_PROFILE: '',
  STUB_ALLOWANCE: String(10n ** 12n), // the wallet's USDC allowance to Permit2 covers an upto maximum (no EIP-2612 permit needed)
});
for (const k of Object.keys(process.env)) if (k.startsWith('LEEWAY_RADAR') || k.startsWith('LEEWAY_INTENT_') || k.startsWith('LEEWAY_SESSION_') || k.startsWith('LEEWAY_GRANT_MAX') || k === 'STUB_TOKEN_VERSION' || k === 'LEEWAY_SIGNER') delete process.env[k];

await import('./fixtures/chain-stub.mjs');
// the GatewayWallet (Circle Gateway, testnets) on Base Sepolia: code and availableBalance, answered here (the stub knows neither)
const GW = '0x0077777d7EBA4688BDeF3E311b846F25870A19B9';
const SEL_AVAILABLE = toFunctionSelector('availableBalance(address,address)');
const gw = { balance: 10n ** 9n };
const word = (n) => '0x' + BigInt(n).toString(16).padStart(64, '0');
const stubFetch = globalThis.fetch;
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(typeof input === 'string' ? input : input.url ?? String(input));
  const b = init.body ? JSON.parse(init.body) : null;
  if (url.host.endsWith('-rpc.publicnode.com') && b && !Array.isArray(b)) {
    const p = b.params?.[0];
    const answer = (result) => new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result }), { status: 200, headers: { 'content-type': 'application/json' } });
    if (b.method === 'eth_getCode' && String(b.params[0]).toLowerCase() === GW.toLowerCase()) return answer('0x6080604052');
    if (b.method === 'eth_call' && String(p?.to).toLowerCase() === GW.toLowerCase() && String(p.data ?? p.input).toLowerCase().startsWith(SEL_AVAILABLE)) return answer(word(gw.balance));
  }
  return stubFetch(input, init);
};
const { merchantTransport } = await import('../src/outbound.js');
merchantTransport.fetch = null; // the real guarded fetch to the loopback merchant below (the stub keeps answering the chain)
const { payX402, quoteX402 } = await import('../src/execute.js');
const { decide, getApprovalRecord } = await import('../src/approvals.js');
const { contextFor } = await import('../src/tools.js');

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${String(extra).slice(0, 400)}` : ''}`); if (cond) passed++; else failed++; };
const why = (r) => `${r?.status} ${r?.reason ?? ''} ${(r?.reasons ?? []).join('; ')}`.trim().slice(0, 300);
const sha = (s) => createHash('sha256').update(s).digest('hex');
const lines = () => (fs.existsSync(path.join(dir, 'ledger.jsonl')) ? fs.readFileSync(path.join(dir, 'ledger.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const spends = () => lines().filter((e) => e.valueUsd != null && e.tool === 'x402');

/* ---------------- the mock merchant: POST only, JSON body, one route per rail ---------------- */
const USDC_BS = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const PAY_TO = '0x2222222222222222222222222222222222222222';
const FACILITATOR = '0x3333333333333333333333333333333333333333';
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64');
const unb64 = (s) => { try { return JSON.parse(Buffer.from(s, 'base64').toString('utf8')); } catch { return null; } };
const seen = []; // { rail, method, ct, body, paid, header, payload }
let paidStatus = 200; // a test can make the paid request fail
const merchant = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const u = new URL(req.url, 'http://x');
    const rail = u.pathname.split('/')[1];
    const body = Buffer.concat(chunks).toString('utf8');
    const v2sig = req.headers['payment-signature'], v1sig = req.headers['x-payment'];
    const sig = v2sig ?? v1sig;
    seen.push({ rail, method: req.method, ct: req.headers['content-type'] ?? null, body, paid: Boolean(sig), header: v2sig ? 'PAYMENT-SIGNATURE' : v1sig ? 'X-PAYMENT' : null, payload: sig ? unb64(sig) : null });
    if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }); res.end(); return; }
    let parsed;
    try { parsed = JSON.parse(body); } catch { res.writeHead(400); res.end('{"error":"json"}'); return; }
    if (typeof parsed?.prompt !== 'string') { res.writeHead(400); res.end('{"error":"prompt"}'); return; }
    const price = u.searchParams.get('price') ?? '5000';
    const resource = { url: `http://${req.headers.host}${u.pathname}`, description: 'one job', mimeType: 'application/json' };
    if (!sig) {
      if (rail === 'v1') {
        // x402 v1: the requirements in the 402 body, network by its legacy name, maxAmountRequired
        res.writeHead(402, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ x402Version: 1, error: 'payment required', accepts: [{ scheme: 'exact', network: 'base-sepolia', maxAmountRequired: price, resource: resource.url, description: 'one job', mimeType: 'application/json', payTo: PAY_TO, maxTimeoutSeconds: 60, asset: USDC_BS, extra: { name: 'USDC', version: '2' } }] }));
        return;
      }
      const opt = rail === 'upto' ? { scheme: 'upto', network: 'eip155:84532', amount: price, asset: USDC_BS, payTo: PAY_TO, maxTimeoutSeconds: 120, extra: { name: 'USDC', version: '2', facilitatorAddress: FACILITATOR } }
        : rail === 'gw' ? { scheme: 'exact', network: 'eip155:84532', amount: price, asset: USDC_BS, payTo: PAY_TO, maxTimeoutSeconds: 604900, extra: { name: 'GatewayWalletBatched', version: '1', verifyingContract: GW } }
          : rail === 'scheme' ? { scheme: 'batch-settlement', network: 'eip155:84532', amount: price, asset: USDC_BS, payTo: PAY_TO, maxTimeoutSeconds: 60, extra: {} }
            : null;
      if (!opt) { res.writeHead(404); res.end(); return; }
      res.writeHead(402, { 'PAYMENT-REQUIRED': b64({ x402Version: 2, resource, accepts: [opt] }) });
      res.end('{}');
      return;
    }
    if (paidStatus !== 200) { res.writeHead(paidStatus); res.end('{"error":"busy"}'); return; }
    const p = unb64(sig);
    const receipt = { success: true, transaction: '0x' + 'cd'.repeat(32), network: rail === 'v1' ? 'base-sepolia' : 'eip155:84532', ...(rail === 'upto' && { amount: '1000' }) };
    res.writeHead(200, { 'content-type': 'application/json', [v2sig ? 'PAYMENT-RESPONSE' : 'X-PAYMENT-RESPONSE']: b64(receipt) });
    res.end(JSON.stringify({ job: `done-${parsed.prompt}`, version: p?.x402Version }));
  });
});
await new Promise((r) => merchant.listen(0, '127.0.0.1', r));
const port = merchant.address().port;
const base = `http://127.0.0.1:${port}`;
process.env.LEEWAY_X402_POST_HOSTS = `127.0.0.1:${port}`;
const ctx = { ...contextFor(null), addressSecurity: async () => ({ cybercrime: '0', phishing_activities: '0', contract_address: '0' }) };
const pay = (p, extra = {}) => payX402(ctx, { url: base + p, ...extra });
const paidOf = (rail) => seen.filter((s) => s.rail === rail && s.paid);
const pair = () => [seen.at(-2), seen.at(-1)];

/* ================= x402 v1 over POST (a 402 body, X-PAYMENT) ================= */
{
  const q = await quoteX402(ctx, { url: `${base}/v1/job?price=5000`, method: 'POST', body: { prompt: 'q1' } });
  check('v1 quote: the POST is priced from the 402 body (x402 v1), with the digest', q.paywalled && q.x402_version === 1 && q.method === 'POST' && q.body_sha256 === sha('{"prompt":"q1"}') && q.options[0]?.amount_usd === 0.005 && q.settles?.scheme === 'exact', JSON.stringify({ v: q.x402_version, o: q.options?.[0], s: q.settles }));
  const r = await pay('/v1/job?price=5000', { method: 'POST', body: { prompt: 'cat', n: 1 } });
  const [unpaid, paid] = pair();
  check('v1: a micro POST is paid with X-PAYMENT (never PAYMENT-SIGNATURE)', r.status === 'paid' && r.method === 'POST' && paid.header === 'X-PAYMENT' && paid.payload?.x402Version === 1 && paid.payload.scheme === 'exact' && paid.payload.network === 'base-sepolia', why(r));
  check('v1: the unpaid and the paid request are the same POST, bytes and content type', unpaid.method === 'POST' && paid.method === 'POST' && unpaid.body === paid.body && paid.body === '{"n":1,"prompt":"cat"}' && paid.ct === 'application/json' && !unpaid.paid);
  check('v1: the authorization is for exactly the price, to the pay-to, valid at most 300 s', paid.payload?.payload?.authorization?.value === '5000' && paid.payload.payload.authorization.to.toLowerCase() === PAY_TO && Number(paid.payload.payload.authorization.validBefore) - Math.floor(Date.now() / 1000) <= 300);
  const e = spends().at(-1);
  check('v1: the ledger records method POST and the body digest, never the body', e?.httpMethod === 'POST' && e.bodyDigest === sha('{"n":1,"prompt":"cat"}') && !JSON.stringify(lines()).includes('"cat"'), JSON.stringify(e));
  check('v1: the spend\'s action names the POST (policy-file http_method, budget history)', e?.action?.type === 'x402' && e.action.httpMethod === 'POST', JSON.stringify(e?.action));

  // held, then a swapped body after approval: refused, the approval still pays its own body, single use
  const h = await pay('/v1/job?price=40000', { method: 'POST', body: { prompt: 'big job' } });
  check('v1: a $0.04 POST above the micro-allowance is parked for the owner', h.status === 'pending_approval' && h.approval_id, why(h));
  const a = getApprovalRecord(h.approval_id);
  check('v1: the card names POST, the size and the digest; the body is on the Arguments line', / for POST http\S+ \(body \d+ bytes application\/json, sha256 [0-9a-f]{12}…[0-9a-f]{4}\)/.test(a?.summary ?? '') && a?.details?.arguments === '{"prompt":"big job"}', a?.summary);
  decide(h.approval_id, 'approve', 'test');
  const n0 = paidOf('v1').length;
  const swapped = await pay('/v1/job?price=40000', { method: 'POST', body: { prompt: 'big job', n: 100 }, approvalId: h.approval_id });
  check('v1: another body with the approval is refused, nothing signed', swapped.status === 'blocked' && /different parameters/.test(swapped.reason ?? '') && paidOf('v1').length === n0, why(swapped));
  const ok = await pay('/v1/job?price=40000', { method: 'POST', body: { prompt: 'big job' }, approvalId: h.approval_id });
  check('v1: the approval then pays its own body, once', ok.status === 'paid' && ok.approved_by === h.approval_id && paidOf('v1').length === n0 + 1 && sha(paidOf('v1').at(-1).body) === sha('{"prompt":"big job"}'), why(ok));
  const again = await pay('/v1/job?price=40000', { method: 'POST', body: { prompt: 'big job' }, approvalId: h.approval_id });
  check('v1: the approval is single use', again.status !== 'paid' && paidOf('v1').length === n0 + 1, why(again));

  // a 500 on the paid v1 POST: payment_failed, recorded, never re-sent
  paidStatus = 500;
  const before = paidOf('v1').length, sp = spends().length;
  const f = await pay('/v1/job?price=5000', { method: 'POST', body: { prompt: 'fail' } });
  paidStatus = 200;
  check('v1: a 500 on the paid POST gives payment_failed, one paid request, one failed spend with method and digest', f.status === 'payment_failed' && paidOf('v1').length === before + 1 && spends().length === sp + 1 && spends().at(-1).outcome === 'failed' && spends().at(-1).httpMethod === 'POST', why(f));
}

/* ================= "upto" over POST (Permit2 witness, the maximum held as a reservation) ================= */
{
  const q = await quoteX402(ctx, { url: `${base}/upto/job?price=8000`, method: 'POST', body: { prompt: 'q2' } });
  check('upto quote: the POST is priced at its maximum', q.method === 'POST' && q.settles?.scheme === 'upto' && q.settles.charged_usd === 0.008 && q.options[0]?.amount_is === 'maximum', JSON.stringify(q.settles));
  const r = await pay('/upto/job?price=8000', { method: 'POST', body: { prompt: 'fox' } });
  const [unpaid, paid] = pair();
  check('upto: a POST within the micro-allowance is paid with a Permit2 witness for exactly the maximum', r.status === 'paid' && r.scheme === 'upto' && r.method === 'POST' && paid.header === 'PAYMENT-SIGNATURE' && paid.payload?.payload?.permit2Authorization?.permitted?.amount === '8000' && paid.payload.payload.permit2Authorization.witness.facilitator.toLowerCase() === FACILITATOR, why(r));
  check('upto: the unpaid and the paid request carry the same bytes', unpaid.method === 'POST' && paid.method === 'POST' && unpaid.body === paid.body && paid.body === '{"prompt":"fox"}');
  check('upto: charged at the maximum (the merchant\'s settled figure is not proven on chain)', r.charged_usd === 0.008, JSON.stringify({ c: r.charged_usd, s: r.settled_reported_usd }));
  const L = lines();
  const opened = L.filter((e) => e.kind === 'reservation_opened').at(-1);
  check('upto: the reservation for the maximum names the POST and its digest (and its action does)', opened?.httpMethod === 'POST' && opened.bodyDigest === sha('{"prompt":"fox"}') && opened.action?.httpMethod === 'POST', JSON.stringify(opened));
  const e = spends().at(-1);
  check('upto: the spend that settles it records method and digest', e?.httpMethod === 'POST' && e.bodyDigest === sha('{"prompt":"fox"}') && e.reservation === opened?.reservation, JSON.stringify(e));

  const h = await pay('/upto/job?price=60000', { method: 'POST', body: { prompt: 'owl', steps: 30 } });
  check('upto: a $0.06 maximum is parked; the card says upto and POST', h.status === 'pending_approval' && /up to \$0\.06 USDC \(upto, charged at the maximum\) to .* for POST /.test(getApprovalRecord(h.approval_id)?.summary ?? ''), getApprovalRecord(h.approval_id)?.summary);
  decide(h.approval_id, 'approve', 'test');
  const n0 = paidOf('upto').length;
  const swapped = await pay('/upto/job?price=60000', { method: 'POST', body: { prompt: 'owl', steps: 3000 }, approvalId: h.approval_id });
  const asGet = await pay('/upto/job?price=60000', { approvalId: h.approval_id });
  check('upto: another body, or a GET, with the approval: not paid', swapped.status === 'blocked' && /different parameters/.test(swapped.reason ?? '') && asGet.status === 'free' && paidOf('upto').length === n0, `${why(swapped)} | ${why(asGet)}`);
  const ok = await pay('/upto/job?price=60000', { method: 'POST', body: { steps: 30, prompt: 'owl' }, approvalId: h.approval_id });
  check('upto: the approval pays its own body (another key order), once, at the maximum', ok.status === 'paid' && ok.charged_usd === 0.06 && paidOf('upto').length === n0 + 1 && paidOf('upto').at(-1).body === '{"prompt":"owl","steps":30}', why(ok));

  paidStatus = 502;
  const before = paidOf('upto').length;
  const f = await pay('/upto/job?price=8000', { method: 'POST', body: { prompt: 'fail' } });
  paidStatus = 200;
  check('upto: a 502 on the paid POST: payment_failed, sent once, charged at the maximum', f.status === 'payment_failed' && paidOf('upto').length === before + 1 && spends().at(-1).valueUsd === 0.008 && spends().at(-1).outcome === 'failed' && spends().at(-1).httpMethod === 'POST', why(f));
}

/* ================= Circle Gateway over POST (written ahead of the paid request) ================= */
{
  const q = await quoteX402(ctx, { url: `${base}/gw/job?price=3000`, method: 'POST', body: { prompt: 'q3' } });
  check('Gateway quote: the POST settles on the Gateway rail', q.method === 'POST' && q.settles?.rail === 'circle-gateway', JSON.stringify(q.settles));
  const r = await pay('/gw/job?price=3000', { method: 'POST', body: { prompt: 'heron' } });
  const [unpaid, paid] = pair();
  check('Gateway: a micro POST is paid from the Gateway balance (GatewayWalletBatched, exactly the price)', r.status === 'paid' && r.rail === 'circle-gateway' && r.method === 'POST' && r.recorded === 'before_sending' && paid.payload?.accepted?.extra?.name === 'GatewayWalletBatched' && paid.payload.payload.authorization.value === '3000', why(r));
  check('Gateway: the unpaid and the paid request carry the same bytes', unpaid.method === 'POST' && paid.method === 'POST' && unpaid.body === paid.body && paid.body === '{"prompt":"heron"}');
  const e = spends().at(-1);
  check('Gateway: the spend written ahead of the paid POST records method and digest', e?.httpMethod === 'POST' && e.bodyDigest === sha('{"prompt":"heron"}') && /recorded before sending/.test(e.memo ?? ''), JSON.stringify(e));

  const h = await pay('/gw/job?price=50000', { method: 'POST', body: { prompt: 'crane' } });
  const card = getApprovalRecord(h.approval_id);
  check('Gateway: a $0.05 POST is parked; the card names the Gateway validity and the POST digest', h.status === 'pending_approval' && / for POST /.test(card?.summary ?? '') && card.details.warnings[0].startsWith('POST: the body') && card.details.warnings.some((w) => /Circle Gateway: the authorization/.test(w)), JSON.stringify(card?.details?.warnings));
  decide(h.approval_id, 'approve', 'test');
  const n0 = paidOf('gw').length;
  const swapped = await pay('/gw/job?price=50000', { method: 'POST', body: '{"prompt":"crane"}', contentType: 'text/plain', approvalId: h.approval_id });
  check('Gateway: the same bytes under another content type with the approval: refused', swapped.status === 'blocked' && /different parameters/.test(swapped.reason ?? '') && paidOf('gw').length === n0, why(swapped));
  const ok = await pay('/gw/job?price=50000', { method: 'POST', body: { prompt: 'crane' }, approvalId: h.approval_id });
  check('Gateway: the approval pays its own body, once', ok.status === 'paid' && ok.approved_by === h.approval_id && paidOf('gw').length === n0 + 1, why(ok));

  // the Gateway balance cannot pay and the merchant offers nothing else: refused before anything is decided or signed
  gw.balance = 0n;
  const before = seen.length;
  const low = await pay('/gw/job?price=3000', { method: 'POST', body: { prompt: 'low' } });
  gw.balance = 10n ** 9n;
  check('Gateway: a balance that cannot pay refuses the POST payment (the unpaid POST only, nothing signed)', low.status === 'blocked' && low.rail === 'circle-gateway' && seen.length === before + 1 && !seen.at(-1).paid, why(low));

  paidStatus = 500;
  const pb = paidOf('gw').length, sp = spends().length;
  const f = await pay('/gw/job?price=3000', { method: 'POST', body: { prompt: 'fail' } });
  paidStatus = 200;
  check('Gateway: a 500 on the paid POST: payment_failed, sent once, the write-ahead spend stays (one entry)', f.status === 'payment_failed' && paidOf('gw').length === pb + 1 && spends().length === sp + 1 && spends().at(-1).httpMethod === 'POST', why(f));
}

/* ================= across rails ================= */
{
  const r = await pay('/scheme/job', { method: 'POST', body: { prompt: 'x' } });
  const ev = lines().filter((e) => e.kind === 'x402_unsupported').at(-1);
  check('a scheme Leeway does not pay, over POST: refused, and its x402_unsupported entry names the POST', r.status === 'blocked' && ev?.httpMethod === 'POST' && !paidOf('scheme').length, JSON.stringify(ev));
  check('no GET entry carries POST fields; every POST entry has a 64-hex digest', lines().every((e) => (e.httpMethod == null || (e.httpMethod === 'POST' && /^[0-9a-f]{64}$/.test(e.bodyDigest ?? '')))));
  check('no body text reached the ledger', !['"fox"', '"heron"', '"crane"', 'big job'].some((s) => JSON.stringify(lines()).includes(s)));
}

merchant.close();
fs.rmSync(dir, { recursive: true, force: true });
if (failed) { console.log(`\n${failed} of ${failed + passed} x402 POST rail checks FAILED`); process.exit(1); }
console.log(`\nall ${passed} x402 POST rail checks passed`);
process.exit(0);
