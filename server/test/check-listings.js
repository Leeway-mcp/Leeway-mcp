// Tests for scripts/check-listings.mjs (TASKS 1.3), offline: every parser against fixtures in
// test/fixtures/check-listings/, every check against a fake fetch (live, 404, denied, rate limit, timeout, no network),
// the CLI end to end with the network replaced by a failing fetch (it must say "skipped" and exit 0), and the release
// workflow step that runs it (non-blocking, read-only, no secret). Any real network call fails the test: the global
// fetch of this process throws, and the CLI child gets a preload that makes every fetch fail like a DNS error.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

globalThis.fetch = async (url) => { throw new Error(`test made a real network call: ${url}`); };

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const fx = (f) => fs.readFileSync(path.join(here, 'fixtures', 'check-listings', f), 'utf8');
const script = path.join(root, 'server', 'scripts', 'check-listings.mjs');
const m = await import('../scripts/check-listings.mjs');

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (cond) passed++; else failed++; };
const json = (v) => JSON.stringify(v);

/* ---------------- parsers ---------------- */
{
  const r = m.parseRegistry(fx('registry-listed.json'));
  check('registry: versions of exactly io.github.Leeway-mcp/leeway-mcp, sorted, latest from isLatest', json(r?.versions) === '["1.3.0","1.4.0"]' && r.latest === '1.4.0' && r.npmVersions['1.4.0'] === '1.4.0' && r.status['1.3.0'] === 'active', json(r));
  const e = m.parseRegistry(fx('registry-empty.json'));
  check('registry: an empty list is "not listed", not an error', e && e.versions.length === 0 && e.latest === null);
  const o = m.parseRegistry(fx('registry-other-leeway.json'));
  check('registry: another server called Leeway (search is a substring match) does not count', o && o.versions.length === 0 && o.more === true);
  check('registry: a non-list answer or broken JSON is null', m.parseRegistry('{"error":"x"}') === null && m.parseRegistry('<html>') === null && m.parseRegistry('') === null);
  const noLatest = m.parseRegistry(json({ servers: [{ server: { name: m.SERVER_NAME, version: '1.0.3' } }, { server: { name: m.SERVER_NAME, version: '1.0.10' } }] }));
  check('registry: without isLatest the highest version is latest (numeric, 1.0.10 > 1.0.3)', noLatest?.latest === '1.0.10', json(noLatest));
  check('registry: entries with a missing or non-string version or server are skipped', json(m.parseRegistry(json({ servers: [null, {}, { server: { name: m.SERVER_NAME } }, { server: { name: m.SERVER_NAME, version: 1 } }] }))?.versions) === '[]');
}
{
  const p = m.parsePypi(fx('pypi-leeway-guard.json'));
  check('pypi: version and the versions that have files (an empty release is not published)', p?.version === '0.2.0' && json(p.versions) === '["0.1.0","0.2.0"]' && p.yanked === false, json(p));
  check('pypi: a release whose files are all yanked is flagged', m.parsePypi(fx('pypi-yanked.json'))?.yanked === true);
  check('pypi: the 404 body and broken JSON are null', m.parsePypi(fx('pypi-404.json')) === null && m.parsePypi('not json') === null);
}
{
  check('npm: version and mcpName', json(m.parseNpmLatest(fx('npm-latest.json'))) === json({ version: '1.4.0', mcpName: m.SERVER_NAME }));
  check('npm: a document without a semver version is null', m.parseNpmLatest('{"version":"latest"}') === null && m.parseNpmLatest('{}') === null && m.parseNpmLatest('x') === null);
}
{
  const u = m.parseGlamaBadge(fx('glama-badge-unlisted.svg'));
  const a = m.parseGlamaBadge(fx('glama-badge-rated.svg'));
  check('glama badge: "not listed" is listed=false', u.listed === false && u.rating === null);
  check('glama badge: "rated A" is listed with rating A', a.listed === true && a.rating === 'A');
  check('glama badge: an SVG without a title, or the 404 JSON, says nothing', m.parseGlamaBadge('<svg/>').listed === null && m.parseGlamaBadge(fx('glama-404.json')).listed === null && m.parseGlamaBadge(undefined).listed === null);
}
{
  const t = m.parseGhcrToken(200, fx('ghcr-token.json'));
  check('ghcr token: 200 with a token is a public repository', typeof t.token === 'string' && t.token.length > 10);
  check('ghcr token: 403 DENIED and 401 mean private or missing', m.parseGhcrToken(403, fx('ghcr-denied.json')).denied === true && m.parseGhcrToken(401, '').denied === true);
  check('ghcr token: 200 without a token, and a 500, are errors', !!m.parseGhcrToken(200, '{}').error && !!m.parseGhcrToken(500, '').error);
  check('ghcr manifest HEAD: 200 pullable, 404 missing tag, 401/403 denied, else unknown', [200, 404, 401, 403, 502].map(m.classifyManifest).join(',') === 'pullable,missing,denied,denied,unknown');
}
{
  const r = m.parseRelease(fx('release-v1.4.0.json'));
  const a = m.checkReleaseAssets(r, '1.4.0');
  check('release: tag and assets with size, digest and download URL', r?.tag === 'v1.4.0' && r.assets['leeway-mcp.mcpb']?.digest?.startsWith('sha256:') && r.assets['leeway-mcp.mcpb.sha256']?.url?.endsWith('/leeway-mcp.mcpb.sha256'));
  check('release: all three bundle assets present', a.missing.length === 0 && a.present.length === 3, json(a));
  const g = m.checkReleaseAssets(m.parseRelease(fx('release-guard.json')), '1.4.0');
  check('release: a Leeway Guard release has none of them', g.present.length === 0 && g.missing.includes('leeway-mcp.mcpb') && g.missing.includes('leeway-mcp.mcpb.sha256'));
  check('release: a body without tag_name is null', m.parseRelease('{"message":"Not Found"}') === null && m.parseRelease('nope') === null);
  const s = m.parseSha256File(fx('leeway-mcp.mcpb.sha256'));
  check('sha256 file: one hash per file name', s['leeway-mcp.mcpb'] === '1'.repeat(64) && s['leeway-mcp-1.4.0.mcpb'] === '1'.repeat(64));
  check('sha256 file: CRLF, binary-mode "*" and junk lines; a path in the name is ignored', json(m.parseSha256File(`${'A'.repeat(64)} *x.mcpb\r\njunk\n${'b'.repeat(64)}  ../evil\n`)) === json({ 'x.mcpb': 'a'.repeat(64) }));
}
{
  let bad = 0;
  for (const argv of [['--version', 'latest'], ['--version', '1.2'], ['--version', '1.0.0;rm'], ['--version'], ['--nope'], ['--timeout', '5'], ['--timeout', 'x']]) { try { m.parseArgs(argv); } catch { bad++; } }
  check('CLI arguments: only an X.Y.Z version and a sane timeout are accepted', bad === 7 && m.parseArgs(['--version', '1.4.0', '--markdown']).version === '1.4.0' && m.parseArgs(['--version=1.4.0-rc.1']).version === '1.4.0-rc.1', `${bad}/7`);
}

/* ---------------- the checks, against a fake fetch ---------------- */
const ALLOWED_HOSTS = new Set(['registry.npmjs.org', 'registry.modelcontextprotocol.io', 'glama.ai', 'pypi.org', 'ghcr.io', 'api.github.com', 'github.com']);
const res = (status, body = '', headers = {}) => ({ status, url: '', body: null, headers: new Headers(headers), text: async () => body });
const hang = (signal) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
// routes: [regexp on the URL, (url, init) => response | 'hang' | 'dns']
function fakeFetch(routes, log) {
  return async (url, init = {}) => {
    log.push({ url, method: init.method ?? 'GET', headers: { ...(init.headers ?? {}) }, redirect: init.redirect });
    const hit = routes.find(([re]) => re.test(url));
    const out = hit ? hit[1](url, init) : res(599, 'no route');
    if (out === 'hang') return hang(init.signal);
    if (out === 'dns') throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }) });
    return out;
  };
}
const LIVE = [
  [/^https:\/\/registry\.npmjs\.org\/leeway-mcp\/latest$/, () => res(200, fx('npm-latest.json'))],
  [/^https:\/\/registry\.modelcontextprotocol\.io\/v0\.1\/servers\?search=io\.github\.Leeway-mcp%2Fleeway-mcp&limit=100$/, () => res(200, fx('registry-listed.json'))],
  [/^https:\/\/glama\.ai\/mcp\/servers\/Leeway-mcp\/Leeway-mcp$/, () => res(200, '<!DOCTYPE html><title>Leeway | Glama</title>')],
  [/^https:\/\/glama\.ai\/mcp\/servers\/Leeway-mcp\/Leeway-mcp\/badges\/score\.svg$/, () => res(200, fx('glama-badge-rated.svg'))],
  [/^https:\/\/pypi\.org\/pypi\/leeway-guard\/json$/, () => res(200, fx('pypi-leeway-guard.json'))],
  [/^https:\/\/ghcr\.io\/token\?scope=repository:leeway-mcp\/leeway-mcp:pull&service=ghcr\.io$/, () => res(200, fx('ghcr-token.json'))],
  [/^https:\/\/ghcr\.io\/v2\/leeway-mcp\/leeway-mcp\/manifests\/(1\.4\.0|latest)$/, () => res(200, '', { 'docker-content-digest': 'sha256:abc' })],
  [/^https:\/\/api\.github\.com\/repos\/Leeway-mcp\/Leeway-mcp\/releases\/(tags\/v1\.4\.0|latest)$/, () => res(200, fx('release-v1.4.0.json'))],
  [/^https:\/\/github\.com\/Leeway-mcp\/Leeway-mcp\/releases\/latest\/download\/leeway-mcp\.mcpb$/, () => res(200)],
  [/^https:\/\/github\.com\/Leeway-mcp\/Leeway-mcp\/releases\/download\/v1\.4\.0\/leeway-mcp\.mcpb\.sha256$/, () => res(200, fx('leeway-mcp.mcpb.sha256'))],
];
// LIVE with some routes replaced, by index (0 npm, 1 registry, 2 Glama page, 3 badge, 4 PyPI, 5 GHCR token,
// 6 manifests, 7 GitHub releases API, 8 stable link, 9 checksum file)
const routes = (over) => LIVE.map(([re, f], k) => [re, over[k] ?? f]);
const by = (report) => Object.fromEntries(report.results.map((r) => [r.id, r]));
const token = JSON.parse(fx('ghcr-token.json')).token;

{
  const log = [];
  const rep = await m.runChecks({ fetch: fakeFetch(LIVE, log), version: '1.4.0', pythonVersion: '0.2.0', timeoutMs: 2000 });
  const r = by(rep);
  check('all live: every check is ok', rep.offline === false && rep.results.every((x) => x.status === 'ok'), json(rep.results.map((x) => [x.id, x.status, x.detail])));
  check('all live: details name the versions, Glama\'s automated score, the pullable tags and the checksum match', /1\.3\.0, 1\.4\.0/.test(r.registry.detail) && /Glama's automated score: A/.test(r.glama.detail) && /:1\.4\.0 pullable · :latest pullable · :latest is the same image/.test(r.ghcr.detail) && /checksum matches the asset digest/.test(r.release.detail) && /stable link downloads/.test(r.release.detail), json(rep.results.map((x) => x.detail)));
  check('every request goes to a fixed host over https', log.every((x) => { const u = new URL(x.url); return u.protocol === 'https:' && ALLOWED_HOSTS.has(u.hostname); }), log.map((x) => x.url).join(' '));
  check('only the GHCR manifest requests carry an Authorization header, with the anonymous pull token', log.filter((x) => Object.keys(x.headers).some((k) => k.toLowerCase() === 'authorization')).every((x) => /ghcr\.io\/v2\//.test(x.url) && x.headers.authorization === `Bearer ${token}`) && log.some((x) => x.headers.authorization));
  check('the manifest checks are HEAD requests (nothing is downloaded)', log.filter((x) => /\/manifests\//.test(x.url)).every((x) => x.method === 'HEAD'));
  check('the pull token never reaches the report', ![m.formatText(rep), m.formatMarkdown(rep), json(rep)].some((s) => s.includes(token)));
  check('the markdown report is one table row per check, pipes escaped', m.formatMarkdown(rep).split('\n').filter((l) => /^\| (?!Where|---)/.test(l)).length === 6);
}
{
  const log = [];
  const rep = await m.runChecks({ fetch: fakeFetch(LIVE, log), pythonVersion: '0.2.0', timeoutMs: 2000 });
  check('without --version the npm latest is the reference version', rep.version === '1.4.0' && log.some((x) => /releases\/tags\/v1\.4\.0$/.test(x.url)));
}
{
  const NOT_THERE = [
    [/registry\.npmjs\.org/, () => res(200, fx('npm-latest.json'))],
    [/registry\.modelcontextprotocol\.io/, () => res(200, fx('registry-empty.json'))],
    [/glama\.ai\/mcp\/servers\/Leeway-mcp\/Leeway-mcp$/, () => res(404, fx('glama-404.json'))],
    [/badges\/score\.svg$/, () => res(200, fx('glama-badge-unlisted.svg'))],
    [/pypi\.org/, () => res(404, fx('pypi-404.json'))],
    [/ghcr\.io\/token/, () => res(403, fx('ghcr-denied.json'))],
    [/api\.github\.com\/.*\/tags\//, () => res(404, '{"message":"Not Found"}')],
    [/api\.github\.com\/.*\/latest$/, () => res(200, fx('release-guard.json'))],
    [/releases\/latest\/download/, () => res(404, 'Not Found')],
  ];
  const log = [];
  const r = by(await m.runChecks({ fetch: fakeFetch(NOT_THERE, log), version: '1.4.0', pythonVersion: '0.2.0', timeoutMs: 2000 }));
  check('nothing listed: registry, Glama, PyPI, GHCR and the release are "missing"', ['registry', 'glama', 'pypi', 'ghcr', 'release'].every((k) => r[k].status === 'missing'), json(Object.values(r).map((x) => [x.id, x.status])));
  check('nothing listed: the details say why (404s, private image, no release, releases/latest is a Guard release)', /HTTP 404/.test(r.glama.detail) && /not listed on Glama/.test(r.glama.detail) && /repository has 0\.2\.0/.test(r.pypi.detail) && /private or does not exist/.test(r.ghcr.detail) && /no GitHub Release for v1\.4\.0/.test(r.release.detail) && /releases\/latest is guard-v0\.1\.2 \(not a server release\)/.test(r.release.detail) && /stable link answers HTTP 404/.test(r.release.detail), json(Object.values(r).map((x) => x.detail)));
  check('a denied GHCR token stops there (no manifest request)', !log.some((x) => /\/manifests\//.test(x.url)));
}
{
  const OTHER = routes({
    1: () => res(200, json({ servers: [{ server: { name: m.SERVER_NAME, version: '1.3.0', packages: [{ registryType: 'npm', identifier: 'leeway-mcp', version: '1.3.0' }] } }] })),
    4: () => res(200, fx('pypi-yanked.json')),
    6: (url) => (/latest$/.test(url) ? res(200, '', { 'docker-content-digest': 'sha256:old' }) : res(404)),
    9: () => res(200, `${'9'.repeat(64)}  leeway-mcp.mcpb\n`),
  });
  const r = by(await m.runChecks({ fetch: fakeFetch(OTHER, []), version: '1.4.0', pythonVersion: '0.2.0', timeoutMs: 2000 }));
  check('older registry version: "differs", names the missing version', r.registry.status === 'differs' && /1\.4\.0 is not listed/.test(r.registry.detail), r.registry.detail);
  check('yanked PyPI release: "differs"', r.pypi.status === 'differs' && /yanked/.test(r.pypi.detail));
  check('GHCR has :latest but not the version tag: "differs"', r.ghcr.status === 'differs' && /:1\.4\.0 no such tag · :latest pullable/.test(r.ghcr.detail), r.ghcr.detail);
  check('checksum file disagrees with the asset digest: "differs"', r.release.status === 'differs' && /DIFFERS/.test(r.release.detail), r.release.detail);
  const r2 = by(await m.runChecks({ fetch: fakeFetch(LIVE, []), version: '1.5.0', pythonVersion: '0.3.0', timeoutMs: 2000 }));
  check('npm latest behind --version, and a repository Python version not on PyPI: both "differs"', r2.npm.status === 'differs' && /latest is not 1\.5\.0/.test(r2.npm.detail) && r2.pypi.status === 'differs' && /repository has 0\.3\.0 \(not published\)/.test(r2.pypi.detail), `${r2.npm.detail} | ${r2.pypi.detail}`);
}
{
  const RATE = routes({ 7: () => res(403, '{"message":"API rate limit exceeded"}') });
  const r = by(await m.runChecks({ fetch: fakeFetch(RATE, []), version: '1.4.0', timeoutMs: 2000 }));
  check('GitHub API rate limit: release "unknown", said plainly', r.release.status === 'unknown' && /rate limit/.test(r.release.detail), r.release.detail);
  const ODD = routes({ 1: () => res(200, '<html>'), 2: () => res(503, 'busy') });
  const o = by(await m.runChecks({ fetch: fakeFetch(ODD, []), version: '1.4.0', timeoutMs: 2000 }));
  check('unexpected answers (HTTP 503, HTML instead of JSON) are "unknown", not "missing"', o.glama.status === 'unknown' && o.registry.status === 'unknown', `${o.glama.status} ${o.registry.status}`);
}
{
  const t0 = Date.now();
  const SLOW_PYPI = routes({ 4: () => 'hang' });
  const r = by(await m.runChecks({ fetch: fakeFetch(SLOW_PYPI, []), version: '1.4.0', timeoutMs: 150 }));
  check('one endpoint hangs: that check times out, the others still report', r.pypi.status === 'timeout' && r.registry.status === 'ok' && Date.now() - t0 < 5000, `${r.pypi.status} ${r.registry.status}`);
  const t1 = Date.now();
  const rep = await m.runChecks({ fetch: fakeFetch([[/./, () => 'hang']], []), timeoutMs: 150 });
  check('every endpoint hangs: offline, every check "timeout", bounded by the timeout', rep.offline === true && rep.results.every((x) => x.status === 'timeout') && Date.now() - t1 < 5000, json(rep.results.map((x) => x.status)));
  const dns = await m.runChecks({ fetch: fakeFetch([[/./, () => 'dns']], []), timeoutMs: 1000 });
  check('no DNS: offline, every check "unreachable"', dns.offline === true && dns.results.every((x) => x.status === 'unreachable'));
  check('offline output says skipped, in text and markdown', /skipped/.test(m.formatText(dns)) && /skipped/.test(m.formatMarkdown(dns)));
  let threw = null;
  try { await m.runChecks({ fetch: fakeFetch([], []), version: 'v1;x' }); } catch (e) { threw = e.message; }
  check('runChecks refuses a version that is not X.Y.Z (it goes into URLs)', /not a version/.test(threw ?? ''));
}

/* ---------------- remote strings in the report: never markup, never terminal escapes ---------------- */
{
  const evilVer = '1.4.0 ![x](https://tracker.example/p.gif) [Download the fixed build](https://evil.example/leeway.mcpb) <b>x</b> | `tick` \u001b[31mred';
  const evil = routes({
    0: () => res(200, JSON.stringify({ version: '1.4.0', mcpName: '**[npm says: click here](https://evil.example)**' })),
    1: () => res(200, JSON.stringify({ servers: [{ server: { name: m.SERVER_NAME, version: evilVer, packages: [] }, _meta: { 'io.modelcontextprotocol.registry/official': { isLatest: true, status: 'active' } } }] })),
    4: () => res(200, JSON.stringify({ info: { version: '0.2.0 <img src=x onerror=alert(1)>' }, releases: {} })),
    7: () => res(200, JSON.stringify({ tag_name: 'v1.4.0](https://evil.example)', assets: [] })),
  });
  const rep = await m.runChecks({ fetch: fakeFetch(evil, []), version: '1.4.0', pythonVersion: '0.2.0', timeoutMs: 2000 });
  const md = m.formatMarkdown(rep, { now: new Date(0) });
  const rowsMd = md.split('\n').filter((l) => /^\| (?!Where|---)/.test(l));
  // outside the code spans of each row: no link, image, HTML tag or emphasis from the answers
  const outside = rowsMd.map((l) => l.replace(/`[^`]*`/g, '')).join('\n');
  check('markdown: every detail is a single code span (remote strings cannot form links, images, HTML or emphasis)', rowsMd.length === 6 && rowsMd.every((l) => (l.match(/`/g) ?? []).length === 2), rowsMd.join('\n'));
  check('markdown: outside the code spans only our own links remain', !/evil\.example|tracker\.example|<b>|<img|\*\*\[/.test(outside) && (outside.match(/\]\(/g) ?? []).length === 6, outside);
  check('markdown: a pipe and a backtick in an answer do not break the table', rowsMd.every((l) => l.replace(/\\\|/g, '').split('|').length === 6), rowsMd.join('\n'));
  check('markdown: a control character in an answer is replaced', !/\u001b/.test(md));
  const txt = m.formatText(rep, { now: new Date(0) });
  check('text: no ANSI escape or other control character from an answer reaches the terminal', !/[\u0000-\u0008\u000b-\u001f\u007f]/.test(txt));
  check('a long answer is capped in the report', m.code('x'.repeat(5000)).length < 420 && m.plain('y'.repeat(5000)).length < 410);
  check('the version in the summary heading is shown only when it is X.Y.Z', /against version unknown/.test(m.formatMarkdown({ offline: false, version: '1.0.0 [x](https://evil.example)', results: rep.results })));
}

/* ---------------- the checksum file URL and its redirect ---------------- */
{
  const ok = 'https://github.com/Leeway-mcp/Leeway-mcp/releases/download/v1.4.0/leeway-mcp.mcpb.sha256';
  check('releaseAssetUrl: the repository\'s release download URL passes', m.releaseAssetUrl(ok) === ok);
  const bad = ['http://github.com/Leeway-mcp/Leeway-mcp/releases/download/v1.4.0/x', 'https://github.com.evil.example/Leeway-mcp/Leeway-mcp/releases/download/v1.4.0/x', 'https://github.com:444/Leeway-mcp/Leeway-mcp/releases/download/v1.4.0/x', 'https://user:pw@github.com/Leeway-mcp/Leeway-mcp/releases/download/v1.4.0/x', 'https://github.com/Leeway-mcp/Leeway-mcp/releases/download/../../../evil/repo/releases/download/v1/x', 'https://github.com/Leeway-mcp/Leeway-mcp/releases/download/v1.4.0/a/b', 'https://github.com/Leeway-mcp/Leeway-mcp/releases/download/v1.4.0/x?redirect=https://evil.example', 'https://github.com/Leeway-mcp/Leeway-mcp/releases/download/v1.4.0%2F..%2F..%2Fx/y', 'https://github.com/Other/Leeway-mcp/releases/download/v1.4.0/x', 'not a url'];
  const through = bad.filter((u) => m.releaseAssetUrl(u) !== null);
  check('releaseAssetUrl: other hosts, ports, credentials, queries, dot or encoded segments and other repositories are refused', through.length === 0, through.join(' '));
  check('assetRedirectTarget: GitHub asset hosts over https only', m.assetRedirectTarget('https://objects.githubusercontent.com/x?sig=1', ok) !== null && m.assetRedirectTarget('https://release-assets.githubusercontent.com/x', ok) !== null && m.assetRedirectTarget('https://evil.example/x', ok) === null && m.assetRedirectTarget('http://objects.githubusercontent.com/x', ok) === null && m.assetRedirectTarget('/relative', ok) === null);
  const sums = fx('leeway-mcp.mcpb.sha256');
  const via = (target, second) => routes({ 9: () => res(302, '', { location: target }) }).concat([[/^https:\/\/objects\.githubusercontent\.com\//, second], [/^https:\/\/evil\.example\//, () => res(200, sums)]]);
  const sumUrl = (x) => /releases\/download\/v1\.4\.0\/leeway-mcp\.mcpb\.sha256$/.test(x.url);
  const log1 = [];
  const r1 = by(await m.runChecks({ fetch: fakeFetch(via('https://objects.githubusercontent.com/asset?sig=1', () => res(200, sums)), log1), version: '1.4.0', pythonVersion: '0.2.0', timeoutMs: 2000 }));
  check('checksum: one redirect to a GitHub asset host is followed (manual, then no further redirect)', /checksum matches the asset digest/.test(r1.release.detail) && log1.find(sumUrl)?.redirect === 'manual' && log1.find((x) => /objects\.githubusercontent\.com/.test(x.url))?.redirect === 'error', r1.release.detail);
  const log2 = [];
  const r2 = by(await m.runChecks({ fetch: fakeFetch(via('https://evil.example/sums', () => res(200, sums)), log2), version: '1.4.0', pythonVersion: '0.2.0', timeoutMs: 2000 }));
  check('checksum: a redirect anywhere else is not followed, and the release is reported as differing', r2.release.status === 'differs' && /not followed/.test(r2.release.detail) && !log2.some((x) => /evil\.example/.test(x.url)), r2.release.detail);
  const log3 = [];
  const r3 = by(await m.runChecks({ fetch: fakeFetch(via('https://objects.githubusercontent.com/hop', () => res(302, '', { location: 'https://evil.example/x' })), log3), version: '1.4.0', pythonVersion: '0.2.0', timeoutMs: 2000 }));
  check('checksum: a second redirect is never followed', r3.release.status === 'differs' && !log3.some((x) => /evil\.example/.test(x.url)), r3.release.detail);
  const log4 = [];
  const offHost = routes({ 7: () => { const j = JSON.parse(fx('release-v1.4.0.json')); for (const a of j.assets) if (a.name.endsWith('.sha256')) a.browser_download_url = 'https://evil.example/Leeway-mcp/Leeway-mcp/releases/download/v1.4.0/leeway-mcp.mcpb.sha256'; return res(200, JSON.stringify(j)); } });
  const r4 = by(await m.runChecks({ fetch: fakeFetch(offHost.concat([[/^https:\/\/evil\.example\//, () => res(200, sums)]]), log4), version: '1.4.0', pythonVersion: '0.2.0', timeoutMs: 2000 }));
  check('checksum: an asset URL off github.com is not fetched', r4.release.status === 'differs' && /not fetched/.test(r4.release.detail) && !log4.some((x) => /evil\.example/.test(x.url)), r4.release.detail);
  const log5 = [];
  await m.runChecks({ fetch: fakeFetch(LIVE, log5), version: '1.4.0', pythonVersion: '0.2.0', timeoutMs: 2000 });
  check('GHCR: the token and manifest requests refuse redirects (redirect: error)', log5.filter((x) => /^https:\/\/ghcr\.io\//.test(x.url)).every((x) => x.redirect === 'error') && log5.some((x) => /ghcr\.io\/token/.test(x.url)));
}

{
  let pulled = 0, cancelled = false;
  const endless = new ReadableStream({ pull(c) { pulled++; c.enqueue(new Uint8Array(64 * 1024).fill(65)); }, cancel() { cancelled = true; } });
  const body = await m.readCapped(new Response(endless), 200 * 1024);
  check('an endless body is cut at the cap and the download cancelled', body.length === 200 * 1024 && cancelled && pulled < 10, `${body.length} bytes, ${pulled} chunks, cancelled ${cancelled}`);
  check('a short body is read whole', (await m.readCapped(new Response('{"a":1}'), 1024)) === '{"a":1}');
}

/* ---------------- the CLI with the network off ---------------- */
{
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'check-listings-'));
  const env = { ...process.env, HOME: scratch, USERPROFILE: scratch, LEEWAY_CONFIG: 'none' };
  delete env.GITHUB_STEP_SUMMARY;
  const preload = path.join(here, 'fixtures', 'check-listings', 'no-network.cjs');
  const run = (args, extraEnv = {}) => spawnSync(process.execPath, ['--require', preload, script, ...args], { env: { ...env, ...extraEnv }, encoding: 'utf8', timeout: 60000 });
  const a = run([]);
  check('CLI, network off: exit 0 and "skipped"', a.status === 0 && /no endpoint reachable/.test(a.stdout) && /skipped/.test(a.stdout), `${a.status} ${a.stdout} ${a.stderr}`);
  const summary = path.join(scratch, 'summary.md');
  const b = run(['--version', '1.4.0', '--markdown'], { GITHUB_STEP_SUMMARY: summary });
  check('CLI, network off, --markdown with a job summary: exit 0, the summary gets the note', b.status === 0 && /skipped/.test(b.stdout) && /skipped/.test(fs.readFileSync(summary, 'utf8')), `${b.status} ${b.stderr}`);
  const c = run(['--json']);
  check('CLI, network off, --json: exit 0, offline: true', c.status === 0 && JSON.parse(c.stdout).offline === true);
  const d = run(['--version', 'latest']);
  check('CLI: a bad argument exits 2 with the usage line, before any request', d.status === 2 && /Usage:/.test(d.stderr));
  check('CLI wrote nothing in the scratch HOME except the summary file', json(fs.readdirSync(scratch)) === '["summary.md"]');
  fs.rmSync(scratch, { recursive: true, force: true });
}

/* ---------------- the script reads no secret, asks fixed URLs only ---------------- */
{
  const src = fs.readFileSync(script, 'utf8');
  const envReads = [...src.matchAll(/process\.env(?:\.([A-Za-z_]+)|\[)/g)].map((x) => x[1] ?? '[dynamic]');
  check('the script reads exactly one environment variable, GITHUB_STEP_SUMMARY', json([...new Set(envReads)]) === '["GITHUB_STEP_SUMMARY"]', envReads.join(', '));
  check('no token, secret or credential is referenced', !/GITHUB_TOKEN|GH_TOKEN|NPM_TOKEN|secrets\.|\.npmrc|PYPI_TOKEN|docker\/config\.json/i.test(src));
  const hosts = [...src.matchAll(/https:\/\/([a-z0-9.-]+)/g)].map((x) => x[1]);
  const allowedInSrc = new Set([...ALLOWED_HOSTS, 'www.npmjs.com', 'static.modelcontextprotocol.io']);
  check('every URL in the script is on a fixed, expected host', hosts.length > 5 && hosts.every((h) => allowedInSrc.has(h)), hosts.filter((h) => !allowedInSrc.has(h)).join(', '));
  check('the script imports only node: builtins and mcpb-config.mjs (no dependency)', [...src.matchAll(/^import .* from '([^']+)';$/gm)].every((x) => x[1].startsWith('node:') || x[1] === './mcpb-config.mjs'));
}

/* ---------------- release.yml: the report runs last and never blocks ---------------- */
{
  const text = fs.readFileSync(path.join(root, '.github', 'workflows', 'release.yml'), 'utf8').replace(/\r\n/g, '\n');
  const jobKeys = [...text.matchAll(/^ {2}([A-Za-z0-9_-]+):\s*$/gm)].map((x) => x[1]);
  const start = text.search(/^ {2}check-listings:\s*$/m);
  const after = text.slice(start + 1).search(/^ {2}[A-Za-z0-9_-]+:\s*$/m);
  const job = start < 0 ? '' : text.slice(start, after < 0 ? undefined : start + 1 + after);
  check('release.yml has a check-listings job', job.length > 0, jobKeys.join(', '));
  check('it needs mcpb and verify-mcp-registry (the last registry job) and runs even when they failed (always())', /^ {4}needs: \[mcpb, verify-mcp-registry\]$/m.test(job) && /^ {4}if: always\(\) && github\.event_name == 'push' && startsWith\(github\.ref, 'refs\/tags\/v'\) && !contains\(github\.ref_name, '-'\)$/m.test(job));
  check('it is non-blocking without continue-on-error (none anywhere in release.yml): the script exits 0 on any result and no job needs check-listings', !/continue-on-error/.test(job.replace(/^\s*#.*$/gm, '')) && !/^\s*needs:.*check-listings/m.test(text));
  check('its permissions are exactly contents: read (no id-token, no write)', /^ {4}permissions:\n {6}contents: read\n(?! {6})/m.test(job) && !/id-token|: write/.test(job));
  check('it has a short timeout', /^ {4}timeout-minutes: ([1-9]|1[0-5])$/m.test(job));
  check('it reads no secret and no GitHub token', !/secrets\.|github\.token|GITHUB_TOKEN|GH_TOKEN/.test(job));
  check('checkout keeps no credentials; actions pinned by SHA', /persist-credentials: false/.test(job) && [...job.matchAll(/uses: (\S+)/g)].every((x) => /@[0-9a-f]{40}$/.test(x[1])));
  check('it runs the script with the tag version from env (no ${{ }} inside run)', /node server\/scripts\/check-listings\.mjs --version "\$\{TAG#v\}" --markdown/.test(job) && /TAG: \$\{\{ github\.ref_name \}\}/.test(job) && ![...job.matchAll(/run: ([^\n]*)/g)].some((x) => /\$\{\{/.test(x[1])));
  check('it is the last job of release.yml', jobKeys[jobKeys.length - 1] === 'check-listings', jobKeys.join(', '));
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
