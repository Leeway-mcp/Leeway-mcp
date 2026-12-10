// `leeway-mcp scan --repo <dir>`: agent payment risk in a repository, for a pull request check or a CI job.
//
// It reads the folder as it is on disk (in CI: the checkout), never the home folder or a system path, and:
//   - never follows a symlink or junction (skipped and counted), never reads a hard-linked file (it may be a link to a
//     file outside the folder), never opens a device, a pipe or an archive (.zip, .gz, .tar, ... are not read at all)
//   - reads a file only if its name says it is a config, an env file, a skill, a text or a source file, and only up to
//     1 MB (4 MB for MCP configs); bigger files are listed, never opened
//   - stops at 20,000 files, 256 MB in total, 200,000 directory entries, 32 levels or 120 seconds, and says so; MCP
//     client configs are read first, so a padded repository cannot push them past a limit
//   - runs nothing from the repository (no git, no npm, no interpreter) and opens no network connection
// A finding names a repository-relative path with forward slashes. Secrets are reported by kind, line and fingerprint.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseJsonc, parseEnvFile, keyAssignments, scanLine, analyzeSourceText, leewayConfigChecks, SOURCE_EXT } from './scan-core.js';
import {
  FRONT_TEXT, SKILL_EXT, analyzeConfig, analyzeSkill, assignmentSecret, leewayCheckFinding, lineSecretFinding, summarize,
} from './scan-analyze.js';

export const REPO_DEFAULTS = {
  maxFiles: 20000, maxSeconds: 120, maxEntries: 200000, maxDepth: 32,
  maxFileBytes: 1024 * 1024, maxConfigBytes: 4 * 1024 * 1024, maxTotalBytes: 256 * 1024 * 1024,
};
// folders that hold installed or generated code, not the project's own files
const SKIP_DIRS = new Set(['.git', '.hg', '.svn', 'node_modules', 'bower_components', '.venv', 'venv', '__pycache__', '.tox', '.mypy_cache', '.pytest_cache', '.ruff_cache', '.next', '.nuxt', '.turbo', '.parcel-cache', '.gradle', '.terraform']);
// never read, whatever the rest of the name says (a ".env.zip" is an archive)
const NEVER_EXT = new Set(['.zip', '.gz', '.tgz', '.bz2', '.xz', '.7z', '.rar', '.tar', '.zst', '.lz4', '.lzma', '.br', '.z', '.jar', '.war', '.ear', '.whl', '.egg', '.apk', '.ipa', '.aab', '.dmg', '.iso', '.img', '.vhd', '.vmdk', '.pdf', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.mp4', '.mov', '.mp3', '.wav', '.woff', '.woff2', '.ttf', '.otf', '.exe', '.dll', '.so', '.dylib', '.bin', '.wasm', '.class', '.pyc', '.o', '.a', '.node', '.sqlite', '.db']);
const TEXT_EXT = new Set(['.json', '.jsonc', '.json5', '.toml', '.yaml', '.yml', '.ini', '.cfg', '.conf', '.properties', '.txt', '.md', '.markdown', '.mdx', '.tf', '.tfvars', '.hcl', '.xml', '.gradle', '.sh', '.bash', '.zsh', '.fish', '.ps1', '.psm1', '.bat', '.cmd', '.go', '.rs', '.rb', '.java', '.kt', '.kts', '.scala', '.sol', '.php', '.cs', '.swift', '.dart', '.lua', '.ex', '.exs', '.vue', '.svelte', '.astro', '.ipynb']);
const TEXT_NAMES = new Set(['dockerfile', 'makefile', 'procfile', 'justfile', 'vagrantfile', 'gemfile', 'rakefile']);
const ASSIGN_EXT = new Set(['.yaml', '.yml', '.toml', '.ini', '.cfg', '.conf', '.properties', '.tfvars', '.hcl']);
// MCP client configs that projects commit (docs/SCAN.md, "Where it looks"): a path that ends with one of these
const MCP_PATHS = [
  ['.mcp.json', 'Claude Code', 'mcpServers'],
  ['.cursor/mcp.json', 'Cursor', 'mcpServers'],
  ['.vscode/mcp.json', 'VS Code', 'vscode-servers'],
  ['.vscode/settings.json', 'VS Code', 'vscode-settings'],
  ['.claude/settings.json', 'Claude Code', 'claude-settings'],
  ['.claude/settings.local.json', 'Claude Code', 'claude-settings'],
  ['.codex/config.toml', 'Codex', 'codex'],
  ['.zed/settings.json', 'Zed', 'zed'],
  ['.devin/mcp_config.json', 'Devin Desktop', 'mcpServers'],
  ['.devin/mcp_config.local.json', 'Devin Desktop', 'mcpServers'],
  ['.claude.json', 'Claude Code', 'claude-json'],
  ['claude_desktop_config.json', 'Claude Desktop', 'mcpServers'],
  ['cline_mcp_settings.json', 'Cline', 'mcpServers'],
  ['mcp_config.json', 'Windsurf', 'mcpServers'],
  ['mcp-config.json', 'GitHub Copilot', 'mcpServers'],
];
const SKILL_DIRS = [['.claude/skills', 'Claude Code', 'skills'], ['.claude/agents', 'Claude Code', 'agents'], ['.claude/commands', 'Claude Code', 'commands'], ['.agents/skills', 'Codex', 'skills'], ['.codex/skills', 'Codex', 'skills'], ['.cursor/skills', 'Cursor', 'skills'], ['.devin/skills', 'Devin Desktop', 'skills'], ['.windsurf/skills', 'Windsurf', 'skills']];
const PRIORITY = { mcp: 0, skill: 1, env: 2, text: 3, source: 4 };

/** What a repository-relative path (forward slashes) is to the scan, or null when it is not read. */
export function classify(rel) {
  const lower = rel.toLowerCase();
  const base = lower.slice(lower.lastIndexOf('/') + 1);
  const ext = base.includes('.') ? base.slice(base.lastIndexOf('.')) : '';
  if (NEVER_EXT.has(ext)) return null;
  for (const [suffix, client, kind] of MCP_PATHS) if (lower === suffix || lower.endsWith(`/${suffix}`)) return { type: 'mcp', client, kind };
  for (const [dir, client, kind] of SKILL_DIRS) {
    let i = -1;
    if (lower.startsWith(`${dir}/`)) i = 0;
    else { const k = lower.indexOf(`/${dir}/`); if (k >= 0) i = k + 1; }
    if (i >= 0) return SKILL_EXT.has(ext) ? { type: 'skill', client, kind, root: rel.slice(0, i + dir.length) } : null;
  }
  if (base === '.env' || base.startsWith('.env.') || base.endsWith('.env') || base === '.envrc' || base === '.dev.vars' || base.startsWith('.dev.vars.')) return { type: 'env' };
  if (SOURCE_EXT.has(ext)) return { type: 'source' };
  if (TEXT_EXT.has(ext) || TEXT_NAMES.has(base)) return { type: 'text', assign: ASSIGN_EXT.has(ext) };
  return null;
}

const sameFile = (a, b) => a.ino === b.ino && a.dev === b.dev && a.size === b.size;
const isNoFollowAvailable = () => process.platform !== 'win32' && typeof fs.constants.O_NOFOLLOW === 'number';
/**
 * Reads one regular file read-only: lstat first (a symlink, a hard link, a device or a file over the cap is never
 * opened), open without following links and without blocking where the OS allows, then the opened file must be the one
 * lstat saw. At most maxBytes are read.
 * @returns {{status: 'read', text: string, bytes: number}|{status: string, error?: string}}
 */
export function readRepoFile(abs, maxBytes) {
  let st;
  try { st = fs.lstatSync(abs); } catch (e) { return { status: 'error', error: e.code || e.message }; }
  if (st.isSymbolicLink()) return { status: 'symlink' };
  if (!st.isFile()) return { status: 'not-a-file' };
  if (st.nlink > 1) return { status: 'hardlink' };
  if (st.size > maxBytes) return { status: 'too-large', bytes: st.size };
  let fd;
  try {
    fd = isNoFollowAvailable() ? fs.openSync(abs, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | (fs.constants.O_NONBLOCK ?? 0)) : fs.openSync(abs, 'r');
  } catch (e) { return { status: e.code === 'ELOOP' ? 'symlink' : 'error', error: e.code || e.message }; }
  try {
    const fst = fs.fstatSync(fd);
    if (!fst.isFile() || !sameFile(fst, st)) return { status: 'changed' };
    const buf = Buffer.alloc(Math.min(st.size, maxBytes) + 1);
    let n = 0;
    for (;;) {
      const r = fs.readSync(fd, buf, n, buf.length - n, n);
      if (r <= 0) break;
      n += r;
      if (n >= buf.length) return { status: 'too-large', bytes: n };
    }
    const head = buf.subarray(0, Math.min(n, 1024));
    if (head.includes(0)) return { status: 'binary' };
    return { status: 'read', text: buf.toString('utf8', 0, n), bytes: n };
  } catch (e) { return { status: 'error', error: e.code || e.message }; } finally { try { fs.closeSync(fd); } catch { /* already closed */ } }
}

const norm = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
const inside = (child, parent) => norm(child) === norm(parent) || norm(child).startsWith(norm(parent.endsWith(path.sep) ? parent : parent + path.sep));

/** Refuses a folder that is the home folder, holds it, or is a filesystem root. Returns the real path. */
export function checkRepoRoot(dir) {
  const abs = path.resolve(dir);
  let st;
  try { st = fs.statSync(abs); } catch (e) { throw new Error(`--repo ${dir}: ${e.code === 'ENOENT' ? 'no such folder' : e.code || e.message}`); }
  if (!st.isDirectory()) throw new Error(`--repo ${dir}: not a folder`);
  const real = fs.realpathSync.native(abs);
  if (path.parse(real).root === real) throw new Error(`--repo ${dir}: a filesystem root is not a repository`);
  let home = null;
  try { home = fs.realpathSync.native(os.homedir()); } catch { /* no home folder */ }
  if (home && inside(home, real)) throw new Error(`--repo ${dir}: this folder is (or holds) your home folder; --repo scans one project. Run \`leeway-mcp scan\` without --repo for this machine`);
  return real;
}

/**
 * @param {string} dir
 * @param {{maxFiles?: number, maxSeconds?: number, now?: Date, clock?: () => number}} o
 * @returns {object} the report (`_secrets`: non-enumerable, for redaction only)
 */
export function runRepoScan(dir, o = {}) {
  const lim = { ...REPO_DEFAULTS, ...Object.fromEntries(Object.entries(o).filter(([k, v]) => k in REPO_DEFAULTS && v != null)) };
  const clock = o.clock ?? Date.now;
  const deadline = clock() + lim.maxSeconds * 1000;
  const root = checkRepoRoot(dir);
  const reasons = []; // why the scan is incomplete
  const stop = { hard: false };
  const halt = (reason) => { if (!reasons.includes(reason)) reasons.push(reason); stop.hard = true; };
  const note = (reason) => { if (!reasons.includes(reason)) reasons.push(reason); };

  /* 1. walk, breadth first (files near the root, where configs live, come first): names only, no file opened */
  const candidates = [];
  const skipped = { symlinks: [], hardlinks: [], tooLarge: [], binary: 0, unreadable: [] };
  let entries = 0;
  const queue = [{ abs: root, rel: '', depth: 0 }];
  while (queue.length && !stop.hard) {
    const { abs: absDir, rel, depth } = queue.shift();
    let list;
    try { list = fs.readdirSync(absDir, { withFileTypes: true }); } catch { skipped.unreadable.push(rel || '.'); continue; }
    list.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of list) {
      if (++entries > lim.maxEntries) { halt(`more than ${lim.maxEntries} directory entries`); break; }
      if ((entries & 255) === 0 && clock() > deadline) { halt(`the ${lim.maxSeconds} s time limit`); break; }
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isSymbolicLink()) { skipped.symlinks.push(r); continue; }
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name)) continue;
        if (depth + 1 > lim.maxDepth) { note(`folders nested deeper than ${lim.maxDepth} levels (not read)`); continue; }
        queue.push({ abs: path.join(absDir, e.name), rel: r, depth: depth + 1 });
      } else if (e.isFile()) {
        const cls = classify(r);
        if (cls) candidates.push({ rel: r, abs: path.join(absDir, e.name), cls });
      }
    }
  }
  candidates.sort((a, b) => PRIORITY[a.cls.type] - PRIORITY[b.cls.type] || (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));

  /* 2. read and analyse, highest priority first */
  const secrets = [], findings = [], files = [], servers = [], checked = [];
  const skills = new Map();
  const add = (f) => findings.push(f);
  const codeHits = [];
  let total = 0, filesRead = 0, tried = 0;
  for (const c of candidates) {
    if (filesRead >= lim.maxFiles) { halt(`the ${lim.maxFiles}-file limit`); break; }
    if (total >= lim.maxTotalBytes) { halt(`the ${Math.round(lim.maxTotalBytes / 1048576)} MB read limit`); break; }
    if (clock() > deadline) { halt(`the ${lim.maxSeconds} s time limit`); break; }
    tried++;
    const t = c.cls.type;
    const r = readRepoFile(c.abs, t === 'mcp' ? lim.maxConfigBytes : lim.maxFileBytes);
    if (r.status === 'symlink' || r.status === 'changed') { skipped.symlinks.push(c.rel); continue; }
    if (r.status === 'hardlink') { skipped.hardlinks.push(c.rel); continue; }
    if (r.status === 'too-large') { skipped.tooLarge.push(c.rel); if (t === 'mcp' || t === 'env') add({ severity: 'info', kind: 'unreadable', client: c.cls.client ?? null, file: c.rel, line: null, title: 'File too large, not read', what: `This ${t === 'mcp' ? `${c.cls.client} config` : 'env'} file is larger than ${Math.round((t === 'mcp' ? lim.maxConfigBytes : lim.maxFileBytes) / 1048576)} MB, so it was not opened: anything in it is not covered.`, fix: 'Check the file by hand.' }); continue; }
    if (r.status === 'binary') { skipped.binary++; continue; }
    if (r.status !== 'read') { skipped.unreadable.push(c.rel); continue; }
    filesRead++; total += r.bytes; checked.push(c.rel);
    const text = r.text;
    if (t === 'mcp') {
      const cfg = { client: c.cls.client, kind: c.cls.kind, path: c.rel, scope: 'project' };
      const file = { client: cfg.client, path: c.rel, scope: 'project', kind: cfg.kind, status: 'read', servers: 0 };
      files.push(file);
      analyzeConfig(cfg, text, { secrets, add, servers, file, repo: true });
    } else if (t === 'skill') {
      const key = c.cls.root;
      if (!skills.has(key)) skills.set(key, { client: c.cls.client, path: key, scope: 'project', kind: c.cls.kind, files: 0, flagged: 0 });
      const entry = skills.get(key);
      entry.files++;
      const unit = c.rel.slice(key.length + 1).split('/')[0];
      analyzeSkill(c.cls, c.rel, unit, text, { secrets, add, entry });
    } else if (t === 'env') {
      const leewayEnv = Object.create(null);
      let firstLeeway = null;
      for (const a of parseEnvFile(text)) {
        if (a.name) {
          if (/^LEEWAY_/.test(a.name)) { leewayEnv[a.name] = a.value; firstLeeway ??= a.line; }
          if (!assignmentSecret(a, { secrets, add, client: null, file: c.rel, where: 'in this env file' })) sweep(`${a.name}=${a.value}`, a.line, c.rel, 'in this env file');
        } else sweep(a.value, a.line, c.rel, 'in this env file');
      }
      for (const f of leewayConfigChecks(leewayEnv)) add(leewayCheckFinding(f, { client: null, file: c.rel, line: firstLeeway, where: `the env file ${c.rel}` }));
    } else {
      // a JSON file with a top-level mcpServers object is an MCP config wherever it sits (examples, templates)
      if (/\.jsonc?$/i.test(c.rel) && /"mcpServers"\s*:/.test(text)) {
        let data = null;
        try { data = parseJsonc(text); } catch { /* not JSON: searched as text below */ }
        if (data && data.mcpServers && typeof data.mcpServers === 'object' && !Array.isArray(data.mcpServers)) {
          const cfg = { client: 'MCP config', kind: 'mcpServers', path: c.rel, scope: 'project' };
          const file = { client: cfg.client, path: c.rel, scope: 'project', kind: cfg.kind, status: 'read', servers: 0 };
          files.push(file);
          analyzeConfig(cfg, text, { secrets, add, servers, file, repo: true });
          continue;
        }
      }
      const covered = new Set();
      if (c.cls.assign) for (const a of keyAssignments(text)) if (assignmentSecret(a, { secrets, add, client: null, file: c.rel, where: 'in this file' })) covered.add(a.line);
      text.split(/\r?\n/).forEach((line, n) => { if (!covered.has(n + 1)) sweep(line, n + 1, c.rel, t === 'source' ? 'in this source file' : 'in this file'); });
      if (t === 'source') {
        const a = analyzeSourceText(text);
        if ((a.sdk || (a.signer && a.send)) && !a.leeway && !a.limit) codeHits.push({ rel: c.rel, a });
      }
    }
  }
  function sweep(line, n, file, where) {
    if (line.length > 100000) line = line.slice(0, 100000); // a minified line: its start only
    for (const hit of scanLine(line)) {
      if (secrets.includes(hit.secret)) continue;
      secrets.push(hit.secret);
      add(lineSecretFinding({ hit, client: null, file, line: n, where }));
    }
  }
  for (const { rel, a } of codeHits) {
    const how = [a.sdk && `uses ${a.sdk.what} (line ${a.sdk.line})`, a.signer && a.send && `builds a signer from a key (line ${a.signer}) and sends or pays (line ${a.send})`].filter(Boolean).join(' and ');
    add({
      severity: 'low', kind: 'code-pays-without-limit', client: null, file: rel, line: a.sdk?.line ?? a.signer,
      title: 'Code pays without Leeway or a limit',
      what: `This file ${how}, and neither Leeway nor a limit (maxValue, budget, spending limit, ...) appears in it (heuristic: it matches words, it does not follow the code). An agent running it pays with whatever the wallet holds.`,
      fix: 'Route the payments through Leeway (the leeway-mcp adapters, or the MCP server with LEEWAY_PROFILE=payments) so per-transaction and daily limits and owner approval apply, or set a hard limit in the SDK and keep only a small balance in the wallet.',
    });
  }

  /* 3. what was not read */
  const list = (a) => `${a.slice(0, 5).join(', ')}${a.length > 5 ? `, and ${a.length - 5} more` : ''}`;
  if (skipped.symlinks.length) add({ severity: 'info', kind: 'symlink-skipped', client: null, file: null, line: null, title: 'Symlinks not followed', what: `${skipped.symlinks.length} symlink${skipped.symlinks.length > 1 ? 's' : ''} or junction${skipped.symlinks.length > 1 ? 's' : ''} skipped (${list(skipped.symlinks)}): --repo never follows a link, so whatever it points to is not covered.`, fix: 'Scan the target folder on its own if it belongs to this project.' });
  if (skipped.hardlinks.length) add({ severity: 'info', kind: 'hardlink-skipped', client: null, file: null, line: null, title: 'Hard-linked files not read', what: `${skipped.hardlinks.length} file${skipped.hardlinks.length > 1 ? 's have' : ' has'} more than one hard link (${list(skipped.hardlinks)}): such a file may be a link to a file outside the repository, so it was not opened.`, fix: 'Check these files by hand.' });
  if (skipped.tooLarge.length) add({ severity: 'info', kind: 'too-large-skipped', client: null, file: null, line: null, title: 'Large files not read', what: `${skipped.tooLarge.length} file${skipped.tooLarge.length > 1 ? 's' : ''} over the size limit (${list(skipped.tooLarge)}) ${skipped.tooLarge.length > 1 ? 'were' : 'was'} not opened.`, fix: 'Check them by hand if they can hold keys.' });
  if (reasons.length) {
    const left = candidates.length - tried;
    add({ severity: 'info', kind: 'scan-incomplete', client: null, file: null, line: null, title: 'Scan incomplete', what: `Stopped or skipped at ${reasons.join('; ')}${stop.hard ? `: ${left} file${left === 1 ? '' : 's'} found and not read${entries > lim.maxEntries || reasons.some((x) => x.includes('time')) ? ', and folders not listed' : ''}` : ''}. Files near the repository root and MCP client configs are read first.`, fix: 'Raise --max-files or --max-seconds, or scan a subfolder.' });
  }

  const skillsOut = [...skills.values()];
  const summary = summarize({ findings, servers, read: files, skills: skillsOut });
  Object.assign(summary, { filesRead, bytesRead: total, complete: reasons.length === 0, incomplete: reasons, skipped: { symlinks: skipped.symlinks.length, hardlinks: skipped.hardlinks.length, tooLarge: skipped.tooLarge.length, binary: skipped.binary, unreadable: skipped.unreadable.length } });
  const report = {
    tool: 'leeway-mcp scan', version: 1, mode: 'repo', generatedAt: (o.now ?? new Date()).toISOString(), platform: process.platform,
    repo: root, home: null, project: null, offline: true, readOnly: true, putLeewayInFront: FRONT_TEXT,
    limits: { maxFiles: lim.maxFiles, maxSeconds: lim.maxSeconds, maxFileBytes: lim.maxFileBytes, maxConfigBytes: lim.maxConfigBytes, maxTotalBytes: lim.maxTotalBytes },
    summary, findings, servers, files, skills: skillsOut, checked,
    note: 'Heuristic: it reads what files say, not what servers or code do. It is not a security audit. Nothing was sent over the network, nothing in the repository was run, and no file was changed.',
  };
  Object.defineProperty(report, '_secrets', { value: secrets, enumerable: false });
  return report;
}
