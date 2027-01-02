// `npm test` on GitHub Actions (scripts/run-tests.mjs, scripts/ci-annotations.mjs): a failed step prints ::error
// annotations (the step, its exit code, its failing output lines) when GITHUB_ACTIONS is 'true', and nothing extra
// otherwise. What an annotation can carry: the command and the suite's own output, with every environment value of 8+
// characters masked by name, token-like strings and 64-hex-digit values masked, control characters removed, each line cut.
// Offline: the real runner, copied with a one-step list into a scratch folder, runs a fixture suite that fails.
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
} finally {
  fs.rmSync(scratch, { recursive: true, force: true });
}

console.log(failed ? `\n${failed} run-tests annotation check(s) failed` : '\nall run-tests annotation checks passed');
process.exitCode = failed ? 1 : 0;
