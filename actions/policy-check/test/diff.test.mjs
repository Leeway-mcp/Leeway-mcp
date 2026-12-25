// Unit tests of the policy diff: fixture pairs (test/fixtures/<case>/{base,head}.json) and inline pairs, each put
// through the engine's own validator first (src/policyfile.js validatePolicy, engine found by test/engine.mjs: the canonical form `policy check
// --json` prints), then compared by diff.mjs.
//   node --test actions/policy-check/test/
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { importEngine } from './engine.mjs';
import { diffPolicies, describeRule } from '../src/diff.mjs';

const { validatePolicy, parseStrictJson } = await importEngine('policyfile.js');

const here = path.dirname(fileURLToPath(import.meta.url));
/** The canonical document, as `policy check --json` prints it (without the sha256). */
export function canon(raw) {
  const v = validatePolicy(typeof raw === 'string' ? parseStrictJson(raw).value : raw);
  if (!v.doc) throw new Error(`invalid fixture: ${v.errors.join('; ')}`);
  const { sha256, ...doc } = v.doc;
  return JSON.parse(JSON.stringify(doc));
}
const fixture = (name) => ['base', 'head'].map((s) => canon(fs.readFileSync(path.join(here, 'fixtures', name, `${s}.json`), 'utf8')));
const diffOf = (name) => diffPolicies(...fixture(name));
const kinds = (d, kind) => d.findings.filter((f) => f.kind === kind);
const has = (d, kind, rule, re) => d.findings.some((f) => f.kind === kind && f.rule === rule && re.test(f.text));
const v2 = (...rules) => canon({ version: 2, rules });
const diff2 = (a, b) => diffPolicies(v2(...a), v2(...b));

test('fixture loosen: deny removed, allow-list widened, budget raised and split per counterparty, effect lowered, range narrowed', () => {
  const d = diffOf('loosen');
  assert.equal(d.loosens, true);
  assert.equal(d.tightens, false);
  assert.ok(has(d, 'loosen', 'x402-only', /^deny rule removed: when action contract_call\|swap\|transfer → deny$/));
  assert.ok(has(d, 'loosen', 'listed-apis-only', /merchant: allow-list widened, \+ api\.new-vendor\.com/));
  assert.ok(has(d, 'loosen', 'known-data-apis', /daily budget raised \$5 → \$20/));
  assert.ok(has(d, 'loosen', 'known-data-apis', /budget now counted per counterparty/));
  assert.ok(has(d, 'loosen', 'pricey-call', /effect deny → needs_approval/));
  assert.ok(has(d, 'loosen', 'pricey-call', /usd: minimum raised \$1 → \$5/));
  assert.equal(kinds(d, 'loosen').length, 6);
  assert.equal(kinds(d, 'review').length, 0);
});

test('fixture tighten: allow-list narrowed, budget lowered and made to refuse, rule widened, new rule', () => {
  const d = diffOf('tighten');
  assert.equal(d.loosens, false);
  assert.equal(d.tightens, true);
  assert.ok(has(d, 'tighten', 'listed-apis-only', /merchant: allow-list narrowed, - api\.example-weather\.com/));
  assert.ok(has(d, 'tighten', 'daily', /above the budget: needs_approval → deny/));
  assert.ok(has(d, 'tighten', 'daily', /daily budget lowered \$10 → \$5/));
  assert.ok(has(d, 'tighten', 'daily', /monthly budget added: \$60/));
  assert.ok(has(d, 'tighten', 'daily', /action: now also matches transfer/));
  assert.ok(has(d, 'tighten', 'night', /^new needs_approval rule: when usd 1\.\.∞ and 22:00-07:00 Europe\/Berlin → needs_approval$/));
  assert.deepEqual(kinds(d, 'loosen'), []);
});

test('fixture rename: same conditions, effect and budget under a new name is no change to spending', () => {
  const d = diffOf('rename');
  assert.equal(d.loosens, false);
  assert.equal(d.tightens, false);
  assert.deepEqual(d.findings.map((f) => [f.kind, f.rule]), [['info', 'trading-off']]);
  assert.match(d.findings[0].text, /renamed from no-swaps/);
});

test('fixture reorder: rules and keys reordered, hosts respelt, lists reordered and de-duplicated, UTC spelt out: no change', () => {
  const [b, h] = fixture('reorder');
  const d = diffPolicies(b, h);
  assert.equal(d.loosens, false);
  assert.equal(d.tightens, false);
  assert.deepEqual(d.findings.map((f) => f.text), ['rules reordered (the order of rules never changes a decision)']);
  assert.equal(d.changed, true); // the canonical form keeps the file's rule order (and so its sha256 changes)
  assert.equal(diffPolicies(b, b).findings.length, 0);
  assert.equal(diffPolicies(b, b).changed, false);
});

test('fixture budget-raise: a monthly budget raised is a loosening, nothing else', () => {
  const d = diffOf('budget-raise');
  assert.deepEqual(d.findings.map((f) => [f.kind, f.rule, f.text]), [['loosen', 'vendor-month', 'monthly budget raised $50 → $500']]);
});

test('fixture allowlist-widened: a recipient and a chain added to deny-not_in allow-lists', () => {
  const d = diffOf('allowlist-widened');
  assert.ok(has(d, 'loosen', 'listed-recipients-only', /counterparty: allow-list widened, \+ 0x4444/));
  assert.ok(has(d, 'loosen', 'base-only', /chain: allow-list widened, \+ ethereum/));
  assert.equal(kinds(d, 'loosen').length, 2);
  assert.equal(d.tightens, false);
});

test('fixture deny-removed: removing a deny rule is a loosening', () => {
  const d = diffOf('deny-removed');
  assert.deepEqual(d.findings.map((f) => [f.kind, f.rule]), [['loosen', 'x402-only']]);
  assert.equal(d.rules.base, 2);
  assert.equal(d.rules.head, 1);
});

test('a condition added to a deny rule loosens (it matches fewer actions); removed, it tightens', () => {
  const a = [{ name: 'no-swaps', when: { action: 'swap' }, effect: 'deny' }];
  const b = [{ name: 'no-swaps', when: { action: 'swap', chain: 'base' }, effect: 'deny' }];
  assert.ok(has(diff2(a, b), 'loosen', 'no-swaps', /condition added: chain base/));
  assert.ok(has(diff2(b, a), 'tighten', 'no-swaps', /condition removed: chain base/));
});

test('wildcards: an entry already covered by *.example.com is not a change; a wildcard replacing hosts widens', () => {
  const r = (list) => [{ name: 'apis', when: { action: 'x402', merchant: { not_in: list } }, effect: 'deny' }];
  assert.equal(diff2(r(['*.example.com']), r(['*.example.com', 'api.example.com'])).findings.length, 0);
  assert.equal(diff2(r(['*.example.com', 'a.example.com']), r(['*.example.com'])).findings.length, 0);
  const d = diff2(r(['a.example.com', 'b.example.com']), r(['*.example.com']));
  assert.ok(has(d, 'loosen', 'apis', /allow-list widened, \+ \*\.example\.com/));
  assert.equal(d.tightens, false, 'a.example.com and b.example.com stay covered');
  // `in` lists: dropping a host the remaining wildcard still covers is not a loosening
  const i = (list) => [{ name: 'apis', when: { action: 'x402', counterparty: list }, effect: 'needs_approval' }];
  assert.equal(diff2(i(['*.example.com', 'a.example.com']), i(['*.example.com'])).findings.length, 0);
  assert.ok(has(diff2(i(['*.example.com']), i(['a.example.com'])), 'loosen', 'apis', /no longer matches \*\.example\.com/));
});

test('an allow-list replaced by a plain list is reported both ways', () => {
  const a = [{ name: 'c', when: { chain: { not_in: ['base'] } }, effect: 'deny' }];
  const b = [{ name: 'c', when: { chain: ['ethereum'] }, effect: 'deny' }];
  const d = diff2(a, b);
  assert.ok(has(d, 'loosen', 'c', /chain: now only ethereum/));
  assert.ok(has(d, 'tighten', 'c', /chain: allow-list removed/));
});

test('asset allow-lists: the first symbol checked tightens, more symbols loosen, addresses as any allow-list', () => {
  const usdc = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', weth = '0x4200000000000000000000000000000000000006';
  const r = (list) => [{ name: 'tokens', when: { action: 'swap', asset: { not_in: list } }, effect: 'deny' }];
  assert.ok(has(diff2(r([usdc]), r([usdc, 'usdc'])), 'tighten', 'tokens', /now also checks token symbols/));
  assert.ok(has(diff2(r([usdc, 'usdc']), r([usdc])), 'loosen', 'tokens', /no longer checks token symbols/));
  assert.ok(has(diff2(r([usdc, 'usdc']), r([usdc, 'usdc', 'weth'])), 'loosen', 'tokens', /allow-list widened, \+ weth/));
  assert.ok(has(diff2(r([usdc]), r([usdc, weth])), 'loosen', 'tokens', /allow-list widened, \+ 0x4200/));
  assert.ok(has(diff2(r([usdc, weth]), r([usdc])), 'tighten', 'tokens', /allow-list narrowed, - 0x4200/));
});

test('ranges and time windows: wider matches more (tighten), narrower fewer (loosen), shifted both', () => {
  const u = (usd) => [{ name: 'big', when: { usd }, effect: 'needs_approval' }];
  assert.ok(has(diff2(u({ min: 100 }), u({ min: 50 })), 'tighten', 'big', /minimum lowered \$100 → \$50/));
  assert.ok(has(diff2(u({ min: 100 }), u({ min: 100, max: 1000 })), 'loosen', 'big', /maximum lowered none → \$1000/));
  const h = (hours) => [{ name: 'night', when: { hours, tz: 'Europe/Berlin' }, effect: 'needs_approval' }];
  assert.ok(has(diff2(h({ from: '22:00', to: '07:00' }), h({ from: '23:00', to: '06:00' })), 'loosen', 'night', /2 h of the day no longer covered/));
  assert.ok(has(diff2(h({ from: '22:00', to: '07:00' }), h({ from: '21:30', to: '07:00' })), 'tighten', 'night', /30 min of the day newly covered/));
  const s = diff2(h({ from: '22:00', to: '07:00' }), h({ from: '23:00', to: '08:00' }));
  assert.equal(kinds(s, 'loosen').length, 1);
  assert.equal(kinds(s, 'tighten').length, 1);
  const utc = (utc_hours) => [{ name: 'q', when: { utc_hours }, effect: 'deny' }];
  assert.ok(has(diff2(utc({ from: 22, to: 7 }), utc({ from: 0, to: 7 })), 'loosen', 'q', /2 h of the day no longer covered/));
});

test('a time zone moved, a budget made rolling or rezoned: the direction depends on the actions (review)', () => {
  const tz = (z) => [{ name: 'night', when: { hours: { from: '22:00', to: '07:00' }, tz: z }, effect: 'needs_approval' }];
  const d = diff2(tz('Europe/Berlin'), tz('America/New_York'));
  assert.deepEqual(d.findings.map((f) => f.kind), ['review']);
  assert.equal(d.loosens, true, 'a review finding is gated like a loosening');
  const b = (budget) => [{ name: 'm', effect: 'allow', budget: { monthly_usd: 100, ...budget } }];
  assert.ok(has(diff2(b({}), b({ window: 'rolling' })), 'review', 'm', /budget window calendar → rolling/));
  assert.ok(has(diff2(b({}), b({ tz: 'Asia/Tokyo' })), 'review', 'm', /budget time zone UTC → Asia\/Tokyo/));
});

test('budgets: per removed tightens; a budget on a deny rule changes nothing; over lowered loosens', () => {
  const b = (budget, effect = 'allow') => [{ name: 'x', when: { action: 'x402' }, effect, budget }];
  assert.ok(has(diff2(b({ daily_usd: 5, per: 'agent' }), b({ daily_usd: 5 })), 'tighten', 'x', /no longer counted per agent/));
  assert.equal(diff2(b({ daily_usd: 5, over: 'deny' }, 'deny'), b({ daily_usd: 50, over: 'deny' }, 'deny')).findings.length, 0);
  assert.ok(has(diff2(b({ daily_usd: 5, over: 'deny' }), b({ daily_usd: 5, over: 'needs_approval' })), 'loosen', 'x', /above the budget: deny → needs_approval/));
  assert.ok(has(diff2(b({ per_tx_usd: 1, daily_usd: 5 }), b({ daily_usd: 5 })), 'loosen', 'x', /per-transaction budget removed \(was \$1\)/));
  // made a needs_approval rule: always parked now, the budget's needs_approval is covered by the effect
  const d = diff2(b({ daily_usd: 5 }), b({ daily_usd: 5 }, 'needs_approval'));
  assert.deepEqual(d.findings.map((f) => [f.kind, f.text]), [['tighten', 'effect allow → needs_approval']]);
});

test('allow rules without a budget change nothing, added, removed or edited', () => {
  const n = (when) => ({ name: 'trace', when, effect: 'allow' });
  const d = diff2([n({ action: 'x402' })], [n({ action: 'swap' })]);
  assert.deepEqual(d.findings.map((f) => f.kind), ['info']);
  assert.equal(diff2([], [n({ action: 'x402' })]).loosens, false);
  assert.equal(diff2([n({ action: 'x402' })], []).loosens, false);
  assert.ok(has(diff2([n({ action: 'x402' })], [{ ...n({ action: 'x402' }), effect: 'deny' }]), 'tighten', 'trace', /now restricts/));
  const budget = { name: 'cap', effect: 'allow', budget: { daily_usd: 10 } };
  assert.ok(has(diff2([budget], [{ name: 'cap', effect: 'allow' }]), 'loosen', 'cap', /no longer restricts/));
});

test('x402 index facts: a fact added narrows, a flag list grown widens, a boolean flipped both ways', () => {
  const r = (x402_index) => [{ name: 'ix', when: { action: 'x402', x402_index }, effect: 'needs_approval' }];
  assert.ok(has(diff2(r({ listed: false }), r({ listed: false, uptime_7d: { max: 0.9 } })), 'loosen', 'ix', /condition added: x402_index\.uptime_7d/));
  assert.ok(has(diff2(r({ flags: ['pattern-chat-markup'] }), r({ flags: ['pattern-chat-markup', 'pattern-tool-name'] })), 'tighten', 'ix', /now also matches pattern-tool-name/));
  assert.ok(has(diff2(r({ flags: ['pattern-chat-markup'] }), r({ flags: ['any'] })), 'tighten', 'ix', /any flag/));
  const flip = diff2(r({ listed: false }), r({ listed: true }));
  assert.equal(kinds(flip, 'loosen').length, 1);
  assert.equal(kinds(flip, 'tighten').length, 1);
});

test('a new file is a tightening, a deleted file a loosening; version and descriptions are info', () => {
  const doc = v2({ name: 'no-swaps', when: { action: 'swap' }, effect: 'deny' });
  assert.equal(diffPolicies(null, doc).loosens, false);
  assert.equal(diffPolicies(null, doc).tightens, true);
  const del = diffPolicies(doc, null);
  assert.equal(del.loosens, true);
  assert.ok(del.findings.some((f) => /policy file deleted/.test(f.text)));
  const v1 = canon({ version: 1, description: 'a', rules: [{ name: 'no-swaps', description: 'x', when: { action: 'swap' }, effect: 'deny' }] });
  const v2d = canon({ version: 2, description: 'b', rules: [{ name: 'No-Swaps', description: 'y', when: { action: 'swap' }, effect: 'deny' }] });
  const d = diffPolicies(v1, v2d);
  assert.equal(d.loosens || d.tightens, false);
  assert.deepEqual(d.findings.map((f) => f.text).sort(), ['description edited', 'file description edited', 'name respelt from no-swaps', 'version 1 → 2 (a version alone changes no decision)']);
});

test('describeRule matches the shape of policy check', () => {
  const [, h] = fixture('loosen');
  assert.equal(describeRule(h.rules.find((r) => r.name === 'known-data-apis')), 'when action x402 and merchant *.example-data.com|api.example-weather.com → allow · budget $0.25/tx $20/day per counterparty, then needs_approval');
});

test('describeRule and the findings name the recipient condition', () => {
  const base = canon({ version: 2, rules: [{ name: 'first-payments', when: { action: ['transfer', 'x402'], recipient: 'new' }, effect: 'deny' }] });
  assert.equal(describeRule(base.rules[0]), 'when action transfer|x402 and recipient new → deny');
  const removed = diffPolicies(base, canon({ version: 2, rules: [] }));
  assert.ok(removed.loosens && removed.findings.some((f) => f.kind === 'loosen' && /recipient new/.test(f.text)), JSON.stringify(removed.findings));
  const dropped = diffPolicies(base, canon({ version: 2, rules: [{ name: 'first-payments', when: { action: ['transfer', 'x402'] }, effect: 'deny' }] }));
  assert.ok(dropped.findings.some((f) => f.kind === 'tighten' && /condition removed: recipient new/.test(f.text)), JSON.stringify(dropped.findings));
});

test('the rule that lifts the owner hold on payments from code (via sdk + merchant) is a loosening, its removal a tightening (red team 2 N4)', () => {
  const lift = { name: 'reports-api', effect: 'allow', when: { action: 'x402', via: 'sdk', http_method: 'POST', merchant: 'api.example.com' } };
  const base = { name: 'cap', effect: 'deny', when: { usd: { min: 100 } } };
  const added = diff2([base], [base, lift]);
  assert.ok(added.loosens && has(added, 'loosen', 'reports-api', /lifts the owner hold/), JSON.stringify(added.findings));
  assert.ok(!added.findings.some((f) => f.kind === 'info' && f.rule === 'reports-api'), JSON.stringify(added.findings));
  const removed = diff2([base, lift], [base]);
  assert.ok(removed.tightens && !removed.loosens && has(removed, 'tighten', 'reports-api', /ask the owner again/), JSON.stringify(removed.findings));
  // without http_method it lifts the hold too; with a budget it still loosens (the budget bounds what it lifts)
  const noMethod = { ...lift, when: { action: 'x402', via: 'sdk', merchant: 'api.example.com' } };
  assert.ok(has(diff2([base], [base, noMethod]), 'loosen', 'reports-api', /lifts/));
  assert.ok(has(diff2([base], [base, { ...noMethod, budget: { daily_usd: 5 } }]), 'loosen', 'reports-api', /up to its budget/));
  // a GET-only rule lifts nothing (the method is only declared): still "changes nothing"
  const getOnly = { ...lift, when: { ...lift.when, http_method: 'GET' } };
  assert.ok(has(diff2([base], [base, getOnly]), 'info', 'reports-api', /changes nothing/));
  // changing what it lifts (another merchant) is gated like a loosening; turning it into a no-op tightens
  const other = { ...lift, when: { ...lift.when, merchant: ['api.example.com', 'api.other.com'] } };
  const widened = diff2([lift], [other]);
  assert.ok(widened.loosens && has(widened, 'review', 'reports-api', /still lifts/), JSON.stringify(widened.findings));
  const dropped = diff2([lift], [{ ...lift, when: { ...lift.when, via: 'http' } }]);
  assert.ok(dropped.tightens && !dropped.loosens && has(dropped, 'tighten', 'reports-api', /no longer lifts/), JSON.stringify(dropped.findings));
  const made = diff2([{ ...lift, when: { ...lift.when, via: 'http' } }], [lift]);
  assert.ok(made.loosens && has(made, 'loosen', 'reports-api', /now lifts/), JSON.stringify(made.findings));
});

test('the validator does not call the hold-lifting rule a no-op (red team 2 N4)', () => {
  const warn = (rule) => validatePolicy({ version: 2, rules: [rule] }).warnings.join(' | ');
  assert.doesNotMatch(warn({ name: 'r', effect: 'allow', when: { action: 'x402', via: 'sdk', merchant: 'api.example.com' } }), /changes nothing/);
  assert.match(warn({ name: 'r', effect: 'allow', when: { action: 'x402', via: 'sdk', http_method: 'GET', merchant: 'api.example.com' } }), /changes nothing/);
  assert.match(warn({ name: 'r', effect: 'allow', when: { action: 'x402', merchant: 'api.example.com' } }), /changes nothing/);
});
