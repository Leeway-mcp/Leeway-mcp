// The denylist and the receivers of a transaction (onchain.js simulateTx `receivers`, policy.js): every address that
// receives value in a simulated transaction is checked against LEEWAY_DENYLIST, not only the addresses the wallet pays
// directly: value a called contract passes on (a forwarder, a router given native value), shares minted to someone, a
// payout to a beneficiary stored earlier, and the destination-chain recipient of a known bridge call. The sender's own
// accounts and burn addresses are never receivers. Offline: the repo's chain mocks only, every child in its own scratch
// HOME, USERPROFILE, APPDATA, LOCALAPPDATA and TEMP; nothing signed, no network.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
const SRC = path.join(path.dirname(SELF), '..', 'src');
const MODE = process.argv[2] || 'main';
const lc = (s) => String(s ?? '').toLowerCase();

const A = '0x' + 'aa'.repeat(20); // a payee nobody lists
const B = '0x' + 'bb'.repeat(20); // on the denylist
const VAULT = '0x' + '11'.repeat(20); // a contract that forwards, mints shares or pays a stored beneficiary
const ROUTER = '0x' + '33'.repeat(20); // a contract given native value that pays it on
const SHARES = '0x' + '44'.repeat(20); // the vault's share token
const BRIDGE = '0x' + '55'.repeat(20);
const ZERO = '0x' + '00'.repeat(20);
const FROM = '0x9999999999999999999999999999999999999999';
const USDC = '0x036cbd53842c5426634e7929541ec2318f3dcf7e'; // base-sepolia
const word = (n) => BigInt.asUintN(256, BigInt(n)).toString(16).padStart(64, '0');
const pad = (a) => '0x' + lc(a).slice(2).padStart(64, '0');
const T_TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const T_APPROVAL = '0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925';

if (MODE === 'sim') {
  const P = await import(pathToFileURL(path.join(SRC, 'policy.js')).href);
  const { simulateTx } = await import(pathToFileURL(path.join(SRC, 'onchain.js')).href);
  const { CHAINS } = await import(pathToFileURL(path.join(SRC, 'data.js')).href);
  const { chainMock, prices } = await import(pathToFileURL(path.join(path.dirname(SELF), 'fixtures', 'signer-mocks.mjs')).href);
  const { simulateV1Answer, NATIVE } = await import(pathToFileURL(path.join(path.dirname(SELF), 'fixtures', 'sim-v1.mjs')).href);
  const base = chainMock({ usdc: USDC });
  const xfer = (token, from, to, v) => ({ address: token, topics: [T_TRANSFER, pad(from), pad(to)], data: '0x' + word(v) });
  const approval = (token, owner, spender, v) => ({ address: token, topics: [T_APPROVAL, pad(owner), pad(spender)], data: '0x' + word(v) });
  let stored = null;
  const logsFor = (x) => {
    const to = lc(x.to), d = lc(x.data || x.input || '0x'), v = BigInt(x.value ?? 0);
    // deposit(uint256 assets, address receiver): the assets go to the vault, the shares are minted to `receiver`
    if (to === VAULT && d.startsWith('0x6e553f65')) { const amt = BigInt('0x' + d.slice(10, 74)), rcv = '0x' + d.slice(98, 138); return [xfer(USDC, x.from, VAULT, amt), xfer(SHARES, ZERO, rcv, amt)]; }
    // forward(uint256 amount, address to): wallet -> vault, vault -> `to`
    if (to === VAULT && d.startsWith('0xf0f0f0f0')) { const amt = BigInt('0x' + d.slice(10, 74)), dst = '0x' + d.slice(98, 138); return [xfer(USDC, x.from, VAULT, amt), xfer(USDC, VAULT, dst, amt)]; }
    // native value to a router that pays it on to `to`
    if (to === ROUTER && d.startsWith('0xe0e0e0e0')) { const dst = '0x' + d.slice(34, 74); return [xfer(NATIVE, x.from, ROUTER, v), xfer(NATIVE, ROUTER, dst, v)]; }
    // setBeneficiary(address) stores it (nothing moves); depositStored(uint256) pays the stored beneficiary
    if (to === VAULT && d.startsWith('0xaaaa0001')) { stored = '0x' + d.slice(34, 74); return []; }
    if (to === VAULT && d.startsWith('0xaaaa0002')) { const amt = BigInt('0x' + d.slice(10, 74)); return [xfer(USDC, x.from, VAULT, amt), xfer(USDC, VAULT, stored ?? VAULT, amt)]; }
    // a burn: the vault sends what it took to the zero address
    if (to === VAULT && d.startsWith('0xbbbb0001')) { const amt = BigInt('0x' + d.slice(10, 74)); return [xfer(USDC, x.from, VAULT, amt), xfer(USDC, VAULT, ZERO, amt)]; }
    // a known bridge deposit (Across v2 deposit(recipient, ...)): the bridge takes the USDC, the recipient is on another chain
    if (to === BRIDGE && d.startsWith('0x1186ec33')) return [xfer(USDC, x.from, BRIDGE, 20_000_000n)];
    if (to === USDC && d.startsWith('0x095ea7b3')) return [approval(USDC, x.from, '0x' + d.slice(34, 74), BigInt('0x' + d.slice(74, 138)))];
    if (to === USDC && d.startsWith('0xa9059cbb')) return [xfer(USDC, x.from, '0x' + d.slice(34, 74), BigInt('0x' + d.slice(74, 138)))];
    return [];
  };
  const rpc = (chain, method, params = []) => (method === 'eth_simulateV1' ? simulateV1Answer(params, logsFor) : method === 'eth_getCode' && [VAULT, ROUTER, SHARES, BRIDGE].includes(lc(params[0])) ? Promise.resolve('0x6080') : base.rpc(chain, method, params));
  const ctx = { CHAINS, rpc, getJSON: prices, tokenSecurity: async () => null, addressSecurity: async () => ({}), evaluate: P.evaluate };
  const sim = async (o) => { const s = await simulateTx(ctx, { chain: 'base-sepolia', from: FROM, ...o }); return { d: s.policy?.decision, why: s.policy?.reasons ?? [] }; };
  const res = {};
  res.vault_receiver = await sim({ to: VAULT, data: '0x6e553f65' + word(20_000_000n) + word(BigInt(B)) });
  res.vault_receiver_other = await sim({ to: VAULT, data: '0x6e553f65' + word(20_000_000n) + word(BigInt(A)) });
  res.forwarder = await sim({ to: VAULT, data: '0xf0f0f0f0' + word(20_000_000n) + word(BigInt(B)) });
  res.native_router = await sim({ to: ROUTER, data: '0xe0e0e0e0' + word(BigInt(B)), valueWei: 5_000_000_000_000_000n });
  res.stored_set = await sim({ to: VAULT, data: '0xaaaa0001' + word(BigInt(B)) });
  stored = B;
  res.stored_pay = await sim({ to: VAULT, data: '0xaaaa0002' + word(20_000_000n) });
  res.burn = await sim({ to: VAULT, data: '0xbbbb0001' + word(20_000_000n) });
  res.bridge = await sim({ to: BRIDGE, data: '0x1186ec33' + word(BigInt(B)) + word(BigInt(USDC)) + word(20_000_000n) + word(1n) + word(0n) + word(0n) });
  res.direct = await sim({ to: USDC, data: '0xa9059cbb' + word(BigInt(B)) + word(20_000_000n) });
  // approve(spender, 0) revokes an allowance (it grants nothing); approve(spender, 1) grants one
  res.revoke = await sim({ to: USDC, data: '0x095ea7b3' + word(BigInt(B)) + word(0n) });
  res.grant = await sim({ to: USDC, data: '0x095ea7b3' + word(BigInt(B)) + word(1n) });
  console.log('@@' + JSON.stringify(res));
  process.exit(0);
}

/* ---------------- main ---------------- */
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'denylist-receivers-'));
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
const named = (r) => r.d === 'deny' && r.why.some((x) => x.includes(B) && /denylist/i.test(x));

{
  const none = child('sim', scratch({}));
  const deny = child('sim', scratch({ LEEWAY_DENYLIST: B }));
  check('no denylist: each of these transactions is allowed (the control)', ['vault_receiver', 'forwarder', 'native_router', 'stored_pay', 'bridge', 'direct'].every((k) => none[k].d === 'allow'), none);
  check('denylist: a direct transfer to a listed address is refused (as before)', named(deny.direct), deny.direct);
  check('denylist: shares a called contract mints to a listed address are refused, naming it', named(deny.vault_receiver), deny.vault_receiver);
  check('denylist: the same deposit to an address not on the list is allowed', deny.vault_receiver_other.d === 'allow', deny.vault_receiver_other);
  check('denylist: value a called contract forwards to a listed address is refused', named(deny.forwarder), deny.forwarder);
  check('denylist: native value a router pays on to a listed address is refused', named(deny.native_router), deny.native_router);
  check('denylist: a payout to a beneficiary stored earlier (its calldata never names it) is refused', named(deny.stored_pay), deny.stored_pay);
  check('denylist: the $0 call that only stores the beneficiary moves nothing to it and is not refused for it', !named(deny.stored_set), deny.stored_set);
  check('denylist: the destination-chain recipient of a known bridge call is refused', named(deny.bridge), deny.bridge);
  check('denylist: a burn (to the zero address) is not a receiver', deny.burn.d === 'allow', deny.burn);
  check('denylist: revoking an allowance a listed spender holds (approve(spender, 0)) is not refused for it', !named(deny.revoke) && deny.revoke.d !== 'deny', deny.revoke);
  check('denylist: granting a listed spender an allowance (approve(spender, 1)) is refused, naming it', named(deny.grant), deny.grant);
}

fs.rmSync(root, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
console.log(failed ? `${failed} denylist-receivers check(s) failed` : 'all denylist-receivers checks passed');
process.exit(failed ? 1 : 0);
