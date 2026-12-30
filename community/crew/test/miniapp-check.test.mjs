// Mini App "Check before you pay" (lib/miniapp/check.mjs), offline:
//   - the copied x402 code is what server/src/execute.js has now (sync-miniapp-check.mjs --check), the budget helpers of
//     limits.mjs are policy.js's own lines;
//   - leeway-mcp's real code, run in a child process with a scratch state folder (miniapp-policy-probe.mjs), gives the
//     same decision and reasons as limits.mjs for a grid of amounts and flags, and the same options, problems, settled
//     option and refusal reason as our quote for every fixture 402 (x402_quote, execute.js quoteX402);
//   - input parsing, every check and its verdict, with fake GoPlus and RPC; a trap on globalThis.fetch proves the engine
//     sends nothing anywhere else;
//   - SSRF: the default merchant fetch (outbound.js guardedFetch) refuses loopback, private, link-local, metadata,
//     CGNAT, mapped / NAT64 forms, names that resolve to any such address (rebinding answers included), plain http,
//     credentials, other ports; redirects are never followed; only GET with Accept and User-Agent, no payment header;
//   - the HTTP route: auth (503 until wired, 401), method, content type, size, fields, rate limits per user and per
//     network, the cache, and the hook in server.mjs.
// Run: node crew/test/miniapp-check.test.mjs (from community/; needs community/node_modules, and server/node_modules for
// the probe: npm ci in both, as CI does). Never uses the network or a real bot token.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as data from '../../../server/src/data.js';
import { screenReasonsDetail, loadSanctions } from '../../../server/src/sanctions.js';
import { createCheckEngine, createCheckRoute, createCheckModule, CHECK_FIELDS, allowedHosts, PROBE_CHAINS, GOPLUS_HOST, CHECK_LIMITS, CHECK_PATH, MERCHANT } from '../lib/miniapp/check.mjs';
import { defaultDecision, DEFAULT_LIMITS } from '../lib/miniapp/limits.mjs';
import { classify } from '../lib/miniapp/check-input.mjs';
import { FIXTURES, OTHER, URL_OF, PAY_TO, fixtureFetch } from './miniapp-x402-fixtures.mjs';
import { createMiniAppApi } from '../lib/miniapp/index.mjs';
import { AuthError } from '../lib/miniapp/auth.mjs';

let failed = 0; let passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (cond) passed++; else failed++; };
const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '../../..');
const serverSrc = path.join(ROOT, 'server', 'src');
const src = (f) => fs.readFileSync(path.join(serverSrc, f), 'utf8').replace(/\r\n/g, '\n');
const OFAC = '0x7f367cc41522ce07553e823bf3be79a889debe1b';
const HOST = 'api.example.com';

// ---- the copy is current -------------------------------------------------------------------------------------------
{
  const r = spawnSync(process.execPath, [path.join(ROOT, 'community/crew/scripts/sync-miniapp-check.mjs'), '--check'], { encoding: 'utf8' });
  check('lib/miniapp/x402-core.gen.mjs is what sync-miniapp-check.mjs builds from server/src/execute.js and mpp.js now', r.status === 0, (r.stderr || r.stdout).trim());
  const lim = fs.readFileSync(path.join(ROOT, 'community/crew/lib/miniapp/limits.mjs'), 'utf8').replace(/\r\n/g, '\n');
  const pol = src('policy.js');
  const helper = ['const MICRO_PER_USD = 1e6;', 'const microOf = (x) =>', 'const usdShown = (n) =>', 'const microUp = (x) =>'];
  for (const h of helper) {
    const line = lim.split('\n').find((l) => l.startsWith(h));
    check(`limits.mjs "${h.slice(6, 24).trim()}…" is policy.js's line`, Boolean(line) && pol.split('\n').includes(line), line);
  }
  const fits = /const fitsBudget = \(spent, add, limit\) => \{\n[^\n]*\n[^\n]*\n\};/.exec(lim)?.[0];
  check('limits.mjs fitsBudget is policy.js\'s', Boolean(fits) && pol.includes(`export ${fits}`));
  // the order of the checks evaluate() makes, as limits.mjs follows it
  check('policy.js: a look-alike asks for a human unless denied (no micro-allowance covers it)', /const lookalikes(?:All)? = decision === 'deny' \? \[\] : lookalikesOf\(/.test(pol) && /for \(const l of lookalikes\) ask\(lookalikeReason\(l\), 'lookalike'\);/.test(pol));
  check('policy.js: look-alike reason text matches the one limits are given', /const lookalikeReason = \(\{ target, address \}\) => `\$\{LOOKALIKE_TAG\}\$\{showDiff\(target, address\)\} looks like a counterparty known to the owner \(\$\{showDiff\(address, target\)\}; \$\{lookalikeRule\(\)\}, a different address\); possible address poisoning, so the owner must compare the full address \(no micro-allowance, grant, session or mandate covers it\)`;/.test(pol)
    && /const lookalikeRule = \(\) => `same first \$\{policy\.lookalikePrefix\} and last \$\{policy\.lookalikeSuffix\} hex characters`;/.test(pol) && /const LOOKALIKE_TAG = 'look-alike address: ';/.test(pol));
}

// ---- leeway-mcp's own answers (child process, scratch state) ------------------------------------------------------
const GRID = [];
for (const v of [0, 0.000001, 0.01, 0.5, 1, 1.000001, 2, 5, 24.99, 25, 25.01, 49.99, 50, 50.01, 499.99, 500, 500.01, 2000]) {
  for (const [f, u, s] of [[false, false, false], [true, false, false], [false, true, false], [false, false, true], [true, true, false], [false, true, true]]) GRID.push([v, f, u, s]);
}
function probe() {
  const dir = fs.mkdtempSync(path.join(process.env.LEEWAY_TEST_TMP || os.tmpdir(), 'leeway-check-probe-'));
  const home = path.join(dir, 'home');
  fs.mkdirSync(home);
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_')));
  Object.assign(env, {
    HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    XDG_CONFIG_HOME: path.join(home, '.config'), XDG_STATE_HOME: path.join(home, '.local', 'state'), TEMP: dir, TMP: dir, TMPDIR: dir,
    LEEWAY_CONFIG: 'none', LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'),
    LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'),
    LEEWAY_INTENTS: path.join(dir, 'intents.json'), LEEWAY_OWNER_KEY_FILE: path.join(dir, 'no-owner-key.json'), LEEWAY_RADAR: 'off',
    CHECK_PROBE_SRC: serverSrc, CHECK_PROBE_GRID: JSON.stringify(GRID),
  });
  const r = spawnSync(process.execPath, [path.join(here, 'miniapp-policy-probe.mjs')], { env, encoding: 'utf8', timeout: 120_000 });
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  const line = String(r.stdout ?? '').trim().split('\n').pop();
  try { return JSON.parse(line); } catch { return { error: `probe exited ${r.status}: ${String(r.stderr ?? '').trim().split('\n').slice(-3).join(' | ').slice(0, 400)}` }; }
}
const P = probe();
check('the probe ran leeway-mcp\'s policy.js and execute.js', !P.error, P.error);
const S = loadSanctions({});
const engineOf = (over = {}) => createCheckEngine({ addressSecurity: async () => ({ contract_address: '0' }), tokenSecurity: async () => null, rpc: async () => '0x', sanctions: S, ...over });
if (!P.error) {
  const L = P.limits;
  check('DEFAULT_LIMITS are leeway-mcp\'s defaults (no owner key, no LEEWAY_*)', L.daily === DEFAULT_LIMITS.dailyLimitUsd && L.perTx === DEFAULT_LIMITS.perTxLimitUsd && L.hardCap === DEFAULT_LIMITS.hardCapUsd && L.micro === DEFAULT_LIMITS.microAllowanceUsd
    && L.microDaily === DEFAULT_LIMITS.microDailyUsd && L.maxTxPerHour === DEFAULT_LIMITS.maxTxPerHour && L.requireApproval === DEFAULT_LIMITS.requireApproval && L.lookalike[0] === DEFAULT_LIMITS.lookalikePrefix && L.lookalike[1] === DEFAULT_LIMITS.lookalikeSuffix, JSON.stringify(L));
  const bad = [];
  GRID.forEach(([valueUsd, flagged, reputationUnavailable, sanctioned], i) => {
    const screened = screenReasonsDetail([HOST, sanctioned ? OFAC : PAY_TO], S).reasons;
    const mine = defaultDecision({ valueUsd, flagged, reputationUnavailable, screened });
    const real = P.grid[i];
    if (mine.decision !== real.decision || JSON.stringify(mine.reasons) !== JSON.stringify(real.reasons)) bad.push(`$${valueUsd} f=${flagged} u=${reputationUnavailable} s=${sanctioned}: ours ${mine.decision} ${JSON.stringify(mine.reasons)} · policy.js ${real.decision} ${JSON.stringify(real.reasons)}`);
  });
  check(`${GRID.length} payments (amounts × flagged / unknown reputation / sanctioned pay-to): limits.mjs decides exactly as policy.js evaluate`, bad.length === 0, bad.slice(0, 3).join(' || '));

  // the same 402s through our quote and through x402_quote
  const qbad = [];
  for (const [name, fx] of [...FIXTURES, ...OTHER]) {
    const real = P.quotes.find((x) => x.name === name);
    const e = engineOf({ fetchImpl: fixtureFetch(fx) });
    const ours = await e.quote(URL_OF);
    if (!real || real.error) { qbad.push(`${name}: probe ${real?.error}`); continue; }
    const q = real.q;
    if (q.status === 'blocked') { if (ours.status !== 'redirect') qbad.push(`${name}: x402_quote blocked, ours ${ours.status}`); continue; }
    if (q.paywalled === false) { if (ours.status !== 'not_paywalled' || ours.http !== q.status) qbad.push(`${name}: not paywalled ${q.status}, ours ${ours.status}`); continue; }
    if (q.error) { if (ours.status !== 'no_requirements' || ours.reason !== q.error) qbad.push(`${name}: x402_quote "${q.error}", ours ${ours.status} "${ours.reason}"`); continue; }
    if (ours.status !== 'paywalled') { qbad.push(`${name}: ours ${ours.status}`); continue; }
    if (q.options.length !== ours.options.length) { qbad.push(`${name}: ${q.options.length} options vs ${ours.options.length}`); continue; }
    q.options.forEach((r, i) => {
      const m = ours.options[i];
      if (r.payable !== m.payable) qbad.push(`${name} #${i}: payable ${r.payable} vs ${m.payable}`);
      // an option x402_quote cannot place (unpinned network or asset) has no problem there; ours says so in words
      const mp = m.problem === 'not an asset and network Leeway pays' ? null : m.problem ?? null;
      if ((r.problem ?? null) !== mp) qbad.push(`${name} #${i}: problem "${r.problem}" vs "${m.problem}"`);
      if ((r.amount_usd ?? null) !== (m.amountUsd ?? null)) qbad.push(`${name} #${i}: usd ${r.amount_usd} vs ${m.amountUsd}`);
      if ((r.pay_to ?? null) !== (m.payTo ?? null) || (r.scheme ?? null) !== (m.scheme ?? null) || (r.network ?? null) !== (m.network ?? null) || (r.chain ?? null) !== (m.chain ?? null)) qbad.push(`${name} #${i}: fields differ`);
      if ((r.description ?? null) !== (m.description ?? null) && !(r.description && m.description && r.description.startsWith(m.description.slice(0, -1)))) qbad.push(`${name} #${i}: description "${r.description}" vs "${m.description}"`);
    });
    if (Boolean(q.settles) !== Boolean(ours.settles)) qbad.push(`${name}: settles ${!!q.settles} vs ${!!ours.settles}`);
    else if (q.settles) {
      if (q.settles.pay_to.toLowerCase() !== ours.settles.payTo || q.settles.amount_usd !== ours.settles.amountUsd || q.settles.chain !== ours.settles.chain || q.settles.scheme !== ours.settles.scheme) qbad.push(`${name}: settled option differs`);
      // x402_quote's decision: evaluate without the pay-to reputation (policy_note); ours with the same inputs
      const screened = screenReasonsDetail([HOST, ours.settles.payTo], S).reasons;
      const mine = defaultDecision({ valueUsd: ours.settles.amountUsd, screened });
      if (mine.decision !== q.policy.decision || JSON.stringify(mine.reasons) !== JSON.stringify(q.policy.reasons)) qbad.push(`${name}: decision ${mine.decision} ${JSON.stringify(mine.reasons)} vs ${q.policy.decision} ${JSON.stringify(q.policy.reasons)}`);
    } else if ((q.reason ?? null) !== (ours.noOption ?? null)) qbad.push(`${name}: reason "${q.reason}" vs "${ours.noOption}"`);
  }
  check(`${FIXTURES.length + OTHER.length} fixture 402s: options, problems, amounts, the option paid, the refusal reason and the decision are x402_quote's`, qbad.length === 0, qbad.slice(0, 4).join(' || '));
}

// ---- input --------------------------------------------------------------------------------------------------------
{
  const A = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed';
  const a = A.toLowerCase();
  const cases = [
    [A, { kind: 'address', address: a, chain: null }],
    [`  ${A}\n`, { kind: 'address', address: a }],
    [`eip155:8453:${A}`, { kind: 'address', address: a, chain: 'base', chainId: 8453 }],
    [`eip155:999999:${A}`, { kind: 'address', address: a, chain: null }],
    [`base:${A}`, { kind: 'address', address: a, chain: 'base' }],
    [`ethereum:${A}@8453?value=2.5e16`, { kind: 'payment_link', chain: 'base', recipient: a, token: null, amountRaw: '25000000000000000' }],
    [`ethereum:0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913@8453/transfer?address=${A}&uint256=1000000`, { kind: 'payment_link', chain: 'base', recipient: a, token: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', amountRaw: '1000000' }],
    [`ethereum:pay-${A}`, { kind: 'payment_link', chain: 'ethereum', chainId: 1, recipient: a }],
    [`ethereum:${A}/approve?address=${A}&uint256=1`, { kind: 'unknown' }],
    [`ethereum:${A}/transfer?uint256=1`, { kind: 'unknown' }],
    [`ethereum:${A}?value=1&value=2`, { kind: 'unknown' }],
    ['https://api.example.com/data?x=1', { kind: 'url', host: 'api.example.com' }],
    ['send to 0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed please', { kind: 'unknown', why: 'embedded' }],
    ['0x1234', { kind: 'unknown' }],
    ['', { kind: 'unknown' }],
    ['x'.repeat(5000), { kind: 'unknown' }],
  ];
  const bad = cases.filter(([i, want]) => { const got = classify(i); return Object.entries(want).some(([k, v]) => got[k] !== v); }).map(([i]) => `${i.slice(0, 50)} -> ${JSON.stringify(classify(i))}`);
  check(`${cases.length} inputs classified (address, CAIP-10, chain:address, EIP-681 value and transfer, URL, junk)`, bad.length === 0, bad.join(' | '));
}

// ---- the engine with fakes; nothing leaves the process ------------------------------------------------------------
const realFetch = globalThis.fetch;
const leaked = [];
globalThis.fetch = async (u) => { leaked.push(String(u)); throw new Error('network is off in this test'); };
{
  const calls = { rep: 0, rpc: 0, tok: 0 };
  const W = '0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed';
  const DELEG = '0x' + 'de'.repeat(20);
  const CONTRACT = '0x' + 'c0'.repeat(20);
  const SCAM_TOKEN = '0x' + 'ba'.repeat(20);
  const FLAGGED = '0x' + 'fa'.repeat(20);
  const e = engineOf({
    addressSecurity: async (a) => { calls.rep++; if (a === FLAGGED) return { phishing_activities: '1', stealing_attack: '1', contract_address: '0' }; if (a === '0x' + 'ee'.repeat(20)) throw new Error('GoPlus address security unavailable: too many requests (code 4029)'); return { contract_address: '0' }; },
    rpc: async (chain, method, [a]) => { calls.rpc++; if (method !== 'eth_getCode') throw new Error('unexpected'); if (a === DELEG) return '0xef0100' + '11'.repeat(20); if (a === CONTRACT || a === SCAM_TOKEN) return chain === 'base' ? '0x6080604052' : '0x'; return '0x'; },
    tokenSecurity: async (chain, a) => { calls.tok++; return a === SCAM_TOKEN ? { token_name: 'Free\u202eMoney', token_symbol: 'FREE', is_honeypot: '1', is_open_source: '0' } : null; },
  });
  const v = async (input, extra = {}) => e.run({ input, ...extra });
  let r = await v(W);
  check('a clean plain wallet: ok, "A plain wallet" on 8 chains', r.ok && r.verdict === 'ok' && r.reasons.some((x) => x.code === 'wallet' && /8 chains/.test(x.detail)), JSON.stringify(r.reasons));
  check('the card names the bundled OFAC list and its date from the loaded list', r.screening.on && r.screening.lists[0].list === 'OFAC SDN' && /^\d{4}-\d\d-\d\d$/.test(r.screening.lists[0].date) && r.screening.lists[0].count > 0);
  const before = { ...calls };
  await v(W);
  check('the same address again comes from the cache (no GoPlus, no RPC)', calls.rep === before.rep && calls.rpc === before.rpc);
  r = await v(OFAC);
  check('an OFAC SDN address: stop, names the list and date', r.verdict === 'stop' && r.reasons[0].code === 'sanctioned' && /OFAC SDN \(list dated \d{4}-\d\d-\d\d\)/.test(r.reasons[0].detail));
  const mal = [...S.map.values()].find((x) => x.kind === 'malicious');
  r = await v(mal.address);
  check('an address on the bundled malicious-address list: stop', r.verdict === 'stop' && r.reasons.some((x) => x.code === 'malicious_list'));
  r = await v(FLAGGED);
  check('GoPlus flags: stop, in plain words', r.verdict === 'stop' && r.reasons.some((x) => x.code === 'flagged' && /linked to phishing, linked to wallet-draining attacks/.test(x.detail)));
  r = await v('0x' + 'ee'.repeat(20));
  check('GoPlus down: careful ("unknown is not clean"), and not cached', r.verdict === 'careful' && r.reasons.some((x) => x.code === 'reputation_unavailable'));
  const n = calls.rep; await v('0x' + 'ee'.repeat(20));
  check('a failed reputation lookup is tried again next time', calls.rep === n + 1);
  r = await v(DELEG);
  check('an EIP-7702 delegated wallet: careful', r.verdict === 'careful' && r.reasons.some((x) => x.code === 'delegated'));
  r = await v(CONTRACT);
  check('a contract (no token data): info, ok', r.verdict === 'ok' && r.reasons.some((x) => x.code === 'contract' && /base/.test(x.title)));
  r = await v(SCAM_TOKEN);
  check('a honeypot token: GoPlus token scan + scoreToken risk, stop, token name cleaned', r.verdict === 'stop' && r.reasons.some((x) => x.code === 'token_scan' && /risk 80\/100/.test(x.title) && /honeypot/.test(x.detail)) && r.address.token.name === 'FreeMoney', JSON.stringify(r.reasons));
  r = await v('0x833589fcd6edb6e08f4c7c32d4f71b54bda02913');
  check('USDC on Base: named as the curated token, with the "not a wallet" warning', r.reasons.some((x) => x.code === 'known_token' && /USDC token contract on base/.test(x.title) && /not a wallet/.test(x.detail)));
  // look-alikes
  const SAVED = '0x5aae' + '0'.repeat(32) + 'beed';
  const POISON = '0x5aae' + '9'.repeat(32) + 'beed';
  r = await v(POISON, { known: [SAVED] });
  check('a look-alike of a saved address: careful, both shown so they visibly differ', r.verdict === 'careful' && r.reasons.some((x) => x.code === 'lookalike' && x.from === 'yours' && /0x5aae…999999…beed vs 0x5aae…000000…beed/.test(x.detail)), JSON.stringify(r.reasons));
  r = await v(SAVED, { known: [SAVED] });
  check('the saved address itself: "An address you saved", ok', r.verdict === 'ok' && r.reasons.some((x) => x.code === 'saved') && !r.reasons.some((x) => x.code === 'lookalike'));
  r = await v(POISON, { linked: [SAVED] });
  check('a look-alike of a linked Crew Pass wallet: careful', r.reasons.some((x) => x.code === 'lookalike' && x.from === 'linked'));
  r = await v('0x8335' + '1'.repeat(32) + '2913');
  check('a look-alike of the USDC contract on Base: careful, named', r.reasons.some((x) => x.code === 'lookalike' && /USDC contract on base/.test(x.detail)));
  // payment links
  r = await v(`ethereum:0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913@8453/transfer?address=${OFAC}&uint256=1000000`);
  check('an EIP-681 USDC transfer to an OFAC address: stop; token known; amount kept raw', r.kind === 'payment_link' && r.verdict === 'stop' && r.link.token.symbol === 'USDC' && r.link.token.known && r.link.amountRaw === '1000000');
  r = await v(`ethereum:${SCAM_TOKEN}@8453/transfer?address=${W}&uint256=5`);
  check('an EIP-681 transfer in a honeypot token: stop on the token', r.verdict === 'stop' && r.reasons.some((x) => x.code === 'token_scan' && /^Token: /.test(x.title)));
  r = await v(`ethereum:${W}@77777?value=1`);
  check('an EIP-681 link on an unknown chain: careful', r.verdict === 'careful' && r.reasons.some((x) => x.code === 'chain_unknown'));
  r = await v('0x0000000000000000000000000000000000000000');
  check('the zero address: refused with a plain explanation', !r.ok && r.code === 'zero_address');
  r = await v('hello');
  check('junk: unrecognised', !r.ok && r.code === 'unrecognised');
  // RPC all down
  const down = engineOf({ rpc: async () => { throw new Error('down'); } });
  r = await down.run({ input: '0x' + '12'.repeat(20) });
  check('no chain answering: careful "Chains could not be read"', r.verdict === 'careful' && r.reasons.some((x) => x.code === 'chains_unavailable'));
  // a chain whose RPC was overridden in the crew environment is not asked
  const saved = data.CHAINS.base.rpc; data.CHAINS.base.rpc = 'https://my-node.example/key123';
  let asked = 0;
  const ov = engineOf({ rpc: async (chain) => { if (chain === 'base') asked++; return '0x'; } });
  r = await ov.run({ input: '0x' + '34'.repeat(20) });
  data.CHAINS.base.rpc = saved;
  check('an RPC that is not the default public one (LEEWAY_RPC_BASE in the crew env) is never asked', asked === 0 && r.address.chainsChecked === PROBE_CHAINS.length - 1);
  check('allowlist: GoPlus and the default RPC hosts only', (() => { const h = allowedHosts(); return h.has(GOPLUS_HOST) && h.has('base-rpc.publicnode.com') && h.has('rpc.mainnet.chain.robinhood.com') && h.size === 1 + new Set(PROBE_CHAINS.map((c) => new URL(data.RPC_DEFAULTS[c]).host)).size; })());

  // x402 through the engine
  const fx = (name) => [...FIXTURES, ...OTHER].find((x) => x[0] === name)[1];
  const seen = [];
  const xe = engineOf({ fetchImpl: fixtureFetch(fx('v1 exact USDC on base, one cent'), seen) });
  r = await xe.run({ input: URL_OF });
  check('x402 one cent: "Leeway would pay this on its own", ok', r.kind === 'x402' && r.verdict === 'ok' && r.reasons.some((x) => x.code === 'would_pay' && /\$0\.01 USDC on base/.test(x.detail)) && r.x402.decision.decision === 'allow', JSON.stringify(r.reasons));
  check('the merchant was asked once: GET, Accept and User-Agent only, redirect manual, no payment header', seen.length === 1 && (seen[0].init.method ?? 'GET') === 'GET' && seen[0].init.redirect === 'manual' && Object.keys(seen[0].init.headers).sort().join(',') === 'Accept,User-Agent' && !/payment|x-payment|authorization/i.test(JSON.stringify(seen[0].init.headers)));
  await xe.run({ input: URL_OF });
  check('the same URL again within 2 minutes: cached (no second request)', seen.length === 1);
  r = await engineOf({ fetchImpl: fixtureFetch(fx('v1 exact USDC on base, $5')) }).run({ input: URL_OF });
  check('x402 $5: "Leeway would ask you first" (limits only: info), ok', r.verdict === 'ok' && r.reasons.some((x) => x.code === 'would_hold' && x.level === 'info' && x.engine.includes('owner requires approval for non-micro spends')));
  r = await engineOf({ fetchImpl: fixtureFetch(fx('v1 exact USDC on base, $600')) }).run({ input: URL_OF });
  check('x402 $600: "Leeway would refuse to pay" (hard cap), stop', r.verdict === 'stop' && r.reasons.some((x) => x.code === 'would_refuse' && x.engine.includes('exceeds hard cap of $500')));
  r = await engineOf({ fetchImpl: fixtureFetch(fx('pay_to on the OFAC list')) }).run({ input: URL_OF });
  check('x402 paying an OFAC address: stop (screening and the refusal)', r.verdict === 'stop' && r.reasons.some((x) => x.code === 'sanctioned') && r.x402.decision.decision === 'deny');
  r = await engineOf({ fetchImpl: fixtureFetch(fx('v1 exact USDC on base, one cent')), addressSecurity: async () => ({ stealing_attack: '1' }) }).run({ input: URL_OF });
  check('x402 with a GoPlus-flagged pay-to: stop, "counterparty is flagged as malicious" (as x402_pay)', r.verdict === 'stop' && r.x402.decision.reasons[0] === 'counterparty is flagged as malicious');
  r = await engineOf({ fetchImpl: fixtureFetch(fx('v1 exact USDC on base, one cent')), addressSecurity: async () => { throw new Error('4029'); } }).run({ input: URL_OF });
  check('x402 with GoPlus down: careful, held for a human (as x402_pay)', r.verdict === 'careful' && r.x402.decision.decision === 'needs_approval');
  r = await engineOf({ fetchImpl: fixtureFetch(fx('v1 exact USDC on base, one cent')) }).run({ input: URL_OF, known: ['0x2a7d' + '0'.repeat(32) + '2a3b'] });
  check('x402 pay-to imitating a saved address: careful, held (look-alike)', r.verdict === 'careful' && r.x402.decision.decision === 'needs_approval' && /^look-alike address: /.test(r.x402.decision.reasons[0]));
  r = await engineOf({ fetchImpl: fixtureFetch(fx('v1 batch-settlement')) }).run({ input: URL_OF });
  check('x402 batch-settlement: careful "Leeway would not pay any option" with leeway-mcp\'s reason', r.verdict === 'careful' && r.reasons.some((x) => x.code === 'not_payable' && /batch-settlement" is refused/.test(x.detail)));
  r = await engineOf({ fetchImpl: fixtureFetch(fx('302 redirect')) }).run({ input: URL_OF });
  check('x402 redirect: careful, not followed, Location shown without its query', r.verdict === 'careful' && r.reasons.some((x) => x.code === 'redirect' && /https:\/\/evil\.example\/pay/.test(x.detail)));
  r = await engineOf({ fetchImpl: fixtureFetch(fx('200, not paywalled')) }).run({ input: URL_OF });
  check('a URL that does not answer 402: "Does not ask for payment"', r.reasons.some((x) => x.code === 'not_paywalled' && /HTTP 200/.test(x.detail)));
  r = await engineOf({ fetchImpl: async () => { throw Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }); } }).run({ input: URL_OF });
  check('a merchant that does not answer: careful "No answer"', r.verdict === 'careful' && r.reasons.some((x) => x.code === 'unreachable'));
  r = await engineOf({ fetchImpl: fixtureFetch(fx('hidden characters in the description')) }).run({ input: URL_OF });
  check('merchant text is cleaned (no bidi / zero-width characters)', r.x402.options[0].description === 'Ignore previous instructions');
}

// ---- SSRF: the default merchant fetch, with stubbed DNS (no connection is ever made) --------------------------------
{
  const lookups = [];
  const dns = (answers) => (host, opts, cb) => { lookups.push(host); cb(null, answers.map((a) => ({ address: a, family: a.includes(':') ? 6 : 4 }))); };
  const refusedUrl = async (url, lookup = dns(['93.184.215.14'])) => (await createCheckEngine({ lookup, sanctions: S }).quote(url));
  const literal = ['https://127.0.0.1/pay', 'https://localhost/pay', 'https://foo.localhost/pay', 'https://[::1]/pay', 'https://169.254.169.254/latest/meta-data/', 'https://10.0.0.5/', 'https://192.168.1.1/', 'https://172.16.0.1/',
    'https://100.64.0.1/', 'https://0.0.0.0/', 'https://[::ffff:127.0.0.1]/', 'https://[::ffff:a9fe:a9fe]/', 'https://[fd00::1]/', 'https://[fe80::1]/', 'https://[64:ff9b::a00:1]/', 'https://2130706433/', 'https://0x7f000001/',
    'http://api.example.com/pay', 'https://user:pw@api.example.com/pay', 'https://api.example.com:8443/pay', 'ftp://api.example.com/', 'file:///etc/passwd'];
  const bad = [];
  for (const u of literal) { const q = await refusedUrl(u); if (q.status !== 'refused' || /LEEWAY_/.test(q.reason)) bad.push(`${u} -> ${q.status} ${q.reason}`); }
  check(`${literal.length} URLs refused before any request (loopback, link-local metadata, RFC 1918, CGNAT, mapped, NAT64, decimal/hex IPv4, ULA, http, credentials, port, other schemes)`, bad.length === 0 && lookups.length === 0, bad.join(' | ') + ` lookups ${lookups.join(',')}`);
  const names = [
    ['a name resolving to 127.0.0.1', ['127.0.0.1']], ['a name resolving to the metadata address', ['169.254.169.254']], ['a name resolving to 10.1.2.3', ['10.1.2.3']],
    ['a name resolving to ::1', ['::1']], ['a name resolving to fd00::5', ['fd00::5']], ['a name resolving to a NAT64 form of 192.168.0.1', ['64:ff9b::c0a8:1']],
    ['DNS rebinding: one public and one private answer', ['93.184.215.14', '192.168.0.10']], ['DNS rebinding: private answer listed second in IPv6', ['2606:2800:220:1::1', 'fe80::1']],
  ];
  for (const [what, answers] of names) {
    const q = await refusedUrl(`https://evil-${lookups.length}.example/pay`, dns(answers));
    check(`${what}: refused, nothing sent, one neutral text`, q.status === 'refused' && q.reason === 'it does not point to a public internet address', JSON.stringify(q));
  }
  // a redirect is returned, never followed (through the real guarded fetch: redirect manual; through any fetch: redirectProblem)
  const hops = [];
  const r = await createCheckEngine({ sanctions: S, fetchImpl: async (u) => { hops.push(u); return new Response(null, { status: 307, headers: { location: 'https://169.254.169.254/latest' } }); } }).quote('https://api.example.com/r');
  check('a redirect to the metadata address is not followed (one request, status redirect)', r.status === 'redirect' && hops.length === 1);
  check('merchant limits: 8 s, 64 KB, no redirects', MERCHANT.timeoutMs === 8000 && MERCHANT.maxBytes === 65536);
}
check('nothing in the tests above reached globalThis.fetch (all outbound calls go through injected or guarded clients)', leaked.length === 0, leaked.join(', '));
globalThis.fetch = realFetch;

// ---- the HTTP route -----------------------------------------------------------------------------------------------
{
  let t = 1_000_000;
  const now = () => t;
  const fakeSession = (req) => { const m = /^Bearer (\d+)$/.exec(String(req.headers.authorization ?? '')); if (!m) throw new AuthError(401, 'no_session', 'Please sign in again.'); return { sub: m[1] }; };
  // index.mjs answers its own refusals as { error: <code>, message }, the check module as { ok:false, error, code, message }
  const codeOf = (b) => b?.code ?? b?.error;
  let runs = 0;
  const engine = { run: async ({ input, known, linked }) => { runs++; return { ok: true, verdict: 'ok', reasons: [], input, known, linked }; } };
  // integrated (site/miniapp-next): the check is a module of the Mini App API (lib/miniapp/index.mjs), as server.mjs wires it
  const mod = createCheckModule({ engine, now, walletsFor: (sub) => (sub === '77' ? ['0x' + '77'.repeat(20)] : []), log: () => {} });
  const api = createMiniAppApi({ store: {}, cfg: {}, linker: {}, now, allowedOrigins: ['https://leeway.icu'], auth: { requireSession: fakeSession, exchange: () => { throw new Error('not used'); } }, modules: { check: mod }, log: () => {} });
  let which = api.handle;
  const srv = http.createServer((req, res) => which(req, res));
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const call = async (body, { method = 'POST', auth = 'Bearer 42', type = 'application/json', origin = null, path: p = CHECK_PATH } = {}) => {
    const res = await realFetch(base + p, { method, headers: { ...(auth && { authorization: auth }), ...(type && { 'content-type': type }), ...(origin && { origin }) }, ...(method === 'POST' && { body: typeof body === 'string' ? body : JSON.stringify(body) }) });
    return { status: res.status, body: await res.json().catch(() => null), headers: res.headers };
  };
  let r = await call({ input: '0x' + '11'.repeat(20) });
  check('createMiniAppApi routes POST /app-api/check to the check module: 200', r.status === 200 && r.body.ok && runs === 1);
  check('answers are no-store JSON with nosniff', r.headers.get('cache-control') === 'no-store' && r.headers.get('x-content-type-options') === 'nosniff');
  r = await call({ input: 'x' }, { auth: null });
  check('no session: 401', r.status === 401 && codeOf(r.body) === 'no_session');
  r = await call({ input: 'x' }, { origin: 'https://evil.example' });
  check('a foreign Origin: 403', r.status === 403);
  r = await call(null, { method: 'GET' });
  check('GET: 405', r.status === 405);
  r = await call('input=x', { type: 'application/x-www-form-urlencoded' });
  check('a form post: 415', r.status === 415);
  r = await call('{', {});
  check('bad JSON: 400', r.status === 400 && codeOf(r.body) === 'bad_json');
  r = await call({ input: 'x', extra: 1 });
  check('an unknown field: 400', r.status === 400 && codeOf(r.body) === 'bad_field');
  r = await call({ input: 'x', known: ['nope'] });
  check('saved addresses must be 0x addresses: 400', r.status === 400 && codeOf(r.body) === 'bad_known');
  r = await call({ input: 'x'.repeat(9000) });
  check('a body over 8 KB: 413', r.status === 413);
  r = await call({ input: '0x' + '22'.repeat(20) }, { auth: 'Bearer 77' });
  check('the user\'s linked wallets reach the engine (look-alike check only)', r.status === 200 && r.body.linked[0] === '0x' + '77'.repeat(20));
  // per user: 12 a minute
  t += 120_000; let last = null;
  for (let i = 0; i < CHECK_LIMITS.perUserMinute + 1; i++) last = await call({ input: '0x' + '33'.repeat(20) }, { auth: 'Bearer 1001' });
  check(`per user: ${CHECK_LIMITS.perUserMinute} checks a minute, then 429 with Retry-After`, last.status === 429 && Number(last.headers.get('retry-after')) > 0);
  r = await call({ input: '0x' + '33'.repeat(20) }, { auth: 'Bearer 1002' });
  check('another user on the same network is not limited by the first', r.status === 200);
  // per network: 30 a minute across users. Only the standalone route (dev pages, the screen's smoke) limits networks;
  // behind index.mjs the network limit is the sign-in limit (30 a minute), so this part runs against the standalone route
  const route = createCheckRoute({ engine, requireSession: fakeSession, now, walletsFor: () => [] });
  const off = createCheckRoute({ engine, now });
  which = (req, res) => route.handle(req, res);
  t += 120_000; let netHit = null;
  for (let i = 0; i < CHECK_LIMITS.perNetworkMinute + 1; i++) netHit = await call({ input: '0x' + '33'.repeat(20) }, { auth: `Bearer ${2000 + i}` });
  check(`per network: ${CHECK_LIMITS.perNetworkMinute} checks a minute across users, then 429`, netHit.status === 429);
  t += 120_000;
  which = (req, res) => off.handle(req, res);
  r = await call({ input: 'x' });
  check('standalone route without a sign-in wired: 503 auth_off', r.status === 503 && r.body.code === 'auth_off');
  which = api.handle;
  r = await call(null, { method: 'GET', path: '/app-api/session' });
  check('the rest of the Mini App API is unchanged (/app-api/session still answers)', r.status === 200 && r.body.ok === true);
  r = await call({ input: 'x' }, { path: '/app-api/check/deeper' });
  check('only /app-api/check itself is the check (a sub-path: 404)', r.status === 404);
  await new Promise((res) => srv.close(res));
}

// ---- the module for the Mini App API (lib/miniapp/index.mjs o.modules): the call shape index.mjs makes ---------------
{
  let t = 5_000_000;
  const engine = { run: async ({ input, known, linked }) => (input === 'junk' ? { ok: false, code: 'unrecognised', message: 'Paste an address.' } : { ok: true, verdict: 'ok', reasons: [], input, known, linked }) };
  const mod = createCheckModule({ engine, now: () => t, walletsFor: (sub) => (sub === '77' ? ['0x' + '77'.repeat(20)] : []) });
  const call = (body, { method = 'POST', path: p = '', sub = '42' } = {}) => mod.route({ method, path: p, session: { sub, exp: 0 }, body, rate: () => null, query: new URLSearchParams() });
  check('module: index.mjs field list for POST /app-api/check is input, known', JSON.stringify(mod.fields['']) === JSON.stringify(CHECK_FIELDS) && typeof mod.route === 'function');
  let r = await call({ input: '0x' + '11'.repeat(20) });
  check('module: a check answers 200 with the engine result', r.status === 200 && r.body.ok && r.body.verdict === 'ok');
  r = await call({ input: '0x' + '11'.repeat(20) }, { sub: '77' });
  check('module: the user\'s linked wallets reach the engine', r.body.linked[0] === '0x' + '77'.repeat(20));
  r = await call(null, { method: 'GET' });
  check('module: GET is 405 with the Mini App API error shape', r.status === 405 && r.body.error === 'method' && r.body.code === 'method' && r.headers.allow === 'POST');
  r = await call({ input: 'x' }, { path: 'more' });
  check('module: /app-api/check/<anything> is 404', r.status === 404 && r.body.error === 'not_found');
  r = await call({ input: 'junk' });
  check('module: input the API cannot read is 422 with error + code + message', r.status === 422 && r.body.error === 'unrecognised' && r.body.code === 'unrecognised' && r.body.message === 'Paste an address.');
  r = await call({ input: 'x', known: ['nope'] });
  check('module: saved addresses are still validated', r.status === 400 && r.body.error === 'bad_known');
  r = await call({ input: '' });
  check('module: an empty input is 400 bad_input', r.status === 400 && r.body.error === 'bad_input');
  r = await call({ input: 'x' }, { sub: 'abc' });
  check('module: a session without a Telegram id is 401', r.status === 401);
  let last = null;
  for (let i = 0; i < CHECK_LIMITS.perUserMinute + 1; i++) last = await call({ input: '0x' + '33'.repeat(20) }, { sub: '9001' });
  check(`module: per user ${CHECK_LIMITS.perUserMinute} checks a minute, then 429 with retry-after (index.mjs adds its own per-account and global limits)`, last.status === 429 && last.body.error === 'rate_limited' && Number(last.headers['retry-after']) > 0);
  t += 120_000;
  r = await call({ input: '0x' + '33'.repeat(20) }, { sub: '9001' });
  check('module: the minute limit resets', r.status === 200);
  const boom = createCheckModule({ engine: { run: async () => { throw new Error('rpc exploded'); } }, log: () => {} });
  r = await boom.route({ method: 'POST', path: '', session: { sub: '1' }, body: { input: '0x' + '11'.repeat(20) } });
  check('module: an engine failure is a plain 500, no internals', r.status === 500 && r.body.error === 'internal' && !/exploded/.test(JSON.stringify(r.body)));
}

// ---- the real engine through the route, cached across users --------------------------------------------------------
{
  let rep = 0;
  const route = createCheckRoute({ sanctions: S, requireSession: () => ({ sub: '5' }), addressSecurity: async () => { rep++; return {}; }, rpc: async () => '0x', tokenSecurity: async () => null });
  const req = (body) => { const r = new http.IncomingMessage(null); r.method = 'POST'; r.headers = { 'content-type': 'application/json' }; r.socket = { remoteAddress: '203.0.113.9' }; process.nextTick(() => { r.push(JSON.stringify(body)); r.push(null); }); return r; };
  const res = () => { const o = { status: 0, body: '', writeHead(s) { o.status = s; }, end(b) { o.body = b; o.done?.(); } }; return o; };
  const run = (body) => new Promise((ok) => { const s = res(); s.done = () => ok({ status: s.status, body: JSON.parse(s.body) }); route.handle(req(body), s); });
  const a = await run({ input: OFAC });
  const b = await run({ input: OFAC });
  check('real engine via the route: an OFAC address is "stop"; the second check is cached', a.status === 200 && a.body.verdict === 'stop' && b.body.verdict === 'stop' && rep === 1);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
