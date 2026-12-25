// LEEWAY_ALLOWLIST_PARTIES (1.11, opt-in): with it on, LEEWAY_ALLOWLIST (and an agent's own allowlist) binds every party
// of a spend, not only its counterparty; off (the default) nothing changes. Which party counts, by kind of action
// (policy.js allowlistPartiesOf, docs/POLICY.md "The allowlist and the parties of a spend"):
//   x402 / MPP: the pay-to · transfer, contract call, approval: what the simulation traces receiving value from the wallet
//   and every spender granted a right · revoke (nothing moves): none · permit (firewall): every spender it names · swap on
//   Leeway's own route (kyberswap): none · MCP gateway: the payee and the addresses beside it.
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
const FROM = '0x9999999999999999999999999999999999999999';
const USDC = '0x036cbd53842c5426634e7929541ec2318f3dcf7e'; // base-sepolia
const word = (n) => BigInt.asUintN(256, BigInt(n)).toString(16).padStart(64, '0');
const pad = (a) => '0x' + lc(a).slice(2).padStart(64, '0');
const T_TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const T_APPROVAL = '0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925';
const PARTY_RE = /not on the allowlist (of agent \S+ )?\(a party of this spend; LEEWAY_ALLOWLIST_PARTIES=on\)/;
const PARK_RE = /\(a party of this spend; LEEWAY_ALLOWLIST_PARTIES=on\): the call moves no value, so the owner decides/;

/* ---------------- children ---------------- */
if (MODE === 'eval') {
  const P = await import(pathToFileURL(path.join(SRC, 'policy.js')).href);
  const { configErrors } = await import(pathToFileURL(path.join(SRC, 'config.js')).href);
  const ev = (a) => { const r = P.evaluate({ policyDoc: null, ...a }); return { d: r.decision, why: r.reasons, grant: r.grant ?? null }; };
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
    revoke_spender_off: ev({ valueUsd: 0, recipient: A, parties: [B], movesValue: false, action: { type: 'revoke' } }),
    revoke_moving_value: ev({ valueUsd: 2, recipient: A, parties: [B], movesValue: true, action: { type: 'revoke' } }),
    // a permit the firewall decodes (firewall.js guardSignature): every spender is a party (the first is the counterparty)
    permit_second_spender_off: ev({ valueUsd: 0, recipient: A, parties: [A, B], grants: false, recipients: [], action: { type: 'permit', chain: 'base' } }),
    permit_spenders_on: ev({ valueUsd: 0, recipient: A, parties: [A, C], grants: false, recipients: [], action: { type: 'permit', chain: 'base' } }),
    // an EIP-3009 transfer authorization: the payee is the counterparty and its only party
    auth3009_on: ev({ valueUsd: 20, recipient: A, parties: [A], recipients: [], action: { type: 'transfer', chain: 'base' } }),
    // a swap on Leeway's route: the aggregator; its router and pools are not compared
    swap_route: ev({ valueUsd: 20, merchant: 'kyberswap', parties: [ROUTER, POOL], movesValue: true, action: { type: 'swap', chain: 'base' } }),
    // the name alone is not the route: another kind of action naming kyberswap is checked
    kyberswap_not_swap: ev({ valueUsd: 20, merchant: 'kyberswap', parties: [B], movesValue: true, action: { type: 'contract_call' } }),
    // an MCP gateway call (mcpgateway.js): the payee and the addresses beside it
    gateway_beside_off: ev({ valueUsd: 20, recipient: A, parties: [A, B], action: { type: 'swap', chain: 'base' } }),
    // more than three off-list parties are named in part, counted in full
    many_off: ev({ valueUsd: 20, recipient: A, parties: ['0x' + '41'.repeat(20), '0x' + '42'.repeat(20), '0x' + '43'.repeat(20), '0x' + '44'.repeat(20)], movesValue: true }),
  };
  // the park is the owner's alone: a grant for the counterparty does not cover it
  if (process.env.WITH_GRANT) {
    const g = P.createGrant({ counterparty: A, maxUsdTotal: 5, hours: 1 });
    res.grant_park = ev({ valueUsd: 2, recipient: A, parties: [B], movesValue: false, action: { type: 'contract_call' } });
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
  });
  process.exit(0);
}

if (MODE === 'sim') {
  const P = await import(pathToFileURL(path.join(SRC, 'policy.js')).href);
  const { simulateTx } = await import(pathToFileURL(path.join(SRC, 'onchain.js')).href);
  const { contractCallCheck } = await import(pathToFileURL(path.join(SRC, 'contracts.js')).href);
  const { CHAINS } = await import(pathToFileURL(path.join(SRC, 'data.js')).href);
  const { chainMock, prices } = await import(pathToFileURL(path.join(path.dirname(SELF), 'fixtures', 'signer-mocks.mjs')).href);
  const { simulateV1Answer } = await import(pathToFileURL(path.join(path.dirname(SELF), 'fixtures', 'sim-v1.mjs')).href);
  const base = chainMock({ usdc: USDC });
  const xfer = (token, from, to, v) => ({ address: token, topics: [T_TRANSFER, pad(from), pad(to)], data: '0x' + word(v) });
  const approval = (token, owner, spender, v) => ({ address: token, topics: [T_APPROVAL, pad(owner), pad(spender)], data: '0x' + word(v) });
  // VAULT.deposit(amount) sends USDC from the wallet to `sink` (POOL, or C on the list); USDC.approve(spender, amount)
  // logs an Approval; the router (swap) pulls USDC into POOL; a plain USDC transfer moves it to its payee
  let sink = POOL;
  const logsFor = (x) => {
    const to = lc(x.to), d = lc(x.data || x.input || '0x');
    if (to === VAULT && d.startsWith('0xb6b55f25')) return [xfer(USDC, x.from, sink, BigInt('0x' + d.slice(10, 74)))];
    if (to === ROUTER) return [xfer(USDC, x.from, POOL, 5_000_000n)];
    if (to === USDC && d.startsWith('0x095ea7b3')) return [approval(USDC, x.from, '0x' + d.slice(34, 74), BigInt('0x' + d.slice(74, 138)))];
    if (to === USDC && d.startsWith('0xa9059cbb')) return [xfer(USDC, x.from, '0x' + d.slice(34, 74), BigInt('0x' + d.slice(74, 138)))];
    return [];
  };
  const rpc = (chain, method, params = []) => (method === 'eth_simulateV1' ? simulateV1Answer(params, logsFor) : base.rpc(chain, method, params));
  const ctx = { CHAINS, rpc, getJSON: prices, tokenSecurity: async () => null, addressSecurity: async () => ({}), evaluate: P.evaluate, contractCallCheck };
  const sim = async (o) => { const s = await simulateTx(ctx, { chain: 'base-sepolia', from: FROM, ...o }); return { d: s.policy?.decision, why: s.policy?.reasons ?? [], who: s.policy?.counterparty }; };
  const res = {};
  res.deposit_off = await sim({ to: VAULT, data: '0xb6b55f25' + word(5_000_000n) });
  sink = C; res.deposit_on = await sim({ to: VAULT, data: '0xb6b55f25' + word(5_000_000n) }); sink = POOL;
  res.approve_off = await sim({ to: USDC, data: '0x095ea7b3' + word(BigInt(B)) + word(1_000_000n) });
  res.revoke_off = await sim({ to: USDC, data: '0x095ea7b3' + word(BigInt(B)) + word(0n) });
  res.transfer_on = await sim({ to: USDC, data: '0xa9059cbb' + word(BigInt(A)) + word(5_000_000n) });
  res.transfer_off = await sim({ to: USDC, data: '0xa9059cbb' + word(BigInt(B)) + word(5_000_000n) });
  res.swap_route = await sim({ to: ROUTER, data: '0x12345678' + word(1n), merchant: 'kyberswap', swapRoute: true, action: { type: 'swap', chain: 'base-sepolia', assets: ['usdc'] } });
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
  out({ held: O.allHeld(ev).flatMap((h) => h.items), setting: P.policy.allowlistParties ?? null, decision: r.decision, why: r.reasons, warnings: ev.warnings.length });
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
  check('on: a revoke that moves nothing has no party (the spender loses a right, it gains none)', on.revoke_spender_off.d === 'allow' && !has(on.revoke_spender_off, PARTY_RE), on.revoke_spender_off);
  check('on: a "revoke" that moves value is checked like any spend', on.revoke_moving_value.d === 'deny' && has(on.revoke_moving_value, PARTY_RE), on.revoke_moving_value);
  check('on: a permit naming an off-list spender besides a listed one is parked', on.permit_second_spender_off.d === 'needs_approval' && has(on.permit_second_spender_off, PARK_RE), on.permit_second_spender_off);
  check('on: a permit whose spenders are all listed has no party reason', !has(on.permit_spenders_on, PARTY_RE), on.permit_spenders_on);
  check('on: an EIP-3009 authorization to a listed payee is allowed', on.auth3009_on.d === 'allow', on.auth3009_on);
  check('on: a swap on Leeway\'s route (kyberswap listed) is allowed: its router and pools are not compared', on.swap_route.d === 'allow' && !has(on.swap_route, PARTY_RE), on.swap_route);
  check('on: an action that is not a swap but names kyberswap has its parties checked', on.kyberswap_not_swap.d === 'deny' && has(on.kyberswap_not_swap, PARTY_RE), on.kyberswap_not_swap);
  check('on: an MCP gateway call with an off-list address beside a listed payee is refused', on.gateway_beside_off.d === 'deny' && has(on.gateway_beside_off, PARTY_RE), on.gateway_beside_off);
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
}

// 3. the simulation passes the parties (onchain.js simulateTx, mocked chain)
{
  const off = child('sim', scratch({ LEEWAY_ALLOWLIST: LIST }));
  const on = child('sim', scratch({ LEEWAY_ALLOWLIST: LIST, LEEWAY_ALLOWLIST_PARTIES: 'on' }));
  check('sim, off: a deposit into a listed vault whose USDC reaches an off-list pool is allowed (as before)', off.deposit_off.d === 'allow' && off.deposit_off.who === VAULT, off.deposit_off);
  check('sim, on: the same deposit is refused, naming the pool', on.deposit_off.d === 'deny' && on.deposit_off.why.some((x) => x.startsWith(`${POOL} is not on the allowlist (a party`)), on.deposit_off);
  check('sim, on: a deposit whose USDC reaches a listed address is allowed', on.deposit_on.d === 'allow', on.deposit_on);
  check('sim, on: approve(off-list spender) on a listed token is parked, naming the spender', on.approve_off.d === 'needs_approval' && on.approve_off.why.some((x) => x.startsWith(`${B} is not on the allowlist (a party`)) && has(on.approve_off, PARK_RE), on.approve_off);
  check('sim, off: the same approve is not parked by the allowlist', !has(off.approve_off, PARTY_RE), off.approve_off);
  check('sim, on: approve(off-list spender, 0), a revoke, has no party reason', !has(on.revoke_off, PARTY_RE), on.revoke_off);
  // testnet USDC is not a curated token on base-sepolia: the counterparty of its transfer is the token contract (listed
  // here) and the payee is a party, the case the switch exists for
  check('sim, off: a transfer of a listed, uncurated token to an off-list payee is allowed (the token is the counterparty, as before)', off.transfer_off.d === 'allow' && off.transfer_off.who === USDC, off.transfer_off);
  check('sim, on: the same transfer is refused, naming the payee', on.transfer_off.d === 'deny' && on.transfer_off.why.some((x) => x.startsWith(`${B} is not on the allowlist (a party`)), on.transfer_off);
  check('sim, on: the same transfer to a listed payee is allowed', on.transfer_on.d === 'allow' && on.transfer_on.who === USDC, on.transfer_on);
  check('sim, on: a swap on Leeway\'s route that pulls into an off-list pool is allowed (the aggregator counts)', on.swap_route.d === 'allow' && on.swap_route.who === 'kyberswap' && !has(on.swap_route, PARTY_RE), on.swap_route);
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

// 6. doctor: a row that shows the setting and what the allowlist checks
{
  const doctor = (extra) => spawnSync(process.execPath, [path.join(SRC, 'index.js'), 'doctor'], { env: scratch(extra), encoding: 'utf8', timeout: 90000 });
  const row = (o) => (o.stdout || '').split('\n').find((l) => l.includes('allowlist parties')) ?? '';
  const on = doctor({ LEEWAY_ALLOWLIST: LIST, LEEWAY_ALLOWLIST_PARTIES: 'on' });
  const off = doctor({ LEEWAY_ALLOWLIST: LIST });
  const none = doctor({});
  const onEmpty = doctor({ LEEWAY_ALLOWLIST_PARTIES: 'on' });
  const bad = doctor({ LEEWAY_ALLOWLIST: LIST, LEEWAY_ALLOWLIST_PARTIES: 'maybe' });
  check('doctor, on: the row says on and names what it covers (pay-to, traced recipients and spenders, permit spenders, gateway payee, swaps as the aggregator)', /LEEWAY_ALLOWLIST_PARTIES=on/.test(row(on)) && /pay-to/.test(row(on)) && /spender/.test(row(on)) && /gateway payee/.test(row(on)) && /aggregator/.test(row(on)), row(on));
  check('doctor, off with an allowlist: the row says the counterparty only, and how to bind every party (the switch, or a policy-file not_in rule)', /off \(LEEWAY_ALLOWLIST_PARTIES\)/.test(row(off)) && /counterparty only/.test(row(off)) && /not_in/.test(row(off)), row(off));
  check('doctor, no allowlist and off: no row (nothing changes)', row(none) === '', row(none));
  check('doctor, on with no allowlist: the row says it binds nothing yet', /binds nothing until a list is set/.test(row(onEmpty)), row(onEmpty));
  check('doctor, an invalid value: a configuration error is reported', /LEEWAY_ALLOWLIST_PARTIES="maybe" is invalid/.test((bad.stdout || '') + (bad.stderr || '')) && bad.status !== 0, (bad.stdout || '').slice(0, 400));
}

fs.rmSync(root, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
console.log(failed ? `${failed} allowlist-parties check(s) failed` : 'all allowlist-parties checks passed');
process.exit(failed ? 1 : 0);
