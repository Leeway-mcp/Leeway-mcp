// Policy as code (leeway.policy.json): the strict parser, the tighten-only invariant (property tests over generated
// rules), rule matching and the trace, the policy file inside real decisions (x402 payments, send_transaction, the
// approval reason and the ledger), `policy replay` on a synthetic ledger, the `policy test` runner's exit codes, the
// policy_explain MCP tool, doctor, and LEEWAY_POLICY_FILE being environment-only. Offline.
process.env.LEEWAY_X402_ALLOW_LOOPBACK = 'on'; // the mock x402 / MPP merchants are on 127.0.0.1 (since 1.4.0 merchants are public https only without it); child processes inherit it
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { generatePrivateKey } from 'viem/accounts';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const examples = path.resolve(root, '..', 'examples', 'policies');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-pac-'));
const write = (name, obj) => { const f = path.join(dir, name); fs.writeFileSync(f, typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2)); return f; };

// the policy file in force for this process: x402 payments to the mock merchant above $0.04 ask, and plain transfers
// on base-sepolia are refused
const PAY_TO = '0x2222222222222222222222222222222222222222';
const activeFile = write('active.policy.json', {
  version: 1, description: 'test policy in force',
  rules: [
    { name: 'x402-over-4c', description: 'x402 above 4 cents asks', when: { action: 'x402', usd: { min: 0.04 } }, effect: 'needs_approval' },
    { name: 'x402-cap', when: { action: 'x402' }, effect: 'allow', budget: { daily_usd: 1, over: 'deny' } },
    { name: 'no-transfers', description: 'no plain transfers on the testnet', when: { action: 'transfer', chain: 'base-sepolia' }, effect: 'deny' },
    { name: 'noted', when: { action: 'x402' }, effect: 'allow' },
  ],
});
Object.assign(process.env, {
  LEEWAY_CONFIG: 'none',
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'), LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'),
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_OWNER_PUBKEY: '',
  LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '1',
  LEEWAY_MAX_TX_PER_HOUR: '100000', LEEWAY_MAX_MICRO_PER_HOUR: '100000', LEEWAY_REQUIRE_APPROVAL: 'true',
  LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: 'bad.example', LEEWAY_COUNTERPARTY_LIMITS: '',
  LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_APPROVAL_WEBHOOK: '',
  LEEWAY_AGENT_KEY: generatePrivateKey(), LEEWAY_AGENT_KEY_FILE: path.join(dir, 'none.json'), LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_ACCOUNT: 'eoa',
  LEEWAY_SESSION_HTTP_LOOPBACK: 'on', LEEWAY_POLICY_FILE: activeFile,
});
for (const k of ['LEEWAY_SESSION_MAX_HOURS', 'LEEWAY_SESSION_DAILY_CAP_USD', 'LEEWAY_GRANT_MAX_HOURS', 'LEEWAY_GRANT_MAX_USD', 'LEEWAY_CONTRACT_ALLOWLIST', 'LEEWAY_STRICT_CONTRACT_CALLS', 'LEEWAY_PROFILE', 'LEEWAY_TOOLS']) delete process.env[k];
const baseEnv = { ...process.env };

const realFetch = globalThis.fetch;
await import('./fixtures/chain-stub.mjs'); // RPC answered locally, everything else blocked

const PF = await import('../src/policyfile.js');
const { parsePolicy, parseStrictJson, validatePolicy, applyRules, matchRule, stricter, rank, normAction, loadPolicyFile, entryContext, canonicalJson, EFFECTS } = PF;
const P = await import('../src/policy.js');
const { evaluate, record, createGrant, createSession, activePolicyFile, readLedgerSpends, verifyLedger } = P;
const { payX402, executeTx } = await import('../src/execute.js');
const { getApproval, decide } = await import('../src/approvals.js');
const { mergeConfig, ENV_ONLY } = await import('../src/configfile.js');
const { configErrors } = await import('../src/config.js');
const { ctx: toolCtx } = await import('../src/tools.js');
const { READ_TOOLS, PROFILES } = await import('../src/profiles.js');

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (cond) passed++; else failed++; };
const errs = (text) => parsePolicy(text).errors.join(' | ');
const rejects = (label, text, re) => { const p = parsePolicy(typeof text === 'string' ? text : JSON.stringify(text)); check(`parser rejects ${label}`, !p.doc && re.test(p.errors.join(' | ')), p.errors.join(' | ').slice(0, 160)); };
const doc1 = (rules, extra = {}) => ({ version: 1, rules, ...extra });
const rule = (r) => ({ name: 'r', effect: 'deny', ...r });

/* ---------------- the policy file in force ---------------- */
check('LEEWAY_POLICY_FILE loads at start: 4 rules, no configuration error', activePolicyFile().doc?.rules.length === 4 && !configErrors.length, configErrors.join('; '));

/* ---------------- parser: malformed and duplicate input ---------------- */
for (const f of fs.readdirSync(examples).filter((x) => x.endsWith('.json'))) {
  const p = loadPolicyFile(path.join(examples, f));
  check(`example ${f} is valid`, Boolean(p.doc) && !p.errors.length, p.errors.join('; '));
}
rejects('a trailing comma', '{"version":1,"rules":[],}', /expected a key/);
rejects('an unquoted key', '{version:1,"rules":[]}', /expected a key/);
rejects('single quotes', "{'version':1,'rules':[]}", /expected a key/);
rejects('a comment', '{"version":1, // c\n"rules":[]}', /expected a key|unexpected/);
rejects('data after the value', '{"version":1,"rules":[]} {}', /after the end/);
rejects('an unterminated string', '{"version":1,"rules":[{"name":"x', /unterminated/);
rejects('a raw control character in a string', '{"version":1,"description":"a\u0001b","rules":[]}', /control character/);
rejects('an invalid escape', '{"version":1,"description":"a\\qb","rules":[]}', /invalid escape/);
rejects('NaN / Infinity', '{"version":NaN,"rules":[]}', /unexpected/);
rejects('a leading zero number', '{"version":01,"rules":[]}', /expected/);
rejects('an empty file', '', /unexpected end/);
rejects('a duplicate top-level key', '{"version":1,"rules":[],"rules":[]}', /duplicate key "rules"/);
rejects('a duplicate key in a rule', '{"version":1,"rules":[{"name":"a","effect":"deny","effect":"allow"}]}', /duplicate key "effect"/);
rejects('a duplicate condition', '{"version":1,"rules":[{"name":"a","effect":"deny","when":{"chain":"base","chain":"ethereum"}}]}', /duplicate key "chain"/);
rejects('a duplicate key deep inside', '{"version":1,"rules":[{"name":"a","effect":"deny","when":{"usd":{"min":1,"min":2}}}]}', /duplicate key "min"/);
rejects('a duplicate key spelled with an escape', '{"version":1,"rules":[],"\\u0072ules":[]}', /duplicate key "rules"/);
rejects('nesting deeper than 16', `{"version":1,"rules":[],"x":${'['.repeat(20)}${']'.repeat(20)}}`, /nesting deeper/);
{
  const p = parsePolicy('{"version":1,"rules":[],"__proto__":{"polluted":true}}');
  check('parser: "__proto__" is an unknown key, nothing is polluted', !p.doc && /unknown top-level key "__proto__"/.test(p.errors.join()) && ({}).polluted === undefined);
  const q = parseStrictJson('{"__proto__":{"a":1},"constructor":2}');
  check('strict JSON objects have no prototype', q.value && Object.getPrototypeOf(q.value) === null && q.value.constructor === 2);
}
rejects('a missing version', { rules: [] }, /"version" must be 1 or 2/);
rejects('version 3 (not yet defined)', { version: 3, rules: [] }, /"version" must be 1 or 2/);
rejects('a missing rules list', { version: 1 }, /"rules" must be a list/);
rejects('an unknown top-level key', doc1([], { limits: {} }), /unknown top-level key "limits"/);
rejects('an unknown rule key', doc1([rule({ priority: 1 })]), /unknown key "priority"/);
rejects('an unknown condition', doc1([rule({ when: { network: 'base' } })]), /unknown condition "network"/);
rejects('an unknown effect', doc1([rule({ effect: 'allow_always' })]), /"effect" must be one of/);
rejects('a missing name', doc1([{ effect: 'deny' }]), /"name" must be/);
rejects('a bad name', doc1([rule({ name: '-x y' })]), /"name" must be/);
rejects('duplicate rule names (any case)', doc1([rule({ name: 'Same' }), rule({ name: 'same' })]), /duplicate rule name/);
rejects('an empty condition list', doc1([rule({ when: { chain: [] } })]), /empty list never matches/);
rejects('an unknown chain (a typo would never match)', doc1([rule({ when: { chain: 'bas' } })]), /unknown chain/);
rejects('an unknown action', doc1([rule({ when: { action: 'bridge' } })]), /unknown action/);
rejects('a wildcard on a public suffix', doc1([rule({ when: { counterparty: '*.com' } })]), /public suffix|two labels/);
rejects('a wildcard on a shared hosting suffix', doc1([rule({ when: { counterparty: '*.github.io' } })]), /public suffix/);
rejects('a wildcard above a suffix', doc1([rule({ when: { counterparty: '*.amazonaws.com' } })]), /public suffix/);
rejects('an inner wildcard', doc1([rule({ when: { counterparty: 'api.*.example.com' } })]), /leading "\*\."/);
rejects('a host with a path', doc1([rule({ when: { counterparty: 'api.example.com/pay' } })]), /not a host/);
rejects('a wildcard with a port', doc1([rule({ when: { counterparty: '*.example.com:8443' } })]), /port/);
rejects('a malformed contract', doc1([rule({ when: { contract: '0x1234' } })]), /0x address/);
rejects('a malformed selector', doc1([rule({ when: { method: '0x1234' } })]), /selector/);
rejects('a malformed signature', doc1([rule({ when: { method: 'transfer(address' } })]), /selector|signature/);
rejects('usd min above max', doc1([rule({ when: { usd: { min: 5, max: 1 } } })]), /min is above max/);
rejects('a negative amount', doc1([rule({ when: { usd: { min: -1 } } })]), /number from 0/);
rejects('a string amount', doc1([rule({ when: { usd: { min: '5' } } })]), /number from 0/);
rejects('an empty range', doc1([rule({ when: { usd: {} } })]), /give min, max or both/);
rejects('fractional slippage', doc1([rule({ when: { slippage_bps: { min: 1.5 } } })]), /whole number/);
rejects('utc_hours covering the whole day', doc1([rule({ when: { utc_hours: { from: 0, to: 24 } } })]), /utc_hours/);
rejects('utc_hours out of range', doc1([rule({ when: { utc_hours: { from: 25, to: 3 } } })]), /utc_hours/);
rejects('an unknown day', doc1([rule({ when: { days: ['funday'] } })]), /day name/);
rejects('a budget without amounts', doc1([rule({ budget: { over: 'deny' } })]), /give per_tx_usd, daily_usd or both/);
rejects('a budget whose overflow would allow', doc1([rule({ effect: 'allow', budget: { daily_usd: 1, over: 'allow' } })]), /over: must be needs_approval or deny/);
rejects('a negative budget', doc1([rule({ budget: { daily_usd: -1 } })]), /USD amount from 0/);
rejects('more than 200 rules', doc1(Array.from({ length: 201 }, (_, i) => rule({ name: `r${i}` }))), /at most 200 rules/);
rejects('a file above 64 KB', `{"version":1,"description":"${'x'.repeat(70 * 1024)}","rules":[]}`, /64 KB/);
{
  const p = loadPolicyFile(write('p.yaml', 'version: 1\nrules: []\n'));
  check('a YAML file is refused (JSON only)', !p.doc && /JSON only/.test(p.errors.join()));
  const missing = loadPolicyFile(path.join(dir, 'nope.json'));
  check('a configured file that does not exist is an error (fail closed)', !missing.doc && /does not exist/.test(missing.errors.join()));
  fs.mkdirSync(path.join(dir, 'adir.json'));
  check('a directory is refused', /not a regular file/.test(loadPolicyFile(path.join(dir, 'adir.json')).errors.join()));
  let linked = false;
  try { fs.symlinkSync(activeFile, path.join(dir, 'link.json')); linked = true; } catch { /* no symlink privilege (Windows) */ }
  if (linked) check('a symlink is refused (O_NOFOLLOW / lstat)', /symlink/.test(loadPolicyFile(path.join(dir, 'link.json')).errors.join()));
  else console.log('- symlink check skipped: no privilege to create one here');
}
{
  const a = validatePolicy(parseStrictJson(JSON.stringify(doc1([{ name: 'n', effect: 'deny', when: { chain: ['Base', 'ethereum', 'base'], counterparty: ['API.Example.com.', 'bücher.example'], method: 'transfer(address,uint256)', days: ['Saturday', 'sun'] } }]))).value);
  const b = validatePolicy(parseStrictJson('{"rules":[{"when":{"days":["sun","sat"],"method":["0xA9059CBB"],"counterparty":["xn--bcher-kva.example","api.example.com"],"chain":["ethereum","base"]},"effect":"deny","name":"n"}],"version":1}').value);
  check('canonical form: order, case, IDN, trailing dots, signatures and day names do not change the sha256', a.doc && b.doc && a.doc.sha256 === b.doc.sha256, `${a.doc?.sha256.slice(0, 12)} / ${b.doc?.sha256.slice(0, 12)}`);
  check('canonical form: method signature stored as its selector', a.doc.rules[0].when.method[0] === '0xa9059cbb' && a.doc.rules[0].when.counterparty.includes('xn--bcher-kva.example') && a.doc.rules[0].when.counterparty.includes('api.example.com'));
  check('an allow rule without a budget is accepted with a warning (it changes nothing)', validatePolicy(doc1([{ name: 'a', effect: 'allow' }])).warnings.some((w) => /changes nothing/.test(w)));
}

/* ---------------- fuzz: mutated files never throw, and either load or name an error ---------------- */
let seed = 0x5eed;
const rand = () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const pick = (a) => a[Math.floor(rand() * a.length)];
{
  const srcs = fs.readdirSync(examples).filter((x) => x.endsWith('.json')).map((f) => fs.readFileSync(path.join(examples, f), 'utf8'));
  let threw = 0, bad = 0;
  for (let n = 0; n < 1500; n++) {
    let s = pick(srcs);
    for (let k = 1 + Math.floor(rand() * 3); k > 0; k--) {
      const i = Math.floor(rand() * s.length);
      const op = rand();
      s = op < 0.33 ? s.slice(0, i) + s.slice(i + 1) : op < 0.66 ? s.slice(0, i) + pick(['"', '{', '}', ',', ':', '[', ']', '0', '-', 'x', '\\', ' ', '\u0000', '*']) + s.slice(i) : s.slice(0, i) + s.slice(i, i + 20) + s.slice(i);
    }
    try { const p = parsePolicy(s); if (!p.doc && !p.errors.length) bad++; } catch { threw++; }
  }
  check('fuzz: 1500 mutated policy files never throw, and every failure names an error', !threw && !bad, `${threw} threw, ${bad} silent`);
}

/* ---------------- matching ---------------- */
const mk = (when, effect = 'deny', extra = {}) => validatePolicy(doc1([{ name: 'm', effect, when, ...extra }])).doc;
const at = (iso) => Date.parse(iso);
const IN = { type: 'x402', chain: 'base', assets: ['usdc', '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'], counterparty: 'api.example.com', parties: [PAY_TO], valueUsd: 0.5, at: at('2026-12-02T10:30:00Z'), slippageBps: 30, contract: '0x1111111111111111111111111111111111111111', method: '0xa9059cbb' };
const hit = (when, input = IN, o) => matchRule(mk(when).rules[0], input, o).matched;
check('match: chain', hit({ chain: 'base' }) && !hit({ chain: 'ethereum' }));
check('match: chain list is OR', hit({ chain: ['ethereum', 'base'] }));
check('match: action', hit({ action: 'x402' }) && !hit({ action: 'swap' }));
check('match: asset by symbol (any case) or address', hit({ asset: 'USDC' }) && hit({ asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' }) && !hit({ asset: 'eth' }));
check('match: counterparty exact, canonical spelling', hit({ counterparty: 'API.example.com.' }) && !hit({ counterparty: 'example.com' }));
check('match: counterparty wildcard covers subdomains, not the apex', hit({ counterparty: '*.example.com' }) && !hit({ counterparty: '*.example.com' }, { ...IN, counterparty: 'example.com', parties: [] }));
check('match: lookalike hosts do not match a wildcard', !hit({ counterparty: '*.example.com' }, { ...IN, counterparty: 'evilexample.com', parties: [] }) && !hit({ counterparty: '*.example.com' }, { ...IN, counterparty: 'example.com.evil.io', parties: [] }));
check('match: counterparty also matches whoever receives value (pay-to, recipients)', hit({ counterparty: PAY_TO }));
check('match: contract and method (selector or signature)', hit({ contract: IN.contract, method: 'transfer(address,uint256)' }) && !hit({ method: '0x095ea7b3' }));
check('match: usd range inclusive', hit({ usd: { min: 0.5 } }) && hit({ usd: { max: 0.5 } }) && !hit({ usd: { min: 0.51 } }) && !hit({ usd: { max: 0.49 } }));
check('match: slippage range', hit({ slippage_bps: { max: 30 } }) && !hit({ slippage_bps: { min: 31 } }));
check('match: utc_hours window', hit({ utc_hours: { from: 9, to: 17 } }) && !hit({ utc_hours: { from: 11, to: 17 } }));
check('match: utc_hours wrapping past midnight', hit({ utc_hours: { from: 22, to: 11 } }) && !hit({ utc_hours: { from: 22, to: 6 } }) && hit({ utc_hours: { from: 22, to: 6 } }, { ...IN, at: at('2026-12-02T23:59:00Z') }));
check('match: days (2026-12-02 is a Wednesday)', hit({ days: ['wed'] }) && !hit({ days: ['sat', 'sun'] }));
check('match: every condition must hold (AND)', hit({ chain: 'base', action: 'x402', usd: { max: 1 } }) && !hit({ chain: 'base', action: 'swap' }));
check('match: a rule without conditions matches everything', hit({}));
check('match: a condition on a field the action does not have does not match', !hit({ slippage_bps: { min: 0 } }, { ...IN, slippageBps: undefined }) && !hit({ chain: 'base' }, { ...IN, chain: undefined }));
check('match: budget counting treats unknown fields as matching (counts more, never less)', hit({ chain: 'base' }, { ...IN, chain: undefined }, { unknownMatches: true }));
check('normAction drops what it cannot trust', canonicalJson(normAction({ type: 'SWAP', chain: 'nochain', contract: '0x12', method: 'transfer', assets: ['USDC', 5], slippageBps: '30' })) === canonicalJson({ type: 'swap', assets: ['usdc'] }));

/* ---------------- trace and budgets (pure) ---------------- */
{
  const d = validatePolicy(doc1([
    { name: 'a', when: { action: 'swap' }, effect: 'deny' },
    { name: 'b', description: 'x402 above 10c', when: { action: 'x402', usd: { min: 0.1 } }, effect: 'needs_approval' },
    { name: 'c', when: { action: 'x402' }, effect: 'allow', budget: { per_tx_usd: 1, daily_usd: 2 } },
  ])).doc;
  const r = applyRules(d, IN, { base: 'allow' });
  check('trace: every rule is listed, with the condition that failed', r.trace.length === 3 && r.trace[0].matched === false && r.trace[0].failed === 'action' && r.trace[1].matched && r.trace[2].matched);
  check('trace: decision and matched rules', r.decision === 'needs_approval' && canonicalJson(r.matched.map((m) => m.rule)) === '["b","c"]');
  check('trace: the reason names the rule and its description', r.reasons.some((x) => x === 'policy rule "b": needs_approval (x402 above 10c)'));
  const hist = [{ ...IN, valueUsd: 1.2, at: at('2026-12-02T08:00:00Z') }, { ...IN, valueUsd: 0.4, at: at('2026-12-01T08:00:00Z') }];
  const b = applyRules(d, IN, { base: 'allow', history: hist });
  check('daily budget: same UTC day counted ($1.20 + $0.50 of $2 fits)', b.trace[2].budget.spent_today_usd === 1.2 && !b.reasons.some((x) => /daily budget/.test(x)));
  const over = applyRules(d, { ...IN, valueUsd: 0.9 }, { base: 'allow', history: hist });
  check('daily budget: exceeded → its "over" effect, named in the reason', over.decision === 'needs_approval' && over.reasons.some((x) => /"c": above its daily budget \(\$1\.20 spent today \+ \$0\.90 of \$2\)/.test(x)));
  const pertx = applyRules(d, { ...IN, valueUsd: 1.5 }, { base: 'allow' });
  check('per-transaction budget exceeded', pertx.reasons.some((x) => /"c": \$1\.50 is above its per-transaction budget of \$1/.test(x)));
}

/* ---------------- the invariant: the file can never loosen anything (property tests) ---------------- */
const CH = ['ethereum', 'base', 'base-sepolia', 'arbitrum'];
const AC = ['transfer', 'contract_call', 'revoke', 'swap', 'x402'];
const HOSTS = ['api.example.com', 'shop.example', 'kyberswap', PAY_TO, 'bad.example', '0x3333333333333333333333333333333333333333'];
const PATS = ['api.example.com', '*.example.com', 'shop.example', 'kyberswap', PAY_TO];
function genRule(i) {
  const when = {};
  const maybe = (p, f) => { if (rand() < p) f(); };
  maybe(0.3, () => { when.chain = [pick(CH)]; });
  maybe(0.4, () => { when.action = [pick(AC), pick(AC)]; });
  maybe(0.2, () => { when.asset = [pick(['usdc', 'eth', 'native'])]; });
  maybe(0.3, () => { when.counterparty = [pick(PATS)]; });
  maybe(0.1, () => { when.method = [pick(['0xa9059cbb', 'approve(address,uint256)'])]; });
  maybe(0.3, () => { const a = Math.round(rand() * 50); when.usd = rand() < 0.5 ? { min: a } : { max: a }; });
  maybe(0.15, () => { when.slippage_bps = { min: Math.floor(rand() * 200) }; });
  maybe(0.15, () => { const f = Math.floor(rand() * 24); when.utc_hours = { from: f, to: ((f + 1 + Math.floor(rand() * 22)) % 24) || 24 }; });
  maybe(0.1, () => { when.days = [pick(['sat', 'sun', 'mon', 'wed'])]; });
  const r = { name: `g${i}`, when, effect: pick(EFFECTS) };
  if (rand() < 0.35) r.budget = { ...(rand() < 0.6 && { per_tx_usd: Math.round(rand() * 30) }), daily_usd: Math.round(rand() * 60), over: pick(['needs_approval', 'deny']) };
  return r;
}
const genDoc = () => { const d = validatePolicy(doc1(Array.from({ length: 1 + Math.floor(rand() * 6) }, (_, i) => genRule(i)))); if (!d.doc) throw new Error(d.errors.join('; ')); return d.doc; };
const genInput = () => ({ type: pick([...AC, undefined]), chain: pick([...CH, undefined]), assets: rand() < 0.7 ? [pick(['usdc', 'eth', 'native'])] : undefined, counterparty: pick(HOSTS), parties: rand() < 0.3 ? [PAY_TO] : [], valueUsd: Math.round(rand() * 4000) / 100, at: at('2026-12-01T00:00:00Z') + Math.floor(rand() * 7 * 86400000), slippageBps: rand() < 0.5 ? Math.floor(rand() * 300) : undefined, method: rand() < 0.2 ? '0xa9059cbb' : undefined });
{
  let loosened = 0, nonMono = 0, budgetLoosened = 0, n = 0;
  for (let k = 0; k < 4000; k++) {
    const d = genDoc(), input = genInput(), history = Array.from({ length: Math.floor(rand() * 4) }, genInput);
    for (const base of EFFECTS) {
      n++;
      const r = applyRules(d, input, { base, history });
      if (rank(r.decision) < rank(base)) loosened++;
      // adding a rule never lowers the decision
      const extra = validatePolicy(doc1([...d.rules, { ...genRule(99), name: 'extra' }].map(({ name, when, effect, budget }) => ({ name, when: Object.fromEntries(Object.entries(when).map(([kk, v]) => [kk, v])), effect, ...(budget && { budget }) })))).doc;
      if (extra && rank(applyRules(extra, input, { base, history }).decision) < rank(r.decision)) nonMono++;
    }
    // lowering a budget never lowers the decision
    const withBudget = d.rules.find((x) => x.budget?.daily_usd != null);
    if (withBudget) {
      const lower = { ...d, rules: d.rules.map((x) => (x === withBudget ? { ...x, budget: { ...x.budget, daily_usd: x.budget.daily_usd / 2 } } : x)) };
      if (rank(applyRules(lower, input, { history }).decision) < rank(applyRules(d, input, { history }).decision)) budgetLoosened++;
    }
  }
  check(`property: ${n} generated (policy, action, base decision) triples: the file never loosens the base decision`, loosened === 0, `${loosened} loosened`);
  check('property: adding a rule never lowers a decision', nonMono === 0, `${nonMono}`);
  check('property: lowering a rule budget never lowers a decision', budgetLoosened === 0, `${budgetLoosened}`);
  check('stricter() is the only combination: deny > needs_approval > allow, unknown counts as deny', stricter('allow', 'deny') === 'deny' && stricter('deny', 'allow') === 'deny' && stricter('needs_approval', 'allow') === 'needs_approval' && stricter('allow', 'bogus') === 'bogus' && rank('bogus') === 2);
}

/* ---------------- the invariant inside real decisions (evaluate: environment + file) ---------------- */
const T0 = at('2026-12-02T12:00:00Z');
record({ valueUsd: 0.3, counterparty: 'api.example.com', memo: 'x402 api.example.com seed', now: T0 - 3600_000 });
record({ valueUsd: 3, counterparty: 'shop.example', memo: 'tx 0xseed on base', now: T0 - 7200_000 });
const g = createGrant({ counterparty: 'shop.example', maxUsdTotal: 40, hours: 24, createdVia: 'test', now: Date.now() });
{
  let loosened = 0, keptCover = 0, denyLost = 0, n = 0, grantCovered = 0;
  for (let k = 0; k < 1500; k++) {
    const d = genDoc();
    const input = genInput();
    const addr = /^0x/.test(input.counterparty);
    const args = { valueUsd: input.valueUsd, ...(addr ? { recipient: input.counterparty } : { merchant: input.counterparty }), parties: input.parties, action: { type: input.type, chain: input.chain, assets: input.assets, method: input.method, slippageBps: input.slippageBps }, now: input.at };
    const env = evaluate({ ...args, policyDoc: null });
    const out = evaluate({ ...args, policyDoc: d });
    n++;
    if (env.grant) grantCovered++;
    if (rank(out.decision) < rank(env.decision)) loosened++;
    if (out.decision === 'allow' && (env.decision !== 'allow' || out.grant !== env.grant || out.session !== env.session)) loosened++;
    if (rank(out.decision) > rank(env.decision) && (out.grant || out.session)) keptCover++;
    if (env.decision === 'deny' && out.decision !== 'deny') denyLost++;
  }
  check(`property: ${n} generated policies × actions through evaluate(): never looser than the environment policy`, loosened === 0, `${loosened}`);
  check('property: a tightened decision never keeps a grant or session', keptCover === 0, `${keptCover} (${grantCovered} actions were grant-covered before the file)`);
  check('property: an environment deny always stays deny', denyLost === 0);
}
{
  const grantOnly = evaluate({ valueUsd: 5, merchant: 'shop.example', policyDoc: null });
  const ask = validatePolicy(doc1([{ name: 'shop-asks', when: { counterparty: 'shop.example' }, effect: 'needs_approval' }])).doc;
  const tightened = evaluate({ valueUsd: 5, merchant: 'shop.example', policyDoc: ask });
  check('a grant-covered spend + a needs_approval rule: parked, grant dropped, the waived reasons come back', grantOnly.grant === g.id && tightened.decision === 'needs_approval' && !tightened.grant && tightened.reasons.some((r) => /owner requires approval/.test(r)) && tightened.reasons.some((r) => /"shop-asks"/.test(r)), tightened.reasons.join('; '));
  const loose = validatePolicy(doc1([{ name: 'huge', effect: 'allow', budget: { per_tx_usd: 1e9, daily_usd: 1e9 } }])).doc;
  const big = evaluate({ valueUsd: 30, merchant: 'other.example', policyDoc: loose });
  check('a file with only allow rules and huge budgets cannot raise an environment limit', big.decision === 'needs_approval' && big.reasons.some((r) => /per-transaction limit/.test(r)));
  const deniedEnv = evaluate({ valueUsd: 1, merchant: 'bad.example', policyDoc: loose });
  check('a file cannot lift the environment denylist', deniedEnv.decision === 'deny');
  const capped = evaluate({ valueUsd: 600, merchant: 'other.example', policyDoc: loose });
  check('a file cannot lift the hard cap', capped.decision === 'deny');
  const traced = evaluate({ valueUsd: 0.5, merchant: 'api.example.com', action: { type: 'x402', chain: 'base-sepolia' }, trace: true });
  check('evaluate with the file in force: matched rules, sha256 and the trace', traced.policy_file?.sha256 === activePolicyFile().doc.sha256 && traced.policy_file.matched.includes('x402-over-4c') && traced.policy_file.trace.length === 4 && traced.decision === 'needs_approval', JSON.stringify(traced.policy_file?.matched));
  check('evaluate carries the action context (reserveSpend re-evaluates the same action)', traced.action?.type === 'x402' && traced.action.chain === 'base-sepolia');
}

/* ---------------- a counterparty budget counts the spends where that counterparty was a party (red team AA-2) ---------------- */
{
  const { replayEntries } = await import('../src/policycli.js');
  const { reserveSpend, releaseClaim } = P;
  const BOB = '0x' + 'b0'.repeat(20), ROUTER = '0x' + 'c0'.repeat(20);
  const capped = validatePolicy(doc1([{ name: 'bob-cap', when: { counterparty: BOB }, effect: 'allow', budget: { daily_usd: 1.5, over: 'deny' } }])).doc;
  const call = { type: 'contract_call', chain: 'base', contract: ROUTER, method: '0x12345678' };
  const viaRouter = (now, usd = 0.9) => evaluate({ valueUsd: usd, recipient: ROUTER, parties: [BOB], action: call, policyDoc: capped, now });
  const t = at('2026-11-15T10:00:00Z');
  const first = viaRouter(t);
  check('AA-2: a payout to bob through a router matches bob\'s budget, and the decision\'s action records bob as a party', first.decision === 'allow' && first.policy_file.matched.includes('bob-cap') && JSON.stringify(first.action?.parties) === JSON.stringify([BOB]), JSON.stringify(first.action));
  record({ valueUsd: 0.9, counterparty: ROUTER, memo: 'tx 0xaa21 on base', policy: first, now: t + 1000 });
  const e = readLedgerSpends().entries.at(-1);
  check('AA-2: the ledger entry records the normalised parties in its action (inside the hash chain)', JSON.stringify(e.action?.parties) === JSON.stringify([BOB]) && verifyLedger().ok, JSON.stringify(e.action));
  const second = viaRouter(t + 2000);
  check('AA-2: a second $0.90 to bob through the router is over bob\'s $1.50 a day → deny (before: allow, history counted the router only)', second.decision === 'deny' && second.reasons.some((r) => /"bob-cap": above its daily budget \(\$0\.90 spent today \+ \$0\.90 of \$1\.50\)/.test(r)), second.reasons.join('; '));
  const direct = evaluate({ valueUsd: 0.9, recipient: BOB, action: { type: 'transfer', chain: 'base' }, policyDoc: capped, now: t + 3000 });
  check('AA-2: a direct transfer to bob afterwards counts the spend made through the router → deny', direct.decision === 'deny');
  // ledger entries written before parties were recorded still count by their counterparty
  record({ valueUsd: 0.9, counterparty: BOB, memo: 'tx 0xaa22 on base', now: at('2026-11-16T09:00:00Z') });
  check('AA-2: an older entry without parties (counterparty bob) still counts against bob\'s budget', viaRouter(at('2026-11-16T10:00:00Z')).decision === 'deny');
  // in-flight reservations carry the parties too, and reserveSpend re-evaluates with them
  const t3 = at('2026-11-17T10:00:00Z');
  const p3 = viaRouter(t3);
  const claim = reserveSpend(p3, 0.9, t3);
  check('AA-2: reserveSpend keeps the parties (claim made, its action names bob)', Boolean(claim.claim) && JSON.stringify(claim.policy?.action?.parties) === JSON.stringify([BOB]), JSON.stringify(claim.policy?.action));
  check('AA-2: a parallel spend to bob sees the in-flight reservation → deny', viaRouter(t3 + 500).decision === 'deny');
  releaseClaim(claim.claim);
  check('AA-2: released, the room is back', viaRouter(t3 + 600).decision === 'allow');
  const rows = replayEntries(capped, [
    { seq: 1, at: '2026-11-18T10:00:00.000Z', valueUsd: 0.9, counterparty: ROUTER, memo: 'tx 0x1 on base', action: { ...call, parties: [BOB] } },
    { seq: 2, at: '2026-11-18T11:00:00.000Z', valueUsd: 0.9, counterparty: ROUTER, memo: 'tx 0x2 on base', action: { ...call, parties: [BOB] } },
  ]);
  check('AA-2: policy replay counts the parties recorded in the ledger (second spend → deny)', rows[0].decision === 'allow' && rows[1].decision === 'deny', rows.map((r) => r.decision).join(','));
}

/* ---------------- end to end: x402 payments and send_transaction under the file in force ---------------- */
const USDC_SEPOLIA = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const merchant = http.createServer((req, res) => {
  const m = /^\/p\/(\d+)/.exec(new URL(req.url, 'http://x').pathname);
  if (!m) { res.writeHead(404); return res.end(); }
  if (req.headers['x-payment']) { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end('{"data":"paid"}'); }
  res.writeHead(402, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ x402Version: 1, accepts: [{ scheme: 'exact', network: 'base-sepolia', asset: USDC_SEPOLIA, payTo: PAY_TO, maxAmountRequired: m[1], resource: req.url, maxTimeoutSeconds: 60 }] }));
});
await new Promise((r) => merchant.listen(0, '127.0.0.1', r));
const port = merchant.address().port;
const xctx = { evaluate, addressSecurity: async () => ({ cybercrime: '0', phishing_activities: '0', contract_address: '0' }) };
const pay = (usd, extra = {}) => payX402(xctx, { url: `http://127.0.0.1:${port}/p/${Math.round(usd * 1e6)}`, fetchImpl: realFetch, ...extra });
const lastEntry = () => readLedgerSpends().entries.at(-1);
{
  const small = await pay(0.03);
  check('x402 $0.03: within the micro-allowance and every rule: paid', small.status === 'paid', small.reason ?? '');
  const e = lastEntry();
  check('ledger: the spend carries its action context and the rules that matched', e.action?.type === 'x402' && e.action.chain === 'base-sepolia' && e.action.assets.includes('usdc') && e.rules?.matched.includes('noted') && e.rules.sha256 === activePolicyFile().doc.sha256, JSON.stringify({ a: e.action, r: e.rules }));
  check('the ledger chain still verifies with the new fields', verifyLedger().ok);

  const parked = await pay(0.05);
  check('x402 $0.05 (micro-payment for the environment): parked by rule x402-over-4c', parked.status === 'pending_approval' && parked.reasons.some((r) => /policy rule "x402-over-4c": needs_approval \(x402 above 4 cents asks\)/.test(r)), (parked.reasons || [parked.reason]).join('; '));
  const a = getApproval(parked.approval_id);
  check('the approval request names the rule in its reasons', a?.reasons?.some((r) => /x402-over-4c/.test(r)), JSON.stringify(a?.reasons));
  decide(parked.approval_id, 'approve', 'cli');
  const paid = await pay(0.05, { approvalId: parked.approval_id });
  check('approved by the owner: paid, and the ledger entry lists the rule', paid.status === 'paid' && lastEntry().rules?.matched.includes('x402-over-4c'), paid.reason ?? '');

  // a budget session for the merchant never overrides a rule
  createSession({ merchants: [`127.0.0.1:${port}`], budgetUsd: 1, perPaymentUsd: 0.5, hours: 1, createdVia: 'test' });
  const viaSession = await pay(0.06);
  check('a budget session does not cover what a rule parks', viaSession.status === 'pending_approval' && viaSession.reasons.some((r) => /x402-over-4c/.test(r)), viaSession.status);

  // the x402-cap rule: $1/day across x402, then deny (approved spends count: 0.03 + 0.05 so far today)
  const grant2 = await pay(0.97);
  check('per-rule daily budget across ledger history: $0.08 + $0.97 > $1 → deny, even before any approval', grant2.status === 'blocked' && grant2.policy?.reasons.some((r) => /"x402-cap": above its daily budget/.test(r)), JSON.stringify(grant2.policy?.reasons));

  const tx = await executeTx(toolCtx, { chain: 'base-sepolia', to: '0x4444444444444444444444444444444444444444', valueWei: 1000n });
  const txp = tx.policy ?? tx.simulation?.policy;
  check('send_transaction: a plain transfer on base-sepolia is refused by rule no-transfers (the simulation passes the action)', tx.status === 'blocked' && txp?.decision === 'deny' && txp.reasons.some((r) => /"no-transfers"/.test(r)) && txp.action?.type === 'transfer' && txp.action.chain === 'base-sepolia', `${tx.status}: ${tx.reason} ${JSON.stringify(txp?.reasons)}`);
}
merchant.close();

/* ---------------- LEEWAY_POLICY_FILE is environment-only ---------------- */
for (const trusted of [false, true]) {
  const e = {};
  const st = mergeConfig(e, { LEEWAY_POLICY_FILE: '/tmp/other.json', LEEWAY_DAILY_LIMIT_USD: '10' }, { trusted });
  check(`config.env (${trusted ? 'trusted' : 'untrusted'}) cannot set LEEWAY_POLICY_FILE: ignored and reported`, e.LEEWAY_POLICY_FILE === undefined && st.ignored.some((x) => x.key === 'LEEWAY_POLICY_FILE' && /env-only/.test(x.why)) && !st.errors.length);
}
check('LEEWAY_POLICY_FILE is classified env-only in configfile.js', Boolean(ENV_ONLY.LEEWAY_POLICY_FILE));
check('policy_explain is a read-only tool, visible in every profile', READ_TOOLS.includes('policy_explain') && ['readonly', 'payments', 'full'].every((p) => PROFILES[p].includes('policy_explain')));

/* ---------------- CLI: policy check / test / replay ---------------- */
const cli = (args, env = {}) => spawnSync(process.execPath, ['src/index.js', 'policy', ...args], { cwd: root, encoding: 'utf8', env: { ...baseEnv, ...env }, timeout: 60000 });
{
  const r = cli(['check', '--policy', path.join(examples, 'x402-api-agent.json')]);
  check('policy check: valid file → exit 0, rules in canonical form, sha256', r.status === 0 && /valid · version 1 · 5 rules · sha256 [0-9a-f]{64}/.test(r.stdout) && /known-data-apis: when action x402 and counterparty \*\.example-data\.com\|api\.example-weather\.com → allow · budget \$0\.25\/tx \$5\/day, then needs_approval/.test(r.stdout), r.stderr.slice(0, 200));
  const j = JSON.parse(cli(['check', '--json', '--policy', path.join(examples, 'trading-agent.json')]).stdout);
  check('policy check --json: canonical document', j.policy.version === 1 && j.policy.rules.length === 7 && /^[0-9a-f]{64}$/.test(j.sha256));
  const bad = cli(['check', '--policy', write('bad.json', '{"version":1,"rules":[{"name":"a","effect":"deny","effect":"deny"}]}')]);
  check('policy check: duplicate key → exit 1 naming it', bad.status === 1 && /duplicate key "effect"/.test(bad.stderr));
  const active = cli(['check']);
  check('policy check defaults to LEEWAY_POLICY_FILE', active.status === 0 && active.stdout.includes('active.policy.json'));
  const none = cli(['check'], { LEEWAY_POLICY_FILE: '' });
  check('policy check without any file → exit 1', none.status === 1 && /no policy file/.test(none.stderr));
  const broken = cli(['check'], { LEEWAY_POLICY_FILE: path.join(dir, 'bad.json') });
  check('policy check still runs when the file in force is broken (the server would refuse to start)', broken.status === 1 && /duplicate key/.test(broken.stderr));
  const srv = spawnSync(process.execPath, ['src/index.js', 'grants'], { cwd: root, encoding: 'utf8', env: { ...baseEnv, LEEWAY_POLICY_FILE: path.join(dir, 'bad.json') } });
  check('every other command refuses to start with a broken policy file', srv.status === 1 && /refusing to start: invalid configuration/.test(srv.stderr) && /duplicate key "effect"/.test(srv.stderr));
  const gone = spawnSync(process.execPath, ['src/index.js', 'grants'], { cwd: root, encoding: 'utf8', env: { ...baseEnv, LEEWAY_POLICY_FILE: path.join(dir, 'deleted.json') } });
  check('a policy file that disappeared stops the server (its restrictions are never dropped silently)', gone.status === 1 && /does not exist/.test(gone.stderr));
}
{
  // the test runner: pass → 0, mismatch → 1, invalid case / no policy / no cases → 2
  const t = path.join(dir, 'cases');
  fs.mkdirSync(t);
  fs.copyFileSync(path.join(examples, 'x402-api-agent.json'), path.join(t, 'leeway.policy.json'));
  fs.writeFileSync(path.join(t, 'basic.json'), JSON.stringify({ cases: [
    { name: 'cheap call to a known API passes', input: { action: 'x402', chain: 'base', counterparty: 'api.example-data.com', value_usd: 0.1, at: '2026-12-02T10:00:00Z' }, expect: { decision: 'allow', rules: ['known-data-apis', 'x402-daily-ceiling'] } },
    { name: 'a transfer is refused', input: { action: 'transfer', chain: 'base', counterparty: PAY_TO, value_usd: 5 }, expect: { decision: 'deny', rules: ['x402-only'] } },
    { name: 'daily ceiling from history', input: { action: 'x402', chain: 'base', counterparty: 'other.example', value_usd: 0.5, at: '2026-12-02T18:00:00Z' }, history: [{ action: 'x402', chain: 'base', counterparty: 'x.example', value_usd: 9.8, at: '2026-12-02T09:00:00Z' }], expect: { decision: 'deny' } },
    { name: 'base decision is kept when stricter', input: { action: 'x402', chain: 'base', counterparty: 'other.example', value_usd: 0.1 }, base: 'needs_approval', expect: { decision: 'needs_approval' } },
  ] }));
  const ok = cli(['test', t]);
  check('policy test: all cases pass → exit 0', ok.status === 0 && /all 4 policy cases passed/.test(ok.stdout), ok.stdout.slice(-300) + ok.stderr);
  fs.writeFileSync(path.join(t, 'wrong.json'), JSON.stringify({ name: 'wrong expectation', input: { action: 'swap', chain: 'base', value_usd: 1 }, expect: { decision: 'allow' } }));
  const mism = cli(['test', t]);
  check('policy test: a mismatch → exit 1, with the trace', mism.status === 1 && /✕ wrong expectation {2}· expected allow, got deny \(x402-only\)/.test(mism.stdout) && /matched x402-only → deny/.test(mism.stdout), mism.stdout.slice(-400));
  fs.writeFileSync(path.join(t, 'wrong.json'), '{"name":"dup","name":"dup","input":{"value_usd":1},"expect":{"decision":"deny"}}');
  const dup = cli(['test', t]);
  check('policy test: a fixture with a duplicate key → exit 2', dup.status === 2 && /duplicate key "name"/.test(dup.stderr + dup.stdout));
  fs.writeFileSync(path.join(t, 'wrong.json'), JSON.stringify({ input: { value_usd: 1, chian: 'base' }, expect: { decision: 'deny' } }));
  const typo = cli(['test', t]);
  check('policy test: an unknown input key (typo) → exit 2', typo.status === 2 && /unknown input key "chian"/.test(typo.stdout));
  fs.rmSync(path.join(t, 'wrong.json'));
  const other = cli(['test', t, '--policy', path.join(examples, 'conservative.json')]);
  check('policy test --policy: overrides the directory policy (cases then mismatch → exit 1)', other.status === 1);
  const empty = path.join(dir, 'empty-cases');
  fs.mkdirSync(empty);
  check('policy test: no cases → exit 2', cli(['test', empty, '--policy', path.join(examples, 'conservative.json')]).status === 2);
  check('policy test: no policy at all → exit 2', cli(['test', empty], { LEEWAY_POLICY_FILE: '' }).status === 2);
  fs.copyFileSync(path.join(dir, 'bad.json'), path.join(empty, 'leeway.policy.json'));
  check('policy test: an invalid policy → exit 2', cli(['test', empty]).status === 2);
  check('policy test: missing directory argument → exit 2 (usage)', cli(['test']).status === 2);
  {
    // a shipped example promises only what its rules do: team-treasury's stablecoins-only rule is a list of assets by
    // name, so its description names them and says that any other token is not refused
    const tt = JSON.parse(fs.readFileSync(path.join(examples, 'team-treasury.json'), 'utf8')).rules.find((r) => r.name === 'stablecoins-only');
    const named = tt.when.asset.filter((a) => a !== 'native');
    check('example team-treasury: the stablecoins-only description names each asset it refuses and says other tokens are not refused', named.every((a) => tt.description.toLowerCase().includes(a)) && /any other token is not/i.test(tt.description) && !/volatile tokens are refused/.test(tt.description), tt.description);
  }
  for (const ex of ['conservative', 'x402-api-agent', 'trading-agent', 'team-treasury', 'team-treasury-stablecoins', 'signed-merchants']) {
    const r = cli(['test', path.join(examples, 'tests', ex), '--policy', path.join(examples, `${ex}.json`)]);
    check(`example ${ex}: its fixture cases pass`, r.status === 0, r.stdout.split('\n').filter((l) => l.startsWith('✕')).join(' | ') + r.stderr);
  }
}
{
  // replay against a synthetic ledger, written by a separate process; replay must not change a byte
  const rd = path.join(dir, 'replay');
  fs.mkdirSync(rd);
  const renv = { LEEWAY_LEDGER: path.join(rd, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(rd, 'ledger.jsonl'), LEEWAY_GRANTS: path.join(rd, 'grants.json'), LEEWAY_SESSIONS: path.join(rd, 'sessions.json'), LEEWAY_APPROVALS: path.join(rd, 'approvals.json'), LEEWAY_POLICY_FILE: '' };
  const seedScript = `
    const { record } = await import(${JSON.stringify(new URL('../src/policy.js', import.meta.url).href)});
    const t = (s) => Date.parse(s);
    record({ valueUsd: 1, counterparty: '${PAY_TO}', memo: 'tx 0xa on base', policy: { action: { type: 'transfer', chain: 'base' } }, now: t('2026-10-30T10:00:00Z') });
    record({ valueUsd: 0.05, counterparty: 'api.example-data.com', memo: 'x402 api.example-data.com 0x1', policy: { action: { type: 'x402', chain: 'base', assets: ['usdc'] } }, now: t('2026-11-02T10:00:00Z') });
    record({ valueUsd: 0.3, counterparty: 'api.example-data.com', memo: 'x402 api.example-data.com 0x2', policy: { action: { type: 'x402', chain: 'base', assets: ['usdc'] } }, now: t('2026-11-02T10:05:00Z') });
    record({ valueUsd: 5, counterparty: '${PAY_TO}', memo: 'tx 0xb on base', policy: { action: { type: 'transfer', chain: 'base' } }, now: t('2026-11-02T11:00:00Z') });
    record({ valueUsd: 20, counterparty: 'kyberswap', memo: 'swap 0xc on base', now: t('2026-11-02T12:00:00Z') });
    record({ valueUsd: 0, counterparty: '0x5555555555555555555555555555555555555555', memo: 'tx 0xd on base', now: t('2026-11-02T13:00:00Z') });
    record({ valueUsd: 2, counterparty: 'pricey.example', memo: 'x402 pricey.example 0x3', policy: { action: { type: 'x402', chain: 'base' } }, now: t('2026-11-02T14:00:00Z') });
  `;
  const seeded = spawnSync(process.execPath, ['--input-type=module', '-e', seedScript], { cwd: root, encoding: 'utf8', env: { ...baseEnv, ...renv } });
  check('synthetic ledger written (7 spends)', seeded.status === 0 && fs.readFileSync(renv.LEEWAY_LEDGER_LOG, 'utf8').trim().split('\n').length === 7, seeded.stderr.slice(0, 300));
  const snapshot = () => Object.fromEntries(fs.readdirSync(rd).sort().map((f) => [f, crypto.createHash('sha256').update(fs.readFileSync(path.join(rd, f))).digest('hex')]));
  const before = snapshot();
  const r = cli(['replay', '--policy', path.join(examples, 'x402-api-agent.json'), '--since', '2026-11-01', '--json'], renv);
  let j = null;
  try { j = JSON.parse(r.stdout); } catch { /* reported below */ }
  check('policy replay --json runs (exit 0)', r.status === 0 && j, r.stderr.slice(0, 300));
  if (j) {
    check('replay: --since leaves out the October spend', j.summary.entries === 6);
    check('replay: would deny 2 (a transfer; a pre-0.7.5 swap read from its memo), park 2, allow 2', j.summary.deny === 2 && j.summary.needs_approval === 2 && j.summary.allow === 2, JSON.stringify(j.summary));
    check('replay: by rule', j.summary.byRule['x402-only']?.deny === 2 && j.summary.byRule['known-data-apis']?.needs_approval === 1 && j.summary.byRule['pricey-call']?.needs_approval === 1, JSON.stringify(j.summary.byRule));
    check('replay: entries without an action context are counted', j.summary.without_context === 2);
    check('replay: the ledger chain is reported', j.ledger.chain_ok === true && j.ledger.entries === 7);
    check('replay: the changed entries are listed with their rules', j.changed.length === 4 && j.changed.some((c) => c.memo.startsWith('swap') && c.rules.includes('x402-only')));
  }
  const txt = cli(['replay', '--policy', path.join(examples, 'x402-api-agent.json')], renv);
  check('policy replay (text): summary and per-rule lines', txt.status === 0 && /would deny {11}3/.test(txt.stdout) && /would park \(approve\) 2/.test(txt.stdout) && /x402-only\s+deny 3/.test(txt.stdout) && /Nothing was changed/.test(txt.stdout), txt.stdout.slice(0, 600));
  const vs = cli(['replay', '--policy', path.join(examples, 'x402-api-agent.json'), '--json'], { ...renv, LEEWAY_POLICY_FILE: path.join(examples, 'conservative.json') });
  const vj = JSON.parse(vs.stdout || '{}');
  check('replay --policy with a different file in force: compared with it', vs.status === 0 && vj.versus_active && vj.versus_active.stricter + vj.versus_active.looser + vj.versus_active.same === 7, JSON.stringify(vj.versus_active ?? vs.stderr));
  check('replay: bad --since → exit 2', cli(['replay', '--since', 'yesterday'], { ...renv, LEEWAY_POLICY_FILE: path.join(examples, 'conservative.json') }).status === 2);
  check('replay touched no state file (byte for byte)', canonicalJson(snapshot()) === canonicalJson(before));
  const ctxOld = entryContext({ memo: 'swap 0xabc on base', counterparty: 'kyberswap', valueUsd: 3, at: '2026-11-02T12:00:00Z' });
  check('entryContext reads type and chain from a pre-0.7.5 memo', ctxOld.type === 'swap' && ctxOld.chain === 'base');
}

/* ---------------- MCP: policy_explain, and doctor ---------------- */
{
  const explainFile = write('explain.policy.json', fs.readFileSync(path.join(examples, 'x402-api-agent.json'), 'utf8'));
  const sd = path.join(dir, 'srv');
  fs.mkdirSync(sd);
  const senv = { ...baseEnv, LEEWAY_POLICY_FILE: explainFile, LEEWAY_PROFILE: 'readonly', LEEWAY_LEDGER: path.join(sd, 'l.json'), LEEWAY_LEDGER_LOG: path.join(sd, 'l.jsonl'), LEEWAY_GRANTS: path.join(sd, 'g.json'), LEEWAY_SESSIONS: path.join(sd, 's.json'), LEEWAY_APPROVALS: path.join(sd, 'a.json'), LEEWAY_AGENT_KEY: '' };
  const client = new Client({ name: 'pac-test', version: '0.0.1' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ['src/index.js'], cwd: root, env: senv, stderr: 'ignore' }));
  const { tools } = await client.listTools();
  const t = tools.find((x) => x.name === 'policy_explain');
  check('policy_explain is listed under the readonly profile, read-only', t?.annotations?.readOnlyHint === true && tools.length === 26, String(tools.length));
  const call = async (args) => { const r = await client.callTool({ name: 'policy_explain', arguments: args }); return r.isError ? { error: r.content[0].text } : JSON.parse(r.content[0].text); };
  const tr = await call({ action: 'transfer', value_usd: 5, chain: 'base', counterparty: PAY_TO });
  check('policy_explain: a transfer → deny by x402-only; before the file it needed approval', tr.decision === 'deny' && tr.environment_decision.decision === 'needs_approval' && tr.policy_file.matched.includes('x402-only') && tr.policy_file.tightened === true, JSON.stringify({ d: tr.decision, e: tr.environment_decision, m: tr.policy_file?.matched }));
  check('policy_explain: the trace lists every rule, with the failed condition for the others', tr.rule_trace.length === 5 && tr.rule_trace.find((x) => x.rule === 'usdc-on-base')?.failed === 'chain' && tr.rule_trace.find((x) => x.rule === 'pricey-call')?.failed === 'action');
  const x = await call({ action: 'x402', value_usd: 0.4, chain: 'base', url: 'https://api.example-data.com/v1/q' });
  check('policy_explain: an x402 call over the per-call budget → needs_approval (micro for the environment)', x.decision === 'needs_approval' && x.environment_decision.decision === 'allow' && x.reasons.some((r) => /"known-data-apis": \$0\.40 is above its per-transaction budget/.test(r)), JSON.stringify(x.reasons));
  const m = await call({ action: 'contract_call', value_usd: 0, chain: 'base', contract: '0x1111111111111111111111111111111111111111', method: 'approve(address,uint256)' });
  check('policy_explain: method signatures are accepted (stored as selectors)', m.action?.method === '0x095ea7b3' && m.decision === 'deny');
  const badm = await call({ action: 'contract_call', value_usd: 0, method: 'nope' });
  check('policy_explain: a bad method is an error', /not a 4-byte selector/.test(badm.error ?? ''));
  await client.close();

  const doc = spawnSync(process.execPath, ['src/index.js', 'doctor'], { cwd: root, encoding: 'utf8', env: { ...senv, LEEWAY_RPC_TIMEOUT_MS: '1' }, timeout: 60000 });
  check('doctor reports the policy file, its rules and that it can only restrict', /✓ policy file\s+.*explain\.policy\.json · 5 rules \(.*\) · sha256 [0-9a-f]{16}… · can only restrict/.test(doc.stdout) && /known-data-apis: when action x402/.test(doc.stdout), doc.stdout.split('\n').filter((l) => /policy file|rule/.test(l)).join(' | '));
  const docBad = spawnSync(process.execPath, ['src/index.js', 'doctor'], { cwd: root, encoding: 'utf8', env: { ...senv, LEEWAY_POLICY_FILE: path.join(dir, 'bad.json') }, timeout: 60000 });
  check('doctor flags a broken policy file (✗) and exits 1', /✗ policy file\s+.*not loaded/.test(docBad.stdout) && docBad.status === 1, docBad.stdout.split('\n').filter((l) => /policy file/.test(l)).join(' | '));
}

console.log(failed ? `\n${failed} check(s) failed, ${passed} passed` : `\nall ${passed} policy-as-code checks passed`);
process.exit(failed ? 1 : 0);
