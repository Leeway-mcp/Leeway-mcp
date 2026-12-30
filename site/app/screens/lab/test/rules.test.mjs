// Policy Lab rules: the Lab's table of which rule a reason comes from is server/src/replay.js's own, unchanged; on every
// reason the replays produce (the sample and seeded random ledgers, written and replayed by the bundled engine, under
// their own policies and drafts), the Lab names the rule server/src names, and its own entries only take reasons
// server/src calls "other". No reason the engine gave is left as "other".
// Run: node site/app/screens/lab/test/rules.test.mjs [--random N]
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ruleOf, serverRuleOf, decidedBy, OWN_RULES, SHORT } from '../rules.js';
import { sampleLedger } from '../sample.js';
import { createEngine } from '../../../engine/leeway-engine.js';
import { labEnv, planOf, replayPlan, LAB_POLICY_PATH } from '../../../engine/replay-engine.js';
import { runScript } from '../../../engine/ledger-script.js';
import { randomCase, LOAD_AT } from '../../../engine/test/replay-cases.mjs';
import * as PM from '../../policy/model.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(here, '../../../../../server/src/replay.js');
const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const RANDOM = Number(arg('--random', 6));
let passed = 0, failed = 0;
const test = async (name, fn) => { try { await fn(); passed++; console.log(`✓ ${name}`); } catch (e) { failed++; console.log(`✕ ${name}\n  ${e.stack?.split('\n').slice(0, 5).join('\n  ')}`); } };

// display names the Lab words differently (miniapp-claims keeps price words out of the app's text); nothing else may differ
const RENAMED = { no_value: ['no priced value', 'no USD value'] };
await test('the server table is server/src/replay.js RULES, entry for entry (patterns, ids, settings, effects)', async () => {
  const block = (text, start) => { const i = text.indexOf(start); assert.ok(i >= 0, start); const j = text.indexOf('\n];', i); return new Function(`return [${text.slice(text.indexOf('\n', i) + 1, j)}];`)(); };
  const server = block(fs.readFileSync(SRC, 'utf8'), 'const RULES = [');
  const lab = block(fs.readFileSync(path.join(here, '..', 'rules.js'), 'utf8'), 'const SERVER = [');
  assert.ok(server.length >= 20);
  assert.equal(lab.length, server.length);
  server.forEach((s, i) => {
    const l = lab[i];
    assert.equal(l[0].source, s[0].source, s[1]); assert.equal(l[0].flags, s[0].flags, s[1]);
    assert.equal(l[1], s[1]); assert.equal(l[3], s[3], s[1]); assert.equal(l[4], s[4], s[1]);
    assert.equal(l[2], RENAMED[s[1]] ? RENAMED[s[1]][1] : s[2], s[1]);
    if (RENAMED[s[1]]) assert.equal(s[2], RENAMED[s[1]][0], `server/src renamed ${s[1]}: update RENAMED`);
  });
});

// every reason the engine gives, from ledgers written and replayed by it
const reasons = new Set();
const ledgerOf = ({ env, policyText, ops, seed }) => {
  const e = createEngine({ env: labEnv({ env, policyText }), now: LOAD_AT, seed, files: policyText ? { [LAB_POLICY_PATH]: policyText } : {} });
  const first = ops.find((o) => o.op === 'clock');
  if (first) e.clock.t = first.t;
  runScript({ P: e.policy, A: e.approvals, setNow: (t) => { e.clock.t = t; }, now: () => e.clock.t }, ops);
  const f = e.policy.ledgerPaths().log;
  return e.fs.existsSync(f) ? e.fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
};
const take = (plan, out) => { for (const a of plan.actions) for (const r of a.recorded.reasons ?? []) reasons.add(r); for (const r of out.results ?? []) for (const x of r?.reasons ?? []) reasons.add(x); };
{
  const now = Date.UTC(2026, 11, 25, 15);
  const s = sampleLedger({ now });
  const plan = planOf(s.text.split('\n').filter(Boolean).map((l) => JSON.parse(l)));
  take(plan, replayPlan(plan, { env: s.policy.env, loadAt: now }));
  take(plan, replayPlan(plan, { env: s.draft.env, loadAt: now }));
  const pt = PM.policyTextOf(PM.normalizeSetup({ chains: ['base'], ceiling: 8 }));
  take(plan, replayPlan(plan, { env: s.draft.env, policyText: pt, loadAt: now }));
}
const policyText = ({ chains = null, ceiling = null }) => PM.policyTextOf(PM.normalizeSetup({ chains, ceiling }));
let ledgers = 0;
for (let k = 0; k < RANDOM; k++) {
  const c = randomCase(`rules-${k}`, { policyText });
  const entries = ledgerOf({ env: c.env, policyText: c.policyText, ops: c.ops, seed: `rules-${k}` });
  const plan = planOf(entries);
  ledgers++;
  for (const d of [{ env: c.env, policyText: c.policyText }, ...c.drafts]) take(plan, replayPlan(plan, { env: d.env, policyText: d.policyText, loadAt: LOAD_AT }));
}

await test(`on all ${reasons.size} distinct reasons from ${ledgers + 1} ledgers, the Lab names the rule server/src names`, async () => {
  assert.ok(reasons.size >= 25, `${reasons.size} reasons`);
  const S = await import(pathToFileURL(SRC).href);
  let own = 0;
  for (const r of reasons) {
    const s = S.ruleOf(r), l = ruleOf(r);
    assert.equal(serverRuleOf(r), s.rule, r);
    if (s.rule !== 'other') { assert.equal(l.rule, s.rule, r); assert.equal(l.setting, s.setting, r); assert.equal(l.effect, s.effect, r); assert.equal(l.name, RENAMED[s.rule]?.[1] ?? s.name, r); }
    else { assert.ok(OWN_RULES.includes(l.rule), `the Lab names every reason: ${r}`); own++; if (process.env.LAB_RULES_SHOW) console.log('   ', l.rule, l.effect, '|', r); }
  }
  assert.ok(own > 0, 'some reasons are the Lab\'s own (policy file, new recipient, coverage)');
});
await test('the Lab\'s own entries cover the reasons server/src leaves as "other", and never one it names', async () => {
  const samples = [
    ['policy rule "allowed-chains": deny', 'policy_file', 'deny'], ['policy rule "daily-ceiling": above its daily budget of $8 (deny)', 'policy_file', 'deny'],
    ['policy rule "big": needs approval', 'policy_file', 'needs_approval'],
    ['new recipient: 0xabc is not in the ledger (LEEWAY_NEW_RECIPIENT=deny)', 'new_recipient', 'deny'], ['new recipient: 0xabc is not in the ledger (LEEWAY_NEW_RECIPIENT=approve)', 'new_recipient', 'needs_approval'],
    ['spending is stopped (leeway-mcp stop)', 'stop', 'deny'], ['session S1A2 does not cover this payment: merchant', 'coverage', null],
    ['agent bot-1 is not an active registered agent', 'agent', 'deny'],
    ['covered by session S1A2 (before this payment: $6.00 of $6.00 left)', 'covered', 'allow'], ['covered by grant G9F (before this payment: $4 of $5 left)', 'covered', 'allow'],
  ];
  for (const [r, rule, effect] of samples) { assert.equal(serverRuleOf(r), 'other', r); assert.equal(ruleOf(r).rule, rule, r); assert.equal(ruleOf(r).effect, effect, r); }
  assert.equal(ruleOf('policy rule "a b": deny').policyRule, 'a b');
  for (const r of reasons) if (serverRuleOf(r) !== 'other') assert.ok(!OWN_RULES.includes(ruleOf(r).rule) || ruleOf(r).rule === serverRuleOf(r), r);
});
await test('decidedBy: the rules whose effect is the decision decide; allow reasons never decide a refusal', async () => {
  const d = decidedBy('needs_approval', ['above per-transaction limit of $5', 'within micro-payment allowance']);
  assert.deepEqual(d.deciding.map((x) => x.rule), ['per_tx']);
  assert.deepEqual(d.others.map((x) => x.rule), ['micro_allowance']);
  assert.deepEqual(decidedBy('allow', ['within all limits']).deciding.map((x) => x.rule), ['within_limits']);
  const odd = decidedBy('deny', ['within all limits', 'something new']);
  assert.ok(!odd.deciding.some((x) => x.effect === 'allow'));
  for (const k of Object.keys(SHORT)) assert.ok(typeof SHORT[k] === 'string' && SHORT[k].length < 40);
});

console.log(`\npolicy lab rules: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
