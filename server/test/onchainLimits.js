// On-chain limits (0.8): SpendPermission struct / EIP-712 / period math / call data / policy mapping,
// configuration checks, owner signature verification, the permission store, reconciliation, flag-off
// guarantees (26 tools, same outputs), and live read-only checks against Coinbase's SpendPermissionManager
// on Base Sepolia and Base (eth_call / eth_simulateV1 with state overrides: nothing is ever sent).
// Offline by default (part of `npm test`). Run: node test/onchainLimits.js [--live]   (or LEEWAY_SP_LIVE=1)
//
// Known vectors: real permissions approved on chain. The hash is what the manager itself emitted in
// SpendPermissionApproved(hash, permission), so our EIP-712 encoding is checked against the contract.
// Those vectors are only hashed (getHash is a pure function); no check depends on the current state of a
// wallet Leeway does not control. Approved / deployed / funded states come from test/fixtures/smartWallet.js:
// a deterministic counterfactual Coinbase Smart Wallet plus eth_call state overrides.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeFunctionData, toFunctionSelector, createPublicClient, http, parseAbi, keccak256, encodeAbiParameters } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { toCoinbaseSmartAccount } from 'viem/account-abstraction';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import * as OL from '../src/onchainLimits.js';
import * as FX from './fixtures/smartWallet.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const src = path.join(here, '..', 'src');
let failed = 0, skipped = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const skip = (name, why) => { console.log(`- ${name}  · skipped: ${why}`); skipped++; };
const same = (a, b) => a.start === b.start && a.end === b.end && a.spend === b.spend;
const throws = (fn, re) => { try { fn(); return false; } catch (e) { return re.test(e.message); } };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-ol-'));

/* ---------- vectors ---------- */
const V = {
  // Base Sepolia, tx 0xb219021cbb6ceeadb7e13595d56991165778318a5bd15c04d45d5d0f5c071cbf (block 67025004), native token, salt 0
  sepNative: { chainId: 84532, hash: '0xa12207d514f19af5a15c8b947cd44f0e58cfa5e34c9e30b3c5a65571c27fb8ea',
    p: { account: '0x6F442337EEba844E3a9b10B4117FEF34887dfcC6', spender: '0xA7d7A4918b7E16230AE080d6eE74B0ddfC8e11f4', token: OL.NATIVE_TOKEN, allowance: 1n, period: 3600, start: 1796326808, end: 1796413268, salt: 0n, extraData: '0x' } },
  // Base Sepolia, tx 0x1c0aea3e5a59eaec8a27605b26bdcf5dcc3edfa5e8e41182eca8082dcc0d9a81, non-zero salt
  sepSalt: { chainId: 84532, hash: '0xa9f34d0944d10529f720040055702f60780600efad288585be53e81719155602',
    p: { account: '0xF0414d6a9632fdAB1bDCFa26b4a12EE0b4c8b71F', spender: '0x1B1e470001f92315eA86cFd167267daD2a5A56BF', token: OL.NATIVE_TOKEN, allowance: 1n, period: 300, start: 1796327096, end: 1796330756, salt: 258880681780559089736912354935080081001n, extraData: '0x' } },
  // Base mainnet, tx 0x96d68fbcfba7b8120fe60559ee390a5b70f64f8c5316f90bcbb04b895bab6ae0, USDC 29.99/day
  baseUsdc: { chainId: 8453, hash: '0x8e0153fb0664cf4123484964dbf5988e9735e54de8ab32f9135b2cb099c2887e',
    p: { account: '0xb961b8c658E76Ac25CBFA31D6778D3f014686636', spender: '0xBcCC91ee27CA0dBa41A166440AcAFE9dAd13c0eA', token: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', allowance: 29990000n, period: 86400, start: 1796327374, end: 1796332774, salt: 22185156689059936324263031336775823035611310920531652087438114527653227731914n, extraData: '0x' } },
};

/* ---------- struct + EIP-712 ---------- */
check('typehash equals the on-chain SPEND_PERMISSION_TYPEHASH', OL.SPEND_PERMISSION_TYPEHASH === '0xc9fa0f0252014cf89ab0539e3bb3adcb76f93e6bb6494e8cc61c14e2761ee2e4');
for (const [name, v] of Object.entries(V)) {
  const h = OL.permissionHash(OL.buildPermission(v.p), v.chainId);
  check(`EIP-712 hash matches the manager's emitted hash (${name}, chain ${v.chainId})`, h === v.hash, h);
}
check('same permission hashes differently per chain (domain chainId)', OL.permissionHash(OL.buildPermission(V.sepNative.p), 8453) !== V.sepNative.hash);
const td = OL.typedData(OL.buildPermission(V.baseUsdc.p), 8453, { json: true });
check('typed data: domain is "Spend Permission Manager" v1 at the manager address', td.domain.name === 'Spend Permission Manager' && td.domain.version === '1' && td.domain.chainId === 8453 && td.domain.verifyingContract === OL.SPEND_PERMISSION_MANAGER);
check('typed data JSON is wallet-ready (EIP712Domain listed, bigints as strings)', td.primaryType === 'SpendPermission' && td.types.EIP712Domain.length === 4 && td.message.allowance === '29990000' && typeof td.message.salt === 'string' && !!JSON.stringify(td));
check('field order matches the Solidity struct', td.types.SpendPermission.map((f) => `${f.type} ${f.name}`).join(',') === OL.SPEND_PERMISSION_TYPE.slice(16, -1));

const ok = { account: FX.FIXTURE_WALLET, spender: '0x1111111111111111111111111111111111111111', token: OL.NATIVE_TOKEN, allowance: 5n, period: 60, start: 100, end: 200 };
check('validation: zero allowance rejected', throws(() => OL.buildPermission({ ...ok, allowance: 0n }), /allowance/));
check('validation: zero period rejected', throws(() => OL.buildPermission({ ...ok, period: 0 }), /period/));
check('validation: start >= end rejected', throws(() => OL.buildPermission({ ...ok, start: 200 }), /start/));
check('validation: bad address rejected', throws(() => OL.buildPermission({ ...ok, spender: '0x123' }), /spender/));
check('validation: uint160 overflow rejected', throws(() => OL.buildPermission({ ...ok, allowance: 2n ** 160n }), /range/));
check('validation: spender == account rejected', throws(() => OL.buildPermission({ ...ok, spender: ok.account }), /spender/));

/* ---------- period math (contract semantics; examples from docs/SpendPermissionAccounting.md) ---------- */
const P = OL.buildPermission({ ...ok, allowance: 100n, period: 100, start: 0, end: 1000 });
const at = (t, last) => OL.currentPeriod(P, t, last);
check('period: t=0 → [0, 100)', same(at(0), { start: 0, end: 100, spend: 0n }));
check('period: mid-period stays in the same window', at(50).start === 0 && at(99).end === 100);
check('period: t=start+period rolls to the next window', at(100).start === 100 && at(100).end === 200);
check('period: t=150 → [100, 200) as in the accounting doc', at(150).start === 100 && at(150).end === 200);
const clipped2 = OL.buildPermission({ ...ok, period: 100, start: 10, end: 250 });
const clipped = OL.buildPermission({ ...ok, period: 100, start: 0, end: 250 });
check('period: last window is clipped to end', same(OL.currentPeriod(clipped, 220), { start: 200, end: 250, spend: 0n }));
check('period: before start throws (BeforeSpendPermissionStart)', throws(() => OL.currentPeriod(clipped2, 9), /starts/));
check('period: t == end throws (end is exclusive)', throws(() => at(1000), /ended/));
check('period: last spend counts while its window is open', at(50, { start: 0, end: 100, spend: 25n }).spend === 25n);
check('period: last spend resets once its window closed', at(150, { start: 0, end: 100, spend: 25n }).spend === 0n);
const ex = OL.worstCaseExposure(P, 150, { start: 100, end: 200, spend: 25n });
check('exposure: remaining now + allowance × later windows', ex.currentRemaining === 75n && ex.laterPeriods === 8 && ex.total === 875n, `${ex.total}`);
// the 0.8 defaults: daily periods, 7-day term from UTC midnight
const day = OL.permissionFromPolicy({ policy: { dailyLimitUsd: 50, hardCapUsd: 500 }, account: ok.account, spender: ok.spender, now: Date.UTC(2026, 11, 3, 23, 59) / 1000 });
check('period (1 day, 7 days): 23:59 UTC is still day 1, resets at 00:00 UTC', OL.currentPeriod(day, Date.UTC(2026, 11, 3, 23, 59) / 1000).end === Date.UTC(2026, 11, 4) / 1000);
check('period (1 day, 7 days): day 7 is the last window, then it has ended', OL.currentPeriod(day, Date.UTC(2026, 11, 9, 12) / 1000).start === Date.UTC(2026, 11, 9) / 1000 && throws(() => OL.currentPeriod(day, Date.UTC(2026, 11, 10) / 1000), /ended/));
check('exposure (1 day, 7 days): at most 7 × 50 USDC over the whole term', OL.worstCaseExposure(day, day.start).total === 350_000000n);

/* ---------- policy mapping ---------- */
const now = Date.UTC(2026, 11, 3, 15, 30) / 1000;
const mp = OL.permissionFromPolicy({ policy: { dailyLimitUsd: 50, hardCapUsd: 500 }, chain: 'base-sepolia', account: ok.account, spender: ok.spender, now });
check('policy → permission: $50/day → 50 USDC (6 dp) per 86400s', mp.allowance === 50_000000n && mp.period === 86400 && mp.token === OL.SP_CHAINS['base-sepolia'].tokens.USDC[0]);
check('policy → permission: start at UTC midnight (same days as the ledger), end = start + 7 days (default)', mp.start === Date.UTC(2026, 11, 3) / 1000 && mp.end - mp.start === 7 * 86400);
check('policy → permission: capped by the hard cap', OL.permissionFromPolicy({ policy: { dailyLimitUsd: 900, hardCapUsd: 500 }, account: ok.account, spender: ok.spender, now }).allowance === 500_000000n);
check('policy → permission: fractional limit ($12.5/day) maps exactly', OL.permissionFromPolicy({ policy: { dailyLimitUsd: 12.5, hardCapUsd: 500 }, account: ok.account, spender: ok.spender, now }).allowance === 12_500000n);
check('policy → permission: ETH needs an explicit allowance (no USD guess)', throws(() => OL.permissionFromPolicy({ policy: { dailyLimitUsd: 50 }, token: 'ETH', account: ok.account, spender: ok.spender, now }), /stablecoin/));
check('policy → permission: explicit ETH allowance in token units', OL.permissionFromPolicy({ policy: {}, token: 'ETH', allowance: '0.01', account: ok.account, spender: ok.spender, now }).allowance === 10n ** 16n);
check('policy → permission: renewal starts exactly when the current one ends', OL.permissionFromPolicy({ policy: { dailyLimitUsd: 50, hardCapUsd: 500 }, account: ok.account, spender: ok.spender, start: mp.end, now }).start === mp.end);

/* ---------- configuration ---------- */
const cfg = OL.spConfig({ LEEWAY_ACCOUNT: 'smart', LEEWAY_SP_ACCOUNT: ok.account, LEEWAY_SP_FILE: path.join(tmp, 'sp.json') });
check('config defaults: base-sepolia, USDC, 1-day period, 7 days, 48h reminder, approval fallback, smart mode, leeway.icu signing page', cfg.accountMode === 'smart' && !cfg.allowEoa && cfg.chain === 'base-sepolia' && cfg.token === 'USDC' && cfg.period === 86400 && cfg.days === 7 && cfg.renewHours === 48 && cfg.fallback === 'approval' && cfg.permitUrl === 'https://leeway.icu/permit.html');
check('config: every default is configurable', (() => { const c = OL.spConfig({ LEEWAY_ACCOUNT: 'smart', LEEWAY_SP_CHAIN: 'base', LEEWAY_SP_PERIOD: '3600', LEEWAY_SP_DAYS: '3', LEEWAY_SP_RENEW_HOURS: '12', LEEWAY_SP_FALLBACK: 'block', LEEWAY_SP_PERMIT_URL: 'https://x.test/p.html' }); return c.chainId === 8453 && c.period === 3600 && c.days === 3 && c.renewHours === 12 && c.fallback === 'block' && c.permitUrl === 'https://x.test/p.html'; })());
check('config: smart account mode only by default; EOA mode needs LEEWAY_SP_ALLOW_EOA=1', throws(() => OL.spConfig({}), /smart account mode/) && throws(() => OL.spConfig({ LEEWAY_ACCOUNT: 'eoa' }), /LEEWAY_SP_ALLOW_EOA=1/) && OL.spConfig({ LEEWAY_SP_ALLOW_EOA: '1' }).accountMode === 'eoa' && OL.spConfig({ LEEWAY_ACCOUNT: 'smart' }).accountMode === 'smart');
check('config: tokens other than USDC are refused for now', throws(() => OL.spConfig({ LEEWAY_SP_TOKEN: 'ETH' }), /USDC only/));
check('config: unknown chain, bad period, bad fallback refused', throws(() => OL.spConfig({ LEEWAY_SP_CHAIN: 'ethereum' }), /not supported/) && throws(() => OL.spConfig({ LEEWAY_SP_PERIOD: '0' }), /not valid/) && throws(() => OL.spConfig({ LEEWAY_SP_FALLBACK: 'escalate' }), /not valid/));
const pol = { dailyLimitUsd: 50, hardCapUsd: 500 };
check('config check: the mapped permission matches', OL.checkPermissionConfig(mp, { cfg, spender: ok.spender, policy: pol }).length === 0);
const probs = (over) => OL.checkPermissionConfig(OL.buildPermission({ ...mp, ...over }), { cfg, spender: ok.spender, policy: pol }).join(' | ');
check('config check: other owner wallet', /configured owner wallet/.test(probs({ account: '0x3333333333333333333333333333333333333333' })));
check('config check: other spender', /not this agent/.test(probs({ spender: '0x4444444444444444444444444444444444444444' })));
check('config check: other token', /is not USDC/.test(probs({ token: OL.NATIVE_TOKEN })));
check('config check: other period', /period/.test(probs({ period: 3600 })));
check('config check: start not at midnight, or longer than 7 days', /midnight/.test(probs({ start: mp.start + 60 })) && /days/.test(probs({ end: mp.end + 86400 })));
check('config check: allowance above min(daily limit, hard cap)', /above min/.test(probs({ allowance: 51_000000n })));
check('config check: extraData must be empty', /extraData/.test(probs({ extraData: '0x01' })));

/* ---------- owner signature (offline: an EOA account; smart wallets in the live part) ---------- */
const ownerKey = privateKeyToAccount(generatePrivateKey());
const eoaPerm = OL.buildPermission({ ...mp, account: ownerKey.address });
const goodSig = await ownerKey.signTypedData(OL.typedData(eoaPerm, 84532));
check('signature: valid EIP-712 signature of the account verifies', (await OL.verifyPermissionSignature({ permission: eoaPerm, chainId: 84532, signature: goodSig })).valid);
const wrongSigner = await privateKeyToAccount(generatePrivateKey()).signTypedData(OL.typedData(eoaPerm, 84532));
check('signature: wrong signer is rejected', !(await OL.verifyPermissionSignature({ permission: eoaPerm, chainId: 84532, signature: wrongSigner })).valid);
check('signature: same signature, different parameters (allowance) is rejected', !(await OL.verifyPermissionSignature({ permission: { ...eoaPerm, allowance: eoaPerm.allowance + 1n }, chainId: 84532, signature: goodSig })).valid);
check('signature: same signature, other chain (domain) is rejected', !(await OL.verifyPermissionSignature({ permission: eoaPerm, chainId: 8453, signature: goodSig })).valid);
check('signature: a smart-wallet signature is never accepted without an RPC to check it', /needs an RPC/.test((await OL.verifyPermissionSignature({ permission: eoaPerm, chainId: 84532, signature: '0x' + 'ab'.repeat(200) })).reason));
check('signature: garbage rejected', !(await OL.verifyPermissionSignature({ permission: eoaPerm, chainId: 84532, signature: 'nope' })).valid);

/* ---------- permission store ---------- */
const file = path.join(tmp, 'sp.json');
const ecfg = { ...cfg, account: ownerKey.address, file };
OL.writeStore(file, OL.serializePermission(eoaPerm, { chain: 'base-sepolia' }));
let threw = await OL.storeSignature({ file, signature: wrongSigner, client: null, cfg: ecfg, spender: ok.spender, policy: pol }).then(() => null, (e) => e.message);
check('store-signature: wrong signer refused, nothing written', /rejected/.test(threw) && !OL.loadStore(file).signature);
threw = await OL.storeSignature({ file, signature: goodSig, client: null, cfg: { ...ecfg, period: 3600 }, spender: ok.spender, policy: pol }).then(() => null, (e) => e.message);
check('store-signature: valid signature but permission not matching the configuration refused', /does not match the configuration/.test(threw) && !OL.loadStore(file).signature);
const stored = await OL.storeSignature({ file, signature: goodSig, client: null, cfg: ecfg, spender: ok.spender, policy: pol });
check('store-signature: valid signature stored with how it was checked', stored.slot === 'permission' && stored.method === 'ecdsa' && OL.loadStore(file).signature === goodSig && stored.hash === OL.permissionHash(eoaPerm, 84532));
const nextPerm = OL.buildPermission({ ...eoaPerm, start: eoaPerm.end, end: eoaPerm.end + 7 * 86400, salt: 2n });
const nextSig = await ownerKey.signTypedData(OL.typedData(nextPerm, 84532));
OL.writeStore(file, { ...JSON.parse(fs.readFileSync(file, 'utf8')), next: { permission: OL.serializePermission(nextPerm).permission } });
const st2 = await OL.storeSignature({ file, signature: nextSig, client: null, cfg: ecfg, spender: ok.spender, policy: pol });
check('store-signature: a renewal signature goes to the renewal slot', st2.slot === 'next' && OL.loadStore(file, eoaPerm.end - 1).next?.signature === nextSig);
check('store: before the end the current permission is in force', OL.loadStore(file, eoaPerm.end - 1).permission.start === eoaPerm.start);
check('store: at the end the signed renewal takes over', (() => { const s = OL.loadStore(file, eoaPerm.end); return s.promoted && s.permission.start === nextPerm.start && s.signature === nextSig; })());
check('store: no file → null', OL.loadStore(path.join(tmp, 'none.json')) === null);

/* ---------- signing link, revoke calls ---------- */
const link = OL.permitLink(mp, cfg);
const q = new URLSearchParams(link.split('#')[1]);
check('permit link: whole permission in the URL fragment (never sent to the server), with its hash', link.startsWith('https://leeway.icu/permit.html#') && q.get('account') === mp.account && q.get('allowance') === '50000000' && q.get('period') === '86400' && q.get('salt') === '0' && q.get('hash') === OL.permissionHash(mp, 84532) && q.get('chainId') === '84532');
check('permit link: rebuilding the permission from the fragment gives the same hash', OL.permissionHash(OL.buildPermission(Object.fromEntries(['account', 'spender', 'token', 'allowance', 'period', 'start', 'end', 'salt', 'extraData'].map((k) => [k, q.get(k)]))), 84532) === q.get('hash'));
const rc = OL.ownerRevokeCalls(mp);
check('owner revoke: wallet call to the manager with revoke(permission); EOA-owner tx to the account', rc.wallet_call.to === OL.SPEND_PERMISSION_MANAGER && rc.wallet_call.data.startsWith('0x78792f76') && rc.wallet_call.from === mp.account && rc.eoa_owner_tx.to === mp.account);

/* ---------- renewal, reconciliation, summary ---------- */
check('renewal: due 48h before the end, not before', !OL.renewalInfo(mp, mp.end - 49 * 3600, cfg).due && OL.renewalInfo(mp, mp.end - 47 * 3600, cfg).due && OL.renewalInfo(mp, mp.end, cfg).expired);
const st = { period: { start: mp.start, end: mp.start + 86400, spend: 7_000000n } };
const h = OL.permissionHash(mp, 84532);
const e = (usd, t, perm = h) => ({ at: new Date(t * 1000).toISOString(), funding: { permission: perm, pulled: String(usd * 1e6) } });
check('reconcile: pulls in this period under this permission are summed', OL.reconcile(st, [e(3, mp.start + 10), e(4, mp.start + 20), e(9, mp.start - 10), e(5, mp.start + 30, '0xother')], h).ok);
check('reconcile: an on-chain pull the ledger does not know is a mismatch', !OL.reconcile(st, [e(3, mp.start + 10)], h).ok && OL.reconcile(st, [e(3, mp.start + 10)], h).diff === 4_000000n);
const sum = OL.summarize({ cfg, store: { permission: mp, signature: '0x01' }, status: { ok: true, approved: true, revoked: false, hashMatches: true, managerIsOwner: true, hash: h, period: st.period, remaining: 43_000000n, spendable: 43_000000n, exposure: OL.worstCaseExposure(mp, mp.start + 100, st.period) }, recon: OL.reconcile(st, [e(7, mp.start + 1)], h), now: mp.start + 100 });
check('summary: allowance, spent, left, reset, expiry, exposure, ledger match', sum.state === 'active' && sum.allowance === '50' && sum.spent === '7' && sum.remaining === '43' && sum.periodEnd === mp.start + 86400 && sum.end === mp.end && sum.exposure === '343' && sum.reconcile.ok && !sum.warnings.length, sum.lines.join(' | '));
check('summary: missing permission explains what to do', /onchain-limits init/.test(OL.summarize({ cfg, store: null }).lines[0]));
check('summary: signed, not registered yet, is not a warning', OL.summarize({ cfg, store: { permission: mp, signature: '0x01' }, status: { ok: false, approved: false, revoked: false, hashMatches: true, period: { ...st.period, spend: 0n }, remaining: mp.allowance, spendable: 0n }, now: mp.start + 100 }).state === 'signed');

/* ---------- call data ---------- */
const bp = OL.buildPermission(V.baseUsdc.p);
const sc = OL.buildSpendCall(bp, 1_500000n);
const dec = decodeFunctionData({ abi: OL.MANAGER_ABI, data: sc.data });
check('spend call: to manager, selector 0x415a9735, round-trips', sc.to === OL.SPEND_PERMISSION_MANAGER && sc.data.startsWith('0x415a9735') && dec.functionName === 'spend' && dec.args[1] === 1_500000n && dec.args[0].salt === bp.salt && sc.value === 0n);
check('approveWithSignature call: selector 0xb9ffc8e1', OL.buildApproveWithSignatureCall(bp, '0x1234').data.startsWith('0xb9ffc8e1'));
check('revokeAsSpender call: selector 0xb2c2b019', OL.buildRevokeAsSpenderCall(bp).data.startsWith('0xb2c2b019'));
const setupNew = decodeFunctionData({ abi: OL.SMART_WALLET_ABI, data: OL.buildOwnerSetupCall(bp, { managerIsOwner: false }).data });
const setupOld = decodeFunctionData({ abi: OL.SMART_WALLET_ABI, data: OL.buildOwnerSetupCall(bp, { managerIsOwner: true }).data });
check('owner setup: executeBatch(addOwnerAddress(manager), approve) when manager is not an owner', setupNew.functionName === 'executeBatch' && setupNew.args[0].length === 2 && setupNew.args[0][0].data.startsWith(toFunctionSelector('function addOwnerAddress(address)')) && setupNew.args[0][1].data.startsWith('0x33211c30'));
check('owner setup: only approve when the manager already is an owner', setupOld.args[0].length === 1);
check('owner revoke: execute(manager, revoke) sent to the account', OL.buildOwnerRevokeCall(bp).to === bp.account);
check('spend value overflow rejected', throws(() => OL.buildSpendCall(bp, 2n ** 160n), /range/));
const stc = { ok: true, remaining: 10n, accountBalance: 5n, period: { end: 1 } };
check('preflight: over allowance blocked, over balance blocked, in range ok', !OL.checkSpend(stc, 11n).ok && !OL.checkSpend(stc, 6n).ok && OL.checkSpend(stc, 5n).ok && !OL.checkSpend({ ok: false, reason: 'x' }, 1n).ok);
check('transfer calldata round-trips', (() => { const t = OL.decodeTransfer(OL.buildTransferCall(OL.SP_CHAINS.base.tokens.USDC[0], ok.spender, 42n).data); return t.value === 42n && t.to === ok.spender; })());

/* ---------- flag off = no behaviour change ---------- */
check('flag: default is off', OL.onchainLimitsMode({}) === 'off' && OL.onchainLimitsMode({ LEEWAY_ONCHAIN_LIMITS: 'off' }) === 'off');
check('flag: spend-permissions turns it on', OL.onchainLimitsMode({ LEEWAY_ONCHAIN_LIMITS: 'Spend-Permissions' }) === 'spend-permissions');
check('flag: unknown value is an error, not silently on', throws(() => OL.onchainLimitsMode({ LEEWAY_ONCHAIN_LIMITS: 'kernel' }), /not supported/));
// with the flag off nothing loads the 0.8 modules: no static import anywhere outside them, and every
// dynamic import sits behind a flag check (behaviour checked below and in test/onchainExec.js)
const mine = new Set(['onchainLimits.js', 'onchainLimitsCli.js', 'onchainFunding.js']);
const others = fs.readdirSync(src).filter((f) => f.endsWith('.js') && !mine.has(f));
const staticImporters = others.filter((f) => /^import [^\n]*['"]\.\/onchain(Limits|LimitsCli|Funding)\.js['"]/m.test(fs.readFileSync(path.join(src, f), 'utf8')));
const lazy = others.filter((f) => /import\('\.\/onchain(Limits|LimitsCli|Funding)\.js'\)/.test(fs.readFileSync(path.join(src, f), 'utf8'))).sort();
const idx = fs.readFileSync(path.join(src, 'index.js'), 'utf8');
check('flag: no static import of the 0.8 modules outside them', staticImporters.length === 0, staticImporters.join());
// verified.js (Leeway Verified issuer) loads it only behind the flag; verified-verify.js (the standalone verifier, never
// part of the server path) only to hash a permission a statement discloses
check('flag: lazy imports only in index (own subcommand), execute, console, telegram, tools, Leeway Verified', lazy.join() === 'console.js,execute.js,index.js,telegram.js,tools.js,verified-verify.js,verified.js' && /if \(!onchainLimitsOn\(env\)\) return[^\n]*\n\s*const \{[^}]*\} = await import\('\.\/onchainLimits\.js'\)/.test(fs.readFileSync(path.join(src, 'verified.js'), 'utf8')) && /case 'onchain-limits'[\s\S]{0,200}await import\('\.\/onchainLimitsCli\.js'\)/.test(idx), lazy.join());
for (const f of ['execute.js', 'console.js', 'telegram.js', 'profiles.js']) check(`flag: ${f} reads the flag the same way (off, false, 0, empty = off)`, fs.readFileSync(path.join(src, f), 'utf8').includes("!['', 'off', 'false', '0'].includes("));
check('flag: tools.js reads it through profiles.js (the same helper decides which profiles list the tools)', /const OL_ON = onchainLimitsOn\(process\.env\)/.test(fs.readFileSync(path.join(src, 'tools.js'), 'utf8')));
const { runCli } = await import('../src/onchainLimitsCli.js');
const logs = []; const orig = console.log; console.log = (...a) => logs.push(a.join(' '));
const rcli = await runCli(['status'], {});
console.log = orig;
check('flag off: `onchain-limits status` only explains how to turn it on', rcli === 0 && /are off/.test(logs.join('\n')));

// The same server and state files under three flag settings: tool definitions and the outputs of the
// deterministic tools must be identical; the flag on adds exactly two tools.
async function serverView(extra) {
  const env = { ...process.env, LEEWAY_LEDGER: path.join(tmp, 'ledger.json'), LEEWAY_SESSIONS: path.join(tmp, 'sessions.json'), LEEWAY_APPROVALS: path.join(tmp, 'approvals.json'), LEEWAY_GRANTS: path.join(tmp, 'grants.json'), LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_APPROVAL_WEBHOOK: '', LEEWAY_AGENT_KEY_FILE: path.join(tmp, 'none.json'), LEEWAY_AGENT_KEY: '', LEEWAY_SP_FILE: path.join(tmp, 'sp-server.json'), LEEWAY_OWNER_KEY_FILE: path.join(tmp, 'owner.json'), LEEWAY_OWNER_PUBKEY: '', ...extra };
  for (const [k, v] of Object.entries(env)) if (v === undefined) delete env[k];
  const c = new Client({ name: 'leeway-ol-test', version: '0.0.1' });
  await c.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(src, 'index.js')], env, stderr: 'ignore' }));
  try {
    const tools = (await c.listTools()).tools;
    const out = {};
    for (const [name, args] of [['policy_check', { value_usd: 5, merchant: 'api.example.com' }], ['policy_check', { value_usd: 0.5, recipient: '0x2222222222222222222222222222222222222222' }], ['verify_ledger', {}], ['list_grants', {}], ['list_approvals', {}], ['wallet_info', {}], ['approval_status', { approval_id: 'ABCDEF' }]]) {
      const r = await c.callTool({ name, arguments: args });
      out[`${name} ${JSON.stringify(args)}`] = r.content?.[0]?.text;
    }
    return { tools: Object.fromEntries(tools.map((t) => [t.name, JSON.stringify(t)])), out };
  } finally { await c.close(); }
}
// tools registered with the flag off (the two on-chain limit tools come on top with the flag on)
const BASE_TOOLS = 36;
try {
  const unset = await serverView({ LEEWAY_ONCHAIN_LIMITS: undefined });
  const off = await serverView({ LEEWAY_ONCHAIN_LIMITS: 'off' });
  const on = await serverView({ LEEWAY_ONCHAIN_LIMITS: 'spend-permissions', LEEWAY_SP_ACCOUNT: ok.account });
  const names = (v) => Object.keys(v.tools).sort();
  check(`flag off: ${BASE_TOOLS} tools`, names(off).length === BASE_TOOLS && names(unset).join() === names(off).join(), `${names(off).length} tools`);
  check('flag off = flag unset: identical tool definitions and outputs', JSON.stringify(unset) === JSON.stringify(off));
  check('flag on: exactly two more tools (onchain_limits, revoke_onchain_permission)', names(on).filter((n) => !off.tools[n]).join() === 'onchain_limits,revoke_onchain_permission' && names(on).length === BASE_TOOLS + 2, names(on).filter((n) => !off.tools[n]).join());
  check(`flag on: the ${BASE_TOOLS} existing tool definitions are unchanged`, names(off).every((n) => on.tools[n] === off.tools[n]));
  check('flag on: outputs of the read tools are unchanged', JSON.stringify(on.out) === JSON.stringify(off.out), Object.keys(off.out).filter((k) => on.out[k] !== off.out[k]).join());
} catch (err) { check('flag: MCP server starts with and without the flag', false, err.message); }

// doctor: no on-chain rows with the flag off; with it on (no permission yet) a row that says what to do
{
  const { doctor } = await import('../src/console.js');
  const run = async (extra) => { const out = []; await doctor({ env: { LEEWAY_EXECUTION: 'off', LEEWAY_SP_FILE: path.join(tmp, 'none.json'), ...extra }, out: (l) => out.push(l) }); return out.join('\n'); };
  const d0 = await run({});
  const d1 = await run({ LEEWAY_ONCHAIN_LIMITS: 'spend-permissions', LEEWAY_SP_ACCOUNT: ok.account, LEEWAY_SP_ALLOW_EOA: '1' });
  const d2 = await run({ LEEWAY_ONCHAIN_LIMITS: 'spend-permissions', LEEWAY_SP_ACCOUNT: ok.account, LEEWAY_ACCOUNT: 'eoa' });
  check('doctor, flag on in EOA mode without LEEWAY_SP_ALLOW_EOA: blocked with the fix', /on-chain limits need smart account mode/.test(d2) && /LEEWAY_SP_ALLOW_EOA=1/.test(d2));
  check('doctor, flag off: no on-chain rows', !/on-chain/.test(d0));
  check('doctor, flag on: on-chain row with the next step', /on-chain limits\s+no permission yet/.test(d1) && /onchain-limits init/.test(d1));
}

/* ---------- live, read-only (opt-in) ---------- */
const live = process.argv.includes('--live') || process.env.LEEWAY_SP_LIVE === '1';
async function probe(rpc) {
  const c = createPublicClient({ transport: http(rpc, { timeout: 12_000, retryCount: 1 }) });
  try { await c.getChainId(); return c; } catch (err) { return { err: String(err.shortMessage || err.message).split('\n')[0] }; }
}
const ERC20 = parseAbi(['function decimals() view returns (uint8)', 'function symbol() view returns (string)', 'function balanceOf(address) view returns (uint256)']);
const USDC_SEP = OL.SP_CHAINS['base-sepolia'].tokens.USDC[0];
// FiatToken (USDC) keeps balances in the mapping at slot 9
const usdcBalance = (account, units) => FX.usdcBalanceOverride(USDC_SEP, account, units)[0];

// The fixture wallet: deterministic address from the official factory, deployed state from an override.
async function fixtureWalletChecks(c, name) {
  const FACTORY_ABI = parseAbi(['function getAddress(bytes[] owners, uint256 nonce) view returns (address)', 'function implementation() view returns (address)']);
  const enc = (a) => encodeAbiParameters([{ type: 'address' }], [a]);
  const predicted = await c.readContract({ address: FX.CSW_FACTORY, abi: FACTORY_ABI, functionName: 'getAddress', args: [FX.FIXTURE_OWNERS.map(enc), 0n] });
  check(`live ${name}: factory.getAddress([fixture owner, manager], 0) = the pinned fixture wallet ${FX.FIXTURE_WALLET}`, predicted === FX.FIXTURE_WALLET, predicted);
  check(`live ${name}: factory implementation is Coinbase Smart Wallet v1.1`, (await c.readContract({ address: FX.CSW_FACTORY, abi: FACTORY_ABI, functionName: 'implementation' })) === FX.CSW_IMPLEMENTATION);
  const so = FX.deployedWalletOverride();
  const W = { address: FX.FIXTURE_WALLET, abi: OL.SMART_WALLET_ABI, stateOverride: so };
  const [mOwner, oOwner, stranger, count] = await Promise.all([
    c.readContract({ ...W, functionName: 'isOwnerAddress', args: [OL.SPEND_PERMISSION_MANAGER] }),
    c.readContract({ ...W, functionName: 'isOwnerAddress', args: [FX.FIXTURE_OWNER.address] }),
    c.readContract({ ...W, functionName: 'isOwnerAddress', args: ['0x000000000000000000000000000000000000bEEF'] }),
    c.readContract({ ...W, functionName: 'ownerCount' }),
  ]);
  check(`live ${name}: fixture wallet under the deployed-state override: owners = fixture owner + manager, nobody else`, mOwner && oOwner && !stranger && count === 2n, `count ${count}`);
}

async function liveSepolia(c) {
  const m = { address: OL.SPEND_PERMISSION_MANAGER, abi: OL.MANAGER_ABI };
  const d = await c.readContract({ ...m, functionName: 'eip712Domain' });
  check('live sepolia: eip712Domain() = Spend Permission Manager / 1 / 84532 / manager', d[1] === 'Spend Permission Manager' && d[2] === '1' && d[3] === 84532n && d[4] === OL.SPEND_PERMISSION_MANAGER);
  check('live sepolia: SPEND_PERMISSION_TYPEHASH matches', (await c.readContract({ ...m, functionName: 'SPEND_PERMISSION_TYPEHASH' })) === OL.SPEND_PERMISSION_TYPEHASH);
  const real = OL.buildPermission(V.sepNative.p);
  check('live sepolia: getHash(real permission) = local hash', (await c.readContract({ ...m, functionName: 'getHash', args: [real] })) === V.sepNative.hash);
  await fixtureWalletChecks(c, 'sepolia');
  check('live sepolia: USDC token has 6 decimals', (await c.readContract({ address: USDC_SEP, abi: ERC20, functionName: 'decimals' })) === 6);

  const block = await c.getBlock();
  const nowS = Number(block.timestamp);
  const syn = OL.permissionFromPolicy({ policy: { dailyLimitUsd: 50, hardCapUsd: 500 }, chain: 'base-sepolia', account: FX.FIXTURE_WALLET, spender: '0x000000000000000000000000000000000000dEaD', now: nowS, salt: 424242n });
  check('live sepolia: getHash(USDC permission mapped from the policy) = local EIP-712 hash', (await c.readContract({ ...m, functionName: 'getHash', args: [syn] })) === OL.permissionHash(syn, 84532));
  const s = await OL.readStatus(c, syn, { chainId: 84532 });
  check('live sepolia: status of a fresh permission: hash matches, not approved, not ok', s.hashMatches && !s.approved && !s.ok && /not approved/.test(s.reason), s.reason);
  const local = OL.currentPeriod(syn, s.blockTimestamp, s.lastUpdatedPeriod);
  check('live sepolia: getCurrentPeriod on chain = local period math (1-day period from UTC midnight)', s.period && s.period.start === local.start && s.period.end === local.end && s.period.spend === 0n && s.period.start % 86400 === 0, `${s.period?.start}..${s.period?.end}`);
  const unauth = await OL.simulateSpend(c, syn, 1n);
  check('live sepolia: unapproved permission cannot spend (UnauthorizedSpendPermission)', unauth.error === 'UnauthorizedSpendPermission', unauth.error);
  const wrong = await c.simulateContract({ ...m, functionName: 'spend', args: [syn, 1n], account: '0x000000000000000000000000000000000000bEEF' }).then(() => null, (err) => OL.decodeManagerError(err)?.name);
  check('live sepolia: only the spender may call spend (InvalidSender)', wrong === 'InvalidSender', wrong);

  // The real contract, approved via eth_call state override (no tx, no signature): 0.01 ETH per day
  // the fixture wallet, "deployed" with the manager as owner by a state override (FX.deployedWalletOverride)
  const eth = OL.buildPermission({ account: FX.FIXTURE_WALLET, spender: '0x000000000000000000000000000000000000dEaD', token: OL.NATIVE_TOKEN, allowance: 10n ** 16n, period: 86400, start: nowS - 3600, end: nowS + 30 * 86400, salt: 7n });
  const deployed = FX.deployedWalletOverride();
  const fresh = FX.mergeOverrides(deployed, OL.approvedStateOverride(eth, 84532, { accountBalance: 10n ** 18n }));
  check('live sepolia: storage override marks the permission approved (slot layout confirmed)', await c.readContract({ ...m, functionName: 'isApproved', args: [eth], stateOverride: fresh }));
  const inRange = await OL.simulateSpend(c, eth, 4n * 10n ** 15n, { stateOverride: fresh });
  check('live sepolia: approved spend within the allowance succeeds end to end (manager pulls ETH from the smart wallet)', inRange.ok, inRange.error);
  const over = await OL.simulateSpend(c, eth, 2n * 10n ** 16n, { stateOverride: fresh });
  check('live sepolia: spend above the per-period allowance reverts (ExceededSpendPermission)', over.error === 'ExceededSpendPermission', over.error);
  const cur = OL.currentPeriod(eth, nowS);
  const used = FX.mergeOverrides(deployed, OL.approvedStateOverride(eth, 84532, { accountBalance: 10n ** 18n, lastPeriod: { ...cur, spend: 8n * 10n ** 15n } }));
  const second = await OL.simulateSpend(c, eth, 4n * 10n ** 15n, { stateOverride: used });
  check('live sepolia: earlier spend in the same period counts (0.008 spent + 0.004 > 0.01)', second.error === 'ExceededSpendPermission', second.error);
  const stale = FX.mergeOverrides(deployed, OL.approvedStateOverride(eth, 84532, { accountBalance: 10n ** 18n, lastPeriod: { start: cur.start - 86400, end: cur.start, spend: 10n ** 16n } }));
  const next = await OL.simulateSpend(c, eth, 4n * 10n ** 15n, { stateOverride: stale });
  check('live sepolia: allowance resets in the next period', next.ok, next.error);

  // 0.8: the owner's Coinbase Smart Wallet signs (ERC-6492, not deployed yet), and the agent's batch
  // [approveWithSignature, spend(USDC)] runs against the real contract in eth_simulateV1
  const { simulatePull, realAdapter, createFunding } = await import('../src/onchainFunding.js');
  const chainDef = { id: 84532, name: 'base-sepolia', nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [c.transport.url ?? 'https://base-sepolia-rpc.publicnode.com'] } } };
  const cc = createPublicClient({ chain: chainDef, transport: http(chainDef.rpcUrls.default.http[0], { timeout: 15_000, retryCount: 1 }) });
  const ownerEoa = privateKeyToAccount(generatePrivateKey());
  const sw = await toCoinbaseSmartAccount({ client: cc, owners: [ownerEoa, OL.SPEND_PERMISSION_MANAGER], version: '1.1' });
  const swAddr = await sw.getAddress();
  const agentAddr = privateKeyToAccount(generatePrivateKey()).address;
  const sp = OL.permissionFromPolicy({ policy: { dailyLimitUsd: 50, hardCapUsd: 500 }, chain: 'base-sepolia', account: swAddr, spender: agentAddr, now: nowS, salt: 77n });
  const swSig = await sw.signTypedData(OL.typedData(sp, 84532));
  const vOk = await OL.verifyPermissionSignature({ permission: sp, chainId: 84532, signature: swSig, client: cc });
  check('live sepolia: owner smart-wallet signature (ERC-6492, undeployed) verifies, incl. approveWithSignature dry run', vOk.valid, vOk.reason || vOk.method);
  const other = await toCoinbaseSmartAccount({ client: cc, owners: [privateKeyToAccount(generatePrivateKey()), OL.SPEND_PERMISSION_MANAGER], version: '1.1', address: swAddr });
  check('live sepolia: smart-wallet signature from a wrong signer is rejected', !(await OL.verifyPermissionSignature({ permission: sp, chainId: 84532, signature: await other.signTypedData(OL.typedData(sp, 84532)), client: cc })).valid);
  check('live sepolia: smart-wallet signature for different parameters is rejected', !(await OL.verifyPermissionSignature({ permission: { ...sp, allowance: sp.allowance * 2n }, chainId: 84532, signature: swSig, client: cc })).valid);
  const funded = [usdcBalance(swAddr, 1000_000000n)];
  check('live sepolia: USDC balance override works (slot 9)', (await cc.readContract({ address: USDC_SEP, abi: ERC20, functionName: 'balanceOf', args: [swAddr], stateOverride: funded })) === 1000_000000n);
  const pull5 = await simulatePull(cc, sp, 5_000000n, { signature: swSig, approved: false, stateOverride: funded });
  check('live sepolia: [approveWithSignature, spend 5 USDC] succeeds against the real contract (wallet deployed via ERC-6492)', pull5.ok, pull5.error);
  const pull60 = await simulatePull(cc, sp, 60_000000n, { signature: swSig, approved: false, stateOverride: funded });
  check('live sepolia: [approveWithSignature, spend 60 USDC] > 50/day reverts with ExceededSpendPermission', pull60.error === 'ExceededSpendPermission', pull60.error);
  // the whole batch the agent sends for a covered USDC payment, in one simulated block
  const MERCH = '0x2222222222222222222222222222222222222222';
  const batch = [OL.buildApproveWithSignatureCall(sp, swSig), OL.buildSpendCall(sp, 5_000000n), OL.buildTransferCall(USDC_SEP, MERCH, 5_000000n)].map((x) => ({ from: agentAddr, to: x.to, data: x.data }));
  const simRes = await cc.request({ method: 'eth_simulateV1', params: [{ blockStateCalls: [{ calls: batch, stateOverrides: { [USDC_SEP]: { stateDiff: { [funded[0].stateDiff[0].slot]: funded[0].stateDiff[0].value } } } }], traceTransfers: true, validation: false }, 'latest'] });
  const T = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
  const moves = simRes[0].calls.flatMap((x) => x.logs || []).filter((l) => l.address.toLowerCase() === USDC_SEP.toLowerCase() && l.topics[0] === T).map((l) => `${l.topics[1].slice(26)}>${l.topics[2].slice(26)}:${BigInt(l.data)}`);
  const lo = (a) => a.slice(2).toLowerCase();
  check('live sepolia: agent batch [approveWithSignature, spend, transfer] all succeed; 5 USDC owner → agent → merchant', simRes[0].calls.every((x) => x.status === '0x1') && moves.includes(`${lo(swAddr)}>${lo(agentAddr)}:5000000`) && moves.includes(`${lo(agentAddr)}>${lo(MERCH)}:5000000`), moves.join(' '));
  const broke = await simulatePull(cc, sp, 5_000000n, { signature: swSig, approved: false });
  check('live sepolia: owner wallet without USDC: the pull reverts in the token transfer', !broke.ok, broke.error);

  // the planner against the real contract: the fixture wallet (deployed by override) with the manager as owner, the permission
  // approved and 48 of 50 USDC already spent this period (storage override)
  const pp = OL.permissionFromPolicy({ policy: { dailyLimitUsd: 50, hardCapUsd: 500 }, chain: 'base-sepolia', account: FX.FIXTURE_WALLET, spender: agentAddr, now: nowS, salt: 99n });
  const pcur = OL.currentPeriod(pp, nowS);
  const ov = FX.mergeOverrides(deployed, OL.approvedStateOverride(pp, 84532, { lastPeriod: { ...pcur, spend: 48_000000n } }), FX.usdcBalanceOverride(USDC_SEP, FX.FIXTURE_WALLET, 1000_000000n));
  const sfile = path.join(tmp, 'live-sp.json');
  OL.writeStore(sfile, OL.serializePermission(pp, { chain: 'base-sepolia', signature: '0x' + '22'.repeat(65) }));
  const lcfg = { ...OL.spConfig({ LEEWAY_SP_ACCOUNT: FX.FIXTURE_WALLET, LEEWAY_ACCOUNT: 'smart' }), file: sfile };
  const planner = createFunding({ cfg: lcfg, adapter: realAdapter(lcfg, { client: cc, stateOverride: ov }), send: null, policy: { dailyLimitUsd: 50, hardCapUsd: 500 } });
  const overPlan = await planner.plan({ chain: 'base-sepolia', token: USDC_SEP, amount: 5_000000n, spender: agentAddr });
  check('live sepolia: planner, 48 of 50 spent on chain, 5 USDC → owner approval (not covered)', overPlan.route === 'approval' && /above the on-chain allowance left this period \(2 USDC/.test(overPlan.reason), overPlan.reason);
  const okPlan = await planner.plan({ chain: 'base-sepolia', token: USDC_SEP, amount: 1_500000n, spender: agentAddr });
  check('live sepolia: planner, 1.5 USDC → covered: [spend] (already registered), contract dry run passed', okPlan.route === 'permission' && okPlan.calls.length === 1 && okPlan.calls[0].data.startsWith('0x415a9735') && okPlan.remainingAfter === 500000n, okPlan.reason || '');
  const refused = await realAdapter(lcfg, { client: cc, stateOverride: ov }).simulatePull(pp, 2_500000n, { approved: true });
  check('live sepolia: the contract itself refuses 2.5 USDC with 2 left (ExceededSpendPermission, via eth_call state override)', refused.error === 'ExceededSpendPermission', refused.error);
}

async function liveBase(c) {
  const m = { address: OL.SPEND_PERMISSION_MANAGER, abi: OL.MANAGER_ABI };
  const code = await c.getCode({ address: OL.SPEND_PERMISSION_MANAGER });
  check('live base: manager code deployed', !!code && code.length > 1000, `${(code.length - 2) / 2} bytes`);
  const d = await c.readContract({ ...m, functionName: 'eip712Domain' });
  check('live base: eip712Domain() chainId 8453, same name/version/address', d[1] === 'Spend Permission Manager' && d[2] === '1' && d[3] === 8453n && d[4] === OL.SPEND_PERMISSION_MANAGER);
  const real = OL.buildPermission(V.baseUsdc.p);
  check('live base: getHash(real USDC permission) = local hash', (await c.readContract({ ...m, functionName: 'getHash', args: [real] })) === V.baseUsdc.hash);
  await fixtureWalletChecks(c, 'base');
  const usdc = OL.SP_CHAINS.base.tokens.USDC[0];
  const nowB = Number((await c.getBlock()).timestamp);
  const bp = OL.permissionFromPolicy({ policy: { dailyLimitUsd: 50, hardCapUsd: 500 }, chain: 'base', account: FX.FIXTURE_WALLET, spender: '0x000000000000000000000000000000000000dEaD', now: nowB, salt: 5n });
  const bov = FX.mergeOverrides(FX.deployedWalletOverride(), OL.approvedStateOverride(bp, 8453), FX.usdcBalanceOverride(usdc, FX.FIXTURE_WALLET, 100_000000n));
  check('live base: isApproved(fixture USDC permission) under the approved-state override', await c.readContract({ ...m, functionName: 'isApproved', args: [bp], stateOverride: bov }));
  const bIn = await OL.simulateSpend(c, bp, 5_000000n, { stateOverride: bov });
  const bOver = await OL.simulateSpend(c, bp, 60_000000n, { stateOverride: bov });
  check('live base: real mainnet contract (eth_call only): 5 USDC of 50/day pulls, 60 reverts with ExceededSpendPermission', bIn.ok && bOver.error === 'ExceededSpendPermission', `${bIn.error || 'ok'} / ${bOver.error}`);
}

for (const [name, rpcs, fn] of [['base-sepolia', ['https://base-sepolia-rpc.publicnode.com', 'https://sepolia.base.org'], liveSepolia], ['base', ['https://base-rpc.publicnode.com', 'https://mainnet.base.org'], liveBase]]) {
  if (!live || process.env.LEEWAY_SP_OFFLINE === '1') { skip(`live ${name}`, 'offline run (pass --live or LEEWAY_SP_LIVE=1)'); continue; }
  let c = null, why = '';
  for (const r of rpcs) { const x = await probe(r); if (!x.err) { c = x; c.transport.url ??= r; break; } why = x.err; }
  if (!c) { skip(`live ${name}`, `network: ${why}`); continue; }
  try { await fn(c); } catch (err) {
    const msg = String(err.shortMessage || err.message).split('\n')[0];
    if (/fetch failed|timed? ?out|HTTP request failed|ECONN|ENOTFOUND|429|rate/i.test(msg)) skip(`live ${name} (rest)`, `network: ${msg}`);
    else check(`live ${name}: unexpected error`, false, msg);
  }
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${failed ? `${failed} failed` : 'all passed'}${skipped ? `, ${skipped} skipped` : ''}`);
process.exitCode = failed ? 1 : 0; // not process.exit(): a hard exit while sockets close can abort on Windows
