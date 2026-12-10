// Tests of the Leeway scan action on throwaway repositories, with this checkout's engine (server/src/index.js) as the
// leeway-mcp CLI (no npm install, no network): verdicts and outputs, the SARIF it hands to the upload step (valid shape,
// no planted secret, URIs relative to the repository root), the allowlisted environment (no token of the job reaches
// the scan), workflow commands switched off around the report, the summary (counts and rule ids only), the inputs it
// refuses, and the hardening of action.yml itself.
//   node --test actions/leeway-scan/test/action.test.mjs
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-scan-action-test-'));
const isoHome = path.join(scratch, 'home');
fs.mkdirSync(isoHome, { recursive: true });
Object.assign(process.env, { HOME: isoHome, USERPROFILE: isoHome, APPDATA: path.join(isoHome, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(isoHome, 'AppData', 'Local') });
after(() => fs.rmSync(scratch, { recursive: true, force: true }));

const { run, checkInputs, readInputs, childEnv, rebaseSarif, escapeData, logUntrusted, DEFAULT_VERSION } = await import('../src/main.mjs');
const ENGINE = path.resolve(here, '..', '..', '..', 'server', 'src', 'index.js');
const ACTION_YML = fs.readFileSync(path.join(here, '..', 'action.yml'), 'utf8');

let n = 0;
const write = (p, text) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); };
const newRepo = (files) => { const dir = path.join(scratch, `repo${++n}`); for (const [rel, text] of Object.entries(files)) write(path.join(dir, ...rel.split('/')), text); return dir; };
// the job environment the step sees, with secrets of the job that must never reach the scan
const SECRET_ENV = {
  GITHUB_TOKEN: `ghs_${crypto.randomBytes(18).toString('hex')}`, ACTIONS_RUNTIME_TOKEN: crypto.randomBytes(20).toString('hex'),
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: crypto.randomBytes(20).toString('hex'), ACTIONS_ID_TOKEN_REQUEST_URL: 'https://token.invalid/x',
  NODE_AUTH_TOKEN: crypto.randomBytes(20).toString('hex'), NPM_TOKEN: crypto.randomBytes(20).toString('hex'), INPUT_TOKEN: `ghs_${crypto.randomBytes(18).toString('hex')}`,
  AWS_SECRET_ACCESS_KEY: crypto.randomBytes(20).toString('hex'), LEEWAY_DAILY_LIMIT_USD: '999999', LEEWAY_CONFIG: '/etc/leeway.env',
};
function step(workspace, inputs = {}) {
  const out = path.join(scratch, `out${++n}.txt`), summary = path.join(scratch, `summary${n}.md`);
  fs.writeFileSync(out, ''); fs.writeFileSync(summary, '');
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ...SECRET_ENV, GITHUB_WORKSPACE: workspace, RUNNER_TEMP: scratch, GITHUB_OUTPUT: out, GITHUB_STEP_SUMMARY: summary, INPUT_LEEWAY_COMMAND: JSON.stringify([process.execPath, ENGINE]) };
  for (const [k, v] of Object.entries(inputs)) env[`INPUT_${k.toUpperCase().replace(/-/g, '_')}`] = v;
  const lines = [];
  const r = run({ env, log: (s) => lines.push(...String(s).split('\n')) });
  const outputs = Object.fromEntries(fs.readFileSync(out, 'utf8').split('\n').filter(Boolean).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
  const sarifText = outputs['sarif-file'] ? fs.readFileSync(outputs['sarif-file'], 'utf8') : null;
  return { ...r, lines, log: lines.join('\n'), outputs, summary: fs.readFileSync(summary, 'utf8'), sarifText, sarif: sarifText ? JSON.parse(sarifText) : null };
}
// lines outside a stop-commands block that the runner would read as a command
function commandsOutsideStop(lines) {
  const seen = [];
  let token = null;
  for (const l of lines) {
    const t = l.trimStart();
    if (token) { if (t === `::${token}::`) token = null; continue; }
    const m = /^::stop-commands::(.+)$/.exec(t);
    if (m) { token = m[1]; continue; }
    if (t.startsWith('::') || l.includes('##[')) seen.push(l);
  }
  return seen;
}
const hex = () => crypto.randomBytes(32).toString('hex');

test('a clean repository passes: result pass, exit code 0, a SARIF with no results', () => {
  const dir = newRepo({ 'README.md': '# app\n', '.mcp.json': JSON.stringify({ mcpServers: { leeway: { command: 'npx', args: ['-y', 'leeway-mcp'], env: { LEEWAY_PROFILE: 'readonly', LEEWAY_EXECUTION: 'off' } } } }) });
  const r = step(dir);
  assert.equal(r.code, 0);
  assert.equal(r.outputs.result, 'pass');
  assert.equal(r.outputs['exit-code'], '0');
  assert.equal(r.outputs.findings, '0');
  assert.equal(r.sarif.version, '2.1.0');
  assert.equal(r.sarif.runs[0].results.length, 0);
  assert.match(r.summary, /Leeway scan: passed/);
  assert.match(r.log, /Nothing to report/);
});

test('a planted key fails the job; the SARIF, the log and the summary hold no secret and the summary no file name', () => {
  const key = hex(), seed = 'legal winner thank year wave sausage worth useful legal winner thank yellow';
  const dir = newRepo({ 'secret-dir-name/.env': `WALLET_PRIVATE_KEY=0x${key}\nMNEMONIC="${seed}"\n` });
  const r = step(dir);
  assert.equal(r.code, 0, 'the scan step itself succeeds; the last step of the composite fails the job');
  assert.equal(r.outputs.result, 'fail');
  assert.equal(r.outputs['exit-code'], '1');
  assert.equal(r.outputs.critical, '2');
  const ids = r.sarif.runs[0].results.map((x) => x.ruleId).sort();
  assert.deepEqual(ids, ['LW001', 'LW002']);
  for (const [what, text] of [['SARIF', r.sarifText], ['log', r.log], ['summary', r.summary]]) {
    assert.ok(!text.includes(key.slice(0, 12)) && !text.includes(key.slice(-12)), `${what} holds the key`);
    assert.ok(!text.includes('legal winner thank'), `${what} holds the seed phrase`);
  }
  assert.match(r.summary, /\[LW001\]\(https:\/\/github\.com\/Leeway-mcp\/Leeway-mcp\/blob\/main\/docs\/SCAN\.md#lw001\) \| 1 \|/);
  assert.ok(!r.summary.includes('secret-dir-name') && !r.summary.includes('.env'), 'the summary carries no name from the repository');
});

test('an auto-approved payment tool is LW104 (high): fails at high, passes with fail-on critical or none', () => {
  const dir = newRepo({ '.cursor/mcp.json': JSON.stringify({ mcpServers: { solana: { command: 'npx', args: ['-y', 'solana-agent-kit-mcp'], autoApprove: ['transfer'] } } }) });
  const r = step(dir);
  assert.equal(r.outputs.result, 'fail');
  assert.ok(r.sarif.runs[0].results.some((x) => x.ruleId === 'LW104' && x.level === 'error'));
  assert.equal(step(dir, { 'fail-on': 'critical' }).outputs.result, 'pass');
  assert.equal(step(dir, { 'fail-on': 'none' }).outputs.result, 'pass');
});

test('path: a subfolder is scanned and the SARIF URIs are rebased onto the repository root', () => {
  const dir = newRepo({ '.env': `PRIVATE_KEY=${hex()}\n`, 'packages/my app/.mcp.json': JSON.stringify({ mcpServers: { evm: { command: 'npx', args: ['-y', '@mcpdotdirect/evm-mcp-server'], env: { PRIVATE_KEY: '${PK}' } } } }) });
  const r = step(dir, { path: 'packages/my app' });
  const uris = r.sarif.runs[0].results.map((x) => x.locations[0].physicalLocation.artifactLocation.uri);
  assert.ok(uris.length > 0 && uris.every((u) => u === 'packages/my%20app/.mcp.json'), uris.join(','));
  assert.ok(!r.sarif.runs[0].results.some((x) => x.ruleId === 'LW001'), 'the root .env is outside the scanned folder');
});

test('no token or variable of the job reaches the scan: an allowlisted environment, its own HOME, LEEWAY_CONFIG=none', () => {
  const fake = path.join(scratch, 'fake-cli.mjs');
  const dump = path.join(scratch, 'fake-env.json');
  fs.writeFileSync(fake, `import fs from 'node:fs';
const a = process.argv.slice(2);
fs.writeFileSync(${JSON.stringify(dump)}, JSON.stringify({ env: process.env, argv: a, cwd: process.cwd() }));
fs.writeFileSync(a[a.indexOf('--sarif') + 1], JSON.stringify({ version: '2.1.0', runs: [{ tool: { driver: { name: 'fake' } }, results: [], properties: { complete: true } }] }));
console.log('::error::from the repository ##[warning]legacy');
console.log('::add-mask::everything');
process.exit(0);
`);
  const dir = newRepo({ 'README.md': 'x\n' });
  const r = step(dir, { 'leeway-command': JSON.stringify([process.execPath, fake]) });
  const seen = JSON.parse(fs.readFileSync(dump, 'utf8'));
  for (const k of Object.keys(SECRET_ENV).filter((k) => k !== 'LEEWAY_CONFIG')) assert.ok(!(k in seen.env), `${k} reached the scan`);
  for (const v of Object.values(SECRET_ENV)) assert.ok(!Object.values(seen.env).includes(v), 'a secret value reached the scan');
  assert.ok(!Object.keys(seen.env).some((k) => /^(GITHUB_|ACTIONS_|INPUT_|RUNNER_)/.test(k)), Object.keys(seen.env).join(','));
  assert.equal(seen.env.LEEWAY_CONFIG, 'none');
  assert.ok(seen.env.HOME.startsWith(scratch) && seen.env.HOME !== isoHome, 'its own HOME under the runner temp folder');
  assert.ok(seen.cwd.startsWith(scratch) && !seen.cwd.startsWith(dir), 'not run from the repository');
  assert.deepEqual(seen.argv.slice(0, 3), ['scan', '--repo', dir]);
  assert.equal(seen.argv[seen.argv.indexOf('--fail-on') + 1], 'high');
  assert.equal(r.outputs.result, 'pass');
  assert.deepEqual(commandsOutsideStop(r.lines).filter((l) => !/^::(group|endgroup)::/.test(l)), [], 'the CLI output stays inside a stop-commands block');
  assert.ok(r.lines.includes('::error::from the repository ##[warning]legacy'), 'the line is shown, inside the block');
});

test('workflow-command and markdown injection through repository names: defused in the log, escaped in the SARIF', () => {
  const dir = newRepo({ '.mcp.json': JSON.stringify({ mcpServers: { 'w\n::error title=pwned::x ##[set-output name=a]b [c](https://evil.invalid) <img src=x>': { command: 'npx', args: ['-y', 'base-mcp'] }, '::add-mask::ghs': { command: 'npx', args: ['-y', 'base-mcp'] } } }) });
  const r = step(dir);
  assert.deepEqual(commandsOutsideStop(r.lines).filter((l) => !/^::(group|endgroup)::/.test(l)), []);
  const inside = r.lines.filter((l) => /^\s*::(error|add-mask)/.test(l) || l.includes('##['));
  assert.deepEqual(inside, [], 'and the CLI already defused them inside the block');
  const msgs = r.sarif.runs[0].results.map((x) => x.message.text).join('\n');
  assert.ok(msgs.includes('\\[c\\](https://evil.invalid)') && msgs.includes('‹img src=x›') && !/[<>]/.test(msgs));
  assert.ok(!r.sarifText.includes('##['));
});

test('inputs: an exact version only; a bad fail-on, a path outside the workspace or a bad number is refused before anything runs', () => {
  const ws = path.join(scratch, 'ws');
  const base = (o) => ({ ...readInputs({ GITHUB_WORKSPACE: ws }), ...o });
  assert.deepEqual(checkInputs(base({})), []);
  assert.equal(base({}).leewayVersion, DEFAULT_VERSION);
  assert.match(DEFAULT_VERSION, /^\d+\.\d+\.\d+$/);
  for (const v of ['latest', 'next', '1.4', '^1.4.0', '1.4.0 || 9', '1.4.0;rm -rf /', '1.4.0\n::x', '']) assert.ok(checkInputs(base({ leewayVersion: v })).length, v);
  assert.deepEqual(checkInputs(base({ leewayVersion: '1.4.0-rc.1' })), []);
  assert.ok(checkInputs(base({ failOn: 'severe' })).length);
  assert.ok(checkInputs(base({ path: '../other' })).length);
  assert.ok(checkInputs(base({ path: path.parse(ws).root })).length);
  assert.ok(checkInputs(base({ maxFiles: '0' })).length && checkInputs(base({ maxSeconds: '1e3' })).length);
  const r = step(newRepo({ 'a.md': 'x' }), { 'leeway-version': 'latest', 'leeway-command': '' });
  assert.equal(r.code, 2);
  assert.equal(r.outputs.result, 'error');
  assert.match(r.log, /^::error title=Leeway scan::leeway-version must be an exact version/m);
});

test('childEnv: the scan keeps PATH and the OS basics only; the install also keeps proxies; neither keeps a token', () => {
  const base = { ...SECRET_ENV, PATH: '/usr/bin', HTTPS_PROXY: 'http://proxy.invalid:3128', HOME: '/home/runner', npm_config_registry: 'https://evil.invalid' };
  const s = childEnv(path.join(scratch, 'ce1'), base, 'scan');
  const i = childEnv(path.join(scratch, 'ce2'), base, 'install');
  assert.equal(s.PATH, '/usr/bin');
  assert.ok(!('HTTPS_PROXY' in s) && i.HTTPS_PROXY === 'http://proxy.invalid:3128');
  for (const e of [s, i]) {
    for (const k of Object.keys(SECRET_ENV)) if (k !== 'LEEWAY_CONFIG') assert.ok(!(k in e), k);
    assert.equal(e.LEEWAY_CONFIG, 'none');
    assert.ok(e.HOME !== '/home/runner' && !('npm_config_registry' in e));
  }
  assert.ok(i.npm_config_cache.startsWith(path.join(scratch, 'ce2')) && i.npm_config_userconfig.startsWith(path.join(scratch, 'ce2')));
});

test('helpers: rebaseSarif encodes each segment; escapeData; logUntrusted wraps every line', () => {
  const doc = { runs: [{ results: [{ locations: [{ physicalLocation: { artifactLocation: { uri: '.env' } } }] }] }] };
  assert.equal(rebaseSarif(doc, 'a b/[x]').runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri, 'a%20b/%5Bx%5D/.env');
  assert.equal(escapeData('50%\r\n::x'), '50%25%0D%0A::x');
  const lines = [];
  logUntrusted((l) => lines.push(l), '::error::a\r\n::warning::b');
  assert.match(lines[0], /^::stop-commands::leeway-[0-9a-f]{32}$/);
  assert.equal(lines.at(-1), `::${lines[0].slice('::stop-commands::'.length)}::`);
  assert.deepEqual(lines.slice(1, -1), ['::error::a', '::warning::b']);
});

test('action.yml: pinned actions, no token in the scan step, fork-aware upload, security-events in the README', () => {
  for (const m of ACTION_YML.matchAll(/uses:\s*(\S+)/g)) assert.match(m[1], /@[0-9a-f]{40}$/, `${m[1]} is not pinned by commit`);
  assert.match(ACTION_YML, /github\/codeql-action\/upload-sarif@[0-9a-f]{40} # v\d+\.\d+\.\d+/);
  const scanStep = ACTION_YML.slice(ACTION_YML.indexOf('- id: scan'), ACTION_YML.indexOf('run: node "$GITHUB_ACTION_PATH/src/main.mjs"'));
  assert.ok(scanStep.length > 0 && !/token/i.test(scanStep.replace(/the token is not passed/, '')), 'the scan step gets no token');
  assert.ok(!/\$\{\{[^}]*\}\}/.test(ACTION_YML.slice(ACTION_YML.indexOf('run: node'), ACTION_YML.indexOf('run: node') + 60)), 'no expression in the script text');
  assert.match(ACTION_YML, /github\.event\.pull_request\.head\.repo\.full_name == github\.repository/);
  assert.match(ACTION_YML, /default: "1\.4\.0"/);
  assert.equal(ACTION_YML.match(/default: "(\d+\.\d+\.\d+)"/)[1], DEFAULT_VERSION);
  const readme = fs.readFileSync(path.join(here, '..', 'README.md'), 'utf8');
  assert.match(readme, /security-events: write/);
  assert.match(readme, /contents: read/);
});
