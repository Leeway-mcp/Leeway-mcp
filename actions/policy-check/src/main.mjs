#!/usr/bin/env node
// Leeway policy check: a GitHub Action (and a local dry run) for teams that keep their agent's leeway.policy.json in a
// repository. For every policy file a pull request changes (or whose case files or ledger it changes) it runs
// `leeway-mcp policy check` on both versions, compares their canonical forms rule by rule (diff.mjs), runs
// `policy test` on the case files and, with a ledger, `policy replay` before and after. It posts one comment (updated
// on every run) and fails when the change loosens spending and the pull request lacks the approval label.
//
// In a workflow: inputs come from INPUT_* (action.yml). Locally:
//   node actions/policy-check/src/main.mjs --dry-run --base main [--head <ref>] [--leeway-command "node server/src/index.js"]
//     [--policy-files <globs>] [--tests <dirs>] [--ledger <file>] [--label <name>] [--labels a,b] [--out <file>]
// prints the comment body instead of posting it (head: the working tree unless --head names a commit).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { diffPolicies, RANK } from './diff.mjs';
import { renderComment } from './comment.mjs';
import { github } from './github.mjs';
import { isolatedEnv, installLeeway, leewayRunner, DEFAULT_LEEWAY_VERSION } from './leeway.mjs';

const DEFAULT_LABEL = 'policy-loosen-approved';

// Names from the pull request (file and folder names, API messages) reach the log. A log line is parsed by the runner
// for workflow commands (::error::, ::add-mask::, ::stop-commands:: ...), so: a plain line gets its control characters
// replaced (no new line can start inside it), and the message of a command is encoded the way GitHub decodes it.
/** One log line holding untrusted text: control characters (CR and LF among them) replaced with "?". */
export const oneLine = (s) => String(s).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, '?');
/** The message of a workflow command (::error::<message>): %, CR and LF encoded, other control characters replaced. */
export const cmdData = (s) => oneLine(String(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A'));
/** True when a path from the repository holds a control character (refused: it cannot be shown safely). */
const hasControl = (p) => /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(p);
const MAX_EXAMPLES = 15;

/* ---------------- inputs ---------------- */
export function parseArgs(argv) {
  const o = { dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') o.dryRun = true;
    else if (a.startsWith('--')) o[a.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = argv[++i] ?? '';
  }
  return o;
}
function readInputs(env, args) {
  // action.yml passes INPUT_POLICY_FILES and so on: no hyphens, which not every shell passes on to its children
  const input = (name, def = '') => { const v = env[`INPUT_${name.toUpperCase().replace(/[ -]/g, '_')}`]; return v != null && v !== '' ? v : def; };
  const pick = (arg, name, def) => (args[arg] != null ? args[arg] : input(name, def));
  const bool = (v) => !['false', '0', 'no', 'off', ''].includes(String(v).trim().toLowerCase());
  return {
    dryRun: args.dryRun,
    policyFiles: pick('policyFiles', 'policy-files', '**/leeway.policy.json'),
    tests: pick('tests', 'tests', ''),
    ledger: pick('ledger', 'ledger', ''),
    replaySince: pick('replaySince', 'replay-since', ''),
    label: pick('label', 'label', DEFAULT_LABEL).trim() || DEFAULT_LABEL,
    leewayVersion: pick('leewayVersion', 'leeway-version', DEFAULT_LEEWAY_VERSION).trim() || DEFAULT_LEEWAY_VERSION,
    leewayCommand: pick('leewayCommand', 'leeway-command', '').trim(),
    comment: bool(pick('comment', 'comment', 'true')),
    failOnLoosen: bool(pick('failOnLoosen', 'fail-on-loosen', 'true')),
    requireTests: bool(pick('requireTests', 'require-tests', 'false')),
    commentKey: pick('commentKey', 'comment-key', 'default').trim() || 'default',
    base: pick('base', 'base-ref', ''),
    head: args.head ?? '',
    labels: args.labels != null ? args.labels.split(',').map((s) => s.trim()).filter(Boolean) : null,
    out: args.out ?? '',
    repoDir: path.resolve(args.repoDir ?? env.GITHUB_WORKSPACE ?? process.cwd()),
    token: env.INPUT_GITHUB_TOKEN || env.GITHUB_TOKEN || '',
  };
}

/** Newline- or comma-separated entries; `policy=value` entries apply to that policy file only. */
export function parseMapping(s) {
  const all = [], byPolicy = new Map();
  for (const raw of String(s).split(/[\n,]/)) {
    const e = raw.trim();
    if (!e || e.startsWith('#')) continue;
    const i = e.indexOf('=');
    if (i > 0) { const k = posix(e.slice(0, i).trim()); byPolicy.set(k, [...(byPolicy.get(k) ?? []), posix(e.slice(i + 1).trim())]); } else all.push(posix(e));
  }
  return { all, byPolicy, for: (p) => (byPolicy.has(p) ? byPolicy.get(p) : all) };
}
const posix = (p) => p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');

/** A glob (`**`, `*`, `?`) as a regular expression over repository paths. */
export function globRe(g) {
  let re = '';
  const s = posix(g.trim());
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '*' && s[i + 1] === '*') { if (s[i + 2] === '/') { re += '(?:.*/)?'; i += 2; } else { re += '.*'; i++; } }
    else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

/* ---------------- git ---------------- */
function git(repoDir, args, { allowFail = false, buffer = false } = {}) {
  const r = spawnSync('git', args, { cwd: repoDir, encoding: buffer ? 'buffer' : 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0 && !allowFail) throw new Error(`git ${args.join(' ')} failed: ${String(r.stderr).trim()}`);
  return r.status === 0 ? r.stdout : null;
}
const SHA_RE = /^[0-9a-f]{40}$/;
function resolveCommit(repoDir, ref, { log }) {
  let sha = git(repoDir, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { allowFail: true })?.trim();
  if (!sha && SHA_RE.test(ref)) {
    log(`fetching base commit ${oneLine(ref)}`);
    git(repoDir, ['fetch', '--no-tags', '--depth=1', 'origin', ref], { allowFail: true });
    sha = git(repoDir, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { allowFail: true })?.trim();
  }
  if (!sha) throw new Error(`base ${ref} is not a commit in this checkout (use actions/checkout, or set base-ref)`);
  return sha;
}
/** The first parent of a merge commit, read from the raw object (a shallow checkout hides parents from rev-parse). */
function mergeBase(repoDir, sha) {
  const raw = git(repoDir, ['cat-file', '-p', sha], { allowFail: true }) ?? '';
  const parents = [...raw.split('\n\n')[0].matchAll(/^parent ([0-9a-f]{40})$/gm)].map((m) => m[1]);
  return parents.length === 2 ? parents[0] : null;
}
const splitZ = (s) => (s ? s.split('\0').filter(Boolean) : []);
const gitFile = (repoDir, sha, p) => git(repoDir, ['show', `${sha}:${p}`], { allowFail: true, buffer: true });

/* ---------------- the run ---------------- */
export async function run({ env = process.env, argv = process.argv.slice(2), log = (s) => console.log(s), fetchImpl } = {}) {
  const args = parseArgs(argv);
  const inp = readInputs(env, args);
  const repo = inp.repoDir;
  const event = env.GITHUB_EVENT_PATH && fs.existsSync(env.GITHUB_EVENT_PATH) ? JSON.parse(fs.readFileSync(env.GITHUB_EVENT_PATH, 'utf8')) : {};
  const pr = event.pull_request ?? null;
  const tmpRoot = fs.mkdtempSync(path.join(env.RUNNER_TEMP || os.tmpdir(), 'leeway-policy-check-'));
  try {
    // base and head
    let headSha = inp.head ? resolveCommit(repo, inp.head, { log }) : git(repo, ['rev-parse', 'HEAD']).trim();
    let baseRef = inp.base || (pr ? pr.base.sha : env.GITHUB_EVENT_NAME === 'push' && event.before && !/^0+$/.test(event.before) ? event.before : '');
    if (!baseRef) throw new Error('no base to compare with: run on a pull_request event, or set base-ref (locally: --base <ref>)');
    if (pr && !inp.base && !inp.head) { const mb = mergeBase(repo, headSha); if (mb) baseRef = mb; } // the merge commit's base side
    const baseSha = resolveCommit(repo, baseRef, { log });

    // which files changed (head: a commit, or the working tree with untracked files)
    const changed = new Set(inp.head
      ? splitZ(git(repo, ['diff', '--name-only', '--no-renames', '-z', baseSha, headSha]))
      : [...splitZ(git(repo, ['diff', '--name-only', '--no-renames', '-z', baseSha])), ...splitZ(git(repo, ['ls-files', '-z', '--others', '--exclude-standard']))]);
    const headFiles = inp.head ? splitZ(git(repo, ['ls-tree', '-r', '--name-only', '-z', headSha])) : [...splitZ(git(repo, ['ls-files', '-z'])), ...splitZ(git(repo, ['ls-files', '-z', '--others', '--exclude-standard']))].filter((f) => fs.existsSync(path.join(repo, f)));
    const baseFiles = splitZ(git(repo, ['ls-tree', '-r', '--name-only', '-z', baseSha]));
    const patterns = String(inp.policyFiles).split(/[\n,]/).map((s) => s.trim()).filter(Boolean).map(globRe);
    const isPolicy = (f) => patterns.some((re) => re.test(f));
    const tests = parseMapping(inp.tests), ledgers = parseMapping(inp.ledger);
    const all = [...new Set([...headFiles, ...baseFiles].filter(isPolicy))].sort();
    const testDirsFor = (p) => {
      const listed = tests.for(p);
      const dirs = listed.length ? listed : [`${path.posix.dirname(p) === '.' ? '' : `${path.posix.dirname(p)}/`}policy-tests/*`, `${path.posix.dirname(p) === '.' ? '' : `${path.posix.dirname(p)}/`}policy-tests`];
      const out = [];
      for (const d of dirs) {
        const expand = d.endsWith('/*') ? (() => { const parent = path.join(repo, d.slice(0, -2)); return fs.existsSync(parent) && fs.statSync(parent).isDirectory() ? fs.readdirSync(parent).sort().map((n) => `${d.slice(0, -2)}/${n}`) : []; })() : [d];
        for (const x of expand) {
          const full = path.join(repo, x);
          if (fs.existsSync(full) && fs.statSync(full).isDirectory() && fs.readdirSync(full).some((f) => f.endsWith('.json') && f !== 'leeway.policy.json')) out.push(x);
        }
      }
      return { dirs: [...new Set(out)], listed: listed.length > 0 };
    };
    const touches = (p) => changed.has(p) || testDirsFor(p).dirs.some((d) => [...changed].some((f) => f.startsWith(`${d}/`))) || ledgers.for(p).some((l) => changed.has(l));
    // a policy file whose name holds a control character is not checked: it is a failure, named safely
    const badNames = all.filter(hasControl);
    const selected = all.filter((p) => !hasControl(p)).filter(touches);
    log(`base ${baseSha.slice(0, 12)} · head ${inp.head ? headSha.slice(0, 12) : 'working tree'} · ${selected.length} of ${all.length} policy file(s) affected`);

    // the CLI
    const lenv = isolatedEnv(path.join(tmpRoot, 'leeway'), env);
    let command, leewayVersion;
    if (inp.leewayCommand) {
      // a JSON array (["node", "/path with spaces/index.js"]) or words separated by spaces
      const words = inp.leewayCommand.startsWith('[') ? JSON.parse(inp.leewayCommand) : inp.leewayCommand.split(/\s+/);
      command = words.map((x, i) => (i === 0 && x === 'node' ? process.execPath : i > 0 && !x.startsWith('-') && fs.existsSync(path.resolve(repo, x)) ? path.resolve(repo, x) : x));
    } else if (selected.length) ({ command, version: leewayVersion } = installLeeway(inp.leewayVersion, tmpRoot, { log }));
    const cli = command ? leewayRunner(command, lenv, { cwd: tmpRoot }) : null;
    if (cli && !leewayVersion) leewayVersion = await cli.version();

    // every affected policy file
    const policies = [];
    // the copies live in the CLI's own home folder (the loader warns about a policy file outside the user's profile)
    const copyTo = (side, p, buf) => { const f = path.join(lenv.HOME, 'policies', side, ...p.split('/')); fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 }); fs.writeFileSync(f, buf, { mode: 0o600 }); return f; };
    for (const p of selected) {
      const baseBuf = baseFiles.includes(p) ? gitFile(repo, baseSha, p) : null;
      const headBuf = inp.head ? (headFiles.includes(p) ? gitFile(repo, headSha, p) : null) : fs.existsSync(path.join(repo, p)) ? fs.readFileSync(path.join(repo, p)) : null;
      const status = !baseBuf ? 'added' : !headBuf ? 'deleted' : baseBuf.equals(headBuf) ? 'unchanged' : 'modified';
      const baseFile = baseBuf && copyTo('base', p, baseBuf), headFile = headBuf && copyTo('head', p, headBuf);
      const [base, head] = await Promise.all([baseFile ? cli.check(baseFile, `${p} (base)`) : null, headFile ? cli.check(headFile, p) : null]);
      const diff = head && !head.ok ? null : diffPolicies(base?.ok ? base.doc : null, head?.doc ?? null);
      // a base version this engine refuses is compared as a file without rules (the comment says so)
      if (diff && base && !base.ok) for (const f of diff.findings) if (f.rule == null && f.text === 'new policy file') f.text = 'the base version does not pass policy check: compared as a file without rules';
      const entry = { path: p, status, base, head, diff, tests: [], testsNote: null, replay: null };
      // policy test
      if (head?.ok) {
        const { dirs, listed } = testDirsFor(p);
        for (const d of dirs) { log(`policy test ${oneLine(d)}`); entry.tests.push({ dir: d, ...(await cli.test(path.join(repo, d), headFile, p)) }); }
        if (!dirs.length) entry.testsNote = listed ? `none of the case directories set for this file exist or hold *.json cases (${tests.for(p).join(', ')})` : `no case files found (looked in ${path.posix.dirname(p) === '.' ? '' : `${path.posix.dirname(p)}/`}policy-tests/); set the tests input to run policy test`;
      }
      // policy replay, before and after
      const ledger = ledgers.for(p)[0];
      if (ledger && head?.ok !== false) entry.replay = await replayBoth(cli, { ledger, repo, baseFile: base?.ok ? baseFile : null, headFile: head?.ok ? headFile : null, since: inp.replaySince || null, p });
      policies.push(entry);
    }

    // labels: the pull request's labels now (a re-run after labelling sees the new label)
    let labels = inp.labels ?? [];
    const repoName = env.GITHUB_REPOSITORY;
    const gh = inp.token && repoName && pr && !inp.dryRun ? github({ token: inp.token, api: env.GITHUB_API_URL || 'https://api.github.com', repo: repoName, fetchImpl }) : null;
    if (!inp.labels && pr) {
      labels = (pr.labels ?? []).map((l) => l.name);
      if (gh) { try { labels = await gh.labels(pr.number); } catch (e) { log(`::warning::${cmdData(`could not read the pull request's labels (${e.message.split('\n')[0]}); using the event's`)}`); } }
    }
    const labelled = labels.includes(inp.label);

    // the verdict
    const failures = badNames.map((p) => `a policy file name holds a control character, not checked: ${JSON.stringify(p)}`);
    for (const p of policies) {
      if (p.head && !p.head.ok) failures.push(`${p.path}: policy check failed`);
      for (const t of p.tests) if (t.status !== 0) failures.push(`${p.path}: policy test ${t.dir} ${t.status === 1 ? `has ${t.failed} mismatch(es)` : 'has invalid cases or policy'}`);
      if (inp.requireTests && p.head?.ok && !p.tests.length) failures.push(`${p.path}: no policy test cases (require-tests is on)`);
    }
    const loosens = policies.some((p) => p.diff?.loosens), tightens = policies.some((p) => p.diff?.tightens);
    const result = !policies.length && !failures.length ? 'no-change' : failures.length ? 'failed' : loosens && !labelled && inp.failOnLoosen && (pr || inp.dryRun) ? 'blocked' : loosens && labelled ? 'approved' : 'pass';
    const notes = [];
    if (loosens && !labelled && !inp.failOnLoosen) notes.push(`fail-on-loosen is off: this check reports the loosening but does not fail.`);
    if (!pr && !inp.dryRun && loosens) notes.push('not a pull request: the loosening is reported, the label is not checked.');
    const report = { marker: `<!-- leeway-policy-check:${inp.commentKey} -->`, label: inp.label, labelled, result, failures, leewayVersion, baseSha, headSha, worktree: !inp.head && inp.dryRun, policies, notes };
    const body = renderComment(report);

    // output: comment, job summary, step outputs
    let commentUrl = '';
    if (inp.dryRun) {
      if (inp.out) fs.writeFileSync(inp.out, body);
      if (env.GITHUB_ACTIONS === 'true') logUntrusted(log, body); else log(body);
    } else {
      if (env.GITHUB_STEP_SUMMARY) fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `${body}\n`);
      if (gh && inp.comment) {
        // no comment for a pull request that never touched a policy file, unless one exists from an earlier run
        try {
          if (policies.length || (await gh.findComment(pr.number, report.marker))) { const c = await gh.upsertComment(pr.number, report.marker, body); commentUrl = c.url; log(`${c.updated ? 'updated' : 'posted'} ${oneLine(c.url)}`); }
        } catch (e) { log(`::warning::${cmdData(`could not post the pull request comment (${e.status === 403 ? 'the token cannot write: a pull request from a fork gets a read-only GITHUB_TOKEN; the report is in the job summary' : e.message.split('\n')[0]})`)}`); }
      }
      logUntrusted(log, body);
    }
    setOutputs(env, { result, loosens: String(loosens), tightens: String(tightens), 'comment-url': commentUrl, 'policy-files': selected.join('\n') });
    if (result === 'failed') log(`::error::${cmdData(`Leeway policy check failed: ${failures.join('; ')}`)}`);
    if (result === 'blocked') log(`::error::${cmdData(`This change loosens spending in ${policies.filter((p) => p.diff?.loosens).map((p) => p.path).join(', ')}. Add the "${inp.label}" label once a reviewer accepts it.`)}`);
    return { code: result === 'failed' || result === 'blocked' ? 1 : 0, result, body, report };
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

/** `policy replay` of one ledger under the base and the head file, and the spends whose decision changed. */
async function replayBoth(cli, { ledger, repo, baseFile, headFile, since, p }) {
  const full = path.join(repo, ledger);
  if (!fs.existsSync(full)) return { ledger, error: `${ledger} does not exist in the checkout` };
  const runOne = (f, label) => (f ? cli.replay(f, full, { since, label }) : null);
  const [b, h] = await Promise.all([runOne(baseFile, `${p} (base)`), runOne(headFile, p)]);
  for (const x of [b, h]) if (x && !x.ok) return { ledger, error: x.error };
  const ref = h ?? b;
  if (!ref) return { ledger, error: 'neither version passes policy check' };
  const none = { entries: ref.summary.entries, usd: ref.summary.usd, allow: ref.summary.entries, needs_approval: 0, deny: 0 }; // no file: the environment's decisions stand
  const before = new Map((b?.changed ?? []).map((r) => [r.seq, r])), after = new Map((h?.changed ?? []).map((r) => [r.seq, r]));
  let looser = 0, stricter = 0;
  const diffs = [];
  for (const seq of [...new Set([...before.keys(), ...after.keys()])].sort((x, y) => x - y)) {
    const db = before.get(seq)?.decision ?? 'allow', da = after.get(seq)?.decision ?? 'allow';
    if (db === da) continue;
    const r = after.get(seq) ?? before.get(seq);
    if (RANK[da] < RANK[db]) looser++; else stricter++;
    diffs.push({ seq, at: r.at, valueUsd: r.valueUsd, counterparty: r.counterparty, type: r.type, before: db, after: da, looser: RANK[da] < RANK[db] });
  }
  diffs.sort((x, y) => Number(y.looser) - Number(x.looser) || x.seq - y.seq);
  return { ledger, base: b?.summary ?? none, head: h?.summary ?? none, looser, stricter, examples: diffs.slice(0, MAX_EXAMPLES), more: Math.max(0, diffs.length - MAX_EXAMPLES), chainOk: Boolean(ref.ledger?.chain_ok) };
}

/** Logs text that comes from the pull request with workflow commands switched off, so a line cannot be read as one. */
function logUntrusted(log, s) {
  const token = crypto.randomBytes(16).toString('hex');
  log(`::stop-commands::${token}`);
  log(s);
  log(`::${token}::`);
}
function setOutputs(env, o) {
  if (!env.GITHUB_OUTPUT) return;
  const lines = [];
  for (const [k, v] of Object.entries(o)) {
    if (!String(v).includes('\n')) { lines.push(`${k}=${v}`); continue; }
    const d = `EOF_${crypto.randomBytes(8).toString('hex')}`;
    lines.push(`${k}<<${d}`, String(v), d);
  }
  fs.appendFileSync(env.GITHUB_OUTPUT, `${lines.join('\n')}\n`);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 18 || (major === 18 && minor < 17)) { console.log(`::error::Leeway policy check needs Node 18.17 or later (found ${process.versions.node}); set the node-version input`); process.exit(1); }
  run().then((r) => { process.exitCode = r.code; }, (e) => { console.log(`::error::${cmdData(`Leeway policy check: ${e.message}`)}`); process.exitCode = 1; });
}
