// x402 Trust Index method 2.4.0 (1.13): pay_to_changed_days per (scheme, asset). With an index of method 2.4.0 or later,
// the unchanged-days count of a live option restarts, exact, at the first observation of that option itself (its scheme,
// network and asset, to that pay-to) on the origin when that is later than the origin's last pay-to set change and first
// observation: an `upto` option, or an option for another asset, newly offered to an address the index has known for
// months is recent. A pay_to_seen entry with `first_seen_carried: true` (its first observation came from an index built
// before 2.4.0) and an index older than 2.4.0 count as before. The builder (community/x402-index/build.mjs) dates new
// options and marks carried ones.
//   D1 the server reader on hand-built indexes: the restart, exactness, the origin-wide earliest offer, carried entries,
//      a later address change, unknown times (fail closed), and the 2.3.0 / 2.2.0 fallbacks
//   D2 the builder: a newly offered option is dated by its probe; entries from a 2.3.0 or 2.2.0 index are carried; a
//      2.4.0 index keeps its flags; merging keeps the flag of the earliest observation; a previous option missing from
//      pay_to_seen is recorded carried
//   D3 end to end: a deny rule on pay_to_changed_days { max: 14 } denies a USDC option newly offered to an address known
//      for other options, and the same index as 2.3.0 pays it (the older fallback)
// Offline: in-process merchants, test/fixtures/chain-stub.mjs for the token reads. Run isolated.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generatePrivateKey } from 'viem/accounts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-option-days-'));
const write = (name, data) => { const f = path.join(dir, name); fs.writeFileSync(f, typeof data === 'string' ? data : JSON.stringify(data, null, 2)); return f; };
const DAY = 86_400_000;
const NOW = Date.now();
const iso = (msAgo) => new Date(NOW - msAgo).toISOString();
const USDC_SEPOLIA = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const TOKEN = '0x82B9519671C05e39f12b67197a6A4F14eAD3116D'; // a token Leeway does not pay
const X = '0x4444444444444444444444444444444444444444';
const Y = '0x5555555555555555555555555555555555555555';
const NET = 'eip155:84532';
const policyFile = write('leeway.policy.json', { version: 1, rules: [{ name: 'deny-recent-pay-to-change', when: { action: 'x402', counterparty: ['newopt.example', 'newopt2.example'], x402_index: { pay_to_changed_days: { max: 14 } } }, effect: 'deny' }] });
Object.assign(process.env, {
  LEEWAY_CONFIG: 'none',
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'), LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'),
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_OWNER_PUBKEY: '',
  LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '1',
  LEEWAY_MAX_TX_PER_HOUR: '100000', LEEWAY_MAX_MICRO_PER_HOUR: '100000', LEEWAY_REQUIRE_APPROVAL: 'true',
  LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: '', LEEWAY_COUNTERPARTY_LIMITS: '',
  LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_APPROVAL_WEBHOOK: '',
  LEEWAY_AGENT_KEY: generatePrivateKey(), LEEWAY_AGENT_KEY_FILE: path.join(dir, 'none.json'), LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_ACCOUNT: 'eoa',
  LEEWAY_POLICY_FILE: policyFile, LEEWAY_X402_INDEX_PUBKEY: '', LEEWAY_X402_INDEX: '',
  LEEWAY_AGENTS: '', LEEWAY_AGENTS_FILE: '', LEEWAY_AGENT_ID: '', LEEWAY_SANCTIONS: 'off',
});
for (const k of Object.keys(process.env)) if (k.startsWith('LEEWAY_RADAR') || k.startsWith('LEEWAY_SESSION_') || k.startsWith('LEEWAY_GRANT_MAX') || k.startsWith('LEEWAY_PROFILE') || k === 'LEEWAY_TOOLS' || k === 'LEEWAY_UNATTENDED' || k === 'LEEWAY_CONTRACT_ALLOWLIST' || k === 'LEEWAY_STRICT_CONTRACT_CALLS') delete process.env[k];
await import('./fixtures/chain-stub.mjs'); // RPC answered locally, everything else blocked
const IX = await import('../src/x402index.js');
const { evaluate } = await import('../src/policy.js');
const { payX402 } = await import('../src/execute.js');
const B = await import('../../community/x402-index/build.mjs');
const LIB = await import('../../community/x402-index/lib.mjs');
const ctx = { evaluate, addressSecurity: async () => ({ cybercrime: '0', phishing_activities: '0', contract_address: '0' }) };

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (cond) passed++; else failed++; };
const section = (s) => console.log(`\n— ${s}`);

const EP = 'https://newopt.example/data';
const EP2 = 'https://newopt.example/other';
const EP3 = 'https://newopt2.example/data'; // another host: the 2.3.0 run does not meet the pay-to pinned on newopt.example
const seen = (scheme, asset, payTo, firstAgo, extra = {}) => ({ scheme, network: NET, asset: asset.toLowerCase(), pay_to: payTo.toLowerCase(), first_seen_at: typeof firstAgo === 'string' ? firstAgo : iso(firstAgo), last_seen_at: iso(3600_000), ...extra });
const option = (scheme, asset, payTo) => ({ scheme, network: NET, asset, amount: '10000', pay_to: payTo });
const entry = ({ url = EP, accepts, payToSeen, firstAgo = 100 * DAY, changedAt = null } = {}) => ({
  url, key: url, sources: ['maintainer'], listed_now: true,
  last_probe: { at: iso(3600_000), reachable: true, http_status: 402, returned_402: true, readable_402: true, ms: 100, x402_version: 1, error: null },
  accepts, accepts_at: iso(3600_000), flags: [], uptime_7d: 1, returned_402_7d: 1, probes_7d: 7, price_changes_30d: 0, pay_to_changes_30d: 0,
  first_seen_at: iso(firstAgo), last_seen_at: iso(3600_000),
  prices: [{ scheme: 'exact', network: NET, asset: USDC_SEPOLIA.toLowerCase(), min: '10000', max: '10000', first_seen_at: iso(firstAgo), last_seen_at: iso(3600_000) }],
  pay_to_seen: payToSeen, pay_to_last_changed_at: changedAt,
});
const doc = (endpoints, method = '2.4.0') => ({ schema: 'leeway-x402-index', method_version: method, generated_at: iso(1800_000), disclaimer: 'test', endpoints, pay_to: {} });
const parsed = (d) => ({ ...IX.parseIndex(JSON.stringify(d), { now: NOW }), source: 't' });
const facts = (d, { payTo = X, asset = USDC_SEPOLIA, scheme = 'exact', url = EP } = {}) => IX.factsFor(parsed(d), { url, payTo, network: 'base-sepolia', amount: '10000', asset, scheme, now: NOW });
const days = (f) => [f.policy.pay_to_changed_days, f.policy.pay_to_changed_days_exact === true];
const near = (v, want) => typeof v === 'number' && Math.abs(v - want) <= 0.15;

// X has been offered under exact for TOKEN for 100 days; exact USDC to X and upto USDC to X were first offered 2 days ago
const known = (url = EP) => entry({ url,
  accepts: [option('exact', TOKEN, X), option('exact', USDC_SEPOLIA, X), option('upto', USDC_SEPOLIA, X), option('exact', USDC_SEPOLIA, Y)],
  payToSeen: [seen('exact', TOKEN, X, 100 * DAY), seen('exact', USDC_SEPOLIA, X, 2 * DAY), seen('upto', USDC_SEPOLIA, X, 2 * DAY), seen('exact', USDC_SEPOLIA, Y, 100 * DAY)],
});

section('D1: the server reader');
{
  check('optionDatedMethod: 2.4.0 and later only; the builder keeps the same rule', ['2.4.0', '2.4.1', '2.10.0'].every((v) => IX.optionDatedMethod(v) && B.optionDatedMethod(v)) && ['2.3.0', '2.2.0', '2.1.0', '2.x', null, '3.0.0'].every((v) => !IX.optionDatedMethod(v) && !B.optionDatedMethod(v)) && IX.OPTION_DATED_METHOD === LIB.METHOD_VERSION);
  check('a 2.4.0 index parses option-dated (and typed)', parsed(doc([known()])).optionDated === true && parsed(doc([known()])).typed === true && parsed(doc([known()], '2.3.0')).optionDated === false);
  const tok = facts(doc([known()]), { asset: TOKEN });
  check('the option offered for 100 days (exact TOKEN to X): 100 d, a lower bound, as before', near(tok.policy.pay_to_changed_days, 100) && tok.policy.pay_to_changed_days_exact !== true, JSON.stringify(days(tok)));
  const usdc = facts(doc([known()]));
  check('exact USDC to X, first offered 2 days ago to an address known for 100: 2 d, exact (the count restarts)', near(usdc.policy.pay_to_changed_days, 2) && usdc.policy.pay_to_changed_days_exact === true, JSON.stringify(days(usdc)));
  check('... and the host view names when the option was first offered', usdc.display.host?.pay_to_option_first_offered_at === iso(2 * DAY) && usdc.display.host.pay_to_changed_days_is_lower_bound === false, JSON.stringify(usdc.display.host));
  const upto = facts(doc([known()]), { scheme: 'upto' });
  check('upto USDC to X, first offered 2 days ago: 2 d, exact (per scheme)', near(upto.policy.pay_to_changed_days, 2) && upto.policy.pay_to_changed_days_exact === true, JSON.stringify(days(upto)));
  const y = facts(doc([known()]), { payTo: Y });
  check('exact USDC to Y (offered 100 days): 100 d lower bound; another option of the origin does not restart it', near(y.policy.pay_to_changed_days, 100) && y.policy.pay_to_changed_days_exact !== true && !y.display.host.pay_to_option_first_offered_at, JSON.stringify(days(y)));
  // the same option offered on another endpoint of the origin for 50 days: the origin's earliest offer counts
  const other = entry({ url: EP2, accepts: [option('exact', USDC_SEPOLIA, X)], payToSeen: [seen('exact', USDC_SEPOLIA, X, 50 * DAY)] });
  const wide = facts(doc([known(), other]));
  check('the same option offered on another endpoint of the origin 50 days ago: the origin\'s earliest offer, 50 d exact', near(wide.policy.pay_to_changed_days, 50) && wide.policy.pay_to_changed_days_exact === true, JSON.stringify(days(wide)));
  // carried: the first observation came from an index before 2.4.0
  const carried = known(); carried.pay_to_seen[1] = seen('exact', USDC_SEPOLIA, X, 2 * DAY, { first_seen_carried: true });
  const c = facts(doc([carried]));
  check('an entry carried from an older index counts as before 2.4.0: 100 d lower bound', near(c.policy.pay_to_changed_days, 100) && c.policy.pay_to_changed_days_exact !== true, JSON.stringify(days(c)));
  const carriedOther = entry({ url: EP2, accepts: [option('exact', USDC_SEPOLIA, X)], payToSeen: [seen('exact', USDC_SEPOLIA, X, 50 * DAY, { first_seen_carried: true })] });
  const cw = facts(doc([known(), carriedOther]));
  check('the origin\'s earliest offer carried (another endpoint, 50 days): as before, 100 d lower bound', near(cw.policy.pay_to_changed_days, 100) && cw.policy.pay_to_changed_days_exact !== true, JSON.stringify(days(cw)));
  const flagged = known(); flagged.pay_to_seen[1] = seen('exact', USDC_SEPOLIA, X, 2 * DAY, { first_seen_carried: 'yes' });
  check('only first_seen_carried: true counts as carried', near(facts(doc([flagged])).policy.pay_to_changed_days, 2));
  // a later change of the origin's pay-to set wins when it is later than the option's first offer
  const changed = known(); changed.pay_to_last_changed_at = iso(DAY);
  const ch = facts(doc([changed]));
  check('an address change 1 day ago, the option offered 2 days ago: 1 d exact (the later start)', near(ch.policy.pay_to_changed_days, 1) && ch.policy.pay_to_changed_days_exact === true, JSON.stringify(days(ch)));
  const early = known(); early.pay_to_last_changed_at = iso(10 * DAY); early.pay_to_seen[1] = seen('exact', USDC_SEPOLIA, X, 30 * DAY);
  const ea = facts(doc([early]));
  check('an address change 10 days ago, the option offered 30 days ago: 10 d exact (the address change, as before)', near(ea.policy.pay_to_changed_days, 10) && ea.policy.pay_to_changed_days_exact === true && !ea.display.host.pay_to_option_first_offered_at, JSON.stringify(days(ea)));
  // fail closed: an option entry with no valid time that is not carried
  const bad = known(); bad.pay_to_seen[1] = seen('exact', USDC_SEPOLIA, X, 'not a time');
  check('an option entry without a valid first observation (not carried): unknown (fail closed)', facts(doc([bad])).policy.pay_to_changed_days === null);
  const future = known(); future.pay_to_seen[1] = seen('exact', USDC_SEPOLIA, X, -3 * DAY);
  check('an option entry first observed in the future: unknown (fail closed)', facts(doc([future])).policy.pay_to_changed_days === null);
  const badCarried = known(); badCarried.pay_to_seen[1] = seen('exact', USDC_SEPOLIA, X, 'not a time', { first_seen_carried: true });
  check('... the same entry carried: counted as before (100 d lower bound)', near(facts(doc([badCarried])).policy.pay_to_changed_days, 100));
  // a live option never observed is a change now, as in 2.3.0
  const never = facts(doc([known()]), { payTo: '0x6666666666666666666666666666666666666666' });
  check('a live pay-to never observed: 0 d exact, as before', never.policy.pay_to_changed_days === 0 && never.policy.pay_to_changed_days_exact === true);
  // without a live option (policy_explain) the restart does not apply
  const none = IX.factsFor(parsed(doc([known()])), { url: EP, now: NOW });
  check('no live option given: the origin\'s count as before (100 d lower bound)', near(none.policy.pay_to_changed_days, 100) && none.policy.pay_to_changed_days_exact !== true, JSON.stringify(none.policy.pay_to_changed_days));
  // the older fallbacks
  const v23 = facts(doc([known()], '2.3.0'));
  check('the same index as 2.3.0: no restart, 100 d lower bound (the 1.12 behaviour)', near(v23.policy.pay_to_changed_days, 100) && v23.policy.pay_to_changed_days_exact !== true && !v23.display.host.pay_to_option_first_offered_at, JSON.stringify(days(v23)));
  const old = entry({ accepts: known().accepts, payToSeen: [X, Y].map((a) => ({ network: NET, pay_to: a.toLowerCase(), first_seen_at: iso(100 * DAY), last_seen_at: iso(3600_000) })) });
  const v22 = facts(doc([old], '2.2.0'));
  check('a 2.2.0 index (untyped entries): as before, 100 d lower bound', near(v22.policy.pay_to_changed_days, 100) && v22.policy.pay_to_changed_days_exact !== true, JSON.stringify(days(v22)));
  // the policy reads it: a deny rule with { max: 14 }
  const { normIndexFacts } = await import('../src/policy-core.js');
  const n = normIndexFacts(usdc.policy);
  check('the policy facts carry the exact flag, so a { max: 14 } rule can decide', n.pay_to_changed_days != null && n.pay_to_changed_days_exact === true);
}

section('D2: the builder');
{
  const K = EP;
  const crawl = { generated_at: iso(10 * DAY), endpoints: [{ key: K, sources: ['maintainer'] }], sources: [] };
  const probe = (at, accepts) => ({ finished_at: at, results: [{ key: K, url: K, at, reachable: true, up: true, http_status: 402, returned_402: true, readable_402: true, ms: 100, accepts, flags: [] }] });
  const ex = { hosts: [], urls: [] };
  const t1 = iso(10 * DAY), t2 = iso(4 * DAY), t3 = iso(2 * DAY);
  const tokOnly = [option('exact', TOKEN, X)];
  const both = [...tokOnly, option('exact', USDC_SEPOLIA, X)];
  const d1 = B.build({ crawlDoc: crawl, probeDoc: probe(t1, tokOnly), now: new Date(Date.parse(t1)), exclude: ex });
  const d2 = B.build({ crawlDoc: crawl, probeDoc: probe(t2, both), prevIndex: d1, now: new Date(Date.parse(t2)), exclude: ex });
  const d3 = B.build({ crawlDoc: crawl, probeDoc: probe(t3, both), prevIndex: d2, now: new Date(Date.parse(t3)), exclude: ex });
  const at = (d, asset) => d.endpoints[0].pay_to_seen.find((e) => e.asset === asset.toLowerCase() && e.pay_to === X.toLowerCase());
  check('method 2.4.0', d1.method_version === '2.4.0' && LIB.METHOD_VERSION === '2.4.0');
  check('a new endpoint: its options are dated by the first probe, not carried', at(d1, TOKEN)?.first_seen_at === t1 && !('first_seen_carried' in at(d1, TOKEN)), JSON.stringify(d1.endpoints[0].pay_to_seen));
  check('an option first offered at a later probe is dated by that probe, not carried; the address set did not change', at(d2, USDC_SEPOLIA)?.first_seen_at === t2 && !('first_seen_carried' in at(d2, USDC_SEPOLIA)) && d2.endpoints[0].pay_to_last_changed_at === null, JSON.stringify(d2.endpoints[0]).slice(0, 500));
  check('a 2.4.0 previous index keeps its dates and flags', at(d3, USDC_SEPOLIA)?.first_seen_at === t2 && at(d3, TOKEN)?.first_seen_at === t1 && d3.endpoints[0].pay_to_seen.every((e) => !('first_seen_carried' in e)));
  const f = (d, o = {}) => IX.factsFor({ ...IX.parseIndex(JSON.stringify(d), { now: Date.parse(t3) }), source: 't' }, { url: K, payTo: X, network: 'base-sepolia', amount: '10000', asset: USDC_SEPOLIA, scheme: 'exact', now: Date.parse(t3), ...o }).policy;
  check('read back: USDC to X counts from its first offer (2 d exact), the token from the first observation (8 d lower bound)', near(f(d3).pay_to_changed_days, 2) && f(d3).pay_to_changed_days_exact === true && near(f(d3, { asset: TOKEN }).pay_to_changed_days, 8) && f(d3, { asset: TOKEN }).pay_to_changed_days_exact !== true, JSON.stringify([f(d3), f(d3, { asset: TOKEN })]));
  // a previous index of method 2.3.0: its entries are typed but not dated per option: carried
  const p23 = JSON.parse(JSON.stringify(d2)); p23.method_version = '2.3.0';
  for (const e of p23.endpoints[0].pay_to_seen) delete e.first_seen_carried;
  const e23 = B.build({ crawlDoc: crawl, probeDoc: probe(t3, [...both, option('upto', USDC_SEPOLIA, X)]), prevIndex: p23, now: new Date(Date.parse(t3)), exclude: ex });
  const upto = e23.endpoints[0].pay_to_seen.find((e) => e.scheme === 'upto');
  check('from a 2.3.0 index: every carried entry is first_seen_carried, keeping its first observation', e23.method_version === '2.4.0' && at(e23, USDC_SEPOLIA)?.first_seen_carried === true && at(e23, USDC_SEPOLIA).first_seen_at === t2 && at(e23, TOKEN)?.first_seen_carried === true, JSON.stringify(e23.endpoints[0].pay_to_seen));
  check('... and an option first offered at the new probe is dated by it, not carried', upto?.first_seen_at === t3 && !('first_seen_carried' in upto), JSON.stringify(upto));
  check('read back: the carried USDC option counts as before (8 d lower bound), the new upto option is 0 d exact', near(f(e23).pay_to_changed_days, 8) && f(e23).pay_to_changed_days_exact !== true && f(e23, { scheme: 'upto' }).pay_to_changed_days === 0 && f(e23, { scheme: 'upto' }).pay_to_changed_days_exact === true, JSON.stringify([f(e23), f(e23, { scheme: 'upto' })]));
  const e24 = B.build({ crawlDoc: crawl, probeDoc: probe(iso(DAY), [...both, option('upto', USDC_SEPOLIA, X)]), prevIndex: e23, now: new Date(Date.parse(iso(DAY))), exclude: ex });
  check('the next 2.4.0 build keeps the carried flags and the new date', e24.endpoints[0].pay_to_seen.filter((e) => e.first_seen_carried === true).length === 2 && !('first_seen_carried' in e24.endpoints[0].pay_to_seen.find((e) => e.scheme === 'upto')), JSON.stringify(e24.endpoints[0].pay_to_seen));
  // from a 2.2.0 index (untyped entries): typed and carried
  const p22 = JSON.parse(JSON.stringify(d1)); p22.method_version = '2.2.0';
  p22.endpoints[0].pay_to_seen = [{ network: NET, pay_to: X.toLowerCase(), first_seen_at: iso(30 * DAY), last_seen_at: t1 }];
  const e22 = B.build({ crawlDoc: crawl, probeDoc: probe(t3, both), prevIndex: p22, now: new Date(Date.parse(t3)), exclude: ex });
  check('from a 2.2.0 index: the older entry is typed from the previous options and carried; the newly offered USDC option is dated by the probe', at(e22, TOKEN)?.first_seen_carried === true && at(e22, TOKEN).first_seen_at === iso(30 * DAY) && at(e22, USDC_SEPOLIA)?.first_seen_at === t3 && !('first_seen_carried' in at(e22, USDC_SEPOLIA)), JSON.stringify(e22.endpoints[0].pay_to_seen));
  // a previous option no entry records: recorded at the previous probe, carried
  const gap = JSON.parse(JSON.stringify(d2)); gap.endpoints[0].pay_to_seen = gap.endpoints[0].pay_to_seen.filter((e) => e.asset !== USDC_SEPOLIA.toLowerCase());
  const eg = B.build({ crawlDoc: crawl, probeDoc: probe(t3, both), prevIndex: gap, now: new Date(Date.parse(t3)), exclude: ex });
  check('a previous option missing from pay_to_seen: recorded at the previous probe, carried (it was offered then, perhaps before)', at(eg, USDC_SEPOLIA)?.first_seen_at === gap.endpoints[0].accepts_at && at(eg, USDC_SEPOLIA).first_seen_carried === true, JSON.stringify(eg.endpoints[0].pay_to_seen));
  // merge rule: the earliest observation's flag; either on a tie
  const o = option('exact', USDC_SEPOLIA, X);
  const m1 = B.mergePayTo([{ ...seen('exact', USDC_SEPOLIA, X, t1), first_seen_carried: true }], [o], t3, 20, [o]);
  const m2 = B.mergePayTo([seen('exact', USDC_SEPOLIA, X, t3)], [], null, 20, [o], { carryPrev: true });
  const m3 = B.mergePayTo([seen('exact', USDC_SEPOLIA, X, t2)], [o], t3, 20, [o]);
  check('mergePayTo: a carried earlier entry stays carried when the option is seen again; carryPrev marks every previous entry; a dated entry stays dated', m1[0].first_seen_carried === true && m1[0].first_seen_at === t1 && m2[0].first_seen_carried === true && !('first_seen_carried' in m3[0]) && m3[0].first_seen_at === t2, JSON.stringify([m1, m2, m3]));
  const m4 = B.mergePayTo([{ ...seen('exact', USDC_SEPOLIA, X, t2), first_seen_carried: true }], [], null, 20, [o], { seed: [o], seedAt: t1 });
  check('mergePayTo: a seed for an option already recorded changes nothing', m4.length === 1 && m4[0].first_seen_at === t2 && m4[0].first_seen_carried === true, JSON.stringify(m4));
  check('the builder\'s field description names first_seen_carried', /first_seen_carried/.test(JSON.stringify(d1)) || /first_seen_carried/.test(fs.readFileSync(new URL('../../community/x402-index/build.mjs', import.meta.url), 'utf8')));
}

section('D3: end to end, a deny rule on pay_to_changed_days { max: 14 }');
{
  const paid = [];
  const merchant = (payTo) => async (url, init = {}) => {
    const h = init.headers ?? {};
    if (h['X-PAYMENT'] || h['PAYMENT-SIGNATURE']) { paid.push(payTo); return new Response('{"ok":1}', { status: 200, headers: { 'content-type': 'application/json' } }); }
    return new Response(JSON.stringify({ x402Version: 1, accepts: [{ scheme: 'exact', network: 'base-sepolia', asset: USDC_SEPOLIA, payTo, maxAmountRequired: '10000', resource: url, maxTimeoutSeconds: 60 }] }), { status: 402, headers: { 'content-type': 'application/json' } });
  };
  process.env.LEEWAY_X402_INDEX = write('index-240.json', doc([known()], '2.4.0'));
  IX.clearIndexCache();
  const x = await payX402(ctx, { url: EP, fetchImpl: merchant(X) });
  check('2.4.0: USDC newly offered to X (known 100 days for another token) is denied by the rule, not paid', x.status !== 'paid' && paid.length === 0 && /deny-recent-pay-to-change/.test(JSON.stringify(x)), JSON.stringify(x).slice(0, 400));
  const y = await payX402(ctx, { url: EP, fetchImpl: merchant(Y) });
  check('2.4.0: USDC to Y (offered for 100 days) is paid inside the micro-allowance', y.status === 'paid' && paid.length === 1, JSON.stringify(y).slice(0, 300));
  process.env.LEEWAY_X402_INDEX = write('index-230.json', doc([known(EP3)], '2.3.0'));
  IX.clearIndexCache();
  const x23 = await payX402(ctx, { url: EP3, fetchImpl: merchant(X) });
  check('2.3.0 (fallback, the 1.12 behaviour): the same observations on another host count from the address, and it is paid', x23.status === 'paid' && paid.length === 2, JSON.stringify(x23).slice(0, 300));
  delete process.env.LEEWAY_X402_INDEX;
  IX.clearIndexCache();
}

console.log(`\n${failed ? `${failed} FAILED` : 'all passed'} (${passed + failed} checks)`);
fs.rmSync(dir, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
