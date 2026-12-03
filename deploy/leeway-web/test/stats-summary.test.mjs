import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { summarize, readLogs, toPageView, format } from '../stats-summary.mjs';

const fixture = fileURLToPath(new URL('./fixture-access.log', import.meta.url));
const today = new Date('2026-12-03T12:00:00Z');

test('daily unique visitors and page views', () => {
  const s = summarize(readLogs([fixture]), { today, days: 30 });
  assert.equal(s.from, '2026-11-04');
  assert.deepEqual(s.daily, [
    { day: '2026-12-01', visitors: 2, views: 3 },
    { day: '2026-12-02', visitors: 2, views: 2 },
  ]);
  assert.equal(s.views, 5);
  assert.equal(s.visitorDays, 4);
});

test('top pages fold index.html and drop query strings; top referrers are external hosts', () => {
  const s = summarize(readLogs([fixture]), { today, days: 30 });
  assert.deepEqual(s.topPages, [
    { page: '/', views: 2 },
    { page: '/docs.html', views: 2 },
    { page: '/rewards.html', views: 1 },
  ]);
  assert.deepEqual(s.topReferrers, [{ host: 'x.com', views: 2 }, { host: 't.me', views: 1 }]);
});

test('--days window and filters', () => {
  assert.equal(summarize(readLogs([fixture]), { today, days: 2 }).views, 2);
  assert.equal(summarize(readLogs([fixture]), { today: new Date('2026-11-01T23:00:00Z'), days: 1 }).views, 1);
  const bot = JSON.stringify({ ts: 1796119200, request: { method: 'GET', uri: '/', client_ip: '1.2.3.0', headers: { 'User-Agent': ['curl/8.5'] } }, status: 200 });
  assert.equal(toPageView(bot), null);
  assert.equal(toPageView('{"broken"'), null);
});

test('text output renders', () => {
  const out = format(summarize(readLogs([fixture]), { today }));
  assert.match(out, /2026-12-01\s+2\s+3/);
  assert.match(out, /x\.com/);
});
