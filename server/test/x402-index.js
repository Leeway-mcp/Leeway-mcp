// x402 Trust Index as a policy input (LEEWAY_X402_INDEX): reading the index (URL and file, size and schema checks,
// staleness, cache), the facts for one payment, the policy file's x402_index conditions (validation, matching, fail
// closed), the tighten-only property (an unknown index never decides looser than any known one), x402_quote and
// x402_pay with the index in force (facts shown, rules applied, the approval line, the ledger), the policy test
// fixtures, doctor, and LEEWAY_X402_INDEX being environment-only. Offline: the merchant is an in-process fetch and
// test/fixtures/chain-stub.mjs answers the token reads.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { generatePrivateKey } from 'viem/accounts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-x402idx-'));
const write = (name, obj) => { const f = path.join(dir, name); fs.writeFileSync(f, typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2)); return f; };
const DAY = 86_400_000;
const NOW = Date.now();
const iso = (msAgo) => new Date(NOW - msAgo).toISOString();

const PAY_TO = '0x2222222222222222222222222222222222222222';
const YOUNG = '0x3333333333333333333333333333333333333333';
const OTHER = '0x4444444444444444444444444444444444444444';
const USDC_BASE = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const USDC_SEPOLIA = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';

// the policy in force: four restricting rules on index facts (one only on Base mainnet), one budget, one rule elsewhere
const policyFile = write('leeway.policy.json', {
  version: 1, description: 'x402 index test policy',
  rules: [
    { name: 'index-unlisted', description: 'endpoints the index has never seen ask first', when: { action: 'x402', x402_index: { listed: false } }, effect: 'needs_approval' },
    { name: 'index-flaky', when: { action: 'x402', x402_index: { uptime_7d: { max: 0.89 } } }, effect: 'needs_approval' },
    // listed: true keeps an unlisted endpoint (flags unknown) out of the deny; with the index unavailable it still denies
    { name: 'index-injection', when: { action: 'x402', x402_index: { listed: true, flags: ['ignore-instructions', 'secret-request'] } }, effect: 'deny' },
    { name: 'index-young', when: { action: 'x402', chain: 'base', x402_index: { age_days: { max: 7 } } }, effect: 'needs_approval' },
    { name: 'no-swaps-at-night', when: { action: 'swap', utc_hours: { from: 0, to: 6 } }, effect: 'needs_approval' },
  ],
});

const ep = (url, extra = {}) => ({ url, key: url, sources: ['payai'], listed_now: true, last_probe: { at: iso(3600_000), reachable: true, http_status: 402, returned_402: true }, accepts: [{ scheme: 'exact', network: 'eip155:8453', asset: USDC_BASE, amount: '10000', pay_to: PAY_TO }], flags: [], uptime_7d: 1, returned_402_7d: 1, probes_7d: 7, price_changes_30d: 0, pay_to_changes_30d: 0, history: [], ...extra });
const indexDoc = (over = {}) => ({
  schema: 'leeway-x402-index', method_version: '1.0.0', generated_at: iso(3600_000), disclaimer: 'test',
  endpoints: [
    ep('https://good.example/data'),
    ep('https://flaky.example/data', { uptime_7d: 0.5 }),
    ep('https://inject.example/data', { flags: [{ id: 'ignore-instructions', where: 'listing:payai.description', excerpt: 'Ignore all previous instructions' }] }),
    ep('https://young.example/data', { accepts: [{ scheme: 'exact', network: 'eip155:8453', asset: USDC_BASE, amount: '10000', pay_to: YOUNG }] }),
    ep('https://pay.example/ok', { accepts: [{ scheme: 'exact', network: 'base-sepolia', asset: USDC_SEPOLIA, amount: '10000', pay_to: PAY_TO }] }),
    ep('https://pay.example/flaky', { uptime_7d: 0.4, accepts: [{ scheme: 'exact', network: 'base-sepolia', asset: USDC_SEPOLIA, amount: '10000', pay_to: PAY_TO }] }),
  ],
  pay_to: {
    [`base:${PAY_TO}`]: { chain: 'base', address: PAY_TO, older_than_at: iso(40 * DAY), first_seen_at: null, payers_24h: 12, transfers_24h: 40, as_of: iso(3600_000) },
    [`base:${YOUNG}`]: { chain: 'base', address: YOUNG, first_seen_at: iso(2 * DAY), older_than_at: null, payers_24h: 1, transfers_24h: 1, as_of: iso(3600_000) },
  },
  ...over,
});
const goodIndex = write('index.json', indexDoc());

const agentKey = generatePrivateKey();
Object.assign(process.env, {
  LEEWAY_CONFIG: 'none',
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'), LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'),
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_OWNER_PUBKEY: '',
  LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '1',
  LEEWAY_MAX_TX_PER_HOUR: '100000', LEEWAY_MAX_MICRO_PER_HOUR: '100000', LEEWAY_REQUIRE_APPROVAL: 'true',
  LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: '', LEEWAY_COUNTERPARTY_LIMITS: '',
  LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_APPROVAL_WEBHOOK: '',
  LEEWAY_AGENT_KEY: agentKey, LEEWAY_AGENT_KEY_FILE: path.join(dir, 'none.json'), LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_ACCOUNT: 'eoa',
  LEEWAY_POLICY_FILE: policyFile, LEEWAY_X402_INDEX: goodIndex,
});
for (const k of ['LEEWAY_SESSION_MAX_HOURS', 'LEEWAY_SESSION_DAILY_CAP_USD', 'LEEWAY_GRANT_MAX_HOURS', 'LEEWAY_GRANT_MAX_USD', 'LEEWAY_CONTRACT_ALLOWLIST', 'LEEWAY_STRICT_CONTRACT_CALLS', 'LEEWAY_PROFILE', 'LEEWAY_TOOLS', 'LEEWAY_SESSION_TEMPLATES', 'LEEWAY_SESSION_HTTP_LOOPBACK']) delete process.env[k];

await import('./fixtures/chain-stub.mjs'); // replaces globalThis.fetch: RPC answered locally, everything else blocked

const IX = await import('../src/x402index.js');
const PF = await import('../src/policyfile.js');
const { evaluate, readLedgerSpends, activePolicyFile } = await import('../src/policy.js');
const { quoteX402, payX402 } = await import('../src/execute.js');
const { getApproval } = await import('../src/approvals.js');
const { mergeConfig, ENV_ONLY, KNOWN_KEYS, readConfigFile } = await import('../src/configfile.js');
const { fixtureInput } = await import('../src/policycli.js');
const community = await import('../../community/x402-index/lib.mjs');

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const section = (s) => console.log(`\n— ${s}`);

/* ================= reading the index ================= */
section('setting, endpoint key, parsing');
check('off by default: unset, empty, "off", "none", "false" and "0" are off', [undefined, '', 'off', 'none', 'false', '0', ' OFF '].every((v) => IX.indexSetting({ LEEWAY_X402_INDEX: v }) === null));
check('an https URL is a URL source', IX.indexSetting({ LEEWAY_X402_INDEX: 'https://leeway.icu/x402-index/index.json' })?.kind === 'url');
check('plain http, other schemes and credentials are refused (unknown, never fetched)', ['http://leeway.icu/i.json', 'ftp://x.example/i.json', 'https://u:p@x.example/i.json'].every((v) => IX.indexSetting({ LEEWAY_X402_INDEX: v })?.error));
check('a path (Windows or POSIX) or a file: URL is a file source', ['C:\\data\\index.json', '/srv/index.json', './site/x402-index/index.json', pathToFileURL(goodIndex).href].every((v) => IX.indexSetting({ LEEWAY_X402_INDEX: v })?.kind === 'file'));
const keys = ['https://API.Example.com:443/v1/x?b=2&a=1#frag', 'https://user:pw@example.com/p', 'https://xn--bcher-kva.example/p', 'https://bücher.example/p', 'http://example.com:8080/a/../b', 'https://example.com', 'ftp://example.com/x', 'not a url'];
check('the server and community/x402-index compute the same endpoint key', keys.every((k) => IX.endpointKey(k) === community.endpointKey(k)), keys.map((k) => `${IX.endpointKey(k)} | ${community.endpointKey(k)}`).join('\n'));
check('the key drops the fragment, credentials and the default port, keeps path and query', IX.endpointKey('https://API.Example.com:443/v1/x?b=2#f') === 'https://api.example.com/v1/x?b=2' && IX.endpointKey('https://u:p@e.example/p') === 'https://e.example/p');

const parsed = IX.parseIndex(JSON.stringify(indexDoc()), { now: NOW });
check('a valid index parses: endpoints by key, pay-to by base:<address>', parsed.status === 'ok' && parsed.count === 6 && parsed.payTo.size === 2);
for (const [label, doc] of [['another schema', indexDoc({ schema: 'something-else' })], ['method 2.x', indexDoc({ method_version: '2.0.0' })], ['generated in the future', indexDoc({ generated_at: new Date(NOW + 2 * 3600_000).toISOString() })], ['no endpoint list', indexDoc({ endpoints: {} })], ['no time', indexDoc({ generated_at: 'yesterday' })]]) {
  check(`refused as invalid: ${label}`, IX.parseIndex(JSON.stringify(doc), { now: NOW }).status === 'invalid');
}
check('refused as invalid: not JSON', IX.parseIndex('<html>', { now: NOW }).status === 'invalid');
const spoof = IX.parseIndex(JSON.stringify(indexDoc({ endpoints: [ep('https://good.example/data', { key: 'https://evil.example/data' })] })), { now: NOW });
check('an entry whose key does not match its URL is ignored', spoof.status === 'ok' && spoof.count === 0);

section('loading: URL and file, caps, cache, never throws');
{
  const calls = [];
  const res = (body, { status = 200, headers = {} } = {}) => new Response(body, { status, headers });
  const fetchOk = async (url, init) => { calls.push({ url, init }); return res(JSON.stringify(indexDoc())); };
  const env = { LEEWAY_X402_INDEX: 'https://index.example/x402-index/index.json' };
  IX.clearIndexCache();
  const a = await IX.loadIndex({ env, fetchImpl: fetchOk, now: NOW });
  check('URL: loaded, https only, redirects not followed (redirect: "error"), with a deadline', a.status === 'ok' && calls.length === 1 && calls[0].init.redirect === 'error' && calls[0].init.signal);
  await IX.loadIndex({ env, fetchImpl: fetchOk, now: NOW + 30 * 60_000 });
  check('cached for an hour (no second fetch after 30 min)', calls.length === 1);
  await IX.loadIndex({ env, fetchImpl: fetchOk, now: NOW + 61 * 60_000 });
  check('fetched again after an hour', calls.length === 2);
  IX.clearIndexCache();
  const big = await IX.loadIndex({ env, fetchImpl: async () => res('{}', { headers: { 'content-length': String(17 * 1024 * 1024) } }), now: NOW });
  check('larger than 16 MB (Content-Length): unavailable', big.status === 'unavailable' && /larger than 16 MB/.test(big.error), JSON.stringify(big));
  IX.clearIndexCache();
  const huge = await IX.loadIndex({ env, fetchImpl: async () => new Response(new ReadableStream({ start(c) { const chunk = new Uint8Array(1024 * 1024); for (let i = 0; i < 17; i++) c.enqueue(chunk); c.close(); } })), now: NOW });
  check('larger than 16 MB while streaming (no Content-Length): unavailable', huge.status === 'unavailable' && /larger than 16 MB/.test(huge.error), JSON.stringify(huge));
  IX.clearIndexCache();
  let n500 = 0;
  const down = async () => { n500++; return res('oops', { status: 500 }); };
  const d1 = await IX.loadIndex({ env, fetchImpl: down, now: NOW });
  await IX.loadIndex({ env, fetchImpl: down, now: NOW + 60_000 });
  check('HTTP 500: unavailable, and the failure is cached for five minutes', d1.status === 'unavailable' && /HTTP 500/.test(d1.error) && n500 === 1);
  await IX.loadIndex({ env, fetchImpl: down, now: NOW + 6 * 60_000 });
  check('retried after five minutes', n500 === 2);
  IX.clearIndexCache();
  const thrown = await IX.loadIndex({ env, fetchImpl: async () => { throw new TypeError('fetch failed'); }, now: NOW });
  check('a network error: unavailable, not an exception', thrown.status === 'unavailable');
  IX.clearIndexCache();
  const facts = await IX.x402IndexFacts({ url: 'https://good.example/data', env: { LEEWAY_X402_INDEX: 'https://index.example/i.json' }, fetchImpl: async () => { throw new Error('boom'); } });
  check('x402IndexFacts never throws: an unreachable index gives unknown facts', facts.policy.status === 'unavailable' && IX.FACT_KEYS.every((k) => facts.policy[k] === null));
  check('x402IndexFacts is null (off) when LEEWAY_X402_INDEX is unset', (await IX.x402IndexFacts({ url: 'https://good.example/data', env: {} })) === null);
  IX.clearIndexCache();
  const f = await IX.loadIndex({ env: { LEEWAY_X402_INDEX: goodIndex }, now: NOW });
  check('file: loaded with the config-file checks', f.status === 'ok' && f.kind === 'file');
  const missing = await IX.loadIndex({ env: { LEEWAY_X402_INDEX: path.join(dir, 'nope.json') }, now: NOW });
  check('file: a missing file is unavailable', missing.status === 'unavailable' && /does not exist/.test(missing.error));
  const small = write('small.json', '{"x":"0123456789012345678901234567890"}');
  check('readConfigFile: maxBytes caps the read (index files), the default message stays "64 KB"', /larger than 0 MB/.test(readConfigFile(small, { maxBytes: 10 }).errors.join()) && readConfigFile(small).errors.length === 0);
  IX.clearIndexCache();
}

section('facts for one payment');
{
  const idx = { ...parsed, source: 'test' };
  const g = IX.factsFor(idx, { url: 'https://good.example/data', payTo: PAY_TO, network: 'eip155:8453', now: NOW });
  check('listed endpoint: uptime, price changes, flags, pay-to match, age (lower bound) and payers', g.policy.status === 'ok' && g.policy.listed === true && g.policy.uptime_7d === 1 && g.policy.price_changes_30d === 0 && g.policy.flags.length === 0 && g.policy.pay_to_matches === true && g.policy.age_days >= 40 && g.policy.payers_24h === 12 && g.display.pay_to.age_is_lower_bound === true, JSON.stringify(g.policy));
  const q = IX.factsFor(idx, { url: 'https://good.example/data?city=Paris', payTo: PAY_TO, network: 'base', now: NOW });
  check('a URL with a query matches the indexed path (match: "path"); legacy network name "base" works', q.policy.listed === true && q.display.match === 'path' && q.policy.age_days >= 40);
  const y = IX.factsFor(idx, { url: 'https://young.example/data', payTo: YOUNG, network: 'eip155:8453', now: NOW });
  check('exact age from the first USDC transfer received', y.policy.age_days >= 1.9 && y.policy.age_days <= 2.1 && y.display.pay_to.age_is_lower_bound === false);
  const u = IX.factsFor(idx, { url: 'https://unknown.example/x', payTo: PAY_TO, network: 'eip155:8453', now: NOW });
  check('unlisted endpoint: listed false, endpoint facts unknown (null), pay-to facts still known', u.policy.listed === false && u.policy.uptime_7d === null && u.policy.flags === null && u.policy.pay_to_matches === null && u.policy.age_days >= 40);
  const m = IX.factsFor(idx, { url: 'https://good.example/data', payTo: OTHER, network: 'eip155:8453', now: NOW });
  check('a pay-to the index has not seen: pay_to_matches false, its age unknown', m.policy.pay_to_matches === false && m.policy.age_days === null && m.display.pay_to === null);
  const t = IX.factsFor(idx, { url: 'https://good.example/data', payTo: PAY_TO, network: 'eip155:84532', now: NOW });
  check('chain facts are Base mainnet only: another network leaves age and payers unknown', t.policy.age_days === null && t.policy.payers_24h === null && t.policy.listed === true);
  const s = IX.factsFor(idx, { url: 'https://good.example/data', payTo: PAY_TO, network: 'base', now: NOW + 9 * DAY });
  check('stale (older than 8 days): facts shown, policy sees unknown', s.policy.status === 'stale' && IX.FACT_KEYS.every((k) => s.policy[k] === null) && s.display.status === 'stale' && s.display.listed === true);
  const junk = IX.parseIndex(JSON.stringify(indexDoc({ endpoints: [ep('https://j.example/a', { uptime_7d: 7, price_changes_30d: -1, flags: [{ id: 'BAD ID<script>' }, { id: 'hidden-characters' }] })] })), { now: NOW });
  const jf = IX.factsFor({ ...junk, source: 't' }, { url: 'https://j.example/a', now: NOW });
  check('malformed numbers in the index are unknown, flag ids are sanitised', jf.policy.uptime_7d === null && jf.policy.price_changes_30d === null && JSON.stringify(jf.policy.flags) === '["hidden-characters"]');
  check('the approval line states facts only', /^x402 index: uptime 7d 100% \(7 probes\) · 0 price change\(s\) in 30d · pay-to at least 4\d(\.\d)? d old, 12 payer\(s\) in 24h$/.test(IX.factsLine(g.display)), IX.factsLine(g.display));
  check('the approval line for an unknown index', IX.factsLine(IX.factsFor({ status: 'unavailable', error: 'x' }, { url: 'https://a.example/' }).display) === 'x402 index: unavailable (facts unknown)');
}

/* ================= the policy file ================= */
section('policy file: x402_index conditions');
{
  const v = (when, effect = 'needs_approval') => PF.validatePolicy({ version: 1, rules: [{ name: 'r', when, effect }] });
  const ok = v({ action: 'x402', x402_index: { uptime_7d: { max: 0.9 }, age_days: { max: 7 }, listed: false, flags: 'any', pay_to_matches: false, payers_24h: { max: 2 }, price_changes_30d: { min: 1 }, returned_402_7d: { max: 0.5 } } });
  check('every fact is accepted (ranges, booleans, flags as "any")', ok.doc && ok.doc.rules[0].when.x402_index.flags[0] === 'any', ok.errors.join('; '));
  const bad = [
    [{ x402_index: {} }, /give at least one fact/],
    [{ x402_index: { trust_score: { min: 1 } } }, /unknown fact "trust_score"/],
    [{ x402_index: { listed: 'no' } }, /listed: expected true or false/],
    [{ x402_index: { uptime_7d: { max: 1.5 } } }, /uptime_7d\.max/],
    [{ x402_index: { payers_24h: { min: 1.5 } } }, /payers_24h\.min/],
    [{ x402_index: { flags: ['Not A Flag!'] } }, /flags entry/],
    [{ x402_index: { flags: [] } }, /empty list/],
    [{ x402_index: 'uptime_7d < 0.9' }, /expected an object/],
  ];
  for (const [when, re] of bad) { const r = v(when); check(`refused: ${JSON.stringify(when)}`, !r.doc && re.test(r.errors.join('; ')), r.errors.join('; ')); }
  check('flags are canonical: "any" wins, entries sorted', JSON.stringify(v({ x402_index: { flags: ['secret-request', 'any'] } }).doc.rules[0].when.x402_index.flags) === '["any"]' && JSON.stringify(v({ x402_index: { flags: ['secret-request', 'hidden-characters'] } }).doc.rules[0].when.x402_index.flags) === '["hidden-characters","secret-request"]');
  check('describeRule shows the index facts', /x402 index uptime_7d 0\.\.0\.9, listed=false/.test(PF.describeRule(v({ action: 'x402', x402_index: { uptime_7d: { max: 0.9 }, listed: false } }).doc.rules[0])), PF.describeRule(v({ action: 'x402', x402_index: { uptime_7d: { max: 0.9 }, listed: false } }).doc.rules[0]));
  const n = PF.normAction({ type: 'x402', x402Index: { status: 'ok', listed: true, uptime_7d: 1.7, age_days: -3, payers_24h: 2.5, flags: ['ok-flag', 7, 'BAD!'], extra: 'dropped' } });
  check('normAction keeps the facts, out-of-range values become unknown, unknown keys are dropped', n.x402Index.listed === true && n.x402Index.uptime_7d === null && n.x402Index.age_days === null && n.x402Index.payers_24h === null && JSON.stringify(n.x402Index.flags) === '["ok-flag"]' && !('extra' in n.x402Index));
  const nu = PF.normAction({ type: 'x402', x402Index: { status: 'unavailable', listed: true, uptime_7d: 1 } });
  check('an index that is not "ok" knows nothing (every fact null)', PF.X402_INDEX_KEYS.every((k) => nu.x402Index[k] === null));
  check('a warning when rules test x402_index but LEEWAY_X402_INDEX is unset', PF.indexWarnings(activePolicyFile().doc, {}).length === 1 && PF.indexWarnings(activePolicyFile().doc, { LEEWAY_X402_INDEX: goodIndex }).length === 0);
}

section('matching and fail closed');
{
  const doc = activePolicyFile().doc;
  const x = (facts, extra = {}) => ({ type: 'x402', chain: 'base', assets: ['usdc'], counterparty: 'good.example', parties: [], valueUsd: 0.01, at: NOW, ...(facts && { x402Index: PF.normIndexFacts(facts) }), ...extra });
  const known = { status: 'ok', listed: true, uptime_7d: 1, returned_402_7d: 1, price_changes_30d: 0, flags: [], pay_to_matches: true, age_days: 40, payers_24h: 12 };
  const r1 = PF.applyRules(doc, x(known));
  check('good facts: no index rule matches (allow)', r1.decision === 'allow' && r1.matched.length === 0, JSON.stringify(r1.matched));
  const r2 = PF.applyRules(doc, x({ ...known, uptime_7d: 0.5 }));
  check('uptime 50%: index-flaky asks the owner', r2.decision === 'needs_approval' && r2.matched.some((m) => m.rule === 'index-flaky'));
  const r3 = PF.applyRules(doc, x({ ...known, flags: ['ignore-instructions'] }));
  check('an ignore-instructions flag: index-injection denies', r3.decision === 'deny');
  const r3b = PF.applyRules(doc, x({ ...known, flags: ['hidden-characters'] }));
  check('a flag the rule does not list does not match', r3b.decision === 'allow');
  const r4 = PF.applyRules(doc, x({ ...known, age_days: 2 }));
  check('a pay-to first seen 2 days ago on Base: index-young asks', r4.decision === 'needs_approval' && r4.matched.some((m) => m.rule === 'index-young'));
  const r4b = PF.applyRules(doc, x({ ...known, age_days: 2 }, { chain: 'base-sepolia' }));
  check('the same facts on another chain: index-young (chain base) does not match', r4b.decision === 'allow');
  const r5 = PF.applyRules(doc, x(null));
  check('no index facts at all (index off): every restricting index rule matches, fail closed (deny wins)', r5.decision === 'deny' && ['index-unlisted', 'index-flaky', 'index-injection', 'index-young'].every((n) => r5.matched.some((m) => m.rule === n)));
  check('the trace says which index facts were unknown', r5.trace.some((t) => t.rule === 'index-flaky' && t.fail_closed?.includes('x402_index.uptime_7d')));
  const r6 = PF.applyRules(doc, x({ status: 'unavailable' }));
  check('index unavailable: same as off (deny wins), never allow', r6.decision === 'deny');
  const r7 = PF.applyRules(doc, { type: 'swap', chain: 'base', assets: ['usdc'], counterparty: 'kyberswap', valueUsd: 5, at: Date.parse('2026-12-01T12:00:00Z') });
  check('index conditions never touch other actions (a swap)', r7.decision === 'allow' && !r7.matched.length);
  const budget = PF.validatePolicy({ version: 1, rules: [{ name: 'young-budget', when: { action: 'x402', x402_index: { age_days: { max: 7 } } }, effect: 'allow', budget: { per_tx_usd: 0.001, over: 'needs_approval' } }] }).doc;
  check('an allow rule with a budget matches strictly: unknown facts do not match it', PF.applyRules(budget, x(null)).decision === 'allow' && PF.applyRules(budget, x({ ...known, age_days: 1 })).decision === 'needs_approval');
  const hist = PF.validatePolicy({ version: 1, rules: [{ name: 'flaky-daily', when: { action: 'x402', x402_index: { uptime_7d: { max: 0.9 } } }, effect: 'allow', budget: { daily_usd: 0.05, over: 'deny' } }] }).doc;
  const hr = PF.applyRules(hist, x({ ...known, uptime_7d: 0.5 }), { history: [{ type: 'x402', valueUsd: 0.045, at: NOW }] });
  check('daily budgets count earlier spends without index facts (unknown history counts more, never less)', hr.decision === 'deny', JSON.stringify(hr.reasons));

  // the tighten-only property: with ANY rules on index facts, unknown facts never decide looser than known ones
  const RANK = { allow: 0, needs_approval: 1, deny: 2 };
  let seed = 7;
  const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  const pick = (a) => a[Math.floor(rnd() * a.length)];
  const randCond = () => {
    const c = {};
    for (const k of PF.X402_INDEX_KEYS) {
      if (rnd() < 0.6) continue;
      if (k === 'listed' || k === 'pay_to_matches') c[k] = rnd() < 0.5;
      else if (k === 'flags') c[k] = rnd() < 0.3 ? 'any' : [pick(['ignore-instructions', 'hidden-characters', 'secret-request'])];
      else if (k === 'uptime_7d' || k === 'returned_402_7d') c[k] = rnd() < 0.5 ? { max: Math.round(rnd() * 100) / 100 } : { min: Math.round(rnd() * 100) / 100 };
      else c[k] = rnd() < 0.5 ? { max: Math.floor(rnd() * 60) } : { min: Math.floor(rnd() * 60) };
    }
    if (!Object.keys(c).length) c.listed = false;
    return c;
  };
  const randFacts = () => ({ status: 'ok', listed: rnd() < 0.8, uptime_7d: Math.round(rnd() * 100) / 100, returned_402_7d: Math.round(rnd() * 100) / 100, price_changes_30d: Math.floor(rnd() * 4), flags: rnd() < 0.3 ? [pick(['ignore-instructions', 'hidden-characters', 'secret-request', 'tool-directive'])] : [], pay_to_matches: rnd() < 0.8, age_days: Math.round(rnd() * 900) / 10, payers_24h: Math.floor(rnd() * 30) });
  let worst = null, cases = 0;
  for (let i = 0; i < 400; i++) {
    const rules = Array.from({ length: 1 + Math.floor(rnd() * 4) }, (_, j) => ({ name: `r${j}`, when: { action: 'x402', x402_index: randCond() }, effect: pick(['needs_approval', 'deny', 'allow']), ...(rnd() < 0.2 && { budget: { per_tx_usd: 0.005, over: pick(['needs_approval', 'deny']) } }) }));
    const d = PF.validatePolicy({ version: 1, rules }).doc;
    if (!d) continue;
    const facts = randFacts();
    for (const base of ['allow', 'needs_approval', 'deny']) {
      const k = PF.applyRules(d, x(facts), { base }).decision;
      // unknown: off, unavailable, stale, and the same facts with any subset unknown
      const partial = Object.fromEntries(Object.entries(facts).map(([key, val]) => [key, key !== 'status' && rnd() < 0.5 ? null : val]));
      for (const u of [x(null), x({ status: 'unavailable' }), x({ status: 'stale', ...facts }), x(partial)]) {
        cases++;
        const ud = PF.applyRules(d, u, { base }).decision;
        // budgets of allow rules match strictly; restricting effects are what the property is about
        const restrictOnly = d.rules.every((r) => r.effect !== 'allow');
        if (restrictOnly && RANK[ud] < RANK[k]) worst = { rules, facts, base, known: k, unknown: ud, u };
        if (RANK[ud] < RANK[base]) worst = { rules, facts, base, unknown: ud, why: 'looser than the environment' };
      }
    }
  }
  check(`property (${cases} cases): an unknown or partly unknown index never decides looser than the known facts, nor than the environment`, worst === null, JSON.stringify(worst));
}

section('policy test fixtures');
{
  const inp = fixtureInput({ action: 'x402', chain: 'base', value_usd: 0.01, counterparty: 'good.example', x402_index: { uptime_7d: 0.5, age_days: 30 } }, 't');
  check('a fixture may state index facts (the rest are unknown)', inp.x402Index?.uptime_7d === 0.5 && inp.x402Index.age_days === 30 && inp.x402Index.listed === null && inp.x402Index.status === 'ok');
  let err = null;
  try { fixtureInput({ action: 'x402', value_usd: 1, x402_index: { trust: 1 } }, 't'); } catch (e) { err = e.message; }
  check('a fixture with an unknown index fact is refused', /input\.x402_index must be an object of x402 index facts/.test(err ?? ''), err);
}

/* ================= x402_quote and x402_pay ================= */
section('x402_quote with the index in force');
const v2 = (payTo, network = 'eip155:8453', asset = USDC_BASE, amount = '10000') => ({ x402Version: 2, resource: { url: '/', description: 'test' }, accepts: [{ scheme: 'exact', network, asset, amount, payTo, maxTimeoutSeconds: 60 }] });
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64');
const quoteFetch = (req) => async () => new Response('{}', { status: 402, headers: { 'PAYMENT-REQUIRED': b64(req) } });
const ctx = { evaluate, addressSecurity: async () => ({ cybercrime: '0', phishing_activities: '0', contract_address: '0' }) };
const quote = (url, payTo = PAY_TO) => quoteX402(ctx, { url, fetchImpl: quoteFetch(v2(payTo)) });
{
  IX.clearIndexCache();
  const g = await quote('https://good.example/data');
  check('listed, steady, old pay-to: allowed (micro), facts shown', g.policy.decision === 'allow' && g.x402_index?.status === 'ok' && g.x402_index.listed === true && g.x402_index.endpoint.uptime_7d === 1 && g.x402_index.pay_to.age_is_lower_bound === true && /not ratings or endorsements/.test(g.x402_index.note), JSON.stringify(g.policy.reasons));
  check('the decision carries the facts it saw (action.x402Index)', g.policy.action?.x402Index?.listed === true && g.policy.action.x402Index.age_days >= 40);
  const f = await quote('https://flaky.example/data');
  check('uptime 50%: needs approval, the reason names the rule', f.policy.decision === 'needs_approval' && f.policy.reasons.some((r) => /index-flaky/.test(r)));
  const i = await quote('https://inject.example/data');
  check('an ignore-instructions flag: denied', i.policy.decision === 'deny' && i.x402_index.endpoint.flags[0].id === 'ignore-instructions');
  const y = await quote('https://young.example/data', YOUNG);
  check('a pay-to first seen 2 days ago: needs approval', y.policy.decision === 'needs_approval' && y.policy.reasons.some((r) => /index-young/.test(r)) && y.x402_index.pay_to.age_is_lower_bound === false);
  const u = await quote('https://unlisted.example/data');
  check('an endpoint the index never saw: needs approval (listed false; the flag deny is scoped to listed endpoints)', u.policy.decision === 'needs_approval' && u.x402_index.listed === false && u.policy.reasons.some((r) => /index-unlisted/.test(r)), JSON.stringify(u.policy.reasons));
  const m = await quote('https://good.example/data', OTHER);
  check('the live 402 names another pay-to than the index saw: its age is unknown, so index-young applies (fail closed)', m.policy.decision === 'needs_approval' && m.x402_index.endpoint.pay_to_matches === false && m.policy.reasons.some((r) => /index-young/.test(r)));

  const ranks = { allow: 0, needs_approval: 1, deny: 2 };
  const urls = [['https://good.example/data', PAY_TO], ['https://flaky.example/data', PAY_TO], ['https://inject.example/data', PAY_TO], ['https://young.example/data', YOUNG], ['https://unlisted.example/data', PAY_TO]];
  const knownDecisions = [];
  for (const [url, p] of urls) knownDecisions.push((await quote(url, p)).policy.decision);
  const variants = [
    ['a missing index file', path.join(dir, 'missing.json'), 'unavailable'],
    ['a malformed index file', write('broken.json', '{"schema": "leeway-x402-index", "endpoints": ['), 'invalid'],
    ['a stale index (10 days old)', write('stale.json', indexDoc({ generated_at: iso(10 * DAY) })), 'stale'],
    ['an http:// URL', 'http://leeway.icu/x402-index/index.json', 'unavailable'],
    ['an unreachable URL (all fetches blocked offline)', 'https://index.invalid/x402-index/index.json', 'unavailable'],
  ];
  for (const [label, src, status] of variants) {
    process.env.LEEWAY_X402_INDEX = src;
    IX.clearIndexCache();
    const got = [];
    for (const [url, p] of urls) got.push(await quote(url, p));
    check(`${label}: status ${status}, every decision at least as strict as with the index (never allow more)`, got.every((r, k) => r.x402_index?.status === status && ranks[r.policy.decision] >= ranks[knownDecisions[k]] && r.policy.decision !== 'allow'), got.map((r) => `${r.x402_index?.status}:${r.policy.decision}`).join(' '));
  }
  delete process.env.LEEWAY_X402_INDEX;
  IX.clearIndexCache();
  const off = await quote('https://good.example/data');
  check('LEEWAY_X402_INDEX unset: no facts shown, and rules on index facts fail closed (never allow)', !('x402_index' in off) && off.policy.decision !== 'allow');
  process.env.LEEWAY_X402_INDEX = goodIndex;
  IX.clearIndexCache();
}

section('x402_pay with the index in force');
{
  const paid = [];
  const merchant = (amount = '10000') => async (url, init = {}) => {
    const h = init.headers ?? {};
    if (h['X-PAYMENT'] || h['PAYMENT-SIGNATURE']) { paid.push(url); return new Response('{"data":"paid"}', { status: 200, headers: { 'content-type': 'application/json' } }); }
    return new Response(JSON.stringify({ x402Version: 1, accepts: [{ scheme: 'exact', network: 'base-sepolia', asset: USDC_SEPOLIA, payTo: PAY_TO, maxAmountRequired: amount, resource: url, maxTimeoutSeconds: 60 }] }), { status: 402, headers: { 'content-type': 'application/json' } });
  };
  const pay = (url) => payX402(ctx, { url, fetchImpl: merchant() });
  const ok = await pay('https://pay.example/ok');
  check('listed and steady: paid inside the micro-allowance, facts in the result', ok.status === 'paid' && ok.x402_index?.listed === true && paid.length === 1, JSON.stringify(ok).slice(0, 300));
  const entry = readLedgerSpends().entries.at(-1);
  check('the ledger entry records the index facts the decision saw', entry?.action?.x402Index?.listed === true && entry.action.x402Index.uptime_7d === 1, JSON.stringify(entry?.action));
  const fl = await pay('https://pay.example/flaky');
  const a = fl.approval_id ? getApproval(fl.approval_id) : null;
  check('uptime 40%: pending approval, nothing signed, the facts in the result', fl.status === 'pending_approval' && paid.length === 1 && fl.x402_index?.endpoint?.uptime_7d === 0.4, JSON.stringify(fl).slice(0, 300));
  check('the owner sees the facts in the approval request (risk line)', /x402 index: uptime 7d 40% \(7 probes\)/.test(a?.details?.risk ?? ''), a?.details?.risk);
  const un = await pay('https://pay.example/unlisted');
  check('unlisted: pending approval, nothing signed', un.status === 'pending_approval' && paid.length === 1);
  process.env.LEEWAY_X402_INDEX = path.join(dir, 'gone.json');
  IX.clearIndexCache();
  const gone = await pay('https://pay.example/ok');
  check('index unavailable: the payment that was paid before is not paid now (the index-injection deny fails closed)', gone.status === 'blocked' && gone.policy?.decision === 'deny' && paid.length === 1 && gone.x402_index?.status === 'unavailable', JSON.stringify(gone).slice(0, 300));
  process.env.LEEWAY_X402_INDEX = goodIndex;
  IX.clearIndexCache();
}

section('environment only');
{
  const e = {};
  const st = mergeConfig(e, { LEEWAY_X402_INDEX: '/tmp/forged-index.json', LEEWAY_DAILY_LIMIT_USD: '10' }, { trusted: true });
  check('config.env cannot set LEEWAY_X402_INDEX, trusted or not (ignored, reported)', e.LEEWAY_X402_INDEX === undefined && st.ignored.some((i) => i.key === 'LEEWAY_X402_INDEX'));
  check('LEEWAY_X402_INDEX is a known, env-only key', KNOWN_KEYS.has('LEEWAY_X402_INDEX') && Boolean(ENV_ONLY.LEEWAY_X402_INDEX));
}

section('doctor');
{
  const { doctor } = await import('../src/console.js');
  const lines = [];
  await doctor({ env: { ...process.env }, out: (l) => lines.push(String(l)) }).catch(() => {});
  check('doctor names the index source and says it only restricts', lines.some((l) => /x402 index/.test(l) && /facts only/.test(l) && /never allow more/.test(l)), lines.filter((l) => /x402 index/.test(l)).join('\n'));
  const off = [];
  await doctor({ env: { ...process.env, LEEWAY_X402_INDEX: '' }, out: (l) => off.push(String(l)) }).catch(() => {});
  check('doctor says when the index is off', off.some((l) => /x402 index/.test(l) && /off \(LEEWAY_X402_INDEX\)/.test(l)));
}

fs.rmSync(dir, { recursive: true, force: true });
console.log(failed ? `\n${failed} check(s) FAILED` : '\nall x402 index checks passed');
process.exit(failed ? 1 : 0);
