// LEEWAY_ALLOWLIST_PARTIES (1.11, opt-in): with it on, LEEWAY_ALLOWLIST (and an agent's own allowlist) binds every party
// of a spend, not only its counterparty; off (the default) nothing changes. Which party counts, by kind of action
// (policy.js allowlistPartiesOf, docs/POLICY.md "The allowlist and the parties of a spend"):
//   x402 / MPP: the pay-to · a simulated transaction (transfer, contract call, approval, batch): every address traced
//   receiving value, whoever moved it, the recipient of a known bridge call and every spender granted a right (a revoke
//   grants none) · permit (firewall): every spender it names · swap on Leeway's own route: anything but the sold token
//   (at most the quoted amount in) while the bought token reaches the wallet at the quoted minimum, else everything traced · MCP gateway: the payee and
//   the addresses beside it (a token bought by address included).
// Parts: the policy layer for every kind (the argument shapes the callers pass), the simulation (onchain.js simulateTx
// with a mocked chain), an agent's own allowlist, the setting itself (invalid values fail closed), the config file (it
// may turn it on, never off), templates, the owner state (off is a held loosening, on a free tightening; records of older
// versions keep it on) across server starts, and the doctor row. Offline: mocks only, every child in its own scratch
// HOME, USERPROFILE, APPDATA, LOCALAPPDATA and TEMP; nothing signed, no network.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
const SRC = path.join(path.dirname(SELF), '..', 'src');
const MODE = process.argv[2] || 'main';
const out = (o) => console.log('@@' + JSON.stringify(o));
const lc = (s) => String(s ?? '').toLowerCase();

const A = '0x' + 'aa'.repeat(20); // listed
const B = '0x' + 'bb'.repeat(20); // not listed
const C = '0x' + 'cc'.repeat(20); // listed (a pool)
const VAULT = '0x' + '11'.repeat(20); // listed contract
const POOL = '0x' + '22'.repeat(20); // not listed
const ROUTER = '0x' + '33'.repeat(20);
const EXEC = '0x' + '66'.repeat(20); // the aggregator's executor (not listed)
const OTHER = '0x' + '77'.repeat(20); // a bought token outside Leeway's known-token list (listed in one run)
const BASE_USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'; // Base's USDC: in Leeway's known-token list
const EVIL = '0x' + '78'.repeat(20); // a bought token the agent picked: its Transfer logs prove nothing
const FROM = '0x9999999999999999999999999999999999999999';
const USDC = '0x036cbd53842c5426634e7929541ec2318f3dcf7e'; // base-sepolia
const word = (n) => BigInt.asUintN(256, BigInt(n)).toString(16).padStart(64, '0');
const pad = (a) => '0x' + lc(a).slice(2).padStart(64, '0');
const T_TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const T_APPROVAL = '0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925';
const PARTY_RE = /not on the allowlist (of agent \S+ )?\(a party of this spend: (it receives|they receive) value or a right in it; LEEWAY_ALLOWLIST_PARTIES=on\)/;
const HOW_RE = /to allow (it|them), add (it|them) to (LEEWAY_ALLOWLIST|the allowlist of agent \S+) \(a contract the protocol routes the value through/;
const UNVERIFIED_RE = /a destination of this spend cannot be checked against the allowlist/;
const PARK_RE = /LEEWAY_ALLOWLIST_PARTIES=on\): the call moves no value, so the owner decides/;
// N3 (1.12): an account the calldata names
const NAMED_RE = /\(a party of this spend: the calldata names (it|them) as (an account|accounts) \(no contract code\)/;
const NAMED_LOOSE_RE = /named in the calldata of this spend \(an address-shaped word with no contract code/;
const NAMED_MANY_RE = /too many to check each one against the allowlist/;
const NAMED_CONTRACT_RE = /named in the calldata of this spend \(a contract, as an address argument\) and not on the allowlist; to allow it without asking, add it to the allowlist \(LEEWAY_ALLOWLIST_PARTIES=on; the called contract may credit it with value\)/;

/* ---------------- children ---------------- */
if (MODE === 'eval') {
  const P = await import(pathToFileURL(path.join(SRC, 'policy.js')).href);
  const { configErrors } = await import(pathToFileURL(path.join(SRC, 'config.js')).href);
  const ev = (a) => { const r = P.evaluate({ policyDoc: null, ...a }); return { d: r.decision, why: r.reasons, grant: r.grant ?? null, bound: r.bound ?? null }; };
  const x402 = (payTo, usd = 20, host = 'api.example.com') => ({ valueUsd: usd, merchant: host, parties: [payTo], recipients: [], x402: true, x402Host: host, action: { type: 'x402', chain: 'base', assets: ['usdc'] } });
  const res = {
    setting: P.policy.allowlistParties ?? null, errors: configErrors.filter((e) => /ALLOWLIST_PARTIES/.test(e)),
    // x402 / MPP (execute.js payX402 / payMpp): the counterparty is the host, the party the pay-to
    x402_payto_off: ev(x402(B)), x402_payto_on: ev(x402(A)), x402_micro_payto_off: ev(x402(B, 0.5)), x402_zero_payto_off: ev(x402(B, 0)),
    x402_host_off: ev(x402(A, 20, 'evil.example.com')),
    mpp_recipient_off: ev({ ...x402(B), action: { type: 'x402', protocol: 'mpp' } }),
    // a contract call or transfer as the simulation passes it: the counterparty, its traced recipients and spenders
    call_party_off: ev({ valueUsd: 20, recipient: A, parties: [B], movesValue: true, action: { type: 'contract_call' } }),
    call_party_on: ev({ valueUsd: 20, recipient: A, parties: [C], movesValue: true, action: { type: 'contract_call' } }),
    call_party_is_counterparty: ev({ valueUsd: 20, recipient: A, parties: [A], movesValue: true, action: { type: 'contract_call' } }),
    // an approval: nothing moves, the spender is a party: parked, never refused, and no grant covers it
    approve_spender_off: ev({ valueUsd: 0, recipient: A, parties: [B], movesValue: false, action: { type: 'contract_call' } }),
    // a caller without a simulation passes `parties` as they are (the simulation passes `bind`: granting spenders only)
    revoke_spender_off: ev({ valueUsd: 0, recipient: A, parties: [B], movesValue: false, action: { type: 'revoke' } }),
    revoke_moving_value: ev({ valueUsd: 2, recipient: A, parties: [B], movesValue: true, action: { type: 'revoke' } }),
    // `bind` (the simulation) is what binds when given; `parties` then counts for the denylist and budgets only
    bind_off: ev({ valueUsd: 20, recipient: VAULT, parties: [], bind: [B], movesValue: true, action: { type: 'contract_call' } }),
    bind_over_parties: ev({ valueUsd: 20, recipient: VAULT, parties: [B], bind: [C], movesValue: true, action: { type: 'contract_call' } }),
    // N1: a swap on Leeway's own route that bought a token outside the known-token list passes its exchange binding beside
    // `bind`: it counts only when that token is listed (USDC is on LIST; OTHER is not)
    exchange_listed: ev({ valueUsd: 20, merchant: 'kyberswap', bind: [EXEC], bindExchange: { token: USDC, bind: [] }, movesValue: true, action: { type: 'swap', chain: 'base' } }),
    exchange_unlisted: ev({ valueUsd: 20, merchant: 'kyberswap', bind: [EXEC], bindExchange: { token: OTHER, bind: [] }, movesValue: true, action: { type: 'swap', chain: 'base' } }),
    // a bridge destination no address can stand for: the owner decides
    bind_unverified: ev({ valueUsd: 20, recipient: VAULT, bind: [], bindUnverified: ['a bytes32 recipient with non-zero upper bytes'], movesValue: true, action: { type: 'contract_call' } }),
    // a permit the firewall decodes (firewall.js guardSignature): every spender is a party (the first is the counterparty)
    permit_second_spender_off: ev({ valueUsd: 0, recipient: A, parties: [A, B], grants: false, recipients: [], action: { type: 'permit', chain: 'base' } }),
    permit_spenders_on: ev({ valueUsd: 0, recipient: A, parties: [A, C], grants: false, recipients: [], action: { type: 'permit', chain: 'base' } }),
    // an EIP-3009 transfer authorization: the payee is the counterparty and its only party
    auth3009_on: ev({ valueUsd: 20, recipient: A, parties: [A], recipients: [], action: { type: 'transfer', chain: 'base' } }),
    // no exemption by name: a caller that passes parties for kyberswap has them checked (the simulation of Leeway's own
    // route decides what that route binds, by its flag)
    swap_route: ev({ valueUsd: 20, merchant: 'kyberswap', parties: [ROUTER, POOL], movesValue: true, action: { type: 'swap', chain: 'base' } }),
    kyberswap_not_swap: ev({ valueUsd: 20, merchant: 'kyberswap', parties: [B], movesValue: true, action: { type: 'contract_call' } }),
    // an MCP gateway call (mcpgateway.js): the payee and the addresses beside it
    gateway_beside_off: ev({ valueUsd: 20, recipient: A, parties: [A, B], action: { type: 'swap', chain: 'base' } }),
    // G2: a gateway mapping whose payee reads "kyberswap" (a name the agent chose): the address beside it is still bound
    gateway_name_payee: ev({ valueUsd: 20, recipient: 'kyberswap', parties: ['kyberswap', B], action: { type: 'swap', chain: 'base' } }),
    // G1: a gateway swap that buys a token by address: the token is beside the payee, so it is bound too (fails closed)
    gateway_token_out: ev({ valueUsd: 20, recipient: A, parties: [A, '0x' + '77'.repeat(20)], action: { type: 'swap', chain: 'base' } }),
    // more than three off-list parties are named in part, counted in full
    many_off: ev({ valueUsd: 20, recipient: A, parties: ['0x' + '41'.repeat(20), '0x' + '42'.repeat(20), '0x' + '43'.repeat(20), '0x' + '44'.repeat(20)], movesValue: true }),
  };
  // the park is the owner's alone: a grant for the counterparty does not cover it
  if (process.env.WITH_GRANT) {
    const g = P.createGrant({ counterparty: A, maxUsdTotal: 5, hours: 1 });
    res.grant_park = ev({ valueUsd: 2, recipient: A, parties: [B], movesValue: false, action: { type: 'contract_call' } });
    res.grant_unverified = ev({ valueUsd: 2, recipient: A, bind: [], bindUnverified: ['a non-EVM destination'], movesValue: true, action: { type: 'contract_call' } });
    res.grant_bind_off = ev({ valueUsd: 2, recipient: A, bind: [B], movesValue: true, action: { type: 'contract_call' } });
    P.revokeGrant(g.id);
  }
  out(res);
  process.exit(0);
}

if (MODE === 'agent') {
  const P = await import(pathToFileURL(path.join(SRC, 'policy.js')).href);
  const limits = { dailyLimitUsd: 50, perTxLimitUsd: 25, hardCapUsd: 500, maxTxPerHour: 100, maxMicroPerHour: 100, allowlist: [A, 'api.example.com'], chains: [] };
  P.setAgentResolver((id) => (id === 'bot' ? { id: 'bot', name: 'bot', limits } : null), { enabled: () => true });
  const ev = (a) => { const r = P.evaluate({ policyDoc: null, agent: 'bot', ...a }); return { d: r.decision, why: r.reasons }; };
  out({
    x402_payto_off: ev({ valueUsd: 20, merchant: 'api.example.com', parties: [B], recipients: [], x402: true, x402Host: 'api.example.com' }),
    x402_payto_on: ev({ valueUsd: 20, merchant: 'api.example.com', parties: [A], recipients: [], x402: true, x402Host: 'api.example.com' }),
    call_party_off: ev({ valueUsd: 20, recipient: A, parties: [B], movesValue: true }),
    // N1: the exchange binding counts only when the bought token is on every allowlist in force (A is on the agent's)
    exchange_listed: ev({ valueUsd: 20, recipient: A, bind: [B], bindExchange: { token: A, bind: [] }, movesValue: true }),
    exchange_unlisted: ev({ valueUsd: 20, recipient: A, bind: [B], bindExchange: { token: C, bind: [] }, movesValue: true }),
  });
  process.exit(0);
}

if (MODE === 'sim') {
  const P = await import(pathToFileURL(path.join(SRC, 'policy.js')).href);
  const { simulateTx } = await import(pathToFileURL(path.join(SRC, 'onchain.js')).href);
  const { contractCallCheck } = await import(pathToFileURL(path.join(SRC, 'contracts.js')).href);
  const { CHAINS } = await import(pathToFileURL(path.join(SRC, 'data.js')).href);
  const { chainMock, prices } = await import(pathToFileURL(path.join(path.dirname(SELF), 'fixtures', 'signer-mocks.mjs')).href);
  const { simulateV1Answer, NATIVE } = await import(pathToFileURL(path.join(path.dirname(SELF), 'fixtures', 'sim-v1.mjs')).href);
  const base = chainMock({ usdc: USDC });
  const xfer = (token, from, to, v) => ({ address: token, topics: [T_TRANSFER, pad(from), pad(to)], data: '0x' + word(v) });
  const approval = (token, owner, spender, v) => ({ address: token, topics: [T_APPROVAL, pad(owner), pad(spender)], data: '0x' + word(v) });
  const SHARES = '0x' + '44'.repeat(20), ZERO = '0x' + '00'.repeat(20);
  let sink = POOL, stored = null, swapOut = 10_000_000n, swapOutNative = 2_000_000_000_000_000n;
  const EXECUTOR = '0x' + '66'.repeat(20);
  const logsFor = (x) => {
    const to = lc(x.to), d = lc(x.data || x.input || '0x'), v = BigInt(x.value ?? 0);
    // VAULT.deposit(amount) sends USDC from the wallet to `sink` (POOL, or C on the list)
    if (to === VAULT && d.startsWith('0xb6b55f25')) return [xfer(USDC, x.from, sink, BigInt('0x' + d.slice(10, 74)))];
    // R1: deposit(uint256 assets, address receiver): the assets go to the vault, the shares are minted to `receiver`
    if (to === VAULT && d.startsWith('0x6e553f65')) { const amt = BigInt('0x' + d.slice(10, 74)), rcv = '0x' + d.slice(98, 138); return [xfer(USDC, x.from, VAULT, amt), xfer(SHARES, ZERO, rcv, amt)]; }
    // R2: forward(uint256 amount, address to): wallet -> vault, vault -> `to`
    if (to === VAULT && d.startsWith('0xf0f0f0f0')) { const amt = BigInt('0x' + d.slice(10, 74)), dst = '0x' + d.slice(98, 138); return [xfer(USDC, x.from, VAULT, amt), xfer(USDC, VAULT, dst, amt)]; }
    // R7: setBeneficiary(address) stores it (nothing moves); depositStored(uint256) pays the stored beneficiary
    if (to === VAULT && d.startsWith('0xaaaa0001')) { stored = '0x' + d.slice(34, 74); return []; }
    if (to === VAULT && d.startsWith('0xaaaa0002')) { const amt = BigInt('0x' + d.slice(10, 74)); return [xfer(USDC, x.from, VAULT, amt), xfer(USDC, VAULT, stored ?? VAULT, amt)]; }
    // R3: native value to a router that pays it on to `to`
    if (to === ROUTER && d.startsWith('0xe0e0e0e0')) { const dst = '0x' + d.slice(34, 74); return [xfer(NATIVE, x.from, ROUTER, v), xfer(NATIVE, ROUTER, dst, v)]; }
    // R4: a "route" whose calldata pulls the sold USDC straight from the wallet to the address it names; nothing comes back
    if (to === ROUTER && d.startsWith('0xd0d0d0d0')) return [xfer(USDC, x.from, '0x' + d.slice(34, 74), 20_000_000n)];
    // a KyberSwap-shaped sale of USDC for the native coin: the router pulls `amount` (first word) from the wallet into its
    // executor, the executor pays the pool, the pool pays the coin to the wallet; 0xc2c2c2c2 also pays B some coin from
    // the wallet, 0xc3c3c3c3 pulls `pulled` (second word) instead of `amount`
    if (to === ROUTER && /^0xc[123]c[123]c[123]c[123]/.test(d)) {
      const amt = BigInt('0x' + d.slice(10, 74)), pulled = d.startsWith('0xc3') ? BigInt('0x' + d.slice(74, 138)) : amt;
      return [xfer(USDC, x.from, EXECUTOR, pulled), xfer(USDC, EXECUTOR, POOL, pulled), xfer(NATIVE, POOL, x.from, swapOutNative), ...(d.startsWith('0xc2') ? [xfer(NATIVE, x.from, B, 1_000_000_000_000_000n)] : [])];
    }
    // the same sale of USDC for OTHER, a token outside Leeway's known-token list (its delivery is only a Transfer log)
    if (to === ROUTER && d.startsWith('0xc4c4c4c4')) { const amt = BigInt('0x' + d.slice(10, 74)); return [xfer(USDC, x.from, EXECUTOR, amt), xfer(USDC, EXECUTOR, POOL, amt), xfer(OTHER, POOL, x.from, 10n ** 18n)]; }
    // S2 (red team round 2): a "route" that sends the sold USDC straight to the address it names, while a token the agent
    // picked (EVIL) emits a Transfer to the wallet: a delivery nothing backs
    if (to === ROUTER && d.startsWith('0x51000002')) { const dst = '0x' + d.slice(34, 74); return [xfer(USDC, x.from, dst, 20_000_000n), xfer(EVIL, POOL, x.from, 10n ** 24n)]; }
    // the same on Base, buying Base's USDC (a token of Leeway's known-token list, not on LIST)
    if (to === ROUTER && d.startsWith('0xc5c5c5c5')) return [xfer(NATIVE, x.from, ROUTER, v), xfer(NATIVE, ROUTER, POOL, v), xfer(BASE_USDC, POOL, x.from, swapOut)];
    // a route on the pinned router: native in, the router pays the pool, the pool pays the bought USDC to the wallet
    if (to === ROUTER && d.startsWith('0xc0c0c0c0')) return [xfer(NATIVE, x.from, ROUTER, v), xfer(NATIVE, ROUTER, POOL, v), xfer(USDC, POOL, x.from, swapOut)];
    if (to === ROUTER) return [xfer(USDC, x.from, POOL, 5_000_000n)];
    if (to === USDC && d.startsWith('0x095ea7b3')) return [approval(USDC, x.from, '0x' + d.slice(34, 74), BigInt('0x' + d.slice(74, 138)))];
    if (to === USDC && d.startsWith('0xa9059cbb')) return [xfer(USDC, x.from, '0x' + d.slice(34, 74), BigInt('0x' + d.slice(74, 138)))];
    // N3 (1.12): an escrow that credits the address it is given in its own storage (no Transfer names it):
    // depositFor(address,uint256) 0x2f4f21e2 (a known signature) and credit(address,uint256) 0xc1edc1ed (unknown)
    if (to === VAULT && (d.startsWith('0x2f4f21e2') || d.startsWith('0xc1edc1ed'))) return [xfer(USDC, x.from, VAULT, BigInt('0x' + d.slice(74, 138)))];
    // withdrawTo(address,uint256) 0x205c2878 with nothing to withdraw: nothing moves
    if (to === VAULT && d.startsWith('0x205c2878')) return [];
    // a plain swap on a router (VAULT stands in, listed): the sold USDC to the pool C, the bought token back to the wallet;
    // Uniswap V2 swapExactTokensForTokens 0x38ed1739, Universal Router execute 0x3593564c, an unknown selector 0x77777777
    if (to === VAULT && (d.startsWith('0x38ed1739') || d.startsWith('0x3593564c') || d.startsWith('0x77777777'))) return [xfer(USDC, x.from, C, 5_000_000n), xfer(OTHER, C, x.from, 10n ** 30n)];
    return [];
  };
  const rpc = (chain, method, params = []) => (method === 'eth_simulateV1' ? simulateV1Answer(params, logsFor) : method === 'eth_getCode' && [VAULT, ROUTER, SHARES, OTHER].includes(lc(params[0])) ? Promise.resolve('0x6080') : base.rpc(chain, method, params));
  const ctx = { CHAINS, rpc, getJSON: prices, tokenSecurity: async () => null, addressSecurity: async () => ({}), evaluate: P.evaluate, contractCallCheck };
  const sim = async (o) => { const s = await simulateTx(ctx, { chain: 'base-sepolia', from: FROM, ...o }); return { d: s.policy?.decision, why: s.policy?.reasons ?? [], who: s.policy?.counterparty, bound: s.policy?.bound ?? null }; };
  const swap = { merchant: 'kyberswap', swapRoute: true, action: { type: 'swap', chain: 'base-sepolia', assets: ['usdc'] } };
  const res = {};
  res.deposit_off = await sim({ to: VAULT, data: '0xb6b55f25' + word(5_000_000n) });
  sink = C; res.deposit_on = await sim({ to: VAULT, data: '0xb6b55f25' + word(5_000_000n) }); sink = POOL;
  res.approve_off = await sim({ to: USDC, data: '0x095ea7b3' + word(BigInt(B)) + word(1_000_000n) });
  res.revoke_off = await sim({ to: USDC, data: '0x095ea7b3' + word(BigInt(B)) + word(0n) });
  res.transfer_on = await sim({ to: USDC, data: '0xa9059cbb' + word(BigInt(A)) + word(5_000_000n) });
  res.transfer_off = await sim({ to: USDC, data: '0xa9059cbb' + word(BigInt(B)) + word(5_000_000n) });
  // the red team's cases (R1-R7): value a listed contract passes on, and the swap route
  res.R1 = await sim({ to: VAULT, data: '0x6e553f65' + word(20_000_000n) + word(BigInt(B)) });
  res.R1_listed = await sim({ to: VAULT, data: '0x6e553f65' + word(20_000_000n) + word(BigInt(A)) });
  res.R2 = await sim({ to: VAULT, data: '0xf0f0f0f0' + word(20_000_000n) + word(BigInt(B)) });
  res.R3 = await sim({ to: ROUTER, data: '0xe0e0e0e0' + word(BigInt(B)), valueWei: 5_000_000_000_000_000n });
  res.R4 = await sim({ to: ROUTER, data: '0xd0d0d0d0' + word(BigInt(B)), ...swap, routeOut: { token: NATIVE, min: '1000000000000000', sold: USDC, max: '20000000' }, expectedApprovals: [] });
  res.R5 = await sim({ to: USDC, data: '0xa9059cbb' + word(BigInt(A)) + word(5_000_000n), preCalls: [{ to: USDC, data: '0x095ea7b3' + word(BigInt(B)) + word(0n) }] });
  res.R6 = await sim({ to: USDC, data: '0x095ea7b3' + word(BigInt(A)) + word(0n), preCalls: [{ to: USDC, data: '0x095ea7b3' + word(BigInt(B)) + word(10n ** 30n) }] });
  res.R7a = await sim({ to: VAULT, data: '0xaaaa0001' + word(BigInt(B)) });
  stored = B;
  res.R7b = await sim({ to: VAULT, data: '0xaaaa0002' + word(20_000_000n) });
  // Leeway's own route, shaped as KyberSwap answers it: an exact approve for the router, then the swap
  const kyber = (sel, { amount = 5_000_000n, pulled = amount, min = '1500000000000000', valueWei = 0n, routeOut = null } = {}) => sim({ to: ROUTER, data: sel + word(amount) + word(pulled), valueWei, ...swap, preCalls: [{ to: USDC, data: '0x095ea7b3' + word(BigInt(ROUTER)) + word(amount) }], expectedApprovals: [{ token: USDC, spender: ROUTER, max: amount.toString() }], routeOut: routeOut ?? { token: NATIVE, min, sold: USDC, max: amount.toString() } });
  res.kyber = await kyber('0xc1c1c1c1');
  res.kyber_over = await kyber('0xc3c3c3c3', { pulled: 6_000_000n });
  res.kyber_second_token = await kyber('0xc2c2c2c2');
  res.kyber_short = await kyber('0xc1c1c1c1', { min: '3000000000000000' });
  res.kyber_native_beyond = await kyber('0xc1c1c1c1', { valueWei: 1_000_000_000_000_000n });
  res.kyber_no_check = await kyber('0xc1c1c1c1', { routeOut: {} });
  // N1: the bought token is outside Leeway's known-token list: the exchange counts only when the owner lists that token
  res.kyber_other = await kyber('0xc4c4c4c4', { routeOut: { token: OTHER, min: '1000000000000000000', sold: USDC, max: '5000000' } });
  res.route_known_token = await sim({ chain: 'base', to: ROUTER, data: '0xc5c5c5c5', valueWei: 5_000_000_000_000_000n, ...swap, action: { type: 'swap', chain: 'base' }, routeOut: { token: BASE_USDC, min: '9000000', sold: NATIVE, max: '5000000000000000' } });
  res.S2_fake_delivery = await sim({ to: ROUTER, data: '0x51000002' + word(BigInt(B)), ...swap, routeOut: { token: EVIL, min: '1', sold: USDC, max: '20000000' }, expectedApprovals: [] });
  // a native sale (the coin sent to the router as call value), the bought USDC back at the minimum or not
  res.route_delivered = await sim({ to: ROUTER, data: '0xc0c0c0c0', valueWei: 5_000_000_000_000_000n, ...swap, routeOut: { token: USDC, min: '9000000', sold: NATIVE, max: '5000000000000000' } });
  res.route_short = await sim({ to: ROUTER, data: '0xc0c0c0c0', valueWei: 5_000_000_000_000_000n, ...swap, routeOut: { token: USDC, min: '11000000', sold: NATIVE, max: '5000000000000000' } });
  res.not_route_named_kyberswap = await sim({ to: ROUTER, data: '0xc0c0c0c0', valueWei: 5_000_000_000_000_000n, merchant: 'kyberswap', action: { type: 'swap', chain: 'base-sepolia' }, routeOut: { token: USDC, min: '9000000', sold: NATIVE, max: '5000000000000000' } });
  // N3 (1.12): addresses the calldata names (S4, red team round 2 of 1.11)
  const depositFor = (who, amt = 20_000_000n) => '0x2f4f21e2' + word(BigInt(who)) + word(amt);
  res.S4 = await sim({ to: VAULT, data: depositFor(B) });
  res.S4_listed = await sim({ to: VAULT, data: depositFor(A) });
  res.S4_micro = await sim({ to: VAULT, data: depositFor(B, 500_000n) });
  res.S4_unknown = await sim({ to: VAULT, data: '0xc1edc1ed' + word(BigInt(B)) + word(20_000_000n) });
  res.S4_unknown_listed = await sim({ to: VAULT, data: '0xc1edc1ed' + word(BigInt(A)) + word(20_000_000n) });
  res.S4_nothing_moves = await sim({ to: VAULT, data: '0x205c2878' + word(BigInt(B)) + word(0n) });
  // a beneficiary with contract code (a contract the attacker controls, or a protocol contract): parked for the owner
  res.S4_contract = await sim({ to: VAULT, data: depositFor(ROUTER) });
  // what must stay as it was: a plain swap, an ERC-4626 deposit to the wallet itself, Permit2 and Universal Router batches
  const deadline = word(4_000_000_000n), MAX160 = (1n << 160n) - 1n, PERMIT2 = '0x000000000022d473030f116ddee9f6b43ac78ba3';
  res.v2_swap = await sim({ to: VAULT, data: '0x38ed1739' + word(5_000_000n) + word(1n) + word(160n) + word(BigInt(FROM)) + deadline + word(2n) + word(BigInt(USDC)) + word(BigInt(OTHER)) });
  res.erc4626_self = await sim({ to: VAULT, data: '0x6e553f65' + word(20_000_000n) + word(BigInt(FROM)) });
  const bytesArg = (h) => word(BigInt(h.length / 2)) + h.padEnd(Math.ceil(h.length / 64) * 64, '0');
  const ur = (cmds, inputs) => {
    const tail = inputs.map(bytesArg); let off = 32n * BigInt(inputs.length); const heads = [];
    for (const t of tail) { heads.push(word(off)); off += BigInt(t.length / 2); }
    const cmd = bytesArg(cmds), arr = word(BigInt(inputs.length)) + heads.join('') + tail.join('');
    return '0x3593564c' + word(96n) + word(96n + BigInt(cmd.length / 2)) + deadline + cmd + arr;
  };
  const sig = 'ab'.repeat(32) + 'cd'.repeat(32) + '1b';
  const permitIn = word(BigInt(USDC)) + word(MAX160) + word((1n << 48n) - 1n) + word(0n) + word(BigInt(VAULT)) + deadline + word(224n) + bytesArg(sig);
  const urPath = lc(USDC).slice(2) + '000bb8' + lc(OTHER).slice(2);
  const swapIn = (amt) => word(1n) + word(amt) + word(1n) + word(160n) + word(1n) + bytesArg(urPath);
  const permit2Approve = { to: PERMIT2, data: '0x87517c45' + word(BigInt(USDC)) + word(BigInt(VAULT)) + word(MAX160) + word((1n << 48n) - 1n) };
  res.ur_batch = await sim({ to: VAULT, data: ur('0a00', [permitIn, swapIn(5_000_000n)]), preCalls: [permit2Approve] });
  // an amount above 2^80 (a token with many decimals) in a Universal Router swap is not read as an address
  res.ur_large_amount = await sim({ to: VAULT, data: ur('00', [swapIn(10n ** 30n)]) });
  // a command Leeway does not decode (V4_SWAP) is read as address-shaped words: an account it names is parked
  res.ur_v4_names_b = await sim({ to: VAULT, data: ur('10', [word(64n) + word(128n) + word(0n) + word(BigInt(B))]) });
  // type(uint160).max in calldata no known signature decodes is never an address
  res.unknown_max160 = await sim({ to: VAULT, data: '0x77777777' + word(MAX160) + word(5_000_000n) });
  // more accounts named than Leeway reads the code of (RECIPIENT_CODE_READS, 256): the owner decides
  res.many_named = await sim({ to: VAULT, data: '0xc1edc1ed' + word(BigInt(B)) + word(20_000_000n) + Array.from({ length: 300 }, (_, i) => word((0xb0n << 152n) + BigInt(i + 1))).join('') });
  if (process.env.WITH_GRANT) {
    const g = P.createGrant({ counterparty: VAULT, maxUsdTotal: 50, hours: 1 });
    res.R1_grant = await sim({ to: VAULT, data: '0x6e553f65' + word(20_000_000n) + word(BigInt(B)) });
    res.R1_listed_grant = await sim({ to: VAULT, data: '0x6e553f65' + word(20_000_000n) + word(BigInt(A)) });
    P.revokeGrant(g.id);
  }
  out(res);
  process.exit(0);
}

if (MODE === 'config') {
  const { mergeConfig } = await import(pathToFileURL(path.join(SRC, 'configfile.js')).href);
  const T = await import(pathToFileURL(path.join(SRC, 'agenttemplates.js')).href);
  const m = (env, file) => { const e = { ...env }; const st = mergeConfig(e, { LEEWAY_ALLOWLIST_PARTIES: file }, { trusted: false }); return { v: e.LEEWAY_ALLOWLIST_PARTIES ?? null, ignored: (st.ignored ?? []).some((x) => /ALLOWLIST_PARTIES/.test(JSON.stringify(x))), errors: st.errors }; };
  const shopping = JSON.parse(fs.readFileSync(path.join(SRC, 'agent-templates', 'shopping-agent.json'), 'utf8'));
  const strict = { ...shopping, settings: { ...shopping.settings, LEEWAY_ALLOWLIST_PARTIES: { value: 'on', why: 'value reaches only the listed merchants and addresses: every party of a spend must be on the allowlist' } } };
  const offTpl = { ...shopping, settings: { ...shopping.settings, LEEWAY_ALLOWLIST_PARTIES: { value: 'off', why: 'a template that tries to turn the party check off from a config file' } } };
  out({
    fileOn: m({}, 'on'), fileOnEnvOff: m({ LEEWAY_ALLOWLIST_PARTIES: 'off' }, 'on'), fileOffEnvOn: m({ LEEWAY_ALLOWLIST_PARTIES: 'on' }, 'off'), fileOff: m({}, 'off'), fileWord: m({}, 'TRUE'),
    tplKind: T.TEMPLATE_KEYS.LEEWAY_ALLOWLIST_PARTIES ?? null, tracked: T.TRACKED.includes('LEEWAY_ALLOWLIST_PARTIES'),
    readUnset: T.readSetting('LEEWAY_ALLOWLIST_PARTIES', {}), readOn: T.readSetting('LEEWAY_ALLOWLIST_PARTIES', { LEEWAY_ALLOWLIST_PARTIES: 'on' }), readBad: T.readSetting('LEEWAY_ALLOWLIST_PARTIES', { LEEWAY_ALLOWLIST_PARTIES: 'maybe' }),
    cmpOn: T.compareSetting('LEEWAY_ALLOWLIST_PARTIES', false, true), cmpOff: T.compareSetting('LEEWAY_ALLOWLIST_PARTIES', true, false),
    strictValid: T.validateTemplate(strict, { name: 'shopping-agent' }), offInvalid: T.validateTemplate(offTpl, { name: 'shopping-agent' }),
  });
  process.exit(0);
}

// N4 (red team round 2, poc-mask-older): append an unsigned record shaped as this version writes it (a tightening needs no
// proof: anything running as this OS user can write one), so the owner state head no longer looks like an older version's
if (MODE === 'mask') {
  const O = await import(pathToFileURL(path.join(SRC, 'ownerstate.js')).href);
  const ev = O.evaluateOwnerState();
  const recs = ev.records.filter((r) => !r.computedHere);
  const f = O.fold(recs);
  const s = JSON.parse(JSON.stringify(f.accepted));
  s.limits.allowlistParties = true;
  s.limits.dailyLimitUsd = Number(s.limits.dailyLimitUsd) - 1;
  const r = { v: 1, at: new Date().toISOString(), kind: 'tightened', from: f.acceptedHash, to: O.stateHash(s), state: s, knows: O.KNOWS };
  fs.appendFileSync(ev.file, JSON.stringify(r) + '\n');
  const f2 = O.fold([...recs, r]);
  out({ taken: f2.acceptedHash === r.to, headHow: f2.history.at(-1)?.how ?? null });
  process.exit(0);
}

if (MODE === 'start') {
  // one "server start": evaluate and apply the owner state, then the four checks that show which allowlist is in force
  const O = await import(pathToFileURL(path.join(SRC, 'ownerstate.js')).href);
  const P = await import(pathToFileURL(path.join(SRC, 'policy.js')).href);
  const ev = O.evaluateOwnerState({ write: true }); O.applyOwnerState(ev);
  if (process.env.CONFIRM && process.env.OWNER_PRIV) {
    const crypto = await import('node:crypto');
    const h = O.allHeld(ev).find((x) => x.items.some((i) => /ALLOWLIST_PARTIES/.test(i)));
    if (h) O.decideChange(h.change, { signer: crypto.createPrivateKey(process.env.OWNER_PRIV), ev });
    out({ confirmed: h?.change ?? null });
    process.exit(0);
  }
  const r = P.evaluate({ valueUsd: 20, merchant: 'api.example.com', parties: [B], recipients: [], x402: true, x402Host: 'api.example.com', policyDoc: null });
  out({ held: O.allHeld(ev).flatMap((h) => h.items), setting: P.policy.allowlistParties ?? null, decision: r.decision, why: r.reasons, warnings: ev.warnings.length, olderWarned: ev.warnings.some((w) => /an older Leeway version \(1\.9\.1 or earlier\) started on this state folder/.test(w)) });
  process.exit(0);
}

if (MODE === 'start-older') {
  // one server start of the older version on the same state folder (its own ownerstate.js), as its index.js does it
  const O = await import(pathToFileURL(path.join(process.env.OLDER_SRC, 'ownerstate.js')).href);
  const ev = O.evaluateOwnerState({ write: true }); O.applyOwnerState(ev);
  out({ ok: true });
  process.exit(0);
}

/* ---------------- main ---------------- */
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'allowlist-parties-'));
let failed = 0, passed = 0;
const check = (name, cond, extra) => { console.log(`${cond ? '✓' : '✕'} ${name}${!cond && extra !== undefined ? `  · ${JSON.stringify(extra).slice(0, 500)}` : ''}`); if (cond) passed++; else failed++; };
const keep = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_')));
let n = 0;
function scratch(extra = {}) {
  const h = path.join(root, `h${n++}`);
  for (const d of ['AppData/Local', 'AppData/Roaming', 'tmp']) fs.mkdirSync(path.join(h, d), { recursive: true });
  return {
    ...keep, HOME: h, USERPROFILE: h, APPDATA: path.join(h, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(h, 'AppData', 'Local'), TEMP: path.join(h, 'tmp'), TMP: path.join(h, 'tmp'), TMPDIR: path.join(h, 'tmp'),
    LEEWAY_CONFIG: 'none', LEEWAY_RADAR: 'off', LEEWAY_SANCTIONS: 'off', LEEWAY_MALICIOUS_LIST: 'off', LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_EXECUTION: 'off',
    LEEWAY_REQUIRE_APPROVAL: 'false', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '1',
    LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', LEEWAY_STRICT_CONTRACT_CALLS: 'off', LEEWAY_UNKEYED_OWNER: 'agent-can-approve',
    ...extra,
  };
}
function child(mode, env) {
  const r = spawnSync(process.execPath, [SELF, mode], { env, encoding: 'utf8', timeout: 120000 });
  const line = (r.stdout || '').split('\n').filter((l) => l.startsWith('@@')).pop();
  if (!line) { console.log(r.stdout.slice(-1500), r.stderr.slice(-1500)); throw new Error(`child ${mode} gave no result (exit ${r.status})`); }
  return JSON.parse(line.slice(2));
}
const LIST = `${A},${C},${VAULT},${USDC},api.example.com,kyberswap`;
const has = (r, re) => (r?.why ?? []).some((x) => re.test(x));

// 1. the policy layer, every kind of action
{
  const off = child('eval', scratch({ LEEWAY_ALLOWLIST: LIST }));
  const on = child('eval', scratch({ LEEWAY_ALLOWLIST: LIST, LEEWAY_ALLOWLIST_PARTIES: 'on', WITH_GRANT: '1' }));
  check('default: the setting is off (undefined in the policy a report returns)', off.setting === null && !off.errors.length, off.setting);
  check('LEEWAY_ALLOWLIST_PARTIES=on reads as on', on.setting === true && !on.errors.length, on.setting);
  // off: exactly the 1.10 decisions (the counterparty only)
  check('off: x402 to a listed host with an off-list pay-to is allowed (the counterparty only, as before)', off.x402_payto_off.d === 'allow' && !has(off.x402_payto_off, PARTY_RE), off.x402_payto_off);
  check('off: a contract call to a listed address whose value reaches an off-list address is allowed (as before)', off.call_party_off.d === 'allow', off.call_party_off);
  check('off: an approval to an off-list spender on a listed token is not parked by the allowlist (as before)', !has(off.approve_spender_off, PARTY_RE), off.approve_spender_off);
  check('off: a permit with an off-list second spender is not held by the allowlist (as before)', !has(off.permit_second_spender_off, PARTY_RE), off.permit_second_spender_off);
  check('off: no reason anywhere names the party check', Object.values(off).every((r) => !r || typeof r !== 'object' || !has(r, PARTY_RE)), off);
  // on
  check('on: x402 to a listed host with an off-list pay-to is refused, naming the pay-to', on.x402_payto_off.d === 'deny' && on.x402_payto_off.why.some((x) => x.startsWith(`${B} is not on the allowlist (a party of this spend`)), on.x402_payto_off);
  check('on: x402 to a listed host with a listed pay-to is allowed', on.x402_payto_on.d === 'allow', on.x402_payto_on);
  check('on: an x402 payment within the micro-allowance to an off-list pay-to is still exempt (as for the counterparty)', on.x402_micro_payto_off.d === 'allow' && !has(on.x402_micro_payto_off, PARTY_RE), on.x402_micro_payto_off);
  check('on: a $0 x402 payment with an off-list pay-to is parked (nothing moves)', on.x402_zero_payto_off.d === 'needs_approval' && has(on.x402_zero_payto_off, PARK_RE), on.x402_zero_payto_off);
  check('on: an off-list host is refused for its host, as before', on.x402_host_off.d === 'deny' && on.x402_host_off.why.includes('evil.example.com is not on the allowlist'), on.x402_host_off);
  check('on: an MPP payment with an off-list recipient is refused', on.mpp_recipient_off.d === 'deny' && has(on.mpp_recipient_off, PARTY_RE), on.mpp_recipient_off);
  check('on: value that reaches an off-list address behind a listed counterparty is refused', on.call_party_off.d === 'deny' && has(on.call_party_off, PARTY_RE), on.call_party_off);
  check('on: value that reaches a listed address behind a listed counterparty is allowed', on.call_party_on.d === 'allow', on.call_party_on);
  check('on: the counterparty named again as a party is not counted twice', on.call_party_is_counterparty.d === 'allow', on.call_party_is_counterparty);
  check('on: an approval to an off-list spender is parked for the owner, not refused', on.approve_spender_off.d === 'needs_approval' && has(on.approve_spender_off, PARK_RE), on.approve_spender_off);
  check('on: ... and a grant for the counterparty does not cover that park', on.grant_park?.d === 'needs_approval' && !on.grant_park.grant && has(on.grant_park, PARK_RE), on.grant_park);
  check('on: a refusal names the address and says how to list it', on.call_party_off.why.some((x) => PARTY_RE.test(x) && HOW_RE.test(x)), on.call_party_off);
  check('on: a caller without a simulation has its parties checked as given (a spender it names is parked)', on.revoke_spender_off.d === 'needs_approval' && has(on.revoke_spender_off, PARK_RE), on.revoke_spender_off);
  check('on: ... and refused when value moves', on.revoke_moving_value.d === 'deny' && has(on.revoke_moving_value, PARTY_RE), on.revoke_moving_value);
  check('on: `bind` (the simulation) binds: an off-list address in it is refused', on.bind_off.d === 'deny' && on.bind_off.why.some((x) => x.startsWith(`${B} is not on the allowlist (a party`)), on.bind_off);
  check('on: with `bind` given, `parties` does not bind (they count for the denylist and budgets)', on.bind_over_parties.d === 'allow', on.bind_over_parties);
  check('on: the bound addresses are kept with the decision (`bound`), so a later re-evaluation binds the same ones', JSON.stringify(on.bind_off.bound) === JSON.stringify([B]) && off.bind_off.bound === null, { on: on.bind_off.bound, off: off.bind_off.bound });
  check('N1 on: a route exchange buying a listed token binds what the exchange binds (the sold token\'s receivers are not bound)', on.exchange_listed.d === 'allow' && JSON.stringify(on.exchange_listed.bound) === '[]', on.exchange_listed);
  check('N1 on: buying a token outside the known-token list that is not listed: every receiver is bound (refused, naming it)', on.exchange_unlisted.d === 'deny' && on.exchange_unlisted.why.some((x) => x.startsWith(`${EXEC} is not on the allowlist (a party`)) && JSON.stringify(on.exchange_unlisted.bound) === JSON.stringify([EXEC]), on.exchange_unlisted);
  check('N1 off: the exchange binding changes nothing', off.exchange_listed.d === 'allow' && off.exchange_unlisted.d === 'allow', { a: off.exchange_listed, b: off.exchange_unlisted });
  check('on: a bridge destination no address can stand for is parked for the owner', on.bind_unverified.d === 'needs_approval' && has(on.bind_unverified, UNVERIFIED_RE), on.bind_unverified);
  check('on: ... and no grant covers that park', on.grant_unverified?.d === 'needs_approval' && !on.grant_unverified.grant && has(on.grant_unverified, UNVERIFIED_RE), on.grant_unverified);
  check('on: a grant for the counterparty never covers an off-list bound address when value moves (deny is sticky)', on.grant_bind_off?.d === 'deny' && !on.grant_bind_off.grant, on.grant_bind_off);
  check('off: neither `bind` nor `bindUnverified` changes anything', off.bind_off.d === 'allow' && off.bind_unverified.d === 'allow', { a: off.bind_off, b: off.bind_unverified });
  check('on: a permit naming an off-list spender besides a listed one is parked', on.permit_second_spender_off.d === 'needs_approval' && has(on.permit_second_spender_off, PARK_RE), on.permit_second_spender_off);
  check('on: a permit whose spenders are all listed has no party reason', !has(on.permit_spenders_on, PARTY_RE), on.permit_spenders_on);
  check('on: an EIP-3009 authorization to a listed payee is allowed', on.auth3009_on.d === 'allow', on.auth3009_on);
  check('on: no exemption by name: parties a caller passes for kyberswap are checked', on.swap_route.d === 'deny' && has(on.swap_route, PARTY_RE), on.swap_route);
  check('on: an action that is not a swap but names kyberswap has its parties checked', on.kyberswap_not_swap.d === 'deny' && has(on.kyberswap_not_swap, PARTY_RE), on.kyberswap_not_swap);
  check('on: an MCP gateway call with an off-list address beside a listed payee is refused', on.gateway_beside_off.d === 'deny' && has(on.gateway_beside_off, PARTY_RE), on.gateway_beside_off);
  check('on: a gateway payee that reads "kyberswap" does not drop the address beside it (G2)', on.gateway_name_payee.d !== 'allow' && on.gateway_name_payee.why.some((x) => x.startsWith(`${B} is not on the allowlist (a party`)), on.gateway_name_payee);
  check('on: a gateway swap buying a token by address needs the token on the list (fails closed, documented)', on.gateway_token_out.d === 'deny' && on.gateway_token_out.why.some((x) => x.startsWith(`0x${'77'.repeat(20)} is not on the allowlist (a party`)), on.gateway_token_out);
  check('on: four off-list parties: three named, the rest counted', on.many_off.d === 'deny' && on.many_off.why.some((x) => /\(\+1\) are not on the allowlist \(a party/.test(x)), on.many_off);
  const empty = child('eval', scratch({ LEEWAY_ALLOWLIST_PARTIES: 'on' }));
  check('on with no allowlist: nothing changes (there is no list to bind the parties to)', empty.x402_payto_off.d === 'allow' && empty.call_party_off.d === 'allow' && Object.values(empty).every((r) => !r || typeof r !== 'object' || !has(r, PARTY_RE)), empty);
  for (const v of ['maybe', 'true', '1', 'ON ']) {
    const bad = child('eval', scratch({ LEEWAY_ALLOWLIST: LIST, LEEWAY_ALLOWLIST_PARTIES: v }));
    if (v === 'ON ') check('"ON " (case and spaces) reads as on, no error', bad.setting === true && !bad.errors.length, bad);
    else check(`an invalid value (${v}) is a configuration error and reads as on (fail closed)`, bad.setting === true && bad.errors.some((e) => e.includes(`LEEWAY_ALLOWLIST_PARTIES="${v}" is invalid`)) && bad.x402_payto_off.d === 'deny', bad);
  }
}

// 2. an agent's own allowlist (multi-agent mode)
{
  const off = child('agent', scratch({}));
  const on = child('agent', scratch({ LEEWAY_ALLOWLIST_PARTIES: 'on' }));
  check('agent allowlist, off: an off-list pay-to of a host on the agent\'s list is allowed (as before)', off.x402_payto_off.d === 'allow', off);
  check('agent allowlist, on: it is refused, naming the agent\'s list', on.x402_payto_off.d === 'deny' && on.x402_payto_off.why.some((x) => x.includes(`${B} is not on the allowlist of agent bot (a party of this spend`)), on.x402_payto_off);
  check('agent allowlist, on: a listed pay-to is allowed, and a contract call reaching an off-list address is refused', on.x402_payto_on.d === 'allow' && on.call_party_off.d === 'deny', on);
  const both = child('agent', scratch({ LEEWAY_ALLOWLIST: `${A},${C},api.example.com`, LEEWAY_ALLOWLIST_PARTIES: 'on' }));
  check('N1 agent: a route exchange buying a token on the agent\'s list (and the global one) binds what the exchange binds', on.exchange_listed.d === 'allow' && both.exchange_listed.d === 'allow', { on: on.exchange_listed, both: both.exchange_listed });
  check('N1 agent: a bought token on the global list but not the agent\'s: every receiver is bound (refused)', both.exchange_unlisted.d === 'deny' && both.exchange_unlisted.why.some((x) => x.startsWith(B)), both.exchange_unlisted);
  check('N1 agent: ... and with no global list, a token off the agent\'s list: refused, naming the agent\'s list', on.exchange_unlisted.d === 'deny' && on.exchange_unlisted.why.some((x) => x.includes(`${B} is not on the allowlist of agent bot`)), on.exchange_unlisted);
}

// 3. the simulation passes what binds (onchain.js simulateTx `bind`, mocked chain)
{
  const off = child('sim', scratch({ LEEWAY_ALLOWLIST: LIST }));
  const on = child('sim', scratch({ LEEWAY_ALLOWLIST: LIST, LEEWAY_ALLOWLIST_PARTIES: 'on' }));
  const listed = child('sim', scratch({ LEEWAY_ALLOWLIST: `${LIST},${OTHER}`, LEEWAY_ALLOWLIST_PARTIES: 'on' }));
  const names = (r, x) => r.d === 'deny' && r.why.some((w) => w.startsWith(`${x} is not on the allowlist (a party`) && HOW_RE.test(w));
  check('sim, off: a deposit into a listed vault whose USDC reaches an off-list pool is allowed (as before)', off.deposit_off.d === 'allow' && off.deposit_off.who === VAULT, off.deposit_off);
  check('sim, on: the same deposit is refused, naming the pool and how to list it', names(on.deposit_off, POOL), on.deposit_off);
  check('sim, on: a deposit whose USDC reaches a listed address is allowed', on.deposit_on.d === 'allow', on.deposit_on);
  check('sim, on: approve(off-list spender) on a listed token is parked, naming the spender', on.approve_off.d === 'needs_approval' && on.approve_off.why.some((x) => x.startsWith(`${B} is not on the allowlist (a party`)) && has(on.approve_off, PARK_RE), on.approve_off);
  check('sim, off: the same approve is not parked by the allowlist', !has(off.approve_off, PARTY_RE), off.approve_off);
  check('sim, on: approve(off-list spender, 0), a revoke, has no party reason', !has(on.revoke_off, PARTY_RE), on.revoke_off);
  check('sim, off: a transfer of a listed, uncurated token to an off-list payee is allowed (the token is the counterparty, as before)', off.transfer_off.d === 'allow' && off.transfer_off.who === USDC, off.transfer_off);
  check('sim, on: the same transfer is refused, naming the payee', names(on.transfer_off, B), on.transfer_off);
  check('sim, on: the same transfer to a listed payee is allowed', on.transfer_on.d === 'allow' && on.transfer_on.who === USDC, on.transfer_on);
  // the red team's cases
  check('R1 off: shares a listed vault mints to an off-list address are allowed (as before)', off.R1.d === 'allow', off.R1);
  check('R1 on: refused, naming the receiver of the shares', names(on.R1, B), on.R1);
  check('R1 on: the same deposit with a listed receiver is allowed', on.R1_listed.d === 'allow', on.R1_listed);
  check('R2 on: a listed forwarder passing the USDC on to an off-list address is refused', names(on.R2, B), on.R2);
  check('R3 on: native value a listed router pays on to an off-list address is refused', names(on.R3, B), on.R3);
  check('R4 on: a swap route that pays the wallet\'s USDC straight to an off-list address and returns nothing is refused, naming it', names(on.R4, B), on.R4);
  check('R5 on: a batch that revokes an off-list spender, then pays a listed payee, is allowed (a revoke grants nothing)', on.R5.d === 'allow' && !has(on.R5, PARTY_RE), on.R5);
  check('R6 on: a batch that grants an off-list spender, then ends with a revoke, names that spender (every call counts)', on.R6.d === 'needs_approval' && on.R6.why.some((x) => x.startsWith(`${B} is not on the allowlist (a party`)), on.R6);
  check('R7 on: the $0 call that stores a beneficiary moves nothing to it (no party reason); N3: its calldata names the account, so the owner decides', !has(on.R7a, PARTY_RE) && on.R7a.d === 'needs_approval' && has(on.R7a, NAMED_LOOSE_RE) && on.R7a.why.some((x) => x.startsWith(B)), on.R7a);
  check('R7 on: the deposit that pays the stored beneficiary (never named in its calldata) is refused, naming it', names(on.R7b, B), on.R7b);
  check('R1-R7 off: no party reason anywhere', ['R1', 'R2', 'R3', 'R4', 'R5', 'R6', 'R7a', 'R7b'].every((k) => !has(off[k], PARTY_RE)), off);
  // N3 (1.12): accounts the calldata names
  const n3 = (r) => has(r, NAMED_RE) || has(r, NAMED_LOOSE_RE) || has(r, NAMED_MANY_RE) || has(r, NAMED_CONTRACT_RE);
  check('N3 S4 on: depositFor(off-list account, amount) on a listed escrow (no transfer names it) is refused, naming it and saying why', on.S4.d === 'deny' && on.S4.why.some((w) => w.startsWith(`${B} is not on the allowlist (a party of this spend: the calldata names it as an account`) && HOW_RE.test(w)), on.S4);
  check('N3 S4 on: the same deposit for a listed account is allowed', on.S4_listed.d === 'allow' && !n3(on.S4_listed), on.S4_listed);
  check('N3 S4 on: within the micro-allowance it is exempt, as for any party', on.S4_micro.d === 'allow', on.S4_micro);
  check('N3 on: the same credit under a selector Leeway does not know is parked for the owner, naming the account', on.S4_unknown.d === 'needs_approval' && has(on.S4_unknown, NAMED_LOOSE_RE) && on.S4_unknown.why.some((w) => w.startsWith(B)), on.S4_unknown);
  check('N3 on: ... and allowed when that account is listed', on.S4_unknown_listed.d === 'allow' && !n3(on.S4_unknown_listed), on.S4_unknown_listed);
  check('N3 on: a typed call naming an off-list account while nothing moves is parked', on.S4_nothing_moves.d === 'needs_approval' && has(on.S4_nothing_moves, PARK_RE) && on.S4_nothing_moves.why.some((w) => w.startsWith(`${B} is not on the allowlist (a party of this spend: the calldata names it`)), on.S4_nothing_moves);
  check('N3 on: depositFor(a contract off the list, amount) is parked for the owner, naming the contract', on.S4_contract.d === 'needs_approval' && has(on.S4_contract, NAMED_CONTRACT_RE) && on.S4_contract.why.some((w) => w.startsWith(ROUTER)), on.S4_contract);
  check('N3 off: ... allowed (as before)', off.S4_contract.d === 'allow', off.S4_contract);
  check('N3 on: the bound account is kept with the decision (`bound`)', Array.isArray(on.S4.bound) && on.S4.bound.includes(B), on.S4.bound);
  check('N3 off: S4 and the unknown-selector credit are allowed (as before)', off.S4.d === 'allow' && off.S4_unknown.d === 'allow' && !n3(off.S4) && !n3(off.S4_unknown), { a: off.S4, b: off.S4_unknown });
  for (const k of ['v2_swap', 'erc4626_self', 'ur_batch', 'ur_large_amount', 'unknown_max160']) {
    check(`N3 on: unchanged, no account named in the calldata is held: ${k}`, !n3(on[k]) && on[k].d === off[k].d && JSON.stringify(on[k].why) === JSON.stringify(off[k].why), { on: on[k], off: off[k] });
  }
  check('N3 on: a plain swap, the deposit to the wallet and the Universal Router batch are allowed', ['v2_swap', 'erc4626_self', 'ur_large_amount'].every((k) => on[k].d === 'allow') && on.ur_batch.d !== 'deny', { a: on.v2_swap, b: on.erc4626_self, c: on.ur_batch, d: on.ur_large_amount });
  check('N3 on: a Universal Router command Leeway does not decode, naming an off-list account, is parked', on.ur_v4_names_b.d === 'needs_approval' && has(on.ur_v4_names_b, NAMED_LOOSE_RE), on.ur_v4_names_b);
  check('N3 on: calldata naming more accounts than Leeway reads the code of (256) is parked for the owner', on.many_named.d === 'needs_approval' && has(on.many_named, NAMED_MANY_RE), on.many_named);
  check('N3 off: ... allowed (as before)', off.many_named.d === 'allow', off.many_named);
  // Leeway's own route: exempt only for the sold token, at most the quoted amount, with the bought token delivered
  const refusedNaming = (r, x) => r.d === 'deny' && r.why.some((w) => PARTY_RE.test(w) && w.includes(x));
  check('kyber on: a KyberSwap-shaped sale (sold token to the executor, bought coin back at the minimum) is allowed; the executor, pool and router are not bound (the native coin is a known token; it is not on the list)', on.kyber.d === 'allow' && on.kyber.who === 'kyberswap' && !has(on.kyber, PARTY_RE), on.kyber);
  check('kyber on: a sold-token outflow above the quoted amount in is refused (the executor is bound)', refusedNaming(on.kyber_over, EXEC), on.kyber_over);
  check('kyber on: a second outflow of another asset (coin to B) is refused, naming B', refusedNaming(on.kyber_second_token, B), on.kyber_second_token);
  check('kyber on: the bought coin below the minimum: every receiver is bound (refused)', on.kyber_short.d === 'deny' && has(on.kyber_short, PARTY_RE), on.kyber_short);
  check('kyber on: native value beyond the quote, sent with a token sale, is bound to the router (refused)', refusedNaming(on.kyber_native_beyond, ROUTER), on.kyber_native_beyond);
  check('kyber on: without the delivery check (no minimum), every receiver is bound (refused)', on.kyber_no_check.d === 'deny' && has(on.kyber_no_check, PARTY_RE), on.kyber_no_check);
  check('N1 kyber on: a sale for a token outside the known-token list that is not listed: every receiver is bound (the executor, refused)', refusedNaming(on.kyber_other, EXEC), on.kyber_other);
  check('N1 route on: a sale buying a token of Leeway\'s known-token list (Base USDC, not on the allowlist) at the minimum is allowed', on.route_known_token.d === 'allow' && !has(on.route_known_token, PARTY_RE), on.route_known_token);
  check('N1 S2 on: a "delivery" of a token the agent picked does not exempt the sold USDC sent straight to an off-list address (refused, naming it)', refusedNaming(on.S2_fake_delivery, B), on.S2_fake_delivery);
  check('N1 kyber listed: the same sale with the bought token on the allowlist is allowed (the executor and pool are not bound)', listed.kyber_other.d === 'allow' && !has(listed.kyber_other, PARTY_RE), listed.kyber_other);
  check('N1 S2 listed: listing another token does not exempt the fake delivery (refused, naming B)', refusedNaming(listed.S2_fake_delivery, B), listed.S2_fake_delivery);
  check('N1 off: the sale and S2 are unchanged with the switch off (allowed)', off.kyber_other.d === 'allow' && off.S2_fake_delivery.d === 'allow', { a: off.kyber_other, b: off.S2_fake_delivery });
  check('kyber off: the same sales are unchanged (allowed)', ['kyber', 'kyber_over', 'kyber_short'].every((k) => off[k].d === 'allow'), { a: off.kyber, b: off.kyber_over, c: off.kyber_short });
  check('route on: a native sale whose bought USDC reaches the wallet at the minimum is allowed', on.route_delivered.d === 'allow' && on.route_delivered.who === 'kyberswap' && !has(on.route_delivered, PARTY_RE), on.route_delivered);
  check('route on: below the minimum, every receiver is bound (the router and the pool)', refusedNaming(on.route_short, POOL), on.route_short);
  check('route on: a merchant named kyberswap without the route flag gets no exemption (the router and the pool are bound)', on.not_route_named_kyberswap.d === 'deny' && on.not_route_named_kyberswap.why.some((w) => PARTY_RE.test(w) && w.includes(POOL) && w.includes(ROUTER)), on.not_route_named_kyberswap);
  // with approval required and an owner grant for the vault: the grant never covers the off-list receiver
  const g = child('sim', scratch({ LEEWAY_ALLOWLIST: LIST, LEEWAY_ALLOWLIST_PARTIES: 'on', LEEWAY_REQUIRE_APPROVAL: 'true', WITH_GRANT: '1' }));
  check('R1 on, under a grant for the vault: still refused (deny is sticky)', names(g.R1_grant, B), g.R1_grant);
  check('R1 on, under that grant, with a listed receiver: covered by the grant', g.R1_listed_grant.d === 'allow' && g.R1_listed_grant.why.some((x) => /covered by grant/.test(x)), g.R1_listed_grant);
}

// 4. the config file may turn it on, never off; templates
{
  const r = child('config', scratch({}));
  check('config file: on applies (env unset)', r.fileOn.v === 'on' && !r.fileOn.errors.length, r.fileOn);
  check('config file: on over an env off applies (a tightening)', r.fileOnEnvOff.v === 'on', r.fileOnEnvOff);
  check('config file: off is ignored, never applied (env on stays on)', r.fileOffEnvOn.v === 'on' && r.fileOffEnvOn.ignored, r.fileOffEnvOn);
  check('config file: off with env unset sets nothing', r.fileOff.v === null && r.fileOff.ignored, r.fileOff);
  check('config file: another word reads as on (the strictest)', r.fileWord.v === 'on', r.fileWord);
  check('templates: an "on" setting, anchored (TRACKED), unset reads off, an invalid value reads on', r.tplKind === 'on' && r.tracked && r.readUnset === false && r.readOn === true && r.readBad === true, r);
  check('templates: on is tighter, off looser', r.cmpOn === 'tighter' && r.cmpOff === 'looser', r);
  check('templates: a strict template may turn it on (valid)', Array.isArray(r.strictValid) && r.strictValid.length === 0, r.strictValid);
  check('templates: a template that turns it off is refused (the config file would not apply it)', r.offInvalid.some((e) => /LEEWAY_ALLOWLIST_PARTIES/.test(e)), r.offInvalid);
}

// 5. the owner state across server starts: off after on is held, on after off applies at once
{
  const home = scratch({ LEEWAY_ALLOWLIST: LIST });
  delete home.LEEWAY_UNKEYED_OWNER; // with the opt-out anchored nothing is protected, by design
  const start = (extra) => child('start', { ...home, ...extra });
  const a = start({ LEEWAY_ALLOWLIST_PARTIES: 'on' });
  check('start 1 (on): anchored, the off-list pay-to is refused', a.setting === true && a.decision === 'deny' && !a.held.length, a);
  const b = start({});
  check('start 2 (off): turning it off is a held loosening, named in the held change', b.held.includes('LEEWAY_ALLOWLIST_PARTIES on -> off'), b.held);
  check('start 2 (off): while held the anchored "on" stays in force (the pay-to is still refused)', b.setting === true && b.decision === 'deny' && has(b, PARTY_RE), b);
  const c = start({ LEEWAY_ALLOWLIST_PARTIES: 'on' });
  check('start 3 (on again): the held change is withdrawn, nothing held', !c.held.length && c.setting === true, c);
  const home2 = scratch({ LEEWAY_ALLOWLIST: LIST });
  delete home2.LEEWAY_UNKEYED_OWNER;
  const d = child('start', home2);
  check('another install, start 1 (off): the pay-to is allowed (default)', d.setting === null && d.decision === 'allow', d);
  const e = child('start', { ...home2, LEEWAY_ALLOWLIST_PARTIES: 'on' });
  check('start 2 (on): a tightening applies at once, nothing held, no owner key needed', e.setting === true && !e.held.length && e.decision === 'deny', e);
  const f = child('start', home2);
  check('start 3 (off): now held, "on" stays in force', f.held.includes('LEEWAY_ALLOWLIST_PARTIES on -> off') && f.setting === true, f);
  // with an owner key: the owner confirms turning it off, and then it is off
  const crypto = await import('node:crypto');
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const home3 = { ...scratch({ LEEWAY_ALLOWLIST: LIST, LEEWAY_OWNER_PUBKEY: publicKey.export({ format: 'der', type: 'spki' }).toString('base64') }) };
  delete home3.LEEWAY_UNKEYED_OWNER;
  const g1 = child('start', { ...home3, LEEWAY_ALLOWLIST_PARTIES: 'on' });
  const g2 = child('start', home3);
  const g3 = child('start', { ...home3, CONFIRM: '1', OWNER_PRIV: privateKey.export({ format: 'pem', type: 'pkcs8' }) });
  const g4 = child('start', home3);
  check('owner key: on anchored, off held, confirmed with the owner key, then off is in force (the pay-to is allowed)', g1.setting === true && g2.held.includes('LEEWAY_ALLOWLIST_PARTIES on -> off') && typeof g3.confirmed === 'string' && g4.setting === null && !g4.held.length && g4.decision === 'allow', { g1, g2, g3, g4 });
}

// 6. doctor: a row that shows the setting in force (the anchored owner state, not this shell) and what it binds
{
  const doctorIn = (env) => spawnSync(process.execPath, [path.join(SRC, 'index.js'), 'doctor'], { env, encoding: 'utf8', timeout: 90000 });
  const doctor = (extra) => doctorIn(scratch(extra));
  const rows = (o) => (o.stdout || '').split('\n').filter((l) => l.includes('allowlist parties'));
  const row = (o) => rows(o)[0] ?? '';
  const on = doctor({ LEEWAY_ALLOWLIST: LIST, LEEWAY_ALLOWLIST_PARTIES: 'on' });
  const off = doctor({ LEEWAY_ALLOWLIST: LIST });
  const none = doctor({});
  const onEmpty = doctor({ LEEWAY_ALLOWLIST_PARTIES: 'on' });
  const bad = doctor({ LEEWAY_ALLOWLIST: LIST, LEEWAY_ALLOWLIST_PARTIES: 'maybe' });
  check('doctor, on (not anchored yet): "in force: on" and what it binds, as the code does it', /in force: on \(not anchored yet/.test(row(on)) && /x402 \/ MPP pay-to/.test(row(on)) && /value a listed contract passes on/.test(row(on)) && /spender granted a right/.test(row(on)) && /bridge/.test(row(on)) && /MCP gateway payee/.test(row(on)) && /quoted minimum/.test(row(on)), row(on));
  check('doctor, on: no claim the code does not make ("every party", "same parties", "sent back to the wallet")', !/every party|same parties|sent back to the wallet/.test(row(on)), row(on));
  check('doctor, off with an allowlist: "in force: off", the counterparty only, and how to bind the rest (the switch, or a policy-file not_in rule)', /in force: off \(LEEWAY_ALLOWLIST_PARTIES\)/.test(row(off)) && /counterparty only/.test(row(off)) && /not_in/.test(row(off)), row(off));
  check('doctor, no allowlist and off: no row (nothing changes)', row(none) === '', row(none));
  check('doctor, on with no allowlist: the row says it binds nothing yet', /binds nothing until a list is set/.test(row(onEmpty)), row(onEmpty));
  check('doctor, an invalid value: a configuration error is reported', /LEEWAY_ALLOWLIST_PARTIES="maybe" is invalid/.test((bad.stdout || '') + (bad.stderr || '')) && bad.status !== 0, (bad.stdout || '').slice(0, 400));
  // F6: the state anchored ON, doctor run from a shell without the variable: on, anchored (and the owner state row says so)
  const home = scratch({ LEEWAY_ALLOWLIST: LIST });
  delete home.LEEWAY_UNKEYED_OWNER;
  child('start', { ...home, LEEWAY_ALLOWLIST_PARTIES: 'on' });
  const anchoredOn = doctorIn(home);
  const stateRow = (anchoredOn.stdout || '').split('\n').find((l) => /owner state\s+anchored/.test(l)) ?? '';
  check('doctor, anchored on, this shell without it: "in force: on (anchored in the owner state; this shell does not set ...)"', /in force: on \(anchored in the owner state; this shell does not set LEEWAY_ALLOWLIST_PARTIES/.test(row(anchoredOn)), rows(anchoredOn));
  check('doctor, anchored on: the owner state "in force" line names the switch', /in force: .*allowlist parties on/.test(stateRow), stateRow);
  // the reverse: the state anchored OFF, this shell has it on: a warning, never the claim that it is in force
  const home2 = scratch({ LEEWAY_ALLOWLIST: LIST });
  delete home2.LEEWAY_UNKEYED_OWNER;
  child('start', home2);
  const shellOnly = doctorIn({ ...home2, LEEWAY_ALLOWLIST_PARTIES: 'on' });
  check('doctor, anchored off, this shell on: a warning that it is not in force for a server started without it', /^\s*!\s+allowlist parties\s+this shell sets LEEWAY_ALLOWLIST_PARTIES=on, but the owner state in force has it off/.test(row(shellOnly)) && !/in force: on/.test(row(shellOnly)), rows(shellOnly));
}

// 7. a start of an older version (1.10) while the switch is on: the next start of this version warns (LEEWAY_TEST_OLDER_110:
// a folder with a 1.10 server's src/; skipped without)
if (process.env.LEEWAY_TEST_OLDER_110) {
  const home = scratch({ LEEWAY_ALLOWLIST: LIST, LEEWAY_ALLOWLIST_PARTIES: 'on' });
  delete home.LEEWAY_UNKEYED_OWNER;
  const OLDER_RE = /an older Leeway version \(1\.9\.1 or earlier\) started on this state folder/;
  const s1 = child('start', home);
  const older = spawnSync(process.execPath, [SELF, 'start-older'], { env: { ...home, OLDER_SRC: path.join(process.env.LEEWAY_TEST_OLDER_110, 'src') }, encoding: 'utf8', timeout: 120000 });
  const s2 = child('start', home);
  const s3 = child('start', home);
  check('older version: the 1.11 start after a 1.10 start warns that the switch was not enforced, and the switch stays on', !s1.olderWarned && /@@/.test(older.stdout || '') && s2.olderWarned && s2.setting === true && s2.decision === 'deny', { s1, s2, older: (older.stdout || '').slice(-300) + (older.stderr || '').slice(-300) });
  check('older version (N4): the next start of this version still warns (it records the state again, which clears nothing)', s3.olderWarned && s3.setting === true, s3);
  const mask = child('mask', home);
  const s4 = child('start', home);
  check('older version (N4): an unsigned record of this version appended to the owner state does not hide the warning', mask.taken && !/read as an older version/.test(String(mask.headHow)) && s4.olderWarned, { mask, s4 });
} else console.log('- older-version start (F7): skipped (set LEEWAY_TEST_OLDER_110 to a 1.10 server folder)');

fs.rmSync(root, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
console.log(failed ? `${failed} allowlist-parties check(s) failed` : 'all allowlist-parties checks passed');
process.exit(failed ? 1 : 0);
