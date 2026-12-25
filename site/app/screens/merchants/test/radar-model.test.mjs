// x402 Radar model (radar-model.js): sorts that never rank by default, filters, cost text, time words, the sparkline
// and the step chart, the verdict pick, the probe strip, and the sample week the dev page and demo serve.
// Run: node site/app/screens/merchants/test/radar-model.test.mjs
import * as R from '../radar-model.js';
import { RADAR_SAMPLES } from './radar-samples.js';
import { radarDemo } from './radar-demo.js';

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${String(extra).slice(0, 400)}` : ''}`); if (cond) passed++; else failed++; };

const row = (host, o = {}) => ({ host, status: 'valid', payable: true, changes7d: 0, medianMs: 100, uptime7d: 1, lastCheckedAt: '2026-12-24T10:00:00Z', cost: { min: 0.01, max: 0.01, unit: 'usd' }, ...o });
const rows = [
  row('zeta.example', { cost: { min: 0.5, max: 0.5, unit: 'usd' }, changes7d: 3, medianMs: 40 }),
  row('alpha.example', { cost: null, status: 'failing', payable: false, medianMs: null, uptime7d: 0.2, lastCheckedAt: '2026-12-24T11:00:00Z' }),
  row('mid.example', { cost: { min: 0.001, max: 0.002, unit: 'usd' }, changes7d: 1, status: 'partial' }),
  row('beta.example', { cost: { atomic: '123', unit: 'atomic' }, payable: false, uptime7d: null, lastCheckedAt: null }),
];
const hosts = (r) => r.map((x) => x.host).join(',');

/* sorts */
check('default sort is A to Z', hosts(R.sortRows(rows)) === 'alpha.example,beta.example,mid.example,zeta.example');
check('unknown sort id falls back to A to Z', hosts(R.sortRows(rows, 'best')) === hosts(R.sortRows(rows, 'az')));
check('cost sort: USD low first, no USD cost last', hosts(R.sortRows(rows, 'cost')) === 'mid.example,zeta.example,alpha.example,beta.example', hosts(R.sortRows(rows, 'cost')));
check('changes sort: most first, ties A to Z', hosts(R.sortRows(rows, 'changes')) === 'zeta.example,mid.example,alpha.example,beta.example');
check('speed sort: no latency last', R.sortRows(rows, 'speed').pop().host === 'alpha.example');
check('uptime sort: highest first, unknown last', hosts(R.sortRows(rows, 'uptime')) === 'mid.example,zeta.example,alpha.example,beta.example');
check('checked sort: newest first, never-checked last', R.sortRows(rows, 'checked')[0].host === 'alpha.example' && R.sortRows(rows, 'checked').pop().host === 'beta.example');
check('sortRows does not mutate its input', rows[0].host === 'zeta.example');
check('sort notes say "not ranked" / "not a rating"', R.sortNote('az') === 'A to Z, not ranked' && R.SORTS.filter((s) => s.id !== 'az').every((s) => /not a rating$/.test(R.sortNote(s.id))));
const words = JSON.stringify([R.SORTS, R.KIND_WORDS, R.STATUS_WORDS, R.SORTS.map((s) => R.sortNote(s.id))]);
check('no endorsement words in labels', !/\b(best|top|recommended|trusted|partner|safe|verified)\b/i.test(words), words.match(/\b(best|top|recommended|trusted|partner|safe|verified)\b/i));

/* filters */
check('filter by host text', hosts(R.filterRows(rows, { q: ' MID ' })) === 'mid.example');
check('filter valid now', hosts(R.filterRows(rows, { valid: true })) === 'zeta.example,beta.example');
check('filter payable', hosts(R.filterRows(rows, { payable: true })) === 'zeta.example,mid.example');
check('filter changed', hosts(R.filterRows(rows, { changed: true })) === 'zeta.example,mid.example');
check('filter watching', hosts(R.filterRows(rows, { watching: new Set(['beta.example']) })) === 'beta.example');

/* text */
check('fmtUsd', [R.fmtUsd(0), R.fmtUsd(0.001), R.fmtUsd(0.0015), R.fmtUsd(0.1), R.fmtUsd(0.125), R.fmtUsd(2.5), R.fmtUsd(NaN)].join('|') === '$0|$0.001|$0.0015|$0.10|$0.125|$2.50|', [R.fmtUsd(0), R.fmtUsd(0.001), R.fmtUsd(0.0015), R.fmtUsd(0.1), R.fmtUsd(0.125), R.fmtUsd(2.5)].join('|'));
check('costText: one cost, a range, atomic, none', R.costText({ min: 0.1, max: 0.1, unit: 'usd' }) === '$0.10' && R.costText({ min: 0.001, max: 0.5, unit: 'usd' }) === '$0.001–$0.50' && R.costText({ unit: 'atomic', atomic: '12345678901234' }) === 'No USD price' && R.costText(null) === '—');
check('optionCost', R.optionCost({ usd: 0.1, symbol: 'USDG' }) === '$0.10 USDG' && R.optionCost({ usd: null, amountAtomic: '77' }) === '77 base units, no USD value' && R.optionCost({ usd: null, amountAtomic: '40000', symbol: 'XYZ' }) === '40,000 base units of XYZ, no USD value' && R.optionCost({}) === 'no amount');
const now = Date.parse('2026-12-24T12:00:00Z');
check('ago', [R.ago('2026-12-24T11:59:30Z', now), R.ago('2026-12-24T11:57:00Z', now), R.ago('2026-12-24T09:00:00Z', now), R.ago('2026-12-23T12:00:00Z', now), R.ago('2026-12-20T12:00:00Z', now), R.ago(null, now), R.ago('2026-12-25T00:00:00Z', now)].join('|') === 'just now|3 min ago|3 h ago|1 day ago|4 days ago|never|just now');
check('hhmm and dayTime are UTC', R.hhmm('2026-12-24T09:05:00Z') === '09:05 UTC' && R.dayTime('2026-12-24T09:05:00Z') === '2026-12-24 09:05 UTC' && R.hhmm('x') === '');
check('pct', R.pct(0.987) === '99%' && R.pct(null) === '—');
check('whyText: known codes in words, others kept, capped', R.whyText('timeout') === 'timed out' && R.whyText('body over the 64 KB cap (not read)') === 'body over the 64 KB cap (not read)' && R.whyText('x'.repeat(500)).length === 160 && R.whyText(null) === '' && R.whyText('__proto__') === '__proto__');

/* sparkline */
const sp = R.sparkPath([null, 1, 1, 2, null, 2, 1], 84, 26);
check('sparkline: gap where no value (two M moves)', (sp.line.match(/M/g) || []).length === 2, sp.line);
check('sparkline: a dot at each change', sp.dots.length === 2, JSON.stringify(sp.dots));
check('sparkline: stays inside the box', [...sp.line.matchAll(/[ML]([\d.]+) ([\d.]+)/g)].every(([, x, y]) => x >= 0 && x <= 84 && y >= 0 && y <= 26));
check('sparkline: flat values sit mid-height', R.sparkPath([0.1, 0.1, 0.1], 84, 26).line.split(/[ML]/).filter(Boolean).every((p) => p.endsWith(' 13')));
check('sparkline: nothing to draw', R.sparkPath([null, null]).line === '' && R.sparkPath([]).last === null);

/* step chart */
const st = R.stepPath([[100, 0.1, '100000'], [200, 0.1, '100000'], [300, 0.5, '500000'], [400, null, null]], 0, 500, 320, 90);
check('step chart: one change, from and to', st.changes.length === 1 && st.changes[0].from === 0.1 && st.changes[0].to === 0.5 && st.unit === 'usd', JSON.stringify(st));
check('step chart: horizontal then vertical steps only', /^M[\d.]+ [\d.]+(H[\d.]+(V[\d.]+)?)+$/.test(st.line), st.line);
check('step chart: atomic when no USD value', R.stepPath([[1, null, '7'], [2, null, '9']], 0, 3).unit === 'atomic');
check('step chart: nothing', R.stepPath([], 0, 1).line === '');

/* verdict pick */
const opt = (o = {}) => ({ usd: 0.1, symbol: 'USDC', payable: true, ...o });
const detail = { endpoints: [
  { path: '/a', last: { k: 'v' }, validNow: false, terms: null },
  { path: '/b', last: { k: 'v' }, validNow: true, terms: { settle: -1, options: [opt({ payable: false })], noOption: 'Only Solana here.' } },
  { path: '/c', last: { k: 'v' }, validNow: true, terms: { settle: 1, options: [opt({ payable: false }), opt({ usd: 0.25 })] } },
] };
check('verdict picks the first endpoint Leeway pays, its settle option', R.pickForVerdict(detail)?.endpoint.path === '/c' && R.pickForVerdict(detail)?.option.usd === 0.25);
check('verdict: none, with the live reason', R.pickForVerdict({ endpoints: detail.endpoints.slice(0, 2) }) === null && R.noPickReason({ endpoints: detail.endpoints.slice(0, 2) }) === 'Only Solana here.');
check('verdict: none checked yet / none valid', /not checked/.test(R.noPickReason({ endpoints: [{ last: null }] })) && /No endpoint answered with a valid 402/.test(R.noPickReason({ endpoints: [{ last: { k: 'd' }, validNow: false }] })));

/* strip */
const cells = R.historyCells([[1, 'v', 402, 30], [2, 'd', 0, -1], [3, 'o', 503, 10], [4, 'o', 200, 10], [5, 'b', 0, -1], [6, '?', 0, 0]]);
check('probe strip tones', cells.map((c) => c.tone).join(',') === 'ok,no,no,hold,mute,mute' && cells[1].ms === null && cells[1].http === null && cells[5].kind === 'unknown', JSON.stringify(cells));
check('routes', R.slugOf('api.x.example') === 'api_x_example' && R.checkRoute('https://a.example/p?q=1') === 'check?url=https%3A%2F%2Fa.example%2Fp%3Fq%3D1');

/* the sample week (generated by the real radar.mjs against mock merchants) */
const S = RADAR_SAMPLES;
check('samples: every host is a made-up .example, every URL https', S.summary.merchants.every((m) => m.host.endsWith('.example')) && !/http:\/\/|127\.0\.0\.1|localhost/.test(JSON.stringify(S)));
check('samples: no Telegram id or token in the samples', !/\b\d{6,}:[A-Za-z0-9_-]{20,}|"sub"|chat_id/.test(JSON.stringify(S)));
check('samples: summary rows carry 28 spark buckets and ribbon cells', S.summary.merchants.every((m) => m.spark.length === 28 && m.ribbon.length === 28));
check('samples: a merchant detail per row', S.summary.merchants.every((m) => S.merchants[m.host]?.endpoints?.length === m.endpoints));
check('samples: latency was measured', S.summary.merchants.some((m) => m.medianMs > 0));
check('samples: failing merchants are shown as failing', S.summary.merchants.some((m) => m.status === 'failing') && S.summary.merchants.some((m) => m.status === 'partial'));
check('samples: changes recorded', S.events.events.some((e) => e.type === 'terms') && S.summary.merchants.some((m) => m.changes7d > 0));

/* demo API */
const D = radarDemo();
const s1 = await D.api('radar/summary');
check('demo: shifted so the last refresh is minutes ago', Date.now() - Date.parse(s1.cycle.finishedAt) < 10 * 60e3 && Date.now() - Date.parse(s1.cycle.finishedAt) > 0);
const w = await D.api('radar/watches', { method: 'POST', body: { host: 'weather-api.example' } });
check('demo: watch adds', w.hosts.some((x) => x.host === 'weather-api.example') && (await D.api('radar/summary')).watching.includes('weather-api.example'));
await D.api('radar/watches/weather-api.example', { method: 'DELETE' });
check('demo: unwatch removes', !(await D.api('radar/summary')).watching.includes('weather-api.example'));
let e1 = null; try { await D.api('radar/watches', { method: 'POST', body: { host: 'nope.example' } }); } catch (e) { e1 = e; }
check('demo: unknown host is refused', e1?.code === 'not_found');
let e2 = null; try { await radarDemo({ mode: 'off' }).api('radar/summary'); } catch (e) { e2 = e; }
check('demo: kill switch answer', e2?.code === 'radar_off' && e2?.status === 503);
const a = await D.api('radar/alerts', { method: 'POST', body: { on: false } });
check('demo: alerts pause', a.alerts.account === false);

check('F9: radar rows hide temporary hosts when asked, except one you watch', (() => { const rows = [{ host: 'a.example' }, { host: 'b.ngrok-free.app' }]; return R.filterRows(rows, { hideTemporary: true }).length === 1 && R.filterRows(rows, {}).length === 2 && R.filterRows(rows, { hideTemporary: true, watching: new Set(['b.ngrok-free.app']) }).map((m) => m.host).join() === 'b.ngrok-free.app'; })());
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
