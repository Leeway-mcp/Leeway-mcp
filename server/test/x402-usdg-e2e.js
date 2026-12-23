// x402 in USDG on Robinhood Chain (eip155:4663), end to end against the chain itself, through Leeway's own x402_pay code.
//
// Leeway pays the 402 a merchant on Robinhood Chain sent for its pre-trade check (test/fixtures/x402-usdg/merchant-402.json: Base USDC
// 5623 units listed first, USDG 8623 units second) to an in-process merchant. The merchant does what a facilitator does
// with the EIP-3009 transferWithAuthorization it receives, against Robinhood Chain's USDG contract:
//
//   default (offline, in run-tests.mjs)  the chain is test/fixtures/x402-usdg/robinhood-chain.json: what the USDG contract
//       answered on Robinhood Chain mainnet, recorded by `--record`. Every signature is recovered with the recorded
//       on-chain DOMAIN_SEPARATOR() and TRANSFER_WITH_AUTHORIZATION_TYPEHASH() (the EIP-712 digest is built here from
//       those two words, not from viem's domain hashing), and the recorded settlement is checked: a payment Leeway signed
//       in the recording run, executed by the chain in an eth_simulateV1 with the payer's balance set by a state override
//       (Transfer to the pay_to for the exact amount, AuthorizationUsed, the nonce spent), refused as InsufficientFunds()
//       without that balance and as InvalidSignature() with one changed unit.
//   --live    the same, against https://rpc.mainnet.chain.robinhood.com with read-only calls only (eth_call,
//       eth_simulateV1 and other reads: any other method fails the test before it is sent). Each payment the merchant
//       receives is executed by eth_simulateV1 on the current chain state (a fork of mainnet in the node, nothing
//       broadcast); the recorded constants must still be what the chain answers (a USDG upgrade shows here first).
//   --live --record   also rewrites robinhood-chain.json from this run.
//
// No anvil or hardhat is needed: eth_simulateV1 with a state override is the fork. The only key is generated here, never
// funded, and dropped when the process exits; nothing is broadcast. Also covered, offline in both modes: which option of
// the two the merchant offers is paid (the selection rule of x402_pay: the merchant's order among the chains this server
// signs on), the limits, the session and the approval applied to USDG amounts in USD, and the asset the ledger records.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { getAddress, keccak256, concat, encodeAbiParameters, decodeAbiParameters, recoverAddress, parseSignature, encodeFunctionData, parseAbi, toHex, pad, toFunctionSelector, toEventSelector } from 'viem';

const LIVE = process.argv.includes('--live');
const RECORD = process.argv.includes('--record');
if (RECORD && !LIVE) { console.error('--record needs --live'); process.exit(2); }

// isolation: every path this process can write is in its own scratch folder, whatever the caller's environment says
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-x402usdg-e2e-'));
for (const k of Object.keys(process.env)) if (k.startsWith('LEEWAY_')) delete process.env[k];
for (const k of ['STUB_TOKEN_VERSION', 'STUB_AUTH_USED', 'STUB_AUTH_REVERT']) delete process.env[k];
const scratch = (n) => { const p = path.join(dir, n); fs.mkdirSync(p, { recursive: true }); return p; };
Object.assign(process.env, { HOME: scratch('home'), USERPROFILE: scratch('home'), APPDATA: scratch('appdata'), LOCALAPPDATA: scratch('localappdata'), TEMP: scratch('tmp'), TMP: scratch('tmp'), TMPDIR: scratch('tmp') });
const agentKey = generatePrivateKey();
const AGENT = privateKeyToAccount(agentKey).address;
// limits in USD: the merchant's Base USDC price ($0.005623) is inside the micro-allowance, its USDG price ($0.008623) is not
Object.assign(process.env, {
  LEEWAY_CONFIG: 'none', LEEWAY_UNKEYED_OWNER: 'agent-can-approve', LEEWAY_MPP: 'off', LEEWAY_X402_INDEX: '', LEEWAY_POLICY_FILE: '',
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'), LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_INTENTS: path.join(dir, 'intents.json'),
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_OWNER_PUBKEY: '',
  LEEWAY_MICRO_ALLOWANCE_USD: '0.006', LEEWAY_PER_TX_LIMIT_USD: '0.05', LEEWAY_DAILY_LIMIT_USD: '1', LEEWAY_HARD_CAP_USD: '1',
  LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', LEEWAY_REQUIRE_APPROVAL: 'true',
  LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: '', LEEWAY_COUNTERPARTY_LIMITS: '', LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_APPROVAL_WEBHOOK: '',
  LEEWAY_AGENT_KEY: agentKey, LEEWAY_AGENT_KEY_FILE: path.join(dir, 'none.json'), LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base,robinhood', LEEWAY_ACCOUNT: 'eoa',
});

/* ---------- the chain ---------- */
const { RH_RPC, FIXTURE_FILE, SEL, loadRecording, recordedRpc } = await import('./usdg-e2e/recorded-chain.mjs');
const FX = loadRecording();
const RH_HOST = new URL(RH_RPC).host;
const USDG = getAddress('0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168');
// read-only methods: anything else never reaches the node
const READS = new Set(['eth_chainId', 'eth_blockNumber', 'eth_getCode', 'eth_call', 'eth_simulateV1', 'eth_getStorageAt', 'eth_getBalance']);
const realFetch = globalThis.fetch;
await import('./fixtures/chain-stub.mjs'); // replaces globalThis.fetch: publicnode RPCs answered locally, everything else blocked
const stubFetch = globalThis.fetch;
const rhLog = []; // every Robinhood Chain request: method (and the function for an eth_call)
const refusedMethods = [];
async function rhLive(body) {
  for (const b of [].concat(body)) if (!READS.has(b.method)) { refusedMethods.push(b.method); throw new Error(`x402-usdg-e2e: ${b.method} is not a read; refused before it was sent`); }
  const r = await realFetch(RH_RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(30_000) });
  return r.json();
}
const rhFixture = recordedRpc(FX, { onRefused: (m) => refusedMethods.push(m) });
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(typeof input === 'string' ? input : input.url ?? String(input));
  if (url.host !== RH_HOST) return stubFetch(input, init);
  const body = JSON.parse(init.body);
  for (const b of [].concat(body)) rhLog.push(b.method === 'eth_call' ? `eth_call ${SEL[String(b.params?.[0]?.data ?? b.params?.[0]?.input ?? '').slice(0, 10)] ?? '?'}` : b.method);
  const out = LIVE ? await rhLive(body) : Array.isArray(body) ? body.map(rhFixture) : rhFixture(body);
  return new Response(JSON.stringify(out), { status: 200, headers: { 'content-type': 'application/json' } });
};
// a JSON-RPC call to Robinhood Chain from the merchant (through the same fence)
let rpcId = 1;
const rh = async (method, params) => {
  const r = await (await globalThis.fetch(RH_RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: rpcId++, method, params }) })).json();
  return r;
};

const { evaluate, report, verifyLedger, createSession, listSessions } = await import('../src/policy.js');
const { payX402, quoteX402 } = await import('../src/execute.js');
const { execution } = await import('../src/wallet.js');
const { decide, getApprovalRecord } = await import('../src/approvals.js');

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const why = (r) => `${r.status ?? r.decision}: ${r.reason ?? (r.reasons || []).join('; ')}`;
const setChains = (...cs) => { execution.chains.length = 0; execution.chains.push(...cs); };
console.log(`mode: ${LIVE ? `live, read-only calls to ${RH_RPC}${RECORD ? ', recording' : ''}` : `offline, the recording of ${FX.captured_at} (block ${FX.block})`}`);

/* ---------- EIP-3009 against the contract's own words ---------- */
const TOKEN_ABI = parseAbi([
  'function transferWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce,uint8 v,bytes32 r,bytes32 s)',
  'function balanceOf(address) view returns (uint256)',
  'function authorizationState(address,bytes32) view returns (bool)',
]);
const ERR = { InsufficientFunds: toFunctionSelector('InsufficientFunds()'), InvalidSignature: toFunctionSelector('InvalidSignature()') };
const EV = { Transfer: toEventSelector('Transfer(address,address,uint256)'), AuthorizationUsed: toEventSelector('AuthorizationUsed(address,bytes32)') };
const word = (n) => pad(toHex(BigInt(n)));
const topicAddr = (a) => pad(String(a).toLowerCase());
// the EIP-712 digest from the two words the contract returns (DOMAIN_SEPARATOR, the typehash), not from a domain object
function digestOf(auth, separator, typehash) {
  const structHash = keccak256(encodeAbiParameters(
    [{ type: 'bytes32' }, { type: 'address' }, { type: 'address' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'bytes32' }],
    [typehash, auth.from, auth.to, BigInt(auth.value), BigInt(auth.validAfter), BigInt(auth.validBefore), auth.nonce],
  ));
  return keccak256(concat(['0x1901', separator, structHash]));
}
const recoverPayer = async (auth, signature, separator, typehash) => recoverAddress({ hash: digestOf(auth, separator, typehash), signature });
function calldataOf(auth, signature, value = auth.value) {
  const { v, r, s } = parseSignature(signature);
  return encodeFunctionData({ abi: TOKEN_ABI, functionName: 'transferWithAuthorization', args: [auth.from, auth.to, BigInt(value), BigInt(auth.validAfter), BigInt(auth.validBefore), auth.nonce, Number(v), r, s] });
}
const RELAYER = '0x000000000000000000000000000000000000dEaD'; // who submits it in the simulation (a facilitator would)
const FUNDED = 100_000n; // $0.10 of USDG, as the owner funds the throwaway wallet for the first live payment
// what the chain does with this authorization: unfunded (eth_call), one unit more (eth_call), funded (eth_simulateV1)
async function settleOnChain(auth, signature) {
  const data = calldataOf(auth, signature);
  const tampered = calldataOf(auth, signature, BigInt(auth.value) + 1n);
  const slot = keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [auth.from, BigInt(FX.balances_slot)]));
  const override = { [USDG]: { stateDiff: { [slot]: word(FUNDED) } } };
  const errData = (r) => r.error?.data ?? null;
  const unfunded = errData(await rh('eth_call', [{ from: RELAYER, to: USDG, data }, 'latest']));
  const tamperedFunded = errData(await rh('eth_call', [{ from: RELAYER, to: USDG, data: tampered }, 'latest', override]));
  const bal = (who) => ({ to: USDG, data: encodeFunctionData({ abi: TOKEN_ABI, functionName: 'balanceOf', args: [who] }) });
  const sim = await rh('eth_simulateV1', [{ blockStateCalls: [{ stateOverrides: override, calls: [
    bal(auth.from), bal(auth.to), { from: RELAYER, to: USDG, data }, bal(auth.from), bal(auth.to),
    { to: USDG, data: encodeFunctionData({ abi: TOKEN_ABI, functionName: 'authorizationState', args: [auth.from, auth.nonce] }) },
  ] }], validation: false }, 'latest']);
  const calls = sim.result?.[0]?.calls ?? [];
  const n = (i) => (calls[i]?.returnData && calls[i].returnData !== '0x' ? BigInt(calls[i].returnData).toString() : null);
  return {
    calldata: data, unfunded_error: unfunded, tampered_calldata: tampered, tampered_funded_error: tamperedFunded,
    simulation: sim.error ? { error: sim.error } : {
      block: sim.result?.[0]?.number ?? null, funded: FUNDED.toString(),
      payer_before: n(0), pay_to_before: n(1), payer_after: n(3), pay_to_after: n(4), authorization_used: n(5) === '1',
      transfer: { status: calls[2]?.status ?? null, logs: (calls[2]?.logs ?? []).map((l) => ({ address: l.address, topics: l.topics, data: l.data })) },
    },
  };
}
// what a settlement must show: Transfer(payer -> pay_to, value) and AuthorizationUsed(payer, nonce) from USDG, the
// balances moved by exactly the value, the nonce spent; without the balance InsufficientFunds(); a changed value
// InvalidSignature() (so the signature, not the balance, is what the funded run passed)
function settlementProblems(auth, s) {
  const out = [];
  const logs = s.simulation?.transfer?.logs ?? [];
  const tr = logs.find((l) => l.topics?.[0] === EV.Transfer);
  const au = logs.find((l) => l.topics?.[0] === EV.AuthorizationUsed);
  if (s.simulation?.error) out.push(`eth_simulateV1: ${JSON.stringify(s.simulation.error).slice(0, 200)}`);
  if (s.simulation?.transfer?.status !== '0x1') out.push(`transfer status ${s.simulation?.transfer?.status}`);
  if (!tr || tr.address.toLowerCase() !== USDG.toLowerCase() || tr.topics[1] !== topicAddr(auth.from) || tr.topics[2] !== topicAddr(auth.to) || BigInt(tr.data) !== BigInt(auth.value)) out.push('no Transfer(payer, pay_to, value) from USDG');
  if (!au || au.topics[1] !== topicAddr(auth.from) || au.topics[2] !== auth.nonce.toLowerCase()) out.push('no AuthorizationUsed(payer, nonce)');
  if (s.simulation?.payer_before !== s.simulation?.funded || BigInt(s.simulation?.payer_after ?? -1) !== FUNDED - BigInt(auth.value)) out.push(`payer balance ${s.simulation?.payer_before} -> ${s.simulation?.payer_after}`);
  if (BigInt(s.simulation?.pay_to_after ?? 0) - BigInt(s.simulation?.pay_to_before ?? 0) !== BigInt(auth.value)) out.push('pay_to balance did not grow by the value');
  if (!s.simulation?.authorization_used) out.push('authorizationState(payer, nonce) not set');
  if (s.unfunded_error !== ERR.InsufficientFunds) out.push(`unfunded: ${s.unfunded_error} (want InsufficientFunds ${ERR.InsufficientFunds})`);
  if (s.tampered_funded_error !== ERR.InvalidSignature) out.push(`one unit more: ${s.tampered_funded_error} (want InvalidSignature ${ERR.InvalidSignature})`);
  return out;
}

/* ---------- 1. the chain's own words (live: still what was recorded) ---------- */
const read = async (f) => {
  const r = await rh('eth_call', [{ to: USDG, data: Object.keys(SEL).find((k) => SEL[k] === f) }, 'latest']);
  return r.error ? { error: { code: r.error.code, message: r.error.message, ...(r.error.data && { data: r.error.data }) } } : { result: r.result };
};
const chainId = (await rh('eth_chainId', [])).result;
const reads = {};
for (const f of Object.values(SEL)) reads[f] = await read(f);
const SEPARATOR = reads['DOMAIN_SEPARATOR()'].result;
const TYPEHASH = reads['TRANSFER_WITH_AUTHORIZATION_TYPEHASH()'].result;
check('Robinhood Chain answers chain id 4663', chainId === '0x1237', chainId);
check('USDG reports name "Global Dollar", symbol "USDG", 6 decimals', reads['name()'].result && decodeAbiParameters([{ type: 'string' }], reads['name()'].result)[0] === 'Global Dollar' && decodeAbiParameters([{ type: 'string' }], reads['symbol()'].result)[0] === 'USDG' && Number(reads['decimals()'].result) === 6);
check('USDG has no version() and no eip712Domain() (both revert): the domain is checked through DOMAIN_SEPARATOR()', Boolean(reads['version()'].error && reads['eip712Domain()'].error));
check('TRANSFER_WITH_AUTHORIZATION_TYPEHASH() is the EIP-3009 typehash', TYPEHASH === keccak256(toHex('TransferWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)')), TYPEHASH);
if (LIVE) {
  const impl = (await rh('eth_getStorageAt', [USDG, '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc', 'latest'])).result;
  const implAddr = impl ? getAddress('0x' + impl.slice(-40)) : null;
  check('live: DOMAIN_SEPARATOR() and the typehash are still the recorded ones', SEPARATOR === FX.reads['DOMAIN_SEPARATOR()'].result && TYPEHASH === FX.reads['TRANSFER_WITH_AUTHORIZATION_TYPEHASH()'].result, SEPARATOR);
  check('live: the EIP-1967 implementation is still the recorded one (a USDG upgrade shows here)', implAddr === FX.implementation || RECORD, `${implAddr} (recorded ${FX.implementation})`);
  FX.implementation = implAddr;
}

/* ---------- 2. the recorded settlement (both modes) ---------- */
if (!RECORD) {
  const recAuth = FX.settlement.payment.payload.authorization;
  const recSig = FX.settlement.payment.payload.signature;
  check(`recorded run: the authorization Leeway signed recovers to its payer ${FX.settlement.payer} with the on-chain DOMAIN_SEPARATOR and typehash`, (await recoverPayer(recAuth, recSig, FX.reads['DOMAIN_SEPARATOR()'].result, FX.reads['TRANSFER_WITH_AUTHORIZATION_TYPEHASH()'].result)) === FX.settlement.payer && recAuth.from === FX.settlement.payer);
  check('recorded run: it paid the merchant\'s USDG option in x402 v2 (8623 units to the merchant\'s pay_to on eip155:4663)', FX.settlement.payment.x402Version === 2 && FX.settlement.payment.accepted.network === 'eip155:4663' && recAuth.value === '8623' && recAuth.to === '0x3c7022c492bAD845106430dB43D1A3fBFB88f3eB' && FX.settlement.payment.accepted.asset === USDG);
  check('recorded run: the calldata given to the chain is the one built from that authorization', calldataOf(recAuth, recSig) === FX.settlement.chain.calldata && calldataOf(recAuth, recSig, BigInt(recAuth.value) + 1n) === FX.settlement.chain.tampered_calldata);
  const p = settlementProblems(recAuth, FX.settlement.chain);
  check(`recorded run: the chain executed it (block ${FX.settlement.chain.simulation.block}): Transfer to the pay_to for 8623, AuthorizationUsed, $0.10 -> $0.091377; InsufficientFunds() unfunded, InvalidSignature() for 8624`, p.length === 0, p.join('; '));
}

/* ---------- the merchant: its recorded 402, settled against the chain ---------- */
const MERCHANT = JSON.parse(fs.readFileSync(fileURLToPath(new URL('./fixtures/x402-usdg/merchant-402.json', import.meta.url)), 'utf8'));
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64');
const unb64 = (s) => JSON.parse(Buffer.from(s, 'base64').toString('utf8'));
const received = [];
// ?amount=<atomic, every option>&only=<network>&timeout=<maxTimeoutSeconds, every option>
function offer(q) {
  const req = structuredClone(MERCHANT.payment_required);
  req.accepts = req.accepts.map((o) => ({ ...o, ...(q.get('amount') && { amount: q.get('amount') }), ...(q.get('timeout') && { maxTimeoutSeconds: Number(q.get('timeout')) }) })).filter((o) => !q.get('only') || o.network === q.get('only'));
  return req;
}
let settleUsdg = null; // set for the one payment that is executed on chain
const merchantFetch = async (input, init = {}) => {
  const u = new URL(String(input));
  const hdr = init.headers?.['PAYMENT-SIGNATURE'] || init.headers?.['X-PAYMENT'];
  // the 402 as the merchant sends it: the v2 PAYMENT-REQUIRED header (Base USDC, USDG) and the v1 body (Base USDC only)
  if (!hdr) return new Response(JSON.stringify(MERCHANT.body), { status: 402, headers: { 'content-type': 'application/json', 'PAYMENT-REQUIRED': b64(offer(u.searchParams)) } });
  const p = unb64(hdr);
  const row = { url: u.pathname + u.search, payment: p, network: p.accepted?.network ?? p.network, header: init.headers?.['PAYMENT-SIGNATURE'] ? 'PAYMENT-SIGNATURE' : 'X-PAYMENT', at: Math.floor(Date.now() / 1000) };
  if (row.network === 'eip155:4663') {
    row.recovered = await recoverPayer(p.payload.authorization, p.payload.signature, SEPARATOR, TYPEHASH);
    if (settleUsdg) { row.chain = await settleOnChain(p.payload.authorization, p.payload.signature); settleUsdg = null; }
  }
  received.push(row);
  // the merchant's rules for Robinhood Chain (2026-12-21): PAYMENT-SIGNATURE (x402 v2) only, the exact amount of the accepts
  // entry, validBefore at most 600 s ahead
  const a = p.payload.authorization;
  row.merchantRules = row.network !== 'eip155:4663' || (row.header === 'PAYMENT-SIGNATURE' && p.x402Version === 2 && a.value === p.accepted.amount && Number(a.validBefore) - row.at <= 600);
  const ok = row.network !== 'eip155:4663' || (row.recovered === getAddress(a.from) && row.merchantRules);
  const receipt = { success: ok, transaction: '0x' + 'cd'.repeat(32), network: row.network, payer: p.payload.authorization.from };
  return new Response('{"ok":true}', { status: ok ? 200 : 402, headers: { 'content-type': 'application/json', 'PAYMENT-RESPONSE': b64(receipt) } });
};
const ctx = { evaluate, addressSecurity: async () => ({ cybercrime: '0', phishing_activities: '0', contract_address: '0' }) };
const MERCHANT_HOST = 'merchant.example'; // the mock answers; chain-stub blocks every other host, so nothing leaves this machine
const url = (q = '') => `https://${MERCHANT_HOST}/v1/check?symbol=NVDA${q ? `&${q}` : ''}`;
const pay = (q, extra = {}) => payX402(ctx, { url: url(q), fetchImpl: merchantFetch, ...extra });
const quote = (q) => quoteX402(ctx, { url: url(q), fetchImpl: merchantFetch });
const last = () => received[received.length - 1];
const entries = () => fs.readFileSync(process.env.LEEWAY_LEDGER_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const lastSpend = () => entries().filter((e) => e.tool === 'x402').pop();

/* ---------- 3. which option is paid: the merchant's order among the chains this server signs on ---------- */
setChains('base', 'robinhood');
let q = await quote();
check('the merchant offers Base USDC first, USDG second; base and robinhood enabled: the quote settles Base USDC ($0.005623)', q.settles?.chain === 'base' && q.settles.amount_usd === 0.005623, JSON.stringify(q.settles));
setChains('robinhood', 'base');
q = await quote();
check('the order of LEEWAY_EXECUTION_CHAINS ranks nothing: still Base, the merchant\'s first', q.settles?.chain === 'base', JSON.stringify(q.settles));
let r = await pay();
check('pay: Base USDC, 5623 units, inside the $0.006 micro-allowance', r.status === 'paid' && r.network === 'base' && r.amount_usd === 0.005623 && r.approved_by === 'policy' && last().network === 'eip155:8453', why(r));
let e = lastSpend();
check('ledger: that spend records asset USDC on base, 5623 base units, $0.005623', e.asset === 'USDC' && e.chain === 'base' && e.amountRaw === '5623' && e.valueUsd === 0.005623, JSON.stringify({ asset: e.asset, chain: e.chain, amountRaw: e.amountRaw }));
setChains('robinhood');
q = await quote();
check('only robinhood enabled: the quote settles USDG on robinhood ($0.008623), Base still priced', q.settles?.chain === 'robinhood' && q.settles.amount_usd === 0.008623 && q.options.filter((o) => o.payable).length === 2, JSON.stringify(q.settles));

/* ---------- 4. the approval: $0.008623 in USDG is above the $0.006 micro-allowance ---------- */
r = await pay();
check('USDG $0.008623 is valued in USD: above the micro-allowance, the owner is asked; nothing signed', r.status === 'pending_approval' && received.length === 1, why(r));
const ap = getApprovalRecord(r.approval_id);
check('the owner is asked to pay "$0.008623 USDG" to merchant.example on robinhood', /^Pay \$0\.008623 USDG to merchant\.example/.test(ap?.summary ?? '') && ap?.details?.out?.[0]?.symbol === 'USDG', ap?.summary);
decide(r.approval_id, 'approve', 'test');
settleUsdg = LIVE; // offline: the recorded settlement (section 2) stands for the chain execution
r = await pay('', { approvalId: r.approval_id });
const usdgPaid = last();
check('approved: paid in USDG on robinhood, 8623 units, sent as eip155:4663', r.status === 'paid' && r.network === 'robinhood' && r.amount_usd === 0.008623 && usdgPaid.network === 'eip155:4663', why(r));
const auth = usdgPaid.payment.payload.authorization;
check(`the signature recovers to the agent with the ${LIVE ? 'live' : 'recorded'} on-chain DOMAIN_SEPARATOR and typehash (digest built from those words)`, usdgPaid.recovered === AGENT && auth.from === AGENT, `${usdgPaid.recovered} vs ${AGENT}`);
check('the merchant\'s rules: sent as PAYMENT-SIGNATURE (x402 v2, not X-PAYMENT), value exactly the accepts amount, validBefore at most 600 s ahead', usdgPaid.header === 'PAYMENT-SIGNATURE' && usdgPaid.payment.x402Version === 2 && usdgPaid.merchantRules === true, `${usdgPaid.header}, v${usdgPaid.payment.x402Version}`);
check('the authorization: the merchant\'s pay_to, exactly 8623, valid now and for at most the merchant\'s 80 s, a fresh nonce', auth.to === '0x3c7022c492bAD845106430dB43D1A3fBFB88f3eB' && auth.value === '8623' && Number(auth.validAfter) <= Date.now() / 1000 && Number(auth.validBefore) <= Date.now() / 1000 + 80 && /^0x[0-9a-f]{64}$/.test(auth.nonce), JSON.stringify(auth));
if (LIVE) {
  const p = settlementProblems(auth, usdgPaid.chain);
  check(`live: Robinhood Chain executes it in eth_simulateV1 (block ${usdgPaid.chain?.simulation?.block}): Transfer to the pay_to for 8623, AuthorizationUsed; InsufficientFunds() unfunded, InvalidSignature() for 8624`, p.length === 0, p.join('; '));
} else {
  check('offline: no chain execution of a new signature (that is --live); the recorded one above stands for it', usdgPaid.chain == null);
}
e = lastSpend();
check('ledger: the spend records tool x402, asset USDG on robinhood, the USDG token, 8623 base units, $0.008623, the pay_to', e.asset === 'USDG' && e.chain === 'robinhood' && e.token === USDG.toLowerCase() && e.amountRaw === '8623' && e.valueUsd === 0.008623 && e.payTo === '0x3c7022c492bad845106430db43d1a3fbfb88f3eb', JSON.stringify({ asset: e.asset, chain: e.chain, token: e.token, amountRaw: e.amountRaw, valueUsd: e.valueUsd }));

/* ---------- 5. a session with a tiny budget, as in the first live payment (docs/E2E-USDG.md) ---------- */
const s = createSession({ merchants: [MERCHANT_HOST], budgetUsd: 0.01, perPaymentUsd: 0.01, hours: 1, maxPayments: 1 });
const sess = () => listSessions().find((x) => x.id === s.id);
r = await pay();
check('session ($0.01 budget, 1 payment): the $0.008623 USDG payment is covered by the session, no approval', r.status === 'paid' && r.approved_by === `session:${s.id}` && r.network === 'robinhood' && sess().spentUsd === 0.008623, `${why(r)} · spent ${sess()?.spentUsd}`);
const before = received.length;
r = await pay();
check('session: a second payment parks (budget and payment count spent); nothing signed', r.status === 'pending_approval' && received.length === before, why(r));

/* ---------- 6. the other limits, in USD ---------- */
r = await pay('only=eip155:4663&amount=60000');
check('per-transaction limit: 60000 units of USDG ($0.06) is above the $0.05 limit: the owner is asked, nothing signed', r.status === 'pending_approval' && r.reasons.some((x) => /above per-transaction limit/.test(x)) && received.length === before, why(r));
r = await pay('only=eip155:4663&amount=2000000');
check('hard cap: 2000000 units of USDG ($2) is above the $1 hard cap: denied, nothing signed', r.status === 'blocked' && /policy denied/.test(r.reason) && received.length === before, why(r));
// the exact amount, never rounded: 5001 units ($0.005001, inside the micro-allowance) is signed as 5001; a merchant
// asking an hour's validity still gets at most 300 s (Leeway's cap, under the merchant's 600 s); the merchant's own 80 s is kept above
r = await pay('only=eip155:4663&amount=5001&timeout=3600');
check('exact amount: 5001 units of USDG are signed as value 5001 (no rounding through USD); validBefore at most 300 s ahead for a 3600 s maxTimeoutSeconds', r.status === 'paid' && last().payment.payload.authorization.value === '5001' && Number(last().payment.payload.authorization.validBefore) - last().at <= 300 && last().merchantRules === true, `${why(r)} · ${JSON.stringify(last().payment.payload.authorization)}`);
const spent = report().counterparties[MERCHANT_HOST]?.spentUsd;
check('spend report: merchant.example $0.02787 in USD across both assets (0.005623 USDC + 2 x 0.008623 + 0.005001 USDG)', Math.abs((spent ?? 0) - 0.02787) < 1e-9, String(spent));
check('ledger: four x402 spends, assets USDC, USDG, USDG, USDG; the hash chain verifies', entries().filter((x) => x.tool === 'x402' && x.valueUsd > 0).map((x) => x.asset).join(',') === 'USDC,USDG,USDG,USDG' && verifyLedger().ok === true);

/* ---------- 7. nothing but reads ---------- */
const calls = [...new Set(rhLog)];
check('Robinhood Chain saw reads only (Leeway: name, decimals, DOMAIN_SEPARATOR; the merchant: eth_call, eth_simulateV1); nothing refused, nothing broadcast', refusedMethods.length === 0 && rhLog.every((m) => READS.has(m.split(' ')[0])) && !rhLog.includes('eth_sendRawTransaction'), calls.join(', '));

if (RECORD && failed === 0) {
  const pick = ({ result, error }) => (error ? { error } : { result });
  const rec = {
    note: 'Robinhood Chain mainnet, read-only, for test/x402-usdg-e2e.js (offline mode). reads: what the USDG contract returned to eth_call; code: eth_getCode of the proxy; implementation: its EIP-1967 slot; balances_slot: the index of the balances mapping (found by state override). settlement: a payment Leeway signed in the recording run with a throwaway key (never funded, discarded; the authorization expired 80 s after it was made) for the merchant\'s USDG option (test/fixtures/x402-usdg/merchant-402.json), and what the chain did with it: eth_call unfunded, eth_call with one unit more, and eth_simulateV1 with the payer\'s balance set to 100000 (0.10 USDG) by a state override. Nothing was broadcast. Rewrite with: node test/x402-usdg-e2e.js --live --record',
    captured_at: new Date().toISOString().replace(/\.\d+Z$/, 'Z'), rpc: RH_RPC, block: Number(BigInt((await rh('eth_blockNumber', [])).result)), chain_id: chainId,
    usdg: USDG, implementation: FX.implementation, code: (await rh('eth_getCode', [USDG, 'latest'])).result, balances_slot: FX.balances_slot,
    reads: Object.fromEntries(Object.entries(reads).map(([k, v]) => [k, pick(v)])),
    settlement: { payer: AGENT, payment: usdgPaid.payment, chain: usdgPaid.chain },
  };
  rec.settlement.chain.simulation.block = rec.settlement.chain.simulation.block == null ? null : Number(BigInt(rec.settlement.chain.simulation.block));
  fs.writeFileSync(FIXTURE_FILE, JSON.stringify(rec, null, 2) + '\n');
  console.log(`recorded ${path.relative(process.cwd(), FIXTURE_FILE)}`);
}
console.log(failed ? `\n${failed} check(s) failed` : `\nall x402 USDG end-to-end checks passed (${LIVE ? 'live' : 'offline'})`);
process.exit(failed ? 1 : 0);
