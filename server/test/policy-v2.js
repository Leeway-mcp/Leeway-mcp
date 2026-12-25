// Policy file version 2 (leeway.policy.json): versioning (version 1 files unchanged, version 2 keys refused in them,
// unknown keys explained), list membership (in / not_in) with the engine's normalisation, the merchant and agent
// conditions, local time windows in IANA zones (DST: a skipped and a repeated hour), weekly and monthly budgets
// (calendar and rolling, per counterparty and per agent, month boundaries, a leap day), fail closed on missing data,
// parallel reservations against weekly and monthly budgets under the ledger lock (two processes), replay equal to the
// live decisions, and random version 2 files that never widen what the environment allows. Offline.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const examples = path.resolve(root, '..', 'examples', 'policies');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-pv2-'));
const write = (name, obj) => { const f = path.join(dir, name); fs.writeFileSync(f, typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2)); return f; };
const stateEnv = (d) => ({ LEEWAY_LEDGER: path.join(d, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(d, 'ledger.jsonl'), LEEWAY_GRANTS: path.join(d, 'grants.json'), LEEWAY_SESSIONS: path.join(d, 'sessions.json'), LEEWAY_APPROVALS: path.join(d, 'approvals.json') });
Object.assign(process.env, {
  LEEWAY_CONFIG: 'none', LEEWAY_POLICY_FILE: '', LEEWAY_X402_INDEX: '',
  ...stateEnv(dir),
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_OWNER_PUBKEY: '',
  LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '1',
  LEEWAY_MAX_TX_PER_HOUR: '100000', LEEWAY_MAX_MICRO_PER_HOUR: '100000', LEEWAY_REQUIRE_APPROVAL: 'true',
  LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: 'bad.example', LEEWAY_COUNTERPARTY_LIMITS: '',
  LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_APPROVAL_WEBHOOK: '',
  LEEWAY_AGENT_KEY: '', LEEWAY_AGENT_KEY_FILE: path.join(dir, 'none.json'),
});
for (const k of ['LEEWAY_PROFILE', 'LEEWAY_TOOLS', 'LEEWAY_AGENTS_FILE', 'LEEWAY_AGENTS', 'LEEWAY_AGENT_ID', 'LEEWAY_GRANT_MAX_HOURS', 'LEEWAY_GRANT_MAX_USD', 'LEEWAY_SESSION_DAILY_CAP_USD', 'LEEWAY_RADAR_PAUSE_ON']) delete process.env[k];
const baseEnv = { ...process.env };

const PF = await import('../src/policyfile.js');
const { parsePolicy, validatePolicy, loadPolicyFile, applyRules, matchRule, rank, canonicalJson, localTime, historyDays, entryContext, EFFECTS, SINGLE_AGENT, POLICY_VERSION } = PF;
const { fixtureInput, replayEntries } = await import('../src/policycli.js');
const P = await import('../src/policy.js');
const { evaluate, record, createGrant, readLedgerSpends } = P;

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { const x = String(extra).replace(/\s*\n\s*/g, ' | ').slice(0, 400); console.log(`${cond ? '✓' : '✕'} ${name}${x ? `  · ${x}` : ''}`); if (cond) passed++; else failed++; };
const v2 = (rules, extra = {}) => ({ version: 2, rules, ...extra });
const errsOf = (raw) => validatePolicy(raw).errors.join(' | ');
const rejects = (label, raw, re) => { const p = validatePolicy(raw); check(`refused: ${label}`, !p.doc && re.test(p.errors.join(' | ')), p.errors.join(' | ').slice(0, 200)); };
const one = (when, effect = 'deny', budget) => { const p = validatePolicy(v2([{ name: 'r', effect, when, ...(budget && { budget }) }])); if (!p.doc) throw new Error(p.errors.join('; ')); return p.doc; };
const at = (s) => Date.parse(s);
const hit = (when, input, o = {}) => matchRule(one(when, o.effect ?? 'deny').rules[0], input, o).matched;
const deny = (doc, input, history = []) => applyRules(doc, input, { base: 'allow', history }).decision;
const PAY_TO = '0x2222222222222222222222222222222222222222';
const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const WETH = '0x4200000000000000000000000000000000000006';

/* ---------------- versions ---------------- */
check('the newest policy file version is 2', POLICY_VERSION === 2);
{
  // sha256 of these version 1 files under the engine before version 2 (commit ef6e2fc): unchanged, byte for byte
  // (1.3.0 added gnosis, celo and mode to six of them: their pins were recomputed with the ef6e2fc engine and the 1.3.0
  // chain table, and equal what this engine computes; the release after 1.9.0 added hyperevm and elysium to the same six,
  // elysium-testnet to three of them, polygon-amoy to x402-api-agent and Elysium testnet to the testnet-only rule's
  // description: those pins were recomputed the same way, with the ef6e2fc engine and this chain table, and equal what
  // this engine computes; the ef6e2fc engine also reproduces every earlier pin from the files before the change;
  // team-treasury.json's stablecoins-only description was reworded in 1.9.1, its pin recomputed with this engine)
  const V1 = { 'conservative.json': '0c16c486d05c0c62e3e2fcb562f135f441b7ed26443882395aea5388c53302fe', 'team-treasury.json': '25430adc366ac145a7a2145465bf5d2045f9597e6876af3e85549fa586e896f7', 'trading-agent.json': 'afc2635fc51e7ae52fc9f1019ba09d0cd482f7134088ba17485b40345e2a2168', 'x402-api-agent.json': 'c1cefd98e14ba0809cb1733c60167e6a1ad10552ffb6e6052d4e04b3a3f89598', 'templates/read-only-research/leeway.policy.json': '3e5852c1ec2c8257c13716c45b11c9ae2572b9544aede20e45dfa39ddb3adbca', 'templates/robinhood-stock-trader/leeway.policy.json': '16be5caec666e012d151bfb79ca254543d3fe2d396ec82031aa61da800dfd5b8', 'templates/screening-strict/leeway.policy.json': 'e24278292c37b3553f0bf6d4c25d07c284a81763856d594a63167d5e77c79ccf', 'templates/testnet-only/leeway.policy.json': '7392ec621e48256c11c773569b30535e4cfcb9ffc85e90405f43bd86459ccf8f' };
  for (const [f, sha] of Object.entries(V1)) {
    const p = loadPolicyFile(path.join(examples, f));
    check(`version 1 file ${f}: still loads, version 1, the same sha256 as before version 2`, p.doc?.version === 1 && p.doc.sha256 === sha, p.doc?.sha256 ?? p.errors.join('; '));
  }
}
rejects('version 3 (not defined yet)', { version: 3, rules: [] }, /"version" must be 1 or 2/);
rejects('version "2" as a string', { version: '2', rules: [] }, /"version" must be 1 or 2/);
for (const [label, rule, re] of [
  ['agent in a version 1 file', { name: 'a', effect: 'deny', when: { agent: 'buyer' } }, /condition "agent" needs "version": 2 \(this file says version 1/],
  ['merchant in a version 1 file', { name: 'a', effect: 'deny', when: { merchant: 'api.example.com' } }, /condition "merchant" needs "version": 2/],
  ['hours + tz in a version 1 file', { name: 'a', effect: 'deny', when: { hours: { from: 1, to: 2 }, tz: 'Europe/Berlin' } }, /condition "hours" needs "version": 2.*condition "tz" needs "version": 2/],
  ['not_in in a version 1 file', { name: 'a', effect: 'deny', when: { chain: { not_in: ['base'] } } }, /\{ "in" \/ "not_in" \} needs "version": 2/],
  ['monthly_usd in a version 1 file', { name: 'a', effect: 'allow', budget: { monthly_usd: 5 } }, /"monthly_usd" needs "version": 2/],
]) rejects(label, { version: 1, rules: [rule] }, re);
rejects('a misspelt condition, with a suggestion', v2([{ name: 'a', effect: 'deny', when: { merchnt: 'api.example.com' } }]), /unknown condition "merchnt" \(did you mean "merchant"\?\); known: chain, action/);
rejects('a misspelt list key, with a suggestion', v2([{ name: 'a', effect: 'deny', when: { chain: { notin: ['base'] } } }]), /unknown key "notin" \(did you mean "not_in"\?\)/);
rejects('a misspelt budget key, with a suggestion', v2([{ name: 'a', effect: 'allow', budget: { montly_usd: 5 } }]), /unknown key "montly_usd" \(did you mean "monthly_usd"\?\)/);
rejects('a misspelt top-level key, with a suggestion', { version: 2, rules: [], rule: [] }, /unknown top-level key "rule" \(did you mean "rules"\?\)/);
rejects('an unknown condition far from any name (no guess, the list instead)', v2([{ name: 'a', effect: 'deny', when: { reputation: 'flagged' } }]), /unknown condition "reputation"; known: /);
rejects('an empty { }', v2([{ name: 'a', effect: 'deny', when: { chain: {} } }]), /give "in", "not_in" or both/);
rejects('an empty not_in list', v2([{ name: 'a', effect: 'deny', when: { chain: { not_in: [] } } }]), /empty list never matches/);
rejects('an unknown chain inside not_in (a typo would refuse everything)', v2([{ name: 'a', effect: 'deny', when: { chain: { not_in: ['bse'] } } }]), /not_in entry "bse" is invalid: unknown chain/);
{
  // policy check through the CLI explains the same
  const f = write('typo.json', v2([{ name: 'a', effect: 'deny', when: { agnet: 'buyer' } }]));
  const r = spawnSync(process.execPath, ['src/index.js', 'policy', 'check', '--policy', f], { cwd: root, encoding: 'utf8', env: baseEnv, timeout: 60000 });
  check('policy check: an unknown condition → exit 1, "did you mean" and the known names (fail closed)', r.status === 1 && /unknown condition "agnet" \(did you mean "agent"\?\)/.test(r.stderr), r.stderr.slice(0, 300));
  const g = write('v1agent.json', { version: 1, rules: [{ name: 'a', effect: 'deny', when: { agent: 'buyer' } }] });
  const r1 = spawnSync(process.execPath, ['src/index.js', 'policy', 'check', '--policy', g], { cwd: root, encoding: 'utf8', env: baseEnv, timeout: 60000 });
  check('policy check: a version 2 condition in a version 1 file → exit 1 naming the version it needs', r1.status === 1 && /needs "version": 2/.test(r1.stderr), r1.stderr.slice(0, 300));
  const ok = write('ok2.json', v2([{ name: 'apis', effect: 'deny', when: { action: 'x402', merchant: { not_in: ['API.Example.com:443', '*.example-weather.com'] } } }, { name: 'buyer-month', effect: 'allow', when: { agent: 'buyer' }, budget: { monthly_usd: 30, per: 'counterparty', over: 'deny' } }, { name: 'night', effect: 'needs_approval', when: { hours: { from: '22:30', to: 7 }, tz: 'europe/berlin' } }]));
  const r2 = spawnSync(process.execPath, ['src/index.js', 'policy', 'check', '--policy', ok], { cwd: root, encoding: 'utf8', env: baseEnv, timeout: 60000 });
  check('policy check: a version 2 file → exit 0, version 2, the new conditions described', r2.status === 0 && /valid · version 2 · 3 rules/.test(r2.stdout) && /apis: when action x402 and merchant not in \*\.example-weather\.com\|api\.example\.com → deny/.test(r2.stdout) && /buyer-month: when agent buyer → allow · budget \$30\/month per counterparty, then deny/.test(r2.stdout) && /night: when 22:30-07:00 Europe\/Berlin → needs_approval/.test(r2.stdout), r2.stdout.slice(0, 600) + r2.stderr);
}

/* ---------------- list membership: normalisation ---------------- */
{
  const a = validatePolicy(v2([{ name: 'n', effect: 'deny', when: { counterparty: { not_in: ['API.Example.com.', 'bücher.example', '0xAbCdEf0000000000000000000000000000000001'] }, merchant: { not_in: ['Shop.Example:443', '*.Example-Weather.com'] }, asset: { not_in: ['USDC', '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', 'native'] }, chain: { in: ['Base', 'base'], not_in: 'Base-Sepolia' }, agent: { not_in: ['Buyer', '_single'] } } }]));
  const b = validatePolicy(v2([{ name: 'n', effect: 'deny', when: { agent: { not_in: ['_single', 'buyer'] }, chain: { not_in: ['base-sepolia'], in: 'base' }, asset: { not_in: ['native', USDC, 'usdc'] }, merchant: { not_in: ['*.example-weather.com', 'shop.example'] }, counterparty: { not_in: ['0xabcdef0000000000000000000000000000000001', 'xn--bcher-kva.example', 'api.example.com'] } } }]));
  check('not_in: case, IDN (punycode), trailing dots, checksummed addresses, :443 and order do not change the sha256', a.doc && b.doc && a.doc.sha256 === b.doc.sha256, `${a.errors.join(';')} ${b.errors.join(';')}`);
  const w = a.doc.rules[0].when;
  check('not_in: stored canonical (hosts punycode and lower case, addresses lower case, merchant without :443)', w.counterparty.not_in.includes('xn--bcher-kva.example') && w.counterparty.not_in.includes('0xabcdef0000000000000000000000000000000001') && w.merchant.not_in.includes('shop.example') && w.asset.not_in.includes(USDC) && w.chain.in[0] === 'base');
  const plain = validatePolicy(v2([{ name: 'n', effect: 'deny', when: { chain: { in: ['base'] } } }])).doc, list = validatePolicy(v2([{ name: 'n', effect: 'deny', when: { chain: ['base'] } }])).doc;
  check('{ "in": [...] } alone is the plain list (one canonical form, one sha256)', plain.sha256 === list.sha256 && Array.isArray(plain.rules[0].when.chain));
}
rejects('a merchant with a non-default port (a merchant is its host)', v2([{ name: 'a', effect: 'deny', when: { merchant: { not_in: ['api.example.com:8443'] } } }]), /port other than 443/);
rejects('a merchant that is an address', v2([{ name: 'a', effect: 'deny', when: { merchant: PAY_TO } }]), /merchant host/);
rejects('a merchant wildcard on a public suffix', v2([{ name: 'a', effect: 'deny', when: { merchant: { not_in: ['*.co.uk'] } } }]), /public suffix|two labels/);
rejects('an agent id with capitals and spaces is lower-cased, but punctuation is refused', v2([{ name: 'a', effect: 'deny', when: { agent: 'buy er!' } }]), /expected an agent id/);
rejects('an agent id longer than 32 characters', v2([{ name: 'a', effect: 'deny', when: { agent: 'a'.repeat(33) } }]), /expected an agent id/);

/* ---------------- list membership: matching ---------------- */
const X = { type: 'x402', chain: 'base', assets: ['usdc', USDC], counterparty: 'api.example.com', parties: [PAY_TO], agent: SINGLE_AGENT, valueUsd: 0.05, at: at('2026-12-02T10:30:00Z'), protocol: 'x402' };
const T = { type: 'transfer', chain: 'base', assets: [USDC, 'usdc'], contract: USDC, method: '0xa9059cbb', counterparty: '0x1111111111111111111111111111111111111111', parties: ['0x1111111111111111111111111111111111111111'], agent: SINGLE_AGENT, valueUsd: 100, at: at('2026-12-02T10:30:00Z') };
const S = { type: 'swap', chain: 'base', assets: [USDC, 'usdc', WETH, 'weth'], counterparty: 'kyberswap', parties: [], agent: SINGLE_AGENT, valueUsd: 50, slippageBps: 30, at: at('2026-12-02T10:30:00Z') };
check('merchant not_in: a listed host does not match, an unlisted one does', !hit({ merchant: { not_in: ['api.example.com'] } }, X) && hit({ merchant: { not_in: ['other.example'] } }, X));
check('merchant not_in: a "*." pattern covers subdomains, not the apex or lookalikes', !hit({ merchant: { not_in: ['*.example.com'] } }, X) && hit({ merchant: { not_in: ['*.example.com'] } }, { ...X, counterparty: 'example.com' }) && hit({ merchant: { not_in: ['*.example.com'] } }, { ...X, counterparty: 'evilexample.com' }));
check('merchant: tests the merchant host only, never the pay-to address (counterparty would)', !hit({ merchant: { not_in: ['api.example.com'] } }, X) && hit({ counterparty: { not_in: ['api.example.com'] } }, X) && !hit({ counterparty: { not_in: ['api.example.com', PAY_TO] } }, X));
check('merchant: does not apply to a transfer (absent by nature), even fail closed', !hit({ merchant: { not_in: ['api.example.com'] } }, T, { failClosed: true }));
check('merchant: an action of unknown type fails closed (deny rules match)', hit({ merchant: { not_in: ['api.example.com'] } }, { ...X, type: undefined }, { failClosed: true }) && !hit({ merchant: { not_in: ['api.example.com'] } }, { ...X, type: undefined }));
check('merchant in: plain list, same matching as counterparty hosts', hit({ merchant: ['api.example.com'] }, X) && !hit({ merchant: ['other.example'] }, X));
check('counterparty not_in: a payout to a listed recipient does not match, to anyone else does', !hit({ counterparty: { not_in: [T.counterparty] } }, T) && hit({ counterparty: { not_in: [PAY_TO] } }, T));
check('counterparty not_in: every party must be listed (a batch with one stranger matches)', hit({ counterparty: { not_in: [T.counterparty] } }, { ...T, parties: [T.counterparty, '0x9999999999999999999999999999999999999999'] }));
check('counterparty not_in: an action without any counterparty fails closed', hit({ counterparty: { not_in: [T.counterparty] } }, { ...T, counterparty: '', parties: [] }, { failClosed: true }) && !hit({ counterparty: { not_in: [T.counterparty] } }, { ...T, counterparty: '', parties: [] }));
check('counterparty in + not_in together (AND): inside *.example.com and not evil.example.com', hit({ counterparty: { in: ['*.example.com'], not_in: ['evil.example.com'] } }, { ...X, parties: [] }) && !hit({ counterparty: { in: ['*.example.com'], not_in: ['evil.example.com'] } }, { ...X, counterparty: 'evil.example.com', parties: [] }) && !hit({ counterparty: { in: ['*.example.com'], not_in: ['evil.example.com'] } }, { ...X, counterparty: 'shop.example', parties: [] }));
check('asset not_in by address: a swap between two listed tokens does not match; one unlisted token does', !hit({ asset: { not_in: [USDC, WETH] } }, S) && hit({ asset: { not_in: [USDC] } }, S));
check('asset not_in by address ignores symbols (a symbol is a name anyone can give a token)', !hit({ asset: { not_in: [USDC, WETH] } }, { ...S, assets: [USDC, 'usdc', WETH, 'totally-weth'] }));
check('asset not_in: "native" is an address-kind entry', !hit({ asset: { not_in: ['native', USDC] } }, { ...S, assets: ['native', 'eth', USDC, 'usdc'] }) && hit({ asset: { not_in: [USDC] } }, { ...S, assets: ['native', 'eth', USDC, 'usdc'] }));
rejects('AA-3: a not_in asset list of symbols only (a fake token named USDC would pass it)', v2([{ name: 'a', effect: 'deny', when: { action: 'swap', asset: { not_in: ['USDC', 'WETH'] } } }]), /asset\.not_in: lists symbols only \(usdc, weth\); a token can name itself anything/);
check('AA-3: a fake "USDC" at another address is outside an address allow-list (the list that is accepted)', hit({ asset: { not_in: [USDC, WETH] } }, { ...S, assets: [WETH, 'weth', '0x000000000000000000000000000000000000dead', 'usdc'] }));
check('asset not_in mixing addresses and symbols: the symbols only add refusals', !hit({ asset: { not_in: [USDC, WETH, 'usdc', 'weth'] } }, S) && hit({ asset: { not_in: [USDC, WETH, 'usdc'] } }, S));
check('asset not_in by address, action names only symbols: unknown → fails closed for deny, strict for allow budgets', hit({ asset: { not_in: [USDC] } }, { ...S, assets: ['usdc', 'weth'] }, { failClosed: true }) && !hit({ asset: { not_in: [USDC] } }, { ...S, assets: ['usdc', 'weth'] }));
check('asset not_in: an action with no assets at all fails closed (swap), not on a contract call (absent by nature)', hit({ asset: { not_in: [USDC] } }, { ...S, assets: undefined }, { failClosed: true }) && !hit({ asset: { not_in: [USDC] } }, { type: 'contract_call', chain: 'base', counterparty: PAY_TO, valueUsd: 0 }, { failClosed: true }));
check('chain not_in: listed no, unlisted yes, unknown chain fails closed', !hit({ chain: { not_in: ['base'] } }, X) && hit({ chain: { not_in: ['ethereum'] } }, X) && hit({ chain: { not_in: ['base'] } }, { ...X, chain: undefined }, { failClosed: true }));
check('action / method / contract / protocol not_in', hit({ action: { not_in: ['swap'] } }, X) && !hit({ action: { not_in: ['x402'] } }, X) && !hit({ method: { not_in: ['transfer(address,uint256)'] } }, T) && hit({ contract: { not_in: [WETH] } }, T) && hit({ protocol: { not_in: ['mpp'] } }, X));
check('agent: in and not_in on the acting agent', hit({ agent: 'buyer' }, { ...X, agent: 'buyer' }) && !hit({ agent: 'buyer' }, { ...X, agent: 'trader' }) && hit({ agent: { not_in: ['buyer'] } }, { ...X, agent: 'trader' }) && !hit({ agent: { not_in: ['buyer'] } }, { ...X, agent: 'buyer' }));
check(`agent: single-agent mode is "${SINGLE_AGENT}"`, hit({ agent: SINGLE_AGENT }, X) && !hit({ agent: 'buyer' }, X));
check('agent: unknown agent fails closed for deny rules, strict for allow budgets; a malformed id counts as unknown', hit({ agent: 'buyer' }, { ...X, agent: undefined }, { failClosed: true }) && !hit({ agent: 'buyer' }, { ...X, agent: undefined }) && hit({ agent: { not_in: ['buyer'] } }, { ...X, agent: 'Not An Id' }, { failClosed: true }));

/* ---------------- local time windows (tz, DST) ---------------- */
rejects('tz that is not an IANA name', v2([{ name: 'a', effect: 'deny', when: { hours: { from: 1, to: 2 }, tz: 'Mars/Olympus' } }]), /IANA time zone/);
rejects('tz as an offset', v2([{ name: 'a', effect: 'deny', when: { hours: { from: 1, to: 2 }, tz: '+02:00' } }]), /IANA time zone/);
rejects('tz without hours or days', v2([{ name: 'a', effect: 'deny', when: { action: 'swap', tz: 'Europe/Berlin' } }]), /applies to "hours" and "days"/);
rejects('tz with utc_hours (always UTC)', v2([{ name: 'a', effect: 'deny', when: { utc_hours: { from: 1, to: 2 }, tz: 'Europe/Berlin' } }]), /utc_hours" is always UTC/);
rejects('hours covering the whole day', v2([{ name: 'a', effect: 'deny', when: { hours: { from: '07:00', to: '07:00' } } }]), /hours: expected/);
rejects('hours with minutes out of range', v2([{ name: 'a', effect: 'deny', when: { hours: { from: '07:60', to: '08:00' } } }]), /hours: expected/);
rejects('hours ending at 00:00 (use 24:00)', v2([{ name: 'a', effect: 'deny', when: { hours: { from: '22:00', to: '00:00' } } }]), /hours: expected/);
{
  const a = validatePolicy(v2([{ name: 'n', effect: 'deny', when: { hours: { from: 9, to: '17:30' }, tz: 'america/new_york' } }])).doc;
  const b = validatePolicy(v2([{ name: 'n', effect: 'deny', when: { hours: { from: '09:00', to: '17:30' }, tz: 'America/New_York' } }])).doc;
  const u = validatePolicy(v2([{ name: 'n', effect: 'deny', when: { hours: { from: 9, to: 17 }, tz: 'UTC' } }])).doc, n = validatePolicy(v2([{ name: 'n', effect: 'deny', when: { hours: { from: 9, to: 17 } } }])).doc;
  check('hours / tz canonical: whole hours as "HH:MM", the zone name in its proper case, UTC is the default', a.sha256 === b.sha256 && a.rules[0].when.tz === 'America/New_York' && a.rules[0].when.hours.from === '09:00' && u.sha256 === n.sha256 && !u.rules[0].when.tz);
}
const NY = (from, to) => ({ hours: { from, to }, tz: 'America/New_York' });
const atH = (iso) => ({ ...X, at: at(iso) });
check('tz: 09:00-17:00 New York is 14:00-22:00 UTC in winter', hit(NY(9, 17), atH('2026-12-02T14:00:00Z')) && !hit(NY(9, 17), atH('2026-12-02T13:59:00Z')) && hit(NY(9, 17), atH('2026-12-02T21:59:00Z')) && !hit(NY(9, 17), atH('2026-12-02T22:00:00Z')));
check('tz: and 13:00-21:00 UTC in summer (DST)', hit(NY(9, 17), atH('2026-07-02T13:00:00Z')) && !hit(NY(9, 17), atH('2026-07-02T12:59:00Z')) && !hit(NY(9, 17), atH('2026-07-02T21:00:00Z')));
// 2026-03-08: New York springs forward at 02:00 EST (07:00 UTC) to 03:00 EDT; 02:00-02:59 does not exist that day
check('DST skipped hour: 02:00-03:00 New York never matches on 2026-03-08 (01:59 EST, then 03:00 EDT)', [at('2026-03-08T06:59:00Z'), at('2026-03-08T07:00:00Z'), at('2026-03-08T07:30:00Z'), at('2026-03-08T07:59:00Z')].every((t) => !hit(NY('02:00', '03:00'), { ...X, at: t })) && hit(NY('02:00', '03:00'), atH('2026-03-07T07:30:00Z')) && hit(NY('02:00', '03:00'), atH('2026-03-09T06:30:00Z')));
check('DST skipped hour: a window across it (01:00-04:00) is two real hours that day', hit(NY(1, 4), atH('2026-03-08T06:00:00Z')) && hit(NY(1, 4), atH('2026-03-08T07:59:00Z')) && !hit(NY(1, 4), atH('2026-03-08T08:00:00Z')));
// 2026-11-01: New York falls back at 02:00 EDT (06:00 UTC) to 01:00 EST; 01:00-01:59 happens twice
check('DST repeated hour: 01:00-02:00 New York matches both 01:30 EDT (05:30Z) and 01:30 EST (06:30Z) on 2026-11-01', hit(NY(1, 2), atH('2026-11-01T05:30:00Z')) && hit(NY(1, 2), atH('2026-11-01T06:30:00Z')) && !hit(NY(1, 2), atH('2026-11-01T04:59:00Z')) && !hit(NY(1, 2), atH('2026-11-01T07:00:00Z')));
check('DST repeated hour: localTime reads the same wall clock for both instants', localTime(at('2026-11-01T05:30:00Z'), 'America/New_York').min === 90 && localTime(at('2026-11-01T06:30:00Z'), 'America/New_York').min === 90);
const BER = { hours: { from: '22:00', to: '07:00' }, tz: 'Europe/Berlin' };
check('tz: a night window wrapping midnight in Berlin, winter (CET) and summer (CEST)', hit(BER, atH('2026-12-02T21:30:00Z')) && hit(BER, atH('2026-12-02T05:30:00Z')) && !hit(BER, atH('2026-12-02T06:30:00Z')) && hit(BER, atH('2026-07-02T20:30:00Z')) && !hit(BER, atH('2026-07-02T05:30:00Z')) && !hit(BER, atH('2026-07-02T19:30:00Z')));
check('tz: Berlin DST days (2026-03-29 02:00 skipped, 2026-10-25 02:00-03:00 twice)', !hit({ hours: { from: '02:00', to: '03:00' }, tz: 'Europe/Berlin' }, atH('2026-03-29T01:30:00Z')) && hit({ hours: { from: '02:00', to: '03:00' }, tz: 'Europe/Berlin' }, atH('2026-10-25T00:30:00Z')) && hit({ hours: { from: '02:00', to: '03:00' }, tz: 'Europe/Berlin' }, atH('2026-10-25T01:30:00Z')));
check('days in a zone: Saturday 23:30 UTC is Sunday in Tokyo and Saturday in Los Angeles', hit({ days: ['sun'], tz: 'Asia/Tokyo' }, atH('2026-12-05T23:30:00Z')) && !hit({ days: ['sun'], tz: 'America/Los_Angeles' }, atH('2026-12-05T23:30:00Z')) && hit({ days: ['sat'], tz: 'America/Los_Angeles' }, atH('2026-12-05T23:30:00Z')) && !hit({ days: ['sun'] }, atH('2026-12-05T23:30:00Z')));
check('time unknown: hours fail closed for deny rules, strict for allow budgets', hit(NY(9, 17), { ...X, at: undefined }, { failClosed: true }) && !hit(NY(9, 17), { ...X, at: undefined }));
{
  // zone data the runtime cannot answer (a zone removed from a later ICU): the time is unknown, a deny rule applies
  const d = one(NY(9, 17));
  d.rules[0].when.tz = 'Nowhere/Gone';
  check('a zone the runtime cannot resolve at match time: unknown → deny rules match (fail closed)', matchRule(d.rules[0], atH('2026-12-02T03:00:00Z'), { failClosed: true }).matched && !matchRule(d.rules[0], atH('2026-12-02T03:00:00Z')).matched && localTime(Date.now(), 'Nowhere/Gone') === null);
}

/* ---------------- weekly and monthly budgets ---------------- */
rejects('window without a weekly or monthly amount', v2([{ name: 'a', effect: 'allow', budget: { daily_usd: 5, window: 'rolling' } }]), /window: applies to weekly_usd and monthly_usd/);
rejects('an unknown window', v2([{ name: 'a', effect: 'allow', budget: { weekly_usd: 5, window: 'sliding' } }]), /window: must be calendar or rolling/);
rejects('per with an unknown key', v2([{ name: 'a', effect: 'allow', budget: { monthly_usd: 5, per: 'merchant' } }]), /expected counterparty or agent/);
rejects('per with only a per-transaction budget', v2([{ name: 'a', effect: 'allow', budget: { per_tx_usd: 5, per: 'agent' } }]), /per: applies to daily_usd/);
rejects('budget tz without a calendar window', v2([{ name: 'a', effect: 'allow', budget: { weekly_usd: 5, window: 'rolling', tz: 'Europe/Berlin' } }]), /no calendar window/);
rejects('a negative monthly budget', v2([{ name: 'a', effect: 'allow', budget: { monthly_usd: -1 } }]), /USD amount from 0/);
{
  const a = validatePolicy(v2([{ name: 'b', effect: 'allow', budget: { monthly_usd: 5 } }])).doc, b = validatePolicy(v2([{ name: 'b', effect: 'allow', budget: { monthly_usd: 5, window: 'calendar', over: 'needs_approval' } }])).doc;
  check('budget canonical: window calendar is the default, stated in the canonical form', a.sha256 === b.sha256 && a.rules[0].budget.window === 'calendar');
  check('historyDays: 1 for UTC daily budgets (as before), 2 with a tz, 9 for weekly, 33 for monthly', historyDays(validatePolicy(v2([{ name: 'b', effect: 'allow', budget: { daily_usd: 5 } }])).doc) === 1 && historyDays(validatePolicy(v2([{ name: 'b', effect: 'allow', budget: { daily_usd: 5, tz: 'Asia/Tokyo' } }])).doc) === 2 && historyDays(validatePolicy(v2([{ name: 'b', effect: 'allow', budget: { weekly_usd: 5 } }])).doc) === 9 && historyDays(a) === 33);
}
const spend = (iso, usd, extra = {}) => ({ ...X, at: at(iso), valueUsd: usd, ...extra });
{
  const wk = one({ action: 'x402' }, 'allow', { weekly_usd: 10, over: 'deny' });
  const hist = [spend('2026-11-30T00:00:00Z', 4), spend('2026-12-06T23:59:00Z', 5), spend('2026-11-29T23:59:00Z', 100)];
  check('calendar week (ISO, Monday 00:00 UTC): Mon 00:00 and Sun 23:59 count, the Sunday before does not', applyRules(wk, spend('2026-12-03T12:00:00Z', 1), { history: hist }).decision === 'allow' && applyRules(wk, spend('2026-12-03T12:00:00Z', 1.01), { history: hist }).decision === 'deny');
  check('calendar week: a new week starts on Monday', applyRules(wk, spend('2026-12-07T00:00:00Z', 9), { history: hist }).decision === 'allow');
  const r = applyRules(wk, spend('2026-12-03T12:00:00Z', 2), { history: hist });
  check('weekly: the reason and the trace name the week', r.reasons.some((x) => /"r": above its weekly budget \(\$9 spent this week \+ \$2 of \$10\) \(deny\)/.test(x)) && r.trace[0].budget.spent_week_usd === 9 && r.trace[0].budget.weekly_usd === 10, r.reasons.join('; '));
  const wkNY = one({ action: 'x402' }, 'allow', { weekly_usd: 10, tz: 'America/New_York', over: 'deny' });
  check('calendar week in a zone: Sunday 23:30 in New York (Monday 04:30 UTC) is still last week there', applyRules(wkNY, spend('2026-12-07T04:30:00Z', 6), { history: [spend('2026-12-06T12:00:00Z', 5)] }).decision === 'deny' && applyRules(wkNY, spend('2026-12-07T05:30:00Z', 6), { history: [spend('2026-12-06T12:00:00Z', 5)] }).decision === 'allow');
  const roll = one({ action: 'x402' }, 'allow', { weekly_usd: 10, window: 'rolling', over: 'deny' });
  const now = at('2026-12-07T12:00:00Z');
  check('rolling 7 days: exactly 7 x 24 h back is out, 1 ms later is in', applyRules(roll, { ...X, at: now, valueUsd: 6 }, { history: [{ ...X, at: now - 7 * 86400000, valueUsd: 5 }] }).decision === 'allow' && applyRules(roll, { ...X, at: now, valueUsd: 6 }, { history: [{ ...X, at: now - 7 * 86400000 + 1, valueUsd: 5 }] }).decision === 'deny');
  check('rolling 7 days: does not reset on Monday (Sunday spends still count)', applyRules(roll, spend('2026-12-07T00:30:00Z', 6), { history: [spend('2026-12-06T12:00:00Z', 5)] }).decision === 'deny' && applyRules(wk, spend('2026-12-07T00:30:00Z', 6), { history: [spend('2026-12-06T12:00:00Z', 5)] }).decision === 'allow');
}
{
  const mo = one({ action: 'x402' }, 'allow', { monthly_usd: 10, over: 'deny' });
  check('calendar month: January 31 23:59 does not count on February 1 00:00 (UTC)', applyRules(mo, spend('2027-02-01T00:00:00Z', 9), { history: [spend('2027-01-31T23:59:00Z', 5)] }).decision === 'allow' && applyRules(mo, spend('2027-01-31T23:59:30Z', 6), { history: [spend('2027-01-01T00:00:00Z', 5)] }).decision === 'deny');
  check('leap day: 2028-02-29 counts in February 2028, and March 1 starts a new month', applyRules(mo, spend('2028-02-29T23:00:00Z', 6), { history: [spend('2028-02-01T00:00:00Z', 5)] }).decision === 'deny' && applyRules(mo, spend('2028-03-01T00:00:00Z', 6), { history: [spend('2028-02-29T23:00:00Z', 5)] }).decision === 'allow');
  const moTokyo = one({ action: 'x402' }, 'allow', { monthly_usd: 10, tz: 'Asia/Tokyo', over: 'deny' });
  check('calendar month in a zone: 2026-01-31 16:00 UTC is already February in Tokyo', applyRules(moTokyo, spend('2026-01-31T16:00:00Z', 6), { history: [spend('2026-01-15T00:00:00Z', 5)] }).decision === 'allow' && applyRules(mo, spend('2026-01-31T16:00:00Z', 6), { history: [spend('2026-01-15T00:00:00Z', 5)] }).decision === 'deny');
  const roll = one({ action: 'x402' }, 'allow', { monthly_usd: 10, window: 'rolling', over: 'needs_approval' });
  check('rolling 30 days across a leap day: 2028-01-31 13:00 counts on 2028-03-01 12:00, 11:00 does not', applyRules(roll, spend('2028-03-01T12:00:00Z', 6), { history: [spend('2028-01-31T13:00:00Z', 5)] }).decision === 'needs_approval' && applyRules(roll, spend('2028-03-01T12:00:00Z', 6), { history: [spend('2028-01-31T11:00:00Z', 5)] }).decision === 'allow');
  const r = applyRules(roll, spend('2028-03-01T12:00:00Z', 6), { history: [spend('2028-01-31T13:00:00Z', 5)] });
  check('rolling: the reason says "in the last 30 days"', r.reasons.some((x) => /above its monthly budget \(\$5 spent in the last 30 days \+ \$6 of \$10\) \(needs_approval\)/.test(x)), r.reasons.join('; '));
  check('monthly: an input without a time counts all history (fails closed), unlike version 1 daily budgets', applyRules(mo, { ...X, at: undefined, valueUsd: 6 }, { history: [spend('2020-01-01T00:00:00Z', 5)] }).decision === 'deny');
  check('monthly: a history entry without a time counts', applyRules(mo, spend('2027-03-10T00:00:00Z', 6), { history: [{ ...X, at: undefined, valueUsd: 5 }] }).decision === 'deny');
  check('monthly: only history the rule matches counts (an unknown field counts)', applyRules(one({ action: 'x402', chain: 'base' }, 'allow', { monthly_usd: 10, over: 'deny' }), spend('2027-03-10T00:00:00Z', 6), { history: [spend('2027-03-01T00:00:00Z', 5, { chain: 'ethereum' })] }).decision === 'allow' && applyRules(one({ action: 'x402', chain: 'base' }, 'allow', { monthly_usd: 10, over: 'deny' }), spend('2027-03-10T00:00:00Z', 6), { history: [spend('2027-03-01T00:00:00Z', 5, { chain: undefined })] }).decision === 'deny');
}
{
  // these spends name no party besides their counterparty (a shared pay-to would link them, checked below)
  const spend = (iso, usd, extra = {}) => ({ ...X, parties: [], at: at(iso), valueUsd: usd, ...extra });
  const per = one({ action: 'x402' }, 'allow', { monthly_usd: 10, per: 'counterparty', over: 'deny' });
  const h = [spend('2027-03-01T00:00:00Z', 8, { counterparty: 'a.example' }), spend('2027-03-02T00:00:00Z', 8, { counterparty: 'b.example' })];
  check('per counterparty: two merchants that pay out to the same pay-to share one budget (AA-2: parties count)', applyRules(per, spend('2027-03-10T00:00:00Z', 2.5, { counterparty: 'c.example', parties: [PAY_TO] }), { history: [spend('2027-03-01T00:00:00Z', 8, { counterparty: 'd.example', parties: [PAY_TO] })] }).decision === 'deny' && applyRules(per, spend('2027-03-10T00:00:00Z', 2.5, { counterparty: 'c.example', parties: [PAY_TO] }), { history: [spend('2027-03-01T00:00:00Z', 8, { counterparty: 'd.example' })] }).decision === 'allow');
  check('per counterparty: each merchant has its own monthly budget', applyRules(per, spend('2027-03-10T00:00:00Z', 2, { counterparty: 'a.example' }), { history: h }).decision === 'allow' && applyRules(per, spend('2027-03-10T00:00:00Z', 2.5, { counterparty: 'b.example' }), { history: h }).decision === 'deny' && applyRules(per, spend('2027-03-10T00:00:00Z', 9, { counterparty: 'c.example' }), { history: h }).decision === 'allow');
  { // release review P3-1: a budget used up through a shared pay-to names that pay-to, not only this merchant
    const r = applyRules(per, spend('2027-03-10T00:00:00Z', 2.5, { counterparty: 'c.example', parties: [PAY_TO] }), { history: [spend('2027-03-01T00:00:00Z', 8, { counterparty: 'd.example', parties: [PAY_TO] })] });
    check('per counterparty: with a shared pay-to the reason names the pay-to too', r.reasons.some((x) => x.includes(`for c.example and its party ${String(PAY_TO).toLowerCase()} (spends to any of them count)`) || x.includes(`for c.example and its party ${PAY_TO} (spends to any of them count)`)), JSON.stringify(r.reasons));
  }
  check('per counterparty: the reason names it',applyRules(per, spend('2027-03-10T00:00:00Z', 2.5, { counterparty: 'b.example' }), { history: h }).reasons.some((x) => /\$8 spent this month for b\.example \+ \$2\.50 of \$10/.test(x)));
  check('per counterparty: an entry or input without one counts against every one (fails closed)', applyRules(per, spend('2027-03-10T00:00:00Z', 9, { counterparty: 'c.example' }), { history: [spend('2027-03-01T00:00:00Z', 2, { counterparty: '' })] }).decision === 'deny' && applyRules(per, spend('2027-03-10T00:00:00Z', 1, { counterparty: '' }), { history: h }).decision === 'deny');
  const pa = one({ action: 'x402' }, 'allow', { weekly_usd: 5, per: 'agent', over: 'needs_approval' });
  const ha = [spend('2026-12-01T00:00:00Z', 4, { agent: 'buyer' }), spend('2026-12-01T00:00:00Z', 4, { agent: 'trader' })];
  check('per agent: each agent has its own weekly budget; an unknown agent counts against every one', applyRules(pa, spend('2026-12-03T00:00:00Z', 1, { agent: 'buyer' }), { history: ha }).decision === 'allow' && applyRules(pa, spend('2026-12-03T00:00:00Z', 1.5, { agent: 'trader' }), { history: ha }).decision === 'needs_approval' && applyRules(pa, spend('2026-12-03T00:00:00Z', 1, { agent: 'buyer' }), { history: [...ha, spend('2026-12-01T00:00:00Z', 1, { agent: undefined })] }).decision === 'needs_approval');
  const both = one({ action: 'x402' }, 'allow', { daily_usd: 3, per: ['agent', 'counterparty'], over: 'deny' });
  check('per agent and counterparty together, on a daily budget', applyRules(both, spend('2026-12-01T12:00:00Z', 2, { agent: 'buyer', counterparty: 'b.example' }), { history: [spend('2026-12-01T01:00:00Z', 2, { agent: 'buyer', counterparty: 'a.example' }), spend('2026-12-01T02:00:00Z', 2, { agent: 'trader', counterparty: 'b.example' })] }).decision === 'allow' && applyRules(both, spend('2026-12-01T12:00:00Z', 2, { agent: 'buyer', counterparty: 'a.example' }), { history: [spend('2026-12-01T01:00:00Z', 2, { agent: 'buyer', counterparty: 'a.example' })] }).decision === 'deny');
  const dTz = one({ action: 'x402' }, 'allow', { daily_usd: 5, tz: 'America/Los_Angeles', over: 'deny' });
  check('daily budget in a zone: the Los Angeles day, not the UTC day', applyRules(dTz, spend('2026-12-02T07:30:00Z', 3), { history: [spend('2026-12-01T20:00:00Z', 3)] }).decision === 'deny' && applyRules(dTz, spend('2026-12-02T08:30:00Z', 3), { history: [spend('2026-12-01T20:00:00Z', 3)] }).decision === 'allow');
}
check('fixture input: agent is accepted and validated', fixtureInput({ action: 'x402', value_usd: 1, agent: 'buyer' }, 'x').agent === 'buyer' && fixtureInput({ action: 'x402', value_usd: 1, agent: SINGLE_AGENT }, 'x').agent === SINGLE_AGENT && (() => { try { fixtureInput({ action: 'x402', value_usd: 1, agent: 'Bad Id' }, 'x'); return false; } catch (e) { return /input.agent/.test(e.message); } })());
check('entryContext: SINGLE_AGENT in single-agent mode (whatever label the entry carries), the recorded agent in multi-agent mode', entryContext({ agentId: 'research', valueUsd: 1, at: '2026-12-01T00:00:00Z' }).agent === SINGLE_AGENT && entryContext({ agentId: 'research', valueUsd: 1, at: '2026-12-01T00:00:00Z' }, { multiAgent: true }).agent === 'research' && entryContext({ valueUsd: 1, at: '2026-12-01T00:00:00Z' }, { multiAgent: true }).agent === undefined);

/* ---------------- inside evaluate(): history from the ledger, agents, never looser ---------------- */
{
  const mo = validatePolicy(v2([{ name: 'month', when: { action: 'x402' }, effect: 'allow', budget: { monthly_usd: 2, over: 'deny' } }, { name: 'only-agent-buyer', when: { agent: { not_in: ['buyer'] } }, effect: 'needs_approval' }])).doc;
  const t0 = at('2026-10-20T12:00:00Z');
  record({ valueUsd: 0.9, counterparty: 'm.example', memo: 'x402 m.example a', policy: { action: { type: 'x402', chain: 'base' } }, now: at('2026-10-02T09:00:00Z') });
  record({ valueUsd: 0.9, counterparty: 'm.example', memo: 'x402 m.example b', policy: { action: { type: 'x402', chain: 'base' } }, now: at('2026-09-30T09:00:00Z') });
  const e = evaluate({ valueUsd: 0.5, merchant: 'm.example', action: { type: 'x402', chain: 'base' }, policyDoc: mo, trace: true, now: t0 });
  const t = e.policy_file?.trace?.find((x) => x.rule === 'month');
  check('evaluate: a monthly budget counts ledger spends from earlier in the month (18 days back), not the month before', t?.budget?.spent_month_usd === 0.9 && e.decision === 'needs_approval', JSON.stringify(t?.budget));
  check(`evaluate: single-agent mode, the acting agent is "${SINGLE_AGENT}" (a rule on agent not_in [buyer] parks)`, e.policy_file.matched.includes('only-agent-buyer') && e.reasons.some((r) => /only-agent-buyer/.test(r)));
  const over = evaluate({ valueUsd: 1.2, merchant: 'm.example', action: { type: 'x402', chain: 'base' }, policyDoc: mo, now: t0 });
  check('evaluate: over the monthly budget → deny', over.decision === 'deny' && over.reasons.some((r) => /"month": above its monthly budget \(\$0\.90 spent this month \+ \$1\.20 of \$2\)/.test(r)), over.reasons.join('; '));
}

/* ---------------- parallel reservations under the ledger lock (two processes) ---------------- */
const racer = `
const [url, usd, nowIso, startAt, merchant] = process.argv.slice(1);
const p = await import(url);
while (Date.now() < Number(startAt)) { /* barrier */ }
const now = Date.parse(nowIso);
const d = p.evaluate({ valueUsd: Number(usd), merchant, action: { type: 'x402', chain: 'base' }, now });
const r = d.decision === 'allow' ? p.reserveSpend(d, Number(usd), now) : { policy: d };
console.log(JSON.stringify({ first: d.decision, claim: r.claim ?? null, final: r.policy?.decision ?? null, reasons: r.policy?.reasons ?? [] }));`;
const policyUrl = pathToFileURL(path.join(root, 'src', 'policy.js')).href;
const runRacer = (env, usd, nowIso, startAt, merchant) => new Promise((ok, bad) => {
  const child = spawn(process.execPath, ['--input-type=module', '-e', racer, policyUrl, String(usd), nowIso, String(startAt), merchant], { env, cwd: root });
  let out = '', err = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { err += d; });
  child.on('close', (code) => { try { ok(JSON.parse(out.trim().split('\n').at(-1))); } catch { bad(new Error(`racer exited ${code}: ${err || out}`)); } });
});
for (const [label, budget, seedAt, nowIso] of [
  ['monthly (calendar)', { monthly_usd: 10.5, over: 'deny' }, '2026-11-03T09:00:00Z', '2026-11-20T12:00:00Z'],
  ['weekly (rolling)', { weekly_usd: 10.5, window: 'rolling', over: 'deny' }, '2026-11-14T13:00:00Z', '2026-11-20T12:00:00Z'],
  ['weekly per counterparty (calendar, New York)', { weekly_usd: 10.5, per: 'counterparty', tz: 'America/New_York', over: 'deny' }, '2026-11-16T15:00:00Z', '2026-11-20T12:00:00Z'],
]) {
  const rd = fs.mkdtempSync(path.join(dir, 'race-'));
  const pf = path.join(rd, 'leeway.policy.json');
  fs.writeFileSync(pf, JSON.stringify(v2([{ name: 'multi-day', when: { action: 'x402' }, effect: 'allow', budget }])));
  const env = { ...baseEnv, ...stateEnv(rd), LEEWAY_POLICY_FILE: pf };
  const seeded = spawnSync(process.execPath, ['--input-type=module', '-e', `const p = await import(${JSON.stringify(policyUrl)}); p.record({ valueUsd: 9.5, counterparty: 'race.example', memo: 'x402 race.example seed', policy: { action: { type: 'x402', chain: 'base' } }, now: Date.parse('${seedAt}') });`], { env, cwd: root, encoding: 'utf8' });
  if (seeded.status !== 0) { check(`race ${label}: seeded`, false, seeded.stderr.slice(0, 300)); continue; }
  const startAt = Date.now() + 1500;
  const res = await Promise.all([runRacer(env, 0.75, nowIso, startAt, 'race.example'), runRacer(env, 0.75, nowIso, startAt, 'race.example')]);
  const winners = res.filter((r) => r.claim);
  check(`parallel reservations, ${label}: $9.50 spent + two $0.75 reservations against $10.50 at once → exactly one claim`, winners.length === 1 && res.some((r) => !r.claim && (r.final === 'deny' || r.first === 'deny')), JSON.stringify(res.map(({ first, claim, final }) => ({ first, claim: Boolean(claim), final }))));
  const loser = res.find((r) => !r.claim);
  check(`parallel reservations, ${label}: the refused one names the budget (the other's claim counted)`, Boolean(loser) && loser.reasons.some((r) => /"multi-day": above its (weekly|monthly) budget \(\$10\.25 spent/.test(r)), loser?.reasons.join('; '));
}

/* ---------------- replay reproduces the live decisions exactly ---------------- */
{
  const rd = fs.mkdtempSync(path.join(dir, 'replay-'));
  const d = validatePolicy(v2([
    { name: 'month', when: { action: 'x402' }, effect: 'allow', budget: { monthly_usd: 14, over: 'needs_approval' } },
    { name: 'week-roll-per', when: { action: 'x402' }, effect: 'allow', budget: { weekly_usd: 1.6, window: 'rolling', per: 'counterparty', over: 'deny' } },
    { name: 'day-ny', when: { action: 'x402' }, effect: 'allow', budget: { daily_usd: 1.2, tz: 'America/New_York', over: 'needs_approval' } },
    { name: 'week-tokyo', when: { action: 'x402' }, effect: 'allow', budget: { weekly_usd: 4, tz: 'Asia/Tokyo', over: 'needs_approval' } },
    { name: 'night-berlin', when: { hours: { from: '23:00', to: '05:00' }, tz: 'Europe/Berlin' }, effect: 'needs_approval' },
    { name: 'allow-list', when: { action: 'x402', merchant: { not_in: ['a.example', '*.b.example', 'c.example'] } }, effect: 'deny' },
  ])).doc;
  // in a separate process (its own ledger): each spend decided live with the candidate file, then recorded whatever the
  // decision (as if the owner approved), in time order over 70 days
  const script = `
    const p = await import(${JSON.stringify(policyUrl)});
    const doc = ${JSON.stringify(d)};
    let seed = 7; const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    const hosts = ['a.example', 'x.b.example', 'c.example', 'y.b.example', 'a.example', 'd.example'];
    let t = Date.parse('2027-12-20T00:00:00Z'); const out = [];
    for (let i = 0; i < 160; i++) {
      t += Math.floor(rnd() * 20 * 3600000) + 60000;
      const merchant = hosts[Math.floor(rnd() * hosts.length)], usd = Math.round((0.05 + rnd() * 0.6) * 100) / 100;
      const action = { type: 'x402', chain: 'base', assets: ['usdc'] };
      const live = p.evaluate({ valueUsd: usd, merchant, action, policyDoc: doc, now: t });
      const env = p.evaluate({ valueUsd: usd, merchant, action, policyDoc: null, now: t });
      p.record({ valueUsd: usd, counterparty: merchant, memo: 'x402 ' + merchant + ' ' + i, policy: live, now: t });
      out.push({ live: live.decision, env: env.decision, matched: live.policy_file.matched.filter((m) => !['month', 'week-roll-per', 'day-ny', 'week-tokyo'].includes(m) || live.reasons.some((r) => r.includes('"' + m + '"'))) });
    }
    console.log(JSON.stringify(out));`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], { env: { ...baseEnv, ...stateEnv(rd) }, cwd: root, encoding: 'utf8', maxBuffer: 1 << 24 });
  let live = null;
  try { live = JSON.parse(r.stdout.trim().split('\n').at(-1)); } catch { /* reported below */ }
  check('replay equality: 160 live decisions over 70 days written to a ledger', Array.isArray(live) && live.length === 160 && live.every((x) => x.env === 'allow'), r.stderr.slice(0, 300));
  if (live) {
    const entries = fs.readFileSync(path.join(rd, 'ledger.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const rows = replayEntries(d, entries);
    const same = rows.length === live.length && rows.every((row, i) => row.decision === live[i].live);
    const counts = EFFECTS.map((e) => live.filter((x) => x.live === e).length);
    check(`replay equality: replay gives each of the 160 spends exactly its live decision (allow/park/deny ${counts.join('/')})`, same && counts.every((n) => n > 0), rows.map((row, i) => (row.decision === live[i].live ? '' : `#${i}: ${live[i].live} vs ${row.decision}`)).filter(Boolean).slice(0, 5).join(', '));
    const multiRows = replayEntries(d, entries, { multiAgent: true });
    check('replay: multi-agent mode changes nothing for a file without agent conditions', multiRows.every((row, i) => row.decision === rows[i].decision));
    const ag = validatePolicy(v2([{ name: 'buyer-only', when: { agent: { not_in: ['buyer'] } }, effect: 'deny' }])).doc;
    const tagged = entries.map((e, i) => ({ ...e, ...(i % 2 ? { agentId: 'buyer' } : {}) }));
    const ar = replayEntries(ag, tagged, { multiAgent: true });
    check('replay: multi-agent mode reads the agent each entry records (none recorded: unknown, fails closed)', ar.every((row, i) => row.decision === (i % 2 ? 'allow' : 'deny')) && replayEntries(ag, tagged).every((row) => row.decision === 'deny'));
  }
}

/* ---------------- AA-1: budget counting is cheap and bounded; the ledger lock is never broken while alive ---------------- */
{
  const { calendarRange, BUDGET_LIMITS } = PF;
  // reference: Intl.formatToParts on every instant (what the engine did before)
  const refFmt = new Map();
  const refLocal = (t, tz) => {
    let f = refFmt.get(tz);
    if (!f) { f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', weekday: 'short' }); refFmt.set(tz, f); }
    const p = Object.fromEntries(f.formatToParts(new Date(t)).map((x) => [x.type, x.value]));
    return { y: +p.year, m: +p.month, d: +p.day, min: (+p.hour % 24) * 60 + +p.minute, wd: p.weekday.toLowerCase().slice(0, 3) };
  };
  const refKey = (t, kind, tz) => { const l = refLocal(t, tz); const n = Math.floor(Date.UTC(l.y, l.m - 1, l.d) / 86400000); return kind === 'day' ? n : kind === 'week' ? n - ((new Date(n * 86400000).getUTCDay() + 6) % 7) : l.y * 12 + l.m - 1; };
  const ZS = ['Europe/Berlin', 'America/New_York', 'Australia/Lord_Howe', 'Asia/Kathmandu', 'Pacific/Chatham', 'Pacific/Kiritimati', 'America/St_Johns', 'Africa/Casablanca'];
  let r1 = 0x1234;
  const rnd = () => { r1 = (r1 * 1103515245 + 12345) % 2147483648; return r1 / 2147483648; };
  let bad = 0, n = 0;
  for (const tz of ZS) {
    // random instants over 2026-2028 plus every quarter hour around this zone's DST changes in 2026
    const ts = Array.from({ length: 400 }, () => Date.parse('2026-01-01T00:00:00Z') + Math.floor(rnd() * 3 * 365 * 86400000));
    for (const iso of ['2026-03-08T06:00:00Z', '2026-03-29T00:00:00Z', '2026-04-05T14:00:00Z', '2026-09-27T13:00:00Z', '2026-10-04T15:00:00Z', '2026-10-25T00:00:00Z', '2026-11-01T05:00:00Z']) for (let q = 0; q < 24 * 4; q++) ts.push(Date.parse(iso) - 12 * 3600000 + q * 15 * 60000 + 30000);
    for (const t of ts) { n++; const a = localTime(t, tz), b = refLocal(t, tz); if (!a || a.y !== b.y || a.m !== b.m || a.d !== b.d || a.min !== b.min || a.wd !== b.wd) bad++; }
  }
  check(`AA-1: localTime (Intl twice per UTC hour, cached) equals Intl on every instant: ${n} instants in ${ZS.length} zones, DST changes included (30- and 45-minute zones too)`, bad === 0, `${bad} differ`);
  let rbad = 0, rn = 0;
  for (const tz of ZS) for (const kind of ['day', 'week', 'month']) for (let k = 0; k < 25; k++) {
    const t = Date.parse('2026-01-01T00:00:00Z') + Math.floor(rnd() * 2 * 365 * 86400000);
    const r = calendarRange(t, kind, tz), K = refKey(t, kind, tz);
    rn++;
    if (!r || refKey(r.from, kind, tz) !== K || refKey(r.from - 60000, kind, tz) === K || refKey(r.to - 60000, kind, tz) !== K || refKey(r.to, kind, tz) === K || !(r.from <= t && t < r.to)) rbad++;
  }
  check(`AA-1: calendarRange gives the exact first and last minute of the local day, week and month (${rn} windows)`, rbad === 0, `${rbad} wrong`);
  // the new counting equals counting entry by entry with Intl (the engine before), on random budgets and history
  const refSpent = (b, kind, input, history, rule) => {
    const mine = [input.counterparty, ...(input.parties ?? [])].filter(Boolean);
    return Number(history.filter((h) => {
      if (kind === 'day' && !b.tz) { if (input.at == null || !Number.isFinite(h.at)) return false; if (new Date(h.at).toISOString().slice(0, 10) !== new Date(input.at).toISOString().slice(0, 10)) return false; }
      else if (Number.isFinite(h.at) && input.at != null) {
        if (kind !== 'day' && b.window === 'rolling') { if (!(h.at > input.at - (kind === 'week' ? 7 : 30) * 86400000)) return false; }
        else if (refKey(h.at, kind, b.tz ?? 'UTC') !== refKey(input.at, kind, b.tz ?? 'UTC')) return false;
      }
      for (const k of b.per ?? []) {
        if (k === 'counterparty') { const hs = [h.counterparty, ...(h.parties ?? [])].filter(Boolean); if (mine.length && hs.length && !hs.some((x) => mine.includes(x))) return false; }
        if (k === 'agent' && input.agent && h.agent && h.agent !== input.agent) return false;
      }
      return matchRule(rule, h, { unknownMatches: true }).matched;
    }).reduce((a, h) => a + h.valueUsd, 0).toFixed(6));
  };
  let ebad = 0, en = 0;
  for (let k = 0; k < 300; k++) {
    const b = { over: 'deny', daily_usd: 1000, ...(rnd() < 0.7 && { weekly_usd: 1000 }), ...(rnd() < 0.7 && { monthly_usd: 1000 }) };
    if ((b.weekly_usd || b.monthly_usd) && rnd() < 0.4) b.window = 'rolling';
    if (rnd() < 0.6 && b.window !== 'rolling') b.tz = ZS[Math.floor(rnd() * ZS.length)];
    if (rnd() < 0.4) b.per = rnd() < 0.5 ? 'counterparty' : ['agent', 'counterparty'];
    const d = validatePolicy(v2([{ name: 'b', when: rnd() < 0.5 ? { action: 'x402' } : { chain: { not_in: ['ethereum'] } }, effect: 'allow', budget: b }])).doc;
    if (!d) continue;
    const t = Date.parse('2026-01-01T00:00:00Z') + Math.floor(rnd() * 365 * 86400000);
    const mk = () => ({ type: rnd() < 0.8 ? 'x402' : 'swap', chain: rnd() < 0.9 ? 'base' : 'ethereum', counterparty: ['a.example', 'b.example', ''][Math.floor(rnd() * 3)], parties: rnd() < 0.3 ? [PAY_TO] : [], agent: ['buyer', 'trader', undefined][Math.floor(rnd() * 3)], valueUsd: Math.round(rnd() * 1000) / 100, at: rnd() < 0.97 ? t - Math.floor(rnd() * 40 * 86400000) + Math.floor(rnd() * 3 * 86400000) : undefined });
    const history = Array.from({ length: 80 }, mk);
    const input = { ...mk(), at: rnd() < 0.95 ? t : undefined };
    const got = applyRules(d, input, { history }).trace[0];
    if (!got?.matched) continue;
    const rule = d.rules[0], bb = rule.budget;
    for (const [key, kind, field] of [['daily_usd', 'day', 'spent_today_usd'], ['weekly_usd', 'week', 'spent_week_usd'], ['monthly_usd', 'month', 'spent_month_usd']]) {
      if (bb[key] == null) continue;
      en++;
      if (got.budget[field] !== refSpent(bb, kind, input, history, rule)) ebad++;
    }
  }
  check(`AA-1: interval counting equals entry-by-entry counting with Intl (${en} random budgets x windows, zones, rolling, per counterparty and agent, unknown times)`, ebad === 0 && en > 300, `${ebad} differ`);
  // cost: a month of one-a-minute payments (43,000 entries), 100 rules with daily, weekly and monthly budgets in a zone
  const T = Date.parse('2026-12-07T12:00:00Z');
  const big = Array.from({ length: 43000 }, (_, i) => ({ type: 'x402', chain: 'base', counterparty: 'api.example.com', valueUsd: 0.001, at: T - Math.floor(i * (30 * 86400000 / 43000)) - 1 }));
  const heavy = validatePolicy(v2(Array.from({ length: 100 }, (_, i) => ({ name: `cap-${i}`, when: { action: 'x402', ...(i % 2 && { chain: 'base' }) }, effect: 'allow', budget: { daily_usd: 1e6, weekly_usd: 1e6, monthly_usd: 1e6, tz: ZS[i % ZS.length], ...(i % 3 === 0 && { per: 'counterparty' }), over: 'deny' } })))).doc;
  const s0 = performance.now();
  const hr = applyRules(heavy, { type: 'x402', chain: 'base', counterparty: 'api.example.com', valueUsd: 0.001, at: T }, { history: big });
  const ms = performance.now() - s0;
  console.log(`  (one decision, 43,000 history entries, 100 zoned rules in ${ZS.length} zones: ${ms.toFixed(0)} ms)`);
  check('AA-1: one decision over 43,000 entries with 100 zoned daily / weekly / monthly budgets takes well under a second (was 72 s)', hr.decision === 'allow' && ms < 500, `${ms.toFixed(0)} ms`);
  let ticks = 0;
  applyRules(heavy, { type: 'x402', chain: 'base', counterparty: 'api.example.com', valueUsd: 0.001, at: T }, { history: big, tick: () => ticks++ });
  check('AA-1: the counting loop calls the lock heartbeat while it works', ticks > 0, String(ticks));
  const capped = applyRules(heavy, { type: 'x402', chain: 'base', counterparty: 'api.example.com', valueUsd: 0.001, at: T }, { history: big, limits: { work: 50000, ms: 60000 } });
  check('AA-1: past the work limit the decision is deny, and says why (deterministic: replay stops at the same point)', capped.decision === 'deny' && capped.limited && capped.reasons.some((x) => /counting its budgets was stopped because it would examine more than 50000/.test(x)), capped.reasons.slice(-1)[0]);
  const slow = applyRules(heavy, { type: 'x402', chain: 'base', counterparty: 'api.example.com', valueUsd: 0.001, at: T }, { history: big, limits: { work: 1e12, ms: -1 } });
  check('AA-1: past the time limit the decision is deny (backstop)', slow.decision === 'deny' && slow.reasons.some((x) => /took longer than -1 ms/.test(x)));
  check('AA-1: the default limits are 20 million units and 1.5 s; a deny base stays deny whatever the limit', BUDGET_LIMITS.work === 20_000_000 && BUDGET_LIMITS.ms === 1500 && applyRules(heavy, { type: 'x402', at: T, valueUsd: 1 }, { base: 'deny', history: big, limits: { work: 10, ms: 1 } }).decision === 'deny');
}
{
  // the lock: a holder that works longer than the old 5 s timeout, with a heartbeat, is never broken
  const L = await import('../src/lockfile.js');
  const lockUrl = pathToFileURL(path.join(root, 'src', 'lockfile.js')).href;
  const lf = path.join(dir, 'aa1.lock');
  const holder = spawn(process.execPath, ['--input-type=module', '-e', `const L = await import(${JSON.stringify(lockUrl)}); L.withFileLock(() => { console.log('held'); const end = Date.now() + 7000; while (Date.now() < end) { L.lockHeartbeat(); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50); } }, ${JSON.stringify(lf)}); console.log('released');`], { cwd: root });
  let hout = '';
  holder.stdout.on('data', (d) => { hout += d; });
  const holderDone = new Promise((res) => holder.on('close', res));
  while (!hout.includes('held')) await new Promise((r) => setTimeout(r, 20));
  const owner = JSON.parse(fs.readFileSync(lf, 'utf8'));
  check('AA-1 lock: the lock file names its owner (pid, host, token, start time)', owner.pid === holder.pid && typeof owner.host === 'string' && /^[0-9a-f]{24}$/.test(owner.token) && Number.isFinite(Date.parse(owner.started)));
  await new Promise((r) => setTimeout(r, 5500)); // past the old 5 s stale timeout, while the holder still works
  L.LOCK.waitMs = 300;
  let busy = null;
  try { L.withFileLock(() => {}, lf); } catch (e) { busy = e; }
  check('AA-1 lock: 5.5 s into a live holder with a fresh heartbeat, a waiter does not break the lock: LockBusyError, and the file is still the holder\'s', busy?.code === 'ELOCKBUSY' && JSON.parse(fs.readFileSync(lf, 'utf8')).token === owner.token, busy?.message);
  L.LOCK.waitMs = 15000;
  const t0 = Date.now();
  let ran = false;
  L.withFileLock(() => { ran = true; }, lf);
  check('AA-1 lock: a patient waiter gets the lock once the holder releases it', ran, `${Date.now() - t0} ms`);
  await holderDone;
  // a lock left by a process that is gone is broken at once
  const gone = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' });
  fs.writeFileSync(lf, JSON.stringify({ pid: Number(gone.stdout), host: os.hostname(), token: 'a'.repeat(24), started: new Date().toISOString() }));
  const t1 = Date.now();
  let ran2 = false;
  L.withFileLock(() => { ran2 = true; }, lf);
  check('AA-1 lock: a lock whose owner process is gone is broken at once', ran2 && Date.now() - t1 < 1000 && !fs.existsSync(lf), `${Date.now() - t1} ms`);
  // a live owner that stopped its heartbeat (hung) for longer than staleMs: broken
  const sleeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)']);
  fs.writeFileSync(lf, JSON.stringify({ pid: sleeper.pid, host: os.hostname(), token: 'b'.repeat(24), started: new Date().toISOString() }));
  const past = (Date.now() - 3000) / 1000;
  fs.utimesSync(lf, past, past);
  L.LOCK.staleMs = 2000;
  let ran3 = false;
  L.withFileLock(() => { ran3 = true; }, lf);
  check('AA-1 lock: a live owner without a heartbeat for longer than staleMs is broken', ran3);
  L.LOCK.staleMs = 30000;
  // and with a fresh heartbeat it is not
  fs.writeFileSync(lf, JSON.stringify({ pid: sleeper.pid, host: os.hostname(), token: 'c'.repeat(24), started: new Date().toISOString() }));
  L.LOCK.waitMs = 300;
  let busy2 = null;
  try { L.withFileLock(() => {}, lf); } catch (e) { busy2 = e; }
  check('AA-1 lock: a live owner with a fresh heartbeat is not broken', busy2?.code === 'ELOCKBUSY' && fs.existsSync(lf));
  // reserveSpend refuses (deny) when the ledger lock cannot be taken
  const ledgerLock = path.join(dir, 'ledger.jsonl.lock');
  fs.writeFileSync(ledgerLock, JSON.stringify({ pid: sleeper.pid, host: os.hostname(), token: 'd'.repeat(24), started: new Date().toISOString() }));
  const prior = evaluate({ valueUsd: 0.2, merchant: 'lock.example', action: { type: 'x402', chain: 'base' } });
  const refused = P.reserveSpend(prior, 0.2);
  check('AA-1 lock: reserveSpend with the ledger lock held by a live process → deny, no claim, the reason says so', prior.decision === 'allow' && !refused.claim && refused.policy.decision === 'deny' && refused.policy.reasons.some((x) => /ledger is locked.*refused rather than reserved without the lock/.test(x)), JSON.stringify(refused.policy?.reasons?.slice(-1)));
  fs.rmSync(ledgerLock, { force: true });
  L.LOCK.waitMs = 15000;
  sleeper.kill();
  fs.rmSync(lf, { force: true });
  const again = P.reserveSpend(prior, 0.2);
  check('AA-1 lock: with the lock free the same reservation is made', Boolean(again.claim));
  P.releaseClaim(again.claim);
}

/* ---------------- AA-4: an approve() names its token; AA-5: IPv6 merchants ---------------- */
{
  const { txAction } = await import('../src/onchain.js');
  const ATTACKER = '0x' + 'ee'.repeat(20);
  const usdcOnly = validatePolicy(v2([{ name: 'usdc-only', when: { asset: { not_in: [USDC] } }, effect: 'deny' }])).doc;
  const approveData = '0x095ea7b3' + ATTACKER.slice(2).padStart(64, '0') + 'f'.repeat(64);
  const a = txAction({ chain: 'base', to: WETH, data: approveData, changes: [], symbol: 'ETH', approvals: [{ token: WETH, spender: ATTACKER, raw: 2n ** 256n - 1n }], metas: [{ address: WETH, symbol: 'WETH' }] });
  const act = PF.normAction(a);
  check('AA-4: txAction for approve(attacker, max) on WETH names WETH (address and symbol) and counts one allowance', act.type === 'contract_call' && act.assets.includes(WETH) && act.assets.includes('weth') && act.approvals === 1, JSON.stringify(act));
  check('AA-4: an asset allow-list (USDC only) refuses that approve (before: allow, the action named no token)', applyRules(usdcOnly, { ...act, counterparty: WETH, parties: [ATTACKER], agent: SINGLE_AGENT, valueUsd: 0, at: Date.now() }).decision === 'deny');
  check('AA-4: an approve of USDC itself passes the USDC allow-list', applyRules(usdcOnly, { ...PF.normAction(txAction({ chain: 'base', to: USDC, data: approveData, changes: [], approvals: [{ token: USDC, spender: ATTACKER, raw: 5n }], metas: [] })), counterparty: USDC, agent: SINGLE_AGENT, valueUsd: 0, at: Date.now() }).decision === 'allow');
  const revoke = PF.normAction(txAction({ chain: 'base', to: WETH, data: '0x095ea7b3' + ATTACKER.slice(2).padStart(64, '0') + '0'.repeat(64), changes: [], approvals: [] }));
  check('AA-4: a revoke grants nothing: no allowance counted (revoking stays a revoke)', revoke.type === 'revoke' && revoke.approvals === undefined);
  const bare = { type: 'contract_call', chain: 'base', contract: WETH, method: '0x095ea7b3', counterparty: WETH, valueUsd: 0, at: Date.now() };
  check('AA-4: a contract call that grants an allowance but names no token: the asset allow-list applies fail closed; a plain contract call stays out of it', hit({ asset: { not_in: [USDC] } }, { ...bare, approvals: 1 }, { failClosed: true }) && !hit({ asset: { not_in: [USDC] } }, bare, { failClosed: true }));
  const { normCounterparty } = await import('../src/config.js');
  const m = (e) => { const p = validatePolicy(v2([{ name: 'm', effect: 'deny', when: { action: 'x402', merchant: { not_in: [e] } } }])); return p.doc ? p.doc.rules[0].when.merchant.not_in[0] : `ERROR ${p.errors[0]}`; };
  check('AA-5: a bracketed IPv6 merchant with a port other than 443 is refused (before: the port was dropped silently)', /port other than 443/.test(m('[2001:db8::1]:8443')) && /port other than 443/.test(m('[2001:db8::1]:1')));
  check('AA-5: "[2001:DB8::1]:443" and "[2001:0db8:0::1]" are the merchant a URL to that address names', m('[2001:DB8::1]:443') === normCounterparty(new URL('https://[2001:db8::1]:443/x').host) && m('[2001:0db8:0::1]') === '[2001:db8::1]');
  check('AA-5: a bare IPv6 literal has no port: "2001:db8::1:443" is the address [2001:db8::1:443], not [2001:db8::1]', m('2001:db8::1:443') === '[2001:db8::1:443]' && m('2001:db8::1:443') === normCounterparty(new URL('https://[2001:db8::1:443]/x').host) && m('2001:db8::7:1') === '[2001:db8::7:1]');
  check('AA-5: an IPv6 merchant list matches the paid URL\'s host', !hit({ merchant: { not_in: ['[2001:db8::1]:443'] } }, { ...X, counterparty: normCounterparty(new URL('https://[2001:db8::1]:8443/x').host) }) && hit({ merchant: { not_in: ['[2001:db8::1]'] } }, { ...X, counterparty: normCounterparty(new URL('https://[2001:db8::2]/x').host) }));
  check('AA-5: a host that merely starts with 0x (0xshop.io) is a merchant, not an address', m('0xshop.io') === '0xshop.io' && !hit({ merchant: { not_in: ['0xshop.io'] } }, { ...X, counterparty: '0xshop.io' }, { failClosed: true }) && /not an address/.test(m(PAY_TO)));
  rejects('AA-5: a malformed bracketed merchant', v2([{ name: 'a', effect: 'deny', when: { merchant: '[2001:db8::zz]' } }]), /bracketed IPv6|IPv6/);
}

/* ---------------- fuzz: random version 2 files never widen what the environment allows ---------------- */
let seed = 0xc0ffee;
const rand = () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const pick = (a) => a[Math.floor(rand() * a.length)];
const some = (a) => [...new Set(Array.from({ length: 1 + Math.floor(rand() * 3) }, () => pick(a)))];
const CH = ['ethereum', 'base', 'base-sepolia', 'arbitrum'];
const AC = ['transfer', 'contract_call', 'revoke', 'swap', 'x402'];
const HOSTS = ['api.example.com', 'shop.example', 'kyberswap', PAY_TO, 'x.b.example', '0x3333333333333333333333333333333333333333'];
const MERCH = ['api.example.com', 'shop.example', '*.b.example', '*.example.com'];
const AGENTS = ['buyer', 'trader', SINGLE_AGENT];
const ZONES = ['UTC', 'Europe/Berlin', 'America/New_York', 'Asia/Tokyo', 'Australia/Lord_Howe', 'Pacific/Kiritimati'];
const listOrSet = (vals) => (rand() < 0.4 ? some(vals) : rand() < 0.5 ? { not_in: some(vals) } : { in: some(vals), not_in: some(vals) });
function genRule(i) {
  const when = {};
  const maybe = (p, f) => { if (rand() < p) f(); };
  maybe(0.3, () => { when.chain = listOrSet(CH); });
  maybe(0.4, () => { when.action = listOrSet(AC); });
  maybe(0.2, () => { when.asset = listOrSet(['usdc', 'eth', 'native', USDC, WETH]); if (when.asset.not_in) when.asset.not_in.push(USDC); });
  maybe(0.25, () => { when.counterparty = listOrSet(['api.example.com', '*.example.com', 'shop.example', 'kyberswap', PAY_TO]); });
  maybe(0.25, () => { when.merchant = listOrSet(MERCH); });
  maybe(0.25, () => { when.agent = listOrSet(AGENTS); });
  maybe(0.25, () => { const a = Math.round(rand() * 50); when.usd = rand() < 0.5 ? { min: a } : { max: a }; });
  const hm = (n) => `${String(Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}`;
  maybe(0.2, () => { const f = Math.floor(rand() * 1440), t = (f + 1 + Math.floor(rand() * 1438)) % 1440 || 1440; when.hours = { from: rand() < 0.3 && f % 60 === 0 ? f / 60 : hm(f), to: hm(t) }; });
  maybe(0.15, () => { when.days = some(['sat', 'sun', 'mon', 'wed']); });
  if ((when.hours || when.days) && rand() < 0.6) when.tz = pick(ZONES);
  const r = { name: `g${i}`, when, effect: pick(EFFECTS) };
  if (rand() < 0.45) {
    const b = { over: pick(['needs_approval', 'deny']) };
    maybe(0.4, () => { b.per_tx_usd = Math.round(rand() * 30); });
    maybe(0.4, () => { b.daily_usd = Math.round(rand() * 60); });
    maybe(0.4, () => { b.weekly_usd = Math.round(rand() * 100); });
    maybe(0.4, () => { b.monthly_usd = Math.round(rand() * 200); });
    if (b.per_tx_usd == null && b.daily_usd == null && b.weekly_usd == null && b.monthly_usd == null) b.monthly_usd = 20;
    if (b.weekly_usd != null || b.monthly_usd != null) maybe(0.5, () => { b.window = pick(['calendar', 'rolling']); });
    if (b.daily_usd != null || b.weekly_usd != null || b.monthly_usd != null) maybe(0.4, () => { b.per = some(['counterparty', 'agent']); });
    if (b.daily_usd != null || ((b.weekly_usd != null || b.monthly_usd != null) && b.window !== 'rolling')) maybe(0.3, () => { b.tz = pick(ZONES); });
    r.budget = b;
  }
  return r;
}
const genDoc = (n = 1 + Math.floor(rand() * 6)) => { const d = validatePolicy(v2(Array.from({ length: n }, (_, i) => genRule(i)))); if (!d.doc) throw new Error(d.errors.join('; ')); return d.doc; };
const genInput = () => ({ type: pick([...AC, undefined]), chain: pick([...CH, undefined]), assets: rand() < 0.7 ? some(['usdc', 'eth', 'native', USDC, WETH]) : undefined, counterparty: pick(HOSTS), parties: rand() < 0.3 ? [PAY_TO] : [], agent: pick([...AGENTS, undefined]), valueUsd: Math.round(rand() * 4000) / 100, at: rand() < 0.95 ? at('2026-10-01T00:00:00Z') + Math.floor(rand() * 70 * 86400000) : undefined });
{
  let loosened = 0, nonMono = 0, n = 0, threw = 0;
  for (let k = 0; k < 3000; k++) {
    let d;
    try { d = genDoc(); } catch (e) { threw++; continue; }
    const input = genInput(), history = Array.from({ length: Math.floor(rand() * 6) }, genInput);
    for (const base of EFFECTS) {
      n++;
      const r = applyRules(d, input, { base, history });
      if (rank(r.decision) < rank(base)) loosened++;
      const extra = validatePolicy(v2([...d.rules.map(({ name, when, effect, budget }) => ({ name, when, effect, ...(budget && { budget }) })), { ...genRule(99), name: 'extra' }])).doc;
      if (extra && rank(applyRules(extra, input, { base, history }).decision) < rank(r.decision)) nonMono++;
    }
  }
  check(`fuzz: ${n} random version 2 (policy, action, base) triples: the file never loosens the base decision`, loosened === 0 && threw === 0, `${loosened} loosened, ${threw} generator errors`);
  check('fuzz: adding a random version 2 rule never lowers a decision', nonMono === 0, String(nonMono));
}
{
  // through evaluate(): the environment (lists, limits, a grant) first, then a random version 2 file
  const g = createGrant({ counterparty: 'shop.example', maxUsdTotal: 40, hours: 24, createdVia: 'test', now: Date.now() });
  let loosened = 0, keptCover = 0, denyLost = 0, n = 0, covered = 0;
  for (let k = 0; k < 1200; k++) {
    const d = genDoc();
    const input = genInput();
    const addr = /^0x/.test(input.counterparty);
    const args = { valueUsd: input.valueUsd, ...(addr ? { recipient: input.counterparty } : { merchant: input.counterparty }), parties: input.parties, action: { type: input.type, chain: input.chain, assets: input.assets }, ...(input.type === 'x402' && { x402: true }), now: Date.now() };
    const env = evaluate({ ...args, policyDoc: null });
    const out = evaluate({ ...args, policyDoc: d });
    n++;
    if (env.grant) covered++;
    if (rank(out.decision) < rank(env.decision)) loosened++;
    if (out.decision === 'allow' && (env.decision !== 'allow' || out.grant !== env.grant || out.session !== env.session)) loosened++;
    if (rank(out.decision) > rank(env.decision) && (out.grant || out.session)) keptCover++;
    if (env.decision === 'deny' && out.decision !== 'deny') denyLost++;
  }
  check(`fuzz: ${n} random version 2 files × actions through evaluate(): never looser than the environment`, loosened === 0 && denyLost === 0, `${loosened} looser, ${denyLost} deny lost`);
  check('fuzz: a tightened decision never keeps a grant or session', keptCover === 0, `${keptCover} (${covered} grant-covered by the environment, grant ${g.id})`);
}
{
  // random JSON shapes with known, misspelt and version 2 keys: never a throw, never a silent failure
  const KEYS = ['chain', 'action', 'asset', 'counterparty', 'merchant', 'agent', 'hours', 'tz', 'days', 'usd', 'in', 'not_in', 'notin', 'agnet', 'weekly_usd', 'monthly_usd', 'window', 'per', 'over', 'from', 'to', 'min', 'max'];
  const VALS = () => pick([null, true, 0, -1, 1.5, 24, 1e308, '', 'base', 'UTC', 'Europe/Berlin', '+02:00', '22:00', '24:00', 'buyer', '_single', 'Bad Id', '*.com', 'api.example.com:8443', [], ['base'], {}, { not_in: ['x'] }, { in: [] }, { from: 1, to: 1 }]);
  const obj = (depth) => Object.fromEntries(Array.from({ length: Math.floor(rand() * 4) }, () => [pick(KEYS), depth > 2 || rand() < 0.6 ? VALS() : obj(depth + 1)]));
  let threw = 0, silent = 0, loaded = 0;
  for (let k = 0; k < 3000; k++) {
    const raw = { version: pick([1, 2, 2, 3]), rules: [{ name: 'f', effect: pick(EFFECTS), when: obj(0), ...(rand() < 0.4 && { budget: obj(1) }) }] };
    try { const p = validatePolicy(raw); if (!p.doc && !p.errors.length) silent++; if (p.doc) loaded++; } catch { threw++; }
  }
  check(`fuzz: 3000 random rule shapes (version 2 keys, typos, bad values) never throw, and every failure names an error (${loaded} loaded)`, !threw && !silent, `${threw} threw, ${silent} silent`);
}

fs.rmSync(dir, { recursive: true, force: true });
console.log(failed ? `\n${failed} check(s) failed, ${passed} passed` : `\nall ${passed} policy version 2 checks passed`);
process.exit(failed ? 1 : 0);
