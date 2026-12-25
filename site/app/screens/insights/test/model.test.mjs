// Insights model: the chain check against leeway-mcp's own verifyLedger, the aggregation against leeway-mcp's own
// ledger export totals (server/src/ledgerexport.js, run in a child process with a scratch HOME), the three sources
// giving the same figures, tampered and empty ledgers, the console section, the card and the files.
// Run: node site/app/screens/insights/test/model.test.mjs
import assert from 'node:assert/strict';
import * as M from '../model.js';
import { makeLedger, tampered, textOf, shaSync, HOSTS } from './gen.mjs';
import { runServer, serverAvailable } from './_server.mjs';

let passed = 0, failed = 0;
const test = async (name, fn) => { try { await fn(); passed++; console.log(`✓ ${name}`); } catch (e) { failed++; console.log(`✕ ${name}\n  ${e.stack?.split('\n').slice(0, 4).join('\n  ')}`); } };
const NOW = Date.UTC(2026, 11, 25, 9);
const ledgers = Array.from({ length: 6 }, (_, i) => makeLedger({ seed: `ins-${i}`, n: 40 + i * 30, days: 7 + i * 5, end: NOW - 3600_000 }));

// ---------------------------------------------------------------------------------------------------------------- decimals
await test('decimal helpers match ledgerexport.js on awkward values', async () => {
  const S = serverAvailable() ? await import('../../../../../server/src/ledgerexport.js') : null;
  const vals = [0, 1e-7, 0.1, 0.2, 1.005, 2.675, 1.5e21, 123.456789, 0.015, 99.995];
  for (const v of vals) {
    if (S) { assert.equal(M.decimalString(v), S.decimalString(v)); assert.equal(M.centsHalfUp(v), S.centsHalfUp(v)); }
  }
  assert.equal(M.sumDecimal([0.1, 0.2]), '0.3');
  assert.equal(M.centsHalfUp('1.005'), '1.01');
  if (S) assert.equal(M.sumDecimal(vals), S.sumDecimal(vals));
});

// ---------------------------------------------------------------------------------------------------------------- chain
const cases = [];
ledgers.forEach((E, i) => {
  cases.push({ id: `L${i}-ok`, ledger: textOf(E), want: true });
  cases.push({ id: `L${i}-crlf`, ledger: textOf(E, '\r\n') + '\r\n', want: true });
  for (const t of tampered(E, `t${i}`)) cases.push({ id: `L${i}-${t.id}`, ledger: t.text, want: false, bad: t.bad });
});
cases.push({ id: 'empty', ledger: '', want: true }, { id: 'blank-lines', ledger: '\n\n', want: true }, { id: 'garbage', ledger: 'hello\n', want: false, bad: 1 });

await test(`chain check: ${cases.length} valid and tampered ledgers give the verdict and first bad entry the test expects`, async () => {
  for (const c of cases) {
    const v = await M.verifyLedgerText(c.ledger, { sha: shaSync });
    assert.equal(v.ok, c.want, `${c.id}: ${v.error}`);
    if (!c.want) assert.equal(v.firstBadSeq, c.bad, c.id);
    if (!c.want) assert.ok(v.entries.length < v.count || v.count === 0, `${c.id}: nothing past the break is returned`);
  }
});
if (!globalThis.crypto?.subtle) console.log('- no WebCrypto in this Node: the default (browser) hash path is skipped');
else await test('chain check uses WebCrypto by default (the browser path)', async () => {
  const v = await M.verifyLedgerText(textOf(ledgers[0]));
  assert.equal(v.ok, true); assert.equal(v.head.hash, ledgers[0].at(-1).hash);
});

let server = null;
if (serverAvailable()) {
  server = runServer(cases.map((c) => ({ id: c.id, ledger: c.ledger })), NOW);
  await test('chain check agrees with leeway-mcp verifyLedger on every case (verdict and first bad entry)', async () => {
    for (const c of cases) {
      const s = server.find((x) => x.id === c.id);
      const v = await M.verifyLedgerText(c.ledger, { sha: shaSync });
      assert.equal(v.ok, s.ok, `${c.id}: server ${s.ok} (${s.firstBadSeq}), here ${v.ok} (${v.firstBadSeq}: ${v.error})`);
      if (!s.ok) assert.equal(v.firstBadSeq, s.firstBadSeq, c.id);
    }
  });
} else console.log('- server/src or its node_modules missing: parity with leeway-mcp skipped');

// ---------------------------------------------------------------------------------------------------------------- Verify's tools
// index.js reads a ledger with screens/verify's tools (leeway-mcp's own verifyLedgerFull, bundled from server/src): the
// verdict and the figures must be the ones the chain check above gives, and a head marker catches a cut end.
{
  const T = await import('../../verify/ledger-tools.js');
  const V = await import('../../verify/model.js');
  const verify = (o) => V.verifyLedger(T.createLedgerTools, { ...o, now: NOW });
  await test(`Verify's tools: ${cases.length} ledgers give the same verdict and the same events as the chain check`, async () => {
    for (const c of cases) {
      const a = await M.readSource(c.ledger, { sha: shaSync }).catch((e) => e);
      const b = await M.readSource(c.ledger, { verify }).catch((e) => e);
      if (a instanceof Error) { assert.ok(b instanceof Error, `${c.id}: both refuse`); continue; }
      assert.equal(b.integrity.verified, a.integrity.verified, `${c.id}: ${b.integrity.detail}`);
      assert.deepEqual(b.events, a.events, c.id);
      if (!a.integrity.verified) assert.equal(b.integrity.firstBadSeq, a.integrity.firstBadSeq, c.id);
    }
  });
  const S = await import('../../verify/sample.js');
  const s = S.sampleLedger(NOW);
  await test('Verify\'s tools: a ledger with its head marker is counted and says the marker matched', async () => {
    const r = await M.readSource(s.ledger, { verify, head: s.head });
    assert.equal(r.integrity.verified, true, r.integrity.detail); assert.equal(r.integrity.headChecked, true);
    assert.match(r.integrity.detail, /match the head marker/);
  });
  await test('Verify\'s tools: a cut end next to its head marker is not counted; without the marker the note says what it cannot see', async () => {
    const cut = S.cutSample(s);
    const r = await M.readSource(cut.ledger, { verify, head: cut.head });
    assert.equal(r.integrity.verified, false); assert.equal(r.events.length, 0); assert.match(r.integrity.detail, /end was cut/);
    const n = await M.readSource(cut.ledger, { verify });
    assert.equal(n.integrity.verified, true); assert.equal(n.integrity.headChecked, false); assert.match(n.integrity.detail, /ledger\.head\.json/);
  });
  await test('Verify\'s tools: an edited amount breaks the chain at that entry', async () => {
    const t = S.tamperedSample(s);
    const r = await M.readSource(t.ledger, { verify, head: t.head });
    assert.equal(r.integrity.verified, false); assert.equal(r.integrity.firstBadSeq, t.entry);
  });
}

// ---------------------------------------------------------------------------------------------------------------- aggregation
const all = (text) => M.readSource(text, { sha: shaSync });
const agg = (src, o = {}) => M.aggregate(src.events, { now: NOW, to: NOW, integrity: src.integrity, ...o });

await test('aggregation by hand on a small ledger: paid, held, refused, approvals, sessions, biggest, days', async () => {
  const E = [];
  const add = (b, at) => { const e = { seq: E.length + 1, at, day: at.slice(0, 10), ...b, prev: E.at(-1)?.hash ?? M.GENESIS }; const { hash, ...rest } = e; e.hash = M.canonical(rest) && null; E.push(e); return e; };
  const rehash = async () => { let prev = M.GENESIS; for (const e of E) { e.prev = prev; delete e.hash; e.hash = await shaSync(M.canonical(e)); prev = e.hash; } };
  add({ kind: 'session_started', session: 'S1', merchants: ['api.data.example'], maxUsdTotal: 5, maxUsdPerPayment: 1, maxPayments: 10, expiresAt: '2026-12-26T00:00:00.000Z' }, '2026-12-20T10:00:00.000Z');
  add({ valueUsd: 0.5, counterparty: 'api.data.example', session: 'S1', chain: 'base', asset: 'USDC', amount: '0.5' }, '2026-12-20T10:01:00.000Z');
  add({ valueUsd: 0.25, counterparty: 'api.data.example', session: 'S1', chain: 'base', asset: 'USDC', amount: '0.25' }, '2026-12-20T10:02:00.000Z');
  add({ kind: 'approval_requested', approval: 'A1', usd: 12, counterparty: '0x1111111111111111111111111111111111111111', reasons: ['$12.00 is above the per-payment limit of $10.00'], expiresAt: '2026-12-21T10:15:00.000Z' }, '2026-12-21T10:00:00.000Z');
  add({ kind: 'approval_decided', approval: 'A1', decision: 'approve', by: 'telegram:1' }, '2026-12-21T10:02:00.000Z');
  add({ valueUsd: 12, counterparty: '0x1111111111111111111111111111111111111111', approval: 'A1', chain: 'base', asset: 'USDC', amount: '12' }, '2026-12-21T10:03:00.000Z');
  add({ kind: 'approval_requested', approval: 'A2', usd: 30, counterparty: 'llm.example.io', reasons: ['$30.00 is above the per-payment limit of $10.00'], expiresAt: '2026-12-22T10:15:00.000Z' }, '2026-12-22T10:00:00.000Z');
  add({ kind: 'approval_decided', approval: 'A2', decision: 'deny', by: 'cli' }, '2026-12-22T10:06:00.000Z');
  add({ kind: 'approval_requested', approval: 'A3', usd: 0, unpriced: true, counterparty: 'llm.example.io', reasons: ['no price'], expiresAt: '2026-12-22T11:15:00.000Z' }, '2026-12-22T11:00:00.000Z');
  add({ kind: 'policy_denied', usd: 400.1, counterparty: '0x2222222222222222222222222222222222222222', reasons: ['exceeds hard cap of $250'] }, '2026-12-23T09:00:00.000Z');
  add({ kind: 'x402_unsupported', usd: 0, counterparty: 'img.example.net', reasons: [] }, '2026-12-23T09:30:00.000Z');
  await rehash();
  const src = await all(textOf(E));
  assert.equal(src.integrity.verified, true);
  const x = agg(src);
  assert.deepEqual([x.totals.paid.count, x.totals.paid.usd_exact], [3, '12.75']);
  assert.deepEqual([x.totals.held.count, x.totals.held.usd_exact, x.totals.held.unpriced, x.totals.held.approved, x.totals.held.denied, x.totals.held.expired, x.totals.held.open], [3, '42', 1, 1, 1, 1, 0]);
  assert.deepEqual([x.totals.refused.count, x.totals.refused.usd_exact], [2, '400.1']);
  assert.equal(x.approvals.median_ms, 4 * 60_000); // 2 min and 6 min
  assert.deepEqual(x.approvals.by.map((b) => b.key).sort(), ['Telegram', 'terminal']);
  assert.equal(x.reasons[0].count, 2); // the two per-payment-limit holds group despite different figures
  assert.equal(x.reasons[0].as, 'held');
  assert.deepEqual(x.sessions.map((s) => [s.id, s.budget, s.usd_exact, s.payments, s.status]), [['S1', 5, '0.75', 2, 'open']]);
  assert.deepEqual(x.biggest.map((b) => b.usd), [12, 0.5, 0.25]);
  assert.equal(x.biggest[0].address, true);
  assert.deepEqual(x.days.map((d) => d.day), ['2026-12-20', '2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24', '2026-12-25']);
  assert.deepEqual(x.days.map((d) => d.usd_exact), ['0.75', '12', '0', '0', '0', '0']);
  assert.deepEqual(x.by.merchant.map((r) => r.key), ['0x1111111111111111111111111111111111111111', 'api.data.example']);
  const r7 = agg(src, M.rangeOf('7d', NOW));
  assert.equal(r7.days[0].day, '2026-12-19');
  const r1 = agg(src, { from: Date.parse('2026-12-22T00:00:00Z') });
  assert.equal(r1.totals.paid.count, 0);
  assert.equal(r1.totals.held.count, 2);
  assert.equal(r1.approvals.decided, 1, 'A2 only: A1 was asked before the range');
});

if (server) {
  await test('paid totals, per day and per counterparty equal leeway-mcp ledger export totals on every valid ledger', async () => {
    for (const s of server.filter((x) => x.ok && x.totals && x.id.endsWith('-ok'))) {
      const c = cases.find((k) => k.id === s.id);
      const x = agg(await all(c.ledger));
      assert.equal(x.totals.paid.count, s.totals.spends, s.id);
      assert.equal(x.totals.paid.usd_exact, s.totals.usd_exact, s.id);
      const days = new Map(s.totals.by_day.map((d) => [d.key, d.usd_exact]));
      for (const d of x.days) assert.equal(d.usd_exact, days.get(d.day) ?? '0', `${s.id} ${d.day}`);
      const cp = new Map(s.totals.by_counterparty.map((d) => [d.key, d]));
      for (const r of x.by.merchant.filter((m) => m.key !== 'Other')) { assert.equal(r.usd_exact, cp.get(r.key)?.usd_exact, `${s.id} ${r.key}`); assert.equal(r.count, cp.get(r.key)?.spends); }
      const other = x.by.merchant.find((m) => m.key === 'Other');
      if (other) assert.equal(M.sumDecimal(x.by.merchant.map((m) => m.usd_exact)), s.totals.usd_exact);
    }
  });
  await test('the same figures from the ledger, its JSON, NDJSON and CSV export (paid, held, refused, days, merchants, reasons, approvals)', async () => {
    for (const s of server.filter((x) => x.ok && x.json && x.id.endsWith('-ok'))) {
      const c = cases.find((k) => k.id === s.id);
      const base = agg(await all(c.ledger));
      for (const [fmt, text] of [['json', s.json], ['ndjson', s.ndjson], ['csv', s.csv]]) {
        const src = await all(text);
        assert.equal(src.integrity.verified, true, `${s.id} ${fmt}: ${src.integrity.detail}`);
        const x = agg(src);
        const pick = (y) => ({ paid: y.totals.paid, held: { ...y.totals.held, unpriced: 0, expired: 0, open: 0, usd_exact: 0, usd: 0 }, heldCount: y.totals.held.count, refused: y.totals.refused, stops: y.totals.stops, days: y.days, by: y.by, reasons: y.reasons, approvals: { ...y.approvals, expired: 0, open: 0 }, biggest: y.biggest });
        assert.deepEqual(pick(x), pick(base), `${s.id} ${fmt}`);
        // held: the ledger knows an unpriced request (no value); the export shows it as $0, so the values agree
        assert.equal(x.totals.held.usd_exact, base.totals.held.usd_exact, `${s.id} ${fmt} held value`);
        assert.equal(x.totals.held.expired + x.totals.held.open, base.totals.held.expired + base.totals.held.open);
      }
    }
  });
  await test('an export whose rows were edited after it was made is not counted', async () => {
    const s = server.find((x) => x.id === 'L2-ok');
    const j = JSON.parse(s.json);
    const i = j.rows.findIndex((r) => r.kind === 'spend');
    j.rows[i].usd_value += 5;
    const src = await all(JSON.stringify(j));
    assert.equal(src.integrity.verified, false); assert.equal(src.events.length, 0); assert.match(src.integrity.detail, /changed after it was made/);
    const csv = s.csv.split('\r\n'); const k = csv.findIndex((l) => /,spend,/.test(l)); csv.splice(k, 1);
    const src2 = await all(csv.join('\r\n'));
    assert.equal(src2.integrity.verified, false);
  });
  await test('an export of a broken ledger (--allow-broken header) is not counted', async () => {
    const j = JSON.parse(server.find((x) => x.id === 'L1-ok').json);
    j.header.ledger.verified = false; j.header.ledger.broken = { first_bad_seq: 3 };
    const src = await all(JSON.stringify(j));
    assert.equal(src.integrity.verified, false); assert.equal(src.events.length, 0); assert.match(src.integrity.detail, /FAILS verification/);
  });
}

await test('a tampered ledger yields no figures at all, only the break', async () => {
  for (const c of cases.filter((k) => !k.want)) {
    const src = await all(c.ledger).catch((e) => ({ error: e.message }));
    if (src.error) { assert.match(src.error, /not a Leeway/); continue; }
    assert.equal(src.integrity.verified, false, c.id);
    assert.equal(src.events.length, 0, c.id);
    const x = agg(src);
    assert.equal(x.totals.paid.count + x.totals.held.count + x.totals.refused.count, 0);
  }
});
await test('an empty ledger is verified and shows zeros, no days, no invented rows', async () => {
  const src = await M.readSource('\n', { sha: shaSync }).catch((e) => e);
  assert.ok(src instanceof Error, 'blank text is not a ledger');
  const v = await M.verifyLedgerText('', { sha: shaSync });
  assert.equal(v.ok, true);
  const x = M.aggregate([], { now: NOW, to: NOW });
  assert.deepEqual([x.totals.paid.count, x.totals.paid.usd_exact, x.days.length, x.by.merchant.length, x.biggest.length, x.approvals.median_ms], [0, '0', 0, 0, 0, null]);
});
await test('files that are not a ledger or export get a plain answer', async () => {
  for (const [t, re] of [['%PDF-1.4 ...', /PDF/], ['{"payload":{"type":"leeway.ledger.export-manifest"}}', /manifest/], ['{"seq":3,"hash":"ab"}', /head marker/], ['hello', /not a Leeway/], ['{"header":{"format":"other"},"rows":[],"columns":[]}', /format/]]) {
    await assert.rejects(M.readSource(t, { sha: shaSync }), re);
  }
});
await test('"Other" folds the long tail and keeps the sum', async () => {
  const ev = HOSTS.concat(['a.example', 'b.example', 'c.example']).map((h, i) => ({ type: 'paid', t: NOW - 1000 * i, usd: String(i + 1), counterparty: h, chain: 'base', asset: 'USDC', agent: '' }));
  const x = M.aggregate(ev, { now: NOW, to: NOW });
  assert.equal(x.by.merchant.length, M.TOP);
  assert.equal(x.by.merchant.at(-1).key, 'Other');
  assert.equal(x.by.merchant.at(-1).other, ev.length - M.TOP + 1);
  assert.equal(M.sumDecimal(x.by.merchant.map((r) => r.usd_exact)), '55');
});

// ---------------------------------------------------------------------------------------------------------------- console state
await test('the console state section: read, capped and cleaned; none -> null', async () => {
  assert.equal(M.fromState({}), null);
  assert.equal(M.fromState({ insights: { v: 2 } }), null);
  const x = agg(await all(textOf(ledgers[3])));
  const section = { v: 1, totals: x.totals, days: x.days, by: x.by, reasons: x.reasons, approvals: x.approvals, sessions: x.sessions, biggest: x.biggest };
  const st = { generated_at: NOW, ledger: { ok: true, entries: 99 }, today: { daily_limit_usd: 50 }, insights: section };
  const y = M.fromState(JSON.parse(JSON.stringify(st)));
  assert.deepEqual(y.totals, { ...x.totals });
  assert.deepEqual(y.days, x.days);
  assert.deepEqual(y.by, x.by);
  assert.deepEqual(y.cap, { usd: 50, source: 'daily limit now (from your Leeway)' });
  assert.equal(y.integrity.verified, true);
  const evil = M.fromState({ generated_at: NOW, ledger: { ok: false, error: 'x' }, insights: { v: 1, totals: { paid: { count: -5, usd: Infinity, usd_exact: '1e9' } }, days: Array.from({ length: 500 }, () => ({ day: '2026-12-01', usd: 1 })).concat([{ day: '<img>' }]), by: { merchant: Array.from({ length: 50 }, () => ({ key: 'x'.repeat(999), count: 1, usd: 1 })) }, reasons: [{ text: '\u0007bell', count: 2 }], biggest: [{ counterparty: 'a\nb' }] } });
  assert.equal(evil.totals.paid.count, 0); assert.equal(evil.totals.paid.usd_exact, '0');
  assert.equal(evil.days.length, 62); assert.ok(evil.days.every((d) => /^\d{4}-/.test(d.day)));
  assert.equal(evil.by.merchant.length, M.TOP); assert.ok(evil.by.merchant[0].key.length <= 120);
  assert.equal(evil.reasons[0].text, ' bell'); assert.equal(evil.biggest[0].counterparty, 'a b');
  assert.equal(evil.integrity.verified, false);
});

// ---------------------------------------------------------------------------------------------------------------- card, files
await test('the share card holds no address, agent, session or hash unless the owner opts in', async () => {
  const x = agg(await all(textOf(ledgers[4])), M.rangeOf('7d', NOW));
  x.by.merchant.unshift({ key: '0x1111111111111111111111111111111111111111', count: 1, usd: 999, usd_exact: '999', address: true });
  const c = M.cardModel(x);
  const s = JSON.stringify(c) + M.cardText(c);
  assert.doesNotMatch(s, /0x[0-9a-fA-F]{6}/);
  assert.match(s, /a wallet address/);
  for (const e of ledgers[4]) { if (e.agentId) assert.ok(!s.includes(`"${e.agentId}"`)); if (e.session) assert.ok(!s.includes(e.session)); assert.ok(!s.includes(e.hash)); }
  const o = M.cardText(M.cardModel(x, { addresses: true }));
  assert.match(o, /0x1111…1111/);
  assert.match(M.cardText(c), /Held for you: \d+/);
  assert.match(M.cardText(c), /Refused by policy: \d+/);
  assert.doesNotMatch(M.cardText(c), /saved/i);
});
await test('CSV and JSON of the insights: formula guard, quoting, round trip', async () => {
  const x = agg(await all(textOf(ledgers[1])));
  x.reasons.unshift({ text: '=HYPERLINK("x"), "q"', as: 'held', count: 1 });
  const csv = M.toCsv(x);
  assert.match(csv, /^section,key,count,usd,detail\r\n/);
  assert.ok(csv.includes(`"'=HYPERLINK(""x""), ""q"""`));
  assert.ok(csv.includes(`total,paid,${x.totals.paid.count},${x.totals.paid.usd_exact},`));
  const j = JSON.parse(M.toJson(x));
  assert.equal(j.type, 'leeway-insights'); assert.equal(j.totals.paid.usd_exact, x.totals.paid.usd_exact);
});
await test('duration text', () => {
  assert.equal(M.durationText(42_000), '42 s'); assert.equal(M.durationText(4 * 60_000), '4 min'); assert.equal(M.durationText(125 * 60_000), '2 h 5 min'); assert.equal(M.durationText(null), '–');
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
