// A refusal by the simulation's verdict and the circuit breaker (release review 1.14.0, N1). Both are refused and
// recorded as policy_denied, but only a drainer pattern (DO_NOT_SIGN) counts as a refused attempt: a call that would
// revert (WILL_REVERT: an empty wallet, a stale quote) is recorded with verdict "WILL_REVERT" and the breaker's denials
// signal and spend radar's denial_burst skip it. Offline: global fetch is mocked under the server's data layer.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-brksim-'));
const KEY = generatePrivateKey();
Object.assign(process.env, {
  LEEWAY_AGENT_KEY: KEY, LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'),
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'no-owner-key.json'), LEEWAY_OWNER_PUBKEY: '',
  LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_ACCOUNT: 'eoa', LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '',
  LEEWAY_APPROVAL_WEBHOOK: '', LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: '', LEEWAY_DAILY_LIMIT_USD: '100', LEEWAY_PER_TX_LIMIT_USD: '100',
  LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '50', LEEWAY_REQUIRE_APPROVAL: 'false',
  LEEWAY_BREAKER: 'on', LEEWAY_BREAKER_DENIALS: '2', LEEWAY_BREAKER_SIGNALS: 'denials',
});
for (const k of ['LEEWAY_LEDGER_LOG', 'LEEWAY_GRANTS', 'LEEWAY_COUNTERPARTY_LIMITS']) delete process.env[k];

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };

const AGENT = privateKeyToAccount(KEY).address.toLowerCase();
const TO = '0x' + '2'.repeat(40), TOKEN = '0x' + '3'.repeat(40), DRAINER = '0x' + '4'.repeat(40);
const pad = (a) => '0x' + a.slice(2).padStart(64, '0');
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const ok = (result) => json({ jsonrpc: '2.0', id: 1, result });
const base = (m) => (m === 'eth_getCode' ? ok('0x') : m === 'eth_gasPrice' ? ok('0x3b9aca00') : m === 'eth_estimateGas' ? ok('0x5208') : m === 'eth_chainId' ? ok('0x14a34') : m === 'eth_getBalance' ? ok('0x0') : null);
const REVERT = (m) => base(m) ?? (m === 'eth_simulateV1' ? ok([{ number: '0x10', calls: [{ status: '0x0', gasUsed: '0x5208', logs: [], error: { code: 3, message: 'execution reverted: nope' } }] }]) : ok('0x'));
// the call succeeds and emits Approval(agent, a wallet, unlimited): the drainer pattern
const APPROVAL = '0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925';
const DRAIN = (m) => base(m) ?? (m === 'eth_simulateV1' ? ok([{ number: '0x10', calls: [{ status: '0x1', gasUsed: '0xb411', returnData: '0x', logs: [{ address: TOKEN, topics: [APPROVAL, pad(AGENT), pad(DRAINER)], data: '0x' + 'f'.repeat(64) }] }] }]) : ok('0x'));
const sent = [];
let rpcAnswer = REVERT;
globalThis.fetch = async (url, init = {}) => {
  if (!String(url).includes('publicnode.com')) return json({});
  const { method } = JSON.parse(init.body);
  if (/^eth_send/.test(method)) sent.push(method);
  return rpcAnswer(method);
};

const data = await import('../src/data.js');
const { evaluate } = await import('../src/policy.js');
const { executeTx } = await import('../src/execute.js');
const { detect, detectLive, radarConfig } = await import('../src/radar.js');
const CFG = { ...radarConfig, denialBurst: 2, denialWindowMin: 10 };
const bursts = () => [...detect({ cfg: CFG, hours: 1 }), ...detectLive({ cfg: CFG, hours: 1 })].filter((a) => a.rule === 'denial_burst');
const ctx = { CHAINS: data.CHAINS, rpc: data.rpc, getJSON: data.getJSON, tokenSecurity: data.tokenSecurity, addressSecurity: data.addressSecurity, evaluate };
const entries = () => { try { return fs.readFileSync(process.env.LEEWAY_LEDGER.replace(/\.json$/, '.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const stops = () => entries().filter((e) => e.kind === 'spend_stop');
const send = (d = '0x') => executeTx(ctx, { chain: 'base-sepolia', to: TO, data: d, valueWei: 0n }).catch((e) => ({ status: 'error', reason: e.message }));

// 1. three calls that would revert: each refused and recorded, none a breaker or radar refusal
const rv = [];
for (let i = 0; i < 3; i++) rv.push(await send());
check('3 reverting send_transaction calls → each blocked as WILL_REVERT', rv.every((t) => t.status === 'blocked' && /^WILL_REVERT/.test(t.reason)), rv.map((t) => t.reason).join(' | '));
const reverts = entries().filter((e) => e.kind === 'policy_denied');
check('... each recorded as policy_denied with verdict "WILL_REVERT" and the revert reason', reverts.length === 3 && reverts.every((e) => e.verdict === 'WILL_REVERT' && /^WILL_REVERT/.test(e.reasons?.[0] ?? '')), JSON.stringify(reverts));
check('... LEEWAY_BREAKER_DENIALS=2: the breaker does not stop spending for them', stops().length === 0, JSON.stringify(stops()));
check('... spend radar raises no denial_burst for them (full pass and live index)', bursts().length === 0, JSON.stringify(bursts()));

// 2. two drainer-pattern refusals: refused, recorded without the revert verdict, and the breaker stops spending
rpcAnswer = DRAIN;
const dr = [];
for (let i = 0; i < 3 && !stops().length; i++) dr.push(await send('0x095ea7b3' + pad(DRAINER).slice(2) + 'f'.repeat(64)));
check('drainer-pattern send_transaction calls → blocked as DO_NOT_SIGN', dr.length >= 2 && dr.slice(0, 2).every((t) => t.status === 'blocked' && /^DO_NOT_SIGN/.test(t.reason)), dr.map((t) => t.reason).join(' | '));
const drains = entries().filter((e) => e.kind === 'policy_denied' && e.verdict !== 'WILL_REVERT');
check('... recorded as policy_denied without a verdict field (a refusal that counts)', drains.length >= 2 && drains.every((e) => /^DO_NOT_SIGN/.test(e.reasons?.[0] ?? '')), JSON.stringify(drains));
const st = stops();
check('... 2 drainer refusals → the breaker stops spending (denials)', st.length === 1 && /breaker/.test(String(st[0].by ?? '')), JSON.stringify(st));

check('... spend radar raises denial_burst for them (full pass and live index)', bursts().length === 2, bursts().map((a) => a.message).join(' | '));

check('nothing was ever broadcast', sent.length === 0, sent.join(','));
fs.rmSync(dir, { recursive: true, force: true });
console.log(failed ? `\n${failed} check(s) failed` : '\nall breaker simulation-verdict checks passed');
process.exit(failed ? 1 : 0);
