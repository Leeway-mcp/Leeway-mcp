// The opt-in X-Leeway-Passport header (docs/PASSPORT.md): with LEEWAY_PASSPORT_HEADER=on, a paid x402 request carries
// the agent's stored passport token, so the merchant can verify who set the limits. Off by default. Checked on the real
// payment path (payX402) against a local mock merchant, offline (test/fixtures/chain-stub.mjs answers RPC):
//   - off (the default): no header, with or without a passport;
//   - on: the paid request carries exactly the stored passport's token; the unpaid probe never does;
//   - on, but no passport, an expired one, or a stale one (the policy changed since): no header, the payment still goes;
//   - the header value is what `passport show --link` puts in the link, and it verifies offline.
// Every state path, HOME and the OS state folders point into a scratch folder; the owner key is a scratch one.
process.env.LEEWAY_X402_ALLOW_LOOPBACK = 'on'; // the mock merchant is on 127.0.0.1
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-passport-header-'));
const home = path.join(dir, 'home');
for (const d of [path.join(home, 'AppData', 'Local'), path.join(home, 'AppData', 'Roaming')]) fs.mkdirSync(d, { recursive: true });
for (const k of Object.keys(process.env)) if (k.startsWith('LEEWAY_') && k !== 'LEEWAY_X402_ALLOW_LOOPBACK') delete process.env[k];
Object.assign(process.env, {
  HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'), LEEWAY_CONFIG: 'none',
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'), LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'),
  LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_INTENTS: path.join(dir, 'intents.json'), LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'),
  LEEWAY_PASSPORT_DIR: path.join(dir, 'passport'), LEEWAY_VERIFIED_DIR: path.join(dir, 'verified'),
  LEEWAY_DAILY_LIMIT_USD: '10', LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '1', LEEWAY_REQUIRE_APPROVAL: 'false',
  LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', LEEWAY_MICRO_DAILY_USD: '100', LEEWAY_RADAR: 'off',
  LEEWAY_AGENT_KEY: generatePrivateKey(), LEEWAY_AGENT_KEY_FILE: path.join(dir, 'none.json'), LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_ACCOUNT: 'eoa',
});

const realFetch = globalThis.fetch;
const { A } = await import('./fixtures/chain-stub.mjs');
const P = await import('../src/policy.js');
const X = await import('../src/execute.js');
const O = await import('../src/owner.js');
const PP = await import('../src/passport.js');
const core = PP.core;

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${!cond && extra ? `  · ${String(extra).slice(0, 400)}` : ''}`); if (cond) passed++; else failed++; };

const PAY_TO = '0x2222222222222222222222222222222222222222';
const seen = [];
const merchant = http.createServer((req, res) => {
  res.setHeader('Connection', 'close');
  const m = /^\/p\/(\d+)/.exec(new URL(req.url, 'http://x').pathname);
  if (!m) { res.writeHead(404); return res.end(); }
  seen.push({ paid: Boolean(req.headers['x-payment']), passport: req.headers['x-leeway-passport'] ?? null, names: Object.keys(req.headers) });
  if (req.headers['x-payment']) { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end('{"data":"paid"}'); }
  res.writeHead(402, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ x402Version: 1, accepts: [{ scheme: 'exact', network: 'base-sepolia', asset: A.USDC_BS, payTo: PAY_TO, maxAmountRequired: m[1], resource: req.url, maxTimeoutSeconds: 60 }] }));
});
await new Promise((r) => merchant.listen(0, '127.0.0.1', r));
const HOST = `127.0.0.1:${merchant.address().port}`;
const ctx = { evaluate: P.evaluate, addressSecurity: async () => ({ cybercrime: '0', phishing_activities: '0', contract_address: '0' }) };
let n = 0;
const pay = async () => { seen.length = 0; const r = await X.payX402(ctx, { url: `http://${HOST}/p/${100_000 + n++}`, fetchImpl: realFetch }); return { r, probe: seen.find((s) => !s.paid), paid: seen.find((s) => s.paid) }; };
const paidOk = (x) => x.r?.status === 'paid' || x.r?.status === 'ok' || x.r?.paid === true || Boolean(x.paid);

try {
  // off, no passport
  let x = await pay();
  check('(setup) a payment goes through the mock merchant: a probe, then the paid request', paidOk(x) && x.probe && x.paid, JSON.stringify(x.r).slice(0, 300));
  check('off by default, no passport: no X-Leeway-Passport header', x.paid?.passport === null && x.probe?.passport === null);

  // a passport, still off
  O.initOwnerKey('correct horse battery staple');
  const key = O.unlockOwnerKey('correct horse battery staple');
  const issued = await PP.issuePassport({ signer: key, days: 7, label: 'Header bot' });
  x = await pay();
  check('off by default, with a passport stored: still no header (opt-in only)', x.paid && x.paid.passport === null && !x.paid.names.includes('x-leeway-passport'));

  process.env.LEEWAY_PASSPORT_HEADER = 'on';
  x = await pay();
  check('on: the paid request carries the header', typeof x.paid?.passport === 'string', JSON.stringify(x.paid));
  check('on: the header is exactly the stored passport\'s token (lp1_…)', x.paid?.passport === issued.token && x.paid.passport === core.encodeToken(JSON.parse(fs.readFileSync(issued.file, 'utf8'))));
  check('on: the unpaid probe never carries it', x.probe && x.probe.passport === null);
  const v = await core.verifyPassport(x.paid?.passport, { ...PP.nodeAdapters, expectKey: O.ownerKeyFingerprint(O.ownerPublicKeyB64()) });
  check('the merchant can verify the header offline: valid, signed by this owner key, the wallet on it is the payer', v.verdict === 'valid' && v.payload.wallets.join() === privateKeyToAccount(process.env.LEEWAY_AGENT_KEY).address.toLowerCase() && v.payload.limits.daily_usd === 10);
  check('the header is short enough for a request header (under 2000 characters)', x.paid?.passport.length < core.MAX_TOKEN, x.paid?.passport.length);

  // stale: a passport signed for limits that are not the ones in force now
  const built = await PP.buildPassport({ days: 7, label: 'Stale bot' });
  built.payload.limits.daily_usd = 99;
  built.payload.policy_hash = await core.policyHash(built.payload.limits, PP.nodeAdapters.sha256Hex);
  await PP.issuePassport({ signer: key, built });
  x = await pay();
  check('on, but the stored passport names another policy (stale): no header, the payment still goes', paidOk(x) && x.paid && x.paid.passport === null);

  // expired: issued 8 days ago for 7 days
  await PP.issuePassport({ signer: key, days: 7, label: 'Old bot', now: Date.now() - 8 * 86400_000 });
  x = await pay();
  check('on, but the stored passport has expired: no header', x.paid && x.paid.passport === null);

  // a fresh one again, then the file goes away
  const fresh = await PP.issuePassport({ signer: key, days: 1 });
  x = await pay();
  check('on, a fresh passport: the header is the new token', x.paid?.passport === fresh.token);
  fs.rmSync(fresh.file);
  x = await pay();
  check('on, the passport file removed: no header', x.paid && x.paid.passport === null);

  // a tampered file: never sent
  const t = JSON.parse(JSON.stringify(fresh.envelope)); t.passport.limits.per_payment_usd = 4;
  fs.mkdirSync(path.dirname(fresh.file), { recursive: true });
  fs.writeFileSync(fresh.file, JSON.stringify(t));
  x = await pay();
  check('on, a tampered passport file: no header', x.paid && x.paid.passport === null);

  process.env.LEEWAY_PASSPORT_HEADER = 'off';
  fs.writeFileSync(fresh.file, JSON.stringify(fresh.envelope));
  x = await pay();
  check('off again: no header even with a valid passport', x.paid && x.paid.passport === null);
  check('passportHeaderFor: null when off, the token when on', await PP.passportHeaderFor(null) === null && await (async () => { process.env.LEEWAY_PASSPORT_HEADER = 'on'; const h = await PP.passportHeaderFor(null); process.env.LEEWAY_PASSPORT_HEADER = 'off'; return h === fresh.token; })());

  // doctor: a row only when a passport is stored or the header is on
  const { doctor } = await import('../src/console.js');
  const rowsOf = async () => { const lines = []; try { await doctor({ out: (l) => lines.push(String(l)) }); } catch (e) { lines.push(`threw ${e.message}`); } return lines.filter((l) => /agent passport/.test(l)).join(' | '); };
  let d = await rowsOf();
  check('doctor: a valid stored passport, header off: an ok row with its id and expiry, no header note', /✓.*agent passport.*lp_[0-9a-f]{16}, valid until/.test(d) && !/header ON/.test(d), d);
  process.env.LEEWAY_PASSPORT_HEADER = 'on';
  d = await rowsOf();
  check('doctor: header on: the row says merchants see the wallet and limits', /✓.*agent passport.*X-Leeway-Passport header ON: merchants you pay see the wallet and limits/.test(d), d);
  const stale = await PP.buildPassport({ days: 7 });
  stale.payload.limits.per_payment_usd = 3;
  stale.payload.policy_hash = await core.policyHash(stale.payload.limits, PP.nodeAdapters.sha256Hex);
  await PP.issuePassport({ signer: key, built: stale });
  d = await rowsOf();
  check('doctor: a stale passport is a warning: the owner has changed the policy, no header is sent', /!.*agent passport.*stale \(the owner has changed the policy since it was issued\).*no header is sent/.test(d), d);
  fs.rmSync(PP.passportFile(PP.statementAgentId()));
  d = await rowsOf();
  check('doctor: header on and no passport: a warning, no header is sent', /!.*agent passport.*none stored.*no header is sent/.test(d), d);
  process.env.LEEWAY_PASSPORT_HEADER = 'off';
  d = await rowsOf();
  check('doctor: no passport, header off: no passport row', d === '', d);
} finally {
  merchant.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
