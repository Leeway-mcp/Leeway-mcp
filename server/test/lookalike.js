// Look-alike recipients (address poisoning) on the server side: the shared rule (src/lookalike-core.js, synced into
// Leeway Guard), the known set read from the verified ledger and the owner's configuration, the policy decision
// (needs_approval with a reason naming both addresses), no cover by the micro-allowance, a grant, a budget session or an
// intent mandate, an owner approval that confirms the address once, the settings and their bounds, then end to end: MCP
// send_transaction and x402_pay over stdio and the Leeway Firewall, both with the chain stub. Red team AD: an untrusted
// config file never makes an address known (AD-2), forwarded transfers and calldata-only recipients are compared (AD-1),
// a confirmed look-alike is known afterwards (AD-3), agents see only a shortened diff (AD-4). Offline.
// (1.3.0) LEEWAY_UNKEYED_OWNER, the opt-out npm test sets for suites written before owner actions needed an owner key,
// survives this suite's LEEWAY_* scrubbing; test/owner-key.js tests the default.
process.env.LEEWAY_X402_ALLOW_LOOPBACK = 'on'; // the mock x402 / MPP merchants are on 127.0.0.1 (since 1.4.0 merchants are public https only without it); child processes inherit it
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
const FWD = '0xd15e' + '5'.repeat(32) + 'd15e';     // a disperse / forwarder contract the owner allowlisted
const BRIDGE = '0xb41d' + '6'.repeat(32) + 'b41d';  // a bridge depositor: the recipient lives only in the calldata
const ROUTER = '0x7007' + '8'.repeat(32) + '7007';  // a router with a recipient argument (tokens leave a pool)
const POOL = '0x9001' + '9'.repeat(32) + '9001';
const TOK = '0x70c0' + '4'.repeat(32) + '70c0';     // a non-curated ERC-20 the owner allowlisted
const VANITY = '0x1a2b' + '7'.repeat(32) + '9f0e';  // a legitimate payee that happens to share 4 + 4 characters with REAL
const PROTO = '0x' + 'ab'.repeat(20);               // chain stub: a protocol contract without events
const word = (n) => BigInt(n).toString(16).padStart(64, '0');
const depositData = (to) => '0xf340fa01' + pad(to);  // deposit(address recipientOnTheOtherChain)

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
Object.keys(process.env).filter((k) => k.startsWith('LEEWAY_') && k !== 'LEEWAY_UNKEYED_OWNER').forEach((k) => delete process.env[k]);
const baseEnv = (d) => ({
  HOME: d, USERPROFILE: d, LEEWAY_CONFIG: 'none', LEEWAY_LEDGER: path.join(d, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(d, 'ledger.jsonl'), LEEWAY_APPROVALS: path.join(d, 'approvals.json'), LEEWAY_GRANTS: path.join(d, 'grants.json'),
  LEEWAY_SESSIONS: path.join(d, 'sessions.json'), LEEWAY_INTENTS: path.join(d, 'intents.json'), LEEWAY_OWNER_KEY_FILE: path.join(d, 'no-owner-key.json'), LEEWAY_AGENT_KEY_FILE: path.join(d, 'no-key.json'),
  LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_APPROVAL_WEBHOOK: '', LEEWAY_RADAR: 'off',
});
Object.assign(process.env, baseEnv(dir), {
  LEEWAY_AGENT_KEY: generatePrivateKey(), LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_EXECUTION: 'on', LEEWAY_OWNER_PUBKEY: '',
  LEEWAY_DAILY_LIMIT_USD: '500', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '1', LEEWAY_REQUIRE_APPROVAL: 'true', LEEWAY_GRANT_MAX_USD: '100',
  LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', LEEWAY_COUNTERPARTY_LIMITS: `${CONF}=100`,
  LEEWAY_CONTRACT_ALLOWLIST: `base-sepolia:${FWD},base-sepolia:${BRIDGE},base-sepolia:${ROUTER},base-sepolia:${TOK}`,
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
const { simulateV1Answer, NATIVE } = await import('./fixtures/sim-v1.mjs');
const { calldataAddresses } = await import('../src/onchain.js');
check('defaults: 4 and 4, no configuration error', P.policy.lookalikePrefix === 4 && P.policy.lookalikeSuffix === 4 && !configErrors.some((e) => /LOOKALIKE/.test(e)));

const reasonsOf = (r) => JSON.stringify([r.reason, r.reasons, r.policy?.reasons, r.simulation?.policy?.reasons, r.mandate_refused]);
// the agent-facing text (tool results, policy_check, Firewall clients): a shortened diff of both, no source (AD-4)
const shortReason = (target = POISON, known = REAL) => `look-alike address: ${L.showDiff(target, known)} looks like a counterparty known to the owner (${L.showDiff(known, target)}; same first 4 and last 4 hex characters, a different address)`;
const lookalikeReason = (r, target = POISON, known = REAL) => reasonsOf(r).includes(shortReason(target, known));
// the owner's text (approval channels, CLI): both full addresses and the source
const ownerReason = (reasons, target = POISON, known = REAL, where = 'you paid before') => JSON.stringify(reasons).includes(`look-alike address: ${target} looks like ${known} ${where} (same first 4 and last 4 hex characters`);
const leaks = (r, known = REAL) => JSON.stringify(r).includes(known) || /you paid before|allowlist or counterparty budgets/.test(JSON.stringify(r));

// known: paid on two UTC days without an owner (red team AE: one payment the policy let through alone never makes an
// address known)
const YESTERDAY = Date.now() - 86_400_000;
P.record({ valueUsd: 5, counterparty: REAL, memo: 'tx paid REAL', meta: { tool: 'tx', chain: 'base' }, now: YESTERDAY });
P.record({ valueUsd: 5, counterparty: REAL, memo: 'tx paid REAL', meta: { tool: 'tx', chain: 'base' } });
const e1 = P.evaluate({ valueUsd: 0.5, recipient: POISON });
check('a $0.50 transfer to a look-alike of an address paid before needs approval (the micro-allowance does not cover it)', e1.decision === 'needs_approval' && !e1.reasons.some((r) => /micro-payment allowance/.test(r)), e1.reasons.join('; '));
check('AD-4: the agent-facing reason shows a shortened diff of both addresses and the rule, never the known address in full or where it is known from', lookalikeReason(e1) && /possible address poisoning/.test(e1.reasons[0]) && !leaks(e1), e1.reasons[0]);
check('AD-4: the structured hit names the target and only a shortened diff of the known address (no source)', e1.lookalike?.length === 1 && e1.lookalike[0].address === POISON && e1.lookalike[0].looks_like === '0x1a2b…333333…9f0e' && !('source' in e1.lookalike[0]), JSON.stringify(e1.lookalike));
const ownerE1 = P.lookalikeOwnerReasons(e1.reasons, e1);
check('AD-4: the owner\'s text (lookalikeOwnerReasons) names both full addresses, "you paid before" and the differing middle', ownerReason(ownerE1) && ownerE1[0].includes('0x1a2b…cccccc…9f0e vs 0x1a2b…333333…9f0e') && P.agentReason(ownerE1[0]) === e1.reasons[0], ownerE1[0]);
check('case does not matter: the checksummed look-alike is held the same way', P.evaluate({ valueUsd: 0.5, recipient: getAddress(POISON) }).lookalike?.[0]?.address === POISON);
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
check('configured counterparties (environment) count as known: a look-alike of a LEEWAY_COUNTERPARTY_LIMITS address is held; the owner sees the source, the agent does not', cf.decision === 'needs_approval' && ownerReason(P.lookalikeOwnerReasons(cf.reasons, cf), CONF_LIKE, CONF, 'from your allowlist or counterparty budgets') && !leaks(cf, CONF), cf.reasons.join('; '));
check('AD-2: without a config file, or with a trusted one, the configured part of the known set is the policy in force', P.configKnownAddresses(null, null).includes(CONF) && P.configKnownAddresses({ exists: true, trusted: true }, { LEEWAY_ALLOWLIST: NEW }).includes(CONF) && !P.configKnownAddresses({ exists: true, trusted: true }, { LEEWAY_ALLOWLIST: NEW }).includes(NEW));
check('AD-2: with an untrusted config file, only the environment from before the file counts (allowlist and counterparty budgets)', P.configKnownAddresses({ exists: true, trusted: false }, { LEEWAY_ALLOWLIST: `${NEW}, api.example.com`, LEEWAY_COUNTERPARTY_LIMITS: `${getAddress(NEW2)}=5,api.x.example=2` }).join() === [NEW, NEW2].join());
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
const ptOnce = P.evaluate({ valueUsd: 0.05, merchant: 'api.y.example', parties: [PTL], x402: true, x402Host: 'api.y.example' });
const xe = P.ledgerSnapshot().entries.at(-1);
P.record({ valueUsd: 0.05, counterparty: 'api.x.example', memo: 'x402', meta: { tool: 'x402', chain: 'base', payTo: getAddress(PT) }, now: YESTERDAY });
check('a $0 action the policy let through on its own does not make its address known', !P.evaluate({ valueUsd: 0.5, recipient: R0L }).lookalike);
check('dust below $0.01 the policy let through on its own does not either', !P.evaluate({ valueUsd: 0.5, recipient: RDL }).lookalike);
check('a $0 action an owner approval covered does', P.evaluate({ valueUsd: 0.5, recipient: RAL }).lookalike?.[0]?.looks_like === L.showDiff(RA, RAL));
check('AE: one x402 spend the policy let through records the pay-to (lower case) but does not make it known', xe.payTo === PT && !ptOnce.lookalike, JSON.stringify(xe));
check('AE: a pay-to paid on a second UTC day is known', P.evaluate({ valueUsd: 0.05, merchant: 'api.y.example', parties: [PTL], x402: true, x402Host: 'api.y.example' }).lookalike?.[0]?.looks_like === L.showDiff(PT, PTL));

/* ================= executor: micro-allowance, grant, session, mandate, owner approval ================= */
const chain = chainMock({ usdc: USDC });
const sent = [];
const stub = { name: 'stub', capabilities: { sendTransaction: true, swaps: true, x402: true }, getAddress: async () => FROM, sendTransaction: async (c, x) => { sent.push(x); return { hash: '0x' + 'ab'.repeat(32), onchain_status: 'confirmed' }; }, sendCalls: async (c, xs) => { sent.push(...xs); return xs.map(() => ({ hash: '0x' + 'ab'.repeat(32), onchain_status: 'confirmed' })); }, signTypedData: async () => '0x' + '11'.repeat(65) };
const ctx = { CHAINS, rpc: chain.rpc, getJSON: prices, tokenSecurity: async () => null, addressSecurity: async () => ({}), evaluate: P.evaluate, contractCallCheck, signer: stub };
const ETH_3USD = 10n ** 15n, ETH_030 = ETH_3USD / 10n; // $3 and $0.30 at the mock's ETH price
const tx = (to, valueWei, o = {}) => X.executeTx(ctx, { chain: 'base-sepolia', to, valueWei, ...o });

let n = sent.length;
const x1 = await tx(POISON, ETH_030);
check('send_transaction: $0.30 to the look-alike is parked for the owner, nothing sent; the agent sees the shortened reason only (AD-4)', x1.status === 'pending_approval' && sent.length === n && lookalikeReason(x1) && !leaks(x1), reasonsOf(x1));
const ap1 = A.listApprovals().find((a) => a.id === x1.approval_id);
check('the stored approval request (owner channels, CLI) names both full addresses and the source, and offers no grant from it', ap1 && ap1.grantable === false && ownerReason(ap1.reasons), JSON.stringify(ap1 && { grantable: ap1.grantable, reasons: ap1.reasons }));
check('AD-4: the agent\'s view of that approval (approval_status, list_approvals, the card) is shortened again', ((v) => lookalikeReason(v) && !leaks(v))(A.agentApprovalView(ap1)), JSON.stringify(A.agentApprovalView(ap1)?.reasons));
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
check('claimMandate: a look-alike found among the parties (its re-evaluation sees only the merchant) still refuses the mandate', !cm.claim && /a mandate never covers a look-alike address \(0x1a2bc.* looks like 0x1a2b…333333…9f0e\)/.test(cm.refused?.[0]?.why ?? ''), JSON.stringify(cm.refused));

// budget session (x402)
const sess = P.createSession({ merchants: ['api.shop.example'], budgetUsd: 20, perPaymentUsd: 5, hours: 1 });
const sx = (payTo) => P.evaluate({ valueUsd: 3, merchant: 'api.shop.example', parties: [payTo], x402: true, x402Host: 'api.shop.example' });
check('control: the budget session covers a $3 x402 payment to a new pay-to', sx(NEW).decision === 'allow' && sx(NEW).session === sess.id);
const s2 = sx(POISON);
check('the budget session does not cover a $3 payment whose pay-to is a look-alike, and says why', s2.decision === 'needs_approval' && !s2.session && lookalikeReason(s2) && s2.reasons.some((r) => /a look-alike address is involved \(or not every recipient could be checked for one\), and sessions and grants never cover that/.test(r)), s2.reasons.join('; '));

// owner approval confirms the address once; it is then known
n = sent.length;
A.decide(x1.approval_id, 'approve', 'cli');
const o1 = await tx(POISON, ETH_030, { approvalId: x1.approval_id });
check('an owner approval sends the look-alike once (a human confirmed the full address)', o1.status === 'sent' && o1.approved_by === x1.approval_id && sent.length === n + 1, reasonsOf(o1));
const o2 = await tx(POISON, ETH_030);
check('after that payment the address is known: the next $0.30 to it is sent under the micro-allowance', o2.status === 'sent' && o2.approved_by === 'policy', reasonsOf(o2));
check('and the original address is still known, not a look-alike of the new one', (await tx(REAL, ETH_030)).status === 'sent');

/* ================= AD-1: forwarded transfers and calldata-only recipients ================= */
const lcs = (x) => String(x).toLowerCase();
const T_XFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const xfer = (token, a, b, v) => ({ address: token, topics: [T_XFER, '0x' + pad(a), '0x' + pad(b)], data: '0x' + word(v) });
// POISON itself is known by now (the owner approved it above): AD-1 uses a fresh look-alike of REAL
const P2 = '0x1a2b' + 'd'.repeat(32) + '9f0e';
const fwdChain = chainMock({ usdc: USDC });
const fwdRpc = async (c, method, params) => {
  if (method === 'eth_getCode' && [FWD, BRIDGE, ROUTER, TOK, POOL].includes(lcs(params[0]))) return '0x6080';
  if (method === 'eth_call' && lcs(params[0]?.to) === TOK) { const sel = lcs(params[0].data).slice(0, 10); if (sel === '0x313ce567') return '0x' + word(6); if (sel === '0x95d89b41') throw new Error('execution reverted'); }
  if (method === 'eth_simulateV1') {
    return simulateV1Answer(params, (x) => {
      const to = lcs(x.to), d = lcs(x.data || x.input || '0x'), v = BigInt(x.value ?? 0);
      // disperseEther(address[] recipients, uint256[] values): the contract forwards the value it received
      if (to === FWD) return [xfer(NATIVE, x.from, FWD, v), xfer(NATIVE, FWD, '0x' + d.slice(-168, -128), v)];
      // deposit(address): value locked here; the recipient gets it on another chain
      if (to === BRIDGE) return [xfer(NATIVE, x.from, BRIDGE, v)];
      // swapExactETHForTokens(amountOutMin, path, to, deadline) style: the pool pays USDC to the recipient argument
      if (to === ROUTER) return [xfer(NATIVE, x.from, POOL, v), xfer(USDC, POOL, '0x' + d.slice(10 + 64 * 2 + 24, 10 + 64 * 3), 300_000n)];
      if (to === TOK && d.startsWith('0xa9059cbb')) return [xfer(TOK, x.from, '0x' + d.slice(34, 74), BigInt('0x' + d.slice(74, 138)))];
      if (d === '0x' && v > 0n) return [xfer(NATIVE, x.from, to, v)];
      return [];
    });
  }
  return fwdChain.rpc(c, method, params);
};
const fctx = { ...ctx, rpc: fwdRpc };
const ftx = (to, data, valueWei = 0n, o = {}) => X.executeTx(fctx, { chain: 'base-sepolia', to, data, valueWei, ...o });
const disperse = (to, v) => '0xe63d38ed' + word(0x40) + word(0x80) + word(1) + pad(to) + word(1) + word(v);
const routerSwap = (to) => '0x7ff36ab5' + word(0) + word(0x80) + pad(to) + word(4102444800) + word(2) + pad(NATIVE) + pad(USDC);
n = sent.length;
const f0 = await ftx(FWD, disperse(NEW, ETH_030), ETH_030);
check('AD-1 control: $0.30 through the allowlisted disperse contract to a new address is sent', f0.status === 'sent' && sent.length === n + 1, reasonsOf(f0));
n = sent.length;
const f1 = await ftx(FWD, disperse(P2, ETH_030), ETH_030);
check('AD-1: $0.30 the allowlisted disperse contract forwards to the look-alike is parked (traced transfer recipient)', f1.status === 'pending_approval' && sent.length === n && lookalikeReason(f1, P2), reasonsOf(f1));
const f2 = await ftx(BRIDGE, depositData(P2), ETH_030);
check('AD-1: a bridge deposit whose recipient is the look-alike only in the calldata is parked', f2.status === 'pending_approval' && lookalikeReason(f2, P2), reasonsOf(f2));
const f2c = await ftx(BRIDGE, depositData(NEW), ETH_030);
check('AD-1 control: the same bridge deposit for a new address is sent', f2c.status === 'sent', reasonsOf(f2c));
const f3 = await ftx(ROUTER, routerSwap(P2), ETH_030);
check('AD-1: a router swap whose output goes to the look-alike (recipient argument, tokens leave a pool) is parked', f3.status === 'pending_approval' && lookalikeReason(f3, P2), reasonsOf(f3));
const gF = P.createGrant({ counterparty: FWD, maxUsdTotal: 50, hours: 1 });
const f4 = await ftx(FWD, disperse(P2, ETH_3USD * 3n), ETH_3USD * 3n);
check('AD-1: an owner grant for the forwarder does not cover $9 forwarded to the look-alike', f4.status === 'pending_approval' && lookalikeReason(f4, P2) && !/^grant:/.test(f4.approved_by ?? ''), reasonsOf(f4));
const f4c = await ftx(FWD, disperse(NEW, ETH_3USD * 3n), ETH_3USD * 3n);
check('AD-1 control: the grant for the forwarder covers $9 forwarded to a new address', f4c.status === 'sent' && f4c.approved_by === `grant:${gF.id}`, reasonsOf(f4c));
check('calldataAddresses: finds an address at any byte offset (aligned, inside a nested call, packed) and skips numbers and padding', ((a) => a.includes(POISON) && a.includes(NEW) && a.includes(NEW2) && !a.includes('0x' + word(10n ** 18n).slice(24)) && !a.some((x) => x.startsWith('0x' + '0'.repeat(20))) && !a.truncated)(calldataAddresses('0x12345678' + pad(POISON) + word(10n ** 18n) + '9abcdef0' + pad(NEW) + 'ff' + pad(NEW2).slice(0, 64))));
// red team AE: an address that starts with 0000 (a gas-saving vanity address, and its look-alikes) is read too
const Z0 = '0x0000' + 'ab'.repeat(16) + 'cd12', Z0L = '0x0000' + 'ef'.repeat(16) + 'cd12';
check('AE: calldataAddresses reads an address with four leading zeros', calldataAddresses('0x12345678' + pad(Z0L) + word(5)).includes(Z0L));
check('AE: calldataAddresses marks a scan that reached its cap', calldataAddresses('0x12345678' + pad(POISON) + pad(NEW) + pad(NEW2), 2).truncated === true);
{
  P.record({ valueUsd: 2, counterparty: Z0, memo: 'tx Z0', approval: 'ABCDEF34' });
  const z = P.evaluate({ valueUsd: 0.5, recipient: NEW, lookalike: calldataAddresses('0xa9059cbb' + pad(Z0L) + word(10n ** 6n)) });
  check('AE: a look-alike of a known 0000-prefixed address found in calldata is held', z.decision === 'needs_approval' && z.lookalike?.some((l) => l.address === Z0L), JSON.stringify(z.reasons));
  const capped = P.evaluate({ valueUsd: 0.5, recipient: NEW, lookalike: [], lookalikeIncomplete: true });
  check('AE: a scan that stopped at its cap fails closed: a human decides, the micro-allowance does not cover it', capped.decision === 'needs_approval' && capped.lookalikeIncomplete === true && capped.reasons.some((r) => /more address-shaped words than the look-alike check reads/.test(r)) && !capped.reasons.some((r) => /micro-payment allowance/.test(r)), JSON.stringify(capped.reasons));
}
check('calldataAddresses: the sender\'s own address and a plain revoke\'s spender are not candidates (approve(POISON, 0) on USDC is not held)', ((r) => r.status === 'sent' && !lookalikeReason(r))(await X.executeTx(ctx, { chain: 'base-sepolia', to: USDC, data: '0x095ea7b3' + pad(POISON) + word(0), valueWei: 0n })));
// performance: one pass over the calldata, one O(1) lookup per candidate
const huge = '0x12345678' + Array.from({ length: 8192 }, (_, i) => (i % 3 === 0 ? pad('0x' + randomBytes(20).toString('hex')) : randomBytes(32).toString('hex'))).join(''); // 256 KiB
const zeros = '0x12345678' + '0'.repeat(2 * 256 * 1024);
const tc = process.hrtime.bigint();
const cands = calldataAddresses(huge);
const looked = cands.filter((a) => big.match(a)).length;
const hugeMs = Number(process.hrtime.bigint() - tc) / 1e6;
const tz = process.hrtime.bigint();
const zc = calldataAddresses(zeros);
const zeroMs = Number(process.hrtime.bigint() - tz) / 1e6;
check(`calldata scan: 256 KiB with ${cands.length} address words, each looked up in the 200,000-address index: ${hugeMs.toFixed(1)} ms; 256 KiB of zeros: ${zeroMs.toFixed(1)} ms (budget 250 ms each)`, hugeMs < 250 && zeroMs < 250 && cands.length > 2000 && cands.length <= 4096 && zc.length === 0, `hits ${looked}`);

/* ================= AD-3: a confirmed look-alike is known afterwards ================= */
const tokPay = (o = {}) => ftx(TOK, '0xa9059cbb' + pad(VANITY) + word(2_000_000n), 0n, o); // 2 TOK, priced like USDC by the mock: $2
const v1 = await tokPay();
check('AD-3: $2 of an allowlisted, non-curated token to a payee that shares 4 + 4 characters with REAL is parked as a look-alike', v1.status === 'pending_approval' && lookalikeReason(v1, VANITY), reasonsOf(v1));
A.decide(v1.approval_id, 'approve', 'cli');
const v2 = await tokPay({ approvalId: v1.approval_id });
const vEntry = P.ledgerSnapshot().entries.filter((e) => e.valueUsd != null).at(-1);
check('AD-3: the owner approves it once; the ledger entry (counterparty: the token) records the confirmed address', v2.status === 'sent' && vEntry.counterparty === TOK && JSON.stringify(vEntry.confirmed) === JSON.stringify([VANITY]) && vEntry.approval === v1.approval_id, JSON.stringify({ status: v2.status, counterparty: vEntry.counterparty, confirmed: vEntry.confirmed }));
const v3 = await tokPay();
check('AD-3: the second payment to the confirmed address is no longer a look-alike (it still needs the owner rule\'s approval at $2)', v3.status === 'pending_approval' && !(v3.simulation?.policy?.lookalike) && !lookalikeReason(v3, VANITY), reasonsOf(v3));
const gTok = P.createGrant({ counterparty: TOK, maxUsdTotal: 50, hours: 1 });
const v4 = await tokPay();
check('AD-3: and a grant can now cover it', v4.status === 'sent' && v4.approved_by === `grant:${gTok.id}`, reasonsOf(v4));
check('AD-3: only an owner approval writes `confirmed` (a grant-covered spend does not)', !('confirmed' in P.ledgerSnapshot().entries.filter((e) => e.valueUsd != null).at(-1)));

/* ================= settings, configuration file, broken chain (child processes) ================= */
const child = (code, extra = {}) => {
  const d = fs.mkdtempSync(path.join(dir, 'c-'));
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => (!k.startsWith('LEEWAY_') || k === 'LEEWAY_UNKEYED_OWNER'))), ...baseEnv(d), ...extra };
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', `const P = await import(${JSON.stringify(POLICY_URL)}); const { configErrors } = await import(${JSON.stringify(pathToFileURL(path.join(HERE, '..', 'src', 'config.js')).href)}); ${code}`], { env, encoding: 'utf8', timeout: 60000 });
  return { out: r.stdout.trim(), err: r.stderr.trim(), d };
};
const c3 = child(`P.record({ valueUsd: 5, counterparty: '${REAL}', now: Date.now() - 86_400_000 }); P.record({ valueUsd: 5, counterparty: '${REAL}' }); console.log(JSON.stringify({ p: P.policy.lookalikePrefix, s: P.policy.lookalikeSuffix, l: P.lookalikesOf(['${nearMisses['matches 3 + 4 only']}']).length, e: configErrors }));`, { LEEWAY_LOOKALIKE_PREFIX: '3', LEEWAY_LOOKALIKE_SUFFIX: '3' });
const j3 = JSON.parse(c3.out || '{}');
check('LEEWAY_LOOKALIKE_PREFIX=3 / SUFFIX=3: a 3 + 4 match is held', j3.p === 3 && j3.s === 3 && j3.l === 1 && j3.e?.length === 0, c3.out + c3.err);
const cbad = child(`console.log(JSON.stringify({ p: P.policy.lookalikePrefix, s: P.policy.lookalikeSuffix, e: configErrors.filter((x) => /LOOKALIKE/.test(x)) }));`, { LEEWAY_LOOKALIKE_PREFIX: '2', LEEWAY_LOOKALIKE_SUFFIX: '4.5' });
const jb = JSON.parse(cbad.out || '{}');
check('out of bounds or not whole (2, 4.5): configuration errors (the server refuses to start), falling back to 3, the most sensitive', jb.p === 3 && jb.s === 3 && jb.e?.length === 2 && jb.e.every((x) => /expected a whole number from 3 up to 6/.test(x)), cbad.out + cbad.err);
const boot = spawnSync(process.execPath, [SERVER, 'doctor'], { env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => (!k.startsWith('LEEWAY_') || k === 'LEEWAY_UNKEYED_OWNER'))), ...baseEnv(fs.mkdtempSync(path.join(dir, 'b-'))), LEEWAY_LOOKALIKE_PREFIX: '7' }, encoding: 'utf8', timeout: 60000 });
check('the server reports LEEWAY_LOOKALIKE_PREFIX=7 as invalid', /LEEWAY_LOOKALIKE_PREFIX="7" is invalid/.test(boot.stdout + boot.stderr), (boot.stdout + boot.stderr).slice(0, 300));
const merge = (env, values, trusted = false) => { const e = { ...env }; const st = C.mergeConfig(e, values, { trusted }); return { e, st }; };
const mlow = merge({}, { LEEWAY_LOOKALIKE_PREFIX: '3' }), mhigh = merge({}, { LEEWAY_LOOKALIKE_SUFFIX: '6' });
check('config file: lowering the compared characters (stricter) is applied; raising them (looser) is not', mlow.e.LEEWAY_LOOKALIKE_PREFIX === '3' && mhigh.e.LEEWAY_LOOKALIKE_SUFFIX !== '6' && mhigh.st.ignored.some((x) => x.key === 'LEEWAY_LOOKALIKE_SUFFIX') && C.KNOWN_KEYS.has('LEEWAY_LOOKALIKE_PREFIX') && C.KNOWN_KEYS.has('LEEWAY_LOOKALIKE_SUFFIX'), JSON.stringify([mlow.st, mhigh.st]));
// AD-2: an untrusted config file (every file on Windows; a file the agent's OS user can write elsewhere) may add an
// allowlist or a counterparty budget (tightening), but never makes an address known
const LOADCFG_URL = pathToFileURL(path.join(HERE, '..', 'src', 'load-config.js')).href;
const cfgChild = (fileText, extra = {}) => {
  const d = fs.mkdtempSync(path.join(dir, 'cfg-'));
  const cfg = path.join(d, 'config.env');
  if (fileText != null) fs.writeFileSync(cfg, fileText);
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => (!k.startsWith('LEEWAY_') || k === 'LEEWAY_UNKEYED_OWNER'))), ...baseEnv(d), LEEWAY_CONFIG: fileText == null ? 'none' : cfg, LEEWAY_MICRO_ALLOWANCE_USD: '1', LEEWAY_REQUIRE_APPROVAL: 'true', LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', ...extra };
  const code = `await import(${JSON.stringify(LOADCFG_URL)}); const { loaded } = await import(${JSON.stringify(pathToFileURL(path.join(HERE, '..', 'src', 'configfile.js')).href)}); const P = await import(${JSON.stringify(POLICY_URL)});
    P.record({ valueUsd: 5, counterparty: '${REAL}', memo: 'paid REAL', now: Date.now() - 86_400_000 }); P.record({ valueUsd: 5, counterparty: '${REAL}', memo: 'paid REAL' });
    const g = P.createGrant({ counterparty: '${POISON}', maxUsdTotal: 50, hours: 1 });
    const a = P.evaluate({ valueUsd: 0.5, recipient: '${POISON}' }), b = P.evaluate({ valueUsd: 3, recipient: '${POISON}' });
    console.log(JSON.stringify({ trusted: loaded.status.trusted, exists: loaded.status.exists, applied: [...loaded.status.applied, ...loaded.status.tightened], micro: a.decision, microLook: Boolean(a.lookalike), grant: b.decision, grantId: b.grant ?? null }));`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { env, encoding: 'utf8', timeout: 60000 });
  try { return JSON.parse(r.stdout.trim()); } catch { return { err: r.stderr.slice(0, 300) }; }
};
const k0 = cfgChild(null, { LEEWAY_COUNTERPARTY_LIMITS: `${POISON}=5` });
check('AD-2 control: a counterparty budget for the address in the environment (the owner\'s own configuration) makes it known', k0.micro === 'allow' && !k0.microLook, JSON.stringify(k0));
const k1 = cfgChild(`LEEWAY_COUNTERPARTY_LIMITS=${POISON}=5\n`);
check('AD-2: an untrusted config file that adds a counterparty budget for the look-alike: applied (it tightens), but the look-alike is still held; no micro-allowance, no grant', k1.exists && !k1.trusted && k1.applied.includes('LEEWAY_COUNTERPARTY_LIMITS') && k1.micro === 'needs_approval' && k1.microLook && k1.grant === 'needs_approval' && !k1.grantId, JSON.stringify(k1));
const k2 = cfgChild(`LEEWAY_ALLOWLIST=${REAL},${POISON}\n`);
check('AD-2: an untrusted config file that sets an allowlist naming the look-alike: the look-alike is still held; no micro-allowance, no grant', k2.exists && !k2.trusted && k2.applied.includes('LEEWAY_ALLOWLIST') && k2.micro === 'needs_approval' && k2.microLook && k2.grant === 'needs_approval' && !k2.grantId, JSON.stringify(k2));

// an entry of a broken chain never makes an address known
const cb = child(`P.record({ valueUsd: 5, counterparty: '${NEW}' }); P.record({ valueUsd: 5, counterparty: '${REAL}', now: Date.now() - 86_400_000 }); P.record({ valueUsd: 5, counterparty: '${REAL}' }); console.log('ok');`);
const lf = path.join(cb.d, 'ledger.jsonl');
const lines = fs.readFileSync(lf, 'utf8').trim().split('\n');
const tampered = JSON.parse(lines[0]); tampered.memo = 'edited';
fs.writeFileSync(lf, [JSON.stringify(tampered), ...lines.slice(1)].join('\n') + '\n');
const cb2 = spawnSync(process.execPath, ['--input-type=module', '-e', `const P = await import(${JSON.stringify(POLICY_URL)}); console.log(JSON.stringify({ ok: P.verifyLedger().ok, l: P.lookalikesOf(['${POISON}']).length }));`], { env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => (!k.startsWith('LEEWAY_') || k === 'LEEWAY_UNKEYED_OWNER'))), ...baseEnv(cb.d) }, encoding: 'utf8', timeout: 60000 });
const jc = JSON.parse(cb2.stdout.trim() || '{}');
check('a ledger whose chain breaks: entries from the break on never make an address known', cb.out === 'ok' && jc.ok === false && jc.l === 0, cb2.stdout + cb2.stderr);

/* ================= MCP over stdio with the chain stub: send_transaction and x402_pay ================= */
const PK = generatePrivateKey();
const AGENT = privateKeyToAccount(PK).address.toLowerCase();
// the payments made before, recorded after the owner state was anchored on the empty ledger (as a fresh state folder's first
// server start anchors it): seeded first, the server's first start would anchor on a ledger that already had entries, which
// 1.9.0 treats as an owner state started over and bounds by Leeway's defaults (execution off, a $5 micro daily cap)
const seed = (env, entries) => spawnSync(process.execPath, ['--input-type=module', '-e', `const O = await import(${JSON.stringify(POLICY_URL.replace(/policy\.js$/, 'ownerstate.js'))}); O.evaluateOwnerState({ write: true }); const P = await import(${JSON.stringify(POLICY_URL)}); for (const e of ${JSON.stringify(entries)}) P.record(e);`], { env, encoding: 'utf8', timeout: 60000 });
const parse = (r) => { const t = r?.content?.[0]?.text ?? ''; try { return r?.isError ? { _isError: true, _text: t } : JSON.parse(t); } catch { return { _text: t, _isError: Boolean(r?.isError) }; } };
async function mcp(name, { setup = [], calls, env: extra = {} }) {
  const d = fs.mkdtempSync(path.join(dir, `mcp-${name}-`));
  const env = {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: d, USERPROFILE: d, TEMP: process.env.TEMP, TMP: process.env.TMP, ...baseEnv(d),
    // the owner's setup grants are unsigned (no owner key here): they need the opt-out npm test sets (1.3.0)
    ...(process.env.LEEWAY_UNKEYED_OWNER && { LEEWAY_UNKEYED_OWNER: process.env.LEEWAY_UNKEYED_OWNER }),
    LEEWAY_AGENT_KEY: PK, LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_ACCOUNT: 'eoa', LEEWAY_MICRO_ALLOWANCE_USD: '1', LEEWAY_REQUIRE_APPROVAL: 'true',
    LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', STUB_LOG: path.join(d, 'stub.jsonl'), ...extra,
  };
  const s = seed(env, [{ valueUsd: 5, counterparty: REAL, memo: 'paid before', meta: { tool: 'tx', chain: 'base-sepolia' }, now: Date.now() - 86_400_000 }, { valueUsd: 5, counterparty: REAL, memo: 'paid before', meta: { tool: 'tx', chain: 'base-sepolia' } }]);
  if (s.status !== 0) throw new Error(`seed failed: ${s.stderr}`);
  for (const argv of setup) { const r = spawnSync(process.execPath, ['--import', PRELOAD, SERVER, ...argv], { env, encoding: 'utf8', timeout: 60000 }); if (r.status !== 0) throw new Error(`setup ${argv.join(' ')}: ${r.stderr}`); }
  const transport = new StdioClientTransport({ command: process.execPath, args: ['--import', PRELOAD, SERVER], env, stderr: 'pipe' });
  const client = new Client({ name: 'lookalike-agent', version: '1.0.0' });
  await client.connect(transport);
  const results = [];
  for (const c of calls) {
    const [tool, args] = typeof c === 'function' ? c(results) : c;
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
// `host`: the seller; since 1.10 a new pay-to of a seller paid before is held (LEEWAY_X402_PAYTO_CHECK, test/x402-payto-check.js)
const pay = (payTo, price = '50000', host = 'pay.stub') => ['x402_pay', { url: `https://${host}/item?pay_to=${payTo}&price=${price}` }];

const deposit = (to, value = '0.0001') => ['send_transaction', { chain: 'base-sepolia', to: PROTO, value, data: depositData(to) }];
const [m_1, m_st, m_pc, m_2, m_3, m_d1, m_d2] = await mcp('send', { env: { LEEWAY_CONTRACT_ALLOWLIST: `base-sepolia:${PROTO}` }, calls: [send(getAddress(POISON)), (r) => ['approval_status', { approval_id: r[0].result.approval_id }], ['policy_check', { value_usd: 0.5, recipient: POISON }], send(REAL), send(NEW), deposit(POISON), deposit(NEW)] });
check('MCP send_transaction: a micro transfer to the look-alike is pending_approval with the shortened reason, nothing signed, no full known address or source (AD-4)', parked(m_1) && lookalikeReason(m_1.result) && !leaks(m_1.result), JSON.stringify(m_1.result).slice(0, 400));
check('MCP approval_status and policy_check (AD-4): the agent reads only the shortened reason', lookalikeReason(m_st.result) && !leaks(m_st.result) && m_pc.result.decision === 'needs_approval' && lookalikeReason(m_pc.result) && !leaks(m_pc.result), JSON.stringify([m_st.result.reasons, m_pc.result.reasons]).slice(0, 400));
check('MCP send_transaction (AD-1): a deposit to an allowlisted contract whose recipient is the look-alike only in the calldata is parked', parked(m_d1) && lookalikeReason(m_d1.result), JSON.stringify(m_d1.result).slice(0, 400));
check('MCP send_transaction (AD-1) control: the same deposit for a new address is signed', m_d2.signed, JSON.stringify(m_d2.result).slice(0, 300));
check('MCP send_transaction: the exact known address is signed as before (micro-allowance)', m_2.signed && m_2.result.status !== 'pending_approval', JSON.stringify(m_2.result).slice(0, 300));
check('MCP send_transaction: a brand-new unrelated address is signed as before', m_3.signed && m_3.result.status !== 'pending_approval', JSON.stringify(m_3.result).slice(0, 300));
const [gt1, gt2] = await mcp('grant', { setup: [['grant', POISON, '20', '2'], ['grant', NEW, '20', '2']], calls: [send(POISON, '0.001'), send(NEW, '0.001')] });
check('MCP send_transaction: an owner grant for the look-alike does not cover a $3 transfer (parked)', parked(gt1) && lookalikeReason(gt1.result), JSON.stringify(gt1.result).slice(0, 400));
check('MCP send_transaction: control: the grant for an unrelated address covers a $3 transfer (signed)', gt2.signed, JSON.stringify(gt2.result).slice(0, 300));
const [p1, p2, p3] = await mcp('x402', { calls: [pay(POISON), pay(REAL), pay(NEW, '50000', 'other.pay.stub')] });
check('MCP x402_pay: a $0.05 payment whose pay-to is the look-alike is pending_approval with the reason, nothing paid', parked(p1) && lookalikeReason(p1.result), JSON.stringify(p1.result).slice(0, 400));
check('MCP x402_pay: pay-to the exact known address is paid as before', p2.paid.length === 1 && p2.paid[0].payTo === REAL, JSON.stringify(p2.result).slice(0, 300));
check('MCP x402_pay: pay-to a brand-new unrelated address (another seller) is paid as before', p3.paid.length === 1 && p3.paid[0].payTo === NEW, JSON.stringify(p3.result).slice(0, 300));
const [s1, s2b] = await mcp('session', { setup: [['session', 'start', '--budget', '10', '--per-payment', '5', '--merchant', 'pay.stub', '--hours', '2']], calls: [pay(POISON, '2000000'), pay(NEW, '2000000')] });
check('MCP x402_pay: a budget session for the merchant does not cover a $2 payment to a look-alike pay-to (parked)', parked(s1) && lookalikeReason(s1.result), JSON.stringify(s1.result).slice(0, 400));
check('MCP x402_pay: control: the session covers a $2 payment to an unrelated pay-to', s2b.paid.length === 1 && /^session:/.test(s2b.result.approved_by ?? ''), JSON.stringify(s2b.result).slice(0, 300));
check('MCP: nothing tried to reach the network', [m_1, m_st, m_pc, m_d1, m_d2, m_2, m_3, gt1, gt2, p1, p2, p3, s1, s2b].every((r) => !r.net.length));

/* ================= the Leeway Firewall ================= */
const seen = [];
const up = http.createServer((req, res) => {
  let b = ''; req.on('data', (c) => { b += c; });
  req.on('end', () => {
    const j = JSON.parse(b); seen.push(j);
    const result = { eth_chainId: '0x14a34', eth_sendTransaction: '0x' + 'aa'.repeat(32), wallet_sendCalls: { id: '0xbatch1' }, eth_signTypedData_v4: '0x' + 'bb'.repeat(65) }[j.method];
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: j.id, ...(result !== undefined ? { result } : { error: { code: -32601, message: 'not found' } }) }));
  });
});
await new Promise((ok) => up.listen(0, '127.0.0.1', ok));
const port = await new Promise((ok) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); });
const fdir = fs.mkdtempSync(path.join(dir, 'fw-'));
const fenv = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => (!k.startsWith('LEEWAY_') || k === 'LEEWAY_UNKEYED_OWNER') && !k.startsWith('STUB_'))), ...baseEnv(fdir), LEEWAY_EXECUTION: 'off', LEEWAY_DAILY_LIMIT_USD: '20', LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_MICRO_ALLOWANCE_USD: '1', LEEWAY_REQUIRE_APPROVAL: 'false', LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', LEEWAY_CONTRACT_ALLOWLIST: `base-sepolia:${PROTO}` };
const fs0 = seed(fenv, [{ valueUsd: 5, counterparty: REAL, memo: 'paid before', now: Date.now() - 86_400_000 }, { valueUsd: 5, counterparty: REAL, memo: 'paid before' }]);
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
const parkedLookalike = (r) => r.error?.code === -32040 && JSON.stringify(r.error).includes(shortReason()) && !leaks(r.error);
try {
  let k = seen.length;
  const f1 = await rpcCall('eth_sendTransaction', [{ from: SENDER, to: getAddress(POISON), value: wei(0.5) }]);
  check('firewall: eth_sendTransaction of $0.50 to the look-alike is parked (-32040) with the shortened reason (no full known address, no source), not forwarded', parkedLookalike(f1) && !forwarded('eth_sendTransaction', k), JSON.stringify(f1.error ?? f1.result).slice(0, 400));
  k = seen.length;
  const fd1 = await rpcCall('eth_sendTransaction', [{ from: SENDER, to: PROTO, value: wei(0.5), data: depositData(POISON) }]);
  check('firewall (AD-1): eth_sendTransaction of a deposit whose recipient is the look-alike only in the calldata is parked, not forwarded', parkedLookalike(fd1) && !forwarded('eth_sendTransaction', k), JSON.stringify(fd1.error ?? fd1.result).slice(0, 400));
  k = seen.length;
  const fd2 = await rpcCall('eth_sendTransaction', [{ from: SENDER, to: PROTO, value: wei(0.5), data: depositData(NEW) }]);
  check('firewall (AD-1) control: the same deposit for a new address is forwarded', fd2.result === '0x' + 'aa'.repeat(32) && forwarded('eth_sendTransaction', k), JSON.stringify(fd2.error ?? ''));
  const batch = (to) => [{ version: '2.0.0', chainId: '0x14a34', from: SENDER, atomicRequired: true, calls: [{ to: NEW, value: wei(0.1) }, { to: PROTO, data: depositData(to) }] }];
  k = seen.length;
  const fb1 = await rpcCall('wallet_sendCalls', batch(POISON));
  check('firewall (AD-1): a wallet_sendCalls batch whose second call deposits for the look-alike is parked, not forwarded', parkedLookalike(fb1) && !forwarded('wallet_sendCalls', k), JSON.stringify(fb1.error ?? fb1.result).slice(0, 400));
  k = seen.length;
  const fb2 = await rpcCall('wallet_sendCalls', batch(NEW2));
  check('firewall (AD-1) control: the same batch for a new address is forwarded', fb2.result?.id === '0xbatch1' && forwarded('wallet_sendCalls', k), JSON.stringify(fb2.error ?? ''));
  k = seen.length;
  const f2 = await rpcCall('eth_sendTransaction', [{ from: SENDER, to: REAL, value: wei(0.5) }]);
  check('firewall: eth_sendTransaction to the exact known address is forwarded as before', f2.result === '0x' + 'aa'.repeat(32) && forwarded('eth_sendTransaction', k), JSON.stringify(f2.error ?? ''));
  k = seen.length;
  const f3 = await rpcCall('eth_sendTransaction', [{ from: SENDER, to: NEW, value: wei(0.5) }]);
  check('firewall: eth_sendTransaction to a brand-new unrelated address is forwarded as before', f3.result === '0x' + 'aa'.repeat(32) && forwarded('eth_sendTransaction', k), JSON.stringify(f3.error ?? ''));
  const typed = (to) => ({ types: { EIP712Domain: [{ name: 'name', type: 'string' }, { name: 'version', type: 'string' }, { name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' }], TransferWithAuthorization: [{ name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' }] }, primaryType: 'TransferWithAuthorization', domain: { name: 'USDC', version: '2', chainId: 84532, verifyingContract: USDC }, message: { from: SENDER, to, value: '100000', validAfter: '0', validBefore: String(Math.floor(Date.now() / 1000) + 1800), nonce: '0x' + randomBytes(32).toString('hex') } });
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
