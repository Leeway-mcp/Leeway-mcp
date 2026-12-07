// Pluggable signers, Zodiac Roles (preview): LEEWAY_SIGNER=safe-roles. The agent key is a member of one role on a Roles
// modifier enabled on a Safe; Leeway calls execTransactionWithRole and the Safe runs the inner call. Fully offline: the
// in-process chain of fixtures/signer-mocks.mjs models the modifier (membership per role key, a scope function, Status
// codes, avatar / target, module wiring). Covers: configuration (modifier, role key as hex or label); the planned call;
// the Safe as a measured account; refusals before anything is signed (not a member, target out of scope, operation,
// avatar or target mismatch, modifier not enabled, unreadable modifier, calldata to the Safe / modifier / member key); a
// denied or parked spend reaches neither the modifier nor the key; the policy and the strict contract rule judge the
// inner call; the ledger records the signer path, the modifier and the role; the signer sends only what it planned.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { parseTransaction, recoverTransactionAddress, decodeFunctionData, parseAbi, stringToHex, toFunctionSelector } from 'viem';
import { chainMock, prices, lc, ZERO } from './fixtures/signer-mocks.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-signers-roles-'));
const agentKey = generatePrivateKey();
const member = privateKeyToAccount(agentKey).address;
const BAD = '0xbad000000000000000000000000000000000dead';
Object.assign(process.env, {
  LEEWAY_CONFIG: 'none', LEEWAY_AGENT_KEY: agentKey, LEEWAY_AGENT_KEY_FILE: path.join(dir, 'no-key.json'), LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_EXECUTION: 'on',
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_APPROVAL_WEBHOOK: '',
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'no-owner-key.json'), LEEWAY_OWNER_PUBKEY: '', LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '500',
  LEEWAY_MICRO_ALLOWANCE_USD: '1', LEEWAY_REQUIRE_APPROVAL: 'false', LEEWAY_MAX_TX_PER_HOUR: '100', LEEWAY_MAX_MICRO_PER_HOUR: '100', LEEWAY_DENYLIST: BAD, LEEWAY_ALLOWLIST: '', LEEWAY_SIGNER: '', LEEWAY_ACCOUNT: '',
  LEEWAY_SAFE_ROLES_MODIFIER: '', LEEWAY_SAFE_ROLE_KEY: '',
});
const { createSigner, signerConfig } = await import('../src/signers/index.js');
const { roleKeyOf, roleLabel, rolesRefusal, execWithRoleData, ROLES_MASTERCOPY } = await import('../src/signers/safe.js');
const { executeTx, executeSwap, payX402 } = await import('../src/execute.js');
const policyMod = await import('../src/policy.js');
const { contractCallCheck } = await import('../src/contracts.js');
const { CHAINS, X402_USDC } = await import('../src/data.js');

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (cond) passed++; else failed++; };

const USDC = X402_USDC['base-sepolia'].address;
const SAFE = '0x5afe00000000000000000000000000000000cafe';
const MODIFIER = '0x0001000000000000000000000000000000000e5e';
const MERCHANT = '0x2222222222222222222222222222222222222222';
const ATTACKER = '0xbad0000000000000000000000000000000000004';
const ROLE = stringToHex('agent-payments', { size: 32 });
const u = (usd) => BigInt(Math.round(usd * 1e6));
const transferData = (to, amount) => '0xa9059cbb' + lc(to).slice(2).padStart(64, '0') + amount.toString(16).padStart(64, '0');
const spent = () => policyMod.report({}).spentUsd;
const entries = () => policyMod.ledgerEntries({ days: 1 });
const lines = () => fs.readFileSync(path.join(dir, 'ledger.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const ROLES_ABI = parseAbi(['function execTransactionWithRole(address to, uint256 value, bytes data, uint8 operation, bytes32 roleKey, bool shouldRevert) returns (bool success)']);

const chain = chainMock({ usdc: USDC, safe: SAFE, roles: { modifier: MODIFIER, roleKey: ROLE, members: [member] } });
// the role the owners scoped: USDC transfer() and native sends to anyone, nothing else
chain.state.roles.allow = (to, sel, value) => (to === lc(USDC) && sel === '0xa9059cbb') || (sel === '0x' && value > 0n) || 2;
const ctxFor = (signer) => ({ CHAINS, rpc: chain.rpc, getJSON: prices, tokenSecurity: async () => null, addressSecurity: async () => ({}), evaluate: policyMod.evaluate, contractCallCheck, signer });
const deps = { rpc: chain.rpc, receipt: { timeoutMs: 2000, intervalMs: 50 } };
const base = { LEEWAY_SIGNER: 'safe-roles', LEEWAY_SAFE_ADDRESS: SAFE, LEEWAY_SAFE_CHAIN: 'base-sepolia', LEEWAY_SAFE_ROLES_MODIFIER: MODIFIER, LEEWAY_SAFE_ROLE_KEY: ROLE };

/* ================= configuration ================= */
const cfg = signerConfig(base);
check('safe-roles config: Safe, chain, modifier, role key, local member key', cfg.errors.length === 0 && cfg.name === 'safe-roles' && cfg.safe.keySigner === 'local' && cfg.safe.roleKey === lc(ROLE) && cfg.safe.modifier === MODIFIER, cfg.errors.join('; '));
check('a role label is encoded as the Roles SDK does (right-padded bytes32) and shown as the label', signerConfig({ ...base, LEEWAY_SAFE_ROLE_KEY: 'agent-payments' }).safe.roleKey === lc(ROLE) && roleKeyOf('agent-payments') === lc(ROLE) && roleLabel(ROLE) === 'agent-payments' && roleLabel('0x' + 'ab'.repeat(32)) === '0x' + 'ab'.repeat(32));
check('missing modifier or role key, the zero key, a 33-character label, the Safe as modifier: configuration errors', signerConfig({ ...base, LEEWAY_SAFE_ROLES_MODIFIER: '' }).errors.some((e) => /LEEWAY_SAFE_ROLES_MODIFIER/.test(e))
  && signerConfig({ ...base, LEEWAY_SAFE_ROLE_KEY: '' }).errors.some((e) => /LEEWAY_SAFE_ROLE_KEY/.test(e))
  && signerConfig({ ...base, LEEWAY_SAFE_ROLE_KEY: '0x' + '0'.repeat(64) }).errors.some((e) => /zero key/.test(e))
  && signerConfig({ ...base, LEEWAY_SAFE_ROLE_KEY: 'a'.repeat(33) }).errors.some((e) => /LEEWAY_SAFE_ROLE_KEY/.test(e))
  && signerConfig({ ...base, LEEWAY_SAFE_ROLES_MODIFIER: SAFE }).errors.some((e) => /not the Safe itself/.test(e)));
check('an invalid configuration refuses every action (fail closed)', await createSigner(signerConfig({ ...base, LEEWAY_SAFE_ROLE_KEY: '' }), deps).sendTransaction('base-sepolia', { to: MERCHANT }).then(() => false, (e) => e.broadcast === 'not_sent'));
check('on-chain limits do not combine with safe-roles', signerConfig({ ...base, LEEWAY_ONCHAIN_LIMITS: 'on' }).errors.some((e) => /LEEWAY_ONCHAIN_LIMITS/.test(e)));
const sr = createSigner(cfg, deps);
const desc = sr.describe();
check('describe() names the preview, the Safe, the modifier and the role label, never a key', desc.signer === 'safe-roles' && desc.preview === true && lc(desc.safe) === SAFE && desc.chain === 'base-sepolia' && lc(desc.roles_modifier) === lc(MODIFIER) && desc.role === 'agent-payments' && desc.member_key === 'local' && !JSON.stringify(desc).includes(agentKey.slice(4, 20)), JSON.stringify(desc));
check('capabilities: no swaps, no x402, no typed data, not transfers-only, does not propose', sr.capabilities.swaps === false && sr.capabilities.x402 === false && sr.capabilities.signTypedData === false && sr.capabilities.transfersOnly === false && sr.capabilities.proposes === false && sr.chains.join() === 'base-sepolia');

/* ================= the plan ================= */
const plan = await sr.plan(ctxFor(sr), 'base-sepolia', { to: USDC, data: transferData(MERCHANT, u(5)), valueWei: 0n });
const args = plan.data ? decodeFunctionData({ abi: ROLES_ABI, data: plan.data }).args : [];
check('plan: member -> modifier.execTransactionWithRole(token, 0, transfer(...), Call, roleKey, shouldRevert = true)', lc(plan.from) === lc(member) && lc(plan.to) === lc(MODIFIER) && lc(args[0]) === lc(USDC) && args[1] === 0n && lc(args[2]) === transferData(MERCHANT, u(5)) && args[3] === 0 && lc(args[4]) === lc(ROLE) && args[5] === true, plan.refused ?? '');
check('plan: the inner call, the token, the recipient and the amount are exposed for the policy; the ledger meta carries signer, modifier, role', lc(plan.inner.to) === lc(USDC) && lc(plan.token) === lc(USDC) && lc(plan.recipient) === lc(MERCHANT) && plan.amount === u(5) && plan.ledger.signer === 'safe-roles' && plan.ledger.modifier === lc(MODIFIER) && plan.ledger.role === lc(ROLE) && /role agent-payments/.test(plan.summary));

/* ================= end to end ================= */
let raws = chain.state.raw.length;
const r1 = await executeTx(ctxFor(sr), { chain: 'base-sepolia', to: USDC, data: transferData(MERCHANT, u(5)) });
const raw1 = chain.state.raw.at(-1);
const tx1 = raw1 ? parseTransaction(raw1) : null;
check('safe-roles: $5 USDC within the role and the policy is sent as the modifier call, signed by the member key', r1.status === 'sent' && r1.signer === 'safe-roles' && lc(r1.safe) === SAFE && lc(r1.roles_modifier) === lc(MODIFIER) && r1.role === 'agent-payments' && lc(r1.sender) === lc(member) && tx1 && lc(tx1.to) === lc(MODIFIER) && tx1.data === plan.data && lc(await recoverTransactionAddress({ serializedTransaction: raw1 })) === lc(member), `${r1.status} ${r1.reason ?? ''}`);
const last = lines().at(-1);
check('the ledger records a $5 spend to the recipient with signer safe-roles, the modifier and the role key', spent() === 5 && entries().at(-1)?.counterparty === lc(MERCHANT) && last.signer === 'safe-roles' && last.modifier === lc(MODIFIER) && last.role === lc(ROLE) && last.valueUsd === 5, JSON.stringify(last).slice(0, 200));
check('the Safe is a measured account: the result shows the USDC leaving the Safe', r1.asset_changes.some((x) => x.direction === 'out' && lc(x.account) === SAFE));
const rn = await executeTx(ctxFor(sr), { chain: 'base-sepolia', to: MERCHANT, valueWei: 10n ** 15n });
const nArgs = rn.status === 'sent' ? decodeFunctionData({ abi: ROLES_ABI, data: parseTransaction(chain.state.raw.at(-1)).data }).args : [];
check('a native transfer goes through the modifier with value inside the role call and zero value outside ($3 at $3000/ETH)', rn.status === 'sent' && lc(nArgs[0]) === lc(MERCHANT) && nArgs[1] === 10n ** 15n && nArgs[2] === '0x' && (parseTransaction(chain.state.raw.at(-1)).value ?? 0n) === 0n && spent() === 8, `${rn.status} ${rn.reason ?? ''} · $${spent()} · ${JSON.stringify(nArgs.map(String))}`);

/* ================= refusals before anything is signed ================= */
raws = chain.state.raw.length;
const dryBefore = chain.state.roles.calls;
chain.state.roles.members.delete(lc(member));
const notMember = await executeTx(ctxFor(sr), { chain: 'base-sepolia', to: USDC, data: transferData(MERCHANT, u(1)) });
chain.state.roles.members.add(lc(member));
check('the key is not a member of the modifier: refused before the dry run, nothing sent', notMember.status === 'blocked' && /not a member/.test(notMember.reason) && chain.state.raw.length === raws, notMember.reason?.slice(0, 100));
const srOther = createSigner(signerConfig({ ...base, LEEWAY_SAFE_ROLE_KEY: 'other-role' }), deps);
const wrongRole = await executeTx(ctxFor(srOther), { chain: 'base-sepolia', to: USDC, data: transferData(MERCHANT, u(1)) });
check('a role the key does not hold: the dry run reverts NoMembership, decoded, nothing sent', wrongRole.status === 'blocked' && /NoMembership/.test(wrongRole.reason) && /role other-role/.test(wrongRole.reason) && chain.state.raw.length === raws, wrongRole.reason?.slice(0, 120));
const approve = await executeTx(ctxFor(sr), { chain: 'base-sepolia', to: USDC, data: '0x095ea7b3' + lc(MERCHANT).slice(2).padStart(64, '0') + 'f'.repeat(64) });
check('a call outside the role scope (approve): ConditionViolation(TargetAddressNotAllowed) decoded, nothing sent', approve.status === 'blocked' && /ConditionViolation\(TargetAddressNotAllowed\)/.test(approve.reason) && chain.state.raw.length === raws, approve.reason?.slice(0, 120));
chain.state.roles.allow = (to, sel) => (to === lc(USDC) && sel === '0xa9059cbb') || 3;
const fn = await executeTx(ctxFor(sr), { chain: 'base-sepolia', to: MERCHANT, data: '0xdeadbeef' });
check('a function the role does not allow: ConditionViolation(FunctionNotAllowed)', fn.status === 'blocked' && /FunctionNotAllowed/.test(fn.reason) && chain.state.raw.length === raws, fn.reason?.slice(0, 120));
chain.state.roles.allow = (to, sel, value) => (to === lc(USDC) && sel === '0xa9059cbb') || (sel === '0x' && value > 0n) || 2;
check('the dry run ran for each refused request (eth_call from the member, exact calldata)', chain.state.roles.calls > dryBefore);
check('rolesRefusal decodes unknown or missing revert data without throwing', /reverted/.test(rolesRefusal(undefined)) && /0x12345678/.test(rolesRefusal('0x1234567800')) && /ConditionViolation\(17\)|AllowanceExceeded/.test(rolesRefusal('0x' + 'ab'.repeat(4))) === false);
chain.state.roles.avatar = lc(ATTACKER);
const avatarOff = await executeTx(ctxFor(sr), { chain: 'base-sepolia', to: USDC, data: transferData(MERCHANT, u(1)) });
chain.state.roles.avatar = SAFE;
check('the modifier\'s avatar is not the configured Safe: refused', avatarOff.status === 'blocked' && /avatar/.test(avatarOff.reason) && chain.state.raw.length === raws, avatarOff.reason?.slice(0, 100));
chain.state.roles.target = lc(ATTACKER);
const targetOff = await executeTx(ctxFor(sr), { chain: 'base-sepolia', to: USDC, data: transferData(MERCHANT, u(1)) });
chain.state.roles.target = SAFE;
check('the modifier\'s target is another module, not the Safe: refused', targetOff.status === 'blocked' && /target/.test(targetOff.reason) && chain.state.raw.length === raws, targetOff.reason?.slice(0, 100));
chain.state.roles.enabledOnSafe = false;
const notEnabled = await executeTx(ctxFor(sr), { chain: 'base-sepolia', to: USDC, data: transferData(MERCHANT, u(1)) });
chain.state.roles.enabledOnSafe = true;
check('the modifier is not enabled on the Safe: refused', notEnabled.status === 'blocked' && /not enabled as a module on Safe/.test(notEnabled.reason) && chain.state.raw.length === raws, notEnabled.reason?.slice(0, 100));
const srUnreadable = createSigner(cfg, { ...deps, rpc: async (c, m, p) => { if (m === 'eth_call' && lc(p[0].to) === lc(MODIFIER)) throw new Error('503 node trouble'); return chain.rpc(c, m, p); } });
const unreadable = await executeTx({ ...ctxFor(srUnreadable), rpc: srUnreadable.cfg ? (async (c, m, p) => { if (m === 'eth_call' && lc(p[0].to) === lc(MODIFIER)) throw new Error('503 node trouble'); return chain.rpc(c, m, p); }) : chain.rpc }, { chain: 'base-sepolia', to: USDC, data: transferData(MERCHANT, u(1)) });
check('an unreadable modifier fails closed: refused, nothing sent', unreadable.status === 'blocked' && /could not read the Zodiac Roles modifier/.test(unreadable.reason) && chain.state.raw.length === raws, unreadable.reason?.slice(0, 120));
const toModifier = await executeTx(ctxFor(sr), { chain: 'base-sepolia', to: MODIFIER, data: '0x957ed2b3' + lc(ATTACKER).slice(2).padStart(64, '0') + '0'.repeat(128) });
check('calldata to the modifier itself (assignRoles): refused as account management, never planned', toModifier.status === 'blocked' && /Account management/.test(toModifier.reason) && chain.state.raw.length === raws, toModifier.reason?.slice(0, 100));
const empty = await executeTx(ctxFor(sr), { chain: 'base-sepolia', to: MERCHANT });
check('a call with no calldata and no value is refused before the dry run', empty.status === 'blocked' && /moves nothing/.test(empty.reason) && chain.state.raw.length === raws, empty.reason?.slice(0, 80));
const toSafe = await executeTx(ctxFor(sr), { chain: 'base-sepolia', to: SAFE, data: '0x0d582f13' + lc(ATTACKER).slice(2).padStart(64, '0') + '1'.padStart(64, '0') });
check('calldata to the Safe itself (addOwnerWithThreshold): refused as account management', toSafe.status === 'blocked' && /Account management/.test(toSafe.reason) && chain.state.raw.length === raws, toSafe.reason?.slice(0, 80));
const denied = await executeTx(ctxFor(sr), { chain: 'base-sepolia', to: USDC, data: transferData(BAD, u(2)) });
check('a denylisted recipient inside the role call: policy deny, the member key signs nothing', denied.status === 'blocked' && (denied.simulation?.policy ?? denied.policy)?.decision === 'deny' && chain.state.raw.length === raws, denied.reason?.slice(0, 80));
const park = await executeTx(ctxFor(sr), { chain: 'base-sepolia', to: MERCHANT, valueWei: 9n * 10n ** 15n });
check('above the per-transaction limit ($27 in ETH, within the role): parked for the owner, nothing sent', park.status === 'pending_approval' && chain.state.raw.length === raws, park.reasons?.join('; '));
const swap = await executeSwap(ctxFor(sr), { chain: 'base-sepolia', sell: 'USDC', buy: 'ETH', amount: '1' });
const pay = await payX402(ctxFor(sr), { url: 'https://merchant.example/x', fetchImpl: async () => new Response('{}', { status: 402, headers: { 'payment-required': Buffer.from(JSON.stringify({ x402Version: 2, accepts: [{ scheme: 'exact', network: 'eip155:84532', asset: USDC, payTo: MERCHANT, amount: '10000', maxTimeoutSeconds: 60 }] })).toString('base64') } }) });
check('swaps and x402 payments are not available with this signer (preview), nothing signed', swap.status === 'blocked' && /swaps are not available|cannot send swaps/.test(swap.reason ?? '') && pay.status === 'blocked' && /x402 payments are not available/.test(pay.reason) && chain.state.raw.length === raws, `${swap.reason} · ${pay.reason}`);

/* ================= the Safe is measured, the inner call is judged ================= */
chain.state.extraDrain = [lc(USDC), BAD, u(3)];
const drained = await executeTx(ctxFor(sr), { chain: 'base-sepolia', to: USDC, data: transferData(MERCHANT, u(2)) });
chain.state.extraDrain = null;
check('a modifier that also moves $3 from the Safe to a denylisted address: caught by the balance diff, denied', drained.status === 'blocked' && (drained.simulation?.policy ?? drained.policy)?.decision === 'deny' && chain.state.raw.length === raws, drained.reason?.slice(0, 100));
chain.state.roles.allow = () => true; // a wide role: the owners allowed everything; Leeway's strict contract rule still holds
const strict = await executeTx(ctxFor(sr), { chain: 'base-sepolia', to: MERCHANT, data: '0xdeadbeef' });
check('an inner contract call to a contract that is not allowlisted needs a human (strict contract calls judge the inner call)', strict.status === 'pending_approval' && (strict.reasons || []).some((r) => /allowlist|contract/i.test(r)) && chain.state.raw.length === raws, `${strict.status} ${(strict.reasons || []).join('; ').slice(0, 120)}`);
const grant = await executeTx(ctxFor(sr), { chain: 'base-sepolia', to: USDC, data: '0x095ea7b3' + lc(MERCHANT).slice(2).padStart(64, '0') + 'f'.repeat(64) });
check('an allowance grant through the role needs a human, as every allowance does', grant.status === 'pending_approval' && chain.state.raw.length === raws, `${grant.status} ${grant.reason ?? ''}`);
chain.state.roles.allow = (to, sel, value) => (to === lc(USDC) && sel === '0xa9059cbb') || (sel === '0x' && value > 0n) || 2;

/* ================= the signer sends only what it planned ================= */
const fresh = await sr.plan(ctxFor(sr), 'base-sepolia', { to: USDC, data: transferData(MERCHANT, u(1)), valueWei: 0n });
const word = (d, i, v) => d.slice(0, 10 + 64 * i) + v.padStart(64, '0') + d.slice(10 + 64 * (i + 1));
const forged = (patch) => sr.sendTransaction('base-sepolia', { to: MODIFIER, data: patch(fresh.data), valueWei: 0n }).then(() => 'sent', (e) => e.broadcast);
const direct = await sr.sendTransaction('base-sepolia', { to: USDC, data: transferData(ATTACKER, u(1)), valueWei: 0n }).then(() => 'sent', (e) => e.broadcast);
const otherRole = await forged((d) => word(d, 4, lc(stringToHex('admin', { size: 32 })).slice(2)));
const noRevert = await forged((d) => word(d, 5, '0'));
const delegate = await forged((d) => word(d, 3, '1'));
const toSelf = await forged((d) => word(d, 0, lc(SAFE).slice(2)));
const otherAmount = await forged((d) => d.slice(0, -64) + u(400).toString(16).padStart(64, '0'));
check('the signer refuses a direct call, another role, shouldRevert = false, a delegatecall, a call back into the Safe, and an amount it did not plan', direct === 'not_sent' && otherRole === 'not_sent' && noRevert === 'not_sent' && delegate === 'not_sent' && toSelf === 'not_sent' && otherAmount === 'not_sent' && chain.state.raw.length === raws, [direct, otherRole, noRevert, delegate, toSelf, otherAmount].join(' '));
const exact = await sr.sendTransaction('base-sepolia', { to: MODIFIER, data: fresh.data, valueWei: 0n }).then(() => 'sent', (e) => e.broadcast);
const again = await sr.sendTransaction('base-sepolia', { to: MODIFIER, data: fresh.data, valueWei: 0n }).then(() => 'sent', (e) => e.broadcast);
check('the exact planned call is sent once; a replay of the same calldata is refused until it is planned again', exact === 'sent' && again === 'not_sent' && chain.state.raw.length === raws + 1, `${exact} ${again}`);
raws = chain.state.raw.length;
check('signTransaction and signTypedData are not offered', await sr.signTransaction('base-sepolia', {}).then(() => false, (e) => e.broadcast === 'not_sent') && await sr.signTypedData('base-sepolia', {}).then(() => false, (e) => e.broadcast === 'not_sent'));
check('no agent key in the ledger or in any result', !fs.readFileSync(path.join(dir, 'ledger.jsonl'), 'utf8').includes(agentKey.slice(2)) && !JSON.stringify([r1, rn, notMember, wrongRole, approve, sr.describe()]).includes(agentKey.slice(2)));

/* ================= red team S regressions ================= */
const ok = (to, sel, value) => (to === lc(USDC) && sel === '0xa9059cbb') || (sel === '0x' && value > 0n) || 2;
chain.state.roles.allow = ok;
raws = chain.state.raw.length;
// S-A1 / S-A7: a key that starts with 0x must be the full 32-byte key; a label has at most 31 characters
check('S-A1: LEEWAY_SAFE_ROLE_KEY="0xdead" is a configuration error (never a mis-sized key that throws at spend time)', signerConfig({ ...base, LEEWAY_SAFE_ROLE_KEY: '0xdead' }).errors.some((e) => /full 32-byte key/.test(e)) && roleKeyOf('0xdead') === null && await executeTx(ctxFor(createSigner(signerConfig({ ...base, LEEWAY_SAFE_ROLE_KEY: '0xdead' }), deps)), { chain: 'base-sepolia', to: USDC, data: transferData(MERCHANT, u(1)) }).then((r) => r.status === 'blocked', (e) => /signer configuration is invalid/.test(e.message)));
check('S-A7: a 32-character label is refused, 31 accepted (the Roles SDK encodes at most 31 bytes)', signerConfig({ ...base, LEEWAY_SAFE_ROLE_KEY: 'a'.repeat(32) }).errors.length > 0 && signerConfig({ ...base, LEEWAY_SAFE_ROLE_KEY: 'a'.repeat(31) }).errors.length === 0 && roleKeyOf('a'.repeat(32)) === null && roleLabel(roleKeyOf('a'.repeat(31))) === 'a'.repeat(31));
// S-A2: the Safe never pays the agent's own key, itself or the modifier through the role
const selfUsdc = await executeTx(ctxFor(sr), { chain: 'base-sepolia', to: USDC, data: transferData(member, u(5)) });
const selfFrom = await executeTx(ctxFor(sr), { chain: 'base-sepolia', to: USDC, data: '0x23b872dd' + lc(SAFE).slice(2).padStart(64, '0') + lc(member).slice(2).padStart(64, '0') + u(5).toString(16).padStart(64, '0') });
const toModifierUsdc = await executeTx(ctxFor(sr), { chain: 'base-sepolia', to: USDC, data: transferData(MODIFIER, u(1)) });
const toSafeUsdc = await executeTx(ctxFor(sr), { chain: 'base-sepolia', to: USDC, data: transferData(SAFE, u(1)) });
const selfNative = await executeTx(ctxFor(sr), { chain: 'base-sepolia', to: member, valueWei: 10n ** 15n });
check('S-A2: USDC transfer / transferFrom to the member key, to the modifier or to the Safe are refused before the dry run; nothing sent', selfUsdc.status === 'blocked' && /own member key/.test(selfUsdc.reason) && selfFrom.status === 'blocked' && /own member key/.test(selfFrom.reason) && toModifierUsdc.status === 'blocked' && /Roles modifier/.test(toModifierUsdc.reason) && toSafeUsdc.status === 'blocked' && /Safe itself/.test(toSafeUsdc.reason) && chain.state.raw.length === raws, [selfUsdc.reason, selfFrom.reason, toModifierUsdc.reason, toSafeUsdc.reason].join(' | ').slice(0, 300));
check('S-A2: a plain native top-up of the member key (gas) is parked for a human, never automatic', selfNative.status === 'pending_approval' && (selfNative.reasons || []).some((r) => /gas top-up/.test(r)) && chain.state.raw.length === raws, `${selfNative.status} ${(selfNative.reasons || []).join('; ').slice(0, 120)}`);
// S-A3: only calldata whose dry run passed and that led nowhere else is sendable
{
  const fresh = createSigner(signerConfig(base), deps);
  chain.state.roles.allow = () => 2;
  const refused = await fresh.plan(ctxFor(fresh), 'base-sepolia', { to: USDC, data: transferData(MERCHANT, u(1)), valueWei: 0n });
  chain.state.roles.allow = ok;
  const outer = execWithRoleData({ to: USDC, value: 0n, data: transferData(MERCHANT, u(1)), roleKey: lc(ROLE) });
  const sentRefused = await fresh.sendTransaction('base-sepolia', { to: MODIFIER, data: outer, valueWei: 0n }).then(() => 'sent', (e) => e.broadcast);
  const denied2 = await executeTx(ctxFor(fresh), { chain: 'base-sepolia', to: USDC, data: transferData(BAD, u(2)) });
  const sentDenied = await fresh.sendTransaction('base-sepolia', { to: MODIFIER, data: execWithRoleData({ to: USDC, value: 0n, data: transferData(BAD, u(2)), roleKey: lc(ROLE) }), valueWei: 0n }).then(() => 'sent', (e) => e.broadcast);
  const parked = await executeTx(ctxFor(fresh), { chain: 'base-sepolia', to: MERCHANT, valueWei: 9n * 10n ** 15n });
  const sentParked = await fresh.sendTransaction('base-sepolia', { to: MODIFIER, data: execWithRoleData({ to: MERCHANT, value: 9n * 10n ** 15n, data: '0x', roleKey: lc(ROLE) }), valueWei: 0n }).then(() => 'sent', (e) => e.broadcast);
  check('S-A3: calldata whose dry run the modifier refused, a policy-denied plan and a parked plan are not sendable (discarded)', Boolean(refused.refused) && sentRefused === 'not_sent' && denied2.status === 'blocked' && sentDenied === 'not_sent' && parked.status === 'pending_approval' && sentParked === 'not_sent' && chain.state.raw.length === raws, [sentRefused, denied2.status, sentDenied, parked.status, sentParked].join(' '));
}
// S-A4: the wiring is read again right before signing
{
  const fresh = createSigner(signerConfig(base), deps);
  const p = await fresh.plan(ctxFor(fresh), 'base-sepolia', { to: USDC, data: transferData(MERCHANT, u(1)), valueWei: 0n });
  chain.state.roles.enabledOnSafe = false;
  const sent = await fresh.sendTransaction('base-sepolia', { to: MODIFIER, data: p.data, valueWei: 0n }).then(() => 'sent', (e) => `${e.broadcast}: ${e.message}`);
  chain.state.roles.enabledOnSafe = true;
  const again = await fresh.sendTransaction('base-sepolia', { to: MODIFIER, data: p.data, valueWei: 0n }).then(() => 'sent', (e) => e.broadcast);
  check('S-A4: a modifier disabled between the plan and the send refuses the send, and that plan is forgotten', /^not_sent: refused right before signing/.test(sent) && again === 'not_sent' && chain.state.raw.length === raws, `${sent.slice(0, 100)} · ${again}`);
}
// plans expire
{
  let t = 1_700_000_000_000;
  const clock = createSigner(signerConfig(base), { ...deps, now: () => t });
  const p = await clock.plan(ctxFor(clock), 'base-sepolia', { to: USDC, data: transferData(MERCHANT, u(1)), valueWei: 0n });
  t += 11 * 60_000;
  const late = await clock.sendTransaction('base-sepolia', { to: MODIFIER, data: p.data, valueWei: 0n }).then(() => 'sent', (e) => e.broadcast);
  const p2 = await clock.plan(ctxFor(clock), 'base-sepolia', { to: USDC, data: transferData(MERCHANT, u(1)), valueWei: 0n });
  t += 60_000;
  const fresh = await clock.sendTransaction('base-sepolia', { to: MODIFIER, data: p2.data, valueWei: 0n }).then(() => 'sent', (e) => e.broadcast);
  check('a plan older than ten minutes is not sendable; a fresh one is', Boolean(p.data) && late === 'not_sent' && fresh === 'sent' && chain.state.raw.length === raws + 1, `${late} ${fresh}`);
  raws = chain.state.raw.length;
}
// S-A5
check('S-A5: ModuleTransactionFailed() is decoded as the inner call failing in the Safe', /ModuleTransactionFailed \(the inner call failed in the Safe\)/.test(rolesRefusal(toFunctionSelector('ModuleTransactionFailed()'))), rolesRefusal(toFunctionSelector('ModuleTransactionFailed()')));
// S-A11: the modifier's identity
{
  chain.state.roles.mastercopy = '0x9646fdad06d3e24444381f44362a3b0eb343d337';
  const dep = await executeTx(ctxFor(sr), { chain: 'base-sepolia', to: USDC, data: transferData(MERCHANT, u(1)) });
  const w1 = await sr.check('base-sepolia');
  chain.state.roles.mastercopy = '0x' + '77'.repeat(20);
  const unknown = await executeTx(ctxFor(sr), { chain: 'base-sepolia', to: USDC, data: transferData(MERCHANT, u(1)) });
  const w2 = await sr.check('base-sepolia');
  chain.state.roles.deployed = false;
  const none = await executeTx(ctxFor(sr), { chain: 'base-sepolia', to: USDC, data: transferData(MERCHANT, u(1)) });
  chain.state.roles.deployed = true; chain.state.roles.mastercopy = ROLES_MASTERCOPY;
  const w3 = await sr.check('base-sepolia');
  check('S-A11: a proxy of the deprecated Roles 2.1.0 is refused (doctor warns); no code is refused; an unknown mastercopy spends but doctor warns; the Roles v2 contract passes without a warning', dep.status === 'blocked' && /deprecated/.test(dep.reason) && w1.warnings.some((w) => /deprecated/.test(w)) && none.status === 'blocked' && /no contract is deployed/.test(none.reason) && unknown.status === 'sent' && w2.warnings.some((w) => /not of the Roles v2 contract/.test(w)) && w3.warnings.length === 0 && w3.mastercopy === ROLES_MASTERCOPY, `${dep.reason?.slice(0, 80)} · ${none.reason?.slice(0, 60)} · ${unknown.status} · ${w2.warnings[0]?.slice(0, 80)} · ${w3.warnings.join('; ')}`);
  check('describe() shows the mastercopy once read (doctor, wallet_info), never a key', sr.describe().roles_mastercopy === ROLES_MASTERCOPY && !JSON.stringify(sr.describe()).includes(agentKey.slice(4, 20)));
  raws = chain.state.raw.length;
}

console.log(failed ? `\n${failed} Zodiac Roles signer check(s) failed (${passed} passed)` : `\nall ${passed} Zodiac Roles signer checks passed`);
process.exit(failed ? 1 : 0);
