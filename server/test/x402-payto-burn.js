// x402 Endpoint Facts, follow-up D2 (1.11): a burn or zero address, or an option under a scheme Leeway does not pay, is
// never a "known pay-to". Covers the address set and its checked copy in the index builder, the flopx.xyz /v1/export
// case from the 2026-12-25 data (exact USDG to 0x…dEaD on eip155:4663), options under other schemes, an older index read
// from disk, the policy rules that test a known pay-to (the templates and the documented example), the builder and the
// chain step, one payment end to end, and (1.11) x402_pay, x402_quote and x402_authorize refusing a burn pay-to outright. Offline: the merchant is an in-process fetch and test/fixtures/chain-stub.mjs
// answers the token reads.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generatePrivateKey } from 'viem/accounts';

const here = path.dirname(fileURLToPath(import.meta.url));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-x402burn-'));
const write = (name, data) => { const f = path.join(dir, name); fs.writeFileSync(f, typeof data === 'string' ? data : JSON.stringify(data, null, 2)); return f; };
const DAY = 86_400_000;
const NOW = Date.now();
const iso = (msAgo) => new Date(NOW - msAgo).toISOString();

// the flopx.xyz /v1/export entry as the 2026-12-25 index has it (built before this rule: pay_to_seen holds 0x…dEaD)
const FLOPX = 'https://flopx.xyz/v1/export?gpu=H100_SXM&format=json';
const USDG = '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168';
const XFLOP = '0x82B9519671C05e39f12b67197a6A4F14eAD3116D';
const SELLER = '0x363f561a75cDE69E15306792c217a9c443c1caFe';
const DEAD = '0x000000000000000000000000000000000000dEaD';
const ZERO = '0x0000000000000000000000000000000000000000';
const OTHER = '0x4444444444444444444444444444444444444444';
const UPTO_PAY = '0x6666666666666666666666666666666666666666';
const PAY_TO = '0x2222222222222222222222222222222222222222';
const USDC_BASE = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const USDC_SEPOLIA = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';

const flopxEntry = (over = {}) => ({
  url: FLOPX, key: FLOPX, sources: ['maintainer'], listed_now: true,
  last_probe: { at: iso(3600_000), reachable: true, http_status: 402, returned_402: true, readable_402: true, ms: 735, x402_version: 2, error: null },
  accepts: [
    { scheme: 'exact', network: 'eip155:4663', asset: USDG, amount: '500000', pay_to: SELLER },
    { scheme: 'flopx-transfer', network: 'eip155:4663', asset: USDG, amount: '500000', pay_to: SELLER },
    { scheme: 'flopx-transfer', network: 'eip155:4663', asset: ZERO, amount: '320506777775683', pay_to: SELLER },
    { scheme: 'flopx-transfer', network: 'eip155:4663', asset: XFLOP, amount: '19028000000000000000000', pay_to: DEAD },
  ],
  accepts_at: iso(3600_000), flags: [], uptime_7d: 1, returned_402_7d: 1, probes_7d: 1, price_changes_30d: 0, pay_to_changes_30d: 0,
  first_seen_at: iso(3600_000), last_seen_at: iso(3600_000),
  prices: [{ scheme: 'exact', network: 'eip155:4663', asset: USDG.toLowerCase(), min: '500000', max: '500000', first_seen_at: iso(3600_000), last_seen_at: iso(3600_000) }],
  pay_to_seen: [
    { network: 'eip155:4663', pay_to: DEAD.toLowerCase(), first_seen_at: iso(3600_000), last_seen_at: iso(3600_000) },
    { network: 'eip155:4663', pay_to: SELLER.toLowerCase(), first_seen_at: iso(3600_000), last_seen_at: iso(3600_000) },
  ],
  pay_to_last_changed_at: null,
  ...over,
});
const doc = (endpoints, over = {}) => ({ schema: 'leeway-x402-index', method_version: '2.2.0', generated_at: iso(3600_000), disclaimer: 'test', endpoints, pay_to: {}, ...over });

const agentKey = generatePrivateKey();
const policyFile = write('leeway.policy.json', { version: 1, rules: [{ name: 'park-unseen-pay-to', when: { action: 'x402', x402_index: { pay_to_seen_for_endpoint: false } }, effect: 'needs_approval' }] });
Object.assign(process.env, {
  LEEWAY_CONFIG: 'none',
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'), LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'),
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_OWNER_PUBKEY: '',
  LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '1',
  LEEWAY_MAX_TX_PER_HOUR: '100000', LEEWAY_MAX_MICRO_PER_HOUR: '100000', LEEWAY_REQUIRE_APPROVAL: 'true',
  LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: '', LEEWAY_COUNTERPARTY_LIMITS: '',
  LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_APPROVAL_WEBHOOK: '',
  LEEWAY_AGENT_KEY: agentKey, LEEWAY_AGENT_KEY_FILE: path.join(dir, 'none.json'), LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_ACCOUNT: 'eoa',
  LEEWAY_POLICY_FILE: policyFile, LEEWAY_X402_INDEX_PUBKEY: '',
});
for (const k of ['LEEWAY_SESSION_MAX_HOURS', 'LEEWAY_SESSION_DAILY_CAP_USD', 'LEEWAY_GRANT_MAX_HOURS', 'LEEWAY_GRANT_MAX_USD', 'LEEWAY_CONTRACT_ALLOWLIST', 'LEEWAY_STRICT_CONTRACT_CALLS', 'LEEWAY_PROFILE', 'LEEWAY_TOOLS', 'LEEWAY_SESSION_TEMPLATES', 'LEEWAY_SESSIONS_FILE', 'LEEWAY_RADAR_PAUSE_ON', 'LEEWAY_AGENTS', 'LEEWAY_AGENTS_FILE', 'LEEWAY_X402_INDEX']) delete process.env[k];

await import('./fixtures/chain-stub.mjs'); // replaces globalThis.fetch: RPC answered locally, everything else blocked

const IX = await import('../src/x402index.js');
const PF = await import('../src/policyfile.js');
const { evaluate } = await import('../src/policy.js');
const { payX402, PAID_SCHEMES } = await import('../src/execute.js');
const { getApproval } = await import('../src/approvals.js');
const { approvalLines } = await import('../src/content.js');
const LIB = await import('../../community/x402-index/lib.mjs');
const B = await import('../../community/x402-index/build.mjs');
const C = await import('../../community/x402-index/chain.mjs');
const ctx = { evaluate, addressSecurity: async () => ({ cybercrime: '0', phishing_activities: '0', contract_address: '0' }) };

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (cond) passed++; else failed++; };
const section = (s) => console.log(`\n— ${s}`);
const parsedOf = (d) => ({ ...IX.parseIndex(JSON.stringify(d), { now: NOW }), source: 't' });
const facts = (idx, url, { payTo, network = 'eip155:4663', amount = '500000', asset = USDG, scheme = 'exact', now = NOW } = {}) => IX.factsFor(idx, { url, payTo, network, amount, asset, scheme, now });
const PAY_FACTS = ['pay_to_matches', 'pay_to_seen_for_endpoint', 'pay_to_seen_for_host'];

/* ================= the address set ================= */
section('burn and zero addresses, and the schemes that count');
{
  const low = (n) => `0x${n.toString(16).padStart(40, '0')}`;
  const burns = [ZERO, low(1), low(2), low(0x11), low(0x12), low(0x64), low(0xc8), low(0xc9), low(0xff), low(0x100), low(0x101), low(0xdea), low(0xffff), DEAD, DEAD.toLowerCase(), `0x${DEAD.slice(2).toUpperCase()}`, `0X${DEAD.slice(2)}`, `0X${'0'.repeat(40)}`, '11111111111111111111111111111111', '1nc1nerator11111111111111111111111111111111', '0xdead000000000000000042069420694206942069', '0xDEAD000000000000000042069420694206942069'];
  const payees = [low(0x10000), low(0x1ffff), low(0xabcdef), `0xdead${'0'.repeat(36)}`, '0xdead000000000000000042069420694206942068', '0xdead000000000000000042069420694206942069'.replace('0x', '0x1').slice(0, 42), SELLER, OTHER, PAY_TO, '1111111111111111111111111111111', 'So11111111111111111111111111111111111111112', '', null, undefined, 1, {}, '0xdead'];
  check('every low address 0x0 to 0xffff (the zero address, 0x…0001 ecrecover, the ArbOS range 0x…0064 to 0x…00ff, 0x…0100, 0x…ffff), 0x…dEaD in any case (an upper-case 0X prefix too), Solana\'s system program and incinerator, and the listed vanity burn 0xdead…42069 (either case) are burn addresses', burns.every((a) => IX.isBurnPayTo(a)), JSON.stringify(burns.filter((a) => !IX.isBurnPayTo(a))));
  check('0x…10000 and above (35 leading zero digits), a 0xdead… prefix, real payees and non-addresses are not', payees.every((a) => !IX.isBurnPayTo(a)), JSON.stringify(payees.filter((a) => IX.isBurnPayTo(a))));
  check('the index builder\'s copy (lib.mjs) gives the same answers', [...burns, ...payees].every((a) => LIB.isBurnPayTo(a) === IX.isBurnPayTo(a)) && JSON.stringify(LIB.BURN_PAY_TO_SOLANA) === JSON.stringify(IX.BURN_PAY_TO_SOLANA) && JSON.stringify(LIB.BURN_PAY_TO_EXACT) === JSON.stringify(IX.BURN_PAY_TO_EXACT));
  check('the schemes that count are the ones Leeway pays (execute.js PAID_SCHEMES), in the server and the builder', JSON.stringify(IX.PAY_TO_SCHEMES) === JSON.stringify(PAID_SCHEMES) && JSON.stringify(LIB.PAY_TO_SCHEMES) === JSON.stringify(PAID_SCHEMES), JSON.stringify([IX.PAY_TO_SCHEMES, LIB.PAY_TO_SCHEMES, PAID_SCHEMES]));
}

/* ================= the flopx case ================= */
section('flopx.xyz /v1/export (2026-12-25 data, an index built before this rule)');
{
  const idx = parsedOf(doc([flopxEntry()]));
  const burn = facts(idx, FLOPX, { payTo: DEAD });
  check('exact USDG 500000 to 0x…dEaD on eip155:4663: pay_to_matches false (was true)', burn.policy.pay_to_matches === false, JSON.stringify(burn.policy));
  check('… pay_to_seen_for_endpoint false (was true), pay_to_seen_for_host false', burn.policy.pay_to_seen_for_endpoint === false && burn.policy.pay_to_seen_for_host === false, JSON.stringify(burn.policy));
  check('… the host pay-to is a change now (pay_to_changed_days 0, exact)', burn.policy.pay_to_changed_days === 0 && burn.policy.pay_to_changed_days_exact === true && burn.display.host?.live_pay_to === 'not_observed', JSON.stringify(burn.display.host));
  check('… the display names it (pay_to_is_burn), the endpoint view agrees', burn.display.pay_to_is_burn === true && burn.display.endpoint.pay_to_matches === false && burn.display.endpoint.pay_to_seen_for_endpoint === false);
  check('… pay_to_is_burn is display only: not a policy fact', !Object.hasOwn(burn.policy, 'pay_to_is_burn') && !IX.FACT_KEYS.includes('pay_to_is_burn'));
  const line = IX.factsLine(burn.display);
  check('… the approval line says so first', line.startsWith('x402 index: pay-to is a burn or zero address · pay-to not seen on this endpoint'), line);
  check('lower-case hex, and the network by its Leeway name ("robinhood"): the same', PAY_FACTS.every((k) => facts(idx, FLOPX, { payTo: DEAD.toLowerCase(), network: 'robinhood' }).policy[k] === false));
  check('the zero address and 0x…0001 on the same endpoint: never seen either', [ZERO, '0x0000000000000000000000000000000000000001'].every((a) => PAY_FACTS.every((k) => facts(idx, FLOPX, { payTo: a }).policy[k] === false)));
  // red team R1: an upper-case 0X prefix is the same address (canonPayTo folds it), so it is a burn address too
  const UP = `0X${DEAD.slice(2)}`;
  const idxUp = parsedOf(doc([flopxEntry({
    accepts: [...flopxEntry().accepts, { scheme: 'exact', network: 'eip155:4663', asset: USDG, amount: '500000', pay_to: UP }],
    pay_to_seen: [...flopxEntry().pay_to_seen, { network: 'eip155:4663', pay_to: UP, first_seen_at: iso(60 * DAY), last_seen_at: iso(3600_000) }, { network: 'eip155:4663', pay_to: `0X${'0'.repeat(40)}`, first_seen_at: iso(60 * DAY), last_seen_at: iso(3600_000) }],
  })]));
  const up = facts(idxUp, FLOPX, { payTo: DEAD });
  check('0X…dEaD in an exact option and in pay_to_seen (an index carrying the upper-case prefix): still not a known pay-to, a change now', PAY_FACTS.every((k) => up.policy[k] === false) && up.policy.pay_to_changed_days === 0 && !/unchanged/.test(IX.factsLine(up.display)), JSON.stringify(up.policy));
  check('0X…0000 in pay_to_seen: the zero address is not a known pay-to either', PAY_FACTS.every((k) => facts(idxUp, FLOPX, { payTo: ZERO }).policy[k] === false));
  const ok = facts(idx, FLOPX, { payTo: SELLER });
  check('the real pay-to (exact USDG to 0x363f…cafe): every pay-to fact still true, no burn mark', PAY_FACTS.every((k) => ok.policy[k] === true) && ok.display.pay_to_is_burn === undefined, JSON.stringify(ok.policy));
  check('the real pay-to: its host pay-to is not a change', ok.policy.pay_to_changed_days !== 0 || ok.policy.pay_to_changed_days_exact !== true, JSON.stringify(ok.policy));
  check('the host still counts one observed pay-to (the burn address is not one)', ok.display.host.pay_to_observed === 1, JSON.stringify(ok.display.host));
}

/* ================= options under other schemes ================= */
section('options under a scheme Leeway does not pay');
{
  // flopx-like: the custom scheme names a real (non-burn) address that no paid option names
  const e = flopxEntry({
    accepts: [{ scheme: 'exact', network: 'eip155:4663', asset: USDG, amount: '500000', pay_to: SELLER }, { scheme: 'flopx-transfer', network: 'eip155:4663', asset: ZERO, amount: '1', pay_to: OTHER }],
    pay_to_seen: [SELLER, OTHER].map((a) => ({ network: 'eip155:4663', pay_to: a.toLowerCase(), first_seen_at: iso(DAY), last_seen_at: iso(3600_000) })),
  });
  const idx = parsedOf(doc([e]));
  const f = facts(idx, FLOPX, { payTo: OTHER });
  check('an address only a custom-scheme option pays: not a known pay-to for an exact payment (even with an old pay_to_seen entry)', PAY_FACTS.every((k) => f.policy[k] === false), JSON.stringify(f.policy));
  check('… and its live pay-to is a change now (0, exact)', f.policy.pay_to_changed_days === 0 && f.policy.pay_to_changed_days_exact === true);
  check('the exact option\'s pay-to on the same endpoint: still true', PAY_FACTS.every((k) => facts(idx, FLOPX, { payTo: SELLER }).policy[k] === true));
  const live = facts(idx, FLOPX, { payTo: SELLER, scheme: 'flopx-transfer' });
  check('a live option under a scheme Leeway does not pay: pay-to facts unknown, not true', PAY_FACTS.every((k) => live.policy[k] === null), JSON.stringify(live.policy));
  check('no live scheme (policy_explain): compared against the paid options', facts(idx, FLOPX, { payTo: SELLER, scheme: null }).policy.pay_to_seen_for_endpoint === true && facts(idx, FLOPX, { payTo: OTHER, scheme: null }).policy.pay_to_seen_for_endpoint === false);

  const U = 'https://u.example/x';
  const mk = (accepts, seen = []) => ({ url: U, key: U, accepts, flags: [], last_seen_at: iso(3600_000), first_seen_at: iso(DAY), pay_to_last_changed_at: null, pay_to_seen: seen.map((a) => ({ network: 'eip155:8453', pay_to: a.toLowerCase(), first_seen_at: iso(DAY), last_seen_at: iso(3600_000) })) });
  const opt = (scheme, payTo) => ({ ...(scheme !== undefined && { scheme }), network: 'eip155:8453', asset: USDC_BASE, amount: '1000', pay_to: payTo });
  const base = (idx2, payTo) => facts(idx2, U, { payTo, network: 'base', asset: USDC_BASE, amount: '1000' }).policy;
  check('upto counts (Leeway pays it: its pay-to is the payee)', PAY_FACTS.every((k) => base(parsedOf(doc([mk([opt('upto', UPTO_PAY)])])), UPTO_PAY)[k] === true));
  check('"Exact" (another case) does not count: schemes match exactly, as Leeway pays them', base(parsedOf(doc([mk([opt('exact', PAY_TO), opt('Exact', OTHER)])])), OTHER).pay_to_matches === false);
  check('an option with no scheme does not count', base(parsedOf(doc([mk([opt('exact', PAY_TO), opt(undefined, OTHER)])])), OTHER).pay_to_matches === false);
  const onlyCustom = base(parsedOf(doc([mk([opt('flopx-transfer', OTHER)])])), OTHER);
  check('an endpoint that advertises only custom-scheme options: nothing to compare, pay-to facts unknown (fail closed), not true', PAY_FACTS.every((k) => onlyCustom[k] === null) && onlyCustom.pay_to_changed_days === null, JSON.stringify(onlyCustom));
  const onlyBurn = base(parsedOf(doc([mk([opt('exact', DEAD)], [DEAD])])), DEAD);
  check('an endpoint whose every option pays 0x…dEaD: unknown, not true', PAY_FACTS.every((k) => onlyBurn[k] === null), JSON.stringify(onlyBurn));
  const both = base(parsedOf(doc([mk([opt('exact', OTHER), opt('flopx-transfer', OTHER)], [OTHER])])), OTHER);
  check('an address a paid option and a custom one both name: counts (the paid option names it)', PAY_FACTS.every((k) => both[k] === true));
  const gone = base(parsedOf(doc([mk([opt('exact', PAY_TO)], [OTHER, PAY_TO])])), OTHER);
  check('limit (an index built before this rule): an old pay_to_seen entry no current option names still counts for the endpoint; its scheme is not recorded', gone.pay_to_seen_for_endpoint === true && gone.pay_to_matches === false, JSON.stringify(gone));
}

/* ================= an older index read from disk ================= */
section('an older index file (method 2.1.0) through x402IndexFacts');
{
  const P = 'https://pay.example/api', ALL = 'https://allburn.example/api';
  const ep = (url, accepts, seen) => ({ url, key: url, sources: ['payai'], listed_now: true, accepts, flags: [], uptime_7d: 1, returned_402_7d: 1, probes_7d: 7, price_changes_30d: 0, pay_to_changes_30d: 0, first_seen_at: iso(60 * DAY), last_seen_at: iso(3600_000), prices: [], pay_to_seen: seen.map((a) => ({ network: 'eip155:8453', pay_to: a.toLowerCase(), first_seen_at: iso(60 * DAY), last_seen_at: iso(3600_000) })), pay_to_last_changed_at: null });
  const old = doc([
    ep(P, [{ scheme: 'exact', network: 'eip155:8453', asset: USDC_BASE, amount: '1000', pay_to: SELLER }, { scheme: 'shop-burn', network: 'eip155:8453', asset: USDC_BASE, amount: '1000', pay_to: DEAD }], [SELLER, DEAD]),
    ep(ALL, [{ scheme: 'exact', network: 'eip155:8453', asset: USDC_BASE, amount: '1000', pay_to: DEAD }], [DEAD]),
  ], {
    method_version: '2.1.0',
    // chain facts the older builder wrote for the burn address: a long, busy history
    pay_to: {
      [`base:${DEAD.toLowerCase()}`]: { chain: 'base', address: DEAD.toLowerCase(), older_than_at: iso(900 * DAY), age_days: 900, age_is_lower_bound: true, payers_24h: 500, transfers_24h: 900, as_of: iso(3600_000) },
      [`base:${SELLER.toLowerCase()}`]: { chain: 'base', address: SELLER.toLowerCase(), first_seen_at: iso(200 * DAY), age_days: 200, age_is_lower_bound: false, payers_24h: 3, transfers_24h: 4, as_of: iso(3600_000) },
    },
  });
  const file = write('old-index.json', old);
  const env = { LEEWAY_X402_INDEX: file, LEEWAY_LEDGER: path.join(dir, 'old', 'ledger.json') };
  fs.mkdirSync(path.join(dir, 'old'), { recursive: true });
  const get = async (url, payTo) => { IX.clearIndexCache(); return IX.x402IndexFacts({ url, payTo, network: 'base', amount: '1000', asset: USDC_BASE, scheme: 'exact', env, now: NOW }); };
  const b = await get(P, DEAD);
  check('the file loads (status ok, method 2.1.0)', b?.policy?.status === 'ok' && b.display.method_version === '2.1.0', JSON.stringify(b?.display).slice(0, 300));
  check('0x…dEaD (in its pay_to_seen and a custom-scheme option): every pay-to fact false', PAY_FACTS.every((k) => b.policy[k] === false), JSON.stringify(b.policy));
  check('0x…dEaD on Base: no age_days and no payers_24h (unknown), although the file has them', b.policy.age_days === null && b.policy.payers_24h === null && b.display.pay_to === null, JSON.stringify(b.policy));
  check('the line names the burn address and no pay-to age', /pay-to is a burn or zero address/.test(IX.factsLine(b.display)) && !/d old/.test(IX.factsLine(b.display)), IX.factsLine(b.display));
  const s = await get(P, SELLER);
  check('the seller on the same endpoint: pay-to facts true, age 200 d, 3 payers', PAY_FACTS.every((k) => s.policy[k] === true) && s.policy.age_days >= 199.9 && s.policy.payers_24h === 3, JSON.stringify(s.policy));
  const all = await get(ALL, DEAD);
  check('an endpoint whose only (exact) option pays 0x…dEaD: pay_to_matches and pay_to_seen_for_endpoint unknown, not true', all.policy.pay_to_matches === null && all.policy.pay_to_seen_for_endpoint === null && all.policy.pay_to_seen_for_host === null, JSON.stringify(all.policy));
  // an index that cannot answer still names a burn pay-to
  IX.clearIndexCache();
  const off = await IX.x402IndexFacts({ url: P, payTo: DEAD, network: 'base', env: { LEEWAY_X402_INDEX: path.join(dir, 'missing.json'), LEEWAY_LEDGER: env.LEEWAY_LEDGER }, now: NOW });
  check('an index that cannot be read: facts unknown, the line still names the burn pay-to', off.policy.pay_to_matches === null && off.display.pay_to_is_burn === true && /facts unknown\)?; pay-to is a burn or zero address$/.test(IX.factsLine(off.display)), IX.factsLine(off.display));
  IX.clearIndexCache();

  /* ================= policy rules on a known pay-to ================= */
  section('policy rules that test a known pay-to');
  const tpl = (name) => JSON.parse(fs.readFileSync(path.join(here, '..', '..', 'examples', 'policies', 'templates', name, 'leeway.policy.json'), 'utf8'));
  // a `policy test` input (as the templates' cases.json write them) carrying the facts the server computed
  const input = (f) => { const { status, error, ...ix } = f.policy; return PF.fixtureInput({ action: 'x402', protocol: 'x402', chain: 'base', counterparty: 'api.example-data.com', value_usd: 0.001, at: new Date(NOW).toISOString(), x402_index: ix }, 'test'); };
  for (const [name, effect] of [['screening-strict', 'deny'], ['x402-api-consumer', 'needs_approval']]) {
    const v = PF.validatePolicy(tpl(name));
    check(`template ${name} is valid`, !v.errors?.length, JSON.stringify(v.errors));
    const rb = PF.applyRules(v.doc, input(b));
    check(`template ${name}: exact USDC to 0x…dEaD on a listed endpoint trips its pay-to-changed rule (${effect})`, rb.decision === effect && rb.reasons.some((r) => r.startsWith(`policy rule "pay-to-changed": ${effect}; x402 index ok: listed=true, pay_to_matches=false`)), JSON.stringify(rb.reasons));
    const rs = PF.applyRules(v.doc, input(s));
    check(`template ${name}: the seller's known pay-to passes`, rs.decision === 'allow' && rs.trace.some((t) => t.rule === 'pay-to-changed' && t.matched === false), JSON.stringify({ d: rs.decision, r: rs.reasons }));
    const ra = PF.applyRules(v.doc, input(all));
    check(`template ${name}: an endpoint that pays only 0x…dEaD trips it too (unknown fails closed)`, ra.decision === effect && ra.reasons.some((r) => r.startsWith(`policy rule "pay-to-changed": ${effect}; x402 index ok: listed=true, pay_to_matches unknown`)), JSON.stringify(ra.reasons));
  }
  const docRules = PF.validatePolicy({ version: 1, rules: [{ name: 'park-unseen-pay-to', when: { action: 'x402', x402_index: { pay_to_seen_for_endpoint: false } }, effect: 'needs_approval' }, { name: 'host-unseen', when: { action: 'x402', x402_index: { pay_to_seen_for_host: false } }, effect: 'deny' }] }).doc;
  const rb = PF.applyRules(docRules, input(b));
  check('the documented example (park-unseen-pay-to) parks 0x…dEaD; a host rule refuses it', rb.decision === 'deny' && rb.reasons.some((r) => /park-unseen-pay-to": needs_approval; x402 index ok: pay_to_seen_for_endpoint=false/.test(r)) && rb.reasons.some((r) => /host-unseen": deny; x402 index ok: pay_to_seen_for_host=false/.test(r)), JSON.stringify(rb.reasons));
  check('… and lets the seller through', PF.applyRules(docRules, input(s)).decision === 'allow');
  const young = PF.validatePolicy({ version: 1, rules: [{ name: 'young-pay-to', when: { action: 'x402', x402_index: { age_days: { max: 30 } } }, effect: 'deny' }] }).doc;
  check('a rule on pay-to age refuses 0x…dEaD: its age is unknown, not 900 d', PF.applyRules(young, input(b)).decision === 'deny' && PF.applyRules(young, input(s)).decision === 'allow');
}

/* ================= the builder and the chain step ================= */
section('index builder (build.mjs) and chain step (chain.mjs)');
{
  const K = 'https://b.example/x';
  const t1 = iso(3 * DAY), t2 = iso(2 * DAY);
  const accepts = [
    { scheme: 'exact', network: 'eip155:8453', asset: USDC_BASE, amount: '1000', pay_to: SELLER },
    { scheme: 'flopx-transfer', network: 'eip155:8453', asset: ZERO, amount: '5', pay_to: OTHER },
    { scheme: 'flopx-transfer', network: 'eip155:8453', asset: XFLOP, amount: '7', pay_to: DEAD },
    { scheme: 'exact', network: 'eip155:8453', asset: USDC_BASE, amount: '1000', pay_to: '0x0000000000000000000000000000000000000001' },
  ];
  const probe = (at) => ({ finished_at: at, results: [{ key: K, url: K, at, reachable: true, up: true, http_status: 402, returned_402: true, readable_402: true, ms: 50, accepts, flags: [] }] });
  const crawl = { generated_at: t1, endpoints: [{ key: K, sources: ['payai'] }], sources: [] };
  const chainDoc = { chain: 'base', latest_at: t1, results: Object.fromEntries([SELLER, DEAD, '0x0000000000000000000000000000000000000001'].map((a) => [a.toLowerCase(), { first_seen_at: iso(100 * DAY), payers_24h: 9, transfers_24h: 9 }])) };
  const ex = { hosts: [], urls: [] };
  const d1 = B.build({ crawlDoc: crawl, probeDoc: probe(t1), chainDoc, now: new Date(Date.parse(t1)), exclude: ex });
  const e1 = d1.endpoints[0];
  check('pay_to_seen records only the exact option\'s real pay-to', e1.pay_to_seen.length === 1 && e1.pay_to_seen[0].pay_to === SELLER.toLowerCase(), JSON.stringify(e1.pay_to_seen));
  check('accepts and prices still show everything advertised', e1.accepts.length === 4 && e1.prices.length === 3, JSON.stringify(e1.prices));
  check('chain facts only for the real pay-to (none for 0x…dEaD or 0x…0001)', Object.keys(d1.pay_to).join() === `base:${SELLER.toLowerCase()}`, Object.keys(d1.pay_to).join());
  check('the chain step does not read burn addresses', JSON.stringify(C.basePayTos(probe(t1))) === JSON.stringify([SELLER.toLowerCase(), OTHER.toLowerCase()]), JSON.stringify(C.basePayTos(probe(t1))));
  check('pay_to_last_changed_at is still written (a pay-to was observed)', Object.hasOwn(e1, 'pay_to_last_changed_at'));
  check('the field description says what counts', /scheme Leeway pays \(exact, upto\)/.test(d1.method.fields.pay_to_seen) && /never a burn or zero address/.test(d1.method.fields.pay_to_seen));
  // a previous index built before this rule: its pay_to_seen holds the burn address and the custom option's address
  const before = JSON.parse(JSON.stringify(d1));
  before.endpoints[0].pay_to_seen = [DEAD, OTHER, SELLER].map((a) => ({ network: 'eip155:8453', pay_to: a.toLowerCase(), first_seen_at: iso(30 * DAY), last_seen_at: t1 }));
  before.pay_to[`base:${DEAD.toLowerCase()}`] = { chain: 'base', address: DEAD.toLowerCase(), age_days: 900, payers_24h: 500 };
  const d2 = B.build({ crawlDoc: crawl, probeDoc: probe(t2), prevIndex: before, now: new Date(Date.parse(t2)), exclude: ex });
  const e2 = d2.endpoints[0];
  check('rebuilding from it drops 0x…dEaD and the custom-only address, keeps the seller with its first observation', e2.pay_to_seen.length === 1 && e2.pay_to_seen[0].pay_to === SELLER.toLowerCase() && e2.pay_to_seen[0].first_seen_at === iso(30 * DAY), JSON.stringify(e2.pay_to_seen));
  check('… and drops the burn address\'s chain facts', !Object.hasOwn(d2.pay_to, `base:${DEAD.toLowerCase()}`));
  const idx = parsedOf(d2);
  const at = Date.parse(t2) + 3600_000;
  const rd = (payTo) => IX.factsFor(idx, { url: K, payTo, network: 'base', amount: '1000', asset: USDC_BASE, scheme: 'exact', now: at }).policy;
  check('the server reads the rebuilt index: 0x…dEaD, 0x…0001 and the custom-only address are not known; the seller is', [DEAD, '0x0000000000000000000000000000000000000001', OTHER].every((a) => PAY_FACTS.every((k) => rd(a)[k] === false)) && PAY_FACTS.every((k) => rd(SELLER)[k] === true));
  check('the builder records nothing for an exact option paying 0X…dEaD or 0X…0000 (upper-case prefix)', B.mergePayTo(null, [{ scheme: 'exact', network: 'base', pay_to: `0X${DEAD.slice(2)}` }, { scheme: 'exact', network: 'base', pay_to: `0X${'0'.repeat(40)}` }], t1).length === 0 && B.mergePayTo([{ network: 'base', pay_to: `0X${DEAD.slice(2)}`, first_seen_at: t1, last_seen_at: t1 }], [], null).length === 0);
  check('mergePayTo directly: a new burn or custom-scheme observation is not recorded', B.mergePayTo(null, [{ scheme: 'exact', network: 'base', asset: USDC_BASE, pay_to: DEAD }, { scheme: 'other', network: 'base', asset: USDC_BASE, pay_to: OTHER }, { scheme: 'upto', network: 'base', asset: USDC_BASE, pay_to: UPTO_PAY }], t1).map((x) => x.pay_to).join() === UPTO_PAY.toLowerCase());
  const again = B.build({ crawlDoc: crawl, probeDoc: probe(t2), prevIndex: d2, now: new Date(Date.parse(t2)), exclude: ex });
  check('a re-run of the same probe changes nothing (byte-identical)', B.serialize(again) === B.serialize(d2));
}

/* ================= end to end ================= */
section('x402_pay end to end (in-process merchant, base-sepolia)');
{
  const U = 'https://burnshop.example/data';
  // the index as an older builder wrote it: a custom-scheme option pays 0x…dEaD, and pay_to_seen holds it
  const e = {
    url: U, key: U, sources: ['payai'], listed_now: true, last_probe: { at: iso(3600_000), reachable: true, http_status: 402, returned_402: true, readable_402: true },
    accepts: [{ scheme: 'exact', network: 'eip155:84532', asset: USDC_SEPOLIA, amount: '10000', pay_to: PAY_TO }, { scheme: 'shop-burn', network: 'eip155:84532', asset: USDC_SEPOLIA, amount: '10000', pay_to: DEAD }],
    flags: [], uptime_7d: 1, returned_402_7d: 1, probes_7d: 7, price_changes_30d: 0, pay_to_changes_30d: 0, first_seen_at: iso(60 * DAY), last_seen_at: iso(3600_000),
    prices: [{ scheme: 'exact', network: 'eip155:84532', asset: USDC_SEPOLIA.toLowerCase(), min: '10000', max: '10000', first_seen_at: iso(60 * DAY), last_seen_at: iso(3600_000) }],
    pay_to_seen: [PAY_TO, DEAD].map((a) => ({ network: 'eip155:84532', pay_to: a.toLowerCase(), first_seen_at: iso(60 * DAY), last_seen_at: iso(3600_000) })), pay_to_last_changed_at: null,
  };
  process.env.LEEWAY_X402_INDEX = write('e2e-index.json', doc([e], { method_version: '2.1.0' }));
  IX.clearIndexCache();
  const paid = [];
  const merchant = (payTo) => async (url, init = {}) => {
    const h = init.headers ?? {};
    if (h['X-PAYMENT'] || h['PAYMENT-SIGNATURE']) { paid.push(url); return new Response('{"data":"paid"}', { status: 200, headers: { 'content-type': 'application/json' } }); }
    return new Response(JSON.stringify({ x402Version: 1, accepts: [{ scheme: 'exact', network: 'base-sepolia', asset: USDC_SEPOLIA, payTo, maxAmountRequired: '10000', resource: url, maxTimeoutSeconds: 60 }] }), { status: 402, headers: { 'content-type': 'application/json' } });
  };
  const ok = await payX402(ctx, { url: U, fetchImpl: merchant(PAY_TO) });
  check('the known pay-to: paid inside the micro-allowance', ok.status === 'paid' && paid.length === 1, JSON.stringify(ok).slice(0, 300));
  const res = await payX402(ctx, { url: U, fetchImpl: merchant(DEAD) });
  // since the outright refusal (below) the payment never reaches the policy: no approval to ask, whatever the index says
  check('the same endpoint asking for exact USDC to 0x…dEaD: refused before the policy, nothing signed, no approval asked', res.status === 'blocked' && !res.approval_id && paid.length === 1 && /pay_to is the burn address 0x000000000000000000000000000000000000dEaD: never paid/.test(res.reason), JSON.stringify(res).slice(0, 400));
  // the facts for that pay-to (policy_explain, or an approval line built from them) still name it
  const ix = await IX.x402IndexFacts({ url: U, payTo: DEAD, network: 'base-sepolia', amount: '10000', asset: USDC_SEPOLIA, scheme: 'exact', now: NOW });
  const risk = approvalLines({ id: 'A1B2C3D4E5F60718', summary: 'x402 payment', value_usd: 0.01, expires_at: new Date(NOW).toISOString(), details: { risk: `x402 exact on base-sepolia, pay-to ${DEAD} not flagged; ${IX.factsLine(ix.display)}` } }).find((l) => l.startsWith('Risk: ')) ?? '';
  check('the facts say not known, a burn address, and an approval Risk line built from them says so', ix.display.pay_to_is_burn === true && ix.display.endpoint?.pay_to_matches === false && ix.display.endpoint?.pay_to_seen_for_endpoint === false && /pay-to is a burn or zero address/.test(risk), risk);
  delete process.env.LEEWAY_X402_INDEX;
  IX.clearIndexCache();
}

/* ================= x402_pay refuses a burn pay-to outright ================= */
section('x402_pay and x402_quote refuse a burn or zero pay-to, with no index, inside the micro-allowance');
{
  const { quoteX402 } = await import('../src/execute.js');
  const { createGrant } = await import('../src/policy.js');
  const { authorizeX402 } = await import('../src/x402client.js');
  const ledgerFiles = () => [process.env.LEEWAY_LEDGER, process.env.LEEWAY_LEDGER_LOG].map((f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null));
  // the policy file read at start parks a pay-to the index has not seen: the real-pay-to cases use the endpoint the
  // index lists (burnshop.example); every burn case runs with no index at all
  const withIndex = (on) => { if (on) process.env.LEEWAY_X402_INDEX = path.join(dir, 'e2e-index.json'); else delete process.env.LEEWAY_X402_INDEX; IX.clearIndexCache(); };
  const LISTED = 'https://burnshop.example/data';
  const paid = [];
  // the merchant's 402 lists `payTos` in its own order (exact USDC on base-sepolia, $0.01: inside the $1 micro-allowance)
  const merchant = (...payTos) => async (url, init = {}) => {
    const h = init.headers ?? {};
    if (h['X-PAYMENT'] || h['PAYMENT-SIGNATURE']) { paid.push(url); return new Response('{"data":"paid"}', { status: 200, headers: { 'content-type': 'application/json' } }); }
    return new Response(JSON.stringify({ x402Version: 1, accepts: payTos.map((payTo) => ({ scheme: 'exact', network: 'base-sepolia', asset: USDC_SEPOLIA, payTo, maxAmountRequired: '10000', resource: url, maxTimeoutSeconds: 60 })) }), { status: 402, headers: { 'content-type': 'application/json' } });
  };
  const U = 'https://plain.example/data';
  withIndex(true);
  const ok = await payX402(ctx, { url: LISTED, fetchImpl: merchant(PAY_TO) });
  check('control: a real pay-to inside the micro-allowance is paid', ok.status === 'paid' && paid.length === 1, JSON.stringify(ok).slice(0, 300));
  withIndex(false);
  const cases = [
    [ZERO, 'the zero address'],
    [DEAD, 'the burn address 0x000000000000000000000000000000000000dEaD'],
    [DEAD.toLowerCase(), 'the burn address 0x000000000000000000000000000000000000dEaD'],
    ['0x0000000000000000000000000000000000000001', 'the precompile address 0x0000000000000000000000000000000000000001'],
    ['0x0000000000000000000000000000000000000011', 'the precompile address 0x0000000000000000000000000000000000000011'],
    ['0x0000000000000000000000000000000000000100', 'the precompile address 0x0000000000000000000000000000000000000100'],
  ];
  for (const [a, name] of cases) {
    const snap = ledgerFiles(), before = paid.length;
    const r = await payX402(ctx, { url: U, fetchImpl: merchant(a) });
    check(`x402_pay: pay_to ${a} is refused outright, nothing signed, reserved or recorded`, r.status === 'blocked' && r.reason.includes(`the merchant's pay_to is ${name}: never paid, nothing was signed (no one can spend from it`) && /Ask the merchant for the address it is actually paid at/.test(r.reason) && paid.length === before && JSON.stringify(ledgerFiles()) === JSON.stringify(snap), JSON.stringify(r).slice(0, 400));
    const q = await quoteX402(ctx, { url: U, fetchImpl: merchant(a) });
    check(`x402_quote agrees for ${a}: not payable, the same reason, nothing would settle`, !q.settles && q.options[0]?.payable === false && q.options[0].amount_usd === null && q.options[0].problem === `the merchant's pay_to is ${name}: never paid, nothing was signed (${IX.BURN_PAY_TO_HINT})`, JSON.stringify(q.options[0]));
  }
  const near = await payX402(ctx, { url: U, fetchImpl: merchant('0x0000000000000000000000000000000000010000') });
  check('0x…10000 (above the low range) is not refused as a burn address (here it waits for the policy file\'s index rule)', near.status !== 'blocked' && !/no one can spend from it/.test(JSON.stringify(near)), JSON.stringify(near).slice(0, 300));
  withIndex(true);
  const before = paid.length;
  const mixed = await payX402(ctx, { url: LISTED, fetchImpl: merchant(DEAD, PAY_TO) });
  check('a 402 listing 0x…dEaD first and a real pay-to second: the real one is paid (the merchant\'s order, burn skipped)', mixed.status === 'paid' && paid.length === before + 1, JSON.stringify(mixed).slice(0, 300));
  const mq = await quoteX402(ctx, { url: LISTED, fetchImpl: merchant(DEAD, PAY_TO) });
  withIndex(false);
  check('x402_quote agrees: the burn option unpayable, the real one settles', mq.options[0]?.payable === false && mq.options[1]?.payable === true && Boolean(mq.settles), JSON.stringify(mq.settles));
  createGrant({ counterparty: 'grant-burn.example', maxUsdTotal: 0.5, maxUsdPerTx: 0.05, hours: 1 });
  const g = await payX402(ctx, { url: 'https://grant-burn.example/data', fetchImpl: merchant(DEAD) });
  check('a grant for the host does not cover it', g.status === 'blocked' && /burn address/.test(g.reason), JSON.stringify(g).slice(0, 300));
  // payments from code (x402_authorize, preview) pick the option through the same check
  Object.assign(process.env, { LEEWAY_X402_CLIENT: 'preview', LEEWAY_X402_POST_HOSTS: 'plain.example' });
  const az = await authorizeX402(ctx, { url: U, accepts: [{ scheme: 'exact', network: 'base-sepolia', asset: USDC_SEPOLIA, payTo: DEAD, maxAmountRequired: '10000', resource: U, maxTimeoutSeconds: 60 }], fetchImpl: merchant(DEAD) });
  check('x402_authorize (payments from code): refused the same way, no header handed out', az.status === 'blocked' && /pay_to is the burn address/.test(az.reason ?? '') && !az.header, JSON.stringify(az).slice(0, 300));
  delete process.env.LEEWAY_X402_CLIENT; delete process.env.LEEWAY_X402_POST_HOSTS;
}

/* ================= policy_explain ================= */
section('policy_explain gives the x402_pay refusal for a burn pay-to (red team R3)');
{
  const { createServer } = await import('../src/tools.js');
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
  const server = createServer({});
  const [ta, tb] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'leeway-x402-burn-test', version: '0.0.1' });
  await Promise.all([server.connect(ta), client.connect(tb)]);
  const explain = async (args) => { const r = await client.callTool({ name: 'policy_explain', arguments: args }); return r.isError ? { error: r.content?.[0]?.text } : JSON.parse(r.content[0].text); };
  for (const [a, name] of [[DEAD, 'the burn address 0x000000000000000000000000000000000000dEaD'], [ZERO, 'the zero address'], ['0x0000000000000000000000000000000000000001', 'the precompile address 0x0000000000000000000000000000000000000001']]) {
    const r = await explain({ action: 'x402', value_usd: 0.01, chain: 'base-sepolia', url: 'https://plain.example/data', parties: [a] });
    check(`policy_explain, x402 to ${a} inside the micro-allowance, no index: deny with x402_pay's refusal, not allow`, r.decision === 'deny' && r.refused_before_policy === true && r.reasons.length === 1 && r.reasons[0] === `x402_pay refuses this payment before any limit or policy rule: the pay-to is ${name} (${IX.BURN_PAY_TO_HINT})`, JSON.stringify(r).slice(0, 400));
    check(`… the policy's own answer is kept apart (policy_decision), the trace is still there`, r.policy_decision?.decision != null && Array.isArray(r.policy_decision.reasons) && Array.isArray(r.rule_trace) && r.environment_decision?.decision != null, JSON.stringify(r.policy_decision));
  }
  const real = await explain({ action: 'x402', value_usd: 0.01, chain: 'base-sepolia', url: 'https://plain.example/data', parties: [PAY_TO] });
  check('a real pay-to: the policy decides as before (no refusal field)', real.refused_before_policy === undefined && real.policy_decision === undefined && ['allow', 'needs_approval', 'deny'].includes(real.decision) && !/no one can spend from it/.test(JSON.stringify(real.reasons)), JSON.stringify(real).slice(0, 300));
  const tr = await explain({ action: 'transfer', value_usd: 0.01, chain: 'base-sepolia', counterparty: DEAD });
  check('a plain transfer to 0x…dEaD is not given the x402 refusal (the owner may burn on purpose; limits decide)', tr.refused_before_policy === undefined && !/x402_pay refuses/.test(JSON.stringify(tr.reasons)), JSON.stringify(tr).slice(0, 300));
  await client.close();
}

fs.rmSync(dir, { recursive: true, force: true });
console.log(failed ? `\n${failed} FAILED (${passed + failed} checks)` : `\nall passed (${passed} checks)`);
process.exit(failed ? 1 : 0);
