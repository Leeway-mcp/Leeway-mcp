// `leeway-mcp scan --repo <dir>`: agent payment risk in a repository, for a pull request check or a CI job.
//
// It reads the folder as it is on disk (in CI: the checkout), never the home folder or a system path, and:
//   - never follows a symlink or junction for reading, never reads a hard-linked file (it may be a link to a file outside
//     the folder), never opens a device, a pipe or an archive (.zip, .gz, .tar, ... are not read at all)
//   - reads a file only if its name says it is a config, an env file, a skill, a text or a source file. MCP client
//     configs and skill files are read up to 64 MB, env files line by line whatever their size, other files up to 1 MB
//     (bigger ones are listed, never opened)
//   - first reads the MCP client configs and skill folders at the repository root (looked up by name, before any
//     folder is listed), then walks the rest breadth first and reads MCP configs, skills, env files, text and source in
//     that order
//   - stops at 20,000 files, 256 MB in total, 200,000 directory entries (folders and files it would read), 32 levels or
//     120 seconds (checked inside a file too), and says so. A scan that stopped, or that could not read an MCP config,
//     a skill or an env file it found (too large, unreadable, a link to a file it cannot read), is incomplete: the CLI
//     exits 3 unless --allow-incomplete
//   - runs nothing from the repository (no git, no npm, no interpreter) and opens no network connection
// A finding names a repository-relative path with forward slashes. Secrets are reported by kind, line and fingerprint;
// a secret in a file or folder name is reported too and redacted wherever the name appears.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { parseJsonc, parseEnvLine, keyAssignments, scanLine, analyzeSourceText, leewayConfigChecks, SOURCE_EXT, resolveLocal } from './scan-core.js';
import {
  DOCS, FRONT_TEXT, SKILL_EXT, analyzeConfig, analyzeSkill, assignmentSecret, leewayCheckFinding, lineSecretFinding, recordSecret, summarize,
} from './scan-analyze.js';

export const REPO_DEFAULTS = {
  maxFiles: 20000, maxSeconds: 120, maxEntries: 200000, maxDepth: 32,
  maxFileBytes: 1024 * 1024, maxConfigBytes: 64 * 1024 * 1024, maxTotalBytes: 256 * 1024 * 1024,
};
// folders that hold installed or generated code, not the project's own files (listed in a note when present)
const SKIP_DIRS = new Set(['.git', '.hg', '.svn', 'node_modules', 'bower_components', '.venv', 'venv', '__pycache__', '.tox', '.mypy_cache', '.pytest_cache', '.ruff_cache', '.next', '.nuxt', '.turbo', '.parcel-cache', '.gradle', '.terraform']);
const VCS_DIRS = new Set(['.git', '.hg', '.svn']);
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
// what a client or an agent loads: a scan that could not read one of these is incomplete
const SENSITIVE = new Set(['mcp', 'skill', 'env']);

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

// stats as bigints: a Windows file index does not fit in a double, so a number comparison could call two files the same
const sameFile = (a, b) => a.ino === b.ino && a.dev === b.dev && a.size === b.size;
const isNoFollowAvailable = () => process.platform !== 'win32' && typeof fs.constants.O_NOFOLLOW === 'number';
// The file opened must sit at the path that was checked: lstat does not see a parent folder that was swapped for a
// symlink or junction after the walk listed it. Linux: the path the kernel holds for the open descriptor
// (/proc/self/fd); elsewhere the real path of the name, right after the open.
function openedElsewhere(fd, abs) {
  const want = path.resolve(abs);
  if (process.platform === 'linux') {
    try { return fs.readlinkSync(`/proc/self/fd/${fd}`) !== want; } catch { /* no /proc: compare the real path */ }
  }
  let real;
  try { real = fs.realpathSync.native(want); } catch { return true; }
  return process.platform === 'linux' ? real !== want : real.toLowerCase() !== want.toLowerCase();
}

/**
 * Opens one regular file read-only: lstat first (a symlink, a hard link, a device or a file over the cap is never
 * opened), open without following links and without blocking where the OS allows, then the opened file must be the one
 * lstat saw (and, on Linux, sit at the path that was checked).
 * @returns {{status: 'open', fd: number, size: number}|{status: string, error?: string, bytes?: number}}
 */
function openRepoFile(abs, maxBytes) {
  let st;
  try { st = fs.lstatSync(abs, { bigint: true }); } catch (e) { return { status: 'error', error: e.code || e.message }; }
  if (st.isSymbolicLink()) return { status: 'symlink' };
  if (!st.isFile()) return { status: 'not-a-file' };
  if (st.nlink > 1n) return { status: 'hardlink' };
  if (st.size > BigInt(Math.floor(maxBytes))) return { status: 'too-large', bytes: Number(st.size) };
  let fd;
  try {
    fd = isNoFollowAvailable() ? fs.openSync(abs, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | (fs.constants.O_NONBLOCK ?? 0)) : fs.openSync(abs, 'r');
  } catch (e) { return { status: e.code === 'ELOOP' ? 'symlink' : 'error', error: e.code || e.message }; }
  let ok = false;
  try {
    const fst = fs.fstatSync(fd, { bigint: true });
    if (!fst.isFile() || !sameFile(fst, st) || openedElsewhere(fd, abs)) return { status: 'changed' };
    ok = true;
    return { status: 'open', fd, size: Number(st.size) };
  } catch (e) { return { status: 'error', error: e.code || e.message }; } finally { if (!ok) try { fs.closeSync(fd); } catch { /* already closed */ } }
}

/**
 * Reads one regular file read-only (openRepoFile's checks), at most maxBytes.
 * binary: false keeps a file with NUL bytes (what a client or an agent loads is read whatever it holds)
 * @returns {{status: 'read', text: string, bytes: number}|{status: string, error?: string}}
 */
export function readRepoFile(abs, maxBytes, { binary = true } = {}) {
  const o = openRepoFile(abs, maxBytes);
  if (o.status !== 'open') return o;
  try {
    const buf = Buffer.alloc(Math.min(o.size, maxBytes) + 1);
    let n = 0;
    for (;;) {
      const r = fs.readSync(o.fd, buf, n, buf.length - n, n);
      if (r <= 0) break;
      n += r;
      if (n >= buf.length) return { status: 'too-large', bytes: n };
    }
    if (binary && buf.subarray(0, Math.min(n, 1024)).includes(0)) return { status: 'binary' };
    return { status: 'read', text: buf.toString('utf8', 0, n), bytes: n };
  } catch (e) { return { status: 'error', error: e.code || e.message }; } finally { try { fs.closeSync(o.fd); } catch { /* already closed */ } }
}

/**
 * Reads one regular file line by line (openRepoFile's checks), in 1 MB chunks, whatever its size up to maxBytes: an env
 * file padded past any size cap is still read to its end. A line longer than maxLine is cut there (its start is kept).
 * onLine(line, lineNumber) may throw to stop.
 * @returns {{status: 'read', bytes: number}|{status: string, error?: string}}
 */
export function readRepoLines(abs, maxBytes, onLine, { maxLine = 1024 * 1024 } = {}) {
  const o = openRepoFile(abs, maxBytes);
  if (o.status !== 'open') return o;
  try {
    const dec = new StringDecoder('utf8');
    const buf = Buffer.alloc(1024 * 1024);
    let carry = '', cut = false, n = 0, pos = 0, lineNo = 0;
    const emit = (line) => { lineNo++; onLine(line.endsWith('\r') ? line.slice(0, -1) : line, lineNo); };
    for (;;) {
      const r = fs.readSync(o.fd, buf, 0, Math.min(buf.length, o.size - pos), pos);
      if (r <= 0) break;
      pos += r; n += r;
      const chunk = dec.write(buf.subarray(0, r));
      let start = 0;
      for (let k = chunk.indexOf('\n'); k >= 0; k = chunk.indexOf('\n', start)) {
        const piece = chunk.slice(start, k);
        if (!cut) carry += piece.slice(0, Math.max(0, maxLine - carry.length));
        emit(carry); carry = ''; cut = false;
        start = k + 1;
      }
      if (!cut) { carry += chunk.slice(start, start + Math.max(0, maxLine - carry.length)); if (carry.length >= maxLine) cut = true; }
      if (pos >= o.size) break;
    }
    if (!cut) carry += dec.end();
    if (carry) emit(carry);
    return { status: 'read', bytes: n };
  } finally { try { fs.closeSync(o.fd); } catch { /* already closed */ } }
}

const norm = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
const inside = (child, parent) => norm(child) === norm(parent) || norm(child).startsWith(norm(parent.endsWith(path.sep) ? parent : parent + path.sep));

/**
 * Refuses a folder that is the home folder, holds it, or is a filesystem root. Returns the real path. The home check
 * compares paths and also the device and file id of the folder with those of the home folder and each folder above it,
 * so another spelling of the same folder (\\localhost\D$\..., a bind mount) is refused too.
 */
export function checkRepoRoot(dir) {
  const abs = path.resolve(dir);
  let st;
  try { st = fs.statSync(abs, { bigint: true }); } catch (e) { throw new Error(`--repo ${dir}: ${e.code === 'ENOENT' ? 'no such folder' : e.code || e.message}`); }
  if (!st.isDirectory()) throw new Error(`--repo ${dir}: not a folder`);
  const real = fs.realpathSync.native(abs);
  if (path.parse(real).root === real) throw new Error(`--repo ${dir}: a filesystem root is not a repository`);
  let home = null;
  try { home = fs.realpathSync.native(os.homedir()); } catch { /* no home folder */ }
  const refuse = () => { throw new Error(`--repo ${dir}: this folder is (or holds) your home folder; --repo scans one project. Run \`leeway-mcp scan\` without --repo for this machine`); };
  if (home && inside(home, real)) refuse();
  if (home && st.ino !== 0n) {
    for (let p = home; ; p = path.dirname(p)) {
      let h = null;
      try { h = fs.statSync(p, { bigint: true }); } catch { /* unreadable: the path check above stands */ }
      if (h && h.ino === st.ino && h.dev === st.dev) refuse();
      if (path.dirname(p) === p) break;
    }
  }
  return real;
}

const DEADLINE = Symbol('deadline');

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
  const timeLimit = `the ${lim.maxSeconds} s time limit`;

  const secrets = new Set(), findings = [], files = [], servers = [], checked = [];
  const add = (f) => findings.push(f);
  const seen = new Map();
  let ticks = 0;
  const tick = () => { if ((++ticks & 255) === 0 && clock() > deadline) throw DEADLINE; };
  const ctx = { secrets, seen, add, tick, repoRoot: root };

  // a secret in a file or folder name: every listed path is searched (each name once), reported, and redacted from
  // every output, the SARIF URI included
  const namesSeen = new Set();
  const listed = (rel) => {
    for (const seg of rel.split('/')) {
      if (namesSeen.has(seg)) continue;
      namesSeen.add(seg);
      const stem = seg.includes('.') ? seg.slice(0, seg.lastIndexOf('.')) : seg;
      for (const text of new Set([seg, stem])) {
        for (const hit of scanLine(text)) recordSecret(ctx, rel, hit, lineSecretFinding({ hit, client: null, file: rel, line: null, where: 'in this file or folder name' }));
      }
    }
    return rel;
  };

  /* 1. what to read: root MCP configs and skill folders by name first, then a breadth-first walk (names only) */
  const candidates = [];
  const have = new Set(); // repository-relative paths already queued
  const skipped = { symlinks: [], hardlinks: [], tooLarge: [], binary: 0, unreadable: [], dirs: new Map() };
  const unreadSensitive = []; // { rel, why }
  const linkedSensitive = []; // { rel, abs, cls }
  let entries = 0, iter = 0;
  const queue = [];
  const walked = new Set(); // folders (relative) listed before the walk
  let pre = 0; // 0: root MCP configs, 1: root skill folders, 2: the walk (read in that order)
  const want = (rel, abs, cls) => { if (have.has(rel)) return; have.add(rel); candidates.push({ rel, abs, cls, pre }); };
  for (const [suffix] of MCP_PATHS) {
    const abs = path.join(root, ...suffix.split('/'));
    let st; try { st = fs.lstatSync(abs); } catch { continue; }
    entries++;
    if (st.isSymbolicLink()) { have.add(suffix); linkedSensitive.push({ rel: listed(suffix), abs, cls: classify(suffix) }); } else if (st.isFile()) want(listed(suffix), abs, classify(suffix));
  }
  // a folder: its entries in name order, each counted against the entry limit only if it is a folder or a file to read
  const listDir = (absDir, rel, depth, out) => {
    let list;
    try { list = fs.readdirSync(absDir, { withFileTypes: true }); } catch { skipped.unreadable.push(listed(rel || '.')); return; }
    list.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of list) {
      if ((++iter & 255) === 0 && clock() > deadline) { halt(timeLimit); return; }
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isSymbolicLink()) {
        const cls = classify(r);
        if (cls && SENSITIVE.has(cls.type)) { if (!have.has(r)) { have.add(r); linkedSensitive.push({ rel: listed(r), abs: path.join(absDir, e.name), cls }); } } else skipped.symlinks.push(listed(r));
        continue;
      }
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name)) { if (!VCS_DIRS.has(e.name)) skipped.dirs.set(e.name, (skipped.dirs.get(e.name) ?? 0) + 1); continue; }
        if (walked.has(r)) continue;
        if (++entries > lim.maxEntries) { halt(`more than ${lim.maxEntries} directory entries`); return; }
        if (depth + 1 > lim.maxDepth) { note(`folders nested deeper than ${lim.maxDepth} levels (not read)`); continue; }
        out.push({ abs: path.join(absDir, e.name), rel: r, depth: depth + 1 });
      } else if (e.isFile()) {
        const cls = classify(r);
        if (!cls || have.has(r)) continue;
        if (++entries > lim.maxEntries) { halt(`more than ${lim.maxEntries} directory entries`); return; }
        want(listed(r), path.join(absDir, e.name), cls);
      }
    }
  };
  // the skill folders at the root, each walked to the end before anything else
  pre = 1;
  for (const [dir] of SKILL_DIRS) {
    const abs = path.join(root, ...dir.split('/'));
    let st; try { st = fs.lstatSync(abs); } catch { continue; }
    if (st.isSymbolicLink()) { have.add(dir); linkedSensitive.push({ rel: listed(dir), abs, cls: { type: 'skill-dir' } }); continue; }
    if (!st.isDirectory()) continue;
    walked.add(dir);
    const sub = [{ abs, rel: dir, depth: dir.split('/').length }];
    while (sub.length && !stop.hard) { const d = sub.shift(); listDir(d.abs, d.rel, d.depth, sub); }
  }
  pre = 2;
  queue.push({ abs: root, rel: '', depth: 0 });
  while (queue.length && !stop.hard) { const d = queue.shift(); listDir(d.abs, d.rel, d.depth, queue); }
  candidates.sort((a, b) => a.pre - b.pre || PRIORITY[a.cls.type] - PRIORITY[b.cls.type] || (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));

  /* 2. read and analyse, highest priority first */
  const skills = new Map();
  const codeHits = [];
  let total = 0, filesRead = 0, tried = 0;
  const partial = [];
  const sweep = (line, n, file, where, prev) => {
    if (line.length > 100000) line = line.slice(0, 100000); // a minified line: its start only
    for (const hit of scanLine(line, { prev })) recordSecret(ctx, file, hit, lineSecretFinding({ hit, client: null, file, line: n, where }));
  };
  const readOne = (c) => {
    const t = c.cls.type;
    if (t === 'env') {
      // line by line, to the end of the file: the only cap is what is left of the total read limit
      const leewayEnv = Object.create(null);
      let firstLeeway = null, prev = '';
      const r = readRepoLines(c.abs, lim.maxTotalBytes - total, (raw, n) => {
        tick();
        const line = raw.length > 100000 ? raw.slice(0, 100000) : raw;
        const a = parseEnvLine(line.replace(/^﻿/, ''), n);
        if (a?.name) {
          if (/^LEEWAY_/.test(a.name)) { leewayEnv[a.name] = a.value; firstLeeway ??= a.line; }
          if (!assignmentSecret(a, { ...ctx, client: null, file: c.rel, where: 'in this env file' })) sweep(`${a.name}=${a.value}`, a.line, c.rel, 'in this env file', prev);
        } else if (a) sweep(a.value, a.line, c.rel, 'in this env file', prev);
        prev = line.slice(-2000);
      });
      if (r.status === 'read') for (const f of leewayConfigChecks(leewayEnv)) add(leewayCheckFinding(f, { client: null, file: c.rel, line: firstLeeway, where: `the env file ${c.rel}` }));
      return r;
    }
    const r = readRepoFile(c.abs, SENSITIVE.has(t) ? lim.maxConfigBytes : lim.maxFileBytes, { binary: !SENSITIVE.has(t) });
    if (r.status !== 'read') return r;
    const text = r.text;
    if (t === 'mcp') {
      const cfg = { client: c.cls.client, kind: c.cls.kind, path: c.rel, scope: 'project' };
      const file = { client: cfg.client, path: c.rel, scope: 'project', kind: cfg.kind, status: 'read', servers: 0 };
      files.push(file);
      analyzeConfig(cfg, text, { ...ctx, servers, file, repo: true });
    } else if (t === 'skill') {
      const key = c.cls.root;
      if (!skills.has(key)) skills.set(key, { client: c.cls.client, path: key, scope: 'project', kind: c.cls.kind, files: 0, flagged: 0 });
      const entry = skills.get(key);
      entry.files++;
      const unit = c.rel.slice(key.length + 1).split('/')[0];
      analyzeSkill(c.cls, c.rel, unit, text, { ...ctx, entry });
    } else {
      // a JSON file with a top-level mcpServers object is an MCP config wherever it sits (examples, templates)
      if (/\.jsonc?$/i.test(c.rel) && /"mcpServers"\s*:/.test(text)) {
        let data = null;
        try { data = parseJsonc(text); } catch { /* not JSON: searched as text below */ }
        if (data && data.mcpServers && typeof data.mcpServers === 'object' && !Array.isArray(data.mcpServers)) {
          const cfg = { client: 'MCP config', kind: 'mcpServers', path: c.rel, scope: 'project' };
          const file = { client: cfg.client, path: c.rel, scope: 'project', kind: cfg.kind, status: 'read', servers: 0 };
          files.push(file);
          analyzeConfig(cfg, text, { ...ctx, servers, file, repo: true });
          return r;
        }
      }
      const covered = new Set();
      if (c.cls.assign) for (const a of keyAssignments(text)) if (assignmentSecret(a, { ...ctx, client: null, file: c.rel, where: 'in this file' })) covered.add(a.line);
      let prev = '';
      text.split(/\r?\n/).forEach((line, n) => {
        tick();
        if (!covered.has(n + 1)) sweep(line, n + 1, c.rel, t === 'source' ? 'in this source file' : 'in this file', prev);
        prev = line.length > 2000 ? line.slice(-2000) : line;
      });
      if (t === 'source') {
        const a = analyzeSourceText(text, { tick });
        if ((a.sdk || (a.signer && a.send)) && !a.leeway && !a.limit) codeHits.push({ rel: c.rel, a });
        if (a.optOut) add({
          severity: 'low', kind: 'leeway-unkeyed-owner-source', client: null, file: c.rel, line: a.optOut,
          title: 'Source sets Leeway\'s owner-key opt-out',
          what: `This file contains agent-can-approve, the value of LEEWAY_UNKEYED_OWNER (line ${a.optOut}): where it reaches the Leeway processes and no owner key is pinned, anything running as Leeway's OS user, the agent included, can approve and grant (heuristic: it matches the word, it does not follow the code). Fine for a throwaway testnet demo that sets it for testnets only.`,
          fix: `Set it only for testnet demos, never with a mainnet in LEEWAY_EXECUTION_CHAINS; for real use run \`leeway-mcp owner-key init\` and pin the key with LEEWAY_OWNER_PUBKEY (${DOCS}#lw405).`,
        });
      }
    }
    return r;
  };
  const fileDone = (c, r) => {
    const t = c.cls.type;
    if (r.status === 'read') { filesRead++; total += r.bytes; checked.push(c.rel); return; }
    if (r.status === 'symlink' || r.status === 'changed') skipped.symlinks.push(c.rel);
    else if (r.status === 'hardlink') skipped.hardlinks.push(c.rel);
    else if (r.status === 'too-large') skipped.tooLarge.push(c.rel);
    else if (r.status === 'binary') skipped.binary++;
    else skipped.unreadable.push(c.rel);
    if (!SENSITIVE.has(t)) return;
    if (t === 'env' && r.status === 'too-large') { halt(`the ${Math.round(lim.maxTotalBytes / 1048576)} MB read limit`); return; }
    const why = { symlink: 'a link', changed: 'reached through a linked folder, or changed while it was opened', hardlink: 'a hard-linked file', 'too-large': `larger than ${Math.round(lim.maxConfigBytes / 1048576)} MB`, 'not-a-file': 'not a regular file' }[r.status] ?? `unreadable (${r.error ?? r.status})`;
    unreadSensitive.push({ rel: c.rel, why, cls: c.cls });
  };
  for (const c of candidates) {
    if (filesRead >= lim.maxFiles) { halt(`the ${lim.maxFiles}-file limit`); break; }
    if (total >= lim.maxTotalBytes) { halt(`the ${Math.round(lim.maxTotalBytes / 1048576)} MB read limit`); break; }
    if (clock() > deadline) { halt(timeLimit); break; }
    tried++;
    let r;
    try { r = readOne(c); } catch (e) {
      if (e !== DEADLINE) throw e;
      partial.push(c.rel); checked.push(c.rel); filesRead++;
      halt(timeLimit);
      break;
    }
    fileDone(c, r);
    if (stop.hard) break;
  }
  // a linked MCP config, skill folder or env file: covered when the link resolves inside the repository to a file this
  // scan read; a link that resolves nowhere (a dangling link) has nothing to read; anything else was not covered
  const checkedSet = new Set(checked);
  for (const l of linkedSensitive) {
    // read hop by hop from the repository root, never resolved by the OS: every part lstat-ed before anything below it, a
    // hop to a network path or out of the repository ends it (hands-on review of 1.8.0, P2-2; review 180b, P2-A)
    const res = resolveLocal(l.abs, { base: root, within: root });
    if (res.status === 'network') { skipped.symlinks.push(l.rel); unreadSensitive.push({ rel: l.rel, why: 'a link to a network path (not followed)', cls: l.cls }); continue; }
    if (res.status === 'missing' || res.status === 'loop') { skipped.symlinks.push(l.rel); continue; } // nothing to read
    if (res.status === 'error') { skipped.symlinks.push(l.rel); unreadSensitive.push({ rel: l.rel, why: `a link this scan could not read (${res.error})`, cls: l.cls }); continue; }
    const real = res.status === 'ok' ? res.real : null;
    const rel = real !== null && inside(real, root) ? path.relative(root, real).split(path.sep).join('/') : null;
    const covered = rel !== null && (l.cls.type === 'skill-dir' ? true : checkedSet.has(rel));
    skipped.symlinks.push(l.rel);
    if (!covered) unreadSensitive.push({ rel: l.rel, why: rel === null ? 'a link to a path outside the repository' : 'a link to a file this scan did not read', cls: l.cls });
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
  for (const u of unreadSensitive) {
    const what = u.cls.type === 'mcp' ? `${u.cls.client} config` : u.cls.type === 'env' ? 'env file' : u.cls.type === 'skill-dir' ? 'skill folder' : 'skill';
    add({ severity: 'info', kind: 'unreadable', client: u.cls.client ?? null, file: u.rel, line: null, title: `${what[0].toUpperCase()}${what.slice(1)} not read`, what: `This ${what} is ${u.why}, so it was not read: anything in it is not covered, and the scan is incomplete.`, fix: 'Commit it as a regular file inside the repository (no link), keep it under the size limit, or check it by hand and pass --allow-incomplete.' });
  }
  if (unreadSensitive.length) note(`${unreadSensitive.length} MCP config${unreadSensitive.length > 1 ? 's, skills or env files' : ', skill or env file'} not read (${list(unreadSensitive.map((u) => u.rel))})`);
  if (partial.length) note(`${partial[0]} only partly read (stopped inside it at the time limit)`);
  if (skipped.symlinks.length) add({ severity: 'info', kind: 'symlink-skipped', client: null, file: null, line: null, title: 'Symlinks not followed', what: `${skipped.symlinks.length} symlink${skipped.symlinks.length > 1 ? 's' : ''} or junction${skipped.symlinks.length > 1 ? 's' : ''} skipped (${list(skipped.symlinks)}): --repo never follows a link, so whatever it points to is not covered (an MCP config, skill or env file behind a link counts as read only when the link leads to a file of this repository that was read).`, fix: 'Scan the target folder on its own if it belongs to this project.' });
  if (skipped.hardlinks.length) add({ severity: 'info', kind: 'hardlink-skipped', client: null, file: null, line: null, title: 'Hard-linked files not read', what: `${skipped.hardlinks.length} file${skipped.hardlinks.length > 1 ? 's have' : ' has'} more than one hard link (${list(skipped.hardlinks)}): such a file may be a link to a file outside the repository, so it was not opened.`, fix: 'Check these files by hand.' });
  if (skipped.tooLarge.length) add({ severity: 'info', kind: 'too-large-skipped', client: null, file: null, line: null, title: 'Large files not read', what: `${skipped.tooLarge.length} file${skipped.tooLarge.length > 1 ? 's' : ''} over the size limit (${list(skipped.tooLarge)}) ${skipped.tooLarge.length > 1 ? 'were' : 'was'} not opened.`, fix: 'Check them by hand if they can hold keys.' });
  if (skipped.dirs.size) {
    const names = [...skipped.dirs].map(([k, n]) => (n > 1 ? `${k} (${n})` : k));
    add({ severity: 'info', kind: 'skipped-folders', client: null, file: null, line: null, title: 'Folders of installed or generated code not read', what: `${list(names)}: these folders hold installed packages or build output and are never read. A key committed inside one of them is not covered.`, fix: 'Do not commit these folders; if one is committed, check it by hand.' });
  }
  if (reasons.length) {
    const left = candidates.length - tried;
    add({ severity: 'info', kind: 'scan-incomplete', client: null, file: null, line: null, title: 'Scan incomplete', what: `Stopped or skipped at ${reasons.join('; ')}${stop.hard ? `: ${left} file${left === 1 ? '' : 's'} found and not read${entries > lim.maxEntries || reasons.includes(timeLimit) ? ', and folders not listed' : ''}` : ''}. The MCP client configs and skill folders at the repository root are read before anything else; files further down are read in this order: MCP configs, skills, env files, text, source.`, fix: 'Raise --max-files or --max-seconds, scan a subfolder, or remove what pads the repository. The CLI exits 3 on an incomplete scan; --allow-incomplete accepts it (exit 0 when nothing else fails).' });
  }

  const skillsOut = [...skills.values()];
  const summary = summarize({ findings, servers, read: files, skills: skillsOut });
  Object.assign(summary, { filesRead, bytesRead: total, complete: reasons.length === 0, incomplete: reasons, skipped: { symlinks: skipped.symlinks.length, hardlinks: skipped.hardlinks.length, tooLarge: skipped.tooLarge.length, binary: skipped.binary, unreadable: skipped.unreadable.length, folders: [...skipped.dirs.values()].reduce((a, b) => a + b, 0) } });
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
