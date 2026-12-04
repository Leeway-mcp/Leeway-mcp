// Break Leeway (bounty type "security") test: program.json validation (null amounts pre-launch, payout wallet required
// as soon as an amount exists), award rules (amount from the tier, one report per issue, excluded wallets), the payout
// list (amounts re-derived from program.json, never sends) and the on-chain verification of the owner's transfer.
// Fully offline: fake RPC.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { TRANSFER_TOPIC, lc } from '../../rewards/lib.mjs';
import {
  SHERE, TIERS, awardSecurity, buildSecurityPayout, loadProgram, normalizeProgram, readSecurityAwards, securityExcluded, tierAmount, verifySecurityPayment,
} from '../security.mjs';

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const throws = (fn, re) => { try { fn(); return false; } catch (e) { return re.test(e.message); } };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-security-'));
const addr = (n) => '0x' + n.toString(16).padStart(40, '0');
const PAYER = addr(0xbeef01); const R1 = addr(0xa11ce); const R2 = addr(0xb0b);
const USDC = addr(0x05dc);
const realRaw = JSON.parse(fs.readFileSync(path.join(SHERE, 'program.json'), 'utf8'));

/* ---------- the committed program.json ---------- */
const real = loadProgram();
check('program.json loads: Robinhood Chain, $LEEWAY 18 decimals, four tiers', real.chainId === 4663 && lc(real.currencies.LEEWAY.token) === '0x5be29ba60b02e87e50c50b7a75b28cba204ab986' && TIERS.every((t) => real.tiers[t]));
check('program.json is pre-launch: every amount is null, no invented numbers', TIERS.every((t) => real.tiers[t].LEEWAY === null && real.tiers[t].USDC === null) && real.pool.LEEWAY === null && real.pool.USDC === null && !real.launched);
check('program.json: pledges are not enabled (no mechanism exists yet)', real.pledges.enabled === false);
check('security-awards.json (public, committed) exists and is empty', Object.keys(readSecurityAwards(path.join(SHERE, 'security-awards.json')).awards).length === 0);
check('pre-launch: an award is refused because the tier has no amount', !awardSecurity({ prog: { ...real, payoutWallet: PAYER }, doc: { awards: {} }, id: 'x', report: 'GHSA-2222-3333-4444', tier: 'critical', currency: 'LEEWAY', wallet: R1 }).ok);

/* ---------- validation ---------- */
const launched = (patch = {}) => {
  const raw = structuredClone(realRaw);
  raw.payoutWallet = PAYER;
  raw.currencies.USDC.token = USDC;
  raw.tiers = { critical: { LEEWAY: '500000', USDC: '5000' }, high: { LEEWAY: '200000', USDC: null }, medium: { LEEWAY: '50000', USDC: null }, low: { LEEWAY: '10000', USDC: null } };
  raw.pool = { LEEWAY: '2000000', USDC: '10000' };
  return Object.assign(raw, patch);
};
const P = normalizeProgram(launched(), SHERE);
check('a launched program validates and checksums the payout wallet', P.launched && P.payoutWallet.toLowerCase() === PAYER);
check('an amount without a payout wallet is refused', throws(() => normalizeProgram(launched({ payoutWallet: null }), SHERE), /payoutWallet/));
check('a USDC amount without the USDC token address is refused', throws(() => { const r = launched(); r.currencies.USDC.token = null; normalizeProgram(r, SHERE); }, /USDC\.token/));
check('a non-integer or numeric (not string) amount is refused', throws(() => { const r = launched(); r.tiers.low.LEEWAY = '10.5'; normalizeProgram(r, SHERE); }, /whole number/)
  && throws(() => { const r = launched(); r.tiers.low.LEEWAY = 10000; normalizeProgram(r, SHERE); }, /whole number/));
check('a missing or extra tier is refused', throws(() => { const r = launched(); delete r.tiers.low; normalizeProgram(r, SHERE); }, /tiers must be/)
  && throws(() => { const r = launched(); r.tiers.info = { LEEWAY: null, USDC: null }; normalizeProgram(r, SHERE); }, /tiers must be/));
check('another token posing as LEEWAY, or another chain, is refused', throws(() => { const r = launched(); r.currencies.LEEWAY.token = addr(9); normalizeProgram(r, SHERE); }, /LEEWAY/)
  && throws(() => normalizeProgram(launched({ chainId: 1 }), SHERE), /chainId/));
check('tierAmount: 500000 LEEWAY = 500000e18 base units; 5000 USDC = 5000e6', tierAmount(P, 'critical', 'LEEWAY').units === 500000n * 10n ** 18n && tierAmount(P, 'critical', 'USDC').units === 5000n * 10n ** 6n);
check('tierAmount: a currency with no amount for that tier is refused', throws(() => tierAmount(P, 'high', 'USDC'), /announced at launch/));
check('exclusions: payout wallet, dEaD, zero and the token are never paid', ['0x000000000000000000000000000000000000dead', PAYER, addr(0), '0x5be29ba60b02e87e50c50b7a75b28cba204ab986'].every((a) => securityExcluded(P).has(lc(a))));

/* ---------- awards ---------- */
const doc = { awards: {} };
const a1 = awardSecurity({ prog: P, doc, id: 'sec-1', report: 'GHSA-2222-3333-4444', tier: 'critical', currency: 'LEEWAY', wallet: R1, researcher: '@alice', fixedIn: '0.7.5', now: () => 0 });
check('award: the amount is copied from the tier, never typed in', a1.ok && doc.awards['sec-1'].tokens === '500000' && doc.awards['sec-1'].paid === null, a1.message);
check('award: the same report twice is refused (one report per issue, duplicates get credit only)', !awardSecurity({ prog: P, doc, id: 'sec-2', report: 'ghsa-2222-3333-4444', tier: 'high', currency: 'LEEWAY', wallet: R2 }).ok);
check('award: an existing id is refused', !awardSecurity({ prog: P, doc, id: 'sec-1', report: 'mail-2027-01', tier: 'low', currency: 'LEEWAY', wallet: R2 }).ok);
check('award: the payout wallet or dEaD as recipient is refused', !awardSecurity({ prog: P, doc, id: 'sec-3', report: 'mail-2027-02', tier: 'low', currency: 'LEEWAY', wallet: PAYER }).ok
  && !awardSecurity({ prog: P, doc, id: 'sec-3', report: 'mail-2027-02', tier: 'low', currency: 'LEEWAY', wallet: '0x000000000000000000000000000000000000dEaD' }).ok);
check('award: unknown tier, unknown currency and a bad wallet are refused', !awardSecurity({ prog: P, doc, id: 'sec-3', report: 'mail-2027-02', tier: 'info', currency: 'LEEWAY', wallet: R2 }).ok
  && !awardSecurity({ prog: P, doc, id: 'sec-3', report: 'mail-2027-02', tier: 'low', currency: 'ETH', wallet: R2 }).ok
  && !awardSecurity({ prog: P, doc, id: 'sec-3', report: 'mail-2027-02', tier: 'low', currency: 'LEEWAY', wallet: '0x123' }).ok);
const a2 = awardSecurity({ prog: P, doc, id: 'sec-2', report: 'mail-2027-01', tier: 'critical', currency: 'USDC', wallet: R2 });
check('award: a USDC award works when the tier has a USDC amount', a2.ok && doc.awards['sec-2'].tokens === '5000', a2.message);

/* ---------- payout list ---------- */
const pay = buildSecurityPayout(P, doc, ['sec-2', 'sec-1']);
check('payout list: kind "security", from the payout wallet, one transfer per award, manifest set', pay.kind === 'security' && lc(pay.from) === PAYER && pay.transfers.length === 2 && /^[0-9a-f]{64}$/.test(pay.manifest) && /^batch-/.test(pay.id));
check('payout list: amounts and tokens come from program.json', pay.transfers.find((t) => t.award === 'sec-1').amount === (500000n * 10n ** 18n).toString()
  && lc(pay.transfers.find((t) => t.award === 'sec-2').token) === USDC && pay.transfers.find((t) => t.award === 'sec-2').amount === '5000000000');
check('payout list: never contains a key or a send step', !/key|privateKey|send\(/i.test(JSON.stringify(pay.transfers)));
{
  const P2 = normalizeProgram((() => { const r = launched(); r.tiers.critical.LEEWAY = '600000'; return r; })(), SHERE);
  check('payout list: refused when program.json changed the tier amount after the award', throws(() => buildSecurityPayout(P2, doc, ['sec-1']), /resolve by hand/));
}
check('payout list: an unknown award id is refused', throws(() => buildSecurityPayout(P, doc, ['nope']), /does not exist/));

/* ---------- on-chain verification ---------- */
const pad = (a) => '0x' + '0'.repeat(24) + lc(a).slice(2);
const log = (token, from, to, value) => ({ address: token, topics: [TRANSFER_TOPIC, pad(from), pad(to)], data: '0x' + BigInt(value).toString(16) });
const fakeRpc = (receipts, chainId = 4663) => ({ chainId: async () => chainId, receipt: async (h) => receipts[lc(h)] ?? null });
const LEE = '0x5be29ba60b02e87e50c50b7a75b28cba204ab986';
const TX = (c) => '0x' + c.repeat(64);
const units = 500000n * 10n ** 18n;
const receipts = {
  [TX('a')]: { status: '0x1', blockNumber: '0x100', logs: [log(LEE, PAYER, R1, units)] },
  [TX('b')]: { status: '0x1', blockNumber: '0x101', logs: [log(LEE, PAYER, R1, units - 1n)] },
  [TX('c')]: { status: '0x1', blockNumber: '0x102', logs: [log(LEE, addr(0x999), R1, units)] },
  [TX('d')]: { status: '0x1', blockNumber: '0x103', logs: [log(addr(0x777), PAYER, R1, units)] },
  [TX('e')]: { status: '0x0', blockNumber: '0x104', logs: [log(LEE, PAYER, R1, units)] },
  [TX('f')]: { status: '0x1', blockNumber: '0x105', logs: [log(LEE, PAYER, R2, units)] },
};
const v = (id, h, rpc = fakeRpc(receipts)) => verifySecurityPayment({ prog: P, doc, id, txHash: h, rpc, now: () => 0 });
check('verify: wrong amount is refused', !(await v('sec-1', TX('b'))).ok);
check('verify: a transfer from another wallet than the payout wallet is refused', !(await v('sec-1', TX('c'))).ok);
check('verify: the right amount of another token is refused', !(await v('sec-1', TX('d'))).ok);
check('verify: a failed transaction is refused', !(await v('sec-1', TX('e'))).ok);
check('verify: a transfer to another recipient is refused', !(await v('sec-1', TX('f'))).ok);
check('verify: an unknown transaction (no receipt) is refused', !(await v('sec-1', TX('9'))).ok);
check('verify: an RPC on another chain is refused', !(await v('sec-1', TX('a'), fakeRpc(receipts, 1))).ok);
check('verify: nothing was marked paid by the refusals', doc.awards['sec-1'].paid === null);
const ok = await v('sec-1', TX('a'));
check('verify: the exact transfer marks the award paid with tx and block', ok.ok && doc.awards['sec-1'].paid.txHash === TX('a') && doc.awards['sec-1'].paid.block === 256, ok.message);
check('verify: the same award cannot be verified twice', !(await v('sec-1', TX('a'))).ok);
check('verify: one transaction cannot pay two awards', !(await v('sec-2', TX('a'))).ok);
check('payout list: a paid award is refused', throws(() => buildSecurityPayout(P, doc, ['sec-1']), /already paid/));

/* ---------- CLI against temp files ---------- */
{
  const pf = path.join(tmp, 'program.json'); const af = path.join(tmp, 'security-awards.json');
  const raw = launched(); raw.exclusionsFile = path.join(SHERE, '..', 'rewards', 'config.json');
  fs.writeFileSync(pf, JSON.stringify(raw));
  const cli = (...a) => spawnSync(process.execPath, [path.join(SHERE, 'security.mjs'), ...a, '--program', pf, '--awards', af, '--data-dir', tmp], { encoding: 'utf8' });
  const r1 = cli('award', 'cli-1', '--report', 'GHSA-2222-3333-5555', '--tier', 'high', '--currency', 'LEEWAY', '--wallet', R1);
  check('CLI award writes the public awards file', r1.status === 0 && readSecurityAwards(af).awards['cli-1']?.tokens === '200000', r1.stdout + r1.stderr);
  const r2 = cli('payout', 'cli-1');
  const out = path.join(tmp, 'payouts', 'security-cli-1.json');
  check('CLI payout writes the list and says it sends nothing', r2.status === 0 && fs.existsSync(out) && /sends nothing/.test(r2.stdout), r2.stdout + r2.stderr);
  const r3 = cli('award', 'cli-2', '--report', 'GHSA-2222-3333-6666', '--tier', 'high', '--currency', 'USDC', '--wallet', R2);
  check('CLI award refuses a currency the tier has no amount for', r3.status === 1 && !readSecurityAwards(af).awards['cli-2']);
  const r4 = spawnSync(process.execPath, [path.join(SHERE, 'security.mjs'), 'show'], { encoding: 'utf8' });
  check('CLI show on the committed program says pre-launch', r4.status === 0 && /pre-launch/.test(r4.stdout), r4.stdout + r4.stderr);
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(failed ? `\n${failed} check(s) failed` : '\nall security bounty checks passed');
process.exit(failed ? 1 : 0);
