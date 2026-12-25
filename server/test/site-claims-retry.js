// check-site-claims.mjs: the network checks are retried with backoff only while the version being released is not on
// npm or GitHub yet (the v1.9.1 race: CI reached the step before the Release workflow had finished). Offline: the
// unit rules of site-claims-retry.mjs, then the real script against a fake npm registry and GitHub downloads
// (test/fixtures/site-claims-fake-api.mjs, loaded with node --import), with --retry-delay-ms 0.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { retryTransient, retriesArg, retryDelaysArg, onlyReleaseMissing, releaseAssetPending, RETRY_TRIES, RETRY_DELAYS_MS } from '../scripts/site-claims-retry.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };

/* ---------- the rules ---------- */
console.log('— rules');
check('6 tries by default, waits 15 + 30 + 45 + 60 + 90 s (about 5 minutes)', RETRY_TRIES === 6 && RETRY_DELAYS_MS.reduce((a, b) => a + b, 0) === 240_000);
check('only the release version missing is retryable', onlyReleaseMissing(['1.10.0'], '1.10.0') && !onlyReleaseMissing(['1.9.1'], '1.10.0') && !onlyReleaseMissing(['1.10.0', '1.9.1'], '1.10.0') && !onlyReleaseMissing([], '1.10.0') && !onlyReleaseMissing(['1.10.0'], undefined));
check('a GitHub release download answering 404 is retryable; 500, a network error or another host is not', releaseAssetPending('https://github.com/Leeway-mcp/Leeway-mcp/releases/latest/download/leeway-mcp.mcpb', 404) && !releaseAssetPending('https://github.com/Leeway-mcp/Leeway-mcp/releases/latest/download/leeway-mcp.mcpb', 500) && !releaseAssetPending('https://github.com/Leeway-mcp/Leeway-mcp/releases/latest/download/leeway-mcp.mcpb', 'TimeoutError') && !releaseAssetPending('https://example.com/releases/x', 404));
check('--retries: default 1, 1 to 20, anything else 1', retriesArg([]) === 1 && retriesArg(['--retries', '6']) === 6 && retriesArg(['--retries', '0']) === 1 && retriesArg(['--retries', 'x']) === 1 && retriesArg(['--retries', '99']) === 1 && retriesArg(['--retries']) === 1);
check('--retry-delay-ms: every wait the given ms; invalid keeps the defaults', retryDelaysArg(['--retry-delay-ms', '0']).every((d) => d === 0) && retryDelaysArg(['--retry-delay-ms', '-5']) === RETRY_DELAYS_MS && retryDelaysArg([]) === RETRY_DELAYS_MS);
{
  const waits = [];
  const pass = (okFrom) => async (attempt) => [{ name: 'a', ok: true }, { name: 'release on npm', ok: attempt >= okFrom, retryable: true }];
  const r1 = await retryTransient(pass(3), { sleep: async (ms) => { waits.push(ms); } });
  check('retryTransient: a retryable failure that clears on try 3 passes after 3 tries, waiting 15 s then 30 s', r1.attempts === 3 && r1.results.every((x) => x.ok) && waits.join() === '15000,30000', `${r1.attempts} ${waits.join()}`);
  const r2 = await retryTransient(pass(99), { sleep: async () => {} });
  check('retryTransient: one that never clears fails after 6 tries', r2.attempts === 6 && r2.results.some((x) => !x.ok), String(r2.attempts));
  const r3 = await retryTransient(async () => [{ name: 'release on npm', ok: false, retryable: true }, { name: 'offline', ok: false, retryable: false }], { sleep: async () => { throw new Error('must not wait'); } });
  check('retryTransient: a non-retryable failure next to it stops at once', r3.attempts === 1);
  const r4 = await retryTransient(pass(99), { tries: 1, sleep: async () => { throw new Error('must not wait'); } });
  check('retryTransient: tries 1 never waits', r4.attempts === 1);
}

/* ---------- the real script against the fake API ---------- */
console.log('— check-site-claims.mjs against a fake npm registry and GitHub');
const release = JSON.parse(fs.readFileSync(path.join(root, 'server', 'package.json'), 'utf8')).version;
// the versions npm has: every dated release heading of CHANGELOG.md (not "never published separately", not unreleased)
const published = [...new Set([...fs.readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8').matchAll(/^### (\d+\.\d+\.\d+)\b(.*)$/gm)].filter((m) => !/never published|not published|unreleased/i.test(m[2])).map((m) => m[1]))];
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-site-claims-retry-'));
const fake = pathToFileURL(path.join(here, 'fixtures', 'site-claims-fake-api.mjs')).href;
let n = 0;
function run(api, args) {
  const log = path.join(scratch, `api-${++n}.log`);
  const env = { ...process.env, FAKE_SITE_API: JSON.stringify({ versions: published, release, ...api }), FAKE_SITE_API_LOG: log };
  const r = spawnSync(process.execPath, ['--import', fake, path.join(root, 'server', 'scripts', 'check-site-claims.mjs'), '--base', 'HEAD', '--retry-delay-ms', '0', ...args], { cwd: root, env, encoding: 'utf8', timeout: 180_000 });
  const lines = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [];
  return { code: r.status, out: `${r.stdout}${r.stderr}`, registry: lines.filter((l) => l.startsWith('registry ')).length, heads: lines.filter((l) => l.startsWith('head ')).length, refused: lines.filter((l) => l.startsWith('refused')) };
}
const fails = (r) => r.out.split('\n').filter((l) => l.startsWith('✕')).map((l) => l.slice(0, 120)).join(' | ');

const base = run({}, ['--retries', '6']);
check('baseline: with the release on npm and its download there, one try passes', base.code === 0 && base.registry === 1 && !/network checks: \d+ tries/.test(base.out), `exit ${base.code}, ${base.registry} registry fetch(es) ${fails(base)}`);
check('baseline: the fake API was asked for everything (no refused route)', base.refused.length === 0, base.refused.join(' | '));
const race = run({ hideReleaseFor: 2, assetPendingFor: 3 }, ['--retries', '6']);
check(`the race: ${release} missing on npm for 2 fetches and the download 404 for 3, --retries 6: passes on try 4`, race.code === 0 && race.registry === 4 && /network checks: 4 tries/.test(race.out) && /only the release being published is missing/.test(race.out), `exit ${race.code}, ${race.registry} fetches ${fails(race)}`);
const local = run({ hideReleaseFor: 2 }, []);
check('the same race without --retries (a local run): fails at once, one try', local.code === 1 && local.registry === 1 && /homepage v.* is published on npm/.test(fails(local)), `exit ${local.code}, ${local.registry} fetches`);
const never = run({ hideReleaseFor: 99 }, ['--retries', '3']);
check('the release never shows up: fails after the last try (the step stays blocking)', never.code === 1 && never.registry === 3, `exit ${never.code}, ${never.registry} fetches`);
const other = run({ hide: ['1.5.4'] }, ['--retries', '6']);
check('another version missing on npm (1.5.4, not the release): fails at once, no retry', other.code === 1 && other.registry === 1 && /v1\.5\.4 is published on npm/.test(fails(other)), `exit ${other.code}, ${other.registry} fetches ${fails(other)}`);
const mixed = run({ hide: ['1.5.4'], hideReleaseFor: 2 }, ['--retries', '6']);
check('the release missing next to another missing version: fails at once, no retry', mixed.code === 1 && mixed.registry === 1, `exit ${mixed.code}, ${mixed.registry} fetches`);
const broken = run({ assetPendingFor: 2, assetStatus: 500 }, ['--retries', '6']);
check('a download answering 500: fails at once, no retry', broken.code === 1 && broken.heads === 1 && /download exists/.test(fails(broken)), `exit ${broken.code}, ${broken.heads} HEAD request(s)`);

fs.rmSync(scratch, { recursive: true, force: true });
console.log(failed ? `\n${failed} FAILED` : '\nall passed');
process.exit(failed ? 1 : 0);
