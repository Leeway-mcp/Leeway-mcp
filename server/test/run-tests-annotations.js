// `npm test` on GitHub Actions (scripts/run-tests.mjs, scripts/ci-annotations.mjs): a failed step prints ::error
// annotations (the step, its exit code, its failing output lines) when GITHUB_ACTIONS is 'true', and nothing extra
// otherwise. What an annotation can carry: the command and the suite's own output, with every environment value of 8+
// characters masked by name, token-like strings and 64-hex-digit values masked, control characters removed, each line cut.
// The whole output is masked before it is split into lines: a private key's body and a value wrapped over two lines are
// caught, and so are URL-encoded and base64 forms of the values. The runner counts the live checks that suites skipped on
// network failures (test/fixtures/live-checks.mjs) in its last line.
// Offline: the real runner, copied with a one- or two-step list into a scratch folder, runs fixture suites.
import { pathToFileURL } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { failureAnnotations, failingLines, makeMasker } from '../scripts/ci-annotations.mjs';

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const here = path.dirname(fileURLToPath(import.meta.url));
const scriptsDir = path.join(here, '..', 'scripts');

/* ---------- 1. the annotation lines ---------- */
const SECRET = 'sekret-value-0123456789';
const base = { n: 7, total: 340, step: 'node test/x.js', code: 1, seconds: 12 };
const output = [
  '✓ a check that passed',
  `✕ the link is the owner's page  · {"token":"${SECRET}"}`,
  'TypeError: Cannot read properties of undefined (reading \'url\')',
  '100% done, a:b, c\r',
  `\u001b[31m✕ coloured\u001b[0m with a bidi \u202e mark`,
  `✕ a key 0x${'ab'.repeat(32)} and ghp_${'A'.repeat(36)} and lwa_${'b'.repeat(20)} and https://user:pw@example.com/x`,
].join('\n');
const env = { GITHUB_ACTIONS: 'true', MY_TOKEN: SECRET, SHORT: 'abc' };
const a = failureAnnotations({ ...base, output, env });
check('GITHUB_ACTIONS unset: no annotation', failureAnnotations({ ...base, output, env: { MY_TOKEN: SECRET } }).length === 0);
check('GITHUB_ACTIONS=false: no annotation', failureAnnotations({ ...base, output, env: { GITHUB_ACTIONS: 'false' } }).length === 0);
check('GITHUB_ACTIONS=true: a title line naming the step, its exit code and its duration', a[0] === '::error title=npm test step failed::step 7/340 node test/x.js exited 1 after 12s', a[0]);
check('… then one line per failing output line (the ✕ and Error lines, not the passing ones)', a.length === 5 && a.slice(1).every((l) => l.startsWith('::error title=step 7::')) && !a.some((l) => l.includes('a check that passed')), a.join('\n'));
check('an environment value never appears: it is masked by its name', !a.join('\n').includes(SECRET) && a[1].includes('[env:MY_TOKEN]'), a[1]);
check('values under 8 characters are not masked (no noise from short values)', !a.join('\n').includes('[env:SHORT]'));
check('ESC sequences and bidi / control characters are removed', !/[\u0000-\u001f\u007f\u202e]/.test(a.join('')) && a.some((l) => l.includes('✕ coloured with a bidi')), JSON.stringify(a));
check('64 hex digits, GitHub and Leeway agent tokens, URL credentials are masked', a.some((l) => l.includes('[64 hex]') && l.includes('[token]') && l.includes('lwa_[redacted]') && l.includes('https://[redacted]@example.com/x')) && !a.join('').includes('ab'.repeat(32)));
const pct = failureAnnotations({ ...base, output: '✕ 100% of it\nfailed: a:b, c', env });
check('message data escapes % (and the title is fixed text)', pct[1] === '::error title=step 7::✕ 100%25 of it' && pct[2] === '::error title=step 7::failed: a:b, c', pct.join('\n'));
const esc = failureAnnotations({ ...base, step: 'node a%b.js', output: '', env });
check('the step command is escaped as message data too', esc[0].endsWith('node a%25b.js exited 1 after 12s'), esc[0]);
const many = failureAnnotations({ ...base, output: Array.from({ length: 50 }, (_, i) => `✕ check ${i} ${'x'.repeat(500)}`).join('\n'), env });
check('at most 20 output lines, each cut to 300 characters', many.length === 21 && many.slice(1).every((l) => l.length <= '::error title=step 7::'.length + 300), `${many.length} lines, longest ${Math.max(...many.map((l) => l.length))}`);
check('no failure marker: the last lines of the output instead', failingLines('one\ntwo\nthree').join() === 'one,two,three');
check('the longest value is masked first (a value inside another keeps its own name)', makeMasker({ A: '/home/runner', B: '/home/runner/work/x' })('at /home/runner/work/x/y and /home/runner/z') === 'at [env:B]/y and [env:A]/z');
const mk = makeMasker({ K: SECRET });
check('a value wrapped over two lines is masked (the whole output is masked, then split)', failureAnnotations({ ...base, output: `dump ${SECRET.slice(0, 9)}\n${SECRET.slice(9)} end`, env: { ...env } }).every((l) => !l.includes(SECRET.slice(0, 9)) || !l.includes(SECRET.slice(9))) && mk(`a ${SECRET.slice(0, 5)}\r\n${SECRET.slice(5)} b`) === 'a [env:K] b', mk(`a ${SECRET.slice(0, 5)}\n${SECRET.slice(5)} b`));
const pemBody = 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7';
const pem = failureAnnotations({ ...base, output: ['starting', '-----BEGIN PRIVATE KEY-----', pemBody, pemBody.split('').reverse().join(''), '-----END PRIVATE KEY-----', 'done'].join('\n'), env });
check('a private key block is masked whole, its body lines too (no failure marker: the last lines are shown)', pem.some((l) => l.includes('[private key]')) && !pem.join('\n').includes(pemBody.slice(0, 20)), JSON.stringify(pem));
const enc = failureAnnotations({ ...base, output: `✕ url ${encodeURIComponent('p@ss w/rd:xyz&1')} b64 ${Buffer.from(SECRET).toString('base64')} b64url ${Buffer.from('p@ss w/rd:xyz&1').toString('base64url')}`, env: { ...env, PASS: 'p@ss w/rd:xyz&1' } });
check('URL-encoded, base64 and base64url forms of a value are masked by its name', /url \[env:PASS\] b64 \[env:MY_TOKEN\] b64url \[env:PASS\]/.test(enc[1] ?? ''), enc[1]);
const shapes = failureAnnotations({ ...base, output: `✕ sk-proj-${'a'.repeat(24)} AKIA${'B'.repeat(16)} xoxb-${'1'.repeat(12)}-x AIza${'c'.repeat(35)} glpat-${'d'.repeat(20)} sbp_${'e'.repeat(40)} Authorization: Bearer ${'f'.repeat(30)} eyJ${'g'.repeat(10)}.${'h'.repeat(10)}.${'i'.repeat(10)}`, env });
check('token shapes are masked: sk-, AKIA, xoxb-, AIza, glpat-, sbp_, Bearer, JWT', !/aaaaaaaaaaaa|BBBBBBBBBBBB|111111111111|cccccccccc|dddddddddd|eeeeeeeeee|ffffffffff|gggggggggg/.test(shapes[1] ?? '') && /Bearer \[redacted\]/.test(shapes[1] ?? ''), shapes[1]);

/* ---------- 2. the real runner, one failing step ---------- */
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-run-tests-annotations-'));
try {
  fs.mkdirSync(path.join(scratch, 'scripts'));
  const runner = fs.readFileSync(path.join(scriptsDir, 'run-tests.mjs'), 'utf8');
  const one = runner.replace(/export const STEPS = \[[\s\S]*?\n\];/, 'export const STEPS = [\n  "node fixture-fail.js"\n];');
  check('the runner copy has a one-step list', one !== runner && /STEPS = \[\n {2}"node fixture-fail\.js"\n\]/.test(one));
  fs.writeFileSync(path.join(scratch, 'scripts', 'run-tests.mjs'), one);
  fs.copyFileSync(path.join(scriptsDir, 'ci-annotations.mjs'), path.join(scratch, 'scripts', 'ci-annotations.mjs'));
  fs.writeFileSync(path.join(scratch, 'package.json'), '{ "type": "module" }\n');
  fs.writeFileSync(path.join(scratch, 'fixture-fail.js'), `console.log('✓ fine');\nconsole.log('✕ the fixture check  · ' + process.env.FIXTURE_SECRET);\nconsole.error('Error: boom');\nprocess.exit(3);\n`);
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(GITHUB_|LEEWAY_)/.test(k)));
  const run = (extra) => spawnSync(process.execPath, [path.join(scratch, 'scripts', 'run-tests.mjs')], { env: { ...clean, FIXTURE_SECRET: SECRET, ...extra }, encoding: 'utf8', timeout: 60000 });
  const on = run({ GITHUB_ACTIONS: 'true' });
  const onOut = `${on.stdout}${on.stderr}`;
  check('GITHUB_ACTIONS=true: the runner exits with the step\'s code', on.status === 3, `${on.status} ${onOut}`);
  check('… the suite\'s output still streams through', /✓ fine/.test(on.stdout) && /Error: boom/.test(on.stderr), onOut);
  check('… and the annotations name the step and its failing lines', /^::error title=npm test step failed::step 1\/1 node fixture-fail\.js exited 3 after \d+s$/m.test(on.stdout) && /^::error title=step 1::✕ the fixture check {2}· \[env:FIXTURE_SECRET\]$/m.test(on.stdout) && /^::error title=step 1::Error: boom$/m.test(on.stdout), on.stdout);
  check('… the secret is in the streamed output only, never in an annotation', !on.stdout.split('\n').filter((l) => l.startsWith('::')).some((l) => l.includes(SECRET)));
  check('… the step header carries the UTC time and the seconds since the start', /^\[1\/1\] node fixture-fail\.js {2}\(\d\d:\d\d:\d\d UTC, \d+ s in\)$/m.test(on.stdout), on.stdout);
  const off = run({});
  check('GITHUB_ACTIONS unset: same exit code, no annotation', off.status === 3 && !/::error/.test(`${off.stdout}${off.stderr}`), `${off.status} ${off.stdout}`);

  // live checks skipped on network failures are counted across suites in the last line
  const helper = pathToFileURL(path.join(here, 'fixtures', 'live-checks.mjs')).href;
  const skipper = (label, n) => `const { liveSection } = await import(${JSON.stringify(helper)}); let failed = 0; const check = (name, c, x) => { console.log(\`\${c ? '✓' : '✕'} \${name}\`); if (!c) failed++; }; const live = liveSection(check, '${label}'); for (let i = 0; i < ${n}; i++) live('live ' + i, false, 'Error: fetch failed'); check('offline part', true); live.summary(); process.exit(failed ? 1 : 0);\n`;
  fs.writeFileSync(path.join(scratch, 'fixture-skip-a.js'), skipper('alpha', 3));
  fs.writeFileSync(path.join(scratch, 'fixture-skip-b.js'), skipper('beta', 2));
  const two = runner.replace(/export const STEPS = \[[\s\S]*?\n\];/, 'export const STEPS = [\n  "node fixture-skip-a.js",\n  "node fixture-skip-b.js"\n];');
  fs.writeFileSync(path.join(scratch, 'scripts', 'run-tests.mjs'), two);
  const local = Object.fromEntries(Object.entries(clean).filter(([k]) => k !== 'CI'));
  const runSkip = (extra) => spawnSync(process.execPath, [path.join(scratch, 'scripts', 'run-tests.mjs')], { env: { ...local, ...extra }, encoding: 'utf8', timeout: 60000 });
  const sk = runSkip({});
  check('locally, network failures in live checks are skipped: the run passes and its last line counts them by suite', sk.status === 0 && /^npm test: 2 suite\(s\) passed in \d+ s; 5 live check\(s\) skipped \(network\): alpha 3, beta 2$/m.test(sk.stdout), `${sk.status} ${sk.stdout}${sk.stderr}`);
  check('… and it says a release run must set LEEWAY_LIVE_TESTS=1', /a release run must count them: set LEEWAY_LIVE_TESTS=1/.test(sk.stdout), sk.stdout);
  const strictRun = runSkip({ LEEWAY_LIVE_TESTS: '1' });
  check('LEEWAY_LIVE_TESTS=1: the same network failures fail the first step, nothing is reported as skipped', strictRun.status === 1 && !/skipped \(network\)/.test(strictRun.stdout) && /step 1 failed/.test(strictRun.stderr), `${strictRun.status} ${strictRun.stdout}${strictRun.stderr}`);
  const ciRun = runSkip({ CI: 'true', GITHUB_ACTIONS: 'true', SOME_SECRET_VALUE: 'fetch failed' });
  check('CI (GITHUB_ACTIONS=true): strict too; the helper\'s own ::error lines go through the masker', ciRun.status === 1 && /^::error title=live check failed on network \(alpha\)::live 0: \[env:SOME_SECRET_VALUE\]/m.test(ciRun.stdout) && !/^::error title=live check[^\n]*fetch failed/m.test(ciRun.stdout), ciRun.stdout);
  check('no live check skipped (the one-step runs above): the last lines say nothing about them', !/live check\(s\) skipped|LEEWAY_LIVE_TESTS/.test(`${on.stdout}${on.stderr}${off.stdout}${off.stderr}`));
} finally {
  fs.rmSync(scratch, { recursive: true, force: true });
}

console.log(failed ? `\n${failed} run-tests annotation check(s) failed` : '\nall run-tests annotation checks passed');
process.exitCode = failed ? 1 : 0;
