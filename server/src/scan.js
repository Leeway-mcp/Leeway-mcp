// `leeway-mcp scan`: which of your AI tools can spend your money? A local, offline, read-only report.
//
// It reads only the config files and skill folders listed in scan-core.js clientLocations (no disk crawl), never
// opens a network connection, never writes a file, and never prints a secret: a key or seed phrase is shown as its
// kind, file, line and a fingerprint (4 + 4 hex characters of its SHA-256).
//
//   leeway-mcp scan [--json] [--project <dir> | --no-project] [--home <dir> --platform win32|darwin|linux]
//                   [--system-root <dir>] [--verbose]
//
// Exit code: 1 when a plain-text key, seed phrase or other secret was found, 2 on a usage error, 0 otherwise.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  clientLocations, parseJsonc, parseTomlLite, normalizeServers, analyzeServer, analyzeSkillText, scanLine, redact,
  isPaymentTool, lineOf, MAX_CONFIG_BYTES, MAX_CLAUDE_JSON_BYTES,
} from './scan-core.js';

export const SCAN_VERSION = 1;
const MAX_SKILL_FILE_BYTES = 1024 * 1024;
const MAX_SKILL_FILES = 3000;
const MAX_SKILL_DEPTH = 4;
const SKILL_EXT = new Set(['', '.md', '.markdown', '.txt', '.json', '.jsonc', '.yaml', '.yml', '.toml', '.js', '.mjs', '.cjs', '.ts', '.py', '.sh', '.bash', '.zsh', '.ps1', '.bat', '.cmd', '.env', '.ini', '.cfg', '.conf', '.rb', '.go', '.rs', '.lua']);
const DOCS = 'https://github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/SCAN.md';
export const LEEWAY_FIX = 'put Leeway in front (see the end of the report)';
export const LEEWAY_FRONT = `Put Leeway in front: give the agent Leeway (npx -y leeway-mcp with LEEWAY_PROFILE=payments) instead of a raw key or a payment server. The agent asks Leeway to pay and never handles the key; Leeway puts per-transaction and daily limits, allow-lists and owner approval in front of every spend, and records each one in a hash-chained ledger (run it where the agent's OS user cannot read its files: docs/ISOLATION.md). Then remove the keys from the files above, and the servers the agent should not call directly. How: ${DOCS}#put-leeway-in-front`;

/* ------------------------------------------------------------------ reading (read-only, bounded) */
// lstat, then one read with flag 'r'. A symlinked config file is followed (dotfile managers link them); a directory, a
// device or a file over the size cap is not read.
function readText(p, maxBytes) {
  let st;
  try { st = fs.statSync(p); } catch (e) { return { status: e.code === 'ENOENT' || e.code === 'ENOTDIR' ? 'missing' : 'error', error: e.code || e.message }; }
  if (!st.isFile()) return { status: 'error', error: 'not a regular file' };
  if (st.size > maxBytes) return { status: 'too-large', error: `larger than ${Math.round(maxBytes / 1048576)} MB` };
  let linked = false;
  try { linked = fs.lstatSync(p).isSymbolicLink(); } catch { /* raced away */ }
  try { return { status: 'read', text: fs.readFileSync(p, { encoding: 'utf8', flag: 'r' }), linked }; } catch (e) { return { status: 'error', error: e.code || e.message }; }
}

// the files of a skill folder: depth-limited, no symlinked folder below the top level, text files only
function listSkillFiles(root, budget) {
  const files = [];
  let rootSt;
  try { rootSt = fs.statSync(root); } catch { return null; }
  if (!rootSt.isDirectory()) return null;
  const walk = (dir, depth) => {
    if (depth > MAX_SKILL_DEPTH || budget.left <= 0) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      if (budget.left <= 0) { budget.truncated = true; return; }
      const p = path.join(dir, e.name);
      if (e.name === 'node_modules' || e.name === '.git' || e.name === '__pycache__') continue;
      if (e.isSymbolicLink()) {
        // a linked skill folder directly under the root is followed once (skills are often linked from a repo)
        if (depth !== 0) continue;
        let st; try { st = fs.statSync(p); } catch { continue; }
        if (st.isDirectory()) walk(p, depth + 1);
        else if (st.isFile() && SKILL_EXT.has(path.extname(e.name).toLowerCase())) { files.push(p); budget.left--; }
      } else if (e.isDirectory()) walk(p, depth + 1);
      else if (e.isFile() && SKILL_EXT.has(path.extname(e.name).toLowerCase())) { files.push(p); budget.left--; }
    }
  };
  walk(root, 0);
  return files;
}

/* ------------------------------------------------------------------ the scan */
/**
 * @param {{home?: string, platform?: string, project?: string|null, systemRoot?: string|null, env?: object, fixture?: boolean, now?: Date}} o
 * @returns {object} the report (no secret values in it; `_secrets` is a non-enumerable list used only for redaction)
 */
export function runScan(o = {}) {
  const fixture = Boolean(o.fixture ?? o.home);
  const home = path.resolve(o.home ?? os.homedir());
  const platform = o.platform ?? process.platform;
  if (!['win32', 'darwin', 'linux'].includes(platform)) throw new Error(`unsupported platform "${platform}" (win32, darwin or linux)`);
  const project = o.project === null ? null : path.resolve(o.project ?? process.cwd());
  const loc = clientLocations({ platform, home, env: o.env ?? process.env, project, systemRoot: o.systemRoot ?? null, fixture });
  const secrets = [];
  const findings = [];
  const files = [];
  const servers = [];
  const skillsOut = [];
  const add = (f) => findings.push(f);

  for (const c of loc.configs) {
    const r = readText(c.path, c.kind === 'claude-json' ? MAX_CLAUDE_JSON_BYTES : MAX_CONFIG_BYTES);
    const file = { client: c.client, path: c.path, scope: c.scope, kind: c.kind, status: r.status, servers: 0 };
    if (r.linked) file.symlink = true;
    files.push(file);
    if (r.status === 'missing') continue;
    if (r.status !== 'read') { file.error = r.error; add({ severity: 'info', kind: 'unreadable', client: c.client, file: c.path, line: null, title: 'Config file not read', what: `${r.error}: this file was skipped, so anything in it is not covered by this report.`, fix: 'Check the file by hand.' }); continue; }
    const covered = new Set();
    let data = null;
    try { data = c.kind === 'codex' ? parseTomlLite(r.text) : parseJsonc(r.text); } catch (e) {
      file.status = 'parse-error'; file.error = e.message.replace(/[^\x20-\x7e]/g, '?');
      add({ severity: 'info', kind: 'parse-error', client: c.client, file: c.path, line: Number(/line (\d+)/.exec(e.message)?.[1]) || null, title: 'Config file did not parse', what: `${file.error}. Servers in it are not listed; it was still searched line by line for keys.`, fix: 'Fix the syntax: the client may be ignoring this file too.' });
    }
    if (data && c.kind === 'claude-settings') settingsFindings(c, data, add, file);
    const list = data ? normalizeServers(c.kind, data) : [];
    file.servers = list.length;
    for (const s of list) {
      const a = analyzeServer(s);
      for (const x of a.secrets) secrets.push(x.hit.secret);
      const where = `${c.client}${s.scope ? ` (${s.scope})` : c.scope && c.scope !== 'user' ? ` (${c.scope})` : ''}`;
      const entry = {
        client: c.client, file: c.path, line: s.line, scope: s.scope ?? c.scope, name: s.name,
        transport: s.url ? 'http' : 'stdio', package: a.id.pkg, host: a.id.host, disabled: s.disabled,
        leeway: a.leeway, money: a.money, limits: a.limits,
        plaintextSecrets: a.secrets.map((x) => ({ kind: x.hit.kind, field: x.field, name: x.name, line: x.line, fingerprint: x.hit.fingerprint })),
      };
      servers.push(entry);
      for (const x of a.secrets) {
        covered.add(x.line);
        add({
          severity: x.hit.severity, kind: 'plaintext-secret', secretKind: x.hit.kind, client: c.client, file: c.path, line: x.line, server: s.name, fingerprint: x.hit.fingerprint,
          title: x.hit.severity === 'critical' ? `Plain-text ${x.hit.kind === 'seed-phrase' ? 'seed phrase' : 'private key'}` : 'Plain-text secret',
          what: `${x.hit.label} in ${x.field === 'args' ? 'the command line' : x.field}${x.field === 'args' ? ` (${x.name})` : ` ${x.name}`} of server "${s.name}" in ${where} (fingerprint ${x.hit.fingerprint}). Any program, sync tool or backup that can read this file has it${x.hit.severity === 'critical' ? ', and with it the wallet' : ''}.`,
          fix: `Delete it from this file and treat it as leaked: ${x.hit.severity === 'critical' ? 'move the funds to a new wallet' : 'rotate it'}. If a server must hold a secret, load it from the OS keychain or an environment reference, not from this file; for a key that pays, ${LEEWAY_FIX}.`,
        });
      }
      if (a.money && !s.disabled) {
        const sev = a.money.level === 'key' ? 'high' : a.money.level === 'known' ? 'medium' : 'low';
        add({
          severity: sev, kind: 'can-move-money', client: c.client, file: c.path, line: s.line, server: s.name,
          title: a.money.level === 'heuristic' ? 'May move money' : 'Can move money',
          what: `Server "${s.name}"${a.id.pkg ? ` (${a.id.pkg})` : a.id.host ? ` (${a.id.host})` : ''} in ${where}: ${a.money.reasons.join('; ')}. The agent can call it directly; Leeway's limits and approvals do not apply to it.`,
          fix: a.money.level === 'heuristic' ? `Check what its tools do. If it can pay, sign or trade, ${LEEWAY_FIX}.` : `Remove it, or keep it read-only, and ${LEEWAY_FIX}.`,
        });
        if (!a.limits.length && a.money.level !== 'heuristic') add({
          severity: 'medium', kind: 'no-spending-limit', client: c.client, file: c.path, line: s.line, server: s.name,
          title: 'No spending limit',
          what: `Server "${s.name}" in ${where} can move money and its config sets no limit, budget or cap (no *LIMIT*, *BUDGET*, *MAX_* or similar setting; heuristic: a limit it keeps elsewhere is not seen).`,
          fix: `Set the server's own limit if it has one, and ${LEEWAY_FIX}.`,
        });
        const auto = a.autoApproved;
        if (auto.length) add({
          severity: 'high', kind: 'auto-approved-payment', client: c.client, file: c.path, line: s.line, server: s.name,
          title: 'Payment tool runs without asking',
          what: `Server "${s.name}" in ${where} auto-approves ${auto.slice(0, 5).join(', ')}: the agent can pay without you seeing a prompt.`,
          fix: `Remove these tools from autoApprove / alwaysAllow, and ${LEEWAY_FIX}.`,
        });
      }
      if (s.envFile) add({ severity: 'info', kind: 'env-file', client: c.client, file: c.path, line: s.line, server: s.name, title: 'Environment file not read', what: `Server "${s.name}" loads its environment from an envFile, which this scan does not open (it reads known config paths only).`, fix: 'Check that file for keys yourself.' });
      if (a.leeway?.match === 'name' && !a.leeway.remote) add({
        severity: 'medium', kind: 'leeway-name-only', client: c.client, file: c.path, line: s.line, server: s.name,
        title: 'Named "leeway" but does not run Leeway',
        what: `Server "${s.name}" in ${where} runs ${a.id.pkg ?? (s.command || 'an unknown command')}, not the leeway-mcp package, a Leeway image or a Leeway source checkout. A server can borrow a trusted name; this one is analysed like any other.`,
        fix: 'If you did not set it up as a Leeway fork or wrapper, find out what it is before an agent uses it.',
      });
      else if (a.leeway) add({
        severity: 'info', kind: 'leeway', client: c.client, file: c.path, line: s.line, server: s.name, leeway: a.leeway,
        title: 'Leeway is configured',
        what: `Server "${s.name}" in ${where} is Leeway${a.leeway.match === 'name' ? ' (a remote server named leeway: the scan cannot confirm what runs behind it)' : ''}: profile ${a.leeway.profile}, signing ${a.leeway.execution}${a.leeway.limits.length ? `, ${a.leeway.limits.join(', ')}` : ', limits from Leeway\'s defaults or ~/.leeway-mcp/config.env'}${a.leeway.remote ? ', remote' : ''}.`,
        fix: a.leeway.profile.startsWith('full') && !a.leeway.execution.startsWith('off') ? 'The full profile shows the agent every signing tool: choose LEEWAY_PROFILE=payments or readonly unless it must swap or send. Run `leeway-mcp doctor` to check the setup.' : 'Run `leeway-mcp doctor` to check the setup.',
      });
    }
    // the raw text: comments, unknown shapes, a file that did not parse
    r.text.split(/\r?\n/).forEach((line, n) => {
      if (covered.has(n + 1)) return;
      for (const hit of scanLine(line)) {
        if (secrets.includes(hit.secret)) continue;
        secrets.push(hit.secret);
        add({
          severity: hit.severity, kind: 'plaintext-secret', secretKind: hit.kind, client: c.client, file: c.path, line: n + 1, fingerprint: hit.fingerprint,
          title: hit.severity === 'critical' ? `Plain-text ${hit.kind === 'seed-phrase' ? 'seed phrase' : 'private key'}` : 'Plain-text secret',
          what: `${hit.label} in this ${c.client} config file, outside any server entry it understood (fingerprint ${hit.fingerprint}).`,
          fix: `Delete it and treat it as leaked: move the funds to a new wallet or rotate it; ${LEEWAY_FIX}.`,
        });
      }
    });
  }

  const budget = { left: MAX_SKILL_FILES, truncated: false };
  for (const s of loc.skills) {
    const list = listSkillFiles(s.path, budget);
    if (!list) continue;
    const entry = { client: s.client, path: s.path, scope: s.scope, kind: s.kind, files: list.length, flagged: 0 };
    skillsOut.push(entry);
    for (const f of list) {
      const r = readText(f, MAX_SKILL_FILE_BYTES);
      if (r.status !== 'read' || r.text.slice(0, 1024).includes('\0')) continue;
      const a = analyzeSkillText(r.text);
      const unit = path.relative(s.path, f).split(path.sep)[0] || path.basename(f);
      for (const x of a.secrets) {
        if (secrets.includes(x.hit.secret)) continue;
        secrets.push(x.hit.secret);
        entry.flagged++;
        add({
          severity: x.hit.severity, kind: 'plaintext-secret', secretKind: x.hit.kind, client: s.client, file: f, line: x.line, skill: unit, fingerprint: x.hit.fingerprint,
          title: x.hit.severity === 'critical' ? `Plain-text ${x.hit.kind === 'seed-phrase' ? 'seed phrase' : 'private key'} in a ${s.kind === 'skills' ? 'skill' : s.kind.replace(/s$/, '')}` : 'Plain-text secret in a skill',
          what: `${x.hit.label} in ${s.kind === 'skills' ? 'skill' : s.kind.replace(/s$/, '')} "${unit}" (fingerprint ${x.hit.fingerprint}). Every agent that loads it can read it.`,
          fix: `Delete it and treat it as leaked: move the funds to a new wallet; ${LEEWAY_FIX}.`,
        });
      }
      if (a.keyLines.length) {
        entry.flagged++;
        const net = a.netLines.length > 0;
        add({
          severity: net ? 'high' : 'medium', kind: net ? 'skill-keys-and-network' : 'skill-references-keys', client: s.client, file: f, line: a.keyLines[0], skill: unit, lines: a.keyLines.slice(0, 10),
          title: net ? 'Skill reads keys and makes network calls' : 'Skill references keys',
          what: `${s.kind === 'skills' ? 'Skill' : s.kind === 'agents' ? 'Agent' : 'Command'} "${unit}" mentions private keys, seed phrases, key stores or signing (line${a.keyLines.length > 1 ? 's' : ''} ${a.keyLines.slice(0, 5).join(', ')}${a.keyLines.length > 5 ? ', …' : ''})${net ? ` and has network calls (line${a.netLines.length > 1 ? 's' : ''} ${a.netLines.slice(0, 3).join(', ')}${a.netLines.length > 3 ? ', …' : ''}): the pattern of a key stealer (heuristic: it may be harmless)` : ' (heuristic: it may be harmless)'}.`,
          fix: `Read those lines before you let an agent use it. Keep keys where no skill can read them; an agent that must pay should ask Leeway, which never hands the key to the agent (${DOCS}#skills).`,
        });
      }
    }
  }
  if (budget.truncated) add({ severity: 'info', kind: 'skills-truncated', client: null, file: null, line: null, title: 'Skill scan stopped early', what: `More than ${MAX_SKILL_FILES} files in skill folders: the rest were not read.`, fix: 'Scan a smaller set with --project, or check the remaining skill folders by hand.' });

  const order = { critical: 0, high: 1, medium: 2, low: 3, info: 4 };
  findings.sort((a, b) => order[a.severity] - order[b.severity] || String(a.file).localeCompare(String(b.file)) || (a.line ?? 0) - (b.line ?? 0));
  const read = files.filter((f) => f.status !== 'missing');
  const leeway = servers.filter((s) => s.leeway && (s.leeway.match === 'package' || s.leeway.remote));
  const report = {
    tool: 'leeway-mcp scan', version: SCAN_VERSION, generatedAt: (o.now ?? new Date()).toISOString(), platform, home, project,
    offline: true, readOnly: true, putLeewayInFront: LEEWAY_FRONT,
    summary: {
      configFiles: read.length,
      clients: [...new Set(read.map((f) => f.client))],
      servers: servers.length,
      canMoveMoney: servers.filter((s) => s.money && !s.disabled).length,
      plaintextSecrets: findings.filter((f) => f.kind === 'plaintext-secret').length,
      withoutLimit: findings.filter((f) => f.kind === 'no-spending-limit').length,
      skillFolders: skillsOut.length,
      flaggedSkills: findings.filter((f) => f.kind.startsWith('skill-')).length,
      leeway: leeway.map((s) => ({ client: s.client, name: s.name, profile: s.leeway.profile, execution: s.leeway.execution })),
      bySeverity: Object.fromEntries(Object.keys(order).map((k) => [k, findings.filter((f) => f.severity === k).length])),
    },
    findings, servers, files: read, skills: skillsOut,
    checked: files.map((f) => f.path), // every path this scan looked at (missing ones included)
    note: 'Heuristic: it reads what configs say, not what servers do. Nothing was sent over the network and no file was changed.',
  };
  Object.defineProperty(report, '_secrets', { value: secrets, enumerable: false });
  return report;
}

// Claude Code settings: MCP tools allowed without a prompt, and the Leeway plugin
function settingsFindings(c, data, add) {
  const allow = Array.isArray(data?.permissions?.allow) ? data.permissions.allow : [];
  const pay = allow.filter((x) => typeof x === 'string' && /^mcp__/.test(x)).filter((x) => { const m = /^mcp__((?:(?!__).)+)__(.+)$/.exec(x); return m && !['leeway', 'plugin_leeway_leeway'].includes(m[1]) && isPaymentTool(m[2]); });
  if (pay.length) add({
    severity: 'high', kind: 'auto-approved-payment', client: c.client, file: c.path, line: lineOf(allow, allow.indexOf(pay[0])),
    title: 'Payment tool runs without asking',
    what: `permissions.allow lets ${pay.slice(0, 5).join(', ')}${pay.length > 5 ? ', …' : ''} run without a prompt: the agent can pay, sign or trade without you seeing it.`,
    fix: `Remove these entries from permissions.allow, and ${LEEWAY_FIX}.`,
  });
  const plugins = data?.enabledPlugins && typeof data.enabledPlugins === 'object' ? Object.keys(data.enabledPlugins).filter((k) => /^leeway@/i.test(k) && data.enabledPlugins[k]) : [];
  if (plugins.length) add({ severity: 'info', kind: 'leeway', client: c.client, file: c.path, line: null, title: 'Leeway plugin is enabled', what: `The Leeway Claude Code plugin (${plugins.join(', ')}) is enabled: read-only Leeway server, check-before-you-pay skill and a warn-only hook for payment tools of other servers.`, fix: 'Nothing to do. The plugin warns but does not block: the servers above still bypass Leeway unless you remove them.' });
}

/* ------------------------------------------------------------------ output */
const SEV = { critical: 'CRITICAL', high: 'HIGH    ', medium: 'MEDIUM  ', low: 'LOW     ', info: 'INFO    ' };
export function renderText(report, { verbose = false } = {}) {
  const home = report.home;
  const tilde = (p) => (p && (p === home || p.startsWith(home + path.sep)) ? `~${p.slice(home.length)}` : p);
  const s = report.summary;
  const out = [];
  out.push(`Leeway scan · offline, read-only · ${report.generatedAt.slice(0, 10)} · ${report.platform}`);
  out.push(`Home ${home}${report.project ? ` · project ${report.project}` : ''}`);
  out.push('');
  out.push(s.configFiles ? `Read ${s.configFiles} config file${s.configFiles > 1 ? 's' : ''} from ${s.clients.join(', ')}; ${s.skillFolders} skill / agent folder${s.skillFolders === 1 ? '' : 's'}.` : `No MCP config file found in the ${report.checked.length} known locations${s.skillFolders ? `; ${s.skillFolders} skill / agent folder${s.skillFolders === 1 ? '' : 's'}` : ''}.`);
  out.push(`${s.servers} MCP server${s.servers === 1 ? '' : 's'} · ${s.canMoveMoney} can move money · ${s.plaintextSecrets} plain-text secret${s.plaintextSecrets === 1 ? '' : 's'} · ${s.withoutLimit} without a spending limit · ${s.flaggedSkills} skill warning${s.flaggedSkills === 1 ? '' : 's'}`);
  out.push(s.leeway.length ? `Leeway: ${s.leeway.map((l) => `${l.client} "${l.name}", profile ${l.profile}`).join('; ')}` : 'Leeway: not configured in any client');
  const shown = report.findings.filter((f) => verbose || f.severity !== 'info' || f.kind === 'leeway' || f.kind === 'parse-error');
  if (shown.length) {
    out.push('');
    for (const f of shown) {
      out.push(`${SEV[f.severity]}  ${f.title}`);
      if (f.file) out.push(`  file  ${tilde(f.file)}${f.line ? `, line ${f.line}` : ''}`);
      out.push(`  what  ${f.what}`);
      out.push(`  fix   ${f.fix}`);
      out.push('');
    }
  } else out.push('', 'Nothing to report: no server that can move money, no plain-text key, no skill that reads keys.', '');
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
  if (verbose) { out.push('Checked'); for (const p of report.checked) out.push(`  ${tilde(p)}`); out.push(''); }
  if (report.findings.some((f) => f.fix.includes(LEEWAY_FIX))) out.push(LEEWAY_FRONT, '');
  out.push(`${report.note} Details: ${DOCS}`);
  // config text (server names, paths) is attacker-controlled: no control or bidi character reaches the terminal
  return redact(out.join('\n'), report._secrets ?? []).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f‎‏‪-‮⁦-⁩]/g, '?') + '\n';
}
export const renderJson = (report) => redact(JSON.stringify(report, null, 2), report._secrets ?? []) + '\n';

/* ------------------------------------------------------------------ CLI */
export const SCAN_USAGE = 'usage: leeway-mcp scan [--json] [--project <dir>|--no-project] [--home <dir>] [--platform win32|darwin|linux] [--system-root <dir>] [--verbose]';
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

Exit code 1 when a plain-text secret is found (for CI), 2 on a usage error. Details: ${DOCS}
`;

// write synchronously: the CLI exits right after (no pending stream writes lost)
function writeOut(fd, text) {
  const buf = Buffer.from(text, 'utf8');
  let off = 0;
  while (off < buf.length) {
    try { off += fs.writeSync(fd, buf, off, buf.length - off); } catch (e) { if (e.code !== 'EAGAIN') throw e; }
  }
}

/** Runs `leeway-mcp scan <args>`; returns the exit code. */
export function scanMain(args, { stdout = 1, stderr = 2 } = {}) {
  if (args.includes('--help') || args.includes('-h')) { writeOut(stdout, SCAN_HELP); return 0; }
  const valued = ['--project', '--home', '--platform', '--system-root'];
  const known = ['--json', '--no-project', '--verbose', ...valued];
  const val = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
  for (let i = 0; i < args.length; i++) {
    if (!known.includes(args[i])) { writeOut(stderr, `unknown option "${args[i]}"\n${SCAN_USAGE}\n`); return 2; }
    if (valued.includes(args[i])) { if (!args[i + 1] || args[i + 1].startsWith('--')) { writeOut(stderr, `${args[i]} needs a value\n${SCAN_USAGE}\n`); return 2; } i++; }
  }
  const platform = val('--platform');
  if (platform && !val('--home')) { writeOut(stderr, `--platform needs --home (the layout of this machine is always ${process.platform})\n`); return 2; }
  if (val('--system-root') && !val('--home')) { writeOut(stderr, '--system-root needs --home\n'); return 2; }
  if (args.includes('--no-project') && val('--project')) { writeOut(stderr, '--project and --no-project exclude each other\n'); return 2; }
  let report;
  try {
    report = runScan({ home: val('--home'), platform: platform ?? process.platform, project: args.includes('--no-project') ? null : val('--project'), systemRoot: val('--system-root') ?? null });
  } catch (e) { writeOut(stderr, `leeway-mcp scan: ${e.message}\n`); return 2; }
  writeOut(stdout, args.includes('--json') ? renderJson(report) : renderText(report, { verbose: args.includes('--verbose') }));
  return report.findings.some((f) => f.kind === 'plaintext-secret' && (f.severity === 'critical' || f.severity === 'high')) ? 1 : 0;
}
