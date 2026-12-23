// `leeway-mcp scan`: which of your AI tools can spend your money? A local, offline, read-only report.
//
// It reads only the config files and skill folders listed in scan-core.js clientLocations (no disk crawl), plus the
// package.json of a node script that may be a Leeway source checkout (scan-core.js leewayCheckout) and, with --suggest,
// the gateway's upstreams.json files (gatewayUpstreams), and whether Leeway's own agent key file is there (leewayKeyFile:
// an lstat, never opened); it never opens a network connection, never writes a file, and never prints a secret: a key or seed phrase is shown as its
// kind, file, line and a fingerprint (4 + 4 hex characters of its SHA-256).
//
//   leeway-mcp scan [--json] [--project <dir> | --no-project] [--home <dir> --platform win32|darwin|linux]
//                   [--system-root <dir>] [--verbose]
//
//   leeway-mcp scan --repo <dir> [--format text|json|sarif] [--sarif <file> [--force]] [--fail-on <severity>]
//                   [--max-files <n>] [--max-seconds <n>] [--allow-incomplete]   (scan-repo.js: one repository folder, for CI)
//
//   leeway-mcp scan --suggest [--profile readonly|payments] [...]   (scan-suggest.js: a config diff, printed only)
//
// Exit code: 1 when a plain-text key, seed phrase or other secret was found (with --repo or --fail-on: a finding at or
// above the --fail-on severity), 2 on an error, 3 (--repo) when the scan is incomplete and nothing else failed (unless
// --allow-incomplete), 0 otherwise (`--suggest`: 0, or 2 on an error). `--sarif <file>` is the only option that writes a file.
import fs from 'node:fs';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { clientLocations, redact, makeRedactor, redactDeep, isNetworkPath, resolveLocal, MAX_CONFIG_BYTES, MAX_CLAUDE_JSON_BYTES } from './scan-core.js';
import { DOCS, FRONT_FIX, FRONT_TEXT, ORDER, SKILL_EXT, analyzeConfig, analyzeSkill, skillUnit, summarize } from './scan-analyze.js';
import { runRepoScan, REPO_DEFAULTS } from './scan-repo.js';
import { renderSarif } from './scan-sarif.js';
import { DIFF_KINDS, SUGGEST_PROFILES, renderSuggest } from './scan-suggest.js';
import { matchPreset } from './presets.js';

export { FRONT_FIX, FRONT_TEXT };
export const SCAN_VERSION = 1;
const MAX_SKILL_FILE_BYTES = 1024 * 1024;
const MAX_SKILL_FILES = 3000;
const MAX_SKILL_DEPTH = 4;

/**
 * The MCP spend firewall's upstreams as `--suggest` compares them with the client configs: name and the gateway preset
 * the server matches. From LEEWAY_UPSTREAMS_FILE, else <home>/.leeway-mcp/upstreams.json, and from the file each
 * enabled gateway entry names in its own env (LEEWAY_UPSTREAMS_FILE: an absolute path, or ~/ for <home>); read only,
 * signatures not checked (nothing here decides anything), any problem: none from that file.
 */
function gatewayUpstreams(home, servers = [], notChecked = []) {
  const own = String(process.env.LEEWAY_UPSTREAMS_FILE ?? '').trim() || (home ? path.join(home, '.leeway-mcp', 'upstreams.json') : null);
  const files = [own];
  for (const v of servers) {
    if (!v?.gateway || v.disabled || typeof v.upstreamsFile !== 'string') continue;
    const f = v.upstreamsFile.trim();
    // a network path named by a config (UNC, device or long-path prefix) is never opened: listed as not checked
    // (hands-on review of 1.8.0, P2-2)
    if (isNetworkPath(f)) { if (!notChecked.includes(f)) notChecked.push(f); continue; }
    if (/^~[\\/]/.test(f) && home) files.push(path.join(home, f.slice(2)));
    else if (path.isAbsolute(f) || /^[A-Za-z]:[\\/]/.test(f)) files.push(f);
  }
  const out = [];
  for (const f of [...new Set(files.filter(Boolean))].slice(0, 8)) {
    const r = readText(f, MAX_CONFIG_BYTES, home, f === own);
    if (r.status === 'network') { if (!notChecked.includes(f)) notChecked.push(f); continue; }
    if (r.status !== 'read') continue;
    try {
      const doc = JSON.parse(r.text);
      out.push(...(Array.isArray(doc?.upstreams) ? doc.upstreams : []).slice(0, 16).filter((e) => typeof e?.name === 'string' && /^[a-z0-9][a-z0-9-]{0,31}$/.test(e.name)).map((e) => ({
        name: e.name,
        preset: matchPreset({ command: typeof e.command === 'string' ? e.command : '', args: Array.isArray(e.args) ? e.args.filter((a) => typeof a === 'string') : [], url: typeof e.url === 'string' ? e.url : null }) ?? (/^preset ([a-z0-9-]{1,48})$/.exec(String(e.description ?? ''))?.[1] ?? null),
      })));
    } catch { /* not JSON: none from this file */ }
  }
  return out;
}

/* ------------------------------------------------------------------ reading (read-only, bounded) */
const shownPath = (p) => String(p).replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, ' ').slice(0, 200);
// A symlinked config file is followed (dotfile managers link them), but only hop by hop: every part of the path is
// lstat-ed and each link read itself (resolveLocal) from `base` (the home or project folder the scan was given) down,
// so the OS never follows a link, and a hop to a network path stops it ('network': not read; hands-on review 180b,
// P2-A). `trusted`: the path itself comes from the user's environment (a client's config path, the home or AppData
// folder, which may be redirected to a share), not from a config. Then stat and one read with flag 'r' of the path it
// leads to; a directory, a device or a file over the size cap is not read.
function readText(p, maxBytes, base = null, trusted = false) {
  const res = resolveLocal(p, { base, trusted });
  if (res.status === 'network') return { status: 'network', error: `a link to a network path (${shownPath(res.target)}), not followed`, target: res.target };
  if (res.status === 'missing') return { status: 'missing' };
  if (res.status !== 'ok') return { status: 'error', error: res.status === 'loop' ? 'a loop of links' : res.error };
  let st;
  try { st = fs.statSync(res.real); } catch (e) { return { status: e.code === 'ENOENT' || e.code === 'ENOTDIR' ? 'missing' : 'error', error: e.code || e.message }; }
  if (!st.isFile()) return { status: 'error', error: 'not a regular file' };
  if (st.size > maxBytes) return { status: 'too-large', error: `larger than ${Math.round(maxBytes / 1048576)} MB` };
  try { return { status: 'read', text: fs.readFileSync(res.real, { encoding: 'utf8', flag: 'r' }), linked: res.linked }; } catch (e) { return { status: 'error', error: e.code || e.message }; }
}

// The files of a skill folder: depth-limited, no symlinked folder below the top level, text files only. Each is
// { path (as shown: under the skill folder), real (where it is: no link in it) }. A link on the way (the skill folder
// itself, or a linked folder or file directly under it) is read hop by hop (resolveLocal): one that leads to a network
// path is not followed and is listed in `network` (hands-on review 180b, P2-A).
function listSkillFiles(root, budget, base = null, network = []) {
  const files = [];
  const top = resolveLocal(root, { base, trusted: true });
  if (top.status === 'network') { network.push({ path: root, target: top.target }); return null; }
  if (top.status !== 'ok') return null;
  let rootSt;
  try { rootSt = fs.statSync(top.real); } catch { return null; }
  if (!rootSt.isDirectory()) return null;
  const walk = (dir, shown, depth) => {
    if (depth > MAX_SKILL_DEPTH || budget.left <= 0) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      if (budget.left <= 0) { budget.truncated = true; return; }
      const p = path.join(dir, e.name), q = path.join(shown, e.name);
      if (e.name === 'node_modules' || e.name === '.git' || e.name === '__pycache__') continue;
      if (e.isSymbolicLink()) {
        // a linked skill folder directly under the root is followed once (skills are often linked from a repo)
        if (depth !== 0) continue;
        const r = resolveLocal(p, { base: top.real });
        if (r.status === 'network') { network.push({ path: q, target: r.target }); continue; }
        if (r.status !== 'ok') continue;
        let st; try { st = fs.statSync(r.real); } catch { continue; }
        if (st.isDirectory()) walk(r.real, q, depth + 1);
        else if (st.isFile() && SKILL_EXT.has(path.extname(e.name).toLowerCase())) { files.push({ path: q, real: r.real }); budget.left--; }
      } else if (e.isDirectory()) walk(p, q, depth + 1);
      else if (e.isFile() && SKILL_EXT.has(path.extname(e.name).toLowerCase())) { files.push({ path: q, real: p }); budget.left--; }
    }
  };
  walk(top.real, root, 0);
  return files;
}

/**
 * LW406: Leeway's own agent key in its default plain file, <home>/.leeway-mcp/agent-key.json. Only whether it is there:
 * each part of the path is lstat-ed (resolveLocal: a link to a network path is not followed); the file is never opened.
 * agent-key.keystore.json next to it means the key was put in the OS keystore and the plain file stayed behind.
 */
function leewayKeyFile(home) {
  const dir = path.join(home, '.leeway-mcp');
  const isFile = (p) => {
    const r = resolveLocal(p, { base: home, trusted: true });
    if (r.status !== 'ok') return false;
    try { return fs.lstatSync(r.real).isFile(); } catch { return false; }
  };
  const file = path.join(dir, 'agent-key.json');
  if (!isFile(file)) return [];
  const imported = isFile(path.join(dir, 'agent-key.keystore.json'));
  const keystoreDocs = DOCS.replace(/SCAN\.md$/, 'KEYSTORE.md');
  return [{
    severity: 'low', kind: 'leeway-agent-key-file', client: 'leeway', file, line: null,
    title: imported ? 'Leeway agent key left in a plain file after the keystore import' : 'Leeway agent key in a plain file',
    what: imported
      ? "Leeway's agent key was put in the OS keystore (agent-key.keystore.json is next to it), but the plain key file is still there: anything that reads your files (backups, sync tools, an agent with file access) can copy the key. The file was not opened."
      : "Leeway's agent wallet key is in a plain JSON file (made by `leeway-mcp init-wallet`): anything that reads your files (backups, sync tools, an agent with file access) can copy it and sign without Leeway. The file was not opened.",
    fix: imported
      ? 'Check the keystore entry with `leeway-mcp key status`, then delete the file (or run `leeway-mcp key import --from-file <it> --delete-source`).'
      : `Move it into the OS keystore (Windows DPAPI, macOS Keychain, Linux Secret Service): \`leeway-mcp key import --from-file <it> --delete-source\`, then set LEEWAY_AGENT_KEY_STORE=os in Leeway's client config env (${keystoreDocs}). Hygiene, not a boundary: run Leeway as its own OS user or in a container to keep the key from an agent running as you.`,
  }];
}

/* ------------------------------------------------------------------ the scan */
/**
 * @param {{home?: string, platform?: string, project?: string|null, systemRoot?: string|null, env?: object, fixture?: boolean, now?: Date, keepText?: boolean}} o
 * @returns {object} the report (no secret values in it; `_secrets` is a non-enumerable list used only for redaction; with
 *   keepText, `_texts` is a non-enumerable map of config path to text, for `--suggest`)
 */
export function runScan(o = {}) {
  const fixture = Boolean(o.fixture ?? o.home);
  const home = path.resolve(o.home ?? os.homedir());
  const platform = o.platform ?? process.platform;
  if (!['win32', 'darwin', 'linux'].includes(platform)) throw new Error(`unsupported platform "${platform}" (win32, darwin or linux)`);
  const project = o.project === null ? null : path.resolve(o.project ?? process.cwd());
  const loc = clientLocations({ platform, home, env: o.env ?? process.env, project, systemRoot: o.systemRoot ?? null, fixture });
  const secrets = new Set();
  const seen = new Map();
  const findings = [];
  const files = [];
  const servers = [];
  const skillsOut = [];
  const add = (f) => findings.push(f);
  const notRead = []; // config and skill files found and not read: the report says it is incomplete
  const texts = new Map(); // with keepText: the text of the configs `--suggest` can change, for the diff it prints

  // the folder a path is under (the project's first: it may sit inside the home folder): links are read from there down
  const baseFor = (p) => [project, home].find((b) => b && (() => { const rel = path.relative(b, p); return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel)); })()) ?? null;
  const networkNote = (client, p, target, what) => add({ severity: 'info', kind: 'path-not-checked', client, file: p, line: null, title: 'Path not checked (network path)', what: `This ${what} is a link that leads to a network path (${shownPath(target)}): the scan never follows one (it would connect to that host and send your credentials), so it was not read, anything in it is not covered, and the scan is incomplete.`, fix: 'Keep MCP configs and skills on a local disk; a link to a network path that you did not make is a warning sign.' });

  for (const c of loc.configs) {
    const r = readText(c.path, c.kind === 'claude-json' ? MAX_CLAUDE_JSON_BYTES : MAX_CONFIG_BYTES, baseFor(c.path), true);
    const file = { client: c.client, path: c.path, scope: c.scope, kind: c.kind, status: r.status === 'network' ? 'error' : r.status, servers: 0 };
    if (r.linked) file.symlink = true;
    files.push(file);
    if (r.status === 'missing') continue;
    if (r.status === 'network') { file.error = r.error; notRead.push(c.path); networkNote(c.client, c.path, r.target, 'config file'); continue; }
    if (r.status !== 'read') { file.error = r.error; notRead.push(c.path); add({ severity: 'info', kind: 'unreadable', client: c.client, file: c.path, line: null, title: 'Config file not read', what: `${r.error}: this file was skipped, so anything in it is not covered by this report.`, fix: 'Check the file by hand.' }); continue; }
    analyzeConfig(c, r.text, { secrets, seen, add, servers, file });
    if (o.keepText && DIFF_KINDS.has(c.kind)) texts.set(c.path, r.text);
  }

  for (const f of leewayKeyFile(home)) add(f);

  const budget = { left: MAX_SKILL_FILES, truncated: false };
  for (const s of loc.skills) {
    const network = [];
    const list = listSkillFiles(s.path, budget, baseFor(s.path), network);
    for (const n of network) { notRead.push(n.path); networkNote(s.client, n.path, n.target, n.path === s.path ? 'skill folder' : 'skill'); }
    if (!list) continue;
    const entry = { client: s.client, path: s.path, scope: s.scope, kind: s.kind, files: list.length, flagged: 0 };
    skillsOut.push(entry);
    for (const { path: f, real } of list) {
      const r = readText(real, MAX_SKILL_FILE_BYTES, baseFor(real), true); // a path the walk above reached hop by hop
      if (r.status !== 'read') { notRead.push(f); add({ severity: 'info', kind: 'unreadable', client: s.client, file: f, line: null, title: 'Skill file not read', what: `${r.error}: this skill file was skipped, so anything in it is not covered by this report.`, fix: 'Check the file by hand.' }); continue; }
      analyzeSkill(s, f, skillUnit(s.path, f), r.text, { secrets, seen, add, entry });
    }
  }
  if (budget.truncated) add({ severity: 'info', kind: 'skills-truncated', client: null, file: null, line: null, title: 'Skill scan stopped early', what: `More than ${MAX_SKILL_FILES} files in skill folders: the rest were not read.`, fix: 'Scan a smaller set with --project, or check the remaining skill folders by hand.' });

  const read = files.filter((f) => f.status !== 'missing');
  const summary = summarize({ findings, servers, read, skills: skillsOut });
  const incomplete = [...(notRead.length ? [`${notRead.length} config or skill file${notRead.length > 1 ? 's' : ''} not read`] : []), ...(budget.truncated ? [`more than ${MAX_SKILL_FILES} skill files`] : [])];
  Object.assign(summary, { complete: incomplete.length === 0, incomplete });
  const report = {
    tool: 'leeway-mcp scan', version: SCAN_VERSION, generatedAt: (o.now ?? new Date()).toISOString(), platform, home, project,
    offline: true, readOnly: true, putLeewayInFront: FRONT_TEXT,
    summary,
    findings, servers, files: read, skills: skillsOut,
    checked: files.map((f) => f.path), // every path this scan looked at (missing ones included)
    note: 'Heuristic: it reads what configs say, not what servers do. Nothing was sent over the network and no file was changed.',
  };
  Object.defineProperty(report, '_secrets', { value: secrets, enumerable: false });
  if (o.keepText) Object.defineProperty(report, '_texts', { value: texts, enumerable: false });
  return report;
}

/* ------------------------------------------------------------------ output */
const SEV = { critical: 'CRITICAL', high: 'HIGH    ', medium: 'MEDIUM  ', low: 'LOW     ', info: 'INFO    ' };
// Config and repository text (server names, file names, package names) is attacker-controlled. Each output line is
// built as one string: a line break inside a value becomes "?", so a name cannot start a new line; then no control or
// bidi character reaches the terminal, and a line that a CI runner would read as a workflow command (one that starts
// with "::", or holds the legacy "##[" marker) is defused.
const oneLine = (x) => String(x).replace(/[\r\n\u0085\u2028\u2029]/g, '?');
export const defuseCommands = (line) => line.replace(/^(\s*):(?=:)/, '$1: ').replace(/##\[/g, '# #[');
export function renderText(raw, { verbose = false } = {}) {
  // every value is redacted before the text is built, and the whole text once more at the end
  const R = makeRedactor(raw._secrets ?? []);
  const report = redactDeep(raw, R);
  const repo = report.mode === 'repo';
  const home = report.home;
  const tilde = (p) => (p && home && (p === home || p.startsWith(home + path.sep)) ? `~${p.slice(home.length)}` : p);
  const s = report.summary;
  const out = [];
  if (repo) {
    out.push(`Leeway scan · repository · offline, read-only · ${report.generatedAt.slice(0, 10)}`);
    out.push(`Repository ${report.repo}`);
    out.push('');
    out.push(`Read ${s.filesRead} file${s.filesRead === 1 ? '' : 's'}: ${s.configFiles ? `${s.configFiles} MCP client config${s.configFiles > 1 ? 's' : ''} (${s.clients.join(', ')})` : 'no MCP client config'}, ${s.skillFolders} skill / agent folder${s.skillFolders === 1 ? '' : 's'}.`);
  } else {
    out.push(`Leeway scan · offline, read-only · ${report.generatedAt.slice(0, 10)} · ${report.platform}`);
    out.push(`Home ${home}${report.project ? ` · project ${report.project}` : ''}`);
    out.push('');
    out.push(s.configFiles ? `Read ${s.configFiles} config file${s.configFiles > 1 ? 's' : ''} from ${s.clients.join(', ')}; ${s.skillFolders} skill / agent folder${s.skillFolders === 1 ? '' : 's'}.` : `No MCP config file found in the ${report.checked.length} known locations${s.skillFolders ? `; ${s.skillFolders} skill / agent folder${s.skillFolders === 1 ? '' : 's'}` : ''}.`);
  }
  out.push(`${s.servers} MCP server${s.servers === 1 ? '' : 's'} · ${s.canMoveMoney} can move money · ${s.plaintextSecrets} plain-text secret${s.plaintextSecrets === 1 ? '' : 's'} · ${s.withoutLimit} without a spending limit · ${s.flaggedSkills} skill warning${s.flaggedSkills === 1 ? '' : 's'}`);
  out.push(s.leeway.length ? `Leeway: ${s.leeway.map((l) => `${l.client} "${l.name}", profile ${l.profile}`).join('; ')}` : `Leeway: not configured in any ${repo ? 'MCP config of this repository' : 'client'}`);
  if (s.complete === false) out.push(`Incomplete: ${s.incomplete.join('; ')} (see below)`);
  const shown = report.findings.filter((f) => verbose || f.severity !== 'info' || ['leeway', 'parse-error', 'scan-incomplete', 'unreadable', 'skills-truncated', 'leeway-limit-unchecked', 'path-not-checked'].includes(f.kind));
  if (!shown.some((f) => f.severity !== 'info')) {
    if (s.complete === false) out.push('', 'Nothing found in the files that were read, but the scan is incomplete: what was not read is not covered (see below).');
    else out.push('', repo ? 'Nothing to report: no MCP server that can move money, no plain-text key, no skill that reads keys, no code that pays without a limit.' : 'Nothing to report: no server that can move money, no plain-text key, no skill that reads keys.');
  }
  if (shown.length) {
    out.push('');
    for (const f of shown) {
      out.push(`${SEV[f.severity]}  ${f.title}${f.ruleId && f.ruleId !== 'LW900' ? `  [${f.ruleId}]` : ''}`);
      if (f.file) out.push(`  file  ${tilde(f.file)}${f.line ? `, line ${f.line}` : ''}`);
      out.push(`  what  ${f.what}`);
      out.push(`  fix   ${f.fix}`);
      out.push('');
    }
  } else out.push('');
  if (report.servers.length) {
    out.push('Servers');
    const byFile = new Map();
    for (const v of report.servers) { if (!byFile.has(v.file)) byFile.set(v.file, []); byFile.get(v.file).push(v); }
    for (const [file, list] of byFile) {
      out.push(`  ${list[0].client} · ${tilde(file)}`);
      for (const v of list) {
        const what = v.leeway && !v.money ? `Leeway · profile ${v.leeway.profile}` : v.money ? `${v.money.level === 'heuristic' ? 'may move money' : 'can move money'}${v.limits.length ? '' : ' · no limit'}` : 'no money access seen';
        const keys = v.plaintextSecrets.length ? ` · ${v.plaintextSecrets.length} plain-text secret${v.plaintextSecrets.length > 1 ? 's' : ''}` : '';
        out.push(`    ${v.name.padEnd(18)} ${(v.package ?? v.host ?? v.transport).slice(0, 44).padEnd(44)} ${what}${keys}${v.disabled ? ' · disabled' : ''}`);
      }
    }
    out.push('');
  }
  if (verbose) { out.push(repo ? 'Read' : 'Checked'); for (const p of report.checked) out.push(`  ${tilde(p)}`); out.push(''); }
  if (report.findings.some((f) => f.fix.includes(FRONT_FIX))) out.push(FRONT_TEXT, '');
  out.push(`${report.note} Details: ${DOCS}`);
  const text = R(out.map(oneLine).join('\n')).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f‎‏‪-‮⁦-⁩]/g, '?');
  return text.split('\n').map(defuseCommands).join('\n') + '\n';
}
// JSON escapes every control character; "##[" (the runner's legacy command marker) is written as "##\u005b", the same
// JSON value. Every string value is redacted before serializing: a secret equal to a piece of JSON cannot break it.
export const renderJson = (report) => JSON.stringify(redactDeep(report, makeRedactor(report._secrets ?? [])), null, 2).replace(/##\[/g, '##\\u005b') + '\n';

/** leeway-mcp's own version, for the SARIF driver (read from its package.json, never from the scanned folder). */
export function toolVersion() {
  try { return JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version ?? null; } catch { return null; }
}

/* ------------------------------------------------------------------ CLI */
export const SCAN_USAGE = 'usage: leeway-mcp scan [--json] [--project <dir>|--no-project] [--home <dir>] [--platform win32|darwin|linux] [--system-root <dir>] [--verbose]\n       leeway-mcp scan --repo <dir> [--format text|json|sarif] [--sarif <file> [--force]] [--fail-on critical|high|medium|low|none] [--max-files <n>] [--max-seconds <n>] [--allow-incomplete] [--verbose]\n       leeway-mcp scan --suggest [--profile readonly|payments] [--project <dir>|--no-project] [--home <dir>] [--platform win32|darwin|linux] [--system-root <dir>]';
const SCAN_HELP = `${SCAN_USAGE}

Which of your AI tools can spend your money? Reads the MCP configs and skill folders of Claude Desktop, Claude Code,
Cursor, VS Code (and Insiders), GitHub Copilot, Windsurf, Devin Desktop, Cline, Zed and Codex, and reports servers
that can move money, plain-text keys and seed phrases (masked: kind, file, line, fingerprint), payment servers with no
limit, auto-approved payment tools, skills that reference keys, and where Leeway is configured.

Offline and read-only: no network connection, no file written, known config paths only.

  --json              machine-readable report
  --project <dir>     also read the project files of <dir> (default: the current folder); --no-project skips them
  --home <dir>        scan another home folder (a test fixture) instead of yours; system-wide files are skipped
  --platform <os>     with --home: the folder layout to expect (win32, darwin, linux; default: this machine)
  --system-root <dir> with --home: stand-in for / (or C:\\) holding managed-mcp.json and admin skill folders
  --verbose           also list every path checked and informational notes

Suggest a change: --suggest prints, and never writes, a unified diff per config file that adds Leeway (profile
readonly, or --profile payments) and removes the servers that can move money. A server whose entry holds a plain-text
secret is never part of the diff (remove it by hand; the secret is never printed). Files it cannot change as text
(~/.claude.json, Zed, VS Code settings.json, a managed file) get the steps as comments. Exit code 0, 2 on an error.

  --suggest           print the config diff instead of the report
  --profile <p>       with --suggest: readonly (default: checks only, signing off) or payments

Repository mode (for pull request checks and CI): --repo <dir> reads that folder only, never the home folder or a
system path: MCP client configs committed to it, payment servers without Leeway in front, plain-text keys and seed
phrases in env files, configs and code (by kind, line and fingerprint, never the value), code that pays through an
x402 or wallet SDK without a limit, and Leeway settings that leave little in the way. It follows no symlink, opens no
archive, runs nothing from the repository and stops at ${REPO_DEFAULTS.maxFiles} files or ${REPO_DEFAULTS.maxSeconds} s. A scan that stopped at a
limit, or could not read an MCP config, a skill or an env file it found, is incomplete and exits 3.

  --repo <dir>        scan this repository folder
  --format <f>        text (default), json or sarif (SARIF 2.1.0, for GitHub code scanning)
  --sarif <file>      also write the SARIF report to <file> (refused if it exists, unless --force)
  --fail-on <level>   exit 1 when a finding is at this severity or above: critical, high (the default with --repo),
                      medium, low, or none (never)
  --max-files <n>     read at most n files (default ${REPO_DEFAULTS.maxFiles})
  --max-seconds <n>   stop after n seconds (default ${REPO_DEFAULTS.maxSeconds})
  --allow-incomplete  exit 0 (not 3) when the scan is incomplete and nothing else fails

Exit code: 0 nothing at or above the --fail-on level (without --repo and --fail-on: no plain-text critical or high
secret), 1 there is, 2 an error (a usage error, a folder that cannot be scanned, a SARIF file that cannot be written),
3 (--repo) the scan is incomplete and nothing is at or above the --fail-on level (unless --allow-incomplete).
Details: ${DOCS}
`;

// write synchronously: the CLI exits right after (no pending stream writes lost)
function writeOut(fd, text) {
  const buf = Buffer.from(text, 'utf8');
  let off = 0;
  while (off < buf.length) {
    try { off += fs.writeSync(fd, buf, off, buf.length - off); } catch (e) { if (e.code !== 'EAGAIN') throw e; }
  }
}

/**
 * Writes the one file `--sarif` names: created new (never over an existing file), or with --force replacing an
 * existing regular file with one hard link (never a symlink, a directory, a device or a file that has another name). A
 * replacement is written to a new file next to it and renamed over it: the rename replaces the name itself, so a link
 * swapped in at that name is replaced, never written through, and no other name of the old file changes.
 */
export function writeSarifFile(file, text, { force = false } = {}) {
  const abs = path.resolve(file);
  let st = null;
  try { st = fs.lstatSync(abs); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  if (st && !force) throw new Error(`${file} already exists (use --force to replace it)`);
  if (st && (st.isSymbolicLink() || !st.isFile())) throw new Error(`${file} is not a regular file: not replaced`);
  if (st && st.nlink > 1) throw new Error(`${file} has more than one hard link: not replaced (another name would change too)`);
  if (!st) { fs.writeFileSync(abs, text, { flag: 'wx', mode: 0o644 }); return; }
  const tmp = path.join(path.dirname(abs), `.${path.basename(abs)}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  fs.writeFileSync(tmp, text, { flag: 'wx', mode: 0o644 });
  try { fs.renameSync(tmp, abs); } catch (e) { try { fs.unlinkSync(tmp); } catch { /* not created */ } throw e; }
}

const FAIL_LEVELS = ['critical', 'high', 'medium', 'low', 'none'];
/** Runs `leeway-mcp scan <args>`; returns the exit code. */
export function scanMain(args, { stdout = 1, stderr = 2 } = {}) {
  if (args.includes('--help') || args.includes('-h')) { writeOut(stdout, SCAN_HELP); return 0; }
  const valued = ['--project', '--home', '--platform', '--system-root', '--repo', '--format', '--sarif', '--fail-on', '--max-files', '--max-seconds', '--profile'];
  const known = ['--json', '--no-project', '--verbose', '--force', '--allow-incomplete', '--suggest', ...valued];
  const val = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
  const usage = (msg) => { writeOut(stderr, `${msg}\n${SCAN_USAGE}\n`); return 2; };
  const seen = new Set();
  for (let i = 0; i < args.length; i++) {
    if (!known.includes(args[i])) return usage(`unknown option "${oneLine(args[i]).slice(0, 80)}"`);
    if (seen.has(args[i])) return usage(`${args[i]} is given twice`);
    seen.add(args[i]);
    if (valued.includes(args[i])) { if (!args[i + 1] || args[i + 1].startsWith('--')) return usage(`${args[i]} needs a value`); i++; }
  }
  const repoDir = val('--repo');
  const format = val('--format') ?? (args.includes('--json') ? 'json' : 'text');
  if (!['text', 'json', 'sarif'].includes(format)) return usage(`--format must be text, json or sarif`);
  if (args.includes('--json') && val('--format') && val('--format') !== 'json') return usage('--json and --format exclude each other');
  const failOn = val('--fail-on');
  if (failOn && !FAIL_LEVELS.includes(failOn)) return usage(`--fail-on must be one of ${FAIL_LEVELS.join(', ')}`);
  const num = (n) => { const v = val(n); if (v === undefined) return undefined; const x = Number(v); return /^\d+(\.\d+)?$/.test(v) && x > 0 ? x : NaN; };
  const maxFiles = num('--max-files'), maxSeconds = num('--max-seconds');
  if (Number.isNaN(maxFiles) || (maxFiles !== undefined && !Number.isInteger(maxFiles))) return usage('--max-files must be a whole number above 0');
  if (Number.isNaN(maxSeconds)) return usage('--max-seconds must be a number above 0');
  if (args.includes('--force') && !val('--sarif')) return usage('--force goes with --sarif');
  const suggest = args.includes('--suggest');
  if (val('--profile') && !suggest) return usage('--profile goes with --suggest');
  if (suggest) {
    for (const o of ['--repo', '--json', '--format', '--verbose', '--fail-on', '--sarif', '--max-files', '--max-seconds', '--allow-incomplete']) if (args.includes(o)) return usage(`${o} does not go with --suggest (it prints a config diff for this machine's clients)`);
    if (val('--profile') && !SUGGEST_PROFILES.includes(val('--profile'))) return usage(`--profile must be ${SUGGEST_PROFILES.join(' or ')}`);
  }
  let report;
  if (repoDir) {
    for (const o of ['--project', '--no-project', '--home', '--platform', '--system-root']) if (args.includes(o)) return usage(`${o} does not go with --repo (it scans the repository folder only)`);
  } else {
    for (const o of ['--sarif', '--max-files', '--max-seconds', '--allow-incomplete']) if (args.includes(o)) return usage(`${o} needs --repo`);
    if (format === 'sarif') return usage('--format sarif needs --repo (SARIF names files relative to a repository)');
    const platform = val('--platform');
    if (platform && !val('--home')) { writeOut(stderr, `--platform needs --home (the layout of this machine is always ${process.platform})\n`); return 2; }
    if (val('--system-root') && !val('--home')) { writeOut(stderr, '--system-root needs --home\n'); return 2; }
    if (args.includes('--no-project') && val('--project')) { writeOut(stderr, '--project and --no-project exclude each other\n'); return 2; }
  }
  let sarif = null;
  try {
    report = repoDir
      ? runRepoScan(repoDir, { maxFiles, maxSeconds })
      : runScan({ home: val('--home'), platform: val('--platform') ?? process.platform, project: args.includes('--no-project') ? null : val('--project'), systemRoot: val('--system-root') ?? null, keepText: suggest });
    if (repoDir && (format === 'sarif' || val('--sarif'))) sarif = renderSarif(report, { toolVersion: toolVersion() });
    if (val('--sarif')) writeSarifFile(val('--sarif'), sarif, { force: args.includes('--force') });
  } catch (e) { writeOut(stderr, `leeway-mcp scan: ${defuseCommands(oneLine(redact(e.message, report?._secrets ?? [])))}\n`); return 2; }
  if (suggest) { const notChecked = []; const upstreams = gatewayUpstreams(report.home, report.servers, notChecked); writeOut(stdout, renderSuggest(report, { profile: val('--profile') ?? 'readonly', upstreams, upstreamsNotChecked: notChecked })); return 0; }
  writeOut(stdout, format === 'sarif' ? sarif : format === 'json' ? renderJson(report) : renderText(report, { verbose: args.includes('--verbose') }));
  const level = failOn ?? (repoDir ? 'high' : null);
  const fails = level === 'none' ? false
    : level ? report.findings.some((f) => f.severity !== 'info' && ORDER[f.severity] <= ORDER[level])
      : report.findings.some((f) => f.kind === 'plaintext-secret' && (f.severity === 'critical' || f.severity === 'high'));
  if (fails) return 1;
  // a gate never passes on a scan that did not cover the repository, unless that was asked for
  if (repoDir && report.summary.complete === false && !args.includes('--allow-incomplete')) {
    writeOut(stderr, 'leeway-mcp scan: incomplete scan (exit 3): see "Incomplete" in the report; --allow-incomplete accepts it\n');
    return 3;
  }
  return 0;
}
