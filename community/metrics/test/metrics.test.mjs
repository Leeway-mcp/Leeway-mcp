// Weekly metrics snapshot test: every source mocked (no network). Checks real values pass through with
// their source + fetch time, missing data becomes null with a note (never a guess), and history keeps one entry per week.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { snapshot, mergeHistory, writeSnapshot, isoWeek, parseCws, REPO, NPM_PKG, AMO_SLUG, CWS_URL } from '../snapshot.mjs';
import { TOKEN, DEAD } from '../../burns/snapshot.mjs';

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const E18 = 10n ** 18n;
const pad = (h) => '0x' + h.replace(/^0x/, '').toLowerCase().padStart(64, '0');
const addr = (n) => '0x' + n.toString(16).padStart(40, '0');
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const log = (block, i, from, to, amount) => ({ blockNumber: '0x' + block.toString(16), logIndex: '0x' + i.toString(16), transactionHash: '0x' + String(block * 10 + i).padStart(64, '0'), data: pad((amount * E18).toString(16)), topics: [TRANSFER, pad(from), pad(to)], address: TOKEN });
const ZERO = addr(0);
// mint 1000 to A, A -> B 300, B -> dEaD 100, A -> C 700 (A empties): holders B (200) and C (700); dEaD and zero not counted
const A = addr(0xa1), B = addr(0xb2), C = addr(0xc3);
const LOGS = [log(129188990, 0, ZERO, A, 1000n), log(129188991, 0, A, B, 300n), log(129188992, 0, B, DEAD, 100n), log(129188993, 0, A, C, 700n)];

function makeFetch(opts = {}) {
  const calls = [];
  const json = (body, { status = 200, link = null } = {}) => ({ ok: status < 400, status, headers: { get: (k) => (k.toLowerCase() === 'link' ? link : null) }, json: async () => body, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) });
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, init });
    if (opts.offline) throw new Error('getaddrinfo ENOTFOUND');
    if (init.method === 'POST') {
      const { method, params } = JSON.parse(init.body);
      if (opts.rpcDown) return json({ error: { message: 'down' } });
      if (method === 'eth_blockNumber') return json({ result: '0x7b3d000' });
      if (method === 'eth_getLogs') {
        const f = params[0];
        const want = f.topics[2] ? LOGS.filter((l) => l.topics[2] === f.topics[2].toLowerCase()) : LOGS;
        if (opts.splitLogs && !f.topics[2] && parseInt(f.toBlock, 16) - parseInt(f.fromBlock, 16) > 10_000) return json({ error: { message: 'query exceeds max results' } });
        return json({ result: want.filter((l) => parseInt(l.blockNumber, 16) >= parseInt(f.fromBlock, 16) && parseInt(l.blockNumber, 16) <= parseInt(f.toBlock, 16)) });
      }
      if (method === 'eth_getBlockByNumber') return json({ result: { timestamp: '0x6930a000' } });
      if (method === 'eth_call') return json({ result: pad((1_000_000_000n * E18).toString(16)) });
      return json({ error: { message: 'unexpected ' + method } });
    }
    const u = new URL(url);
    if (u.host === 'api.github.com') {
      if (u.pathname === `/repos/${REPO}`) return json({ stargazers_count: 42, forks_count: 5, open_issues_count: 9 });
      if (u.pathname === '/search/issues') return json({ total_count: /is:pr/.test(u.searchParams.get('q')) ? 4 : 5 });
      if (u.pathname === `/repos/${REPO}/contributors`) return u.searchParams.get('page') === '2' ? json([{ login: 'c' }]) : json([{ login: 'a' }, { login: 'b' }], { link: `<https://api.github.com/repos/${REPO}/contributors?per_page=100&anon=1&page=2>; rel="next", <x>; rel="last"` });
      if (u.pathname === `/repos/${REPO}/commits`) return opts.commitsFail ? json({ message: 'rate limit' }, { status: 403 }) : json(Array.from({ length: 12 }, (_, i) => ({ sha: String(i) })));
    }
    if (url === `https://registry.npmjs.org/${NPM_PKG}`) return json({ 'dist-tags': { latest: '0.7.2' }, versions: { '0.7.0': {}, '0.7.1': {}, '0.7.2': {} }, time: { '0.7.2': '2026-12-03T22:02:30.638Z' } });
    if (url === `https://api.npmjs.org/downloads/point/last-week/${NPM_PKG}`) return opts.npmNew ? json({ error: `package ${NPM_PKG} not found` }, { status: 404 }) : json({ downloads: 321, start: '2026-11-27', end: '2026-12-03', package: NPM_PKG });
    if (url === `https://addons.mozilla.org/api/v5/addons/addon/${AMO_SLUG}/`) return json({ average_daily_users: 7, weekly_downloads: 11, current_version: { version: '0.1.3' } });
    if (url === CWS_URL) return json(opts.cwsHtml ?? '<li><div class="QDHp8e">Version</div><div class="nBZElf">0.1.3</div></li><li><div class="QDHp8e">Updated</div><div>December 1, 2026</div></li>');
    return json({ message: 'not mocked ' + url }, { status: 404 });
  };
  return { fetchImpl, calls };
}

const now = new Date('2026-12-04T06:17:00Z');
const by = (s) => Object.fromEntries(s.metrics.map((m) => [m.id, m]));

/* ---------- happy path ---------- */
{
  const { fetchImpl, calls } = makeFetch();
  const s = await snapshot({ fetchImpl, env: { GITHUB_TOKEN: 'tkn' }, now });
  const m = by(s);
  check('week key is the ISO week of the run', s.week === '2026-W49' && isoWeek(new Date('2027-01-01T00:00:00Z')) === '2026-W53' && isoWeek(new Date('2026-12-28T00:00:00Z')) === '2026-W53', s.week);
  check('github: stars, forks, issues (search, not open_issues_count), PRs, paginated contributors, commits 7d',
    m['github.stars'].value === 42 && m['github.forks'].value === 5 && m['github.openIssues'].value === 5 && m['github.openPulls'].value === 4 && m['github.contributors'].value === 3 && m['github.commits7d'].value === 12,
    JSON.stringify(s.metrics.filter((x) => x.group === 'github').map((x) => [x.id, x.value])));
  const commitsCall = calls.find((c) => /\/commits\?/.test(c.url));
  check('commits window starts exactly 7 days before the run', commitsCall && new URL(commitsCall.url).searchParams.get('since') === '2026-11-27T06:17:00.000Z', commitsCall?.url);
  check('GITHUB_TOKEN is sent to api.github.com only', calls.filter((c) => c.url.startsWith('https://api.github.com')).every((c) => c.init.headers.authorization === 'Bearer tkn')
    && calls.filter((c) => !c.url.startsWith('https://api.github.com')).every((c) => !c.init.headers?.authorization));
  check('npm: versions, latest, latest date, weekly downloads', m['npm.versions'].value === 3 && m['npm.latest'].value === '0.7.2' && m['npm.latestDate'].value === '2026-12-03T22:02:30.638Z' && m['npm.weeklyDownloads'].value === 321);
  check('AMO: average daily users, weekly downloads, version', m['amo.averageDailyUsers'].value === 7 && m['amo.weeklyDownloads'].value === 11 && m['amo.version'].value === '0.1.3');
  check('Chrome Web Store: version from the listing, users null with a note when the listing shows none', m['cws.version'].value === '0.1.3' && m['cws.users'].value === null && /does not show/.test(m['cws.users'].note));
  check('burns: whole tokens, % of supply, count (reuses burns/snapshot readBurns)', m['token.burned'].value === 100 && m['token.burnedPct'].value === 0.00001 && m['token.burnCount'].value === 1, JSON.stringify([m['token.burned'].value, m['token.burnedPct'].value]));
  check('holders: Transfer replay counts non-zero balances, skips zero + dEaD + emptied wallets', m['token.holders'].value === 2 && /Replays every Transfer/.test(m['token.holders'].note), String(m['token.holders'].value));
  check('site analytics: null + "private analytics pending"', m['site.visitors'].value === null && /private analytics pending/.test(m['site.visitors'].note));
  check('every metric has a source name, an https source link and an ISO fetch time', s.metrics.every((x) => x.source && /^https:\/\//.test(x.url) && !Number.isNaN(Date.parse(x.fetchedAt))),
    JSON.stringify(s.metrics.filter((x) => !(x.source && /^https:\/\//.test(x.url) && Date.parse(x.fetchedAt))).map((x) => x.id)));
  check('every null value carries a note saying why', s.metrics.filter((x) => x.value === null).every((x) => typeof x.note === 'string' && x.note.length > 10));
}

/* ---------- missing data: null with a note, never a guess ---------- */
{
  const { fetchImpl } = makeFetch({ npmNew: true, commitsFail: true });
  const m = by(await snapshot({ fetchImpl, env: {}, now }));
  check('npm 404 for a new package: weekly downloads null with an explanatory note', m['npm.weeklyDownloads'].value === null && /no download data/.test(m['npm.weeklyDownloads'].note));
  check('one failing GitHub endpoint nulls only that metric (commits), others still real', m['github.commits7d'].value === null && /HTTP 403/.test(m['github.commits7d'].note) && m['github.stars'].value === 42);
}
{
  const { fetchImpl } = makeFetch({ offline: true });
  const s = await snapshot({ fetchImpl, env: {}, now });
  check('fully offline: every metric is null with a note, nothing invented', s.metrics.every((x) => x.value === null && x.note), JSON.stringify(s.metrics.filter((x) => x.value !== null).map((x) => x.id)));
}
{
  const { fetchImpl } = makeFetch({ rpcDown: true });
  const m = by(await snapshot({ fetchImpl, env: {}, now }));
  check('RPC down: token metrics null, off-chain metrics unaffected', ['token.burned', 'token.burnedPct', 'token.burnCount', 'token.holders'].every((k) => m[k].value === null && /not available/.test(m[k].note)) && m['amo.version'].value === '0.1.3');
}
{
  const { fetchImpl } = makeFetch({ splitLogs: true });
  const m = by(await snapshot({ fetchImpl, env: {}, now }));
  check('holders: a refused log window is split in halves and still gives the exact count', m['token.holders'].value === 2, String(m['token.holders'].value));
}

/* ---------- Chrome listing parser ---------- */
{
  const p = parseCws('<div>Version</div><div class="x">1.2.3</div><div>Updated</div><div>June 2, 2027</div><div class="F9iKBc">1,234 users</div>');
  check('CWS parser: version, updated date, users when shown', p.version === '1.2.3' && p.updated === 'June 2, 2027' && p.users === 1234, JSON.stringify(p));
  const q = parseCws('<html>nothing here</html>');
  check('CWS parser: unknown page gives nulls', q.version === null && q.users === null && q.updated === null);
}

/* ---------- history ---------- */
{
  const { fetchImpl } = makeFetch();
  const a = await snapshot({ fetchImpl, env: {}, now: new Date('2026-11-27T06:00:00Z') });
  const b = await snapshot({ fetchImpl, env: {}, now });
  const b2 = await snapshot({ fetchImpl, env: {}, now: new Date('2026-12-05T06:00:00Z') });
  let h = mergeHistory(null, a);
  h = mergeHistory(h, b);
  h = mergeHistory(h, b2);
  check('history: one entry per ISO week, same-week rerun replaces, oldest first', h.entries.length === 2 && h.entries[0].week === '2026-W48' && h.entries[1].week === '2026-W49' && h.entries[1].at === '2026-12-05T06:00:00.000Z', JSON.stringify(h.entries.map((e) => [e.week, e.at])));
  check('history: numeric values only, nulls and strings left out', h.entries[1].values['github.stars'] === 42 && !('npm.latest' in h.entries[1].values) && !('site.visitors' in h.entries[1].values) && !('cws.users' in h.entries[1].values));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-metrics-'));
  writeSnapshot(a, dir); writeSnapshot(b, dir);
  const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'history.json'), 'utf8'));
  const latest = JSON.parse(fs.readFileSync(path.join(dir, 'latest.json'), 'utf8'));
  check('writeSnapshot: latest.json is the newest run, history.json appends across runs', latest.week === '2026-W49' && onDisk.entries.length === 2 && onDisk.granularity === 'iso-week');
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log(failed ? `\n${failed} check(s) failed` : '\nall metrics checks passed');
process.exitCode = failed ? 1 : 0;
