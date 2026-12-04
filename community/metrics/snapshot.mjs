#!/usr/bin/env node
// Leeway public weekly metrics. Reads only public sources and writes:
//   site/metrics/latest.json   every metric with its value, source link, API URL and fetch time
//   site/metrics/history.json  one entry per ISO week (a re-run in the same week replaces that week's entry)
// Rule: real numbers only. When a source has no data or cannot be reached, the value is null and the
// note says why. Nothing is estimated, interpolated or carried over from an older run.
// Usage: node community/metrics/snapshot.mjs [--out-dir site/metrics]   (GITHUB_TOKEN optional: higher API limit)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readBurns, RPC, TOKEN, DEAD, DEPLOY_BLOCK } from '../burns/snapshot.mjs';
import { decodeTransfer, replayBalances, TRANSFER_TOPIC, ZERO, isMain } from '../rewards/lib.mjs';

export const REPO = 'Leeway-mcp/Leeway-mcp';
export const NPM_PKG = 'leeway-mcp';
export const AMO_SLUG = 'leeway-guard';
export const CWS_URL = 'https://chromewebstore.google.com/detail/leeway-guard/mncjmdkjmljpanbjlagocncjbcagilon';
export const EXPLORER = 'https://robinhoodchain.blockscout.com';
const UA = 'leeway-metrics-snapshot (+https://leeway.icu/metrics.html)';
const DAY = 86_400_000;

/* ---------- small helpers ---------- */
/** ISO-8601 week key, e.g. "2026-W49" (weeks start on Monday, UTC). */
export function isoWeek(date) {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const dow = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dow);
  const y = d.getUTCFullYear();
  const week = Math.ceil(((d - Date.UTC(y, 0, 1)) / DAY + 1) / 7);
  return `${y}-W${String(week).padStart(2, '0')}`;
}
const nextLink = (h) => h?.match(/<([^>]+)>;\s*rel="next"/)?.[1] || null;

function makeClient({ fetchImpl, env }) {
  const gh = { accept: 'application/vnd.github+json', 'user-agent': UA, 'x-github-api-version': '2022-11-28' };
  if (env.GITHUB_TOKEN) gh.authorization = `Bearer ${env.GITHUB_TOKEN}`;
  async function get(url, { headers = {}, as = 'json' } = {}) {
    const r = await fetchImpl(url, { headers: { 'user-agent': UA, ...headers }, signal: AbortSignal.timeout(20_000) });
    if (!r.ok) { const e = new Error(`HTTP ${r.status}`); e.status = r.status; try { e.body = await r.text(); } catch { /* ignore */ } throw e; }
    return { body: as === 'text' ? await r.text() : await r.json(), link: r.headers?.get?.('link') || null };
  }
  /** Follows GitHub's Link: rel="next" and concatenates array pages (max 20 pages). */
  async function ghAll(url) {
    const out = []; let next = url;
    for (let i = 0; next && i < 20; i++) { const { body, link } = await get(next, { headers: gh }); out.push(...body); next = nextLink(link); }
    return out;
  }
  return { get, ghAll, ghGet: (url) => get(url, { headers: gh }) };
}

/** Each metric: value (number | string | null), human source link, the exact API URL, fetch time and an optional note. */
const metric = (id, group, label, value, { source, url, api, fetchedAt, note = null, unit = null }) =>
  ({ id, group, label, value: value ?? null, unit, source, url, api, fetchedAt, note });

/** Runs `fn`; if it throws, every id in `ids` is recorded as null with the error, never a guess. */
async function guarded(ids, base, fn) {
  try { return await fn(); } catch (e) {
    const why = `not available: ${e.status ? `source returned HTTP ${e.status}` : e.message}`;
    return ids.map(([id, group, label, unit]) => metric(id, group, label, null, { ...base, fetchedAt: new Date().toISOString(), note: why, unit }));
  }
}

/* ---------- sources ---------- */
async function github(c, now) {
  const base = { source: 'GitHub REST API', url: `https://github.com/${REPO}` };
  const ids = [['github.stars', 'github', 'Stars'], ['github.forks', 'github', 'Forks'], ['github.openIssues', 'github', 'Open issues'],
    ['github.openPulls', 'github', 'Open pull requests'], ['github.contributors', 'github', 'Contributors'], ['github.commits7d', 'github', 'Commits, last 7 days']];
  return guarded(ids, { ...base, api: `https://api.github.com/repos/${REPO}` }, async () => {
    const t = () => new Date().toISOString();
    const repoApi = `https://api.github.com/repos/${REPO}`;
    const { body: repo } = await c.ghGet(repoApi);
    const fetchedRepo = t();
    // open_issues_count mixes issues and pull requests, so count them separately with the search API.
    const issuesApi = `https://api.github.com/search/issues?q=${encodeURIComponent(`repo:${REPO} is:issue is:open`)}&per_page=1`;
    const pullsApi = `https://api.github.com/search/issues?q=${encodeURIComponent(`repo:${REPO} is:pr is:open`)}&per_page=1`;
    const issues = await c.ghGet(issuesApi).then((r) => ({ v: r.body.total_count, at: t() }), (e) => ({ e, at: t() }));
    const pulls = await c.ghGet(pullsApi).then((r) => ({ v: r.body.total_count, at: t() }), (e) => ({ e, at: t() }));
    const contribApi = `https://api.github.com/repos/${REPO}/contributors?per_page=100&anon=1`;
    const contrib = await c.ghAll(contribApi).then((v) => ({ v: v.length, at: t() }), (e) => ({ e, at: t() }));
    const since = new Date(now.getTime() - 7 * DAY).toISOString();
    const commitsApi = `https://api.github.com/repos/${REPO}/commits?since=${since}&per_page=100`;
    const commits = await c.ghAll(commitsApi).then((v) => ({ v: v.length, at: t() }), (e) => ({ e, at: t() }));
    const opt = (r, extra) => ({ fetchedAt: r.at, note: r.e ? `not available: ${r.e.status ? `source returned HTTP ${r.e.status}` : r.e.message}` : extra });
    return [
      metric('github.stars', 'github', 'Stars', repo.stargazers_count, { ...base, api: repoApi, fetchedAt: fetchedRepo }),
      metric('github.forks', 'github', 'Forks', repo.forks_count, { ...base, api: repoApi, fetchedAt: fetchedRepo }),
      metric('github.openIssues', 'github', 'Open issues', issues.v, { ...base, url: `https://github.com/${REPO}/issues`, api: issuesApi, ...opt(issues, 'Issues only; pull requests are counted separately.') }),
      metric('github.openPulls', 'github', 'Open pull requests', pulls.v, { ...base, url: `https://github.com/${REPO}/pulls`, api: pullsApi, ...opt(pulls) }),
      metric('github.contributors', 'github', 'Contributors', contrib.v, { ...base, url: `https://github.com/${REPO}/graphs/contributors`, api: contribApi, ...opt(contrib, 'Accounts with at least one commit on the default branch, including anonymous committers.') }),
      metric('github.commits7d', 'github', 'Commits, last 7 days', commits.v, { ...base, url: `https://github.com/${REPO}/commits`, api: commitsApi, ...opt(commits, `Commits on the default branch since ${since}.`) }),
    ];
  });
}

async function npm(c, now) {
  const regApi = `https://registry.npmjs.org/${NPM_PKG}`;
  const base = { source: 'npm registry', url: `https://www.npmjs.com/package/${NPM_PKG}`, api: regApi };
  const reg = await guarded([['npm.versions', 'npm', 'Published versions'], ['npm.latest', 'npm', 'Latest version'], ['npm.latestDate', 'npm', 'Latest release date']], base, async () => {
    const { body } = await c.get(regApi);
    const at = new Date().toISOString();
    const latest = body['dist-tags']?.latest ?? null;
    return [
      metric('npm.versions', 'npm', 'Published versions', Object.keys(body.versions || {}).length, { ...base, fetchedAt: at }),
      metric('npm.latest', 'npm', 'Latest version', latest, { ...base, fetchedAt: at }),
      metric('npm.latestDate', 'npm', 'Latest release date', latest ? body.time?.[latest] ?? null : null, { ...base, fetchedAt: at }),
    ];
  });
  const dlApi = `https://api.npmjs.org/downloads/point/last-week/${NPM_PKG}`;
  const dlBase = { source: 'npm downloads API', url: `https://www.npmjs.com/package/${NPM_PKG}`, api: dlApi, unit: null };
  let dl;
  try {
    const r = await c.get(dlApi);
    dl = metric('npm.weeklyDownloads', 'npm', 'Downloads, last 7 days', r.body.downloads, { ...dlBase, fetchedAt: new Date().toISOString(), note: `npm counts ${r.body.start} to ${r.body.end}.` });
  } catch (e) {
    // npm answers 404 "package not found" for a few days after a package is first published: record null, never guess.
    const fresh = e.status === 404;
    dl = metric('npm.weeklyDownloads', 'npm', 'Downloads, last 7 days', null, { ...dlBase, fetchedAt: new Date().toISOString(),
      note: fresh ? 'npm has no download data for this package yet (new packages appear in the stats API after a few days).' : `not available: ${e.status ? `source returned HTTP ${e.status}` : e.message}` });
  }
  return [...reg, dl];
}

async function amo(c) {
  const api = `https://addons.mozilla.org/api/v5/addons/addon/${AMO_SLUG}/`;
  const base = { source: 'Firefox Add-ons (AMO) API', url: `https://addons.mozilla.org/en-US/firefox/addon/${AMO_SLUG}/`, api };
  return guarded([['amo.averageDailyUsers', 'extension', 'Firefox average daily users'], ['amo.weeklyDownloads', 'extension', 'Firefox downloads, last 7 days'], ['amo.version', 'extension', 'Firefox version']], base, async () => {
    const { body } = await c.get(api);
    const at = new Date().toISOString();
    return [
      metric('amo.averageDailyUsers', 'extension', 'Firefox average daily users', body.average_daily_users, { ...base, fetchedAt: at, note: 'Mozilla\'s own count of daily active installs, averaged; it lags by a few days.' }),
      metric('amo.weeklyDownloads', 'extension', 'Firefox downloads, last 7 days', body.weekly_downloads, { ...base, fetchedAt: at }),
      metric('amo.version', 'extension', 'Firefox version', body.current_version?.version ?? null, { ...base, fetchedAt: at }),
    ];
  });
}

/** Chrome Web Store has no public API: read the listing page. Users are shown by Google only above a threshold. */
export function parseCws(html) {
  const txt = (re) => html.match(re)?.[1]?.trim() || null;
  const version = txt(/>Version<\/div>\s*<div[^>]*>\s*([0-9][0-9.]*)\s*</);
  const updated = txt(/>Updated<\/div>\s*<div[^>]*>\s*([^<]{4,40}?)\s*</);
  const usersRaw = txt(/>\s*([0-9][0-9,]*)\+?\s+users?\s*</);
  return { version, updated, users: usersRaw ? Number(usersRaw.replace(/,/g, '')) : null };
}
async function cws(c) {
  const base = { source: 'Chrome Web Store listing (no public API)', url: CWS_URL, api: CWS_URL };
  return guarded([['cws.version', 'extension', 'Chrome version'], ['cws.users', 'extension', 'Chrome users']], base, async () => {
    const { body } = await c.get(CWS_URL, { as: 'text', headers: { 'accept-language': 'en-US,en;q=0.8' } });
    const at = new Date().toISOString();
    const p = parseCws(body);
    return [
      metric('cws.version', 'extension', 'Chrome version', p.version, { ...base, fetchedAt: at, note: p.version ? (p.updated ? `Listing says updated ${p.updated}.` : null) : 'The listing page did not show a version this run.' }),
      metric('cws.users', 'extension', 'Chrome users', p.users, { ...base, fetchedAt: at, note: p.users === null ? 'Google does not show a user count on the listing yet (it appears only above a small threshold) and has no public API.' : 'As shown on the public listing.' }),
    ];
  });
}

async function rpcCall(method, params, rpcUrl, fetchImpl) {
  for (let i = 0; i < 5; i++) {
    const r = await fetchImpl(rpcUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
    if (r.status === 429) { await new Promise((ok) => setTimeout(ok, 800 * (i + 1))); continue; }
    const j = await r.json();
    if (j.error) { const e = new Error(`${method}: ${j.error.message}`); e.rpc = true; throw e; }
    return j.result;
  }
  throw new Error(`${method}: rate limited`);
}
/** Every $LEEWAY Transfer log since deploy; splits the range in half when the RPC refuses a big window. */
async function allTransfers(from, to, rpcUrl, fetchImpl, depth = 0) {
  try {
    return await rpcCall('eth_getLogs', [{ address: TOKEN, fromBlock: '0x' + from.toString(16), toBlock: '0x' + to.toString(16), topics: [TRANSFER_TOPIC] }], rpcUrl, fetchImpl);
  } catch (e) {
    if (!e.rpc || depth > 16 || to <= from) throw e;
    const mid = Math.floor((from + to) / 2);
    return [...await allTransfers(from, mid, rpcUrl, fetchImpl, depth + 1), ...await allTransfers(mid + 1, to, rpcUrl, fetchImpl, depth + 1)];
  }
}
export const HOLDER_METHOD = 'Replays every Transfer event of the token since its deploy block and counts addresses whose balance is above zero. The zero address and the 0x…dEaD burn address are not counted. Contracts that hold tokens (for example the launch pool) are counted like any address.';

async function token(fetchImpl, rpcUrl) {
  const url = `${EXPLORER}/token/${TOKEN}`;
  const base = { source: 'Robinhood Chain public RPC', url, api: rpcUrl };
  const burns = await guarded([['token.burned', 'token', '$LEEWAY burned', 'LEEWAY'], ['token.burnedPct', 'token', 'Share of supply burned', '%'], ['token.burnCount', 'token', 'Burn transactions']], base, async () => {
    const b = await readBurns({ rpcUrl, fetchImpl });
    const at = b.updatedAt;
    const burnedWhole = Number(BigInt(b.burned) / 10n ** 18n);
    const pct = Number((BigInt(b.burned) * 10n ** 10n) / BigInt(b.totalSupply)) / 1e8; // percent, 8 decimals
    const note = `Transfers to the 0x…dEaD burn address up to block ${b.headBlock}, read the same way as site/token/burns.json.`;
    return [
      metric('token.burned', 'token', '$LEEWAY burned', burnedWhole, { ...base, url: `${EXPLORER}/address/${DEAD}?tab=token_transfers`, fetchedAt: at, note, unit: 'LEEWAY' }),
      metric('token.burnedPct', 'token', 'Share of supply burned', pct, { ...base, fetchedAt: at, note: `${note} Total supply ${(BigInt(b.totalSupply) / 10n ** 18n).toString()} LEEWAY.`, unit: '%' }),
      metric('token.burnCount', 'token', 'Burn transactions', b.count, { ...base, url: `${EXPLORER}/address/${DEAD}?tab=token_transfers`, fetchedAt: at, note }),
    ];
  });
  const holders = await guarded([['token.holders', 'token', '$LEEWAY holders']], base, async () => {
    const head = parseInt(await rpcCall('eth_blockNumber', [], rpcUrl, fetchImpl), 16);
    const logs = (await allTransfers(DEPLOY_BLOCK, head, rpcUrl, fetchImpl)).map(decodeTransfer);
    const bal = replayBalances(logs);
    const dead = DEAD.toLowerCase();
    let n = 0; for (const [a, v] of bal) if (a !== ZERO && a !== dead && v > 0n) n++;
    return [metric('token.holders', 'token', '$LEEWAY holders', n, { ...base, url: `${url}?tab=holders`, fetchedAt: new Date().toISOString(), note: `${HOLDER_METHOD} ${logs.length} transfers replayed up to block ${head}.` })];
  });
  return [...burns, ...holders];
}

const analytics = (now) => [metric('site.visitors', 'site', 'Site visitors', null, { source: 'None yet', url: 'https://leeway.icu/privacy.html', api: null, fetchedAt: now.toISOString(), note: 'private analytics pending: the site has no tracking scripts; its traffic report (built from server logs with shortened IPs, see the privacy policy) is private and not published yet, so no number is shown.' })];

/* ---------- snapshot + history ---------- */
export async function snapshot({ fetchImpl = globalThis.fetch, env = process.env, now = new Date(), rpcUrl = RPC } = {}) {
  const c = makeClient({ fetchImpl, env });
  const groups = await Promise.all([github(c, now), npm(c, now), amo(c), cws(c), token(fetchImpl, rpcUrl)]);
  const metrics = [...groups.flat(), ...analytics(now)];
  return {
    schema: 1,
    generatedAt: now.toISOString(),
    week: isoWeek(now),
    rule: 'Only real numbers from public sources. A null value means the source had no data or could not be read; it is never estimated.',
    metrics,
  };
}

/** One history entry per ISO week: a later run in the same week replaces it. Oldest first. */
export function mergeHistory(history, latest) {
  const entries = Array.isArray(history?.entries) ? history.entries.filter((e) => e.week !== latest.week) : [];
  const values = Object.fromEntries(latest.metrics.filter((m) => typeof m.value === 'number').map((m) => [m.id, m.value]));
  entries.push({ week: latest.week, at: latest.generatedAt, values });
  entries.sort((a, b) => (a.week < b.week ? -1 : a.week > b.week ? 1 : 0));
  return { schema: 1, granularity: 'iso-week', note: 'Numeric metrics only, one entry per ISO week (the last run of the week wins). Missing ids mean the value was not available that week.', entries };
}

export function writeSnapshot(latest, dir) {
  fs.mkdirSync(dir, { recursive: true });
  const histFile = path.join(dir, 'history.json');
  let hist = null;
  try { hist = JSON.parse(fs.readFileSync(histFile, 'utf8')); } catch { /* first run */ }
  const merged = mergeHistory(hist, latest);
  fs.writeFileSync(path.join(dir, 'latest.json'), JSON.stringify(latest, null, 2) + '\n');
  fs.writeFileSync(histFile, JSON.stringify(merged, null, 2) + '\n');
  return merged;
}

if (isMain(import.meta.url)) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const i = process.argv.indexOf('--out-dir');
  const dir = i > 0 ? path.resolve(process.argv[i + 1]) : path.join(root, 'site/metrics');
  const latest = await snapshot();
  const hist = writeSnapshot(latest, dir);
  for (const m of latest.metrics) console.log(`${m.value === null ? '–' : '✓'} ${m.id.padEnd(22)} ${m.value === null ? 'null' : m.value}${m.value === null && m.note ? `  · ${m.note}` : ''}`);
  console.log(`\n${latest.week}: ${latest.metrics.filter((m) => m.value !== null).length}/${latest.metrics.length} metrics available · history ${hist.entries.length} week(s) → ${path.relative(root, dir)}`);
}
