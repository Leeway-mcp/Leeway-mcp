// End-to-end tests of the action on throwaway git repositories, with this checkout's engine (server/src/index.js, or
// the one test/engine.mjs finds) as
// the leeway-mcp CLI: the dry run, the verdicts, the label gate, the comment upsert against a fake GitHub API, the step
// outputs and the escaping of what a pull request controls.
//   node --test actions/policy-check/test/action.test.mjs
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildDemoRepo, dryRun, ENGINE, HEAD_CASES } from './dry-run.mjs';
import { run, globRe, parseMapping } from '../src/main.mjs';
import { text, code } from '../src/comment.mjs';

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-policy-action-test-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));
let n = 0;
const repo = (opts) => { const dir = path.join(scratch, `r${++n}`); return { dir, ...buildDemoRepo(dir, opts) }; };
const git = (dir, ...args) => spawnSync('git', ['-c', 'user.name=Leeway', '-c', 'user.email=leeway-mcp@users.noreply.github.com', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, encoding: 'utf8' }).stdout.trim();
const fixture = (name, side) => fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', name, `${side}.json`), 'utf8');

test('dry run: a loosening without the label is blocked, with the findings, the cases and the replay', async () => {
  const r0 = repo();
  const r = await dryRun(r0);
  assert.equal(r.result, 'blocked');
  assert.equal(r.code, 1);
  const b = r.body;
  assert.ok(b.startsWith('<!-- leeway-policy-check:default -->\n### Leeway policy check: blocked, this change loosens spending'));
  assert.match(b, /<code>x402-only<\/code>: deny rule removed/);
  assert.match(b, /<code>listed-apis-only<\/code>: merchant: allow-list widened, \+ api\.new-vendor\.com/);
  assert.match(b, /<code>known-data-apis<\/code>: daily budget raised \$5 → \$20/);
  assert.match(b, /\| <code>agent\/leeway\.policy\.json<\/code> \| modified \| valid · v2 · 3 rules \| 4\/4 passed \| 6 \| 0 \|/);
  assert.match(b, /\| would allow \| 30 \| 39 \| \+9 \|/);
  assert.match(b, /\| would deny \| 6 \| 0 \| −6 \|/);
  assert.match(b, /10 spends would be decided more loosely, 0 more strictly/);
  assert.match(b, /\| 36 \| 2026-12-03 11:00 \| \$30\.00 \| <code>kyberswap<\/code> \| swap \| deny → allow \|/);
  assert.match(b, /contract\\_call&#124;swap&#124;transfer/, 'markdown escaped before HTML, entities intact');
  assert.doesNotMatch(b, /The rules are unchanged/);
});

test('the label approves the loosening; the label name is configurable', async () => {
  const r0 = repo();
  assert.equal((await dryRun({ ...r0, labels: 'docs,policy-loosen-approved' })).result, 'approved');
  assert.equal((await dryRun({ ...r0, labels: 'policy-loosen-approved', extra: ['--label', 'owners-ok'] })).result, 'blocked');
  const ok = await dryRun({ ...r0, labels: 'owners-ok', extra: ['--label', 'owners-ok'] });
  assert.equal(ok.result, 'approved');
  assert.equal(ok.code, 0);
  assert.match(ok.body, /carries the <code>owners-ok<\/code> label/);
  assert.equal((await dryRun({ ...r0, extra: ['--fail-on-loosen', 'false'] })).result, 'pass');
});

test('the working tree as head (uncommitted changes) gives the same diff', async () => {
  const r0 = repo({ commitHead: false });
  const r = await dryRun({ dir: r0.dir, base: r0.base });
  assert.equal(r.result, 'blocked');
  assert.match(r.body, /\+ working tree/);
  assert.equal(r.report.policies[0].diff.counts.loosen, 6);
});

test('a tightening passes without a label; a reorder and reformat is no change', async () => {
  const t = repo({ headPolicy: fixture('loosen', 'base').replace('"min": 1', '"min": 0.5'), headCases: { cases: [HEAD_CASES.cases[0]] } });
  const r = await dryRun(t);
  assert.equal(r.result, 'pass');
  assert.match(r.body, /\*\*Tightens spending\*\*\n- <code>pricey-call<\/code>: usd: minimum lowered \$1 → \$0\.50/);
  const base = JSON.parse(fixture('loosen', 'base'));
  const shuffled = JSON.stringify({ rules: [...base.rules].reverse(), description: base.description, version: 2 }, null, 4);
  const o = await dryRun(repo({ headPolicy: shuffled, headCases: { cases: [HEAD_CASES.cases[0]] } }));
  assert.equal(o.result, 'pass');
  assert.match(o.body, /\*\*No effect on decisions\*\*\n- rules reordered/);
  assert.match(o.body, /\| would allow \| 30 \| 30 \| 0 \|/);
});

test('an invalid policy or a failing case fails the check whatever the labels', async () => {
  const bad = await dryRun({ ...repo({ headPolicy: '{ "version": 2, "rules": [ { "name": "x", "when": { "merchnt": "a.com" }, "effect": "deny" } ] }' }), labels: 'policy-loosen-approved' });
  assert.equal(bad.result, 'failed');
  assert.match(bad.body, /\*\*`policy check` failed:\*\*\n~~~~text\n.*unknown condition "merchnt" \(did you mean "merchant"\?\)/);
  assert.match(bad.body, /agent\/leeway\.policy\.json: rules\[0\]/, 'the temp copy is named by its repository path');
  const wrong = { cases: [{ name: 'expects the wrong thing @octocat <b>x</b> ~~~~ ```', input: { action: 'x402', chain: 'base', counterparty: 'evil.example.net', value_usd: 0.1, at: '2026-12-02T10:00:00Z' }, expect: { decision: 'allow' } }] };
  const f = await dryRun({ ...repo({ headCases: wrong }), labels: 'policy-loosen-approved' });
  assert.equal(f.result, 'failed');
  assert.match(f.body, /\*\*1 case failed\*\* of 1/);
  assert.match(f.body, /<summary><code>policy test agent\/policy-tests\/basic<\/code>: 1 mismatch\(es\), 0 invalid<\/summary>/);
  const blockText = f.body.split('~~~~text\n')[1].split('\n~~~~')[0];
  assert.match(blockText, /✕ expects the wrong thing @octocat <b>x<\/b> ---- ```/, 'the output stays inside a fence it cannot close');
});

test('no policy change: nothing to check; only cases changed: the file is checked, rules unchanged', async () => {
  const r0 = repo();
  fs.writeFileSync(path.join(r0.dir, 'README.md'), 'changed\n');
  git(r0.dir, 'commit', '-qam', 'docs');
  const none = await dryRun({ dir: r0.dir, base: r0.head, head: git(r0.dir, 'rev-parse', 'HEAD') });
  assert.equal(none.result, 'no-change');
  assert.equal(none.code, 0);
  const c = repo({ headPolicy: fixture('loosen', 'base'), headCases: { cases: [HEAD_CASES.cases[0]] } });
  const r = await dryRun(c);
  assert.equal(r.result, 'pass');
  assert.equal(r.report.policies[0].status, 'unchanged');
  assert.match(r.body, /The rules are unchanged in canonical form/);
});

test('a deleted policy file is a loosening; a new one passes', async () => {
  const r0 = repo();
  git(r0.dir, 'rm', '-q', 'agent/leeway.policy.json');
  git(r0.dir, 'commit', '-qm', 'drop the policy');
  const del = await dryRun({ dir: r0.dir, base: r0.base, head: git(r0.dir, 'rev-parse', 'HEAD') });
  assert.equal(del.result, 'blocked');
  assert.match(del.body, /policy file deleted: every rule below is removed/);
  assert.match(del.body, /\| <code>agent\/leeway\.policy\.json<\/code> \| deleted \| file deleted \| - \|/);
  fs.mkdirSync(path.join(r0.dir, 'other'));
  fs.writeFileSync(path.join(r0.dir, 'other', 'leeway.policy.json'), fixture('deny-removed', 'base'));
  git(r0.dir, 'add', '-A');
  git(r0.dir, 'commit', '-qm', 'second agent');
  const add = await dryRun({ dir: r0.dir, base: git(r0.dir, 'rev-parse', 'HEAD~1'), head: git(r0.dir, 'rev-parse', 'HEAD'), extra: ['--ledger', ''] });
  assert.equal(add.result, 'pass');
  assert.equal(add.report.policies[0].status, 'added');
  assert.match(add.body, /no case files found/);
  const req = await dryRun({ dir: r0.dir, base: git(r0.dir, 'rev-parse', 'HEAD~1'), head: git(r0.dir, 'rev-parse', 'HEAD'), extra: ['--ledger', '', '--require-tests', 'true'] });
  assert.equal(req.result, 'failed');
});

test('in a workflow: labels read now, one comment updated in place, outputs and summary written, untrusted logs fenced', async () => {
  const r0 = repo();
  const event = path.join(scratch, `event-${n}.json`), out = path.join(scratch, `out-${n}`), summary = path.join(scratch, `summary-${n}.md`);
  fs.writeFileSync(event, JSON.stringify({ pull_request: { number: 7, base: { sha: r0.base }, labels: [] } }));
  const comments = [{ id: 1, body: '<!-- leeway-policy-check:default --> quoted by a person', user: { type: 'User' } }];
  let labels = [];
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push(`${init.method} ${url.replace('https://api.example.test', '')}`);
    const json = (data, status = 200) => ({ ok: status < 300, status, text: async () => JSON.stringify(data), headers: { get: () => null } });
    if (url.endsWith('/pulls/7')) return json({ labels: labels.map((name) => ({ name })) });
    if (url.includes('/issues/7/comments?')) return json(comments);
    if (init.method === 'POST') { const c = { id: 2, body: JSON.parse(init.body).body, user: { type: 'Bot' }, html_url: 'https://github.test/c/2' }; comments.push(c); return json(c, 201); }
    if (init.method === 'PATCH') { const c = comments.find((x) => url.endsWith(`/comments/${x.id}`)); c.body = JSON.parse(init.body).body; return json({ ...c, html_url: `https://github.test/c/${c.id}` }); }
    return json({ message: 'unexpected' }, 404);
  };
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(GITHUB_|INPUT_)/.test(k))), GITHUB_EVENT_PATH: event, GITHUB_EVENT_NAME: 'pull_request', GITHUB_REPOSITORY: 'acme/agent', GITHUB_API_URL: 'https://api.example.test', GITHUB_WORKSPACE: r0.dir, GITHUB_OUTPUT: out, GITHUB_STEP_SUMMARY: summary, INPUT_GITHUB_TOKEN: 'ghs_test', INPUT_LEEWAY_COMMAND: JSON.stringify(['node', ENGINE]), INPUT_LEDGER: 'agent/sample-ledger.jsonl', INPUT_LABEL: 'policy-loosen-approved' };
  const logs = [];
  const first = await run({ env, argv: [], log: (s) => logs.push(s), fetchImpl });
  assert.equal(first.result, 'blocked');
  assert.equal(comments.length, 2, 'a new comment; the person\'s comment that quotes the marker is left alone');
  assert.equal(comments[0].body, '<!-- leeway-policy-check:default --> quoted by a person');
  assert.match(fs.readFileSync(out, 'utf8'), /^result=blocked\nloosens=true\ntightens=false\ncomment-url=https:\/\/github\.test\/c\/2\npolicy-files=agent\/leeway\.policy\.json\n/);
  assert.match(fs.readFileSync(summary, 'utf8'), /### Leeway policy check: blocked/);
  const stop = logs.findIndex((l) => l.startsWith('::stop-commands::'));
  assert.ok(stop >= 0 && logs[stop + 2] === `::${logs[stop].slice('::stop-commands::'.length)}::`, 'the body is logged between stop-commands and its resume token');
  assert.ok(logs.some((l) => l.startsWith('::error::This change loosens spending')));
  labels = ['policy-loosen-approved']; // labelled after the event fired: the API's labels count, not the event's
  const second = await run({ env, argv: [], log: () => {}, fetchImpl });
  assert.equal(second.result, 'approved');
  assert.equal(comments.length, 2, 'the same comment is updated');
  assert.match(comments[1].body, /### Leeway policy check: passed, the loosening is approved/);
  assert.ok(calls.includes('PATCH /repos/acme/agent/issues/comments/2'));
  assert.ok(!calls.some((c) => c.includes('/comments/1')));
});

test('a fork pull request (read-only token): the comment fails softly, the verdict stands', async () => {
  const r0 = repo();
  const event = path.join(scratch, `event-${n}.json`);
  fs.writeFileSync(event, JSON.stringify({ pull_request: { number: 9, base: { sha: r0.base }, labels: [{ name: 'policy-loosen-approved' }] } }));
  const fetchImpl = async (url, init) => ({ ok: init.method === 'GET' && !url.includes('/pulls/'), status: init.method === 'GET' && !url.includes('/pulls/') ? 200 : 403, text: async () => (init.method === 'GET' && !url.includes('/pulls/') ? '[]' : '{"message":"Resource not accessible by integration"}'), headers: { get: () => null } });
  const logs = [];
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(GITHUB_|INPUT_)/.test(k))), GITHUB_EVENT_PATH: event, GITHUB_REPOSITORY: 'acme/agent', GITHUB_API_URL: 'https://api.example.test', GITHUB_WORKSPACE: r0.dir, INPUT_GITHUB_TOKEN: 'ghs_test', INPUT_LEEWAY_COMMAND: JSON.stringify(['node', ENGINE]) };
  const r = await run({ env, argv: [], log: (s) => logs.push(s), fetchImpl });
  assert.equal(r.result, 'approved', 'the event\'s labels are used when the API cannot be read');
  assert.ok(logs.some((l) => /^::warning::could not read the pull request's labels/.test(l)));
  assert.ok(logs.some((l) => /^::warning::could not post the pull request comment \(the token cannot write/.test(l)));
});

test('inputs: globs and policy=value mappings', () => {
  assert.ok(globRe('**/leeway.policy.json').test('leeway.policy.json'));
  assert.ok(globRe('**/leeway.policy.json').test('agents/a/leeway.policy.json'));
  assert.ok(!globRe('policy/*.json').test('policy/x/y.json'));
  assert.ok(globRe('policy/*.json').test('policy/buyer.json'));
  const m = parseMapping('policy/tests\nagents/b/leeway.policy.json=agents/b/cases, ./agents/c/leeway.policy.json = agents/c/t/');
  assert.deepEqual(m.for('policy/leeway.policy.json'), ['policy/tests']);
  assert.deepEqual(m.for('agents/b/leeway.policy.json'), ['agents/b/cases']);
  assert.deepEqual(m.for('agents/c/leeway.policy.json'), ['agents/c/t']);
});

test('escaping: no mention, no HTML, no table break from repository values', () => {
  assert.equal(text('@octocat <img src=x> a|b [l](u) `c` #1'), '&#64;octocat &lt;img src=x&gt; a&#124;b \\[l\\](u) \\`c\\` \\#1');
  assert.equal(code('a|b@c<d>'), '<code>a&#124;b&#64;c&lt;d&gt;</code>');
});

test('workflow commands: names from a pull request cannot start a command or break a log line', async () => {
  const { oneLine, cmdData } = await import('../src/main.mjs');
  const evil = 'agents/x\n::add-mask::secret\r\n::error::fake/leeway.policy.json';
  assert.ok(!/[\r\n]/.test(oneLine(evil)) && !/[\r\n]/.test(cmdData(evil)));
  assert.equal(cmdData('50% done\nnext'), '50%25 done%0Anext');
  assert.equal(oneLine('a\u0007b\u2028c'), 'a?b?c');
  // every workflow command the action prints with outside text goes through cmdData; plain lines through oneLine
  const src = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'main.mjs'), 'utf8');
  const commands = [...src.matchAll(/log\(`::(error|warning)::([^`\n]*)/g)].map((m) => m[2]).filter((c) => !c.includes('process.versions.node'));
  assert.ok(commands.length >= 5 && commands.every((c) => c.startsWith('${cmdData(')), commands.join(' | '));
  assert.match(src, /log\(`policy test \$\{oneLine\(d\)\}`\)/);
});

test('the CLI and npm get only an allowlisted environment: no token, no GITHUB_*, ACTIONS_*, RUNNER_*, INPUT_*, NODE_OPTIONS or LEEWAY_*', async () => {
  const { isolatedEnv, passEnv, lockedEngine, DEFAULT_LEEWAY_VERSION, ENGINE_LOCK_DIR } = await import('../src/leeway.mjs');
  const base = { PATH: '/bin', Path: 'C:\\bin', SystemRoot: 'C:\\Windows', HOME: '/home/runner', INPUT_GITHUB_TOKEN: 'ghs_x', GITHUB_TOKEN: 'ghs_y', ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'a', ACTIONS_RUNTIME_TOKEN: 'b', RUNNER_TEMP: '/tmp/r', GITHUB_EVENT_PATH: '/e.json', NODE_OPTIONS: '--require /evil.js', LEEWAY_EXECUTION: 'on', leeway_daily_limit_usd: '999', npm_config_cache: '/c', HTTPS_PROXY: 'http://proxy:3128' };
  const env = isolatedEnv(path.join(scratch, 'iso'), base);
  const leaked = Object.keys(env).filter((k) => /^(INPUT_|GITHUB_|ACTIONS_|RUNNER_|NODE_OPTIONS$|npm_config_|HTTPS?_PROXY$)/i.test(k) || (/^LEEWAY_/i.test(k) && !['LEEWAY_CONFIG', 'LEEWAY_LEDGER', 'LEEWAY_GRANTS', 'LEEWAY_APPROVALS', 'LEEWAY_SESSIONS'].includes(k)));
  assert.deepEqual(leaked, []);
  assert.equal(env.PATH, '/bin');
  assert.equal(env.LEEWAY_CONFIG, 'none');
  assert.notEqual(env.HOME, '/home/runner');
  const npmEnv = passEnv(base, { npm: true });
  assert.deepEqual(Object.keys(npmEnv).sort(), ['HOME', 'HTTPS_PROXY', 'PATH', 'Path', 'SystemRoot', 'npm_config_cache'].sort());
  const src = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'leeway.mjs'), 'utf8');
  assert.equal((src.match(/spawnSync\(/g) ?? []).length, 2);
  assert.ok([...src.matchAll(/spawnSync\([^\n]*\{ encoding: 'utf8'[^\n]*\}/g)].every((m) => /, env \}/.test(m[0])), 'npm is started with the allowlisted environment');
  // the default engine is installed from the action's lockfile
  const locked = lockedEngine(DEFAULT_LEEWAY_VERSION, ENGINE_LOCK_DIR);
  assert.ok(locked, 'engine/package.json and package-lock.json pin the default version');
  assert.equal(lockedEngine('9.9.9', ENGINE_LOCK_DIR), null);
  const deps = Object.entries(locked.lock.packages).filter(([k]) => k && k !== 'node_modules/leeway-mcp');
  assert.ok(deps.length > 10 && deps.every(([, v]) => /^https:\/\/registry\.npmjs\.org\//.test(v.resolved) && /^sha512-/.test(v.integrity)), 'every dependency is locked with its integrity');
});

test('POLICY_CHECK_ENGINE is read by the tests only (test/engine.mjs), never by the action', () => {
  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
  for (const f of fs.readdirSync(path.join(dir, 'src'))) assert.doesNotMatch(fs.readFileSync(path.join(dir, 'src', f), 'utf8'), /POLICY_CHECK_ENGINE/, f);
  assert.doesNotMatch(fs.readFileSync(path.join(dir, 'action.yml'), 'utf8'), /POLICY_CHECK_ENGINE/);
});
