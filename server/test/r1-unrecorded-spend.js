// Round 1 regression: a signed payment authorization that left the process is always recorded against the limits,
// whatever the merchant answers (reports 13 and 14). Before the fix a crafted x402 receipt (PAYMENT-RESPONSE with
// `transaction` / `amount` an object whose string coercion throws) or an MPP paid body that resets mid-stream threw after
// the authorization was sent and before record(): the 10-minute reservation lapsed and the spend vanished, so the agent
// paid past its daily limit (15 x $1 against $5). Now every mode pays 5 times, records 5, then asks the owner.
// Offline: in-process mock merchant (fetchImpl), test/fixtures/chain-stub.mjs for RPC, a throwaway generated agent key,
// a fake clock (Date.now skew) to let reservations lapse. Every state file in a scratch folder under os.tmpdir().
// Usage: node test/r1-unrecorded-spend.js          (every mode, one child process each)
//        node test/r1-unrecorded-spend.js <mode>   (one of MODES)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const MODES = ['baseline', 'x402-exact', 'x402-upto', 'x402-body', 'mpp-baseline', 'mpp-body'];
const mode = process.argv[2];
if (!mode) {
  let bad = 0;
  for (const m of MODES) {
    const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url), m], { encoding: 'utf8', env: process.env });
    process.stdout.write(r.stdout); if (r.status !== 0) { bad++; process.stdout.write(r.stderr); }
  }
  console.log(bad ? `\n${bad} mode(s) failed` : '\nr1-unrecorded-spend: every mode records every sent authorization');
  process.exit(bad ? 1 : 0);
}

process.env.LEEWAY_X402_ALLOW_LOOPBACK = 'on';
const { generatePrivateKey } = await import('viem/accounts');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), `leeway-r1-spend-${mode}-`));
const MPP = mode.startsWith('mpp');
Object.assign(process.env, {
  LEEWAY_CONFIG: 'none', LEEWAY_RADAR: 'off', LEEWAY_MPP: MPP ? 'preview' : 'off', LEEWAY_POLICY_FILE: '',
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'), LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_INTENTS: path.join(dir, 'intents.json'),
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_OWNER_PUBKEY: '',
  // default-shaped limits: approval required above the $1 micro-allowance, a small daily limit to make the cap visible
  LEEWAY_DAILY_LIMIT_USD: '5', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '1',
  LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '10', LEEWAY_REQUIRE_APPROVAL: 'true',
  LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: '', LEEWAY_COUNTERPARTY_LIMITS: '', LEEWAY_NEW_RECIPIENT: 'off',
  LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_APPROVAL_WEBHOOK: '',
  LEEWAY_AGENT_KEY: generatePrivateKey(), LEEWAY_AGENT_KEY_FILE: path.join(dir, 'none.json'), LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'polygon-amoy', LEEWAY_ACCOUNT: 'eoa',
  STUB_ALLOWANCE: '100000000000', STUB_AUTH_USED: '', STUB_AUTH_REVERT: '',
});
for (const k of ['LEEWAY_SESSION_MAX_HOURS', 'LEEWAY_SESSION_DAILY_CAP_USD', 'LEEWAY_GRANT_MAX_HOURS', 'LEEWAY_GRANT_MAX_USD', 'LEEWAY_MICRO_DAILY_USD', 'STUB_TOKEN_VERSION', 'LEEWAY_X402_INDEX']) delete process.env[k];

// fake clock: real time plus a skew, so the 10-minute reservations (CLAIM_MS) can lapse without waiting
const realNow = Date.now; let skew = 0; Date.now = () => realNow() + skew;

await import('./fixtures/chain-stub.mjs');
const F = await import('./fixtures/x402-schemes.mjs');
const M = await import('../src/mpp.js');
const { evaluate, report, ledgerEntries } = await import('../src/policy.js');
const { payX402 } = await import('../src/execute.js');

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64');
let sent = 0; // signed authorizations that reached the merchant
const RECEIPT = {
  baseline: { success: true, transaction: '0x' + 'ab'.repeat(32) },
  'x402-exact': { success: true, transaction: { toString: 1 } }, // valid JSON, throws on string coercion
  'x402-upto': { success: true, amount: { toString: 1 }, transaction: '0x' + 'cd'.repeat(32) },
  'x402-body': { success: true, transaction: '0x' + 'ef'.repeat(32) },
}[mode];
const offer = mode === 'x402-upto' ? F.v2([F.upto('1000000')]) : F.v2([F.exact('1000000')]); // $1 (micro-allowance)
// 200 headers, then the connection resets mid-body (no crafted payload needed)
const resetBody = () => new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('{"data":"pa')); c.error(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })); } });
let order = 0;
const mppChallenge = () => {
  const req = { amount: '1000000', currency: F.USDC_AMOY, recipient: F.PAY_TO, methodDetails: { type: 'evm', evm: { chainId: 80002, decimals: 6, credentialTypes: ['authorization'] } }, externalId: `o-${++order}` };
  const expires = new Date(Date.now() + 120_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  return `Payment id="c${order}", realm="mpp.example", method="usdc", intent="charge", request="${M.b64urlJson(req)}", expires="${expires}"`;
};
const fetchImpl = async (input, init = {}) => {
  const h = init.headers ?? {};
  if (MPP) {
    if (h.Authorization || h.authorization) {
      sent++;
      if (mode === 'mpp-baseline') return new Response('{"data":"paid"}', { status: 200 });
      return new Response(resetBody(), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('{}', { status: 402, headers: { 'WWW-Authenticate': mppChallenge() } });
  }
  if (h['PAYMENT-SIGNATURE'] || h['X-PAYMENT']) {
    sent++;
    const headers = { 'content-type': 'application/json', 'PAYMENT-RESPONSE': b64(RECEIPT) };
    return new Response(mode === 'x402-body' ? resetBody() : '{"data":"paid"}', { status: 200, headers });
  }
  return new Response('{}', { status: 402, headers: { 'PAYMENT-REQUIRED': b64(offer) } });
};
const ctx = { evaluate, addressSecurity: async () => ({ cybercrime: '0', phishing_activities: '0', contract_address: '0' }) };
const host = MPP ? 'mpp.example' : 'merchant.example';

const outcomes = {};
const ROUNDS = 3, CALLS = 7;
let receiptShown = null;
for (let round = 0; round < ROUNDS; round++) {
  for (let i = 0; i < CALLS; i++) {
    let s;
    try { const r = await payX402(ctx, { url: `https://${host}/item?r=${round}&i=${i}`, fetchImpl }); s = r.status; if (r.status === 'paid') receiptShown ??= r.receipt; } catch (e) { s = `threw ${e?.name}: ${String(e?.message).slice(0, 60)}`; }
    outcomes[s] = (outcomes[s] ?? 0) + 1;
  }
  skew += 11 * 60 * 1000; // an open reservation lapses (CLAIM_MS = 10 min)
}
const rep = report({});
const spends = ledgerEntries({ days: 2 }).filter((e) => e.valueUsd > 0);
const out = { mode, authorizations_sent: sent, ledger_spent_usd: rep.spentUsd, ledger_spends: spends.length, remaining_usd: rep.remainingUsd, outcomes };
// fixed: the daily limit holds (at most 5 x $1 sent) and every authorization sent is in the ledger
let pass = sent === 5 && rep.spentUsd === 5 && spends.length === 5 && !Object.keys(outcomes).some((k) => k.startsWith('threw'));
// the merchant-written receipt reaches the agent only as bounded text: never the object that throws on coercion
if (mode === 'x402-exact') pass &&= receiptShown && !('transaction' in receiptShown) && receiptShown.success === true;
if (mode === 'x402-upto') pass &&= receiptShown && !('amount' in receiptShown) && /^0x(cd){32}$/.test(receiptShown.transaction);
console.log(`${pass ? '✓' : '✕'} ${mode}: ${JSON.stringify(out)}`);
fs.rmSync(dir, { recursive: true, force: true });
process.exit(pass ? 0 : 1);
