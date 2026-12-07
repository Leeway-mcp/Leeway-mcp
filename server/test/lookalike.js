// Look-alike recipients (address poisoning) on the server side: the shared rule (src/lookalike-core.js, synced into
// Leeway Guard), the known set read from the verified ledger and the owner's configuration, the policy decision
// (needs_approval with a reason naming both addresses), no cover by the micro-allowance, a grant, a budget session or an
// intent mandate, an owner approval that confirms the address once, the settings and their bounds, then end to end: MCP
// send_transaction and x402_pay over stdio and the Leeway Firewall, both with the chain stub. Offline.
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import http from 'node:http';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { getAddress } from 'viem';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, '..', 'src', 'index.js');
const POLICY_URL = pathToFileURL(path.join(HERE, '..', 'src', 'policy.js')).href;
const PRELOAD = pathToFileURL(path.join(HERE, 'fixtures', 'chain-stub.mjs')).href;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-lookalike-'));

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${String(extra).slice(0, 500)}` : ''}`); if (cond) passed++; else failed++; };
const lc = (s) => String(s ?? '').toLowerCase();
const pad = (a) => lc(a).slice(2).padStart(64, '0');
const transferData = (to, amount) => '0xa9059cbb' + pad(to) + amount.toString(16).padStart(64, '0');

const REAL = '0x1a2b' + '3'.repeat(32) + '9f0e';     // an address the owner really paid
const POISON = '0x1a2b' + 'c'.repeat(32) + '9f0e';   // vanity look-alike: same first 4 and last 4 hex characters
const NEW = '0x7e57' + 'ab'.repeat(16) + '0001';     // a brand-new, unrelated address
const NEW2 = '0x7e58' + 'cd'.repeat(16) + '0002';
const NEW3 = '0x7e59' + 'ef'.repeat(16) + '0003';
const CONF = '0xc0f1' + '5'.repeat(32) + 'beef';     // named in LEEWAY_COUNTERPARTY_LIMITS
const CONF_LIKE = '0xc0f1' + '6'.repeat(32) + 'beef';
const USDC = '0x036cbd53842c5426634e7929541ec2318f3dcf7e';
const FROM = '0x9999999999999999999999999999999999999999';

/* ================= the shared rule (lookalike-core.js) ================= */
const L = await import('../src/lookalike-core.js');
check('rule constants are Leeway Guard\'s: first 4 and last 4 hex characters, bounds 3 to 6', L.LOOKALIKE_PREFIX === 4 && L.LOOKALIKE_SUFFIX === 4 && L.LOOKALIKE_MIN_CHARS === 3 && L.LOOKALIKE_MAX_CHARS === 6);
check('normAddress: lower-cases checksummed and upper-case input; the zero address and non-addresses are null', L.normAddress(getAddress(POISON)) === POISON && L.normAddress('0x' + POISON.slice(2).toUpperCase()) === POISON && L.normAddress('0x' + '0'.repeat(40)) === null && L.normAddress('0x1234') === null && L.normAddress('api.example.com') === null && L.normAddress(null) === null);
check('sameShape: the vanity look-alike matches, in any case (EIP-55 checksum, upper case)', L.sameShape(POISON, REAL) && L.sameShape(getAddress(POISON), REAL) && L.sameShape(POISON, getAddress(REAL)) && L.sameShape('0x' + POISON.slice(2).toUpperCase(), REAL));
check('sameShape: the same address (in another case) is not a look-alike of itself', !L.sameShape(REAL, REAL) && !L.sameShape(getAddress(REAL), REAL));
const nearMisses = {
  'prefix only (last char differs)': '0x1a2b' + 'c'.repeat(32) + '9f0f',
  'suffix only (first char differs)': '0x2a2b' + 'c'.repeat(32) + '9f0e',
  '4th prefix char differs': '0x1a2c' + 'c'.repeat(32) + '9f0e',
  '1st suffix char differs': '0x1a2b' + 'c'.repeat(32) + '8f0e',
  'matches 3 + 4 only': '0x1a2f' + 'c'.repeat(32) + '9f0e',
};
const misses = Object.entries(nearMisses).filter(([, a]) => L.sameShape(a, REAL)).map(([k]) => k);
check('near misses at the 4 + 4 rule are not look-alikes (one character off at either boundary, or only one end)', misses.length === 0, misses.join(', '));
check('a 3 + 3 rule (the lowest allowed) catches a 3 + 4 match; a 5 + 5 poison also matches 4 + 4', L.sameShape(nearMisses['matches 3 + 4 only'], REAL, 3, 3) && L.sameShape('0x1a2b3' + 'd'.repeat(30) + '39f0e', REAL) && L.sameShape('0x1a2b3' + 'd'.repeat(30) + '39f0e', REAL, 5, 5));
check('showDiff: the differing middle of both, as Guard shows it', L.showDiff(POISON, REAL) === '0x1a2b…cccccc…9f0e' && L.showDiff(REAL, POISON) === '0x1a2b…333333…9f0e');
const thrown = (fn) => { try { fn(); return ''; } catch (e) { return e.message; } };
check('lookalikeIndex: prefix or suffix outside 3..6, or not a whole number, is refused', [2, 7, 4.5, 0, NaN].every((n) => /expected a whole number from 3 up to 6/.test(thrown(() => L.lookalikeIndex({ prefix: n }))) && /suffix/.test(thrown(() => L.lookalikeIndex({ suffix: n })))) && [3, 4, 5, 6].every((n) => thrown(() => L.lookalikeIndex({ prefix: n, suffix: n })) === ''));
const ix = L.lookalikeIndex();
check('index: add is case-insensitive and idempotent; invalid input is ignored', ix.add(getAddress(REAL)) && !ix.add(REAL) && !ix.add('nope') && !ix.add('0x' + '0'.repeat(40)) && ix.size === 1 && ix.has(REAL) && ix.has(getAddress(REAL)));
check('index: a look-alike matches the known address; the known address itself, an unrelated one and garbage do not', ix.match(POISON) === REAL && ix.match(getAddress(POISON)) === REAL && ix.match(REAL) === null && ix.match(NEW) === null && ix.match('0x12') === null);
ix.add(POISON); // the owner confirmed the look-alike once: both are known now
const third = '0x1a2b' + 'e'.repeat(32) + '9f0e';
check('index: once both are known, neither is a look-alike; a third with the same shape matches the first one known', ix.match(POISON) === null && ix.match(REAL) === null && ix.match(third) === REAL);
const cfgIx = L.lookalikeIndex(); cfgIx.add(POISON);
const ledIx = L.lookalikeIndex(); ledIx.add(REAL);
check('findLookalike: an address known in any source is never a look-alike, whichever source it imitates', L.findLookalike([{ index: ledIx, source: 'ledger' }, { index: cfgIx, source: 'config' }], POISON) === null && L.findLookalike([{ index: ledIx, source: 'ledger' }], POISON)?.address === REAL && L.findLookalike([{ index: L.lookalikeIndex(), source: 'ledger' }, { index: ledIx, source: 'config' }], POISON)?.source === 'config');
// performance: O(1) per check whatever the number of known addresses
const big = L.lookalikeIndex();
const t0 = process.hrtime.bigint();
for (let i = 0; i < 200_000; i++) big.add('0x' + randomBytes(20).toString('hex'));
const buildMs = Number(process.hrtime.bigint() - t0) / 1e6;
const probes = Array.from({ length: 100_000 }, () => '0x' + randomBytes(20).toString('hex'));
const t1 = process.hrtime.bigint();
let hits = 0;
for (const p of probes) if (big.match(p)) hits++;
const perCheckUs = Number(process.hrtime.bigint() - t1) / 1e3 / probes.length;
check(`index: 200,000 known addresses, 100,000 checks: ${perCheckUs.toFixed(2)} µs per check (budget 50 µs), built in ${Math.round(buildMs)} ms`, perCheckUs < 50 && big.size === 200_000, `random hits ${hits}`);
// Guard runs the same file
const guardCopy = fs.readFileSync(path.join(HERE, '..', '..', 'extension', 'lib', 'lookalike-core.js'), 'utf8');
check('Leeway Guard has the same rule: extension/lib/lookalike-core.js is the generated copy of src/lookalike-core.js', guardCopy === `// GENERATED from server/src/lookalike-core.js by extension/scripts/sync-core.mjs. Do not edit here.\n` + fs.readFileSync(path.join(HERE, '..', 'src', 'lookalike-core.js'), 'utf8'));
const G = await import('../../extension/lib/poison.js');
check('Guard and the server flag the same pair: Guard checkRecipient says lookalike for POISON after REAL', G.checkRecipient(G.recordRecipient([], REAL, 1), POISON)?.level === 'lookalike' && G.showDiff(POISON, REAL) === L.showDiff(POISON, REAL));

/* ================= the policy (in process) ================= */
Object.keys(process.env).filter((k) => k.startsWith('LEEWAY_')).forEach((k) => delete process.env[k]);
const baseEnv = (d) => ({
  HOME: d, USERPROFILE: d, LEEWAY_CONFIG: 'none', LEEWAY_LEDGER: path.join(d, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(d, 'ledger.jsonl'), LEEWAY_APPROVALS: path.join(d, 'approvals.json'), LEEWAY_GRANTS: path.join(d, 'grants.json'),
  LEEWAY_SESSIONS: path.join(d, 'sessions.json'), LEEWAY_INTENTS: path.join(d, 'intents.json'), LEEWAY_OWNER_KEY_FILE: path.join(d, 'no-owner-key.json'), LEEWAY_AGENT_KEY_FILE: path.join(d, 'no-key.json'),
  LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_APPROVAL_WEBHOOK: '', LEEWAY_RADAR: 'off',
});
Object.assign(process.env, baseEnv(dir), {
  LEEWAY_AGENT_KEY: generatePrivateKey(), LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_EXECUTION: 'on', LEEWAY_OWNER_PUBKEY: '',
  LEEWAY_DAILY_LIMIT_USD: '500', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '1', LEEWAY_REQUIRE_APPROVAL: 'true', LEEWAY_GRANT_MAX_USD: '100',
  LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', LEEWAY_COUNTERPARTY_LIMITS: `${CONF}=100`,
});
const P = await import('../src/policy.js');
const X = await import('../src/execute.js');
const I = await import('../src/intents.js');
const A = await import('../src/approvals.js');
const C = await import('../src/configfile.js');
const { configErrors } = await import('../src/config.js');
const { contractCallCheck } = await import('../src/contracts.js');
const { CHAINS } = await import('../src/data.js');
const { chainMock, prices } = await import('./fixtures/signer-mocks.mjs');
check('defaults: 4 and 4, no configuration error', P.policy.lookalikePrefix === 4 && P.policy.lookalikeSuffix === 4 && !configErrors.some((e) => /LOOKALIKE/.test(e)));

const reasonsOf = (r) => JSON.stringify([r.reason, r.reasons, r.policy?.reasons, r.simulation?.policy?.reasons, r.mandate_refused]);
const lookalikeReason = (r, target = POISON, known = REAL) => new RegExp(`look-alike address: ${target} looks like ${known} you paid before \\(same first 4 and last 4 hex characters`).test(reasonsOf(r));

P.record({ valueUsd: 5, counterparty: REAL, memo: 'tx paid REAL', meta: { tool: 'tx', chain: 'base' } });
const e1 = P.evaluate({ valueUsd: 0.5, recipient: POISON });
check('a $0.50 transfer to a look-alike of an address paid before needs approval (the micro-allowance does not cover it)', e1.decision === 'needs_approval' && !e1.reasons.some((r) => /micro-payment allowance/.test(r)), e1.reasons.join('; '));
check('the reason names both full addresses, "you paid before", the rule and the differing middle', lookalikeReason(e1) && e1.reasons[0].includes('0x1a2b…cccccc…9f0e vs 0x1a2b…333333…9f0e') && /possible address poisoning/.test(e1.reasons[0]), e1.reasons[0]);
check('the decision carries the structured hit (address, looks_like, source ledger)', e1.lookalike?.length === 1 && e1.lookalike[0].address === POISON && e1.lookalike[0].looks_like === REAL && e1.lookalike[0].source === 'ledger', JSON.stringify(e1.lookalike));
check('case does not matter: the checksummed look-alike is held the same way', P.evaluate({ valueUsd: 0.5, recipient: getAddress(POISON) }).lookalike?.[0]?.looks_like === REAL);
const e2 = P.evaluate({ valueUsd: 0.5, recipient: getAddress(REAL) });
check('the exact known address is unaffected (micro-allowance as before, no look-alike field)', e2.decision === 'allow' && !e2.lookalike && /micro-payment allowance/.test(e2.reasons[0]), e2.reasons.join('; '));
const e3 = P.evaluate({ valueUsd: 0.5, recipient: NEW });
check('a brand-new unrelated address is unaffected', e3.decision === 'allow' && !e3.lookalike, e3.reasons.join('; '));
check('above the per-transaction limit the usual reasons stay and the look-alike reason comes first', ((r) => r.decision === 'needs_approval' && r.reasons.some((x) => /above per-transaction limit/.test(x)) && r.reasons[0].startsWith('look-alike address: '))(P.evaluate({ valueUsd: 30, recipient: POISON })));
check('different chains: the known set is chain-agnostic (paid on base, a look-alike on ethereum is held)', lookalikeReason(P.evaluate({ valueUsd: 0.5, recipient: POISON, action: { type: 'transfer', chain: 'ethereum' } })));
check('$0 is held too (a zero-value transfer to a look-alike is the poisoner\'s pattern)', P.evaluate({ valueUsd: 0, recipient: POISON }).decision === 'needs_approval');
check('a look-alike among the parties (an x402 pay-to) is held, the merchant host itself is not compared', lookalikeReason(P.evaluate({ valueUsd: 0.05, merchant: 'api.shop.example', parties: [POISON], x402: true, x402Host: 'api.shop.example' })));
check('with the simulation\'s screen, a plain revoke\'s spender (in parties, not in screen) is not held; a granted spender is', !P.evaluate({ valueUsd: 0, recipient: USDC, parties: [POISON], screen: [USDC] }).lookalike && P.evaluate({ valueUsd: 0, recipient: USDC, parties: [POISON], screen: [USDC, POISON] }).lookalike?.[0]?.address === POISON);
check('a deny stays a deny (no look-alike check is needed then)', ((r) => r.decision === 'deny' && !r.lookalike)(P.evaluate({ valueUsd: 600, recipient: POISON })));
const cf = P.evaluate({ valueUsd: 0.5, recipient: CONF_LIKE });
check('configured counterparties count as known: a look-alike of a LEEWAY_COUNTERPARTY_LIMITS address is held (source config)', cf.decision === 'needs_approval' && cf.lookalike?.[0]?.source === 'config' && /looks like 0xc0f1.* from your allowlist or counterparty budgets/.test(cf.reasons.join(' ')), cf.reasons.join('; '));
check('lookalikesOf: exported for other callers, O(1) per address', P.lookalikesOf([POISON, REAL, NEW, 'api.example.com']).map((l) => l.target).join() === POISON);

// what makes an address known
const R0 = '0xa0a0' + '1'.repeat(32) + 'b0b0', R0L = '0xa0a0' + '2'.repeat(32) + 'b0b0';
const RD = '0xa1a1' + '1'.repeat(32) + 'b1b1', RDL = '0xa1a1' + '2'.repeat(32) + 'b1b1';
const RA = '0xa2a2' + '1'.repeat(32) + 'b2b2', RAL = '0xa2a2' + '2'.repeat(32) + 'b2b2';
const PT = '0xa3a3' + '1'.repeat(32) + 'b3b3', PTL = '0xa3a3' + '2'.repeat(32) + 'b3b3';
P.record({ valueUsd: 0, counterparty: R0, memo: '$0 call' });
P.record({ valueUsd: 0.001, counterparty: RD, memo: 'dust' });
P.record({ valueUsd: 0, counterparty: RA, memo: 'owner approved', approval: 'ABCDEF12' });
P.record({ valueUsd: 0.05, counterparty: 'api.x.example', memo: 'x402', meta: { tool: 'x402', chain: 'base', payTo: getAddress(PT) } });
check('a $0 action the policy let through on its own does not make its address known', !P.evaluate({ valueUsd: 0.5, recipient: R0L }).lookalike);
check('dust below $0.01 the policy let through on its own does not either', !P.evaluate({ valueUsd: 0.5, recipient: RDL }).lookalike);
check('a $0 action an owner approval covered does', P.evaluate({ valueUsd: 0.5, recipient: RAL }).lookalike?.[0]?.looks_like === RA);
const xe = P.ledgerSnapshot().entries.at(-1);
check('an x402 spend records the pay-to (lower case) and makes it known', xe.payTo === PT && P.evaluate({ valueUsd: 0.05, merchant: 'api.y.example', parties: [PTL], x402: true, x402Host: 'api.y.example' }).lookalike?.[0]?.looks_like === PT, JSON.stringify(xe));

/* ================= executor: micro-allowance, grant, session, mandate, owner approval ================= */
const chain = chainMock({ usdc: USDC });
const sent = [];
const stub = { name: 'stub', capabilities: { sendTransaction: true, swaps: true, x402: true }, getAddress: async () => FROM, sendTransaction: async (c, x) => { sent.push(x); return { hash: '0x' + 'ab'.repeat(32), onchain_status: 'confirmed' }; }, sendCalls: async (c, xs) => { sent.push(...xs); return xs.map(() => ({ hash: '0x' + 'ab'.repeat(32), onchain_status: 'confirmed' })); }, signTypedData: async () => '0x' + '11'.repeat(65) };
const ctx = { CHAINS, rpc: chain.rpc, getJSON: prices, tokenSecurity: async () => null, addressSecurity: async () => ({}), evaluate: P.evaluate, contractCallCheck, signer: stub };
const ETH_3USD = 10n ** 15n, ETH_030 = ETH_3USD / 10n; // $3 and $0.30 at the mock's ETH price
const tx = (to, valueWei, o = {}) => X.executeTx(ctx, { chain: 'base-sepolia', to, valueWei, ...o });

let n = sent.length;
const x1 = await tx(POISON, ETH_030);
check('send_transaction: $0.30 to the look-alike is parked for the owner, nothing sent, the reason names both addresses', x1.status === 'pending_approval' && sent.length === n && lookalikeReason(x1), reasonsOf(x1));
const ap1 = A.listApprovals().find((a) => a.id === x1.approval_id);
check('the approval request carries the reason and offers no grant from it', ap1 && ap1.grantable === false && ap1.reasons.some((r) => r.startsWith('look-alike address: ')), JSON.stringify(ap1 && { grantable: ap1.grantable, reasons: ap1.reasons }));
const x2 = await tx(REAL, ETH_030);
check('send_transaction: $0.30 to the exact known address is sent as before (micro-allowance)', x2.status === 'sent' && x2.approved_by === 'policy' && sent.length === n + 1, reasonsOf(x2));
const x3 = await tx(NEW, ETH_030);
check('send_transaction: $0.30 to a brand-new unrelated address is sent as before', x3.status === 'sent' && sent.length === n + 2, reasonsOf(x3));
const x4 = await tx(USDC, 0n, { data: transferData(POISON, 300_000n) });
check('send_transaction: a USDC transfer to the look-alike (decoded recipient) is parked', x4.status === 'pending_approval' && lookalikeReason(x4), reasonsOf(x4));

// grant
const gPoison = P.createGrant({ counterparty: POISON, maxUsdTotal: 50, hours: 1 });
const gNew = P.createGrant({ counterparty: NEW2, maxUsdTotal: 50, hours: 1 });
n = sent.length;
const g1 = await tx(POISON, ETH_3USD);
check('a spend grant for the look-alike itself does not cover it: parked, and the reason says why the grant does not apply', g1.status === 'pending_approval' && sent.length === n && lookalikeReason(g1) && new RegExp(`grant ${gPoison.id} does not cover this payment: a look-alike address is involved`).test(reasonsOf(g1)), reasonsOf(g1));
const g2 = await tx(NEW2, ETH_3USD);
check('control: a grant for a new unrelated address covers a $3 transfer', g2.status === 'sent' && g2.approved_by === `grant:${gNew.id}`, reasonsOf(g2));

// intent mandate
const XFER = (to) => ({ action: 'transfer', chain: 'base-sepolia', assets: ['native'], counterparties: [to], max_total_usd: 40, max_per_tx_usd: 20, hours: 2, max_transactions: 3, purpose: 'pay the contractor' });
I.decideIntent(I.proposeIntent(XFER(POISON)).id, 'approve', 'test');
I.decideIntent(I.proposeIntent(XFER(NEW3)).id, 'approve', 'test');
n = sent.length;
const m1 = await tx(POISON, ETH_3USD);
check('an approved intent mandate naming the look-alike does not cover it: parked, mandate_refused says a mandate never covers one', m1.status === 'pending_approval' && sent.length === n && lookalikeReason(m1) && /a mandate never covers a look-alike address/.test(reasonsOf(m1)), JSON.stringify(m1.mandate_refused ?? m1).slice(-500));
const m2 = await tx(NEW3, ETH_3USD);
check('control: a mandate for a new unrelated address covers a $3 transfer', m2.status === 'sent' && /^mandate:/.test(m2.approved_by), reasonsOf(m2));
const prior = P.evaluate({ valueUsd: 0.05, merchant: 'api.shop.example', parties: [POISON], x402: true, x402Host: 'api.shop.example' });
const cm = P.claimMandate({ prior, valueUsd: 0.05, pick: () => ({ mandate: 'MTEST', reason: 'covered' }) });
check('claimMandate: a look-alike found among the parties (its re-evaluation sees only the merchant) still refuses the mandate', !cm.claim && /a mandate never covers a look-alike address \(0x1a2bc.* looks like 0x1a2b3/.test(cm.refused?.[0]?.why ?? ''), JSON.stringify(cm.refused));

// budget session (x402)
const sess = P.createSession({ merchants: ['api.shop.example'], budgetUsd: 20, perPaymentUsd: 5, hours: 1 });
const sx = (payTo) => P.evaluate({ valueUsd: 3, merchant: 'api.shop.example', parties: [payTo], x402: true, x402Host: 'api.shop.example' });
check('control: the budget session covers a $3 x402 payment to a new pay-to', sx(NEW).decision === 'allow' && sx(NEW).session === sess.id);
const s2 = sx(POISON);
check('the budget session does not cover a $3 payment whose pay-to is a look-alike, and says why', s2.decision === 'needs_approval' && !s2.session && lookalikeReason(s2) && s2.reasons.some((r) => /a look-alike address is involved, and sessions and grants never cover one/.test(r)), s2.reasons.join('; '));

// owner approval confirms the address once; it is then known
n = sent.length;
A.decide(x1.approval_id, 'approve', 'cli');
const o1 = await tx(POISON, ETH_030, { approvalId: x1.approval_id });
check('an owner approval sends the look-alike once (a human confirmed the full address)', o1.status === 'sent' && o1.approved_by === x1.approval_id && sent.length === n + 1, reasonsOf(o1));
const o2 = await tx(POISON, ETH_030);
check('after that payment the address is known: the next $0.30 to it is sent under the micro-allowance', o2.status === 'sent' && o2.approved_by === 'policy', reasonsOf(o2));
check('and the original address is still known, not a look-alike of the new one', (await tx(REAL, ETH_030)).status === 'sent');

/* ================= settings, configuration file, broken chain (child processes) ================= */
const child = (code, extra = {}) => {
  const d = fs.mkdtempSync(path.join(dir, 'c-'));
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_'))), ...baseEnv(d), ...extra };
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', `const P = await import(${JSON.stringify(POLICY_URL)}); const { configErrors } = await import(${JSON.stringify(pathToFileURL(path.join(HERE, '..', 'src', 'config.js')).href)}); ${code}`], { env, encoding: 'utf8', timeout: 60000 });
  return { out: r.stdout.trim(), err: r.stderr.trim(), d };
};
const c3 = child(`P.record({ valueUsd: 5, counterparty: '${REAL}' }); console.log(JSON.stringify({ p: P.policy.lookalikePrefix, s: P.policy.lookalikeSuffix, l: P.lookalikesOf(['${nearMisses['matches 3 + 4 only']}']).length, e: configErrors }));`, { LEEWAY_LOOKALIKE_PREFIX: '3', LEEWAY_LOOKALIKE_SUFFIX: '3' });
const j3 = JSON.parse(c3.out || '{}');
check('LEEWAY_LOOKALIKE_PREFIX=3 / SUFFIX=3: a 3 + 4 match is held', j3.p === 3 && j3.s === 3 && j3.l === 1 && j3.e?.length === 0, c3.out + c3.err);
const cbad = child(`console.log(JSON.stringify({ p: P.policy.lookalikePrefix, s: P.policy.lookalikeSuffix, e: configErrors.filter((x) => /LOOKALIKE/.test(x)) }));`, { LEEWAY_LOOKALIKE_PREFIX: '2', LEEWAY_LOOKALIKE_SUFFIX: '4.5' });
const jb = JSON.parse(cbad.out || '{}');
check('out of bounds or not whole (2, 4.5): configuration errors (the server refuses to start), falling back to 3, the most sensitive', jb.p === 3 && jb.s === 3 && jb.e?.length === 2 && jb.e.every((x) => /expected a whole number from 3 up to 6/.test(x)), cbad.out + cbad.err);
const boot = spawnSync(process.execPath, [SERVER, 'doctor'], { env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_'))), ...baseEnv(fs.mkdtempSync(path.join(dir, 'b-'))), LEEWAY_LOOKALIKE_PREFIX: '7' }, encoding: 'utf8', timeout: 60000 });
check('the server reports LEEWAY_LOOKALIKE_PREFIX=7 as invalid', /LEEWAY_LOOKALIKE_PREFIX="7" is invalid/.test(boot.stdout + boot.stderr), (boot.stdout + boot.stderr).slice(0, 300));
const merge = (env, values, trusted = false) => { const e = { ...env }; const st = C.mergeConfig(e, values, { trusted }); return { e, st }; };
const mlow = merge({}, { LEEWAY_LOOKALIKE_PREFIX: '3' }), mhigh = merge({}, { LEEWAY_LOOKALIKE_SUFFIX: '6' });
check('config file: lowering the compared characters (stricter) is applied; raising them (looser) is not', mlow.e.LEEWAY_LOOKALIKE_PREFIX === '3' && mhigh.e.LEEWAY_LOOKALIKE_SUFFIX !== '6' && mhigh.st.ignored.some((x) => x.key === 'LEEWAY_LOOKALIKE_SUFFIX') && C.KNOWN_KEYS.has('LEEWAY_LOOKALIKE_PREFIX') && C.KNOWN_KEYS.has('LEEWAY_LOOKALIKE_SUFFIX'), JSON.stringify([mlow.st, mhigh.st]));
// an entry of a broken chain never makes an address known
const cb = child(`P.record({ valueUsd: 5, counterparty: '${NEW}' }); P.record({ valueUsd: 5, counterparty: '${REAL}' }); console.log('ok');`);
const lf = path.join(cb.d, 'ledger.jsonl');
const lines = fs.readFileSync(lf, 'utf8').trim().split('\n');
const tampered = JSON.parse(lines[0]); tampered.memo = 'edited';
fs.writeFileSync(lf, [JSON.stringify(tampered), lines[1]].join('\n') + '\n');
const cb2 = spawnSync(process.execPath, ['--input-type=module', '-e', `const P = await import(${JSON.stringify(POLICY_URL)}); console.log(JSON.stringify({ ok: P.verifyLedger().ok, l: P.lookalikesOf(['${POISON}']).length }));`], { env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_'))), ...baseEnv(cb.d) }, encoding: 'utf8', timeout: 60000 });
const jc = JSON.parse(cb2.stdout.trim() || '{}');
check('a ledger whose chain breaks: entries from the break on never make an address known', cb.out === 'ok' && jc.ok === false && jc.l === 0, cb2.stdout + cb2.stderr);

/* ================= MCP over stdio with the chain stub: send_transaction and x402_pay ================= */
const PK = generatePrivateKey();
const AGENT = privateKeyToAccount(PK).address.toLowerCase();
const seed = (env, entries) => spawnSync(process.execPath, ['--input-type=module', '-e', `const P = await import(${JSON.stringify(POLICY_URL)}); for (const e of ${JSON.stringify(entries)}) P.record(e);`], { env, encoding: 'utf8', timeout: 60000 });
const parse = (r) => { const t = r?.content?.[0]?.text ?? ''; try { return r?.isError ? { _isError: true, _text: t } : JSON.parse(t); } catch { return { _text: t, _isError: Boolean(r?.isError) }; } };
async function mcp(name, { setup = [], calls, env: extra = {} }) {
  const d = fs.mkdtempSync(path.join(dir, `mcp-${name}-`));
  const env = {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: d, USERPROFILE: d, TEMP: process.env.TEMP, TMP: process.env.TMP, ...baseEnv(d),
    LEEWAY_AGENT_KEY: PK, LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_ACCOUNT: 'eoa', LEEWAY_MICRO_ALLOWANCE_USD: '1', LEEWAY_REQUIRE_APPROVAL: 'true',
    LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', STUB_LOG: path.join(d, 'stub.jsonl'), ...extra,
  };
  const s = seed(env, [{ valueUsd: 5, counterparty: REAL, memo: 'paid before', meta: { tool: 'tx', chain: 'base-sepolia' } }]);
  if (s.status !== 0) throw new Error(`seed failed: ${s.stderr}`);
  for (const argv of setup) { const r = spawnSync(process.execPath, ['--import', PRELOAD, SERVER, ...argv], { env, encoding: 'utf8', timeout: 60000 }); if (r.status !== 0) throw new Error(`setup ${argv.join(' ')}: ${r.stderr}`); }
  const transport = new StdioClientTransport({ command: process.execPath, args: ['--import', PRELOAD, SERVER], env, stderr: 'pipe' });
  const client = new Client({ name: 'lookalike-agent', version: '1.0.0' });
  await client.connect(transport);
  const results = [];
  for (const [tool, args] of calls) {
    const logBefore = fs.existsSync(env.STUB_LOG) ? fs.readFileSync(env.STUB_LOG, 'utf8').trim().split('\n').filter(Boolean).length : 0;
    const result = parse(await client.callTool({ name: tool, arguments: args }, undefined, { timeout: 120000 }));
    const stubLog = fs.existsSync(env.STUB_LOG) ? fs.readFileSync(env.STUB_LOG, 'utf8').trim().split('\n').filter(Boolean).slice(logBefore).map((l) => JSON.parse(l)) : [];
    results.push({ tool, result, signed: stubLog.some((x) => x.kind === 'BROADCAST_ATTEMPT_REFUSED'), paid: stubLog.filter((x) => x.kind === 'X402_PAID'), net: stubLog.filter((x) => x.kind === 'BLOCKED_NETWORK') });
  }
  await client.close();
  return results;
}
const parked = (r) => r.result.status === 'pending_approval' && !r.signed && !r.paid.length;
const send = (to, value = '0.0001') => ['send_transaction', { chain: 'base-sepolia', to, value }];
const pay = (payTo, price = '50000') => ['x402_pay', { url: `https://pay.stub/item?pay_to=${payTo}&price=${price}` }];

const [m_1, m_2, m_3] = await mcp('send', { calls: [send(getAddress(POISON)), send(REAL), send(NEW)] });
check('MCP send_transaction: a micro transfer to the look-alike is pending_approval with the reason, nothing signed', parked(m_1) && lookalikeReason(m_1.result), JSON.stringify(m_1.result).slice(0, 400));
check('MCP send_transaction: the exact known address is signed as before (micro-allowance)', m_2.signed && m_2.result.status !== 'pending_approval', JSON.stringify(m_2.result).slice(0, 300));
check('MCP send_transaction: a brand-new unrelated address is signed as before', m_3.signed && m_3.result.status !== 'pending_approval', JSON.stringify(m_3.result).slice(0, 300));
const [gt1, gt2] = await mcp('grant', { setup: [['grant', POISON, '20', '2'], ['grant', NEW, '20', '2']], calls: [send(POISON, '0.001'), send(NEW, '0.001')] });
check('MCP send_transaction: an owner grant for the look-alike does not cover a $3 transfer (parked)', parked(gt1) && lookalikeReason(gt1.result), JSON.stringify(gt1.result).slice(0, 400));
check('MCP send_transaction: control: the grant for an unrelated address covers a $3 transfer (signed)', gt2.signed, JSON.stringify(gt2.result).slice(0, 300));
const [p1, p2, p3] = await mcp('x402', { calls: [pay(POISON), pay(REAL), pay(NEW)] });
check('MCP x402_pay: a $0.05 payment whose pay-to is the look-alike is pending_approval with the reason, nothing paid', parked(p1) && lookalikeReason(p1.result), JSON.stringify(p1.result).slice(0, 400));
check('MCP x402_pay: pay-to the exact known address is paid as before', p2.paid.length === 1 && p2.paid[0].payTo === REAL, JSON.stringify(p2.result).slice(0, 300));
check('MCP x402_pay: pay-to a brand-new unrelated address is paid as before', p3.paid.length === 1 && p3.paid[0].payTo === NEW, JSON.stringify(p3.result).slice(0, 300));
const [s1, s2b] = await mcp('session', { setup: [['session', 'start', '--budget', '10', '--per-payment', '5', '--merchant', 'pay.stub', '--hours', '2']], calls: [pay(POISON, '2000000'), pay(NEW, '2000000')] });
check('MCP x402_pay: a budget session for the merchant does not cover a $2 payment to a look-alike pay-to (parked)', parked(s1) && lookalikeReason(s1.result), JSON.stringify(s1.result).slice(0, 400));
check('MCP x402_pay: control: the session covers a $2 payment to an unrelated pay-to', s2b.paid.length === 1 && /^session:/.test(s2b.result.approved_by ?? ''), JSON.stringify(s2b.result).slice(0, 300));
check('MCP: nothing tried to reach the network', [m_1, m_2, m_3, gt1, gt2, p1, p2, p3, s1, s2b].every((r) => !r.net.length));

/* ================= the Leeway Firewall ================= */
const seen = [];
const up = http.createServer((req, res) => {
  let b = ''; req.on('data', (c) => { b += c; });
  req.on('end', () => {
    const j = JSON.parse(b); seen.push(j);
    const result = { eth_chainId: '0x14a34', eth_sendTransaction: '0x' + 'aa'.repeat(32), eth_signTypedData_v4: '0x' + 'bb'.repeat(65) }[j.method];
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: j.id, ...(result !== undefined ? { result } : { error: { code: -32601, message: 'not found' } }) }));
  });
});
await new Promise((ok) => up.listen(0, '127.0.0.1', ok));
const port = await new Promise((ok) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); });
const fdir = fs.mkdtempSync(path.join(dir, 'fw-'));
const fenv = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_') && !k.startsWith('STUB_'))), ...baseEnv(fdir), LEEWAY_EXECUTION: 'off', LEEWAY_DAILY_LIMIT_USD: '20', LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_MICRO_ALLOWANCE_USD: '1', LEEWAY_REQUIRE_APPROVAL: 'false', LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000' };
const fs0 = seed(fenv, [{ valueUsd: 5, counterparty: REAL, memo: 'paid before' }]);
check('firewall: ledger seeded with one payment to the known address', fs0.status === 0, fs0.stderr);
const proxy = await new Promise((ok, no) => {
  const c = spawn(process.execPath, ['--import', PRELOAD, SERVER, 'proxy', '--upstream', `http://127.0.0.1:${up.address().port}`, '--port', String(port)], { env: fenv, stdio: ['ignore', 'ignore', 'pipe'] });
  let err = '';
  const t = setTimeout(() => no(new Error(`proxy did not start: ${err}`)), 30000);
  c.stderr.on('data', (d) => { err += d; if (/listening on/.test(err)) { clearTimeout(t); ok(c); } });
  c.on('exit', (code) => { clearTimeout(t); no(new Error(`proxy exited ${code}: ${err}`)); });
});
let id = 1;
const rpcCall = async (method, params) => (await fetch(`http://127.0.0.1:${port}/`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: id++, method, params }) })).json();
const forwarded = (method, k) => seen.slice(k).some((x) => x.method === method);
const SENDER = '0x1234567890123456789012345678901234567890';
const wei = (usd) => '0x' + (BigInt(Math.round(usd * 1e6)) * 10n ** 12n / 3000n).toString(16);
const parkedLookalike = (r) => r.error?.code === -32040 && new RegExp(`look-alike address: ${POISON} looks like ${REAL} you paid before`).test(JSON.stringify(r.error));
try {
  let k = seen.length;
  const f1 = await rpcCall('eth_sendTransaction', [{ from: SENDER, to: getAddress(POISON), value: wei(0.5) }]);
  check('firewall: eth_sendTransaction of $0.50 to the look-alike is parked (-32040) with the reason, not forwarded', parkedLookalike(f1) && !forwarded('eth_sendTransaction', k), JSON.stringify(f1.error ?? f1.result).slice(0, 400));
  k = seen.length;
  const f2 = await rpcCall('eth_sendTransaction', [{ from: SENDER, to: REAL, value: wei(0.5) }]);
  check('firewall: eth_sendTransaction to the exact known address is forwarded as before', f2.result === '0x' + 'aa'.repeat(32) && forwarded('eth_sendTransaction', k), JSON.stringify(f2.error ?? ''));
  k = seen.length;
  const f3 = await rpcCall('eth_sendTransaction', [{ from: SENDER, to: NEW, value: wei(0.5) }]);
  check('firewall: eth_sendTransaction to a brand-new unrelated address is forwarded as before', f3.result === '0x' + 'aa'.repeat(32) && forwarded('eth_sendTransaction', k), JSON.stringify(f3.error ?? ''));
  const typed = (to) => ({ types: { EIP712Domain: [{ name: 'name', type: 'string' }, { name: 'version', type: 'string' }, { name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' }], TransferWithAuthorization: [{ name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' }] }, primaryType: 'TransferWithAuthorization', domain: { name: 'USDC', version: '2', chainId: 84532, verifyingContract: USDC }, message: { from: SENDER, to, value: '100000', validAfter: '0', validBefore: '9999999999', nonce: '0x' + randomBytes(32).toString('hex') } });
  k = seen.length;
  const f4 = await rpcCall('eth_signTypedData_v4', [SENDER, JSON.stringify(typed(POISON))]);
  check('firewall: an EIP-3009 transfer authorization ($0.10) to the look-alike is parked with the reason, not forwarded', parkedLookalike(f4) && !forwarded('eth_signTypedData_v4', k), JSON.stringify(f4.error ?? f4.result).slice(0, 400));
  k = seen.length;
  const f5 = await rpcCall('eth_signTypedData_v4', [SENDER, JSON.stringify(typed(REAL))]);
  check('firewall: the same authorization to the exact known address is forwarded as before', f5.result === '0x' + 'bb'.repeat(65) && forwarded('eth_signTypedData_v4', k), JSON.stringify(f5.error ?? ''));
} finally {
  proxy.kill();
  up.close();
}

fs.rmSync(dir, { recursive: true, force: true });
console.log(failed ? `\n${failed} of ${passed + failed} look-alike checks failed` : `\nall ${passed} look-alike checks passed`);
// exit code without process.exit(): exiting while the stdio transports close trips a libuv assertion on Windows
process.exitCode = failed ? 1 : 0;
setTimeout(() => process.exit(process.exitCode), 2000).unref();
