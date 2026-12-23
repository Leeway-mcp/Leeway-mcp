// x402 "upto" under authorized-maximum reservations (docs/design/authorized-max-budget.md): the maximum is reserved in
// the ledger before the Permit2 authorization is signed, and stays held while the paid request is in flight. The merchant's
// reported settlement is charged only when the chain proves it (execute.js provenUptoSettlement: a direct settle call of
// the pinned proxy carrying this very authorization and amount, Settled logged, one matching USDC transfer from the
// payer); the rest of the maximum is then released to the daily budget and the budget session. Anything not proven
// (tampered calldata, another amount moved, a relayed call, a $0 report without a transaction, an unreadable chain)
// keeps the maximum charged, as before. Offline: an in-process merchant and facilitator, test/fixtures/chain-stub.mjs for
// RPC, plus the two transaction reads answered here from what the facilitator "mined".
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { encodeFunctionData, keccak256, toBytes, pad, toHex } from 'viem';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-reserve-upto-'));
const agentKey = generatePrivateKey();
const AGENT = privateKeyToAccount(agentKey).address;
Object.assign(process.env, {
  LEEWAY_CONFIG: 'none', HOME: dir, USERPROFILE: dir,
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'), LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_INTENTS: path.join(dir, 'intents.json'),
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_OWNER_PUBKEY: '', LEEWAY_UNKEYED_OWNER: process.env.LEEWAY_UNKEYED_OWNER ?? 'agent-can-approve',
  LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '1',
  LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', LEEWAY_REQUIRE_APPROVAL: 'true',
  LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: '', LEEWAY_COUNTERPARTY_LIMITS: '',
  LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_APPROVAL_WEBHOOK: '', LEEWAY_MPP: 'off',
  LEEWAY_AGENT_KEY: agentKey, LEEWAY_AGENT_KEY_FILE: path.join(dir, 'none.json'), LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base-sepolia,polygon-amoy', LEEWAY_ACCOUNT: 'eoa',
  STUB_ALLOWANCE: '0',
});
for (const k of ['LEEWAY_SESSION_MAX_HOURS', 'LEEWAY_SESSION_DAILY_CAP_USD', 'LEEWAY_GRANT_MAX_HOURS', 'LEEWAY_GRANT_MAX_USD', 'LEEWAY_SESSION_TEMPLATES', 'LEEWAY_SESSION_HTTP_LOOPBACK', 'STUB_TOKEN_VERSION', 'LEEWAY_X402_INDEX', 'LEEWAY_RESERVATION_TTL_SECONDS']) delete process.env[k];

await import('./fixtures/chain-stub.mjs'); // replaces globalThis.fetch: RPC answered locally, everything else blocked
// the facilitator's "mined" transactions: eth_getTransactionByHash / eth_getTransactionReceipt answered from here
const mined = new Map();
const stubFetch = globalThis.fetch;
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(typeof input === 'string' ? input : input.url ?? String(input));
  if (url.host.endsWith('-rpc.publicnode.com') && init.body) {
    const body = JSON.parse(init.body);
    const one = (b) => {
      if (b.method === 'eth_getTransactionByHash') return { jsonrpc: '2.0', id: b.id, result: mined.get(String(b.params[0]).toLowerCase())?.tx ?? null };
      if (b.method === 'eth_getTransactionReceipt') return { jsonrpc: '2.0', id: b.id, result: mined.get(String(b.params[0]).toLowerCase())?.receipt ?? null };
      return null;
    };
    const mine = Array.isArray(body) ? body.map(one) : one(body);
    if (Array.isArray(body) ? mine.every(Boolean) : mine) return new Response(JSON.stringify(mine), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  return stubFetch(input, init);
};
const F = await import('./fixtures/x402-schemes.mjs');
const { evaluate, report, verifyLedger, createSession, listSessions, reservationsView, reservationState } = await import('../src/policy.js');
const { payX402 } = await import('../src/execute.js');
const { buildExport } = await import('../src/ledgerexport.js');

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (cond) passed++; else failed++; };
const why = (r) => `${r.status ?? r.decision}: ${r.reason ?? (r.reasons || []).join('; ')}${r.settlement_note ? ` (${r.settlement_note})` : ''}`;
const near = (a, b) => Math.abs(a - b) < 1e-9;
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64');
const unb64 = (s) => JSON.parse(Buffer.from(s, 'base64').toString('utf8'));
const ledger = () => fs.readFileSync(process.env.LEEWAY_LEDGER_LOG, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
const spentBy = (who) => report().counterparties[who]?.spentUsd ?? 0;

const UPTO_PROXY = '0x4020A4f3b7b90ccA423B9fabCc0CE57C6C240002';
const ABI = [{ type: 'function', name: 'settle', stateMutability: 'nonpayable', outputs: [], inputs: [
  { name: 'permit', type: 'tuple', components: [{ name: 'permitted', type: 'tuple', components: [{ name: 'token', type: 'address' }, { name: 'amount', type: 'uint256' }] }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }] },
  { name: 'amount', type: 'uint256' }, { name: 'owner', type: 'address' },
  { name: 'witness', type: 'tuple', components: [{ name: 'to', type: 'address' }, { name: 'facilitator', type: 'address' }, { name: 'validAfter', type: 'uint256' }] },
  { name: 'signature', type: 'bytes' }] }];
const TRANSFER = keccak256(toBytes('Transfer(address,address,uint256)'));
const SETTLED = keccak256(toBytes('Settled()'));
const word = (a) => pad(a.toLowerCase(), { size: 32 });

/**
 * The merchant and its facilitator. `plan(c)` says how case `c` settles: { settle: atomic the merchant reports,
 * moved?: atomic the Transfer log shows (default: settle), tamper?: 'nonce' | 'relay' | 'fail', noTx?: true }.
 * While the paid request is in flight it records what the ledger holds (`during`).
 */
const plans = new Map(), during = [];
let txn = 0;
const merchantFetch = async (input, init = {}) => {
  const u = new URL(String(input));
  const c = decodeURIComponent(u.pathname.slice(1));
  const plan = plans.get(c);
  const hdr = init.headers?.['PAYMENT-SIGNATURE'];
  if (!hdr) return new Response('{}', { status: 402, headers: { 'PAYMENT-REQUIRED': b64(F.v2([F.upto(plan.max)])) } });
  during.push({ c, atRisk: reservationsView().atRiskUsd, open: reservationsView().open, spentHere: spentBy(u.host) });
  const p = unb64(hdr).payload;
  const a = p.permit2Authorization;
  const amount = BigInt(plan.settle);
  const args = [
    { permitted: { token: a.permitted.token, amount: BigInt(a.permitted.amount) }, nonce: BigInt(a.nonce) + (plan.tamper === 'nonce' ? 1n : 0n), deadline: BigInt(a.deadline) },
    amount, a.from, { to: a.witness.to, facilitator: a.witness.facilitator, validAfter: BigInt(a.witness.validAfter) }, p.signature,
  ];
  const hash = '0x' + (++txn).toString(16).padStart(64, '0');
  const moved = BigInt(plan.moved ?? plan.settle);
  const logs = [
    { address: UPTO_PROXY, topics: [SETTLED], data: '0x' },
    ...(moved > 0n ? [{ address: a.permitted.token, topics: [TRANSFER, word(a.from), word(a.witness.to)], data: pad(toHex(moved), { size: 32 }) }] : []),
  ].map((l, i) => ({ ...l, blockNumber: '0x10', blockHash: '0x' + '22'.repeat(32), transactionHash: hash, transactionIndex: '0x0', logIndex: toHex(i), removed: false }));
  if (!plan.ghost) mined.set(hash, {
    tx: { hash, from: '0x' + '44'.repeat(20), to: plan.tamper === 'relay' ? '0x' + '55'.repeat(20) : UPTO_PROXY, input: encodeFunctionData({ abi: ABI, functionName: 'settle', args }), nonce: '0x1', gas: '0x30000', gasPrice: '0x3b9aca00', value: '0x0', type: '0x0', v: '0x1b', r: '0x' + '01'.repeat(32), s: '0x' + '02'.repeat(32), blockHash: '0x' + '22'.repeat(32), blockNumber: '0x10', transactionIndex: '0x0', chainId: '0x13882' },
    receipt: { transactionHash: hash, transactionIndex: '0x0', blockHash: '0x' + '22'.repeat(32), blockNumber: '0x10', from: '0x' + '44'.repeat(20), to: UPTO_PROXY, cumulativeGasUsed: '0x10000', gasUsed: '0x10000', effectiveGasPrice: '0x3b9aca00', contractAddress: null, logs, logsBloom: '0x' + '00'.repeat(256), status: plan.tamper === 'fail' ? '0x0' : '0x1', type: '0x0' },
  });
  const resp = { success: true, transaction: plan.noTx ? '' : hash, network: 'eip155:80002', payer: AGENT, amount: String(plan.settle) };
  return new Response('{"data":"paid content"}', { status: 200, headers: { 'content-type': 'application/json', 'PAYMENT-RESPONSE': b64(resp) } });
};
const ctx = { evaluate, addressSecurity: async () => ({ cybercrime: '0', phishing_activities: '0', contract_address: '0' }) };
let n = 0;
const pay = (host, plan) => { const c = `case-${++n}`; plans.set(c, plan); return payX402(ctx, { url: `https://${host}/${c}`, fetchImpl: merchantFetch }); };

/* ================= proven settlement: settle at the actual amount, release the rest ================= */
let r = await pay('proven.example', { max: '500000', settle: '120000' });
check('upto, settlement proven on chain: paid, charged the settled $0.12, $0.38 of the $0.50 maximum released', r.status === 'paid' && r.charged_usd === 0.12 && r.settled_usd === 0.12 && r.reserved_usd === 0.5 && near(r.released_usd, 0.38) && r.settlement === 'proven_onchain', why(r));
check('while the paid request was in flight, the $0.50 maximum was held (at risk, counted against the merchant)', near(during.at(-1).atRisk, 0.5) && during.at(-1).open === 1 && near(during.at(-1).spentHere, 0.5), JSON.stringify(during.at(-1)));
check('after: $0.12 spent, nothing at risk', near(spentBy('proven.example'), 0.12) && reservationsView().atRiskUsd === 0);
const L = ledger();
const opened = L.find((e) => e.kind === 'reservation_opened');
const settled = L.at(-1);
check('ledger: reservation_opened (x402-upto, $0.50, tool x402, url key) then the spend that settles it finally at $0.12', opened?.protocol === 'x402-upto' && opened.usd === 0.5 && opened.tool === 'x402' && /^[0-9a-f]{16}$/.test(opened.urlKey) && settled.reservation === opened.reservation && settled.reservationFinal === true && settled.valueUsd === 0.12 && /settled \$0\.12 \(proven on chain\) 0x0+1$/.test(settled.memo), JSON.stringify(settled));
check('the reservation is closed as settled', reservationState(opened.reservation)?.closed?.reason === 'settled' && r.reservation === opened.reservation);

/* ================= not proven: the maximum stays charged ================= */
const unproven = async (label, host, plan, re) => {
  const before = spentBy(host);
  const x = await pay(host, plan);
  check(`${label}: paid, charged the $0.50 maximum, settlement unproven (${re})`, x.status === 'paid' && x.charged_usd === 0.5 && x.settlement === 'unproven' && re.test(x.settlement_note ?? '') && near(spentBy(host) - before, 0.5), why(x));
  check(`${label}: the reservation closed as settled at the maximum, nothing left at risk`, ledger().at(-1).valueUsd === 0.5 && ledger().at(-1).reservationFinal === true && reservationsView().atRiskUsd === 0);
  return x;
};
await unproven('calldata carries another Permit2 nonce', 'nonce.example', { max: '500000', settle: '120000', tamper: 'nonce' }, /does not carry this authorization/);
await unproven('the transfer log moved more than reported', 'moved.example', { max: '500000', settle: '50000', moved: '300000' }, /not the reported amount/);
await unproven('a relayed (not direct) settle call', 'relay.example', { max: '500000', settle: '120000', tamper: 'relay' }, /not a direct call/);
await unproven('a reverted settlement transaction', 'fail.example', { max: '500000', settle: '120000', tamper: 'fail' }, /did not succeed/);
const z = await unproven('a $0 settlement report (no transaction)', 'zero.example', { max: '500000', settle: '0', noTx: true }, /names no transaction/);
check('a $0 report stays information only (settled_reported_usd 0)', z.settled_reported_usd === 0);
await unproven('a settlement transaction the chain does not have', 'ghost.example', { max: '500000', settle: '120000', ghost: true }, /could not be read from the chain/);

/* ================= budget session: the maximum holds session room, the proven settlement gives it back ================= */
// amounts above the $1 micro-allowance: the session is what lets them through
const s = createSession({ merchants: ['sess.example'], budgetUsd: 3, perPaymentUsd: 2, hours: 1 });
const left = () => listSessions().find((x) => x.id === s.id).remainingUsd;
r = await pay('sess.example', { max: '1600000', settle: '400000' });
const inFlight = during.at(-1);
check('session: paid under the session, charged the settled $0.40', r.status === 'paid' && r.session === s.id && r.charged_usd === 0.4, why(r));
check('session: while in flight the $1.60 maximum was held in the ledger, and the session had $1.40 left', near(inFlight.atRisk, 1.6), JSON.stringify(inFlight));
check('session: $2.60 of the $3 session left after the settlement', near(left(), 2.6), left());
r = await pay('sess.example', { max: '2000000', settle: '2000000' });
check('session: a $2 maximum still fits (the released $1.20 came back)', r.status === 'paid' && r.session === s.id && near(left(), 0.6), why(r));

/* ================= ledger ================= */
check('the ledger verifies with reservations and settlements in it', verifyLedger().ok, JSON.stringify(verifyLedger()));
const rows = buildExport({}).rows;
check('the export lists every reservation (one per payment) and every settlement names its reservation', rows.filter((x) => x.kind === 'reservation_opened').length === ledger().filter((e) => e.kind === 'reservation_opened').length && rows.filter((x) => x.kind === 'spend').every((x) => /; settles R[0-9a-f]{16}$/.test(x.approved_by)), JSON.stringify(rows.filter((x) => x.kind === 'spend').map((x) => x.approved_by)));

console.log(`\n${passed} passed, ${failed} failed`);
fs.rmSync(dir, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
