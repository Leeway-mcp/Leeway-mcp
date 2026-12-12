// The diff's directions checked against the engine itself: random policy pairs (a base file and a mutation of it), both
// canonicalised by validatePolicy, and random actions with random same-day history decided by applyRules under each.
// When the diff reports no loosening, no action may be decided more loosely under the head file; when it reports no
// tightening, none more strictly. This is the property the label gate rests on.
// A second generator covers the version 2 conditions: recipient (new / known), merchant, agent, hours with a time zone
// (and days in a time zone), protocol and contract.
//   node --test actions/policy-check/test/diff-soundness.test.mjs   (LEEWAY_DIFF_ROUNDS=<n> for more rounds)
import test from 'node:test';
import assert from 'node:assert/strict';
import { importEngine } from './engine.mjs';
import { diffPolicies, RANK } from '../src/diff.mjs';

const { validatePolicy, applyRules } = await importEngine('policyfile.js');

let seed = Number(process.env.LEEWAY_DIFF_SEED) || 0x5eed1234;
const rnd = () => { seed ^= seed << 13; seed >>>= 0; seed ^= seed >>> 17; seed ^= seed << 5; seed >>>= 0; return seed / 2 ** 32; };
const pick = (xs) => xs[Math.floor(rnd() * xs.length)];
const chance = (p) => rnd() < p;
const some = (xs) => { const s = xs.filter(() => chance(0.4)); return s.length ? s : [pick(xs)]; };

const ACTIONS = ['transfer', 'swap', 'x402', 'contract_call'];
const CHAINS = ['base', 'ethereum', 'arbitrum'];
const HOSTS = ['a.example.com', 'b.example.com', '*.example.com', 'api.other.org'];
const EFFECTS = ['allow', 'needs_approval', 'deny'];
const DAY = Date.parse('2026-12-07T00:00:00Z');

function genWhen() {
  const w = {};
  if (chance(0.5)) w.action = chance(0.3) ? { not_in: some(ACTIONS) } : some(ACTIONS);
  if (chance(0.4)) w.chain = chance(0.4) ? { not_in: some(CHAINS) } : some(CHAINS);
  if (chance(0.4)) w.counterparty = chance(0.4) ? { not_in: some(HOSTS) } : some(HOSTS);
  if (chance(0.3)) { const a = pick([0, 1, 5, 20]), b = pick([10, 50, null]); w.usd = b != null && b >= a ? { min: a, max: b } : { min: a || 1 }; }
  if (chance(0.25)) { const f = pick([0, 6, 18, 22]); w.utc_hours = { from: f, to: pick([7, 12, 24].filter((t) => t % 24 !== f)) }; }
  if (chance(0.2)) w.days = some(['mon', 'sat', 'sun']);
  return w;
}
function genBudget() {
  const b = {};
  if (chance(0.5)) b.per_tx_usd = pick([1, 5, 20]);
  if (chance(0.6) || !b.per_tx_usd) b.daily_usd = pick([5, 10, 40]);
  if (chance(0.3)) b.monthly_usd = pick([20, 100]);
  if (chance(0.3) && (b.daily_usd || b.monthly_usd)) b.per = some(['counterparty', 'agent']);
  b.over = pick(['needs_approval', 'deny']);
  return b;
}
function genRule(i) {
  const r = { name: `r${i}`, when: genWhen(), effect: pick(EFFECTS) };
  if (chance(0.45)) r.budget = genBudget();
  return r;
}
function mutate(rules) {
  const out = JSON.parse(JSON.stringify(rules));
  const n = 1 + Math.floor(rnd() * 2);
  for (let k = 0; k < n; k++) {
    const op = pick(['remove', 'add', 'effect', 'when', 'when', 'when', 'budget', 'budget']);
    if (op === 'add' || !out.length) { out.push(genRule(100 + k)); continue; }
    const r = pick(out);
    if (op === 'remove') out.splice(out.indexOf(r), 1);
    else if (op === 'effect') r.effect = pick(EFFECTS);
    else if (op === 'when') {
      const fresh = genWhen(), key = pick(['action', 'chain', 'counterparty', 'usd', 'utc_hours', 'days']);
      if (fresh[key] === undefined || chance(0.25)) delete r.when[key]; else r.when[key] = fresh[key];
    } else if (op === 'budget') {
      if (!r.budget || chance(0.2)) r.budget = chance(0.3) ? undefined : genBudget();
      else { const f = genBudget(), key = pick(['per_tx_usd', 'daily_usd', 'monthly_usd', 'per', 'over']); if (f[key] === undefined) delete r.budget[key]; else r.budget[key] = f[key]; if (!['per_tx_usd', 'daily_usd', 'monthly_usd'].some((x) => r.budget[x] != null)) r.budget.daily_usd = 7; }
    }
  }
  return out;
}
function genAction() {
  const a = { valueUsd: pick([0.5, 3, 8, 15, 30, 60]), at: DAY + Math.floor(rnd() * 86400000), agent: pick(['_single', 'buyer', 'trader']) };
  if (chance(0.9)) a.type = pick(ACTIONS);
  if (chance(0.85)) a.chain = pick(CHAINS);
  a.counterparty = chance(0.85) ? pick(['a.example.com', 'b.example.com', 'c.example.com', 'api.other.org', 'example.com']) : '';
  return a;
}
const canon = (rules) => { const v = validatePolicy({ version: 2, rules }); return v.doc ? (({ sha256, ...d }) => d)(v.doc) : null; };

test('no reported loosening means no action decided more loosely, and no reported tightening none more strictly', () => {
  const rounds = Number(process.env.LEEWAY_DIFF_ROUNDS) || 1500;
  let compared = 0, loosened = 0, tightened = 0;
  for (let i = 0; i < rounds; i++) {
    const baseRules = Array.from({ length: 1 + Math.floor(rnd() * 3) }, (_, k) => genRule(k));
    const base = canon(baseRules), head = canon(mutate(baseRules));
    if (!base || !head) continue;
    const d = diffPolicies(base, head);
    compared++;
    if (d.loosens) loosened++;
    if (d.tightens) tightened++;
    for (let j = 0; j < 25; j++) {
      const input = genAction();
      const history = Array.from({ length: Math.floor(rnd() * 5) }, () => ({ ...genAction(), at: DAY + Math.floor(rnd() * (input.at - DAY)) }));
      const b = applyRules(base, input, { history }).decision, h = applyRules(head, input, { history }).decision;
      const why = () => `\nbase ${JSON.stringify(base.rules)}\nhead ${JSON.stringify(head.rules)}\naction ${JSON.stringify(input)}\nhistory ${JSON.stringify(history)}\n${b} → ${h}\nfindings ${JSON.stringify(d.findings)}`;
      if (!d.loosens) assert.ok(RANK[h] >= RANK[b], `decided more loosely without a reported loosening${why()}`);
      if (!d.tightens) assert.ok(RANK[h] <= RANK[b], `decided more strictly without a reported tightening${why()}`);
    }
  }
  assert.ok(compared > rounds / 2, `only ${compared} valid pairs`);
  assert.ok(loosened > 50 && tightened > 50, `too few of each kind: ${loosened} loosening, ${tightened} tightening`);
});

/* ---------------- the version 2 conditions: recipient, merchant, agent, hours + tz, protocol, contract ---------------- */
const MERCHANTS = ['a.example.com', 'b.example.com', '*.example.com'];
const AGENTS = ['buyer', 'trader'];
const C1 = '0x' + '11'.repeat(20), C2 = '0x' + '22'.repeat(20);
const TZS = ['UTC', 'Europe/Berlin', 'America/New_York', 'Asia/Tokyo'];
function genWhen2() {
  const w = {};
  if (chance(0.4)) w.action = chance(0.3) ? { not_in: some(ACTIONS) } : some(ACTIONS);
  if (chance(0.4)) w.recipient = pick(['new', 'known']);
  if (chance(0.3)) w.merchant = chance(0.3) ? { not_in: some(MERCHANTS) } : some(MERCHANTS);
  if (chance(0.3)) w.agent = chance(0.3) ? { not_in: some(AGENTS) } : some(AGENTS);
  if (chance(0.25)) w.protocol = chance(0.3) ? { not_in: some(['x402', 'mpp']) } : some(['x402', 'mpp']);
  if (chance(0.25)) w.contract = chance(0.3) ? { not_in: some([C1, C2]) } : some([C1, C2]);
  if (chance(0.3)) { w.hours = { from: pick(['00:00', '06:00', '18:00', '22:30']), to: pick(['12:00', '23:00', '03:00', '06:00']) }; if (w.hours.from === w.hours.to) delete w.hours; }
  if (chance(0.2)) w.days = some(['mon', 'sat', 'sun']);
  if ((w.hours || w.days) && chance(0.6)) w.tz = pick(TZS);
  if (chance(0.3)) w.usd = { min: pick([0, 1, 5]) };
  return w;
}
const WHEN2_KEYS = ['action', 'recipient', 'merchant', 'agent', 'protocol', 'contract', 'hours', 'days', 'tz', 'usd'];
const genRule2 = (i) => { const r = { name: `r${i}`, when: genWhen2(), effect: pick(EFFECTS) }; if (chance(0.4)) r.budget = genBudget(); return r; };
function mutate2(rules) {
  const out = JSON.parse(JSON.stringify(rules));
  const n = 1 + Math.floor(rnd() * 2);
  for (let k = 0; k < n; k++) {
    const op = pick(['remove', 'add', 'effect', 'when', 'when', 'when', 'when']);
    if (op === 'add' || !out.length) { out.push(genRule2(100 + k)); continue; }
    const r = pick(out);
    if (op === 'remove') out.splice(out.indexOf(r), 1);
    else if (op === 'effect') r.effect = pick(EFFECTS);
    else {
      const f = genWhen2(), key = pick(WHEN2_KEYS);
      const v = key === 'tz' ? pick(TZS) : f[key];
      if (v === undefined || chance(0.25)) delete r.when[key]; else r.when[key] = v;
    }
    if (r?.when?.tz && !r.when.hours && !r.when.days) delete r.when.tz; // a time zone needs hours or days
  }
  return out;
}
function genAction2() {
  const a = { valueUsd: pick([0.5, 3, 8, 30]), at: DAY + Math.floor(rnd() * 86400000) };
  if (chance(0.9)) a.type = pick(ACTIONS);
  if (chance(0.8)) a.recipient = pick(['new', 'known']);
  if (chance(0.85)) a.agent = pick([...AGENTS, '_single']);
  if (chance(0.5)) a.protocol = pick(['x402', 'mpp']);
  if (chance(0.5)) a.contract = pick([C1, C2]);
  a.counterparty = chance(0.85) ? pick(['a.example.com', 'b.example.com', 'c.example.com', 'example.com']) : '';
  return a;
}

test('the same property with recipient, merchant, agent, hours + tz, protocol and contract conditions', () => {
  const rounds = Number(process.env.LEEWAY_DIFF_ROUNDS) || 1500;
  let compared = 0, loosened = 0, tightened = 0;
  const used = new Set();
  for (let i = 0; i < rounds; i++) {
    const baseRules = Array.from({ length: 1 + Math.floor(rnd() * 3) }, (_, k) => genRule2(k));
    const base = canon(baseRules), head = canon(mutate2(baseRules));
    if (!base || !head) continue;
    for (const r of [...base.rules, ...head.rules]) for (const k of Object.keys(r.when ?? {})) used.add(k);
    const d = diffPolicies(base, head);
    compared++;
    if (d.loosens) loosened++;
    if (d.tightens) tightened++;
    for (let j = 0; j < 25; j++) {
      const input = genAction2();
      const history = Array.from({ length: Math.floor(rnd() * 4) }, () => ({ ...genAction2(), at: DAY + Math.floor(rnd() * (input.at - DAY)) }));
      const b = applyRules(base, input, { history }).decision, h = applyRules(head, input, { history }).decision;
      const why = () => `
base ${JSON.stringify(base.rules)}
head ${JSON.stringify(head.rules)}
action ${JSON.stringify(input)}
history ${JSON.stringify(history)}
${b} → ${h}
findings ${JSON.stringify(d.findings)}`;
      if (!d.loosens) assert.ok(RANK[h] >= RANK[b], `decided more loosely without a reported loosening${why()}`);
      // a "review" finding (a moved time window: some actions stop matching, others start) reports both directions
      if (!d.tightens && !d.counts.review) assert.ok(RANK[h] <= RANK[b], `decided more strictly without a reported tightening${why()}`);
    }
  }
  assert.ok(compared > rounds / 2, `only ${compared} valid pairs`);
  assert.ok(loosened > 50 && tightened > 50, `too few of each kind: ${loosened} loosening, ${tightened} tightening`);
  for (const k of ['recipient', 'merchant', 'agent', 'hours', 'tz', 'days', 'protocol', 'contract']) assert.ok(used.has(k), `the generator never produced a "${k}" condition`);
});
