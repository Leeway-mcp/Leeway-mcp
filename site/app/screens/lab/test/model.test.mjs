// Policy Lab model: the sample (a real Leeway ledger written by the bundled engine) verifies and, replayed under its own
// policy, reproduces every decision; the comparison's figures add up (counts, money, UTC days, cap hits, the summary
// sentences); Explain points at the rule and the exact line of the draft; drafts read from every format the owner can
// paste; exports round-trip; a leeway-mcp ledger export (made by server/src, in a child with a scratch HOME) is replayed
// as approximate; a tampered ledger is not replayed.
// Run: node site/app/screens/lab/test/model.test.mjs
import '../../../core/test/webcrypto.mjs'; // Node 18: WebCrypto as a global, as in the browser
import assert from 'node:assert/strict';
import * as M from '../model.js';
import { sampleLedger, SAMPLE_POLICY, SAMPLE_DRAFT } from '../sample.js';
import { offerLedger, takeHandoff } from '../handoff.js';
import { planOf, replayPlan } from '../../../engine/replay-engine.js';
import * as PM from '../../policy/model.js';
import { runServer, serverAvailable } from '../../insights/test/_server.mjs';

let passed = 0, failed = 0;
const test = async (name, fn) => { try { await fn(); passed++; console.log(`✓ ${name}`); } catch (e) { failed++; console.log(`✕ ${name}\n  ${e.stack?.split('\n').slice(0, 5).join('\n  ')}`); } };
const NOW = Date.UTC(2026, 11, 25, 15);
const cents = (n) => Math.round(n * 100);

const S = sampleLedger({ now: NOW });
const L = await M.readLedger(S.text);
const plan = planOf(L.entries);
const base = replayPlan(plan, { env: S.policy.env, loadAt: NOW, trace: false });
const out = replayPlan(plan, { env: S.draft.env, loadAt: NOW });
const PF_DRAFT = { env: { ...SAMPLE_DRAFT.env }, policyText: PM.policyTextOf(PM.normalizeSetup({ chains: ['base'], ceiling: 8 })) };
const outPf = replayPlan(plan, { env: PF_DRAFT.env, policyText: PF_DRAFT.policyText, loadAt: NOW });

/* ---------------- the sample ---------------- */
await test('the sample is a real ledger: its hash chain verifies on the phone, the same text for the same day', async () => {
  assert.equal(L.kind, 'ledger');
  assert.equal(L.integrity.verified, true, L.integrity.detail);
  assert.ok(L.entries.length > 100, `${L.entries.length} entries`);
  assert.equal(sampleLedger({ now: NOW }).text, S.text);
  assert.ok(!/@/.test(S.text), 'no contacts in the sample');
  const hosts = [...new Set(S.text.match(/[a-z0-9-]+(\.[a-z0-9-]+)+/gi) ?? [])].filter((h) => /^[a-z]/i.test(h) && !/^[0-9a-f.]+$/i.test(h));
  assert.ok(hosts.length >= 4);
  for (const h of hosts) assert.match(h, /\.example$/, `only fictional .example hosts: ${h}`);
});
await test('the sample replayed under its own policy reproduces every recorded decision; every spend ran under these limits', async () => {
  assert.equal(base.ok, true, base.errors.join('; '));
  const f = M.fidelity(plan, base);
  assert.ok(f.replayed > 80, `${f.replayed} replayed`);
  assert.equal(f.differ.length, 0, JSON.stringify(f.differ.slice(0, 3)));
  const d = M.digestMatch(L.entries, base.digest);
  assert.ok(d.spends > 50);
  assert.equal(d.same, d.spends);
  assert.ok(M.digestMatch(L.entries, out.digest).same === 0, 'the draft is a different policy');
});

/* ---------------- the comparison ---------------- */
await test('baseline compared with the record: no changes, and the summary says so', async () => {
  const c = M.compare(plan, base, M.windowOf(plan, 'all'));
  assert.equal(c.changes.length, 0);
  assert.equal(c.broken, 0);
  assert.equal(c.headline[0].text, 'Every replayed decision comes out the same under this policy');
  assert.equal(c.headline.at(-1).text, 'Nothing your agents paid for would have been refused');
});
const c = M.compare(plan, out, M.windowOf(plan, 'all'));
await test('the draft: counts and money add up, before and after, over the whole ledger', async () => {
  assert.equal(c.counts.actions, plan.actions.length);
  assert.equal(c.counts.replayed + c.counts.kept, c.counts.actions);
  const n = (o) => Object.values(o).reduce((s, v) => s + v.count, 0);
  assert.equal(n(c.before), c.counts.actions);
  assert.equal(n(c.after), c.counts.actions);
  const recordedPaid = plan.actions.filter((a) => a.recorded.outcome === 'paid').reduce((s, a) => s + cents(a.recorded.paid?.usd ?? a.usd), 0);
  assert.equal(cents(c.before.paid.usd) + cents(c.before.asked.usd), recordedPaid);
  const replayPaid = plan.actions.reduce((s, a, i) => { const r = out.results[i]; return s + (r.replayed ? (r.outcome === 'paid' ? cents(r.paid?.usd ?? a.usd) : 0) : (a.recorded.outcome === 'paid' ? cents(a.recorded.paid?.usd ?? a.usd) : 0)); }, 0);
  assert.equal(cents(c.after.paid.usd) + cents(c.after.asked.usd), replayPaid);
  const changed = plan.actions.filter((a, i) => out.results[i].replayed && M.stateOfRecorded(a) !== M.stateOfResult(out.results[i])).length;
  assert.equal(c.changes.length, changed);
  assert.equal(Object.values(c.groups).reduce((s, g) => s + g.count, 0), changed);
  for (const ch of c.changes) assert.ok(M.CHANGE[ch.key], ch.key);
  assert.equal(c.broken, c.changes.filter((x) => (x.from === 'paid' || x.from === 'asked') && x.to === 'refused').length);
  assert.ok(c.changes.length > 10 && c.broken > 0);
});
await test('per UTC day: the days add up to the totals, and each cap hit is the first action that day a daily limit stopped', async () => {
  const sum = (k) => c.days.reduce((s, d) => s + cents(d[k].usd), 0);
  assert.ok(Math.abs(sum('before') - (cents(c.before.paid.usd) + cents(c.before.asked.usd))) <= c.days.length, 'day sums (rounded per day)');
  assert.ok(Math.abs(sum('after') - (cents(c.after.paid.usd) + cents(c.after.asked.usd))) <= c.days.length);
  const span = []; for (let t = Date.parse(`${M.dayOf(plan.first)}T00:00:00Z`); t <= plan.last; t += M.DAY) span.push(M.dayOf(t));
  assert.deepEqual(c.days.map((d) => d.day), span, 'every UTC day from the first to the last, quiet days too');
  for (const a of plan.actions) assert.ok(span.includes(M.dayOf(a.t)));
  assert.ok(c.capHits.length >= 1);
  for (const h of c.capHits) {
    assert.equal(M.dayOf(h.t), h.day);
    const r = out.results[h.i];
    assert.ok(r.reasons.some((x) => /^above remaining daily budget/.test(x)), r.reasons.join(' | '));
    const earlier = plan.actions.findIndex((a, i) => M.dayOf(a.t) === h.day && out.results[i].replayed && out.results[i].reasons.some((x) => /^above remaining daily budget/.test(x)));
    assert.equal(earlier, h.i);
    assert.equal(c.days.find((d) => d.day === h.day).cap, h.t);
  }
  for (const d of c.days) if (d.limit != null) assert.equal(d.limit, 25);
});
await test('the summary sentences come from the figures', async () => {
  const held = ['paid>held', 'paid>asked', 'asked>held'].reduce((s, k) => s + (c.groups[k]?.count ?? 0), 0);
  const refused = ['paid>refused', 'asked>refused', 'held>refused'].reduce((s, k) => s + (c.groups[k]?.count ?? 0), 0);
  const text = c.headline.map((h) => h.text).join('\n');
  if (held) assert.match(text, new RegExp(`^${held} payments? would have been held for you \\(\\$[0-9,.]+\\)$`, 'm'));
  if (refused) assert.match(text, new RegExp(`^${refused} refused( \\((mostly )?[a-z -]+\\))?$`, 'm'));
  assert.match(text, /denylisted host/);
  assert.match(text, /^Daily cap hit on [A-Z][a-z]{2} \d{1,2} at \d\d:\d\d/m);
  assert.match(text, new RegExp(`^${c.broken} payments? your agents made would have been refused`, 'm'));
  const fake = { groups: { 'paid>held': { count: 4, usd_exact: '31.2' } }, changes: [{ to: 'held', rule: 'per_tx' }, { to: 'refused', rule: 'denylist' }, { to: 'refused', rule: 'denylist' }], capHits: [{ t: Date.UTC(2026, 11, 19, 15, 42) }], broken: 0 };
  fake.groups['paid>refused'] = { count: 2, usd_exact: '3' };
  assert.deepEqual(M.headline(fake).map((h) => h.text), ['4 payments would have been held for you ($31.20)', '2 refused (denylisted host)', 'Daily cap hit on Dec 19 at 15:42 (UTC)', 'Nothing your agents paid for would have been refused']);
});
await test('ranges: UTC day windows ending on the ledger\'s last day', async () => {
  const w7 = M.windowOf(plan, '7'), wa = M.windowOf(plan, 'all');
  assert.equal(new Date(w7.to + 1).toISOString().slice(11), '00:00:00.000Z');
  assert.equal((w7.to + 1 - w7.from) / M.DAY, 7);
  assert.equal(wa.from, plan.first);
  const c7 = M.compare(plan, out, w7);
  assert.equal(c7.days.length, 7);
  assert.ok(c7.counts.actions < c.counts.actions);
  assert.ok(plan.actions.filter((a) => a.t >= w7.from && a.t <= w7.to).length === c7.counts.actions);
});

/* ---------------- Explain ---------------- */
await test('Explain: a per-payment hold names the rule, the exact line of the draft and the totals at that moment', async () => {
  const ch = c.changes.find((x) => x.rule === 'per_tx');
  assert.ok(ch, 'a per_tx change');
  const x = M.explain(plan, out, ch.i, S.draft);
  assert.equal(x.replayed, true);
  assert.equal(x.deciding[0].rule, 'per_tx');
  const line = x.deciding[0].settings.find((s) => s.key === 'LEEWAY_PER_TX_LIMIT_USD');
  const lines = M.envText(S.draft.env).split('\n');
  assert.equal(lines[line.line - 1], 'LEEWAY_PER_TX_LIMIT_USD=5');
  assert.equal(line.text, 'LEEWAY_PER_TX_LIMIT_USD=5');
  // the totals: spent today before it = what the replay paid earlier that UTC day
  const r = out.results[ch.i], a = plan.actions[ch.i];
  const day = M.dayOf(a.t);
  const paid = plan.actions.map((b, j) => { const q = out.results[j]; return q?.paid ? { ...q.paid, j } : !q?.replayed && b.recorded.outcome === 'paid' && b.kind === 'spend' ? { t: b.t, usd: b.usd, j } : null; }).filter(Boolean);
  const earlier = paid.filter((p) => M.dayOf(p.t) === day && (p.t < a.t || (p.t === a.t && p.j < ch.i))).reduce((s, p) => s + cents(p.usd), 0);
  assert.equal(cents(r.before.spentTodayUsd), earlier, `${r.before.spentTodayUsd} vs ${earlier / 100}`);
  assert.equal(x.totals[0].label, 'Spent today (UTC) before it');
  assert.equal(x.totals[0].value, M.usdText(r.before.spentTodayUsd));
  assert.equal(x.totals[2].value, M.usdText(a.usd));
});
await test('Explain: a denylist refusal points at LEEWAY_DENYLIST; an unset setting shows Leeway\'s default', async () => {
  const ch = c.changes.find((x) => x.rule === 'denylist');
  const x = M.explain(plan, out, ch.i, S.draft);
  assert.equal(x.after.state, 'refused');
  assert.equal(x.deciding[0].settings[0].text, 'LEEWAY_DENYLIST=promo.example');
  const unset = M.settingLine(S.draft, 'LEEWAY_HARD_CAP_USD', out.results[ch.i].before);
  assert.equal(unset.unset, true);
  assert.equal(unset.value, out.results[ch.i].before.hardCapUsd);
  assert.match(unset.text, /^LEEWAY_HARD_CAP_USD not set: Leeway's default/);
});
await test('Explain: a policy file rule shows its lines in the file, and the per-rule trace', async () => {
  assert.equal(outPf.ok, true, outPf.errors.join('; '));
  const i = plan.actions.findIndex((a, k) => outPf.results[k].replayed && outPf.results[k].reasons.some((r) => /^policy rule "allowed-chains"/.test(r)));
  assert.ok(i >= 0, 'an arbitrum payment refused by allowed-chains');
  const x = M.explain(plan, outPf, i, PF_DRAFT);
  const k = x.deciding.find((d) => d.rule === 'policy_file');
  assert.equal(k.policyRule, 'allowed-chains');
  assert.equal(k.effect, 'deny');
  const lines = PF_DRAFT.policyText.split('\n');
  assert.equal(lines.slice(k.policy.from - 1, k.policy.to).join('\n'), k.policy.text);
  assert.match(k.policy.text, /^\s*\{[\s\S]*"name": "allowed-chains"[\s\S]*"effect": "deny"\s*\n\s*\},?$/);
  assert.ok(x.trace.length >= 2 && x.trace.some((t) => t.rule === 'allowed-chains' && t.matched));
  const j = plan.actions.findIndex((a, k2) => outPf.results[k2].replayed && outPf.results[k2].reasons.some((r) => /daily budget/.test(r) && /daily-ceiling/.test(r)));
  if (j >= 0) assert.ok(M.compare(plan, outPf).capHits.length >= 1);
});
await test('Explain: an action the Lab did not replay says why, and shows what was recorded', async () => {
  const i = plan.actions.findIndex((a, k) => !out.results[k].replayed);
  if (i < 0) return; // the sample may replay everything
  const x = M.explain(plan, out, i, S.draft);
  assert.equal(x.after.kept, true);
  assert.ok(x.after.reason);
});

/* ---------------- drafts ---------------- */
await test('readPolicyText: a Policy Builder link and token, MCP config, env files, JSON settings, a policy file', async () => {
  const setup = PM.normalizeSetup({ env: { LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_DAILY_LIMIT_USD: '25', LEEWAY_DENYLIST: 'promo.example' } });
  const tok = PM.shareToken(setup);
  const a = M.readPolicyText(`https://leeway.icu/app/#/policy/${tok}`);
  assert.equal(a.source, 'Policy Builder link');
  assert.deepEqual(a.env, M.fromSetup(setup).env);
  assert.equal(a.env.LEEWAY_PER_TX_LIMIT_USD, '5');
  assert.equal(a.env.LEEWAY_DENYLIST, 'promo.example');
  assert.equal(M.readPolicyText(tok).source, 'Policy Builder link');
  const cfg = JSON.stringify({ mcpServers: { leeway: { command: 'npx', args: ['leeway-mcp'], env: { LEEWAY_PER_TX_LIMIT_USD: '7', LEEWAY_TELEGRAM_BOT_TOKEN: '1:fake', LEEWAY_UNATTENDED: 'true', LEEWAY_POLICY_FILE: '/x.json' } } } });
  const b = M.readPolicyText(cfg);
  assert.equal(b.source, 'MCP client config');
  assert.deepEqual(b.env, { LEEWAY_PER_TX_LIMIT_USD: '7' });
  assert.deepEqual(b.ignored.map((g) => g.key).sort(), ['LEEWAY_TELEGRAM_BOT_TOKEN', 'LEEWAY_UNATTENDED']);
  assert.match(b.ignored.find((g) => g.key === 'LEEWAY_UNATTENDED').why, /executor/);
  const c2 = M.readPolicyText('# mine\nexport LEEWAY_DAILY_LIMIT_USD="40"\nLEEWAY_DENYLIST=a.example,b.example # two\r\nOTHER=1\n');
  assert.equal(c2.source, 'env file');
  assert.deepEqual(c2.env, { LEEWAY_DAILY_LIMIT_USD: '40', LEEWAY_DENYLIST: 'a.example,b.example' });
  assert.equal(M.readPolicyText('{"LEEWAY_MAX_TX_PER_HOUR":"3"}').source, 'settings (JSON)');
  const d = M.readPolicyText(PF_DRAFT.policyText);
  assert.equal(d.source, 'policy file');
  assert.equal(d.env, undefined);
  assert.deepEqual(JSON.parse(d.policyText), JSON.parse(PF_DRAFT.policyText));
  for (const bad of ['', 'hello', '{"a":1}', '{oops', 'p1.@@@']) assert.throws(() => M.readPolicyText(bad));
});
await test('exports: the settings file reads back to the same draft; a builder link only when the builder writes exactly it', async () => {
  const x = M.exportsOf(S.draft);
  assert.deepEqual(M.envLines(x.env), S.draft.env);
  assert.equal(x.policy, '');
  if (x.builderToken) assert.deepEqual(M.readPolicyText(x.builderLink).env, S.draft.env);
  const odd = { env: { LEEWAY_SANCTIONS: 'off' }, policyText: '' };
  const y = M.exportsOf(odd);
  assert.equal(y.builderLink, M.setupOf(odd) ? y.builderLink : null);
  assert.ok(x.builderToken, 'the sample draft is a Policy Builder setup');
  const z = M.exportsOf(M.fromSetup(PM.normalizeSetup({ env: { LEEWAY_PER_TX_LIMIT_USD: '3' } })));
  assert.ok(z.builderLink?.startsWith('https://leeway.icu/app/#/policy/p1.'));
  assert.match(M.draftLabel(S.draft), /^\$5 a payment · \$25 a day · no approval rule · denylist 1$/);
  const sum = M.summaryText(c, { draft: S.draft, rangeLabel: 'All' });
  assert.ok(!/0x[0-9a-f]{6}/i.test(sum), 'no addresses in the summary');
  assert.match(sum, /through Leeway's own policy engine/);
});

/* ---------------- other ledgers ---------------- */
await test('a tampered ledger is not replayed', async () => {
  const lines = S.text.split('\n');
  const k = lines.findIndex((l) => l.includes('"valueUsd"'));
  lines[k] = lines[k].replace(/"valueUsd":([0-9.]+)/, (m, v) => `"valueUsd":${Number(v) + 1}`);
  const t = await M.readLedger(lines.join('\n'));
  assert.equal(t.integrity.verified, false);
  assert.equal(t.entries.length, 0);
  assert.match(t.integrity.detail, /not replayed/);
  await assert.rejects(M.readLedger('{"hello":1}\n'));
});
await test('boundEntries keeps whole UTC days from the end', async () => {
  const b = M.boundEntries(L.entries, 40);
  assert.ok(b.cut);
  const first = M.dayOf(Date.parse(b.entries[0].at));
  assert.ok(L.entries.filter((e) => M.dayOf(Date.parse(e.at)) === first).every((e) => b.entries.includes(e)));
  assert.equal(M.boundEntries(L.entries).cut, null);
});
await test('a leeway-mcp ledger export (made by server/src) is replayed, every action approximate', async () => {
  if (!serverAvailable()) { console.log('  (skipped: server/node_modules not present)'); return; }
  const [x] = runServer([{ id: 'sample', ledger: S.text }], NOW);
  const e = await M.readLedger(x.json);
  assert.equal(e.kind, 'export-json');
  assert.equal(e.approximate, true);
  assert.ok(e.entries.length > 50, e.integrity.detail);
  const p = planOf(e.entries);
  assert.ok(p.actions.length > 50);
  assert.ok(p.actions.every((a) => a.status !== 'exact'), 'export rows are never exact');
  const r = replayPlan(p, { env: S.draft.env, loadAt: NOW });
  assert.equal(r.ok, true);
  assert.ok(M.compare(p, r).changes.length > 0);
});
await test('handoff: offered once, taken once, gone after a minute', async () => {
  assert.equal(offerLedger({ text: 'x', label: 'L' }), true);
  assert.equal(takeHandoff().text, 'x');
  assert.equal(takeHandoff(), null);
  offerLedger({ sample: true });
  assert.equal(takeHandoff(Date.now() + 61_000), null);
  assert.equal(offerLedger({ text: '' }), false);
});
await test('handoff: the sample travels with its own text, so the Lab replays the ledger Insights showed', async () => {
  const S = await import('../sample.js');
  const s = S.sampleLedger({ now: Date.parse('2026-12-24T18:00:00Z') });
  assert.equal(offerLedger({ sample: true, text: s.text }), true);
  const got = takeHandoff();
  assert.equal(got.sample, true);
  assert.equal(got.text, s.text);
  offerLedger({ sample: true });
  assert.equal(takeHandoff().text, null);
});

console.log(`\npolicy lab model: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
