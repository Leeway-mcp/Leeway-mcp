// Allowlist and the micro-allowance at every amount, and limits on unrounded values. With LEEWAY_MICRO_ALLOWANCE_USD=0
// and an allowlist, value to any recipient off the allowlist is refused whatever the amount: sub-cent amounts (1 wei,
// one USDC base unit, 0.0049 USDC) and unpriced tokens. A call that moves no value (a $0 transfer, a revoke on an
// unlisted token) is parked for the owner, never signed without one. With a micro-allowance above 0, a priced amount
// within it still goes anywhere (unchanged). Policy decisions and the daily limit use the unrounded USD value, so small
// sends add up, and ledger entries record the raw token amount.
// Offline: the chain and the prices are mocked (fixtures/signer-mocks.mjs), the signer is a stub. Each mode runs in its
// own process (the policy reads its limits once, at load) with its own temp directory.
// (1.3.0) LEEWAY_UNKEYED_OWNER, the opt-out npm test sets for suites written before owner actions needed an owner key,
// survives this suite's LEEWAY_* scrubbing; test/owner-key.js tests the default.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { generatePrivateKey } from 'viem/accounts';

const HERE = fileURLToPath(import.meta.url);
const MODE = process.env.ALLOWLIST_MICRO_MODE || '';

if (!MODE) {
  let bad = 0;
  for (const mode of ['zero', 'one', 'daily']) {
    console.log(`\n--- mode ${mode} ---`);
    const r = spawnSync(process.execPath, [HERE], { env: { ...process.env, ALLOWLIST_MICRO_MODE: mode }, stdio: 'inherit' });
    if (r.status !== 0) bad++;
  }
  if (bad) { console.log(`\n${bad} allowlist / micro-allowance mode(s) failed`); process.exit(1); }
  console.log('\nall allowlist / micro-allowance checks passed');
  process.exit(0);
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), `leeway-allowmicro-${MODE}-`));
const lc = (s) => String(s ?? '').toLowerCase();
const USDC = '0x036cbd53842c5426634e7929541ec2318f3dcf7e';
const ODD = '0x0dd0000000000000000000000000000000000ddd'; // a token the price feeds do not know
const SINK = '0x000000000000000000000000000000000000dead';
const ATT = '0x7777777777777777777777777777777777777777';
const VENDOR = '0x2222222222222222222222222222222222222222';
const FROM = '0x9999999999999999999999999999999999999999';
const transferData = (to, amount) => '0xa9059cbb' + lc(to).slice(2).padStart(64, '0') + BigInt(amount).toString(16).padStart(64, '0');

const LIMITS = {
  zero: { LEEWAY_MICRO_ALLOWANCE_USD: '0', LEEWAY_ALLOWLIST: SINK, LEEWAY_DAILY_LIMIT_USD: '0.5', LEEWAY_PER_TX_LIMIT_USD: '0.25', LEEWAY_HARD_CAP_USD: '1', LEEWAY_REQUIRE_APPROVAL: 'false' },
  one: { LEEWAY_MICRO_ALLOWANCE_USD: '1', LEEWAY_ALLOWLIST: SINK, LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '500', LEEWAY_REQUIRE_APPROVAL: 'true' },
  daily: { LEEWAY_MICRO_ALLOWANCE_USD: '1', LEEWAY_ALLOWLIST: '', LEEWAY_DAILY_LIMIT_USD: '0.02', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '500', LEEWAY_REQUIRE_APPROVAL: 'false' },
}[MODE];
Object.keys(process.env).filter((k) => k.startsWith('LEEWAY_') && k !== 'LEEWAY_UNKEYED_OWNER').forEach((k) => delete process.env[k]);
Object.assign(process.env, {
  LEEWAY_CONFIG: 'none', LEEWAY_AGENT_KEY: generatePrivateKey(), LEEWAY_AGENT_KEY_FILE: path.join(dir, 'no-key.json'), LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_EXECUTION: 'on',
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_GRANTS: path.join(dir, 'grants.json'),
  LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_INTENTS: path.join(dir, 'intents.json'), LEEWAY_OWNER_KEY_FILE: path.join(dir, 'no-owner-key.json'), LEEWAY_OWNER_PUBKEY: '',
  LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', LEEWAY_RADAR: 'off', LEEWAY_TELEGRAM_BOT_TOKEN: '',
  ...LIMITS,
});

const P = await import('../src/policy.js');
const X = await import('../src/execute.js');
const { simulateTx } = await import('../src/onchain.js');
const { contractCallCheck } = await import('../src/contracts.js');
const { CHAINS } = await import('../src/data.js');
const { chainMock, prices } = await import('./fixtures/signer-mocks.mjs');

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${String(extra).slice(0, 300)}` : ''}`); if (!cond) failed++; };
const why = (r) => JSON.stringify([r.status, r.reason, r.reasons, r.policy?.decision, r.policy?.reasons, r.simulation?.policy?.reasons, r.error]);

// one chain answers for USDC (priced $1) and the odd token (no price anywhere): transfers of either emit their log
const usdcChain = chainMock({ usdc: USDC }), oddChain = chainMock({ usdc: ODD });
const rpc = (chain, method, params = []) => {
  const calls = method === 'eth_simulateV1' ? params[0].blockStateCalls.flatMap((b) => b.calls || []) : [];
  const odd = calls.some((x) => lc(x.to) === ODD) || (method === 'eth_call' && lc(params[0]?.to) === ODD) || (method === 'eth_getCode' && lc(params[0]) === ODD);
  return (odd ? oddChain : usdcChain).rpc(chain, method, params);
};
const noOddPrice = async (url) => {
  const u = String(url);
  const r = await prices(url);
  if (u.includes('coins.llama.fi')) { for (const k of Object.keys(r.coins || {})) if (k.toLowerCase().endsWith(ODD)) delete r.coins[k]; return r; }
  if (u.includes('/simple/token_price/')) { delete r[ODD]; return r; }
  return r;
};
const sent = [];
const stub = { name: 'stub', capabilities: { sendTransaction: true, swaps: true, x402: true }, getAddress: async () => FROM, sendTransaction: async (c, x) => { sent.push(x); return { hash: '0x' + 'ab'.repeat(32), onchain_status: 'confirmed' }; }, sendCalls: async (c, xs) => { sent.push(...xs); return xs.map(() => ({ hash: '0x' + 'ab'.repeat(32), onchain_status: 'confirmed' })); } };
const ctx = { CHAINS, rpc, getJSON: noOddPrice, tokenSecurity: async () => null, addressSecurity: async () => ({}), evaluate: P.evaluate, contractCallCheck, signer: stub };

const send = async (o) => { const n = sent.length; const r = await X.executeTx(ctx, { chain: 'base-sepolia', ...o }); return { r, broadcast: sent.length - n }; };
const refused = ({ r, broadcast }) => broadcast === 0 && r.status === 'blocked';
const offList = ({ r }) => /not on the allowlist/.test(why(r));
// a call that moves no value to a counterparty off the allowlist: parked for the owner, never signed or forwarded
const PARK_RE = /not on the allowlist: the call moves no value, so the owner decides/;
const parked = ({ r, broadcast }) => broadcast === 0 && r.status === 'pending_approval' && PARK_RE.test(why(r));
const approveData = (spender, amount) => '0x095ea7b3' + lc(spender).slice(2).padStart(64, '0') + BigInt(amount).toString(16).padStart(64, '0');
const spends = () => P.ledgerSnapshot().entries.filter((e) => typeof e.valueUsd === 'number');

// the sub-cent and $0 shapes (value is ETH in wei, or a token transfer in base units)
const DUST = [
  ['1 wei of ETH', { to: ATT, valueWei: 1n }],
  ['0 ETH', { to: ATT, valueWei: 0n }],
  ['1 USDC base unit (0.000001 USDC)', { to: USDC, data: transferData(ATT, 1n) }],
  ['0.0049 USDC', { to: USDC, data: transferData(ATT, 4900n) }],
  ['0 USDC', { to: USDC, data: transferData(ATT, 0n) }],
];
const ZERO_SHAPES = new Set(['0 ETH', '0 USDC']);

if (MODE === 'zero') {
  check('setup: micro-allowance 0, allowlist = the sink only', P.policy.microAllowanceUsd === 0 && P.policy.allowlist.length === 1 && P.policy.allowlist[0] === SINK, JSON.stringify(P.policy.allowlist));
  for (const [name, o] of DUST) {
    const x = await send(o);
    if (ZERO_SHAPES.has(name)) check(`micro 0 + allowlist: ${name} (moves no value) to an address off the allowlist is parked for the owner, nothing signed`, parked(x), why(x.r));
    else check(`micro 0 + allowlist: ${name} to an address off the allowlist is refused before signing (allowlist deny)`, refused(x) && offList(x), why(x.r));
  }
  // revoking an approval on a token that is not on the allowlist moves no value: the owner can approve it
  const rv = await send({ to: ODD, data: approveData(ATT, 0n) });
  check('micro 0 + allowlist: a revoke on an unlisted token is parked for the owner (not refused), nothing signed', parked(rv), why(rv.r));
  const rv2 = await send({ to: USDC, data: approveData(ATT, 0n) });
  check('micro 0 + allowlist: a revoke on USDC (not on the allowlist) is parked as well', parked(rv2), why(rv2.r));
  const odd = await send({ to: ODD, data: transferData(ATT, 5n * 10n ** 18n) });
  check('micro 0 + allowlist: an unpriced token transfer is refused, not signed', refused(odd), why(odd.r));
  // a host that knows the odd token: the decoded recipient is the counterparty, and the transfer is unpriced
  const sim = await simulateTx({ ...ctx, knownTokens: () => [ODD] }, { chain: 'base-sepolia', from: FROM, to: ODD, data: transferData(ATT, 5n * 10n ** 18n) });
  check('micro 0 + allowlist: an unpriced token transfer to an address off the allowlist is a deny (not a park)', sim.policy.decision === 'deny' && /not on the allowlist/.test(sim.policy.reasons.join('; ')) && sim.policy.counterparty === ATT, JSON.stringify(sim.policy));
  check('no spend was recorded for any refused send', spends().length === 0, JSON.stringify(spends()));

  // the policy layer itself, every amount (and the per-agent allowlist, the same rule)
  const ev = (valueUsd, o = {}) => P.evaluate({ valueUsd, recipient: ATT, ...o });
  for (const v of [3e-15, 1e-6, 0.0049, 0.004999, 0.005, 0.2]) check(`evaluate: $${v} to an address off the allowlist with micro 0 is a deny`, ev(v).decision === 'deny' && ev(v).reasons.includes(`${ATT} is not on the allowlist`), ev(v).reasons.join('; '));
  check('evaluate: $0 (moves no value) off the allowlist is parked, not denied', ev(0).decision === 'needs_approval' && PARK_RE.test(ev(0).reasons.join('; ')), ev(0).reasons.join('; '));
  check('evaluate: a raw outflow worth $0 by the price feed (movesValue) off the allowlist is a deny', ev(0, { movesValue: true }).decision === 'deny', ev(0, { movesValue: true }).reasons.join('; '));
  check('evaluate: a network fee alone (valueUsd > 0, no outflow) off the allowlist is parked', ev(0.002, { movesValue: false }).decision === 'needs_approval' && PARK_RE.test(ev(0.002, { movesValue: false }).reasons.join('; ')), ev(0.002, { movesValue: false }).reasons.join('; '));
  check('evaluate: an unpriced transfer to an address off the allowlist is a deny', ev(0, { unpriced: true }).decision === 'deny', ev(0, { unpriced: true }).reasons.join('; '));
  check('evaluate: an x402 payment of $0 to a merchant off the allowlist is parked', P.evaluate({ valueUsd: 0, merchant: 'api.example.com', x402: true }).decision === 'needs_approval');
  // the park is the owner's decision alone: a grant for that counterparty does not cover it
  const gr = P.createGrant({ counterparty: ATT, maxUsdTotal: 0.25, hours: 1 });
  const gp = ev(0.002, { movesValue: false });
  check('evaluate: a grant for the counterparty does not cover the allowlist park', gp.decision === 'needs_approval' && !gp.grant, JSON.stringify({ grant: gr?.id, decision: gp.decision, covered: gp.grant }));
  P.revokeGrant(gr.id);
  check('evaluate: an x402 payment of one USDC base unit to a merchant off the allowlist is a deny', P.evaluate({ valueUsd: 1e-6, merchant: 'api.example.com', x402: true, x402Host: 'api.example.com' }).decision === 'deny');
  const sinkTiny = P.evaluate({ valueUsd: 0.0049, recipient: SINK });
  check('evaluate: 0.0049 to the sink (on the allowlist) is allowed', sinkTiny.decision === 'allow', sinkTiny.reasons.join('; '));

  // the sink: tiny and normal payments go through and are recorded unrounded, with the raw token amount
  const t1 = await send({ to: USDC, data: transferData(SINK, 4900n) });
  check('control: 0.0049 USDC to the sink is sent', t1.r.status === 'sent' && t1.broadcast === 1, why(t1.r));
  const t2 = await send({ to: USDC, data: transferData(SINK, 100000n) });
  check('control: 0.1 USDC to the sink is sent', t2.r.status === 'sent' && t2.broadcast === 1, why(t2.r));
  const [e1, e2] = spends();
  check('ledger: the 0.0049 USDC spend is recorded at its unrounded value ($0.0049), not $0', e1 && Math.abs(e1.valueUsd - 0.0049) < 1e-12, JSON.stringify(e1));
  check('ledger: the spend records the token and the raw amount in base units', e1?.token === USDC && e1?.amountRaw === '4900' && e2?.amountRaw === '100000', JSON.stringify({ token: e1?.token, amountRaw: e1?.amountRaw, e2: e2?.amountRaw }));
  check('ledger: the chain with the new fields verifies', P.verifyLedger().ok, JSON.stringify(P.verifyLedger()));
  check('budget: today counts $0.1049', Math.abs(P.report().spentUsd - 0.1049) < 1e-9, String(P.report().spentUsd));

  // per-agent allowlist (multi-agent mode), no global allowlist in the rule: the same refusal at every amount
  P.setAgentResolver((id) => (id === 'bot' ? { id: 'bot', name: 'bot', limits: { dailyLimitUsd: 0.5, perTxLimitUsd: 0.25, hardCapUsd: 1, maxTxPerHour: 1000, maxMicroPerHour: 1000, allowlist: [SINK, VENDOR], chains: ['base-sepolia'] } } : null), { enabled: () => true });
  for (const v of [1e-6, 0.0049]) {
    const r = P.evaluate({ valueUsd: v, recipient: ATT, agent: 'bot', policyDoc: null });
    check(`per-agent allowlist: $${v} off the agent's allowlist with micro 0 is a deny`, r.decision === 'deny' && r.reasons.some((x) => /not on the allowlist/.test(x)), r.reasons.join('; '));
  }
  const r0 = P.evaluate({ valueUsd: 0, recipient: ATT, agent: 'bot', policyDoc: null });
  check('per-agent allowlist: $0 off the agent\'s allowlist is parked', r0.decision === 'needs_approval' && r0.reasons.some((x) => PARK_RE.test(x)), r0.reasons.join('; '));
}

if (MODE === 'one') {
  check('setup: micro-allowance $1, allowlist = the sink only, approval above micro', P.policy.microAllowanceUsd === 1 && P.policy.allowlist[0] === SINK && P.policy.requireApproval === true);
  for (const [name, o] of DUST) {
    const x = await send(o);
    if (ZERO_SHAPES.has(name)) check(`micro $1 + allowlist: ${name} to an address off the allowlist is parked for the owner (a $0 transfer is never waved through)`, parked(x), why(x.r));
    else check(`micro $1 + allowlist: ${name} to any address is still a micro-payment (unchanged)`, x.r.status === 'sent' && x.broadcast === 1, why(x.r));
  }
  const odd = await send({ to: ODD, data: transferData(ATT, 5n * 10n ** 18n) });
  check('micro $1 + allowlist: an unpriced token transfer is not signed', odd.broadcast === 0 && odd.r.status !== 'sent', why(odd.r));
  const sim = await simulateTx({ ...ctx, knownTokens: () => [ODD] }, { chain: 'base-sepolia', from: FROM, to: ODD, data: transferData(ATT, 5n * 10n ** 18n) });
  check('micro $1 + allowlist: an unpriced token transfer to an address off the allowlist is a deny', sim.policy.decision === 'deny' && /not on the allowlist/.test(sim.policy.reasons.join('; ')), JSON.stringify(sim.policy));
  const big = await send({ to: USDC, data: transferData(ATT, 5_000000n) });
  check('micro $1 + allowlist: 5 USDC off the allowlist is refused (unchanged)', refused(big) && offList(big), why(big.r));
  const ev = (valueUsd, o = {}) => P.evaluate({ valueUsd, recipient: ATT, ...o });
  check('evaluate: $0.5 off the allowlist is a micro-payment (unchanged)', ev(0.5).decision === 'allow' && /within micro-payment allowance/.test(ev(0.5).reasons.join('; ')), ev(0.5).reasons.join('; '));
  check('evaluate: $1 (exactly the micro-allowance) off the allowlist is allowed (unchanged)', ev(1).decision === 'allow', ev(1).reasons.join('; '));
  check('evaluate: $1.01 off the allowlist is a deny (unchanged)', ev(1.01).decision === 'deny', ev(1.01).reasons.join('; '));
  check('evaluate: $0 off the allowlist is parked for the owner', ev(0).decision === 'needs_approval' && PARK_RE.test(ev(0).reasons.join('; ')), ev(0).reasons.join('; '));
  check('evaluate: unpriced off the allowlist is a deny', ev(0.3, { unpriced: true }).decision === 'deny', ev(0.3, { unpriced: true }).reasons.join('; '));
  const unpricedNoList = P.evaluate({ valueUsd: 0.3, recipient: SINK, unpriced: true });
  check('evaluate: unpriced to the sink needs a human (the micro-allowance never covers unpriced value)', unpricedNoList.decision === 'needs_approval' && /could not be priced/.test(unpricedNoList.reasons.join('; ')), unpricedNoList.reasons.join('; '));
  check('evaluate: $0 to the sink is allowed (moves no priced value, unchanged)', P.evaluate({ valueUsd: 0, recipient: SINK }).decision === 'allow');
  check('evaluate: $0.004 with micro $1 and approval required: allowed without a human (unchanged)', P.evaluate({ valueUsd: 0.004, recipient: SINK }).decision === 'allow');
  check('evaluate: $1.004 with approval required needs a human (unrounded, not $1.00)', P.evaluate({ valueUsd: 1.004, recipient: SINK }).decision === 'needs_approval', P.evaluate({ valueUsd: 1.004, recipient: SINK }).reasons.join('; '));
  const recorded = spends();
  check('ledger: the sub-cent micro-payments are recorded at their unrounded value', recorded.length === 3 && recorded.every((e) => e.valueUsd > 0) && recorded.some((e) => Math.abs(e.valueUsd - 0.0049) < 1e-12), JSON.stringify(recorded.map((e) => [e.valueUsd, e.amountRaw, e.token])));
  check('ledger: the 1 wei send records amountRaw 1 and token native', recorded.some((e) => e.token === 'native' && e.amountRaw === '1'), JSON.stringify(recorded.map((e) => [e.amountRaw, e.token])));
}

if (MODE === 'daily') {
  // no allowlist, micro $1, daily $0.02: four 0.0049 USDC sends fit ($0.0196), the fifth would make $0.0245
  for (let i = 1; i <= 4; i++) {
    const x = await send({ to: USDC, data: transferData(VENDOR, 4900n) });
    check(`tiny send ${i} of 0.0049 USDC fits the $0.02 daily limit and is sent`, x.r.status === 'sent' && x.broadcast === 1, why(x.r));
  }
  const rep = P.report();
  check('daily total counts the tiny sends unrounded ($0.0196)', Math.abs(rep.spentUsd - 0.0196) < 1e-9, String(rep.spentUsd));
  const fifth = await send({ to: USDC, data: transferData(VENDOR, 4900n) });
  check('the fifth tiny send would exceed the daily limit: not sent, a human decides', fifth.broadcast === 0 && fifth.r.status === 'pending_approval' && /above remaining daily budget/.test(why(fifth.r)), why(fifth.r));
  const ev = P.evaluate({ valueUsd: 0.0049, merchant: 'shop.example' });
  check('evaluate: the next 0.0049 needs a human (remaining $0.0004)', ev.decision === 'needs_approval' && ev.reasons.some((r) => /above remaining daily budget/.test(r)), ev.reasons.join('; '));
  // what is left is unrounded too: $0.0001 fits the $0.0004 that remains
  const fits = P.evaluate({ valueUsd: 0.0001, merchant: 'shop.example' });
  check('evaluate: $0.0001 still fits ($0.0197 of $0.02)', fits.decision === 'allow', fits.reasons.join('; '));
  const over = P.evaluate({ valueUsd: 0.00041, merchant: 'shop.example' });
  check('evaluate: $0.00041 does not ($0.02001 of $0.02)', over.decision === 'needs_approval', over.reasons.join('; '));
  check('ledger: entries carry the raw amount and token of each tiny send', spends().every((e) => e.amountRaw === '4900' && e.token === USDC), JSON.stringify(spends().map((e) => [e.amountRaw, e.token])));
}

if (failed) { console.log(`\n${failed} check(s) failed (mode ${MODE})`); process.exit(1); }
console.log(`\nall checks passed (mode ${MODE})`);
