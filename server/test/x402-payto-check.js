// x402 pay-to check (LEEWAY_X402_PAYTO_CHECK, policy.js payToCheckOf): before an x402 (or MPP) payment is signed, its
// pay-to is compared with the addresses this ledger paid (x402 / MPP pay-tos and on-chain counterparties), the pay-tos
// the same host was paid at and the owner's configured counterparties. A look-alike (same first and last characters, a
// different id: the lookalike-core.js rule) is held for the owner (default) or refused (deny); a new pay-to of a seller
// paid before ("seller changed pay-to") is held for the owner. Covered here: the shared rule for EVM, Solana and Stellar
// ids (EIP-55 case folded, base58 and strkey case kept), the false-positive rate on randomized unrelated addresses, the
// policy (no micro-allowance, grant, session or mandate covers either, reasons naming both addresses in short form), the
// three modes and the setting's config-file rule, reservations, and end to end over MCP stdio with the chain stub:
// x402_quote, x402_pay, approval_status, the stored approval (owner text with full addresses, Telegram text, the CLI),
// the ledger reason code and ledger export, the approval hash of a normal payment, idempotent retries. Offline.
process.env.LEEWAY_X402_ALLOW_LOOPBACK = 'on'; // the stub merchants (pay.stub) go through the guarded fetch; child processes inherit it
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { generatePrivateKey } from 'viem/accounts';
import { getAddress } from 'viem';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, '..', 'src', 'index.js');
const POLICY_URL = pathToFileURL(path.join(HERE, '..', 'src', 'policy.js')).href;
const PRELOAD = pathToFileURL(path.join(HERE, 'fixtures', 'chain-stub.mjs')).href;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-x402-payto-'));

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${String(extra).slice(0, 500)}` : ''}`); if (cond) passed++; else failed++; };

const REAL = '0x5eed' + '1'.repeat(32) + 'c0de';     // a pay-to paid before (shop.example)
const POISON = '0x5eed' + '9'.repeat(32) + 'c0de';   // its vanity look-alike: same first 4 and last 4 hex characters
const NEW = '0x0a0b' + '2'.repeat(32) + '0c0d';      // a pay-to that imitates nothing
const NEW2 = '0x0e0f' + '7'.repeat(32) + '0a0a';
const CHAINPAID = '0x0c4a' + '3'.repeat(32) + 'face'; // paid on-chain (send_transaction)
const CHAINLIKE = '0x0c4a' + '4'.repeat(32) + 'face';
const CONF = '0xc0f1' + '5'.repeat(32) + 'beef';     // a configured counterparty (LEEWAY_COUNTERPARTY_LIMITS)
const CONFLIKE = '0xc0f1' + '6'.repeat(32) + 'beef';
// Solana (base58) and Stellar (strkey) ids: case is part of the id
const SOL = 'Ab3D' + 'x'.repeat(36) + 'Wz9K';
const SOL_LIKE = 'Ab3D' + 'y'.repeat(36) + 'Wz9K';     // same first and last 4: a look-alike
const SOL_MIDCASE = 'Ab3D' + 'X'.repeat(36) + 'Wz9K';  // differs from SOL only in the case of the middle: another id, and a look-alike
const SOL_HEADCASE = 'ab3D' + 'x'.repeat(36) + 'Wz9K'; // differs in the case of its first characters: another id, visibly different
const XLM = 'G' + 'AB2C' + 'Q'.repeat(47) + 'XY7Z';
const XLM_LIKE = 'G' + 'AB2C' + 'R'.repeat(47) + 'XY7Z';
const USDC_BS = '0x036cbd53842c5426634e7929541ec2318f3dcf7e';

/* ================= the shared rule (lookalike-core.js) for every family ================= */
const L = await import('../src/lookalike-core.js');
check('familyOf: by network (eip155 and chain names are EVM, solana:/stellar: ids) and, without one, by shape', L.familyOf(REAL, 'eip155:8453') === 'evm' && L.familyOf(REAL, 'base') === 'evm' && L.familyOf(SOL, 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp') === 'solana' && L.familyOf(XLM, 'stellar:pubnet') === 'stellar' && L.familyOf(REAL) === 'evm' && L.familyOf(getAddress(REAL)) === 'evm' && L.familyOf(SOL) === 'solana' && L.familyOf(XLM) === 'stellar' && L.familyOf('api.example.com') === null && L.familyOf('') === null);
check('normId: EVM folds case (EIP-55, upper-case hex); Solana and Stellar keep it; a lower-case strkey is no Stellar id', L.normId(getAddress(REAL), 'evm') === REAL && L.normId('0x' + REAL.slice(2).toUpperCase(), 'evm') === REAL && L.normId(SOL, 'solana') === SOL && L.normId(SOL_HEADCASE, 'solana') === SOL_HEADCASE && L.normId(XLM, 'stellar') === XLM && L.normId(XLM.toLowerCase(), 'stellar') === null && L.normId(REAL, 'solana') === null);
{
  const ev = L.lookalikeIndex(); ev.add(getAddress(REAL));
  check('EVM checksum variants: the checksummed, lower-case and upper-case forms are one id; the checksummed look-alike matches', ev.has(REAL) && ev.has('0x' + REAL.slice(2).toUpperCase()) && ev.match(getAddress(POISON)) === REAL && ev.match('0x' + POISON.slice(2).toUpperCase()) === REAL && ev.match(getAddress(REAL)) === null);
  const so = L.lookalikeIndex({ family: 'solana' }); so.add(SOL);
  check('Solana: case-sensitive ids; a look-alike (same first and last 4, exact case) matches, the known id itself does not', so.has(SOL) && !so.has(SOL.toLowerCase()) && so.match(SOL_LIKE) === SOL && so.match(SOL) === null);
  check('Solana: a case-variant in the middle is another id and a look-alike; one that differs in the case of its first characters is not a look-alike', so.match(SOL_MIDCASE) === SOL && !so.has(SOL_MIDCASE) && so.match(SOL_HEADCASE) === null && !so.has(SOL_HEADCASE));
  const xl = L.lookalikeIndex({ family: 'stellar' }); xl.add(XLM);
  check('Stellar: the type letter is skipped like 0x; a look-alike matches; the lower-cased strkey is not an id (no match, not known)', xl.match(XLM_LIKE) === XLM && xl.match(XLM.toLowerCase()) === null && !xl.has(XLM.toLowerCase()));
  check('findLookalike works per family (an index of another family never knows the id)', L.findLookalike([{ index: so, source: 'paid' }], SOL_LIKE)?.address === SOL && L.findLookalike([{ index: ev, source: 'paid' }], SOL_LIKE) === null);
  check('showDiff: EVM unchanged; Solana and Stellar shown in their own case with the differing middle', L.showDiff(POISON, REAL) === '0x5eed…999999…c0de' && L.showDiff(SOL_LIKE, SOL, 'solana') === 'Ab3D…yyyyyy…Wz9K' && L.showDiff(XLM_LIKE, XLM, 'stellar') === 'GAB2C…RRRRRR…XY7Z', `${L.showDiff(POISON, REAL)} ${L.showDiff(SOL_LIKE, SOL, 'solana')} ${L.showDiff(XLM_LIKE, XLM, 'stellar')}`);
  check('an unknown family is refused', /look-alike family/.test((() => { try { L.lookalikeIndex({ family: 'tron' }); return ''; } catch (e) { return e.message; } })()));
}

/* ================= false positives on randomized unrelated addresses ================= */
// N known ids (what a busy ledger paid), M random probes that are none of them: every hit is a false positive. Expected
// per probe: N / 16^8 for EVM (4 + 4 hex characters), N / 58^8 for Solana. Measured and bounded here.
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const randB58 = (n = 44) => Array.from(randomBytes(n), (b) => B58[b % 58]).join('');
const fp = {};
for (const [fam, gen, N, M] of [['evm', () => '0x' + randomBytes(20).toString('hex'), 20_000, 200_000], ['solana', () => randB58(), 20_000, 200_000]]) {
  const ix = L.lookalikeIndex({ family: fam });
  for (let i = 0; i < N; i++) ix.add(gen());
  let hits = 0;
  for (let i = 0; i < M; i++) { const p = gen(); if (!ix.has(p) && ix.match(p)) hits++; }
  fp[fam] = { known: N, probes: M, hits, rate: hits / M, expected: N / (fam === 'evm' ? 16 ** 8 : 58 ** 8) };
}
console.log(`  false positives: ${JSON.stringify(fp)}`);
check(`false-positive rate, EVM: ${fp.evm.hits} of ${fp.evm.probes} random probes against ${fp.evm.known} known (expected ${fp.evm.expected.toExponential(2)} per probe), at most 1 in 20,000`, fp.evm.rate <= 5e-5);
check(`false-positive rate, Solana: ${fp.solana.hits} of ${fp.solana.probes} random probes against ${fp.solana.known} known, at most 1 in 20,000`, fp.solana.rate <= 5e-5);

/* ================= the policy (in process, default mode: approve) ================= */
Object.keys(process.env).filter((k) => k.startsWith('LEEWAY_') && k !== 'LEEWAY_UNKEYED_OWNER' && k !== 'LEEWAY_X402_ALLOW_LOOPBACK').forEach((k) => delete process.env[k]);
const baseEnv = (d) => ({
  HOME: d, USERPROFILE: d, LEEWAY_CONFIG: 'none', LEEWAY_LEDGER: path.join(d, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(d, 'ledger.jsonl'), LEEWAY_APPROVALS: path.join(d, 'approvals.json'), LEEWAY_GRANTS: path.join(d, 'grants.json'),
  LEEWAY_SESSIONS: path.join(d, 'sessions.json'), LEEWAY_INTENTS: path.join(d, 'intents.json'), LEEWAY_IDEMPOTENCY: path.join(d, 'idempotency.json'), LEEWAY_OWNER_KEY_FILE: path.join(d, 'no-owner-key.json'), LEEWAY_AGENT_KEY_FILE: path.join(d, 'no-key.json'),
  LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_APPROVAL_WEBHOOK: '', LEEWAY_RADAR: 'off',
});
const LIMITS = { LEEWAY_DAILY_LIMIT_USD: '500', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '1', LEEWAY_REQUIRE_APPROVAL: 'true', LEEWAY_GRANT_MAX_USD: '100', LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000' };
const CONF_BUDGETS = `${CONF}=100,${SOL}=100,${XLM}=100`;
Object.assign(process.env, baseEnv(dir), LIMITS, { LEEWAY_AGENT_KEY: generatePrivateKey(), LEEWAY_OWNER_PUBKEY: '', LEEWAY_COUNTERPARTY_LIMITS: CONF_BUDGETS });
const P = await import('../src/policy.js');
const C = await import('../src/configfile.js');
const { configErrors, x402PayToSetting } = await import('../src/config.js');

check('the setting: approve by default; approve, deny and off; anything else is an error that reads as deny', x402PayToSetting({}).mode === 'approve' && x402PayToSetting({ LEEWAY_X402_PAYTO_CHECK: ' Deny ' }).mode === 'deny' && x402PayToSetting({ LEEWAY_X402_PAYTO_CHECK: 'off' }).mode === 'off' && ((r) => r.mode === 'deny' && /LEEWAY_X402_PAYTO_CHECK="hold" is invalid/.test(r.error))(x402PayToSetting({ LEEWAY_X402_PAYTO_CHECK: 'hold' })) && P.policy.x402PayTo === 'approve' && !configErrors.some((e) => /X402_PAYTO/.test(e)));
{
  const u = {}, t = {};
  const su = C.mergeConfig(u, { LEEWAY_X402_PAYTO_CHECK: 'off' }), st = C.mergeConfig(t, { LEEWAY_X402_PAYTO_CHECK: 'off' }, { trusted: true });
  check('config file: LEEWAY_X402_PAYTO_CHECK is a known, env-only key (ignored in an untrusted and a trusted file)', C.KNOWN_KEYS.has('LEEWAY_X402_PAYTO_CHECK') && Boolean(C.ENV_ONLY.LEEWAY_X402_PAYTO_CHECK) && !('LEEWAY_X402_PAYTO_CHECK' in u) && !('LEEWAY_X402_PAYTO_CHECK' in t) && su.ignored.some((x) => x.key === 'LEEWAY_X402_PAYTO_CHECK') && st.ignored.some((x) => x.key === 'LEEWAY_X402_PAYTO_CHECK'));
}

const x402 = (host, payTo, valueUsd = 0.05, extra = {}) => P.evaluate({ valueUsd, merchant: host, parties: [payTo], recipients: [], x402: true, x402Host: host, action: { type: 'x402', chain: 'base-sepolia', protocol: 'x402' }, ...extra });
const reasonOf = (r, tag) => (r.reasons ?? []).find((x) => String(x).startsWith(tag)) ?? '';
const LOOK = 'x402 pay-to look-alike: ', CHANGED = 'x402 seller changed pay-to: ';
const YESTERDAY = Date.now() - 86_400_000;

check('control: with an empty ledger, no pay-to is checked against anything (micro-allowance as before, no payToCheck)', ((r) => r.decision === 'allow' && !r.payToCheck)(x402('shop.example', REAL)));
// one micro-payment the policy let through on its own: enough to remember the pay-to and the host's pay-to
P.record({ valueUsd: 0.05, counterparty: 'shop.example', memo: 'x402 shop.example', meta: { tool: 'x402', chain: 'base-sepolia', payTo: getAddress(REAL) }, now: YESTERDAY });
// an on-chain payment, a $0 action and a failed x402 payment: only the first makes its address paid
P.record({ valueUsd: 2, counterparty: CHAINPAID, memo: 'tx', meta: { tool: 'tx', chain: 'base-sepolia' } });
const ZERO = '0x2e50' + '8'.repeat(32) + '2e50', ZEROLIKE = '0x2e50' + '9'.repeat(32) + '2e50';
P.record({ valueUsd: 0, counterparty: ZERO, memo: '$0 call', meta: { tool: 'tx', chain: 'base-sepolia' } });
const FAILPT = '0xfa11' + '1'.repeat(32) + 'fa11', FAILLIKE = '0xfa11' + '2'.repeat(32) + 'fa11';
P.record({ valueUsd: 0.05, counterparty: 'flaky.example', memo: 'x402 flaky', meta: { tool: 'x402', chain: 'base-sepolia', payTo: FAILPT, outcome: 'failed' } });

// poisoned pay-to vs a pay-to paid before (another host)
const e1 = x402('other.example', POISON);
check('a $0.05 payment whose pay-to imitates a pay-to this ledger paid (once, on another host) needs the owner: the micro-allowance does not cover it', e1.decision === 'needs_approval' && !e1.reasons.some((r) => /micro-payment allowance/.test(r)), e1.reasons.join('; '));
check('the reason names both addresses in short form and the rule, and never the known address in full or where it is from', reasonOf(e1, LOOK) === `${LOOK}other.example asks to be paid at 0x5eed…999999…c0de, which looks like 0x5eed…111111…c0de, another address this ledger paid or the owner knows (same first 4 and last 4 hex characters): possible address poisoning, so the owner must compare the full address (no micro-allowance, grant, session or mandate covers it)` && !JSON.stringify(e1).includes(REAL), reasonOf(e1, LOOK));
check('the structured result: payToCheck { code x402_payto_lookalike, pay_to, looks_like (short) }, no source; the ledger look-alike check (owner-known only) does not hold it', e1.payToCheck?.code === 'x402_payto_lookalike' && e1.payToCheck.pay_to === POISON && e1.payToCheck.looks_like === '0x5eed…111111…c0de' && !('source' in e1.payToCheck) && !e1.lookalike, JSON.stringify(e1.payToCheck));
check('the reason fits the 160 characters a ledger entry keeps, both short addresses included', reasonOf(e1, LOOK).slice(0, 160).includes('0x5eed…111111…c0de'));
check('EVM checksum variants: the checksummed and upper-case look-alike are held the same way', x402('other.example', getAddress(POISON)).payToCheck?.code === 'x402_payto_lookalike' && x402('other.example', '0x' + POISON.slice(2).toUpperCase()).payToCheck?.code === 'x402_payto_lookalike');
const ownerE1 = P.ownerReasons(e1.reasons, e1);
check('the owner\'s text (ownerReasons: approval channels, the CLI) names both full addresses and where the known one is from', ownerE1.some((r) => r.startsWith(LOOK) && r.includes(POISON) && r.includes(REAL) && /that this wallet paid before \(x402 or on-chain\)/.test(r) && /one of the two may belong to a poisoner/.test(r)) && ownerE1.map(P.agentReason).join('|') === e1.reasons.join('|'), ownerE1.join(' | '));
// the same host
const e2 = x402('shop.example', POISON);
check('a look-alike of the pay-to the same host was paid at: held, the owner text says "that shop.example was paid at before"', e2.payToCheck?.code === 'x402_payto_lookalike' && P.ownerReasons(e2.reasons, e2).some((r) => r.includes('that shop.example was paid at before')), P.ownerReasons(e2.reasons, e2).join(' | '));
// same host pay-to change
const e3 = x402('shop.example', NEW);
check('same host, a new pay-to that imitates nothing: "seller changed pay-to", needs the owner, the micro-allowance does not cover it', e3.decision === 'needs_approval' && e3.payToCheck?.code === 'x402_payto_changed' && !e3.reasons.some((r) => /micro-payment allowance/.test(r)), e3.reasons.join('; '));
check('the changed reason names the host and both pay-tos in short form', reasonOf(e3, CHANGED) === `${CHANGED}shop.example was paid at 0x5eed…111111…c0de before and now asks for 0x0a0b…222222…0c0d (a new pay-to for this seller, not a look-alike): the owner confirms it (no micro-allowance, grant, session or mandate covers it)` && e3.payToCheck.previous === '0x5eed…111111…c0de' && e3.payToCheck.previous_count === 1, reasonOf(e3, CHANGED));
check('the owner\'s text names both full pay-tos and when the old one was last paid; shortened again for the agent', ((o) => o.some((r) => r.startsWith(CHANGED) && r.includes(REAL) && r.includes(NEW) && / last on \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC/.test(r)) && o.map(P.agentReason).join('|') === e3.reasons.join('|'))(P.ownerReasons(e3.reasons, e3)), P.ownerReasons(e3.reasons, e3).join(' | '));
check('control: the same pay-to again (in any case) is unaffected; so is a new pay-to of a new host', x402('shop.example', getAddress(REAL)).decision === 'allow' && !x402('shop.example', '0x' + REAL.slice(2).toUpperCase()).payToCheck && ((r) => r.decision === 'allow' && !r.payToCheck)(x402('new-seller.example', NEW)));
check('on-chain counterparties count as paid: an x402 pay-to that imitates an address paid by send_transaction is held', x402('other.example', CHAINLIKE).payToCheck?.code === 'x402_payto_lookalike');
check('a $0 action and a payment the merchant failed (outcome failed) make nothing paid, and a failed payment is no host pay-to', !x402('other.example', ZEROLIKE).payToCheck && !x402('other.example', FAILLIKE).payToCheck && !x402('flaky.example', NEW2).payToCheck);
check('red team AE: neither text calls the address paid before the genuine one ("looks like", never "imitates"); the owner is told either may be the poisoner', !/imitates/.test(reasonOf(e1, LOOK)) && P.ownerReasons(e1.reasons, e1).every((r) => !/imitates/.test(r)));
check('configured counterparties: a look-alike of a LEEWAY_COUNTERPARTY_LIMITS address is held; the owner text says so (and asks to compare, without the "either may be the poisoner" note)', ((r) => r.payToCheck?.code === 'x402_payto_lookalike' && P.ownerReasons(r.reasons, r).some((x) => x.includes('from your allowlist or counterparty budgets') && x.includes('so a human must compare the full address') && !x.includes('may belong to a poisoner')))(x402('other.example', CONFLIKE)));
check('a configured counterparty as the new pay-to of a known host is not a "change" (the owner named it)', !x402('shop.example', CONF).payToCheck);
check('Solana: a look-alike of a configured Solana address (exact case) is held, its reason in the id\'s own case', ((r) => r.payToCheck?.code === 'x402_payto_lookalike' && reasonOf(r, LOOK).includes('Ab3D…yyyyyy…Wz9K') && reasonOf(r, LOOK).includes('Ab3D…xxxxxx…Wz9K'))(x402('sol.example', SOL_LIKE)), reasonOf(x402('sol.example', SOL_LIKE), LOOK));
check('Solana: the configured id itself passes; a middle case-variant is a look-alike; a variant in the case of its first characters is not', !x402('sol.example', SOL).payToCheck && x402('sol.example', SOL_MIDCASE).payToCheck?.code === 'x402_payto_lookalike' && !x402('sol.example', SOL_HEADCASE).payToCheck);
check('Stellar: a look-alike of a configured strkey is held; the configured id passes; its lower-case form is no Stellar id (not compared)', x402('xlm.example', XLM_LIKE).payToCheck?.code === 'x402_payto_lookalike' && !x402('xlm.example', XLM).payToCheck && !x402('xlm.example', XLM.toLowerCase()).payToCheck);
check('a paid MCP payment (x402Via mcp): its server\'s pay-to switch is left to the paid MCP pins (no "changed"), a look-alike pay-to is held all the same', !x402('shop.example', NEW, 0.05, { x402Via: 'mcp' }).payToCheck && x402('shop.example', POISON, 0.05, { x402Via: 'mcp' }).payToCheck?.code === 'x402_payto_lookalike' && x402('shop.example', NEW, 0.05, { x402Via: 'mcp' }).x402Via === 'mcp');
P.record({ valueUsd: 0.05, counterparty: 'mcp.example', memo: 'x402 paid mcp', meta: { tool: 'x402', chain: 'base-sepolia', payTo: NEW2, via: 'mcp' } });
check('a paid MCP spend makes its pay-to paid (look-alikes of it are held) but gives its host no x402 pay-to history', x402('other.example', '0x0e0f' + '8'.repeat(32) + '0a0a').payToCheck?.code === 'x402_payto_lookalike' && !x402('mcp.example', NEW).payToCheck);
check('a non-x402 spend is not compared by this check (send_transaction keeps the ledger look-alike rule)', !P.evaluate({ valueUsd: 0.5, recipient: POISON }).payToCheck);
check('a deny stays a deny (nothing is compared)', ((r) => r.decision === 'deny' && !r.payToCheck)(x402('shop.example', POISON, 600)));
check('policy_check (tools.js) evaluates x402 with the first party as the pay-to: the same answer', ((r) => r.payToCheck?.code === 'x402_payto_changed')(P.evaluate({ valueUsd: 0.05, merchant: 'shop.example', parties: [NEW], action: { type: 'x402', protocol: 'x402' }, x402: true, recipients: [] })));

// grants, sessions and mandates never cover it
const sess = P.createSession({ merchants: ['shop.example'], budgetUsd: 20, perPaymentUsd: 5, hours: 1 });
const gr = P.createGrant({ counterparty: 'shop.example', maxUsdTotal: 50, hours: 1 });
const sx = x402('shop.example', NEW, 3);
check('a budget session and a grant for the host do not cover a $3 payment to a changed pay-to; the reason says why', sx.decision === 'needs_approval' && !sx.session && !sx.grant && sx.reasons.some((r) => /(?:do|does) not cover this payment: the seller changed its pay-to \(LEEWAY_X402_PAYTO_CHECK\)/.test(r)), JSON.stringify({ d: sx.decision, s: sx.session, g: sx.grant, r: sx.reasons }));
const sl = x402('shop.example', POISON, 3);
check('nor a $3 payment to a look-alike pay-to', sl.decision === 'needs_approval' && !sl.session && !sl.grant && sl.reasons.some((r) => /(?:do|does) not cover this payment: the pay-to looks like another address this ledger paid or the owner knows/.test(r)), sl.reasons.join('; '));
check('control: the session covers $3 to the pay-to the host was paid at', ((r) => r.decision === 'allow' && r.session === sess.id)(x402('shop.example', REAL, 3)));
const cm = P.claimMandate({ prior: e3, valueUsd: 0.05, pick: () => ({ mandate: 'MTEST', reason: 'covered' }) });
const cl = P.claimMandate({ prior: e1, valueUsd: 0.05, pick: () => ({ mandate: 'MTEST', reason: 'covered' }) });
check('an intent mandate never covers a changed or a look-alike pay-to', !cm.claim && /a mandate never covers a pay-to the seller changed/.test(cm.refused?.[0]?.why ?? '') && !cl.claim && /a mandate never covers an x402 pay-to that looks like another known address/.test(cl.refused?.[0]?.why ?? ''), JSON.stringify([cm.refused, cl.refused]));
void gr;

// reservations: re-evaluated under the ledger lock with the pay-to (prior.action.parties)
const ok1 = x402('shop.example', REAL, 0.05);
const r1 = P.reserveSpend(ok1, 0.05);
check('reservations: an allowed payment to the known pay-to is reserved', Boolean(r1.claim), JSON.stringify(r1.policy?.reasons));
if (r1.claim) P.releaseClaim(r1.claim);
const okNew = x402('later.example', NEW2, 0.05); // allowed now: later.example has no pay-to yet
P.record({ valueUsd: 0.05, counterparty: 'later.example', memo: 'x402 later', meta: { tool: 'x402', chain: 'base-sepolia', payTo: REAL } }); // another payment lands first
const r2 = P.reserveSpend(okNew, 0.05);
check('reservations: a payment allowed a moment ago whose host was meanwhile paid at another pay-to is not reserved: the re-evaluation under the lock holds it', !r2.claim && r2.policy?.decision === 'needs_approval' && r2.policy?.payToCheck?.code === 'x402_payto_changed', JSON.stringify(r2.policy?.reasons));
P.record({ valueUsd: 0.05, counterparty: 'q.example', memo: 'x402 q', meta: { tool: 'x402', chain: 'base-sepolia', payTo: CONFLIKE } }); // a poisoner paid once
check('a look-alike of a configured counterparty stays one after it was paid once (only what the owner configured or meant exempts a pay-to)', ((r) => r.payToCheck?.code === 'x402_payto_lookalike' && P.ownerReasons(r.reasons, r).some((x) => x.includes('from your allowlist or counterparty budgets')))(x402('r.example', CONFLIKE)));
check('the ledger keeps the reason code only on refusals and approval requests (recordEvent payToCheck)', ((e) => e?.payToCheck === 'x402_payto_changed')(P.recordEvent('approval_requested', { approval: 'ABCDEF12', usd: 0.05, counterparty: 'shop.example', reasons: e3.reasons, payToCheck: 'x402_payto_changed' })) && !P.recordEvent('approval_requested', { approval: 'ABCDEF13', usd: 0.05, counterparty: 'shop.example', reasons: e3.reasons, payToCheck: 'something_else' })?.payToCheck);

/* ================= the modes, each in a fresh process ================= */
const modeRun = (mode, d) => {
  fs.mkdirSync(d, { recursive: true });
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP, ...baseEnv(d), ...LIMITS, LEEWAY_AGENT_KEY: generatePrivateKey(), LEEWAY_OWNER_PUBKEY: '', LEEWAY_COUNTERPARTY_LIMITS: `${CONF}=100`, ...(mode != null && { LEEWAY_X402_PAYTO_CHECK: mode }), ...(process.env.LEEWAY_UNKEYED_OWNER && { LEEWAY_UNKEYED_OWNER: process.env.LEEWAY_UNKEYED_OWNER }) };
  const code = `const P = await import(${JSON.stringify(POLICY_URL)});
P.record({ valueUsd: 0.05, counterparty: 'shop.example', memo: 'x402', meta: { tool: 'x402', chain: 'base-sepolia', payTo: ${JSON.stringify(REAL)} } });
const ev = (h, p) => P.evaluate({ valueUsd: 0.05, merchant: h, parties: [p], recipients: [], x402: true, x402Host: h });
const look = ev('shop.example', ${JSON.stringify(POISON)}), elsewhere = ev('other.example', ${JSON.stringify(POISON)}), conf = ev('other.example', ${JSON.stringify(CONFLIKE)}), changed = ev('shop.example', ${JSON.stringify(NEW)});
const v = (x) => ({ decision: x.decision, reasons: x.reasons, code: x.payToCheck?.code ?? null });
console.log(JSON.stringify({ mode: P.policy.x402PayTo, look: v(look), elsewhere: v(elsewhere), conf: v(conf), changed: v(changed) }));`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { env, encoding: 'utf8', timeout: 60000 });
  try { return JSON.parse(r.stdout.trim().split('\n').at(-1)); } catch { return { error: r.stderr || r.stdout }; }
};
const mDeny = modeRun('deny', path.join(dir, 'mode-deny'));
check('LEEWAY_X402_PAYTO_CHECK=deny: a look-alike of the pay-to the same host was paid at, or of a configured counterparty, is refused (the reason says so); a changed pay-to still needs the owner', mDeny.mode === 'deny' && mDeny.look?.decision === 'deny' && mDeny.look.code === 'x402_payto_lookalike' && mDeny.look.reasons.some((r) => r.startsWith(LOOK) && /refused \(LEEWAY_X402_PAYTO_CHECK=deny\), nothing was signed/.test(r)) && mDeny.conf?.decision === 'deny' && mDeny.changed?.decision === 'needs_approval' && mDeny.changed.code === 'x402_payto_changed', JSON.stringify(mDeny));
check('LEEWAY_X402_PAYTO_CHECK=deny, red team AE: a look-alike of an address only paid elsewhere is held, not refused (a poisoner paid once first must not get the genuine pay-to refused)', mDeny.elsewhere?.decision === 'needs_approval' && mDeny.elsewhere.code === 'x402_payto_lookalike' && mDeny.elsewhere.reasons.some((r) => r.startsWith(LOOK) && /so the owner must compare the full address/.test(r)), JSON.stringify(mDeny.elsewhere));
const mOff = modeRun('off', path.join(dir, 'mode-off'));
check('LEEWAY_X402_PAYTO_CHECK=off: neither is held by this check (a pay-to paid once is not owner-known, so the ledger look-alike rule does not hold it either)', mOff.mode === 'off' && mOff.look?.decision === 'allow' && !mOff.look.code && mOff.changed?.decision === 'allow' && !mOff.changed.code, JSON.stringify(mOff));
const mDef = modeRun(null, path.join(dir, 'mode-default'));
check('unset: approve (both need the owner)', mDef.mode === 'approve' && mDef.look?.decision === 'needs_approval' && mDef.changed?.decision === 'needs_approval', JSON.stringify(mDef));

/* ================= end to end: MCP over stdio with the chain stub ================= */
const PK = generatePrivateKey();
const parse = (r) => { const t = r?.content?.[0]?.text ?? ''; try { return r?.isError ? { _isError: true, _text: t } : JSON.parse(t); } catch { return { _text: t, _isError: Boolean(r?.isError) }; } };
const mcpEnv = (d, extra = {}) => ({
  PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP, ...baseEnv(d),
  ...(process.env.LEEWAY_UNKEYED_OWNER && { LEEWAY_UNKEYED_OWNER: process.env.LEEWAY_UNKEYED_OWNER }),
  LEEWAY_AGENT_KEY: PK, LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_ACCOUNT: 'eoa', LEEWAY_MICRO_ALLOWANCE_USD: '1', LEEWAY_REQUIRE_APPROVAL: 'true',
  LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', LEEWAY_X402_ALLOW_LOOPBACK: 'on', STUB_LOG: path.join(d, 'stub.jsonl'), ...extra,
});
async function mcp(d, calls, extra = {}) {
  const env = mcpEnv(d, extra);
  const transport = new StdioClientTransport({ command: process.execPath, args: ['--import', PRELOAD, SERVER], env, stderr: 'pipe' });
  const client = new Client({ name: 'payto-agent', version: '1.0.0' });
  await client.connect(transport);
  const results = [];
  for (const c of calls) {
    const [tool, args] = typeof c === 'function' ? c(results) : c;
    const before = fs.existsSync(env.STUB_LOG) ? fs.readFileSync(env.STUB_LOG, 'utf8').trim().split('\n').filter(Boolean).length : 0;
    const result = parse(await client.callTool({ name: tool, arguments: args }, undefined, { timeout: 120000 }));
    const log = fs.existsSync(env.STUB_LOG) ? fs.readFileSync(env.STUB_LOG, 'utf8').trim().split('\n').filter(Boolean).slice(before).map((l) => JSON.parse(l)) : [];
    results.push({ tool, result, paid: log.filter((x) => x.kind === 'X402_PAID'), net: log.filter((x) => x.kind === 'BLOCKED_NETWORK') });
  }
  await client.close();
  return results;
}
const cli = (d, args, extra = {}) => spawnSync(process.execPath, ['--import', PRELOAD, SERVER, ...args], { env: mcpEnv(d, extra), encoding: 'utf8', timeout: 90000 });
const url = (payTo, host = 'pay.stub', price = '50000') => `https://${host}/item?pay_to=${payTo}&price=${price}`;
const pay = (payTo, host, extra = {}) => ['x402_pay', { url: url(payTo, host), ...extra }];
const quote = (payTo, host) => ['x402_quote', { url: url(payTo, host) }];
const ledgerOf = (d) => fs.readFileSync(path.join(d, 'ledger.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const parked = (r) => r.result.status === 'pending_approval' && !r.paid.length;

const D1 = fs.mkdtempSync(path.join(dir, 'mcp-default-'));
const [q0, p0, q1, p1, st1, p2, p3, p4, ex] = await mcp(D1, [
  quote(REAL), pay(REAL), quote(NEW), pay(NEW), (r) => ['approval_status', { approval_id: r[3].result.approval_id }],
  pay(POISON, 'other.pay.stub'), pay(NEW2, 'other2.pay.stub'), pay(REAL), ['ledger_export', { format: 'csv' }],
]);
check('MCP x402_quote: a first payment to a seller shows no pay_to_check', q0.result.paywalled === true && !q0.result.pay_to_check && q0.result.policy?.decision === 'allow', JSON.stringify(q0.result).slice(0, 300));
check('MCP x402_pay: the first payment to pay.stub is paid (micro-allowance)', p0.paid.length === 1 && p0.paid[0].payTo === REAL, JSON.stringify(p0.result).slice(0, 300));
check('MCP x402_quote: a new pay-to of pay.stub shows pay_to_check (code, both pay-tos) and the decision needs_approval with the reason', q1.result.pay_to_check?.code === 'x402_payto_changed' && q1.result.pay_to_check.pay_to === NEW && q1.result.policy?.decision === 'needs_approval' && q1.result.policy.reasons.some((r) => r.startsWith(CHANGED)), JSON.stringify(q1.result).slice(0, 500));
check('MCP x402_pay: the changed pay-to is pending_approval with the "seller changed pay-to" reason; nothing paid', parked(p1) && p1.result.reasons.some((r) => r.startsWith(`${CHANGED}pay.stub was paid at 0x5eed…111111…c0de before and now asks for 0x0a0b…222222…0c0d`)), JSON.stringify(p1.result).slice(0, 500));
check('MCP approval_status (the agent\'s view): the shortened reason, never the owner text', st1.result.reasons?.some((r) => r.startsWith(CHANGED) && r.includes('0x5eed…111111…c0de')) && !JSON.stringify(st1.result).includes(REAL), JSON.stringify(st1.result.reasons));
check('MCP x402_pay: another seller whose pay-to imitates the pay-to paid before is pending_approval with the look-alike reason', parked(p2) && p2.result.reasons.some((r) => r.startsWith(`${LOOK}other.pay.stub asks to be paid at 0x5eed…999999…c0de, which looks like 0x5eed…111111…c0de`)), JSON.stringify(p2.result).slice(0, 500));
check('MCP x402_pay: an unrelated pay-to of a new seller is paid as before; the known pay-to of pay.stub too', p3.paid.length === 1 && p3.paid[0].payTo === NEW2 && p4.paid.length === 1 && p4.paid[0].payTo === REAL, JSON.stringify([p3.result, p4.result]).slice(0, 400));
check('MCP ledger_export: the rules column carries the reason codes', typeof ex.result.csv === 'string' ? /reason code x402_payto_changed/.test(ex.result.csv) && /reason code x402_payto_lookalike/.test(ex.result.csv) : /reason code x402_payto_changed/.test(JSON.stringify(ex.result)) && /reason code x402_payto_lookalike/.test(JSON.stringify(ex.result)), JSON.stringify(ex.result).slice(0, 300));
check('MCP: nothing tried to reach the network', [q0, p0, q1, p1, st1, p2, p3, p4, ex].every((r) => !r.net.length));
{
  const L1 = ledgerOf(D1);
  const reqs = L1.filter((e) => e.kind === 'approval_requested');
  check('ledger: each approval request records its reason code (payToCheck) and the agent-facing reason', reqs.some((e) => e.payToCheck === 'x402_payto_changed' && e.reasons[0].startsWith(CHANGED) && e.approval === p1.result.approval_id) && reqs.some((e) => e.payToCheck === 'x402_payto_lookalike' && e.approval === p2.result.approval_id), JSON.stringify(reqs.map((e) => [e.payToCheck, e.reasons?.[0]?.slice(0, 60)])));
  const spends = L1.filter((e) => typeof e.valueUsd === 'number' && !e.kind);
  check('ledger: the spends of normal payments carry no reason code', spends.length === 3 && spends.every((e) => !('payToCheck' in e)), JSON.stringify(spends.map((e) => e.payTo)));
  const approvals = JSON.parse(fs.readFileSync(path.join(D1, 'approvals.json'), 'utf8'));
  const list = Array.isArray(approvals.items) ? approvals.items : [];
  const a1 = list.find((a) => a.id === p1.result.approval_id), a2 = list.find((a) => a.id === p2.result.approval_id);
  check('the stored approval (owner channels, CLI): owner text with both full pay-tos; no grant and no session offered from it', a1 && a1.reasons.some((r) => r.startsWith(CHANGED) && r.includes(REAL) && r.includes(NEW)) && a1.grantable === false && !a1.sessionHost && a2 && a2.reasons.some((r) => r.startsWith(LOOK) && r.includes(POISON) && r.includes(REAL)) && !a2.sessionHost, JSON.stringify(a1 && { reasons: a1.reasons, grantable: a1.grantable, sessionHost: a1.sessionHost }));
  const A = await import('../src/approvals.js');
  check('approval hash: the request binds exactly the parameters a normal x402 payment binds (kind, url, payTo, asset, amount, network): unchanged', a1 && a1.paramsHash === A.hashParams({ kind: 'x402', url: url(NEW), payTo: NEW, asset: USDC_BS, amount: '50000', network: 'base-sepolia' }), a1?.paramsHash);
  const T = await import('../src/telegram.js');
  const text = a1 ? T.approvalText({ ...a1, value_usd: a1.valueUsd, expires_at: a1.expiresAt }) : '';
  check('Telegram approval text: the "Why" line shows the seller changed pay-to reason with both full pay-tos', /Why: .*x402 seller changed pay-to: pay\u200b?\.stub was paid at 0x5eed1{32}c0de/.test(text) && text.includes(NEW), text.split('\n').find((l) => l.startsWith('Why:')) ?? text.slice(0, 300));
  const o = cli(D1, ['approvals']);
  check('CLI `leeway-mcp approvals`: lists both requests with the owner text', o.status === 0 && o.stdout.includes('x402 seller changed pay-to') && o.stdout.includes(NEW) && o.stdout.includes('x402 pay-to look-alike'), (o.stdout + o.stderr).slice(0, 400));
  const ap = cli(D1, ['approve', p1.result.approval_id]);
  check('CLI `leeway-mcp approve`: the owner confirms the new pay-to', ap.status === 0, (ap.stdout + ap.stderr).slice(0, 300));
}
// the approved payment, idempotent retries, and the pay-to is known to the host afterwards
const K = 'payto-check-retry-1';
const [r1a, r1b, r1c, r1d, r1e] = await mcp(D1, [
  pay(NEW, 'pay.stub', { approval_id: p1.result.approval_id, idempotency_key: K }), pay(NEW, 'pay.stub', { approval_id: p1.result.approval_id, idempotency_key: K }),
  pay(NEW), pay('0x0d0d' + '6'.repeat(32) + '0e0e', 'pay.stub', { idempotency_key: 'payto-check-retry-2' }), pay('0x0d0d' + '6'.repeat(32) + '0e0e', 'pay.stub', { idempotency_key: 'payto-check-retry-2' }),
]);
check('MCP: with the owner\'s approval the changed pay-to is paid once', r1a.paid.length === 1 && r1a.paid[0].payTo === NEW && r1a.result.approved_by === p1.result.approval_id, JSON.stringify(r1a.result).slice(0, 300));
check('MCP idempotency: the retry with the same key answers the same payment and pays nothing again', r1b.paid.length === 0 && JSON.stringify(r1b.result.approved_by) === JSON.stringify(r1a.result.approved_by), JSON.stringify(r1b.result).slice(0, 300));
check('MCP: after that payment the new pay-to is one pay.stub was paid at: the next payment passes under the micro-allowance', r1c.paid.length === 1 && r1c.result.approved_by === 'policy', JSON.stringify(r1c.result).slice(0, 300));
check('MCP idempotency: a parked payment retried with the same key is parked again (one request, nothing paid either time)', parked(r1d) && parked(r1e) && r1e.result.approval_id === r1d.result.approval_id, JSON.stringify([r1d.result.approval_id, r1e.result.approval_id, r1e.result.status]));

// LEEWAY_X402_PAYTO_CHECK=deny over MCP: the look-alike is refused and recorded with its code
const D2 = fs.mkdtempSync(path.join(dir, 'mcp-deny-'));
const [d0, d1, d2, dx] = await mcp(D2, [pay(REAL), pay(POISON), pay(NEW), ['ledger_export', { format: 'csv' }]], { LEEWAY_X402_PAYTO_CHECK: 'deny' });
check('MCP deny: a look-alike of the pay-to pay.stub was paid at is blocked, nothing paid; the changed pay-to still waits for the owner', d0.paid.length === 1 && d1.result.status === 'blocked' && !d1.paid.length && d1.result.policy?.payToCheck?.code === 'x402_payto_lookalike' && parked(d2), JSON.stringify([d1.result, d2.result.status]).slice(0, 500));
{
  const den = ledgerOf(D2).filter((e) => e.kind === 'policy_denied');
  check('ledger (deny): the policy_denied entry records the reason code and the reason with both short addresses', den.length === 1 && den[0].payToCheck === 'x402_payto_lookalike' && den[0].reasons[0].startsWith(`${LOOK}pay.stub asks to be paid at 0x5eed…999999…c0de, which looks like 0x5eed…111111…c0de`), JSON.stringify(den));
  const csv = typeof dx.result.csv === 'string' ? dx.result.csv : JSON.stringify(dx.result);
  check('ledger export (deny): the denied row says "reason code x402_payto_lookalike" first in its rules', /denied,[^\n]*reason code x402_payto_lookalike \| x402 pay-to look-alike/.test(csv) || /reason code x402_payto_lookalike \| x402 pay-to look-alike/.test(csv), csv.split('\n').find((l) => l.includes('x402_payto')) ?? csv.slice(0, 300));
  const dr = cli(D2, ['doctor'], { LEEWAY_X402_PAYTO_CHECK: 'deny' });
  check('doctor: an "x402 pay-to" row names the mode', /x402 pay-to.*LEEWAY_X402_PAYTO_CHECK=deny: .* is refused/.test(dr.stdout), (dr.stdout.split('\n').find((l) => l.includes('x402 pay-to')) ?? dr.stdout.slice(0, 300)));
  const doff = cli(D2, ['doctor'], { LEEWAY_X402_PAYTO_CHECK: 'off' });
  check('doctor: off is a warning row', /! .*x402 pay-to.*off \(LEEWAY_X402_PAYTO_CHECK=off\)/.test(doff.stdout), (doff.stdout.split('\n').find((l) => l.includes('x402 pay-to')) ?? doff.stdout.slice(0, 300)));
}

fs.rmSync(dir, { recursive: true, force: true });
console.log(failed ? `\n${failed} of ${passed + failed} x402 pay-to checks failed` : `\nall ${passed} x402 pay-to checks passed`);
process.exit(failed ? 1 : 0);
