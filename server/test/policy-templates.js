// Policy templates (examples/policies/templates/<name>): every template is valid (`policy check`), passes its own
// `policy test` cases, has no rule that its cases leave untested (removing any rule changes at least one decision),
// blocks what its README says it blocks (negative cases below, separate from its own fixtures), covers every chain
// the engine knows in its "only these chains" rules, and replays over a synthetic ledger without touching it. Also
// `policy templates` / `policy init --template`, the fixture `protocol` input, and tools/list counts with a template
// loaded as the policy file in force (26 / 32 / 36). Offline.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const TPL = path.resolve(root, '..', 'examples', 'policies', 'templates');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-ptpl-'));
Object.assign(process.env, {
  LEEWAY_CONFIG: 'none', LEEWAY_POLICY_FILE: '', LEEWAY_X402_INDEX: '',
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'), LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'),
  LEEWAY_AGENT_KEY: '', LEEWAY_AGENT_KEY_FILE: path.join(dir, 'none.json'), LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_APPROVAL_WEBHOOK: '',
});
for (const k of ['LEEWAY_PROFILE', 'LEEWAY_TOOLS', 'LEEWAY_AGENTS_FILE', 'LEEWAY_AGENTS', 'LEEWAY_MPP']) delete process.env[k];
const baseEnv = { ...process.env };

const PF = await import('../src/policyfile.js');
const { loadPolicyFile, parseStrictJson, applyRules, rank } = PF;
const { fixtureInput, listTemplates, templatesDir } = await import('../src/policycli.js');
const { CHAINS } = await import('../src/data.js');
const { ROBINHOOD_STOCKS } = await import('../src/equities.js');

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { const x = String(extra).replace(/\s*\n\s*/g, ' | ').slice(0, 400); console.log(`${cond ? '✓' : '✕'} ${name}${x ? `  · ${x}` : ''}`); if (cond) passed++; else failed++; };
const cli = (args, { env = {}, cwd = root } = {}) => spawnSync(process.execPath, [path.join(root, 'src', 'index.js'), 'policy', ...args], { cwd, encoding: 'utf8', env: { ...baseEnv, ...env }, timeout: 60000 });

const NAMES = ['dex-trader', 'night-mode', 'read-only-research', 'robinhood-stock-trader', 'screening-strict', 'subscription-payments', 'team-budget', 'testnet-only', 'trading-guard', 'treasury-payouts', 'x402-api-consumer'];
const doc = {}, cases = {};
for (const n of NAMES) {
  doc[n] = loadPolicyFile(path.join(TPL, n, 'leeway.policy.json')).doc;
  cases[n] = parseStrictJson(fs.readFileSync(path.join(TPL, n, 'cases.json'), 'utf8')).value?.cases ?? [];
}
const decide = (n, input, { base = 'allow', history = [], d = doc[n] } = {}) => applyRules(d, fixtureInput(input, 'check'), { base, history: history.map((h) => fixtureInput(h, 'history')) });

/* ---------------- inventory and wording ---------------- */
check('templatesDir() is the repository folder in a clone', path.resolve(templatesDir()) === TPL, templatesDir());
const listed = listTemplates();
check('the eleven templates are listed, in order', JSON.stringify(listed.map((t) => t.name)) === JSON.stringify(NAMES), listed.map((t) => t.name).join(', '));
check('nothing else sits in the templates folder', fs.readdirSync(TPL).filter((f) => !NAMES.includes(f)).every((f) => f === 'README.md'), fs.readdirSync(TPL).join(', '));
{ // the README ships in the npm package, where docs/ is not: its links point outside only as absolute URLs (release review P3-10)
  const rel = (fs.readFileSync(path.join(TPL, 'README.md'), 'utf8').match(/\]\((?!https?:|#)[^)]*\)/g) ?? []).filter((l) => l.includes('../'));
  check('templates README: no relative link outside the templates folder (it ships in the package without docs/)', !rel.length, rel.join(' '));
}
for (const n of NAMES) {
  const p = loadPolicyFile(path.join(TPL, n, 'leeway.policy.json'));
  check(`${n}: valid, no warnings, folder holds exactly the policy and its cases`, Boolean(p.doc) && !p.errors.length && !p.warnings.filter((w) => !/outside your user profile|writable by/.test(w)).length && JSON.stringify(fs.readdirSync(path.join(TPL, n)).sort()) === '["cases.json","leeway.policy.json"]', [...p.errors, ...p.warnings].join('; '));
  const text = fs.readFileSync(path.join(TPL, n, 'leeway.policy.json'), 'utf8');
  check(`${n}: the description names the template and says it is a starting point, not compliance or legal advice`, new RegExp(`^Template ${n}( \\(version \\d+\\))?: `).test(p.doc?.description ?? '') && /A starting point, not compliance or legal advice/.test(p.doc.description));
  check(`${n}: wording (no "independent", no price or yield words)`, !/independent|\byield|\bapy\b|\bapr\b|profit|returns?\b|guarantee|price target|\bprices?\b/i.test(text));
}

/* ---------------- policy check and policy test, through the CLI ---------------- */
let totalCases = 0;
for (const n of NAMES) {
  const c = cli(['check', '--policy', path.join(TPL, n, 'leeway.policy.json')]);
  check(`${n}: policy check → exit 0, valid, ${doc[n]?.rules.length} rules`, c.status === 0 && new RegExp(`valid · version ${doc[n]?.version} · ${doc[n]?.rules.length} rules · sha256 [0-9a-f]{64}`).test(c.stdout), c.stderr.slice(0, 200));
  const t = cli(['test', path.join(TPL, n)]);
  const m = /all (\d+) policy cases passed/.exec(t.stdout);
  totalCases += m ? Number(m[1]) : 0;
  check(`${n}: policy test → exit 0, all ${cases[n].length} of its cases pass`, t.status === 0 && m && Number(m[1]) === cases[n].length, t.stdout.split('\n').filter((l) => l.startsWith('✕')).join(' | ') + t.stderr.slice(0, 200));
  const want = cases[n].map((x) => x.expect.decision);
  check(`${n}: at least 8 cases, with refusals (deny) and passes (allow) among them`, cases[n].length >= 8 && want.includes('deny') && want.includes('allow'), want.join(','));
  // every rule is load-bearing: dropping it changes the decision of at least one of the template's own cases
  const full = cases[n].map((x) => decide(n, x.input, { base: x.base, history: x.history ?? [] }).decision);
  const weak = doc[n].rules.filter((r) => {
    const d = { ...doc[n], rules: doc[n].rules.filter((x) => x !== r) };
    return cases[n].every((x, i) => decide(n, x.input, { base: x.base, history: x.history ?? [], d }).decision === full[i]);
  }).map((r) => r.name);
  check(`${n}: every rule is load-bearing (removing it changes at least one case)`, !weak.length, weak.join(', '));
  // the file only restricts: a case the environment refused stays refused, and no decision is looser than its base
  check(`${n}: no case ends looser than its base; with base deny every case stays deny`, cases[n].every((x) => rank(decide(n, x.input, { base: x.base ?? 'allow', history: x.history ?? [] }).decision) >= rank(x.base ?? 'allow')) && cases[n].every((x) => decide(n, x.input, { base: 'deny', history: x.history ?? [] }).decision === 'deny'));
}
check(`${totalCases} template cases in all (at least 100)`, totalCases >= 100);

/* ---------------- "only these chains" rules cover every chain the engine knows ---------------- */
{
  const ALLOWED = { 'x402-api-consumer': ['base-only', ['base', 'base-sepolia']], 'dex-trader': ['base-only', ['base']], 'robinhood-stock-trader': ['robinhood-chain-only', ['robinhood']], 'treasury-payouts': ['base-and-ethereum-only', ['base', 'ethereum']], 'subscription-payments': ['base-only', ['base']], 'team-budget': ['base-and-testnets-only', ['base', 'base-sepolia', 'sepolia', 'polygon-amoy']], 'screening-strict': ['x402-on-base-only', ['base']], 'testnet-only': ['testnets-only', ['base-sepolia', 'sepolia', 'polygon-amoy', 'elysium-testnet']] };
  for (const [n, [rule, allowed]] of Object.entries(ALLOWED)) {
    const r = doc[n].rules.find((x) => x.name === rule);
    // version 2 templates say it as `not_in` the allowed chains (release review P3-9): every other chain, a new one included
    const notIn = r.when.chain?.not_in;
    if (notIn) {
      check(`${n}: rule ${rule} refuses every chain except ${allowed.join(', ')} (chain not_in)`, r.effect === 'deny' && JSON.stringify([...notIn].sort()) === JSON.stringify([...allowed].sort()) && allowed.every((c) => Object.hasOwn(CHAINS, c)), JSON.stringify(r.when.chain));
      continue;
    }
    const all = [...r.when.chain, ...allowed].sort();
    check(`${n}: rule ${rule} refuses every chain except ${allowed.join(', ')} (a chain added to data.js must be placed)`, r.effect === 'deny' && JSON.stringify(all) === JSON.stringify(Object.keys(CHAINS).sort()) && !allowed.some((c) => r.when.chain.includes(c)), Object.keys(CHAINS).filter((c) => !all.includes(c)).join(', '));
  }
  const rh = doc['robinhood-stock-trader'].rules.find((x) => x.name === 'outside-us-session').when.asset;
  check('robinhood-stock-trader: the stock token list equals the verified ROBINHOOD_STOCKS (addresses and tickers)', ROBINHOOD_STOCKS.every((e) => rh.includes(e.chains.robinhood.toLowerCase()) && rh.includes(e.symbol.toLowerCase())) && rh.length === ROBINHOOD_STOCKS.length * 2, rh.join(','));
  const lists = ['outside-us-session', 'no-weekend-stocks', 'no-large-stock-trades'].map((x) => JSON.stringify(doc['robinhood-stock-trader'].rules.find((r) => r.name === x).when.asset));
  check('robinhood-stock-trader: its three stock rules name the same tokens', new Set(lists).size === 1);
}

/* ---------------- negative cases: each template blocks what it says it blocks ---------------- */
const AT = '2026-12-02T16:00:00Z'; // a Wednesday, inside every daytime and market-hours window
const CLEAN = { listed: true, pay_to_matches: true, uptime_7d: 0.99, age_days: 400, flags: [] };
const act = (action, extra = {}) => ({ action, chain: 'base', value_usd: 1, at: AT, ...(action === 'x402' && { protocol: 'x402', counterparty: 'api.example-data.com', x402_index: CLEAN }), ...(action === 'swap' && { counterparty: 'kyberswap', asset: ['usdc', 'weth'], slippage_bps: 20 }), ...(['transfer', 'permit'].includes(action) && { counterparty: '0x2222222222222222222222222222222222222222', asset: 'usdc' }), ...(action === 'contract_call' && { counterparty: '0x5555555555555555555555555555555555555555', contract: '0x5555555555555555555555555555555555555555', method: '0x12345678', value_usd: 0 }), ...extra });
const is = (label, n, input, want, opts) => { const r = decide(n, input, opts); check(`${n}: ${label} → ${want}`, r.decision === want, `${r.decision} (${r.matched.map((m) => m.rule).join(', ')})`); };
const atLeast = (label, n, input, want) => { const r = decide(n, input); check(`${n}: ${label} → at least ${want}`, rank(r.decision) >= rank(want), r.decision); };

for (const a of ['transfer', 'swap', 'contract_call', 'permit', 'signature']) is(`a ${a}`, 'x402-api-consumer', act(a), 'deny');
for (const c of ['ethereum', 'polygon', 'arbitrum', 'avalanche', 'sepolia', 'polygon-amoy']) is(`x402 on ${c}`, 'x402-api-consumer', act('x402', { chain: c, value_usd: 0.05 }), 'deny');
is('a $5 API call', 'x402-api-consumer', act('x402', { value_usd: 5 }), 'deny');
is('a clean 5-cent call', 'x402-api-consumer', act('x402', { value_usd: 0.05 }), 'allow');
is('a 5-cent call without index facts', 'x402-api-consumer', act('x402', { value_usd: 0.05, x402_index: undefined }), 'needs_approval');
is('a 5-cent MPP charge', 'x402-api-consumer', act('x402', { value_usd: 0.05, protocol: 'mpp' }), 'needs_approval');

for (const a of ['transfer', 'x402', 'signature']) is(`a ${a}`, 'dex-trader', act(a), 'deny');
for (const c of ['ethereum', 'arbitrum', 'robinhood', 'base-sepolia']) is(`a swap on ${c}`, 'dex-trader', act('swap', { chain: c }), 'deny');
is('a swap at 1.01% slippage', 'dex-trader', act('swap', { slippage_bps: 101 }), 'deny');
is('a $501 swap', 'dex-trader', act('swap', { value_usd: 501 }), 'deny');
for (const t of ['TSLAx', 'NVDAon', 'spyx']) is(`a swap into ${t}`, 'dex-trader', act('swap', { asset: ['usdc', t] }), 'deny');
for (const m of ['approve(address,uint256)', 'increaseAllowance(address,uint256)', 'setApprovalForAll(address,bool)', 'approve(address,address,uint160,uint48)']) is(`a stand-alone ${m}`, 'dex-trader', act('contract_call', { method: m }), 'needs_approval');
is('a permit', 'dex-trader', act('permit', { value_usd: 0 }), 'needs_approval');

const RH = ['0x322f0929c4625ed5bad873c95208d54e1c003b2d', 'tsla'];
for (const a of ['transfer', 'x402', 'permit', 'signature']) is(`a ${a}`, 'robinhood-stock-trader', act(a, { chain: 'robinhood' }), 'deny');
is('a swap on Base', 'robinhood-stock-trader', act('swap'), 'deny');
is('a stock token at 15:00 UTC on a weekday', 'robinhood-stock-trader', act('swap', { chain: 'robinhood', asset: ['usdc', ...RH], at: '2026-12-02T15:00:00Z' }), 'allow');
for (const h of ['00', '09', '14', '20', '21', '23']) is(`a stock token at ${h}:30 UTC`, 'robinhood-stock-trader', act('swap', { chain: 'robinhood', asset: ['usdc', ...RH], at: `2026-12-02T${h}:30:00Z` }), 'deny');
is('a stock token on a Sunday', 'robinhood-stock-trader', act('swap', { chain: 'robinhood', asset: ['usdc', 'aapl'], at: '2026-12-06T16:00:00Z' }), 'deny');
is('a stock token at 0.51% slippage', 'robinhood-stock-trader', act('swap', { chain: 'robinhood', asset: ['usdc', 'msft'], slippage_bps: 51 }), 'deny');
is('a $501 stock token trade', 'robinhood-stock-trader', act('swap', { chain: 'robinhood', asset: ['usdc', 'spy'], value_usd: 501 }), 'deny');

for (const a of ['swap', 'x402', 'contract_call', 'permit', 'signature']) is(`a ${a}`, 'treasury-payouts', act(a), 'deny');
is('a native ETH payout', 'treasury-payouts', act('transfer', { asset: ['native', 'eth'], at: '2026-12-02T10:00:00Z' }), 'deny');
is('a payout at 18:00 UTC', 'treasury-payouts', act('transfer', { at: '2026-12-02T18:00:00Z' }), 'deny');
is('a payout at 07:59 UTC', 'treasury-payouts', act('transfer', { at: '2026-12-02T07:59:00Z' }), 'deny');
is('a payout on a Sunday', 'treasury-payouts', act('transfer', { at: '2026-12-06T10:00:00Z' }), 'deny');
is('a $5,000.01 payout to a known vendor', 'treasury-payouts', act('transfer', { counterparty: '0x1111111111111111111111111111111111111111', value_usd: 5000.01, at: '2026-12-02T10:00:00Z' }), 'deny');
is('a $25,000.01 payout', 'treasury-payouts', act('transfer', { value_usd: 25000.01, at: '2026-12-02T10:00:00Z' }), 'deny');
is('a $1 payout in business hours', 'treasury-payouts', act('transfer', { at: '2026-12-02T10:00:00Z' }), 'needs_approval');

for (const a of ['swap', 'x402', 'contract_call', 'permit', 'signature']) is(`a ${a}`, 'subscription-payments', act(a), 'deny');
is('a $50.01 charge to the vendor', 'subscription-payments', act('transfer', { counterparty: '0x3333333333333333333333333333333333333333', value_usd: 50.01 }), 'deny');
is('two $30 charges to the vendor in one day', 'subscription-payments', act('transfer', { counterparty: '0x3333333333333333333333333333333333333333', value_usd: 30 }), 'deny', { history: [act('transfer', { counterparty: '0x3333333333333333333333333333333333333333', value_usd: 30, at: '2026-12-02T09:00:00Z' })] });
is('$61 a day in all', 'subscription-payments', act('transfer', { value_usd: 31 }), 'deny', { history: [act('transfer', { value_usd: 30, at: '2026-12-02T09:00:00Z' })] });

for (const a of ['transfer', 'swap', 'x402', 'contract_call', 'permit', 'signature']) for (const v of [0, 0.01, 1000]) is(`a ${a} of $${v}`, 'read-only-research', act(a, { value_usd: v }), 'deny');
is('a zero-value revoke', 'read-only-research', act('revoke', { counterparty: '0x4444444444444444444444444444444444444444', contract: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', method: 'approve(address,uint256)', value_usd: 0 }), 'allow');

for (const c of ['ethereum', 'arbitrum', 'optimism', 'polygon', 'bsc', 'avalanche', 'robinhood']) is(`a transfer on ${c}`, 'team-budget', act('transfer', { chain: c }), 'deny');
is('a signature', 'team-budget', act('signature', { value_usd: 0 }), 'deny');
is('a $250.01 action', 'team-budget', act('transfer', { value_usd: 250.01 }), 'deny');
is('a $50.01 action', 'team-budget', act('transfer', { value_usd: 50.01, agent: 'buyer' }), 'needs_approval');
is('a contract call', 'team-budget', act('contract_call'), 'needs_approval');

for (const a of ['contract_call', 'permit', 'signature']) for (const h of ['22', '02', '06']) is(`a ${a} at ${h}:10 UTC`, 'night-mode', act(a, { value_usd: 0, at: `2026-12-02T${h}:10:00Z` }), 'deny');
is('$100 at 23:00 UTC', 'night-mode', act('transfer', { value_usd: 100, at: '2026-12-02T23:00:00Z' }), 'deny');
is('a $1 swap at 23:00 UTC', 'night-mode', act('swap', { at: '2026-12-02T23:00:00Z' }), 'needs_approval');
is('a $1 swap at 16:00 UTC on a weekday', 'night-mode', act('swap'), 'allow');
is('a $1 transfer on a Saturday afternoon', 'night-mode', act('transfer', { at: '2026-12-05T16:00:00Z' }), 'needs_approval');

for (const a of ['permit', 'signature']) is(`a ${a}`, 'screening-strict', act(a, { value_usd: 0 }), 'deny');
is('an x402 call without index facts', 'screening-strict', act('x402', { value_usd: 0.05, x402_index: undefined }), 'deny');
for (const [label, f] of [['unlisted', { listed: false, age_days: 400 }], ['a changed pay-to', { ...CLEAN, pay_to_matches: false }], ['a 30-day-old pay-to', { ...CLEAN, age_days: 30 }], ['flagged text', { ...CLEAN, flags: ['pattern-secret-phrase'] }]]) is(`an x402 call, ${label}`, 'screening-strict', act('x402', { value_usd: 0.05, x402_index: f }), 'deny');
is('an MPP charge', 'screening-strict', act('x402', { value_usd: 0.05, protocol: 'mpp' }), 'deny');
is('a clean x402 call', 'screening-strict', act('x402', { value_usd: 0.05 }), 'allow');
atLeast('a 1-cent transfer', 'screening-strict', act('transfer', { value_usd: 0.01 }), 'needs_approval');
atLeast('a contract call', 'screening-strict', act('contract_call'), 'needs_approval');

for (const c of ['ethereum', 'base', 'arbitrum', 'optimism', 'polygon', 'bsc', 'avalanche', 'robinhood']) for (const a of ['transfer', 'x402', 'swap']) is(`a ${a} on ${c}`, 'testnet-only', act(a, { chain: c, value_usd: 0.01 }), 'deny');
is('a $1 transfer on Base Sepolia', 'testnet-only', act('transfer', { chain: 'base-sepolia' }), 'allow');

/* ---------------- version 2 templates: the allow-lists, agents, monthly caps and time zones they gained ---------------- */
const USDC_B = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', WETH_B = '0x4200000000000000000000000000000000000006';
for (const n of ['x402-api-consumer', 'dex-trader', 'treasury-payouts', 'subscription-payments', 'team-budget', 'night-mode']) check(`${n}: a version 2 template`, doc[n].version === 2);
for (const h of ['api.other-example.com', 'example-weather.com', 'api.example-data.com.evil.io', 'äpi.example-data.com']) is(`an x402 call to ${h} (not on the list)`, 'x402-api-consumer', act('x402', { value_usd: 0.05, counterparty: h }), 'deny');
is('an x402 call to a listed weather subdomain', 'x402-api-consumer', act('x402', { value_usd: 0.05, counterparty: 'eu.example-weather.com' }), 'allow');
is('a swap between two listed tokens (by address)', 'dex-trader', act('swap', { asset: [USDC_B, 'usdc', WETH_B, 'weth'] }), 'allow');
is('a swap into an unlisted token address', 'dex-trader', act('swap', { asset: [USDC_B, 'usdc', '0x1234567890123456789012345678901234567890', 'weth'] }), 'deny');
is('a swap whose tokens are named by symbol only (unknown addresses: fail closed)', 'dex-trader', act('swap', { asset: ['usdc', 'weth'] }), 'deny');
is('a payout to an address off the list', 'treasury-payouts', act('transfer', { counterparty: '0x9999999999999999999999999999999999999999', at: '2026-12-02T10:00:00Z' }), 'deny');
is('a payout to a listed vendor that also pays a stranger', 'treasury-payouts', act('transfer', { parties: ['0x2222222222222222222222222222222222222222', '0x9999999999999999999999999999999999999999'], at: '2026-12-02T10:00:00Z' }), 'deny');
is('a second vendor charge on the last day of the month', 'subscription-payments', act('transfer', { counterparty: '0x3333333333333333333333333333333333333333', value_usd: 29, at: '2026-12-31T22:00:00Z' }), 'deny', { history: [act('transfer', { counterparty: '0x3333333333333333333333333333333333333333', value_usd: 29, at: '2026-12-01T09:00:00Z' })] });
is('the vendor charge of the next month', 'subscription-payments', act('transfer', { counterparty: '0x3333333333333333333333333333333333333333', value_usd: 29, at: '2027-01-01T09:00:00Z' }), 'allow', { history: [act('transfer', { counterparty: '0x3333333333333333333333333333333333333333', value_usd: 29, at: '2026-12-31T09:00:00Z' })] });
is('a leap-day charge after a February charge', 'subscription-payments', act('transfer', { counterparty: '0x3333333333333333333333333333333333333333', value_usd: 29, at: '2028-02-29T09:00:00Z' }), 'deny', { history: [act('transfer', { counterparty: '0x3333333333333333333333333333333333333333', value_usd: 29, at: '2028-02-01T09:00:00Z' })] });
is('an x402 call by the trader', 'team-budget', act('x402', { agent: 'trader' }), 'deny');
is('an x402 call by the buyer', 'team-budget', act('x402', { agent: 'buyer' }), 'allow');
is('a swap by the buyer', 'team-budget', act('swap', { agent: 'buyer' }), 'deny');
is('a $1 transfer by the research agent', 'team-budget', act('transfer', { agent: 'research' }), 'deny');
is('a $1 transfer with no agent stated (fail closed)', 'team-budget', act('transfer'), 'deny');
is('a contract call at 22:30 London in summer (21:30 UTC)', 'night-mode', act('contract_call', { at: '2026-07-01T21:30:00Z' }), 'deny');
is('a contract call at 07:30 London in summer (06:30 UTC)', 'night-mode', act('contract_call', { at: '2026-07-02T06:30:00Z' }), 'allow');
is('a contract call at 06:30 London in winter (06:30 UTC)', 'night-mode', act('contract_call', { at: '2026-12-02T06:30:00Z' }), 'deny');

/* ---------------- replay over a synthetic ledger (written by a separate process; replay must not change a byte) ---------------- */
{
  const rd = path.join(dir, 'replay');
  fs.mkdirSync(rd);
  const renv = { LEEWAY_LEDGER: path.join(rd, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(rd, 'ledger.jsonl'), LEEWAY_GRANTS: path.join(rd, 'grants.json'), LEEWAY_SESSIONS: path.join(rd, 'sessions.json'), LEEWAY_APPROVALS: path.join(rd, 'approvals.json'), LEEWAY_POLICY_FILE: '' };
  // Monday 2026-11-02 (UTC)
  const seed = `
    const { record } = await import(${JSON.stringify(new URL('../src/policy.js', import.meta.url).href)});
    const t = (s) => Date.parse(s);
    const ix = { status: 'ok', listed: true, pay_to_matches: true, uptime_7d: 0.99, age_days: 400, flags: [] };
    record({ valueUsd: 0.05, counterparty: 'api.example-data.com', memo: 'x402 api.example-data.com 0x1', policy: { action: { type: 'x402', chain: 'base', assets: ['usdc'], protocol: 'x402', x402Index: ix } }, now: t('2026-11-02T10:00:00Z') });
    record({ valueUsd: 0.3, counterparty: 'api.example-data.com', memo: 'x402 api.example-data.com 0x2', policy: { action: { type: 'x402', chain: 'base', assets: ['usdc'], protocol: 'x402', x402Index: ix } }, now: t('2026-11-02T10:05:00Z') });
    record({ valueUsd: 0.05, counterparty: 'api.unknown-example.com', memo: 'x402 api.unknown-example.com 0x3', policy: { action: { type: 'x402', chain: 'base', assets: ['usdc'], protocol: 'x402' } }, now: t('2026-11-02T10:10:00Z') });
    record({ valueUsd: 1, counterparty: '0x1111111111111111111111111111111111111111', memo: 'tx 0xa on base-sepolia', policy: { action: { type: 'transfer', chain: 'base-sepolia', assets: ['native', 'eth'] } }, now: t('2026-11-02T11:00:00Z') });
    record({ valueUsd: 1200, counterparty: '0x1111111111111111111111111111111111111111', memo: 'tx 0xb on base', policy: { action: { type: 'transfer', chain: 'base', assets: ['0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', 'usdc'], contract: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', method: '0xa9059cbb' } }, now: t('2026-11-02T12:00:00Z') });
    record({ valueUsd: 40, counterparty: 'kyberswap', memo: 'swap 0xc on base', policy: { action: { type: 'swap', chain: 'base', assets: ['0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', 'usdc', '0x4200000000000000000000000000000000000006', 'weth'], slippageBps: 30 } }, now: t('2026-11-02T15:00:00Z') });
    record({ valueUsd: 50, counterparty: 'kyberswap', memo: 'swap 0xd on robinhood', policy: { action: { type: 'swap', chain: 'robinhood', assets: ['usdc', '0x322f0929c4625ed5bad873c95208d54e1c003b2d', 'tsla'], slippageBps: 20 } }, now: t('2026-11-02T16:00:00Z') });
    record({ valueUsd: 50, counterparty: 'kyberswap', memo: 'swap 0xe on robinhood', policy: { action: { type: 'swap', chain: 'robinhood', assets: ['usdc', 'tsla'], slippageBps: 20 } }, now: t('2026-11-02T22:00:00Z') });
    record({ valueUsd: 150, counterparty: '0x9999999999999999999999999999999999999999', memo: 'tx 0xf on ethereum', policy: { action: { type: 'transfer', chain: 'ethereum', assets: ['usdc'] } }, now: t('2026-11-02T23:30:00Z') });
    record({ valueUsd: 20, counterparty: 'kyberswap', memo: 'swap 0x10 on base', now: t('2026-11-02T13:00:00Z') });
  `;
  const seeded = spawnSync(process.execPath, ['--input-type=module', '-e', seed], { cwd: root, encoding: 'utf8', env: { ...baseEnv, ...renv } });
  check('synthetic ledger written (10 spends)', seeded.status === 0 && fs.readFileSync(renv.LEEWAY_LEDGER_LOG, 'utf8').trim().split('\n').length === 10, seeded.stderr.slice(0, 300));
  const snapshot = () => Object.fromEntries(fs.readdirSync(rd).sort().map((f) => [f, crypto.createHash('sha256').update(fs.readFileSync(path.join(rd, f))).digest('hex')]));
  const before = snapshot();
  // [allow, needs_approval, deny] each template would have given these 10 spends (re-evaluated as if the environment allowed them)
  const WANT = {
    'x402-api-consumer': [1, 1, 8], // the clean 5-cent call passes; 30 cents is over known-apis; the call to a host not on the list is refused; transfers and swaps are refused
    'dex-trader': [2, 0, 8], // the $40 Base swap passes, and so does the swap recorded before 0.9 (no action context: replay matches it strictly, so the slippage rules do not apply)
    'robinhood-stock-trader': [1, 0, 9], // the 16:00 TSLA token trade passes; 22:00 is outside the session; the rest is not a Robinhood Chain swap
    'treasury-payouts': [0, 1, 9], // the vendor payout at 12:00 goes to the approvers; the testnet one, the night one and everything not a transfer are refused
    'subscription-payments': [0, 0, 10], // no vendor payment in this ledger: the $1,200 transfer is over the daily cap, the rest is the wrong chain or not a transfer
    'read-only-research': [0, 0, 10], // everything
    'team-budget': [1, 0, 9], // replayed in single-agent mode (_single): x402 is the buyer's and swaps the trader's, so both are refused; the testnet transfer passes; $1,200 is refused, and with it in the day's history every later spend is over the $500 team ceiling
    'night-mode': [8, 1, 1], // daytime spends pass; the 22:00 swap asks; the $150 transfer at 23:30 is refused
    'screening-strict': [6, 3, 1], // the two calls with clean index facts and the four swaps pass (swaps are left to the environment); the three transfers ask; the call without facts is refused
    'testnet-only': [1, 0, 9], // only the Base Sepolia transfer
    'trading-guard': [1, 0, 9], // the $40 USDC to WETH swap passes; the swap recorded before 0.9 is over the $150 all-swaps ceiling (the day's ledger already has $140 of swaps, the Robinhood ones included); the rest is not a Base swap
  };
  for (const n of NAMES) {
    const r = cli(['replay', '--policy', path.join(TPL, n, 'leeway.policy.json'), '--json'], { env: renv });
    let j = null;
    try { j = JSON.parse(r.stdout); } catch { /* reported below */ }
    const got = j ? [j.summary.allow, j.summary.needs_approval, j.summary.deny] : null;
    check(`${n}: policy replay over the synthetic ledger → exit 0, chain intact, 10 spends, allow/park/deny ${WANT[n].join('/')}`, r.status === 0 && j && j.ledger.chain_ok === true && j.summary.entries === 10 && JSON.stringify(got) === JSON.stringify(WANT[n]), got ? got.join('/') : r.stderr.slice(0, 300));
  }
  check('replay touched no state file (byte for byte)', JSON.stringify(snapshot()) === JSON.stringify(before));
}

/* ---------------- policy templates / policy init ---------------- */
{
  const l = cli(['templates']);
  check('policy templates → exit 0, every template listed with its rule count, starting-point wording', l.status === 0 && NAMES.every((n) => new RegExp(`^  ${n}\\s+${doc[n].rules.length} rules  \\S`, 'm').test(l.stdout)) && /starting points, not compliance or legal advice/.test(l.stdout), l.stdout.slice(0, 400));
  const lj = cli(['templates', '--json']);
  let arr = null;
  try { arr = JSON.parse(lj.stdout); } catch { /* reported below */ }
  check('policy templates --json: names, descriptions, rule counts and the canonical sha256', lj.status === 0 && Array.isArray(arr) && arr.length === NAMES.length && arr.every((t, i) => t.name === NAMES[i] && t.sha256 === doc[t.name].sha256 && t.rules === doc[t.name].rules.length));

  const w = path.join(dir, 'work');
  fs.mkdirSync(w);
  const r = cli(['init', '--template', 'x402-api-consumer'], { cwd: w });
  const pOut = path.join(w, 'leeway.policy.json'), cOut = path.join(w, 'policy-tests', 'x402-api-consumer', 'cases.json');
  check('policy init --template: exit 0, copies the policy and its cases byte for byte', r.status === 0 && fs.readFileSync(pOut, 'utf8') === fs.readFileSync(path.join(TPL, 'x402-api-consumer', 'leeway.policy.json'), 'utf8') && fs.readFileSync(cOut, 'utf8') === fs.readFileSync(path.join(TPL, 'x402-api-consumer', 'cases.json'), 'utf8'), r.stderr + r.stdout.slice(0, 200));
  check('policy init: says it is a starting point and prints the next steps', /starting point, not compliance or legal advice/.test(r.stdout) && /policy test .*policy-tests.x402-api-consumer --policy leeway\.policy\.json/.test(r.stdout) && /LEEWAY_POLICY_FILE=/.test(r.stdout));
  if (process.platform !== 'win32') check('policy init: files are mode 600', (fs.statSync(pOut).mode & 0o077) === 0 && (fs.statSync(cOut).mode & 0o077) === 0);
  const ct = cli(['test', path.join(w, 'policy-tests', 'x402-api-consumer'), '--policy', pOut]);
  check('the copied policy passes the copied cases', ct.status === 0 && /all 25 policy cases passed/.test(ct.stdout), ct.stdout.slice(-200));
  fs.writeFileSync(pOut, '{"version":1,"rules":[]}');
  const again = cli(['init', '--template', 'dex-trader'], { cwd: w });
  check('policy init refuses to overwrite an existing leeway.policy.json (exit 1, file unchanged, nothing else written)', again.status === 1 && /refusing to overwrite/.test(again.stderr) && fs.readFileSync(pOut, 'utf8') === '{"version":1,"rules":[]}' && !fs.existsSync(path.join(w, 'policy-tests', 'dex-trader')), again.stderr);
  const w2 = path.join(dir, 'work2');
  fs.mkdirSync(path.join(w2, 'policy-tests', 'dex-trader'), { recursive: true });
  fs.writeFileSync(path.join(w2, 'policy-tests', 'dex-trader', 'cases.json'), '[]');
  const casesOnly = cli(['init', '--template', 'dex-trader', '--dir', w2]);
  check('policy init refuses when only the cases file exists, and writes no policy then', casesOnly.status === 1 && !fs.existsSync(path.join(w2, 'leeway.policy.json')) && fs.readFileSync(path.join(w2, 'policy-tests', 'dex-trader', 'cases.json'), 'utf8') === '[]', casesOnly.stderr);
  const w3 = path.join(dir, 'work3');
  fs.mkdirSync(w3);
  const viaDir = cli(['init', '--template', 'testnet-only', '--dir', w3]);
  check('policy init --dir <dir> writes there', viaDir.status === 0 && fs.existsSync(path.join(w3, 'leeway.policy.json')) && fs.existsSync(path.join(w3, 'policy-tests', 'testnet-only', 'cases.json')));
  check('policy init: an unknown template → exit 2, listing the available ones', (() => { const x = cli(['init', '--template', 'nope'], { cwd: w3 }); return x.status === 2 && /unknown template "nope"; available: dex-trader/.test(x.stderr); })());
  for (const bad of ['../x402-api-consumer', '..', 'x402-api-consumer/../dex-trader', 'X402-API-CONSUMER', 'templates']) {
    const x = cli(['init', '--template', bad, '--dir', path.join(dir, 'empty-' + crypto.randomBytes(3).toString('hex'))]);
    check(`policy init --template "${bad}" is refused (exit 2) and is never used as a path`, x.status === 2, x.stderr.slice(0, 120));
  }
  check('policy init without --template → exit 2 (usage)', cli(['init'], { cwd: w3 }).status === 2);
  check('policy init --dir that does not exist → exit 2', cli(['init', '--template', 'dex-trader', '--dir', path.join(dir, 'missing')]).status === 2);
  check('policy with an unknown subcommand prints a usage naming templates and init', (() => { const x = cli(['bogus']); return x.status === 2 && /policy templates/.test(x.stderr) && /policy init --template/.test(x.stderr); })());
}

/* ---------------- fixture input: protocol ---------------- */
{
  const t = path.join(dir, 'proto');
  fs.mkdirSync(t);
  fs.copyFileSync(path.join(TPL, 'x402-api-consumer', 'leeway.policy.json'), path.join(t, 'leeway.policy.json'));
  const one = (input, expect) => { fs.writeFileSync(path.join(t, 'case.json'), JSON.stringify({ input, expect })); return cli(['test', t]); };
  const base = { action: 'x402', chain: 'base', counterparty: 'api.example-data.com', value_usd: 0.05, at: AT, x402_index: CLEAN };
  check('fixture protocol x402: an MPP rule does not match', one({ ...base, protocol: 'x402' }, { decision: 'allow' }).status === 0);
  check('fixture protocol mpp: the MPP rule matches', one({ ...base, protocol: 'mpp' }, { decision: 'needs_approval', rules: ['known-apis', 'per-call-cap', 'daily-ceiling', 'mpp-asks'] }).status === 0);
  check('fixture without protocol: the MPP rule matches fail closed', one(base, { decision: 'needs_approval' }).status === 0);
  check('fixture protocol on a transfer → invalid case (exit 2)', one({ action: 'transfer', chain: 'base', value_usd: 1, protocol: 'x402' }, { decision: 'deny' }).status === 2);
  check('fixture protocol "foo" → invalid case (exit 2)', one({ ...base, protocol: 'foo' }, { decision: 'deny' }).status === 2);
}

/* ---------------- a template as the policy file in force: tools/list counts unchanged, decisions follow it ---------------- */
for (const [profile, n, count] of [['readonly', 'read-only-research', 26], ['payments', 'x402-api-consumer', 32], ['full', 'dex-trader', 36]]) {
  const sd = path.join(dir, `srv-${profile}`);
  fs.mkdirSync(sd);
  const pf = path.join(sd, 'leeway.policy.json');
  fs.copyFileSync(path.join(TPL, n, 'leeway.policy.json'), pf);
  const senv = { ...baseEnv, LEEWAY_PROFILE: profile, LEEWAY_POLICY_FILE: pf, LEEWAY_LEDGER: path.join(sd, 'l.json'), LEEWAY_LEDGER_LOG: path.join(sd, 'l.jsonl'), LEEWAY_GRANTS: path.join(sd, 'g.json'), LEEWAY_SESSIONS: path.join(sd, 's.json'), LEEWAY_APPROVALS: path.join(sd, 'a.json') };
  const client = new Client({ name: 'ptpl-test', version: '0.0.1' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(root, 'src', 'index.js')], cwd: root, env: senv, stderr: 'ignore' }));
  const { tools } = await client.listTools();
  check(`${profile} profile with template ${n} in force: ${count} tools`, tools.length === count, String(tools.length));
  const ex = JSON.parse((await client.callTool({ name: 'policy_explain', arguments: { action: 'transfer', value_usd: 5, chain: 'base', counterparty: '0x2222222222222222222222222222222222222222' } })).content[0].text);
  check(`${profile}: policy_explain refuses a transfer under ${n}, naming the template's rule`, ex.decision === 'deny' && ex.policy_file?.matched?.includes({ 'read-only-research': 'no-spending', 'x402-api-consumer': 'x402-only', 'dex-trader': 'swaps-only' }[n]), JSON.stringify(ex.policy_file?.matched));
  await client.close();
}

fs.rmSync(dir, { recursive: true, force: true });
console.log(failed ? `\n${failed} check(s) failed, ${passed} passed` : `\nall ${passed} policy template checks passed`);
process.exit(failed ? 1 : 0);
