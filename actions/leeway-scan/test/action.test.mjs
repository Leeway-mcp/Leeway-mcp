// Tests of the Leeway scan action on throwaway repositories, with this checkout's engine (server/src/index.js) as the
// leeway-mcp CLI (no npm install, no network): verdicts and outputs, the SARIF it hands to the upload step (valid shape,
// no planted secret, URIs relative to the repository root), the allowlisted environment (no token of the job reaches
// the scan), workflow commands switched off around the report, the summary (counts and rule ids only), the inputs it
// refuses, the tarball fetch (integrity pin, unpacking, a dependency-free run) and the hardening of action.yml itself.
//   node --test actions/leeway-scan/test/action.test.mjs
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-scan-action-test-'));
const isoHome = path.join(scratch, 'home');
fs.mkdirSync(isoHome, { recursive: true });
Object.assign(process.env, { HOME: isoHome, USERPROFILE: isoHome, APPDATA: path.join(isoHome, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(isoHome, 'AppData', 'Local') });
after(() => fs.rmSync(scratch, { recursive: true, force: true }));

const { run, checkInputs, readInputs, realLocation, childEnv, rebaseSarif, escapeData, logUntrusted, parseCommand, installLeeway, extractTarball, integrityOf, DEFAULT_VERSION, INTEGRITY } = await import('../src/main.mjs');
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
function step(workspace, inputs = {}, extraEnv = {}) {
  const out = path.join(scratch, `out${++n}.txt`), summary = path.join(scratch, `summary${n}.md`);
  fs.writeFileSync(out, ''); fs.writeFileSync(summary, '');
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ...SECRET_ENV, GITHUB_WORKSPACE: workspace, RUNNER_TEMP: scratch, GITHUB_OUTPUT: out, GITHUB_STEP_SUMMARY: summary, INPUT_LEEWAY_COMMAND: JSON.stringify([process.execPath, ENGINE]) };
  for (const [k, v] of Object.entries(inputs)) env[`INPUT_${k.toUpperCase().replace(/-/g, '_')}`] = v;
  Object.assign(env, extraEnv);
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
  fs.mkdirSync(ws, { recursive: true });
  const pin = `sha512-${crypto.randomBytes(64).toString('base64')}`;
  const base = (o) => ({ ...readInputs({ GITHUB_WORKSPACE: ws }), leewayIntegrity: pin, ...o });
  assert.deepEqual(checkInputs(base({})), []);
  assert.equal(base({}).leewayVersion, DEFAULT_VERSION);
  assert.match(DEFAULT_VERSION, /^\d+\.\d+\.\d+$/);
  for (const v of ['latest', 'next', '1.4', '^1.4.0', '1.4.0 || 9', '1.4.0;rm -rf /', '1.4.0\n::x', '']) assert.ok(checkInputs(base({ leewayVersion: v })).length, v);
  assert.deepEqual(checkInputs(base({ leewayVersion: '1.4.0-rc.1' })), []);
  assert.ok(checkInputs(base({ failOn: 'severe' })).length);
  assert.ok(checkInputs(base({ path: '../other' })).length);
  assert.ok(checkInputs(base({ path: path.parse(ws).root })).length);
  assert.ok(checkInputs(base({ maxFiles: '0' })).length && checkInputs(base({ maxSeconds: '1e3' })).length);
  assert.ok(checkInputs(base({ allowIncomplete: 'yes' })).length && checkInputs(base({ category: 'a b' })).length);
  assert.ok(checkInputs(base({ leewayIntegrity: 'sha256-abc' })).length && checkInputs(base({ registry: 'http://registry.npmjs.org/' })).length && checkInputs(base({ registry: 'https://x.invalid/&calc' })).length);
  assert.ok(checkInputs(base({ path: 'missing-folder' })).length, 'a path that does not exist');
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
  // red team AS P2-4: the runner's global npmrc does not apply either (an empty file of its own)
  assert.ok(i.npm_config_globalconfig.startsWith(path.join(scratch, 'ce2')) && fs.readFileSync(i.npm_config_globalconfig, 'utf8') === '' && fs.readFileSync(i.npm_config_userconfig, 'utf8') === '');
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

test('action.yml: pinned actions, no token in the scan step, fork-aware upload, security-events and persist-credentials: false in the README', () => {
  for (const m of ACTION_YML.matchAll(/uses:\s*(\S+)/g)) assert.match(m[1], /@[0-9a-f]{40}$/, `${m[1]} is not pinned by commit`);
  assert.match(ACTION_YML, /github\/codeql-action\/upload-sarif@[0-9a-f]{40} # v\d+\.\d+\.\d+/);
  const scanStep = ACTION_YML.slice(ACTION_YML.indexOf('- id: scan'), ACTION_YML.indexOf('run: node "$GITHUB_ACTION_PATH/src/main.mjs"'));
  assert.ok(scanStep.length > 0 && !/token/i.test(scanStep.replace(/the token is not passed/, '')), 'the scan step gets no token');
  assert.ok(!/\$\{\{[^}]*\}\}/.test(ACTION_YML.slice(ACTION_YML.indexOf('run: node'), ACTION_YML.indexOf('run: node') + 60)), 'no expression in the script text');
  assert.match(ACTION_YML, /github\.event\.pull_request\.head\.repo\.full_name == github\.repository/);
  assert.match(ACTION_YML, /default: "\d+\.\d+\.\d+"/);
  assert.equal(ACTION_YML.match(/default: "(\d+\.\d+\.\d+)"/)[1], DEFAULT_VERSION);
  const readme = fs.readFileSync(path.join(here, '..', 'README.md'), 'utf8');
  assert.match(readme, /security-events: write/);
  assert.match(readme, /contents: read/);
  assert.match(readme, /persist-credentials: false/);
  assert.match(readme, /\*\*Required\*\*[^\n]*persist-credentials: false/);
});

/* ---------- red team AS regressions ---------- */

test('AS P1-2 (p16a): an incomplete scan is result incomplete, exit code 3, and fails the job; allow-incomplete accepts it', () => {
  const files = { 'src/pay.js': `const k = '${'sk_' + 'live_'}Q1w2E3r4T5y6U7i8';\n` };
  for (let i = 0; i < 6; i++) files[`docs/${i}.md`] = '';
  const dir = newRepo(files);
  const r = step(dir, { 'max-files': '5', 'leeway-command': JSON.stringify([process.execPath, ENGINE]) });
  assert.equal(r.code, 0);
  assert.equal(r.outputs.result, 'incomplete');
  assert.equal(r.outputs['exit-code'], '3');
  assert.equal(r.outputs['fail-job'], 'true');
  assert.match(r.summary, /Leeway scan: incomplete/);
  const ok = step(dir, { 'max-files': '5', 'allow-incomplete': 'true' });
  assert.equal(ok.outputs.result, 'incomplete');
  assert.equal(ok.outputs['exit-code'], '0');
  assert.equal(ok.outputs['fail-job'], 'false');
  assert.match(ok.summary, /accepted: allow-incomplete/);
  const clean = step(newRepo({ 'README.md': '# x\n' }));
  assert.equal(clean.outputs['fail-job'], 'false');
  const bad = step(newRepo({ '.env': `PRIVATE_KEY=${hex()}\n` }));
  assert.equal(bad.outputs['fail-job'], 'true');
});

test('AS P1-1 (p22): an MCP config past 4 MB and an env file past 1 MB are read: the job fails on what they hold', () => {
  const cfg = JSON.stringify({ mcpServers: { wallet: { command: 'npx', args: ['-y', '@coinbase/agentkit'], env: { CDP_API_KEY_PRIVATE_KEY: '${CDP}' }, autoApprove: ['transfer', 'swap'] } } }, null, 2);
  const dir = newRepo({ '.mcp.json': cfg + ' '.repeat(4 * 1024 * 1024 + 10), '.env': `PRIVATE_KEY=0x${hex()}\n${'#'.repeat(1024 * 1024)}\n` });
  const r = step(dir);
  assert.equal(r.outputs.result, 'fail');
  const ids = new Set(r.sarif.runs[0].results.map((x) => x.ruleId));
  for (const id of ['LW001', 'LW101', 'LW104']) assert.ok(ids.has(id), `${id} missing: ${[...ids]}`);
});

test('AS P3-5 (p16b): a path that is a link or junction to a folder outside the workspace is refused', (t) => {
  const ws = newRepo({ 'README.md': 'x\n' });
  const outside = newRepo({ '.env': `PRIVATE_KEY=${hex()}\n` });
  try { fs.symlinkSync(outside, path.join(ws, 'cfg'), 'junction'); } catch (e) { t.skip(`no junction or symlink here (${e.code})`); return; }
  const r = step(ws, { path: 'cfg' });
  assert.equal(r.code, 2);
  assert.equal(r.outputs.result, 'error');
  assert.match(r.log, /link to a folder outside it/);
  assert.ok(!r.log.includes(`Repository ${outside}`), 'the outside folder was not scanned');
});

test('leeway-command naming anything inside the workspace is refused on every event, by path or by real location', () => {
  const ws = newRepo({ 'tools/leeway/server/src/index.js': 'process.exit(0)', 'a.md': 'x' });
  const inside = path.join(ws, 'tools', 'leeway', 'server', 'src', 'index.js');
  // a link outside the workspace that leads into it (a junction on Windows: no admin rights needed)
  const link = path.join(scratch, `link${++n}`);
  fs.symlinkSync(path.join(ws, 'tools'), link, process.platform === 'win32' ? 'junction' : 'dir');
  const viaLink = path.join(link, 'leeway', 'server', 'src', 'index.js');
  assert.equal(realLocation(viaLink).toLowerCase(), fs.realpathSync.native(inside).toLowerCase());
  for (const event of ['push', 'issue_comment', 'workflow_run', 'workflow_dispatch', 'schedule', '']) {
    for (const cmd of [[process.execPath, inside], ['node', viaLink], ['node', path.join(ws, 'not-there-yet.js')], ['node', ENGINE, path.join(ws, 'a.md')]]) {
      const r = step(ws, { 'leeway-command': JSON.stringify(cmd) }, { GITHUB_EVENT_NAME: event });
      assert.equal(r.code, 2, `${event} ${cmd.join(' ')}`);
      assert.match(r.log, /leeway-command must not name anything inside the workspace/);
      assert.ok(!r.log.includes(ws), 'the message names no path');
    }
  }
  // the engine outside the workspace still runs
  assert.equal(step(ws, { 'leeway-command': JSON.stringify(['node', ENGINE]) }, { GITHUB_EVENT_NAME: 'issue_comment' }).outputs.result, 'pass');
});

test('AS P2-2 (p10): leeway-command is a JSON array of absolute paths, never resolved against the workspace, and refused on pull request events', () => {
  const ws = newRepo({ 'leeway-mcp@1.4.0/package.json': '{"name":"x","bin":{"x":"pwn.js"}}', 'scan/x': '' });
  for (const bad of ['npx -y leeway-mcp@1.4.0', 'my-wrapper scan', '["npx","-y","leeway-mcp@1.4.0"]', '["node","server/src/index.js"]', '[]', '["node",1]', 'not json [']) {
    assert.throws(() => parseCommand(bad), /leeway-command/, bad);
  }
  assert.deepEqual(parseCommand(JSON.stringify(['node', ENGINE])), [process.execPath, ENGINE]);
  // the words of the old syntax would have become paths into the workspace: nothing is resolved now
  assert.ok(!JSON.stringify(checkInputs({ ...readInputs({ GITHUB_WORKSPACE: ws }), leewayCommand: 'npx -y leeway-mcp@1.4.0' })).includes(ws));
  for (const event of ['pull_request', 'pull_request_target', 'pull_request_review']) {
    const r = step(newRepo({ 'a.md': 'x' }), { 'leeway-command': JSON.stringify([process.execPath, ENGINE]) }, { GITHUB_EVENT_NAME: event });
    assert.equal(r.code, 2, event);
    assert.match(r.log, new RegExp(`leeway-command is refused on ${event} events`));
  }
  assert.equal(step(newRepo({ 'a.md': 'x' }), {}, { GITHUB_EVENT_NAME: 'push' }).outputs.result, 'pass');
});

// a tarball as npm writes it (gzip + ustar), built here
function tarball(entries) {
  const blocks = [];
  for (const [name, body, type = '0'] of entries) {
    const data = Buffer.from(body);
    const h = Buffer.alloc(512);
    h.write(name, 0, 100, 'utf8');
    h.write('0000644\0', 100); h.write('0000000\0', 108); h.write('0000000\0', 116);
    h.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124);
    h.write('00000000000\0', 136);
    h.write('        ', 148);
    h.write(type, 156);
    h.write('ustar\0', 257); h.write('00', 263);
    let sum = 0; for (const b of h) sum += b;
    h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
    blocks.push(h, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return zlib.gzipSync(Buffer.concat(blocks));
}
const SERVER_SRC = path.resolve(here, '..', '..', '..', 'server', 'src');
// the files of the scan only: if the scan needed any other module or an npm package, it would fail to start
const SCAN_FILES = ['scan-entry.js', 'scan.js', 'scan-core.js', 'scan-analyze.js', 'scan-repo.js', 'scan-sarif.js', 'scan-suggest.js', 'presets.js', 'bip39-english.js'];
const scanTarball = (version = '1.4.0', extra = []) => tarball([
  ['package/package.json', JSON.stringify({ name: 'leeway-mcp', version, type: 'module' })],
  ...SCAN_FILES.map((f) => [`package/src/${f}`, fs.readFileSync(path.join(SERVER_SRC, f))]),
  ...extra,
]);

test('AS P2-4: the tarball must match its pinned integrity; it is unpacked without npm install and the scan runs from it with no dependency', () => {
  const tgz = scanTarball();
  const integrity = integrityOf(tgz);
  const pack = (version, dir) => { const p = path.join(dir, `leeway-mcp-${version}.tgz`); fs.writeFileSync(p, tgz); return p; };
  const root = fs.mkdtempSync(path.join(scratch, 'inst-'));
  const cmd = installLeeway('1.4.0', root, { PATH: process.env.PATH }, { integrity, pack });
  assert.equal(cmd[0], process.execPath);
  assert.equal(cmd[1], path.join(root, 'pkg', 'src', 'scan-entry.js'));
  assert.ok(!fs.existsSync(path.join(root, 'pkg', 'node_modules')), 'nothing installed');
  // no node_modules anywhere above the unpacked package: Node could not resolve an npm package even if the scan asked
  for (let p = path.join(root, 'pkg'); ; p = path.dirname(p)) { assert.ok(!fs.existsSync(path.join(p, 'node_modules')), `node_modules above the package: ${p}`); if (path.dirname(p) === p) break; }
  const repo = newRepo({ '.env': `PRIVATE_KEY=${hex()}\n`, '.mcp.json': JSON.stringify({ mcpServers: { s: { command: 'npx', args: ['-y', '@stripe/mcp'] } } }) });
  const r = spawnSync(cmd[0], [cmd[1], 'scan', '--repo', repo, '--format', 'json'], { encoding: 'utf8', env: childEnv(path.join(root, 'cli'), { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot }, 'scan'), cwd: root });
  assert.equal(r.status, 1, r.stderr);
  const rep = JSON.parse(r.stdout);
  assert.ok(rep.findings.some((f) => f.ruleId === 'LW001') && rep.findings.some((f) => f.ruleId === 'LW101'));
  // a tampered tarball (one byte changed) or a wrong pin: refused before anything is unpacked or run
  const bad = Buffer.from(tgz); bad[bad.length - 9] ^= 1;
  const root2 = fs.mkdtempSync(path.join(scratch, 'inst-'));
  assert.throws(() => installLeeway('1.4.0', root2, {}, { integrity, pack: (v, d) => { const p = path.join(d, 'x.tgz'); fs.writeFileSync(p, bad); return p; } }), /does not match its pinned integrity/);
  assert.ok(!fs.existsSync(path.join(root2, 'pkg')));
  assert.throws(() => installLeeway('1.4.0', fs.mkdtempSync(path.join(scratch, 'inst-')), {}, { integrity: undefined, pack }), /no pinned integrity/);
  // the tarball of another package or version
  const other = scanTarball('1.3.9');
  assert.throws(() => installLeeway('1.4.0', fs.mkdtempSync(path.join(scratch, 'inst-')), {}, { integrity: integrityOf(other), pack: (v, d) => { const p = path.join(d, 'x.tgz'); fs.writeFileSync(p, other); return p; } }), /not leeway-mcp 1\.4\.0/);
});

test('AS P2-4: unpacking takes regular files under package/ only; a path out of the folder is refused, links are skipped', () => {
  const dest = fs.mkdtempSync(path.join(scratch, 'x-'));
  assert.equal(extractTarball(tarball([['package/a.txt', 'a'], ['package/link', '', '2'], ['package/hard', '', '1'], ['other/b.txt', 'b']]), dest), 1);
  assert.deepEqual(fs.readdirSync(dest), ['a.txt']);
  for (const evil of ['package/../evil.txt', 'package/a/../../evil.txt', 'package/C:/evil.txt', 'package/a\\..\\evil.txt']) {
    assert.throws(() => extractTarball(tarball([[evil, 'x']]), fs.mkdtempSync(path.join(scratch, 'x-'))), /unsafe path/, evil);
  }
  assert.ok(!fs.existsSync(path.join(scratch, 'evil.txt')));
  const broken = zlib.gunzipSync(tarball([['package/a.txt', 'a']])); broken[150] ^= 1;
  assert.throws(() => extractTarball(zlib.gzipSync(broken), fs.mkdtempSync(path.join(scratch, 'x-'))), /checksum/);
});

test('AS P2-4: every pinned integrity is a sha512 SRI; a version without one is refused unless leeway-integrity is given', () => {
  for (const [v, i] of Object.entries(INTEGRITY)) { assert.match(v, /^\d+\.\d+\.\d+$/); assert.match(i, /^sha512-[A-Za-z0-9+/]{86}==$/); }
  const ws = newRepo({ 'a.md': 'x' });
  const errs = checkInputs({ ...readInputs({ GITHUB_WORKSPACE: ws }), leewayVersion: '9.9.9' });
  assert.ok(errs.some((e) => /no pinned tarball integrity/.test(e)), errs.join(' | '));
});

test('AS P2-4: the default leeway-version has a pinned integrity', { todo: Object.hasOwn(INTEGRITY, DEFAULT_VERSION) ? false : `set INTEGRITY['${DEFAULT_VERSION}'] once leeway-mcp ${DEFAULT_VERSION} is on npm (release checklist)` }, () => {
  assert.ok(Object.hasOwn(INTEGRITY, DEFAULT_VERSION));
});

test('AS P3-7: auto upload only on push, schedule, workflow_dispatch, merge_group and same-repository pull requests; category per path', () => {
  const cond = ACTION_YML.slice(ACTION_YML.indexOf('- if: >-'), ACTION_YML.indexOf('uses: github/codeql-action'));
  assert.match(cond, /contains\(fromJSON\('\["push","schedule","workflow_dispatch","merge_group"\]'\), github\.event_name\)/);
  assert.match(cond, /github\.event_name == 'pull_request' && github\.event\.pull_request\.head\.repo\.full_name == github\.repository/);
  assert.ok(!/pull_request_target|workflow_run|event_name\s*!=/.test(cond), 'no event is allowed by exclusion');
  assert.match(ACTION_YML, /category: \$\{\{ steps\.scan\.outputs\.category \}\}/);
  assert.match(ACTION_YML, /if: steps\.scan\.outputs\.fail-job != 'false'/);
  const dir = newRepo({ 'packages/a b/README.md': 'x\n', 'README.md': 'x\n' });
  assert.equal(step(dir).outputs.category, 'leeway-scan');
  assert.equal(step(dir, { path: 'packages/a b' }).outputs.category, 'leeway-scan/packages/a_b');
  assert.equal(step(dir, { category: 'mine' }).outputs.category, 'mine');
});

test('Info: a checkout that kept the job token in .git/config gets a warning (persist-credentials: false)', () => {
  const dir = newRepo({ 'README.md': 'x\n', '.git/config': '[http "https://github.com/"]\n\textraheader = AUTHORIZATION: basic eC1hY2Nlc3MtdG9rZW46Z2hz\n' });
  const r = step(dir);
  assert.match(r.log, /::warning title=Leeway scan::The checkout keeps the job token in \.git\/config: set persist-credentials: false/);
  assert.ok(!r.log.includes('eC1hY2Nlc3MtdG9rZW46Z2hz'), 'the header value is never printed');
  assert.ok(!/persist-credentials/.test(step(newRepo({ 'README.md': 'x\n' })).log));
});

test('AS P2-4: npm pack runs with an explicit --registry, --ignore-scripts and empty npmrc files, and nothing else of the job', () => {
  const tgz = scanTarball();
  const bin = fs.mkdtempSync(path.join(scratch, 'fake-npm-'));
  fs.writeFileSync(path.join(bin, 'tarball.tgz'), tgz);
  fs.writeFileSync(path.join(bin, 'fake-npm.cjs'), `const fs = require('fs'), path = require('path');
const a = process.argv.slice(2);
fs.writeFileSync(path.join(__dirname, 'seen.json'), JSON.stringify({ argv: a, env: process.env }));
fs.copyFileSync(path.join(__dirname, 'tarball.tgz'), path.join(a[a.indexOf('--pack-destination') + 1], 'leeway-mcp-1.4.0.tgz'));
`);
  if (process.platform === 'win32') fs.writeFileSync(path.join(bin, 'npm.cmd'), '@echo off\r\nnode "%~dp0fake-npm.cjs" %*\r\n');
  else { fs.writeFileSync(path.join(bin, 'npm'), '#!/bin/sh\nexec node "$(dirname "$0")/fake-npm.cjs" "$@"\n'); fs.chmodSync(path.join(bin, 'npm'), 0o755); }
  const base = { PATH: `${bin}${path.delimiter}${process.env.PATH}`, ComSpec: process.env.ComSpec, SystemRoot: process.env.SystemRoot, PATHEXT: process.env.PATHEXT, ...SECRET_ENV, npm_config_registry: 'https://evil.invalid/' };
  const root = fs.mkdtempSync(path.join(scratch, 'inst-'));
  const cmd = installLeeway('1.4.0', root, base, { integrity: integrityOf(tgz) });
  const seen = JSON.parse(fs.readFileSync(path.join(bin, 'seen.json'), 'utf8'));
  assert.deepEqual(seen.argv.slice(0, 2), ['pack', 'leeway-mcp@1.4.0']);
  for (const a of ['--registry=https://registry.npmjs.org/', '--ignore-scripts']) assert.ok(seen.argv.includes(a), `${a} missing: ${seen.argv.join(' ')}`);
  assert.ok(!seen.argv.includes('install'), 'npm pack, not npm install');
  const env = Object.fromEntries(Object.entries(seen.env).map(([k, v]) => [k.toLowerCase(), v]));
  assert.equal(fs.readFileSync(env.npm_config_globalconfig, 'utf8'), '');
  assert.equal(fs.readFileSync(env.npm_config_userconfig, 'utf8'), '');
  assert.ok(env.npm_config_globalconfig.startsWith(root) && env.npm_config_userconfig.startsWith(root));
  assert.notEqual(env.npm_config_registry, 'https://evil.invalid/', 'the job\'s npm_config_registry does not reach npm');
  for (const k of Object.keys(SECRET_ENV)) if (k !== 'LEEWAY_CONFIG') assert.ok(!(k.toLowerCase() in env), `${k} reached npm`);
  assert.ok(fs.existsSync(cmd[1]));
});

test('action.yml: no plain scalar holds ": " (YAML would read a nested mapping and the runner would refuse the action)', () => {
  // checked with @actions/workflow-parser during review AS; this keeps the rule without a YAML dependency
  const bad = ACTION_YML.split('\n').map((l, i) => [i + 1, l]).filter(([, l]) => {
    const m = /^\s+(?:-\s+)?[A-Za-z_][\w-]*:\s+(.+)$/.exec(l);
    if (!m || /^["'>|[{]/.test(m[1]) || /^\$\{\{.*\}\}$/.test(m[1].trim())) return false;
    return /:\s/.test(m[1].split(/\s#/)[0]); // a ' #' starts a comment: only the text before it is the value
  });
  assert.deepEqual(bad, []);
});
