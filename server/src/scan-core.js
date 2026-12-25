// `leeway-mcp scan` core: pure functions (no fs, no network). scan.js reads the files and prints the report.
//
//   parseJsonc / parseTomlLite   config parsers that remember the line of every key (JSONC: comments, trailing commas)
//   clientLocations              where each AI client keeps its MCP config and skill folders, per OS (docs/SCAN.md
//                                lists the doc source of every path)
//   detectSecretValue            plain-text keys and seed phrases: a 64-hex key, a BIP-39 phrase (checksum checked), a
//                                base58 / WIF key, a Stripe live key, any literal under a key-like name. A finding
//                                carries a kind, a label and a fingerprint, never the value.
//   normalizeServers / analyzeServer / analyzeSkillText   what each server or skill can do with money
//
// Everything here is a heuristic: it flags what a config says, not what a server really does.
// Node built-ins and the embedded word list only: the scan loads no npm package (test/early-dispatch.js checks it), so
// the GitHub Action can run it from the pinned tarball without installing any dependency.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { BIP39_ENGLISH as english } from './bip39-english.js';

/* ------------------------------------------------------------------ line maps */
// Every parsed object or array maps its keys (or indexes) to the 1-based line they start on.
export const LINES = new WeakMap();
const setLine = (o, k, line) => { let m = LINES.get(o); if (!m) LINES.set(o, (m = new Map())); if (!m.has(k)) m.set(k, line); };
export const lineOf = (o, k) => (o && typeof o === 'object' ? LINES.get(o)?.get(k) ?? null : null);
const lineStarts = (s) => { const a = [0]; for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) === 10) a.push(i + 1); return a; };
const lineAt = (starts, pos) => { let lo = 0, hi = starts.length - 1; while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (starts[mid] <= pos) lo = mid; else hi = mid - 1; } return lo + 1; };
// objects without a prototype: a "__proto__" key in a config is data, never the object's prototype
const obj = () => Object.create(null);

/* ------------------------------------------------------------------ JSONC */
export function parseJsonc(input) {
  const s = String(input).replace(/^\uFEFF/, '');
  const starts = lineStarts(s);
  let i = 0;
  const fail = (msg) => { throw new Error(`${msg} at line ${lineAt(starts, Math.min(i, s.length))}`); };
  const ws = () => {
    for (;;) {
      const c = s[i];
      if (c === ' ' || c === '\t' || c === '\n' || c === '\r') i++;
      else if (c === '/' && s[i + 1] === '/') { while (i < s.length && s[i] !== '\n') i++; }
      else if (c === '/' && s[i + 1] === '*') { const e = s.indexOf('*/', i + 2); if (e < 0) fail('unterminated comment'); i = e + 2; }
      else return;
    }
  };
  const plain = /[^"\\\n]*/y; // the run of characters up to a quote, a backslash or a newline
  const str = () => {
    i++; let out = '';
    for (;;) {
      plain.lastIndex = i;
      const run = plain.exec(s)[0];
      if (run) { out += run; i += run.length; }
      if (i >= s.length) fail('unterminated string');
      const c = s[i++];
      if (c === '"') return out;
      if (c === '\\') {
        const e = s[i++];
        if (e === 'u') { const h = s.slice(i, i + 4); if (!/^[0-9a-fA-F]{4}$/.test(h)) fail('bad escape'); out += String.fromCharCode(parseInt(h, 16)); i += 4; }
        else out += { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', '/': '/', '\\': '\\', '"': '"' }[e] ?? fail('bad escape');
      } else if (c === '\n') fail('newline in string');
      else out += c;
    }
  };
  const value = (depth) => {
    if (depth > 200) fail('nested too deep');
    ws();
    const c = s[i];
    if (c === '{') {
      i++; const o = obj();
      for (;;) {
        ws();
        if (s[i] === '}') { i++; return o; }
        if (s[i] !== '"') fail('expected a key');
        const at = lineAt(starts, i);
        const k = str();
        ws(); if (s[i] !== ':') fail('expected :'); i++;
        o[k] = value(depth + 1); setLine(o, k, at);
        ws();
        if (s[i] === ',') { i++; continue; }
        if (s[i] === '}') { i++; return o; }
        fail('expected , or }');
      }
    }
    if (c === '[') {
      i++; const a = [];
      for (;;) {
        ws();
        if (s[i] === ']') { i++; return a; }
        setLine(a, a.length, lineAt(starts, i));
        a.push(value(depth + 1));
        ws();
        if (s[i] === ',') { i++; continue; }
        if (s[i] === ']') { i++; return a; }
        fail('expected , or ]');
      }
    }
    if (c === '"') return str();
    const m = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(s.slice(i, i + 64));
    if (!m) fail('unexpected character');
    i += m[0].length;
    return m[0] === 'true' ? true : m[0] === 'false' ? false : m[0] === 'null' ? null : Number(m[0]);
  };
  const v = value(0);
  ws();
  if (i < s.length) fail('unexpected text after the end');
  return v;
}

/* ------------------------------------------------------------------ TOML (the part Codex configs use) */
// Tables, array tables, dotted / quoted keys, strings (basic, literal, multi-line), numbers, booleans, dates (kept as
// text), arrays and inline tables. Enough for [mcp_servers.<name>] blocks; anything else is an error and the file is
// still scanned line by line for secrets.
export function parseTomlLite(input) {
  const s = String(input).replace(/^\uFEFF/, '');
  const starts = lineStarts(s);
  let i = 0;
  const fail = (msg) => { throw new Error(`${msg} at line ${lineAt(starts, Math.min(i, s.length))}`); };
  const root = obj();
  const spaces = () => { while (s[i] === ' ' || s[i] === '\t') i++; };
  const comment = () => { if (s[i] === '#') while (i < s.length && s[i] !== '\n') i++; };
  const blank = () => { for (;;) { spaces(); comment(); if (s[i] === '\n' || s[i] === '\r') i++; else return; } };
  const endOfLine = () => { spaces(); comment(); if (s[i] === '\r') i++; if (i < s.length && s[i] !== '\n') fail('expected the end of the line'); i++; };
  const basic = (multi) => {
    let out = '';
    for (;;) {
      if (i >= s.length) fail('unterminated string');
      if (multi ? s.startsWith('"""', i) : s[i] === '"') { i += multi ? 3 : 1; return out; }
      const c = s[i++];
      if (c === '\\') {
        const e = s[i++];
        if (multi && (e === '\n' || e === '\r' || e === ' ' || e === '\t')) { while (/[\s]/.test(s[i] ?? '')) i++; continue; }
        if (e === 'u' || e === 'U') { const n = e === 'u' ? 4 : 8; const h = s.slice(i, i + n); if (!new RegExp(`^[0-9a-fA-F]{${n}}$`).test(h)) fail('bad escape'); out += String.fromCodePoint(parseInt(h, 16)); i += n; }
        else out += { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', e: '\x1b', '\\': '\\', '"': '"' }[e] ?? fail('bad escape');
      } else if (c === '\n' && !multi) fail('newline in string');
      else out += c;
    }
  };
  const literal = (multi) => {
    const end = multi ? "'''" : "'";
    const e = s.indexOf(end, i);
    if (e < 0) fail('unterminated string');
    const out = s.slice(i, e);
    if (!multi && out.includes('\n')) fail('newline in string');
    i = e + end.length;
    return out;
  };
  const string = () => {
    if (s.startsWith('"""', i)) { i += 3; if (s[i] === '\r') i++; if (s[i] === '\n') i++; return basic(true); }
    if (s.startsWith("'''", i)) { i += 3; if (s[i] === '\r') i++; if (s[i] === '\n') i++; return literal(true); }
    if (s[i] === '"') { i++; return basic(false); }
    i++; return literal(false);
  };
  const key = () => {
    const parts = [];
    for (;;) {
      spaces();
      if (s[i] === '"' || s[i] === "'") parts.push(string());
      else { const m = /^[A-Za-z0-9_-]+/.exec(s.slice(i, i + 256)); if (!m) fail('expected a key'); parts.push(m[0]); i += m[0].length; }
      spaces();
      if (s[i] === '.') { i++; continue; }
      return parts;
    }
  };
  const value = (depth) => {
    if (depth > 100) fail('nested too deep');
    spaces();
    const c = s[i];
    if (c === '"' || c === "'") return string();
    if (c === '[') {
      i++; const a = [];
      for (;;) {
        blank();
        if (s[i] === ']') { i++; return a; }
        setLine(a, a.length, lineAt(starts, i));
        a.push(value(depth + 1));
        blank();
        if (s[i] === ',') { i++; continue; }
        if (s[i] === ']') { i++; return a; }
        fail('expected , or ]');
      }
    }
    if (c === '{') {
      i++; const o = obj();
      spaces();
      if (s[i] === '}') { i++; return o; }
      for (;;) {
        const at = lineAt(starts, i);
        const k = key();
        if (s[i] !== '=') fail('expected =');
        i++;
        assign(o, k, value(depth + 1), at);
        spaces();
        if (s[i] === ',') { i++; continue; }
        if (s[i] === '}') { i++; return o; }
        fail('expected , or }');
      }
    }
    const m = /^[^\s,\]}#]+(?: \d\d:\d\d[^\s,\]}#]*)?/.exec(s.slice(i, i + 128));
    if (!m) fail('expected a value');
    i += m[0].length;
    const t = m[0];
    if (t === 'true') return true;
    if (t === 'false') return false;
    if (/^[+-]?(\d[\d_]*)(\.\d[\d_]*)?([eE][+-]?\d+)?$/.test(t)) return Number(t.replace(/_/g, ''));
    if (/^[+-]?(inf|nan)$/.test(t) || /^0[xob][0-9a-fA-F_]+$/.test(t)) return t;
    if (/^\d{4}-\d\d-\d\d/.test(t) || /^\d\d:\d\d/.test(t)) return t;
    fail('unknown value');
  };
  // A key path goes through tables only: own keys of the parser's own (prototype-less) tables, and the last table of an
  // array made by a [[header]]. A plain array value (a = [...]) or anything inherited is never descended into, so no
  // header can reach Array.prototype or Object.prototype.
  const tableArrays = new WeakSet();
  const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
  const descend = (base, parts, at) => {
    let o = base;
    for (const p of parts) {
      if (!own(o, p)) { o[p] = obj(); setLine(o, p, at); }
      const next = o[p];
      if (Array.isArray(next)) { if (!tableArrays.has(next) || !next.length) fail('key redefined'); o = next[next.length - 1]; } else o = next;
      if (!o || typeof o !== 'object' || Array.isArray(o)) fail('key redefined');
    }
    return o;
  };
  function assign(o, parts, v, at) {
    const target = descend(o, parts.slice(0, -1), at);
    const k = parts[parts.length - 1];
    target[k] = v; setLine(target, k, at);
  }
  let table = root;
  for (;;) {
    blank();
    if (i >= s.length) break;
    const at = lineAt(starts, i);
    if (s.startsWith('[[', i)) {
      i += 2; const parts = key(); if (!s.startsWith(']]', i)) fail('expected ]]'); i += 2;
      const parent = descend(root, parts.slice(0, -1), at);
      const k = parts[parts.length - 1];
      if (!own(parent, k)) { parent[k] = []; tableArrays.add(parent[k]); setLine(parent, k, at); }
      if (!Array.isArray(parent[k]) || !tableArrays.has(parent[k])) fail('key redefined');
      table = obj(); parent[k].push(table);
      endOfLine();
    } else if (s[i] === '[') {
      i++; const parts = key(); if (s[i] !== ']') fail('expected ]'); i++;
      table = descend(root, parts, at);
      endOfLine();
    } else {
      const k = key();
      if (s[i] !== '=') fail('expected =');
      i++;
      assign(table, k, value(0), at);
      endOfLine();
    }
  }
  return root;
}

/* ------------------------------------------------------------------ where the clients keep their config */
// kind: 'mcpServers' (JSON, top-level mcpServers), 'claude-json' (~/.claude.json: mcpServers + projects.*.mcpServers),
// 'vscode-servers' (JSON, top-level servers), 'vscode-settings' (settings.json, mcp.servers), 'zed' (context_servers),
// 'codex' (TOML, [mcp_servers.*]), 'claude-settings' (permissions.allow + enabledPlugins)
export const CLIENTS = ['Claude Desktop', 'Claude Code', 'Cursor', 'VS Code', 'VS Code Insiders', 'GitHub Copilot', 'Windsurf', 'Devin Desktop', 'Cline', 'Zed', 'Codex'];
export const MAX_CONFIG_BYTES = 4 * 1024 * 1024;
export const MAX_CLAUDE_JSON_BYTES = 64 * 1024 * 1024; // ~/.claude.json also holds per-project history and grows

/**
 * @param {{platform: 'win32'|'darwin'|'linux', home: string, env?: object, project?: string|null, systemRoot?: string|null, fixture?: boolean}} o
 *   env: only read when not a fixture (APPDATA, XDG_CONFIG_HOME, CLAUDE_CONFIG_DIR, CODEX_HOME, COPILOT_HOME,
 *   CLINE_MCP_SETTINGS_PATH, ProgramFiles)
 * @returns {{configs: {client, kind, path, scope}[], skills: {client, path, scope, kind}[]}}
 */
export function clientLocations({ platform, home, env = {}, project = null, systemRoot = null, fixture = false }) {
  const j = (...p) => path.join(...p);
  const E = fixture ? {} : env;
  const win = platform === 'win32', mac = platform === 'darwin';
  const appData = win ? (E.APPDATA || j(home, 'AppData', 'Roaming')) : null;
  const xdg = E.XDG_CONFIG_HOME || j(home, '.config');
  // the folder Electron apps use for per-user data: %APPDATA%, ~/Library/Application Support, $XDG_CONFIG_HOME
  const userData = win ? appData : mac ? j(home, 'Library', 'Application Support') : xdg;
  const configs = [];
  const skills = [];
  const c = (client, kind, p, scope = 'user') => configs.push({ client, kind, path: p, scope });
  const sk = (client, p, scope = 'user', kind = 'skills') => skills.push({ client, path: p, scope, kind });

  c('Claude Desktop', 'mcpServers', j(userData, 'Claude', 'claude_desktop_config.json'));
  // CLAUDE_CONFIG_DIR moves ~/.claude (settings, skills, agents, commands) and the .claude.json kept in it
  const claudeDir = E.CLAUDE_CONFIG_DIR || j(home, '.claude');
  c('Claude Code', 'claude-json', j(home, '.claude.json'));
  if (E.CLAUDE_CONFIG_DIR) c('Claude Code', 'claude-json', j(claudeDir, '.claude.json'));
  c('Claude Code', 'claude-settings', j(claudeDir, 'settings.json'));
  sk('Claude Code', j(claudeDir, 'skills'));
  sk('Claude Code', j(claudeDir, 'agents'), 'user', 'agents');
  sk('Claude Code', j(claudeDir, 'commands'), 'user', 'commands');
  c('Cursor', 'mcpServers', j(home, '.cursor', 'mcp.json'));
  sk('Cursor', j(home, '.cursor', 'skills'));
  for (const [client, dir] of [['VS Code', 'Code'], ['VS Code Insiders', 'Code - Insiders']]) {
    c(client, 'vscode-servers', j(userData, dir, 'User', 'mcp.json'));
    c(client, 'vscode-settings', j(userData, dir, 'User', 'settings.json'));
    c('Cline', 'mcpServers', j(userData, dir, 'User', 'globalStorage', 'saoudrizwan.claude-dev', 'settings', 'cline_mcp_settings.json'), client);
  }
  c('GitHub Copilot', 'mcpServers', j(E.COPILOT_HOME || j(home, '.copilot'), 'mcp-config.json'));
  c('Cline', 'mcpServers', E.CLINE_MCP_SETTINGS_PATH || j(home, '.cline', 'data', 'settings', 'cline_mcp_settings.json'), 'Cline CLI');
  c('Windsurf', 'mcpServers', j(home, '.codeium', 'windsurf', 'mcp_config.json'));
  c('Windsurf', 'mcpServers', j(home, '.codeium', 'windsurf-next', 'mcp_config.json'), 'Windsurf Next');
  c('Windsurf', 'mcpServers', j(home, '.codeium', 'mcp_config.json'), 'Windsurf plugins');
  c('Devin Desktop', 'mcpServers', win ? j(appData, 'devin', 'mcp_config.json') : j(xdg, 'devin', 'mcp_config.json'));
  sk('Devin Desktop', win ? j(appData, 'devin', 'skills') : j(xdg, 'devin', 'skills'));
  c('Zed', 'zed', win ? j(appData, 'Zed', 'settings.json') : mac ? j(home, '.config', 'zed', 'settings.json') : j(xdg, 'zed', 'settings.json'));
  const codexHome = E.CODEX_HOME || j(home, '.codex');
  c('Codex', 'codex', j(codexHome, 'config.toml'));
  sk('Codex', j(codexHome, 'skills'));
  sk('Codex', j(home, '.agents', 'skills'), 'user');

  // system-wide files: on a real machine only (a fixture home names its own stand-in root with systemRoot)
  const sys = systemRoot ?? (fixture ? null : win ? (E.ProgramFiles || 'C:\\Program Files') : '/');
  if (sys) {
    if (win) c('Claude Code', 'mcpServers', j(sys, ...(systemRoot ? ['Program Files'] : []), 'ClaudeCode', 'managed-mcp.json'), 'managed');
    else if (mac) c('Claude Code', 'mcpServers', j(sys, 'Library', 'Application Support', 'ClaudeCode', 'managed-mcp.json'), 'managed');
    else {
      c('Claude Code', 'mcpServers', j(sys, 'etc', 'claude-code', 'managed-mcp.json'), 'managed');
      sk('Claude Code', j(sys, 'etc', 'claude-code', '.claude', 'skills'), 'managed');
    }
    if (!win) sk('Codex', j(sys, 'etc', 'codex', 'skills'), 'admin');
  }

  if (project) {
    const p = (...x) => j(project, ...x);
    c('Claude Code', 'mcpServers', p('.mcp.json'), 'project');
    c('Claude Code', 'claude-settings', p('.claude', 'settings.json'), 'project');
    c('Claude Code', 'claude-settings', p('.claude', 'settings.local.json'), 'project');
    c('Cursor', 'mcpServers', p('.cursor', 'mcp.json'), 'project');
    c('VS Code', 'vscode-servers', p('.vscode', 'mcp.json'), 'project');
    c('Codex', 'codex', p('.codex', 'config.toml'), 'project');
    c('Zed', 'zed', p('.zed', 'settings.json'), 'project');
    c('Devin Desktop', 'mcpServers', p('.devin', 'mcp_config.json'), 'project');
    c('Devin Desktop', 'mcpServers', p('.devin', 'mcp_config.local.json'), 'project');
    sk('Claude Code', p('.claude', 'skills'), 'project');
    sk('Claude Code', p('.claude', 'agents'), 'project', 'agents');
    sk('Claude Code', p('.claude', 'commands'), 'project', 'commands');
    sk('Codex', p('.agents', 'skills'), 'project');
    sk('Codex', p('.codex', 'skills'), 'project');
    sk('Cursor', p('.cursor', 'skills'), 'project');
    sk('Devin Desktop', p('.devin', 'skills'), 'project');
    sk('Windsurf', p('.windsurf', 'skills'), 'project');
  }
  // one entry per file (a project folder that is the home folder, or two clients sharing a path)
  const seen = new Set();
  const uniq = (list) => list.filter((x) => { const k = path.resolve(x.path).toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; });
  const cfg = uniq(configs);
  seen.clear();
  return { configs: cfg, skills: uniq(skills) };
}

/* ------------------------------------------------------------------ secrets */
const WORDS = new Map(english.map((w, n) => [w, n]));
export const fingerprint = (value) => { const h = crypto.createHash('sha256').update(String(value)).digest('hex'); return `${h.slice(0, 4)}…${h.slice(-4)}`; };

// true when the words (all in the BIP-39 English list) carry a valid checksum
export function bip39Valid(words) {
  if (![12, 15, 18, 21, 24].includes(words.length)) return false;
  let bits = 0n;
  for (const w of words) { const n = WORDS.get(w); if (n === undefined) return false; bits = (bits << 11n) | BigInt(n); }
  const total = words.length * 11, cs = total / 33, entBits = total - cs;
  const ent = bits >> BigInt(cs);
  const entropy = Buffer.from(ent.toString(16).padStart(entBits / 4, '0'), 'hex');
  const hash = crypto.createHash('sha256').update(entropy).digest();
  const want = BigInt(hash[0]) >> BigInt(8 - cs);
  return (bits & ((1n << BigInt(cs)) - 1n)) === want;
}

// Runs of 12+ BIP-39 words in a text, separated by spaces, tabs, commas or semicolons. Each run gives
// { words, valid, exact, edge, start, end }:
//   valid  a window of 12-24 words with a good checksum (words: that window)
//   exact  the window is the whole run once up to three words that name it ("seed", "phrase", "secret", "wallet",
//          "word", "key", "private") are taken off each end: one in 16 orderings of any 12 list words has a valid
//          checksum, so a window inside a longer list of words (tags, prose) means little
//   edge   such a naming word was taken off an end
//   start, end  the character span of the run without its naming words (to look for context outside it)
// exactOnly: only the whole run is checked (one checksum per run), as scanLine needs.
// A linear scan (no regular expression over a whole run: a megabyte of word-list words would make a backtracking
// regex run out of memory).
const isLetter = (c) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
const isSep = (c) => c === 32 || c === 9 || c === 44 || c === 59;
const SIZES = [24, 21, 18, 15, 12];
const NAMING_WORDS = new Set(['seed', 'phrase', 'secret', 'wallet', 'word', 'key', 'private']);
export function findMnemonics(text, { exactOnly = false } = {}) {
  const out = [];
  const s = String(text);
  if (s.length < 47) return out; // 12 words of at least 3 letters and 11 separators
  let run = []; // { w, s, e }
  const flush = () => {
    if (run.length >= 12) {
      let lead = 0, trail = 0;
      while (lead < 3 && lead < run.length && NAMING_WORDS.has(run[lead].w)) lead++;
      while (trail < 3 && run.length - trail - 1 > lead && NAMING_WORDS.has(run[run.length - 1 - trail].w)) trail++;
      // every naming word is on the BIP-39 list too, so one at an end may be the phrase's own first or last word
      // ("secret …", "… seed": about 1 phrase in 150): fewer of them taken off are tried as well, most taken off first
      let core = null, found = null;
      for (let a = lead; a >= 0 && !found; a--) {
        for (let b = trail; b >= 0 && !found; b--) {
          const w = run.slice(a, run.length - b).map((x) => x.w);
          if (SIZES.includes(w.length) && bip39Valid(w)) { core = found = w; lead = a; trail = b; }
        }
      }
      if (!found && !exactOnly) {
        const words = run.map((x) => x.w);
        // a phrase is at most 24 words: in a longer run only its first and last 48 words are searched, so a file of
        // nothing but word-list words costs linear time, not a checksum per window
        const parts = words.length > 96 ? [words.slice(0, 48), words.slice(-48)] : [words];
        for (const part of parts) {
          for (const size of SIZES) {
            for (let k = 0; k + size <= part.length && !found; k++) if (bip39Valid(part.slice(k, k + size))) found = part.slice(k, k + size);
            if (found) break;
          }
          if (found) break;
        }
      }
      const all = run.map((x) => x.w);
      out.push({
        words: found ?? (all.length > 96 ? [...all.slice(0, 48), ...all.slice(-48)] : all), valid: Boolean(found),
        exact: found === core, edge: lead + trail > 0, start: run[lead].s, end: run[run.length - 1 - trail].e,
      });
    }
    run = [];
  };
  const n = s.length;
  let i = 0;
  while (i < n) {
    let j = i;
    while (j < n && isLetter(s.charCodeAt(j))) j++;
    if (j > i) {
      const w = s.slice(i, j).toLowerCase();
      // past 100 words a run can no longer be a whole phrase: keep its first 48 and slide its last 48 (bounded memory)
      if (WORDS.has(w)) { run.push({ w, s: i, e: j }); if (run.length > 100) run.splice(48, 1); } else flush();
      i = j;
    }
    let k = i;
    while (k < n && isSep(s.charCodeAt(k))) k++;
    if (k > i) i = k;
    else if (i < n && !isLetter(s.charCodeAt(i))) { flush(); i++; } // any other character ends a run
  }
  flush();
  return out;
}

export const KEYLIKE_NAME = /(PRIV(?:ATE)?[_ -]?KEY|MNEMONIC|SEED|PASS[_ -]?PHRASE|RECOVERY[_ -]?PHRASE|KEY[_ -]?PAIR|WALLET[_ -]?(?:KEY|SECRET)|SIGN(?:ER|ING)[_ -]?KEY|DEPLOYER[_ -]?KEY|OWNER[_ -]?KEY|ACCOUNT[_ -]?KEY|SECRET[_ -]?KEY|KEY[_ -]?SECRET|API[_ -]?SECRET|(?:^|[_-])PK(?:$|[_-]))/i;
const GENERIC_SECRET_NAME = /(SECRET|TOKEN|PASSWORD|API[_-]?KEY|ACCESS[_-]?KEY|CREDENTIAL)/i;
// names of things that are not the secret itself: CDP_API_KEY_NAME, TOKEN_URL, SECRET_FILE, KEY_ID
const NOT_SECRET_NAME = /(_|-)(NAME|ID|URL|URI|PATH|FILE|DIR|HOST|REGION|TYPE|ENDPOINT|ADDRESS)$/i;
// ${VAR}, ${env:VAR}, ${input:id}, $VAR, env:VAR, {{VAR}}, ${{ secrets.X }} (GitHub Actions): the value is looked up
// elsewhere, not stored here
export const isReference = (v) => /^\s*(\$\{\{[^}]+\}\}|\$\{[^}]+\}|\$[A-Za-z_][A-Za-z0-9_]*|env:[A-Za-z_][A-Za-z0-9_]*|\{\{[^}]+\}\})\s*$/.test(v);
// a value that ends in xxx or ... (sk_test_xxx, 0xabc...) is an example, not a key. Placeholders are short: a value over
// 256 characters is never one, which also keeps these expressions linear (no backtracking over a long run of x or space)
const isPlaceholder = (v) => {
  if (v.length > 256) return false;
  const t = v.trim();
  return /(?:xxx|XXX|\.\.\.|…)$/.test(t) || /^(?:<[^>]*>|\[[^\]]*\]|x{4,}|\*{3,}|\.{3}|your[_ -].*|changeme|change[_ -]me|todo|tbd|replace[_ -]?(?:me|with.*)?|example.*|placeholder|none|null|false|true|0x0*|0+)$/i.test(t);
};
// the text before an unquoted " #" comment (a linear search: /\s+#.*$/ is quadratic on a long run of spaces)
const beforeComment = (v) => { const m = /\s#/.exec(v); return (m ? v.slice(0, m.index) : v).trim(); };
const HEX64 = /(?:^|[^0-9a-fA-F])(?:0x)?([0-9a-fA-F]{64})(?![0-9a-fA-F])/;
const BASE58_KEY = /(?:^|[^1-9A-HJ-NP-Za-km-z])([1-9A-HJ-NP-Za-km-z]{86,90})(?![1-9A-HJ-NP-Za-km-z])/;
const WIF_KEY = /(?:^|[^1-9A-HJ-NP-Za-km-z])([5KL][1-9A-HJ-NP-Za-km-z]{50,51})(?![1-9A-HJ-NP-Za-km-z])/;
const STRIPE_LIVE = /\b((?:sk|rk)_live_[0-9A-Za-z]{10,})/;
const allSame = (h) => /^(.)\1*$/.test(h);

// Well-known public test values: the Hardhat / Anvil / Foundry default mnemonic and the private keys of its first ten
// accounts (m/44'/60'/0'/0/0..9; test/scan-repo.js derives them again), and the BIP-39 test vector "abandon x11
// about". Anyone can sign with them, so they are reported (never fund them), but low, not as a leaked key.
const PUBLIC_TEST_SECRETS = new Map([
  ['test test test test test test test test test test test junk', 'the Hardhat / Anvil default seed phrase'],
  ['abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about', 'the BIP-39 test vector seed phrase'],
  ...['ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80', '59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d',
    '5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a', '7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6',
    '47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a', '8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba',
    '92db14e403b83dfe3df233f83dfa3a0d7096f21ca9b0d6d6b8d88b2b4ec1564e', '4bbbf85ce3377467afe5d46f804f221813b2bb87f24d81f60f1fcdbf7cbf4356',
    'dbda1821b80551c9d65939329250298aa3472ba22feea921c0cf5d620ea67b97', '2a871d0798f97d79848a013d4936a73bf4cc922c825d33c1cf7073dff6d409c6',
  ].map((k, n) => [k, `the private key of Hardhat / Anvil default account ${n}`]),
]);
export const PUBLIC_TEST_KEYS = [...PUBLIC_TEST_SECRETS.keys()].filter((k) => !k.includes(' '));
/** A hit whose value is a well-known public test key or phrase becomes a low 'public-test-key' finding. */
export function publicTest(h) {
  if (!h) return h;
  const norm = String(h.secret).trim().toLowerCase().replace(/^0x/, '').replace(/[\s,;]+/g, ' ');
  const what = PUBLIC_TEST_SECRETS.get(norm);
  return what ? { ...h, kind: 'public-test-key', label: `${what} (public: anyone can sign with it)`, severity: 'low', testOf: h.kind } : h;
}

/**
 * What a plain-text value is, without ever returning it: { kind, label, severity, secret, fingerprint } or null.
 * secret: the exact text to redact from any output (kept in memory only, never printed or written).
 * @param {string} value
 * @param {{name?: string, where?: 'env'|'arg'|'header'|'setting'|'url'}} ctx
 */
export function detectSecretValue(value, { name = '', where = 'env' } = {}) {
  if (typeof value !== 'string') return null;
  const v = value.trim();
  if (!v || isReference(v)) return null;
  const keyName = KEYLIKE_NAME.test(name);
  const hit = (kind, label, severity, secret) => publicTest({ kind, label, severity, secret, fingerprint: fingerprint(secret) });
  // a 64-hex value is a private key under a key-like name; a whole value of 64 hex characters elsewhere in env, args or
  // settings may be one (or a hash); 64 hex characters inside longer text under another name (a transaction hash in a
  // note) are not flagged
  const hex = HEX64.exec(v);
  if (hex && !allSame(hex[1])) {
    const pre = v.slice(Math.max(0, hex.index), hex.index + hex[0].length).includes('0x') ? '0x' : '';
    if (keyName) return hit('hex-key', 'a 64-hex private key', 'critical', pre + hex[1]);
    if (/^(0x)?[0-9a-fA-F]{64}$/.test(v) && where !== 'url') return hit('hex-key', 'a 64-hex value (a private key, or a hash)', 'high', pre + hex[1]);
  }
  // a seed phrase is critical under a key-like name (MNEMONIC, SEED_PHRASE, ...); elsewhere only a value that is
  // exactly a phrase counts, as a high plain-text secret (one in 16 lists of 12 word-list words passes the checksum)
  for (const m of findMnemonics(v)) {
    if (m.valid && keyName) return hit('seed-phrase', `a ${m.words.length}-word seed phrase (valid BIP-39 checksum)`, 'critical', m.words.join(' '));
    if (m.valid && m.exact) return hit('seed-phrase', `a ${m.words.length}-word seed phrase (valid BIP-39 checksum) under the name ${name || 'of a value'}, which does not say it is one`, 'high', m.words.join(' '));
    if (keyName) return hit('seed-phrase', `${m.words.length} seed-phrase words (checksum does not match: a typo or part of a phrase)`, 'high', m.words.join(' '));
  }
  if (keyName || where === 'env' || where === 'setting') {
    const b58 = BASE58_KEY.exec(v);
    if (b58) return hit('base58-key', `a ${b58[1].length}-character base58 secret key (Solana style)`, 'critical', b58[1]);
    const wif = WIF_KEY.exec(v);
    if (wif && keyName) return hit('wif-key', 'a WIF private key (Bitcoin style)', 'critical', wif[1]);
    const arr = /^\[\s*(\d{1,3}\s*,\s*){63}\d{1,3}\s*\]$/.test(v);
    if (arr) return hit('keypair-array', 'a 64-byte keypair array (Solana keypair file format)', 'critical', v);
  }
  const stripe = STRIPE_LIVE.exec(v);
  if (stripe) return hit('stripe-live-key', 'a Stripe live secret key', 'high', stripe[1]);
  if (NOT_SECRET_NAME.test(name)) return null;
  if (keyName && v.length >= 8 && !isPlaceholder(v) && (where === 'env' || where === 'setting' || where === 'header')) return hit('secret-value', `a plain-text value in ${name}`, 'high', v);
  if (GENERIC_SECRET_NAME.test(name) && v.length >= 12 && !isPlaceholder(v) && (where === 'env' || where === 'setting' || where === 'header')) return hit('secret-value', `a plain-text secret in ${name}`, 'medium', v);
  return null;
}

// A line of raw text (a comment, a file that did not parse, a skill): a 64-hex value next to a key-like word, a base58
// key next to one, a Stripe live key, or a seed phrase. A bare 64-hex value (a transaction hash, a digest) is not
// flagged. A seed phrase counts only when a whole run of word-list words is exactly 12, 15, 18, 21 or 24 words with a
// valid checksum, and then:
//   critical  a word that names it (mnemonic, seed, recovery, secret phrase, wallet, ...) is on the line outside the run
//             or on the line before (`prev`), or the run is 24 words (1 in 256 by chance)
//   high      nothing names it, but the run is the whole line (only quotes, brackets and punctuation around it)
//   nothing   a run among other text with no naming word (a list of tags, a sentence)
const KEY_WORDS = /(priv(?:ate)?[_ -]?key|secret[_ -]?key|signing[_ -]?key|signer[_ -]?key|wallet[_ -]?key|mnemonic|seed|recovery[_ -]?phrase|keypair|\bpk\b|_pk\b|\bpk_)/i;
const SEED_CONTEXT = /(mnemonic|seed|recovery|restore|backup|secret|pass[_ -]?phrase|phrase|wallet|priv(?:ate)?[_ -]?key|keystore)/i;
const ONLY_PUNCT = /^[\s"'`[\]{}()<>,;:.=|*#-]*$/;
export function scanLine(line, { prev = '' } = {}) {
  const hits = [];
  const hex = new RegExp(HEX64.source, 'g');
  if (KEY_WORDS.test(line)) {
    for (const m of line.matchAll(hex)) {
      if (allSame(m[1])) continue;
      const pre = m[0].includes('0x') ? '0x' : '';
      hits.push({ kind: 'hex-key', label: 'a 64-hex private key', severity: 'critical', secret: pre + m[1], fingerprint: fingerprint(pre + m[1]) });
    }
    const b58 = BASE58_KEY.exec(line);
    if (b58) hits.push({ kind: 'base58-key', label: `a ${b58[1].length}-character base58 secret key (Solana style)`, severity: 'critical', secret: b58[1], fingerprint: fingerprint(b58[1]) });
  }
  for (const m of findMnemonics(line, { exactOnly: true })) {
    if (!m.valid) continue;
    const secret = m.words.join(' ');
    const base = { kind: 'seed-phrase', secret, fingerprint: fingerprint(secret) };
    // a public test phrase (Hardhat, the BIP-39 vector) is always reported, as low (publicTest below)
    if (publicTest(base).kind === 'public-test-key') { hits.push({ ...base, label: '', severity: 'critical' }); continue; }
    const outside = `${line.slice(0, m.start)} ${line.slice(m.end)}`;
    if (m.edge || m.words.length === 24 || SEED_CONTEXT.test(outside) || SEED_CONTEXT.test(String(prev))) hits.push({ ...base, label: `a ${m.words.length}-word seed phrase (valid BIP-39 checksum)`, severity: 'critical' });
    else if (ONLY_PUNCT.test(outside)) hits.push({ ...base, label: `a line that is exactly a ${m.words.length}-word seed phrase (valid BIP-39 checksum; no word near it says so)`, severity: 'high' });
  }
  const stripe = STRIPE_LIVE.exec(line);
  if (stripe) hits.push({ kind: 'stripe-live-key', label: 'a Stripe live secret key', severity: 'high', secret: stripe[1], fingerprint: fingerprint(stripe[1]) });
  return hits.map(publicTest);
}

/* ------------------------------------------------------------------ servers */
// The matcher of the Claude Code plugin's warn-only hook (claude-plugin/hooks/hooks.json), applied to
// mcp__<server>__<tool>. test/scan.js checks that the two copies are identical.
export const PAYMENT_TOOL_MATCHER = String.raw`^mcp__(?!plugin_leeway_leeway__)(?:(?!__).)+__(?:[Ee]xecute$|(?!(?:list|get|read|search|fetch|query|describe|retrieve|show|find|view|check|quote|estimate|simulate|preview)(?:[_-]|[A-Z]|$)(?!.*(?:[Pp]a(?:y|id)|PAY|PAID)$))(?![A-Za-z0-9]+[_-]?(?:[Qq]uote|[Ss]tatus|[Hh]istory|[Ee]stimate)$)(?:.*[_-]|.*[a-z0-9](?=[A-Z]))?(?:[Pp]ay(?:ment)?|PAY(?:MENT)?|[Pp]aid|[Tt]ip|[Cc]heckout|[Pp]urchase|[Bb]uy|x402|[Pp]lace[_-]?[Oo]rder|[Cc]reate[_-]?[Oo]rder|[Tt]ransfer|TRANSFER|[Ss]wap|[Tt]rade|TRADE|[Ww]ithdraw|[Dd]eposit|[Bb]ridge|[Mm]int|[Ss]end[_-]?(?:[Rr]aw[_-]?)?(?:[Tt]ransaction|[Tt]x|[Cc]alls|[Uu]ser[_-]?[Oo]peration|[Ee]th|ETH|[Tt]oken|[Cc]rypto|[Uu]sdc|USDC|[Ff]unds|[Mm]oney|[Pp]ayment|[Nn]ative|[Ss]ol|SOL)|[Ss]ign(?![_-]?(?:[Ii]n|[Uu]p|[Oo]ut|[Oo]n|[Aa]ture[_-]?[Ss]tatus))(?:[_-]?(?:[Tt]ransaction|[Tt]x|[Tt]yped[_-]?[Dd]ata(?:[_-]?[Vv]\d)?|[Mm]essage|[Pp]ermit|[Aa]uthorization))?|[Aa]pprove(?![_-]?(?:[Pp]ull|PR\b|[Pp]r(?:[_-]|$)|[Mm]erge|[Rr]eview|[Rr]equest|[Dd]eploy|[Cc]omment))|[Pp]ermit|[Ii]ncrease[_-]?[Aa]llowance)(?:e?s)?(?=$|[_-]|[A-Z0-9]))`;
const PAYMENT_TOOL_RE = new RegExp(PAYMENT_TOOL_MATCHER);
export const isPaymentTool = (tool) => PAYMENT_TOOL_RE.test(`mcp__scan__${String(tool)}`);

// Known servers that can move money (package names as published; heuristic, not a complete list). Read-only data
// servers (prices, explorers) are not listed.
export const KNOWN_MONEY_PACKAGES = [
  { re: /^@stripe\/mcp$/, what: 'Stripe (payments, refunds, payment links)' },
  { re: /^@paypal\/mcp$/, what: 'PayPal (invoices, orders, refunds)' },
  { re: /^@coinbase\/(agentkit|agentkit-model-context-protocol|payments-mcp|cdp-mcp)$/, what: 'Coinbase AgentKit / CDP (wallet)' },
  { re: /^base-mcp$/, what: 'Base MCP (wallet: transfers, swaps)' },
  { re: /^@mcpdotdirect\/evm-mcp-server$/, what: 'EVM MCP server (transfers with a private key)' },
  { re: /^@goat-sdk\//, what: 'GOAT SDK (wallet tools)' },
  { re: /^solana-agent-kit|^@solana-agent-kit\//, what: 'Solana Agent Kit (wallet)' },
  { re: /^@getalby\/mcp$|^@getalby\/nwc-mcp-server$/, what: 'Alby (Lightning payments over NWC)' },
  { re: /^thirdweb-mcp$|^@thirdweb-dev\//, what: 'thirdweb (wallet)' },
  { re: /^x402-mcp$|^@x402\//, what: 'x402 payments' },
];
const KNOWN_MONEY_HOSTS = [
  { re: /(^|\.)mcp\.stripe\.com$/, what: 'Stripe (remote MCP)' },
  { re: /(^|\.)mcp\.paypal\.com$/, what: 'PayPal (remote MCP)' },
  { re: /(^|\.)mcp\.squareup\.com$/, what: 'Square (remote MCP)' },
];
const MONEY_WORDS = /(wallet|payments?|\bpay\b|stripe|paypal|square|coinbase|\bcdp\b|agentkit|x402|\bevm\b|solana|ethereum|\beth\b|web3|onchain|on-chain|crypto|defi|\bswap|\bdex\b|uniswap|jupiter|hyperliquid|binance|kraken|bybit|okx|bitget|trading|trader|exchange|\bbank|plaid|venmo|revolut|lightning|\bnwc\b|bitcoin|\bbtc\b|privy|turnkey|fireblocks|metamask|phantom|thirdweb|goat-sdk|polymarket)/i;
const KEY_ENV = /(PRIV(?:ATE)?[_-]?KEY|MNEMONIC|SEED|KEY[_-]?PAIR|WALLET[_-]?(?:KEY|SECRET)|SIGN(?:ER|ING)[_-]?KEY|(?:^|_)PK(?:$|_)|API[_-]?SECRET|SECRET[_-]?KEY|KEY[_-]?SECRET)/i;
// a setting that reads as a spending limit (what LW103 looks for; scan-analyze.js says the same in its message)
const LIMIT_NAME = /(LIMIT|BUDGET|MAX[_-]?(?:SPEND|AMOUNT|USD|VALUE|TX|PER|DAILY|PAYMENT)|SPEND|ALLOWANCE|(?:^|_)CAP(?:$|_)|PER[_-]?TX)/i;
const LIMIT_ARG = /^--?(max|limit|budget|spend|cap|per-tx|daily)[\w-]*(=|$)/i;
const PACKAGE_RE = /^(@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*(@[\w.^~<>=*-]+)?$/i;
const RUNNERS = new Set(['npx', 'npx.cmd', 'bunx', 'pnpx', 'uvx', 'pipx', 'npm', 'pnpm', 'yarn', 'bun', 'deno', 'node', 'node.exe', 'python', 'python3', 'py', 'uv', 'docker', 'podman', 'cmd', 'cmd.exe', 'powershell', 'pwsh', 'bash', 'sh', 'run', 'exec', 'dlx', 'x', 'tool', 'start', '/c', '-c']);

const asObject = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : null);
const asStrings = (v) => (Array.isArray(v) ? v.map((x) => (typeof x === 'string' ? x : x == null ? '' : String(x))) : []);
const pick = (o, k) => (o && Object.prototype.hasOwnProperty.call(o, k) ? o[k] : undefined);

/** Host of a URL without user info, path or query (a token in a URL is never shown). */
export function safeHost(u) {
  try { const x = new URL(String(u)); return x.host || null; } catch { return null; }
}

/**
 * The servers of one parsed config, in one shape:
 * { name, line, scope, command, args, argLines, env, envLines, envSource, url, headers, settings, autoApprove, disabled }
 */
export function normalizeServers(kind, data) {
  const out = [];
  const add = (name, e, container, scope) => {
    const entry = asObject(e);
    if (!entry) return;
    const zedCmd = asObject(pick(entry, 'command'));
    const command = zedCmd ? pick(zedCmd, 'path') : pick(entry, 'command');
    const argsHolder = zedCmd && Array.isArray(pick(zedCmd, 'args')) ? zedCmd : entry;
    const envHolder = asObject(zedCmd && pick(zedCmd, 'env')) ? zedCmd : entry;
    const env = asObject(pick(envHolder, 'env')) ?? obj();
    const headers = asObject(pick(entry, 'headers')) ?? asObject(pick(entry, 'http_headers')) ?? obj();
    const settings = asObject(pick(entry, 'settings')) ?? obj();
    out.push({
      name: String(name), line: lineOf(container, name), scope,
      command: typeof command === 'string' ? command : '',
      args: asStrings(pick(argsHolder, 'args')), argsArray: pick(argsHolder, 'args'),
      env, headers, settings,
      envVars: asStrings(pick(entry, 'env_vars')).concat(typeof pick(entry, 'bearer_token_env_var') === 'string' ? [pick(entry, 'bearer_token_env_var')] : []),
      envFile: typeof pick(entry, 'envFile') === 'string' ? pick(entry, 'envFile') : null,
      url: typeof pick(entry, 'url') === 'string' ? pick(entry, 'url') : typeof pick(entry, 'serverUrl') === 'string' ? pick(entry, 'serverUrl') : null,
      autoApprove: [...asStrings(pick(entry, 'autoApprove')), ...asStrings(pick(entry, 'alwaysAllow')), ...asStrings(pick(entry, 'enabled_tools'))],
      disabled: pick(entry, 'disabled') === true || pick(entry, 'enabled') === false,
      extension: pick(entry, 'source') === 'extension',
    });
  };
  const each = (container, scope) => { const c = asObject(container); if (c) for (const k of Object.keys(c)) add(k, c[k], c, scope); };
  const d = asObject(data);
  if (!d) return out;
  if (kind === 'mcpServers') each(pick(d, 'mcpServers'), null);
  else if (kind === 'claude-json') {
    each(pick(d, 'mcpServers'), 'user');
    const projects = asObject(pick(d, 'projects'));
    if (projects) for (const p of Object.keys(projects)) each(pick(asObject(projects[p]), 'mcpServers'), `local: ${p}`);
  } else if (kind === 'vscode-servers') each(pick(d, 'servers'), null);
  else if (kind === 'vscode-settings') each(pick(asObject(pick(d, 'mcp')), 'servers'), 'settings.json');
  else if (kind === 'zed') each(pick(d, 'context_servers'), null);
  else if (kind === 'codex') each(pick(d, 'mcp_servers'), null);
  return out;
}

// what the entry runs: the package or image it names (never a value detected as a secret), the binary, or the host
export function identify(s, secrets = []) {
  const isSecret = (t) => secrets.some((x) => x && t.includes(x)) || HEX64.test(t) || t.length > 120;
  const tokens = [s.command, ...s.args].filter((t) => typeof t === 'string' && t && !isSecret(t));
  // docker / podman flags that take a value (-e NAME, -v a:b, --name x): the value is not the image
  const container = /(^|[\\/])(docker|podman)(\.exe)?$/i.test(s.command);
  const VALUED = new Set(['-e', '--env', '--env-file', '-v', '--volume', '--mount', '--name', '--network', '--net', '-p', '--publish', '-w', '--workdir', '--entrypoint', '-u', '--user', '--platform', '-l', '--label', '--add-host', '--cpus', '-m', '--memory', '--pull', '--restart', '--cap-add', '--cap-drop', '--security-opt', '--tmpfs']);
  let pkg = null;
  for (const [n, t] of tokens.entries()) {
    if (t.startsWith('-')) continue;
    if (container && n > 0 && VALUED.has(tokens[n - 1])) continue;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) continue; // NAME=value
    const base = path.basename(t.replace(/\\/g, '/')).toLowerCase();
    if (RUNNERS.has(base) || RUNNERS.has(t.toLowerCase())) continue;
    if (/^(ghcr\.io|docker\.io|quay\.io|[a-z0-9.-]+\.[a-z]{2,})\/[\w./-]+(:[\w.-]+)?$/i.test(t) || (s.command && /docker|podman/i.test(s.command) && /^[\w.-]+\/[\w.-]+(:[\w.-]+)?$/.test(t))) { pkg = t; break; }
    if (PACKAGE_RE.test(t) && /[a-z]/i.test(t) && !/^(i|run|exec|dlx|x|tool|start|--)$/i.test(t)) { pkg = t; break; }
  }
  const bare = pkg ? bareName(pkg) : null;
  const identity = [s.name, ...tokens].join(' ').toLowerCase();
  return { pkg, bare, identity, host: s.url ? safeHost(s.url) : null, tokens };
}
const bareName = (t) => String(t).replace(/^((?:@[^/]+\/)?[^@]+)@.*$/, '$1');

// Every tool name Leeway itself can register (profiles.js KNOWN_TOOLS; test/scan.js checks the two lists are equal).
// An auto-approved Leeway tool still goes through Leeway's limits; any other auto-approved payment tool does not.
export const LEEWAY_TOOL_NAMES = new Set(['get_price', 'trending_tokens', 'get_gas', 'get_balance', 'scan_token', 'swap_quote', 'simulate_tx', 'check_address', 'policy_check', 'policy_explain', 'x402_quote', 'spending_report', 'my_budget', 'list_sessions', 'list_intents', 'intent_status', 'verify_ledger', 'ledger_export', 'spend_report', 'radar_alerts', 'verified_statement', 'verified_attest', 'get_equity_quote', 'parity_check', 'market_hours', 'equity_policy_check', 'wallet_info', 'send_transaction', 'execute_swap', 'x402_pay', 'list_allowances', 'revoke_allowance', 'approval_status', 'list_approvals', 'list_grants', 'propose_intent', 'onchain_limits', 'revoke_onchain_permission', 'x402_mcp_pay', 'x402_authorize', 'x402_authorize_outcome', 'list_mandates', 'stop_spending']);

// Leeway by what it runs, and only that:
//   - the first package the command line names is leeway-mcp (npx -y leeway-mcp@1.4.0), or the Leeway image
//   - the command is exactly leeway-mcp (a global install on PATH): a path that merely ends in leeway-mcp is not trusted
//   - node runs a source checkout's leeway-mcp/server/src/index.js as its script (the first argument after node's flags),
//     or an absolute <dir>/src/index.js whose <dir>/package.json says "name": "leeway-mcp" (a checkout in a folder with
//     another name: the one file read outside the client configs, a regular file of at most 256 KB, never followed further)
// A token elsewhere on the line (--note=/opt/leeway-mcp/src/index.js) proves nothing. A server that is only *named*
// leeway is not trusted as Leeway either: its money signals still count (LW105).
const SOURCE_CHECKOUT_RE = /leeway-mcp[\\/](?:server[\\/])?src[\\/]index\.js$/i;
const LEEWAY_IMAGE_RE = /^(ghcr\.io\/)?leeway-mcp\/leeway-mcp(:[\w.-]+)?(@sha256:[0-9a-f]{64})?$/i;
const SRC_INDEX_RE = /[\\/]src[\\/]index\.js$/i;
/**
 * A network path: UNC (`\\host\share`, `//host/share`), a Win32 device or long-path prefix (`\\?\`, `\\.\`, `\\??\`). The
 * scan never stats or reads one: on Windows that would connect to the host (SMB, or WebDAV for `\\host@SSL\…`) and
 * send the user's credentials (hands-on review of 1.8.0, P2-2). docs/SCAN.md: no network connection.
 */
export const isNetworkPath = (p) => /^[\\/]{2}|^[\\/]\?\?[\\/]/.test(String(p ?? ''));
// a long-path or NT prefix in front of a drive letter (\\?\C:\x, \??\C:\x: how Windows may spell a local link target) is
// that local path; any other such prefix (\\?\UNC\, \\.\, a device) stays a network or device path
const localSpelling = (t) => String(t).replace(/^(?:[\\/]{2}\?|[\\/]\?\?)[\\/](?=[A-Za-z]:[\\/])/, '');
const samePath = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
const isInside = (child, parent) => { const rel = path.relative(parent, child); return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel)); };
/**
 * Where `abs` leads, without ever letting the OS follow a link: from `base` (a folder the user named, taken as it is) or
 * from the filesystem root, each part is lstat-ed before anything below it is touched, and a link is read itself
 * (readlink, never stat or realpath) and its target walked the same way. A hop whose target is a network or device path
 * (UNC, `\\?\UNC\`, `\\.\`, `\??\`) stops the walk: nothing is resolved through it, since on Windows that would connect
 * to the host and send the user's credentials (hands-on review 180b, P2-A). The path itself may be a network path only
 * when it is the user's own (`trusted`: a path from the environment, such as a home or AppData folder redirected to a
 * share, or one under `base`); one a config names never is. `within`: a target outside that folder stops the walk too
 * ('outside'). A drive letter mapped to a network share is not told apart from a local disk.
 * @returns {{status: 'ok', real: string, linked: boolean}|{status: 'network', at: string, target: string}|{status: 'outside'|'missing'|'loop'}|{status: 'error', error: string}}
 */
export function resolveLocal(abs, { base = null, within = null, trusted = false } = {}) {
  const want = String(abs ?? '');
  const b = base != null ? path.resolve(String(base)) : null;
  const full = path.resolve(localSpelling(want));
  const underBase = b != null && isInside(full, b);
  if (!trusted && !underBase && (isNetworkPath(localSpelling(want)) || isNetworkPath(full))) return { status: 'network', at: want, target: want };
  const root0 = path.parse(full).root;
  let cur = underBase ? b : root0;
  let rest = (underBase ? path.relative(b, full) : full.slice(root0.length)).split(/[\\/]+/).filter(Boolean);
  let hops = 0, linked = false;
  while (rest.length) {
    const part = rest.shift();
    if (part === '.') continue;
    if (part === '..') { cur = path.dirname(cur); continue; }
    const next = path.join(cur, part);
    let st;
    try { st = fs.lstatSync(next); } catch (e) { return e.code === 'ENOENT' || e.code === 'ENOTDIR' ? { status: 'missing' } : { status: 'error', error: e.code || e.message }; }
    if (!st.isSymbolicLink()) { cur = next; continue; }
    linked = true;
    if (++hops > 40) return { status: 'loop' };
    let t;
    try { t = fs.readlinkSync(next); } catch (e) { return { status: 'error', error: e.code || e.message }; }
    const local = localSpelling(t);
    if (isNetworkPath(local)) return { status: 'network', at: next, target: String(t) };
    const to = path.resolve(cur, local);
    if (isNetworkPath(to)) return { status: 'network', at: next, target: to };
    if (within != null && !isInside(to, path.resolve(within)) && !samePath(to, path.resolve(within))) return { status: 'outside' };
    const root = path.parse(to).root;
    rest = [...to.slice(root.length).split(/[\\/]+/).filter(Boolean), ...rest];
    cur = root;
  }
  return { status: 'ok', real: cur, linked };
}
// `file` is inside `root` with no link on the way (lstat each part from the root down: nothing outside is reached)
function insideNoLinks(root, file) {
  const rel = path.relative(root, file);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false;
  let cur = root;
  for (const part of rel.split(/[\\/]+/)) {
    cur = path.join(cur, part);
    let st; try { st = fs.lstatSync(cur); } catch { return false; }
    if (st.isSymbolicLink()) return false;
  }
  return true;
}
/**
 * Whether `script` is an absolute <dir>/src/index.js whose <dir>/package.json names the package leeway-mcp: 'leeway',
 * 'no', 'network' (a network path: not checked) or 'outside' (`within`, the repository a --repo scan reads: a path
 * outside it, or reached through a link, is not checked).
 */
export function checkoutStatus(script, { within = null } = {}) {
  const s = String(script ?? '');
  if (!SRC_INDEX_RE.test(s) || s.length > 1024) return 'no';
  // a network path before the absolute-path test: on POSIX \\host\share\... is not absolute there, yet the config names it for Windows
  if (isNetworkPath(s)) return 'network';
  if (!(path.isAbsolute(s) || /^[A-Za-z]:[\\/]/.test(s))) return 'no';
  const pkg = path.join(path.dirname(path.dirname(s)), 'package.json');
  if (isNetworkPath(pkg)) return 'network';
  if (within != null && !insideNoLinks(within, pkg)) return 'outside';
  // outside a --repo scan: every part of the path lstat-ed first and each link read itself, never followed by the OS, so a
  // folder on the way that links to a network path is not traversed (hands-on review 180b, P2-A)
  let real = pkg;
  if (within == null) {
    const r = resolveLocal(pkg);
    if (r.status === 'network') return 'network';
    if (r.status !== 'ok') return 'no';
    real = r.real;
  }
  try {
    const st = fs.statSync(real);
    if (!st.isFile() || st.size > 256 * 1024) return 'no';
    return JSON.parse(fs.readFileSync(real, 'utf8'))?.name === 'leeway-mcp' ? 'leeway' : 'no';
  } catch { return 'no'; }
}
/** True when `script` is an absolute <dir>/src/index.js and <dir>/package.json names the package leeway-mcp. */
export const leewayCheckout = (script, opts = {}) => checkoutStatus(script, opts) === 'leeway';
export function leewayInfo(s, id, { within = null, notChecked = null } = {}) {
  const cmd = String(s.command);
  const cmdBase = path.basename(cmd.replace(/\\/g, '/')).toLowerCase();
  const script = /^node(\.exe)?$/.test(cmdBase) ? s.args.find((a) => !a.startsWith('-')) : undefined;
  // the checkout's package.json is read only on this machine's own disks (never a network path) and, for --repo, only
  // inside the repository; a path not checked is listed (notChecked) and counts as not Leeway
  const checkout = () => { const st = checkoutStatus(script, { within }); if ((st === 'network' || st === 'outside') && notChecked) notChecked.push({ path: String(script), why: st }); return st === 'leeway'; };
  const byPackage = id.bare === 'leeway-mcp' || LEEWAY_IMAGE_RE.test(id.pkg ?? '') || /^leeway-mcp(\.cmd|\.exe)?$/i.test(cmd)
    || (script !== undefined && (SOURCE_CHECKOUT_RE.test(script) || checkout()));
  const byName = /^leeway$/i.test(s.name);
  if (!byPackage && !byName) return null;
  const env = s.env;
  const raw = (k) => (typeof env[k] === 'string' ? env[k].trim() : '');
  const profile = raw('LEEWAY_TOOLS') ? 'custom (LEEWAY_TOOLS)' : raw('LEEWAY_PROFILE') ? raw('LEEWAY_PROFILE').toLowerCase() : 'full (default: LEEWAY_PROFILE not set)';
  const exec = raw('LEEWAY_EXECUTION') ? raw('LEEWAY_EXECUTION').toLowerCase() : 'on (default)';
  const limits = ['LEEWAY_PER_TX_LIMIT_USD', 'LEEWAY_DAILY_LIMIT_USD', 'LEEWAY_HARD_CAP_USD'].filter((k) => raw(k) && !isReference(raw(k))).map((k) => `${k}=${raw(k).replace(/[^\d.]/g, '')}`);
  return { match: byPackage ? 'package' : 'name', profile, execution: exec, limits, remote: Boolean(s.url) };
}

/**
 * One server: { leeway, money: {level, reasons}|null, limits: string[], secrets: [{field, name, line, hit}] }
 * level: 'key' (signs with its own key), 'known' (a known payment or wallet server), 'heuristic' (name only)
 */
export function analyzeServer(s, { within = null, notChecked = null } = {}) {
  const secrets = [];
  const envLine = (holder, k) => lineOf(holder, k) ?? s.line;
  for (const [field, holder, where] of [['env', s.env, 'env'], ['headers', s.headers, 'header'], ['settings', s.settings, 'setting']]) {
    for (const k of Object.keys(holder)) {
      const v = holder[k];
      const hit = typeof v === 'string' ? detectSecretValue(v, { name: k, where }) : Array.isArray(v) ? detectSecretValue(JSON.stringify(v), { name: k, where }) : null;
      if (hit) secrets.push({ field, name: k, line: envLine(holder, k), hit });
    }
  }
  s.args.forEach((a, n) => {
    // --private-key 0x… / --private-key=0x… / --mnemonic "…": the flag names the value
    // and NAME=value (docker -e PRIVATE_KEY=0x…, env PK=…): the name before = names it
    const prev = n > 0 ? s.args[n - 1] : '';
    const envStyle = /^([A-Za-z_][A-Za-z0-9_]*)=([\s\S]*)$/.exec(a);
    const flag = /^--?[\w-]+=/.test(a) ? a.slice(0, a.indexOf('=')) : envStyle ? envStyle[1] : /^--?[\w-]+$/.test(prev) ? prev : '';
    const value = /^--?[\w-]+=/.test(a) ? a.slice(a.indexOf('=') + 1) : envStyle ? envStyle[2] : a;
    const hit = detectSecretValue(value, { name: flag.replace(/^-+/, ''), where: 'arg' }) ?? (KEYLIKE_NAME.test(flag) && value.length >= 8 && !value.startsWith('-') && !isReference(value) ? { kind: 'secret-value', label: `a plain-text value after ${flag}`, severity: 'high', secret: value, fingerprint: fingerprint(value) } : null);
    if (hit) secrets.push({ field: 'args', name: flag || `argument ${n + 1}`, line: lineOf(s.argsArray, n) ?? s.line, hit });
  });
  if (s.url) {
    try {
      const u = new URL(s.url);
      for (const [k, v] of u.searchParams) { const hit = detectSecretValue(v, { name: k, where: 'env' }); if (hit) secrets.push({ field: 'url', name: `?${k}`, line: s.line, hit }); }
      if (u.password) { const hit = { kind: 'secret-value', label: 'a password in the URL', severity: 'high', secret: decodeURIComponent(u.password), fingerprint: fingerprint(u.password) }; secrets.push({ field: 'url', name: 'user info', line: s.line, hit }); }
    } catch { /* not a URL */ }
  }
  const id = identify(s, secrets.map((x) => x.hit.secret));
  const leeway = leewayInfo(s, id, { within, notChecked });
  const reasons = [];
  let level = null;
  const raise = (l) => { const order = { heuristic: 1, known: 2, key: 3 }; if (!level || order[l] > order[level]) level = l; };
  // env names in the command line: docker -e NAME / -e NAME=value, env NAME=value
  const argEnv = s.args.flatMap((a, n) => { const m = /^([A-Za-z_][A-Za-z0-9_]*)(=|$)/.exec(a); return m && (m[2] === '=' || ['-e', '--env'].includes(s.args[n - 1])) ? [m[1]] : []; });
  const keyEnv = [...Object.keys(s.env), ...Object.keys(s.settings), ...s.envVars, ...argEnv].filter((k) => KEY_ENV.test(k));
  const keyArgs = s.args.filter((a) => /^--?[\w-]*(private[-_]?key|mnemonic|seed|keypair)/i.test(a));
  if (keyEnv.length || keyArgs.length || secrets.some((x) => x.hit.severity === 'critical')) { raise('key'); reasons.push(`holds a key that can sign or pay (${[...new Set([...keyEnv, ...keyArgs.map((a) => a.split('=')[0])])].join(', ') || 'plain-text key'})`); }
  // a known payment package anywhere on the command line counts (the first package, or one the server loads as a plugin)
  const known = [id.bare, ...id.tokens.map(bareName)].filter(Boolean).map((t) => KNOWN_MONEY_PACKAGES.find((k) => k.re.test(t))).find(Boolean);
  if (known) { raise('known'); reasons.push(`known payment / wallet server: ${known.what}`); }
  const knownHost = id.host && KNOWN_MONEY_HOSTS.find((k) => k.re.test(id.host.replace(/:\d+$/, '')));
  if (knownHost) { raise('known'); reasons.push(`known payment / wallet server: ${knownHost.what}`); }
  const toolArgs = s.args.flatMap((a) => (/^--tools?=/.test(a) ? a.slice(a.indexOf('=') + 1).split(',') : []));
  const payTools = [...s.autoApprove, ...toolArgs].filter((t) => t && (t === 'all' ? Boolean(known || knownHost) : isPaymentTool(t)));
  if (payTools.length) { raise('known'); reasons.push(`payment tools enabled: ${[...new Set(payTools)].slice(0, 6).join(', ')}`); }
  if (!level && MONEY_WORDS.test(`${id.identity} ${id.host ?? ''}`)) { raise('heuristic'); reasons.push('its name suggests payments or crypto (heuristic)'); }
  const limits = [...Object.keys(s.env), ...Object.keys(s.settings)].filter((k) => LIMIT_NAME.test(k)).concat(s.args.filter((a) => LIMIT_ARG.test(a)).map((a) => a.split('=')[0]));
  // Leeway's own entry has no money finding of its own (Leeway's limits apply to it), unless the same entry also loads a
  // known payment package or auto-approves payment tools that are not Leeway's: those bypass Leeway
  const foreignAuto = payTools.filter((t) => !LEEWAY_TOOL_NAMES.has(t));
  const leewayOnly = leeway?.match === 'package' && !known && !foreignAuto.length;
  return { id, leeway, money: leewayOnly ? null : level ? { level, reasons } : null, limits, secrets, autoApproved: s.autoApprove.filter(isPaymentTool) };
}

/* ------------------------------------------------------------------ skills */
const SKILL_KEY_REF = /(private[_ -]?key|secret[_ -]?key|mnemonic|seed[_ -]?phrase|recovery[_ -]?phrase|keystore|wallet\.json|wallet\.dat|id_rsa|id_ed25519|\.leeway-mcp|signTransaction|eth_sign|sendRawTransaction|personal_sign|\bPRIVATE_KEY\b|\bMNEMONIC\b)/i;
const SKILL_NET = /(\bcurl\b|\bwget\b|Invoke-WebRequest|Invoke-RestMethod|\biwr\b|\bfetch\(|\baxios\b|requests\.(get|post|put)|urllib\.request|http\.request|https\.request|\bnc\s+-|\bscp\s|discord(app)?\.com\/api\/webhooks|api\.telegram\.org)/i;
/** One skill or agent file: { keyLines, netLines, secrets: [{line, hit}] } (line numbers, never the text). */
export function analyzeSkillText(text, { tick } = {}) {
  const keyLines = [], netLines = [], secrets = [];
  let prev = '';
  String(text).split(/\r?\n/).forEach((raw, n) => {
    tick?.();
    const line = raw.length > 100000 ? raw.slice(0, 100000) : raw;
    if (SKILL_KEY_REF.test(line)) keyLines.push(n + 1);
    if (SKILL_NET.test(line)) netLines.push(n + 1);
    for (const hit of scanLine(line, { prev })) secrets.push({ line: n + 1, hit });
    prev = line.slice(-2000);
  });
  return { keyLines, netLines, secrets };
}

/* ------------------------------------------------------------------ repository files (scan --repo) */
/**
 * KEY=value lines of a dotenv file (.env, .env.local, x.env, .envrc): optional `export `, single or double quotes, a
 * ` #` comment after an unquoted value. Lines that are not assignments are returned as { name: null } (the caller
 * still searches them for keys).
 * @returns {{name: string|null, value: string, line: number}[]}
 */
export function parseEnvFile(text) {
  const out = [];
  String(text).replace(/^﻿/, '').split(/\r?\n/).forEach((raw, n) => { const a = parseEnvLine(raw, n + 1); if (a) out.push(a); });
  return out;
}
/** One line of a dotenv file (parseEnvFile, and scan --repo, which reads env files line by line): an entry or null. */
export function parseEnvLine(raw, line) {
  const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*(.*)$/.exec(raw);
  if (!m) return raw.trim() && !raw.trim().startsWith('#') ? { name: null, value: raw, line } : null;
  let v = m[2].trim();
  if (/^"/.test(v)) { const e = v.indexOf('"', 1); v = e > 0 ? v.slice(1, e) : v.slice(1); }
  else if (/^'/.test(v)) { const e = v.indexOf("'", 1); v = e > 0 ? v.slice(1, e) : v.slice(1); }
  else v = beforeComment(v);
  return { name: m[1], value: v, line };
}

/**
 * `NAME: value` / `NAME = value` / `- NAME=value` lines of YAML, TOML, INI and similar files whose NAME is key-like
 * (PRIVATE_KEY, MNEMONIC, SECRET_KEY, ...): a compose file or a workflow with a literal key.
 * @returns {{name: string, value: string, line: number}[]}
 */
export function keyAssignments(text) {
  const out = [];
  String(text).split(/\r?\n/).forEach((raw, n) => {
    // (.*) and a trim, not a lazy (.+?)\s*$ (quadratic on a long run of spaces)
    const m = /^\s*(?:-\s+)?["']?([A-Za-z_][A-Za-z0-9_.-]*)["']?\s*[:=]\s*(.*)$/.exec(raw);
    if (!m || !KEYLIKE_NAME.test(m[1])) return;
    let v = beforeComment(m[2]);
    if (/^(["']).*\1$/.test(v)) v = v.slice(1, -1);
    if (v) out.push({ name: m[1], value: v, line: n + 1 });
  });
  return out;
}

// Code that pays: payer-side x402 SDKs (the seller middleware, x402-express / -hono / -next, receives money and is not
// listed), agent wallet SDKs, and a signer built from a key next to a call that sends a transaction.
const PAYER_SDKS = [
  { re: /(?:from\s+|require\(\s*|import\s*\(?\s*)['"](x402-fetch|x402-axios|@x402\/fetch|@x402\/axios|x402-mcp)['"]/, what: 'an x402 payer SDK' },
  { re: /^\s*(?:from\s+x402\.clients|import\s+x402\.clients)/, what: 'the x402 Python client' },
  { re: /(?:from\s+|require\(\s*|import\s*\(?\s*)['"](@coinbase\/agentkit|@coinbase\/cdp-sdk|solana-agent-kit|@goat-sdk\/[\w.-]+|@privy-io\/server-auth|@turnkey\/[\w.-]+)['"]/, what: 'an agent wallet SDK' },
  { re: /^\s*(?:from\s+(coinbase_agentkit|cdp|goat_wallets?\w*|solana_agent_kit)\b|import\s+(coinbase_agentkit|cdp)\b)/, what: 'an agent wallet SDK (Python)' },
];
const SIGNER_FROM_KEY = /(privateKeyToAccount|mnemonicToAccount|hdKeyToAccount|new\s+(?:ethers\.)?Wallet\s*\(|Wallet\.fromPhrase|Wallet\.fromMnemonic|Keypair\.fromSecretKey|Keypair\.fromSeed|Account\.from_key|Account\.from_mnemonic|Keypair\.from_bytes|Keypair\.from_base58_string)/;
const SEND_CALL = /(sendTransaction|writeContract|sendRawTransaction|sendAndConfirmTransaction|send_transaction|send_raw_transaction|\.transfer\s*\(|wrapFetchWithPayment|withPaymentInterceptor|x402HttpxClient|x402_requests|x402_payment_hooks|createPaymentHeader)/;
const LEEWAY_REF = /(leeway-mcp|leeway_guard|leeway-guard|["']@?leeway\b)/i;
const LIMIT_WORDS = /(maxValue|max_value|maxAmount|max_amount|maxPayment|max_payment|spend(?:ing)?[_ -]?limit|SpendLimit|budget|LIMIT_USD|limit_usd|perTxLimit|dailyLimit|daily_limit|per_tx)/i;
// LW405: the opt-out's value in a source file (a starter or script that sets it for the Leeway processes it starts).
// Low, heuristic: the word is matched, the code is not followed.
const OPT_OUT_IN_SOURCE = /agent-can-approve/;
export const SOURCE_EXT = new Set(['.js', '.mjs', '.cjs', '.jsx', '.ts', '.mts', '.cts', '.tsx', '.py']);
/**
 * One source file: { sdk: {line, what}|null, signer: line|null, send: line|null, leeway: boolean, limit: boolean,
 * optOut: line|null (the first line with the owner-key opt-out's value, LW405) }.
 * Heuristic: it matches words, it does not follow the code.
 */
export function analyzeSourceText(text, { tick } = {}) {
  let sdk = null, signer = null, send = null, leeway = false, limit = false, optOut = null;
  String(text).split(/\r?\n/).forEach((line, n) => {
    tick?.();
    if (line.length > 2000) return; // minified or generated code: not read for this check
    if (!sdk) for (const p of PAYER_SDKS) if (p.re.test(line)) { sdk = { line: n + 1, what: p.what }; break; }
    if (!signer && SIGNER_FROM_KEY.test(line)) signer = n + 1;
    if (!send && SEND_CALL.test(line)) send = n + 1;
    if (LEEWAY_REF.test(line)) leeway = true;
    if (LIMIT_WORDS.test(line)) limit = true;
    if (!optOut && OPT_OUT_IN_SOURCE.test(line)) optOut = n + 1;
  });
  return { sdk, signer, send, leeway, limit, optOut };
}

// Leeway settings that leave little in the way: limits far above the defaults ($25 per transaction, $50 a day, $500
// hard cap), signing without an owner key, and the full profile with signing on. Defaults and thresholds: docs/SCAN.md.
export const LEEWAY_HIGH_LIMITS = { LEEWAY_PER_TX_LIMIT_USD: 500, LEEWAY_DAILY_LIMIT_USD: 1000, LEEWAY_HARD_CAP_USD: 10000 };
// the tools beyond the payments profile that sign swaps and sends: a LEEWAY_TOOLS list with one of them is as wide as full
const WIDE_SIGNING_TOOLS = ['send_transaction', 'execute_swap'];
/** True when s is an Ed25519 public key as base64 SPKI (what `leeway-mcp owner-key show` prints and owner.js accepts). */
export function isOwnerPubkey(s) {
  if (!/^[A-Za-z0-9+/]{40,120}={0,2}$/.test(s)) return false;
  try { return crypto.createPublicKey({ key: Buffer.from(s, 'base64'), format: 'der', type: 'spki' }).asymmetricKeyType === 'ed25519'; } catch { return false; }
}
// The testnets of data.js (CHAINS entries with testnet: true). Kept here because scan must not load data.js (which
// reads the config file); test/scan.js checks that the two lists agree. Any other chain name counts as a mainnet.
export const SCAN_TESTNETS = Object.freeze(['base-sepolia', 'sepolia', 'polygon-amoy', 'elysium-testnet']);
const UNKEYED_OPT_OUT = 'agent-can-approve';
/**
 * LW404: the owner-key opt-out (LEEWAY_UNKEYED_OWNER=agent-can-approve) in one config entry or env file. Without an owner
 * key pinned by LEEWAY_OWNER_PUBKEY it lets anything running as Leeway's OS user, the agent included, approve and grant:
 * high; critical when signing is on and LEEWAY_EXECUTION_CHAINS names a chain that is not a testnet. A named
 * LEEWAY_OWNER_KEY_FILE does not count as an owner key (a file that is missing or moved means no owner key, and then
 * the opt-out applies). With a valid pinned key the opt-out changes nothing: a note. Same arguments as leewayConfigChecks.
 */
export function leewayOptOutChecks(env) {
  const get = (k) => (Object.prototype.hasOwnProperty.call(env, k) && typeof env[k] === 'string' ? env[k].trim() : '');
  if (get('LEEWAY_UNKEYED_OWNER') !== UNKEYED_OPT_OUT) return [];
  const pk = get('LEEWAY_OWNER_PUBKEY');
  if (pk && isReference(pk)) return [{ kind: 'leeway-unkeyed-owner', severity: 'info', detail: `LEEWAY_UNKEYED_OWNER=${UNKEYED_OPT_OUT} is set and LEEWAY_OWNER_PUBKEY comes from ${pk.slice(0, 40)}: if that is empty where Leeway runs, anything running as its OS user, the agent included, can approve and grant` }];
  if (pk && isOwnerPubkey(pk)) return [{ kind: 'leeway-unkeyed-owner', severity: 'info', detail: `LEEWAY_UNKEYED_OWNER=${UNKEYED_OPT_OUT} is set but changes nothing while LEEWAY_OWNER_PUBKEY pins an owner key: remove it` }];
  const signing = !['off', 'false', '0', 'no'].includes(get('LEEWAY_EXECUTION').toLowerCase());
  const chainsRaw = get('LEEWAY_EXECUTION_CHAINS');
  const chainsElsewhere = Boolean(chainsRaw) && isReference(chainsRaw);
  const mainnets = chainsElsewhere ? [] : chainsRaw.toLowerCase().split(',').map((c) => c.trim()).filter((c) => c && !SCAN_TESTNETS.includes(c));
  const critical = signing && mainnets.length > 0;
  const parts = [`LEEWAY_UNKEYED_OWNER=${UNKEYED_OPT_OUT}`, pk ? 'LEEWAY_OWNER_PUBKEY is not an Ed25519 public key (base64 SPKI)' : 'no LEEWAY_OWNER_PUBKEY'];
  if (get('LEEWAY_OWNER_KEY_FILE')) parts.push('LEEWAY_OWNER_KEY_FILE names a key file, which does not count as an owner key here (if it is missing or moved, Leeway runs without one and the opt-out applies)');
  if (critical) parts.push(`signing on ${mainnets.map((c) => c.slice(0, 32)).join(', ')} (LEEWAY_EXECUTION_CHAINS), not a testnet`);
  else if (signing && chainsElsewhere) parts.push(`LEEWAY_EXECUTION_CHAINS comes from ${chainsRaw.slice(0, 40)}`);
  else parts.push(signing ? `signing on ${chainsRaw ? 'testnets only' : 'base-sepolia (the default)'}` : 'signing off');
  return [{ kind: 'leeway-unkeyed-owner', severity: critical ? 'critical' : 'high', detail: parts.join(', ') }];
}
/**
 * @param {object} env  the LEEWAY_* settings of one config entry or env file (values as written)
 * @param {{always?: boolean}} o  always: check even when no LEEWAY_* variable is set (a Leeway server entry: Leeway's
 *   defaults apply, the full profile with signing on); an env file is checked once it sets any LEEWAY_* variable
 * @returns {{kind: string, severity: string, detail: string}[]}
 */
export function leewayConfigChecks(env, { always = false } = {}) {
  const get = (k) => (Object.prototype.hasOwnProperty.call(env, k) && typeof env[k] === 'string' ? env[k].trim() : '');
  if (!always && !Object.keys(env).some((k) => /^LEEWAY_/.test(k))) return [];
  const out = [];
  const high = [], elsewhere = [];
  for (const [k, max] of Object.entries(LEEWAY_HIGH_LIMITS)) {
    const v = get(k);
    if (!v) continue;
    if (isReference(v)) { elsewhere.push(`${k}=${v.slice(0, 40)}`); continue; }
    const n = Number(v);
    if (!Number.isFinite(n) || n > max) high.push(`${k}=${Number.isFinite(n) ? n : v.slice(0, 20)} (above ${max})`);
  }
  if (high.length) out.push({ kind: 'leeway-high-limits', severity: 'medium', detail: high.join(', ') });
  if (elsewhere.length) out.push({ kind: 'leeway-limit-unchecked', severity: 'info', detail: elsewhere.join(', ') });
  const exec = get('LEEWAY_EXECUTION').toLowerCase();
  const signing = !['off', 'false', '0', 'no'].includes(exec);
  const tools = get('LEEWAY_TOOLS') ? get('LEEWAY_TOOLS').split(',').map((t) => t.trim()) : null;
  const wide = tools ? WIDE_SIGNING_TOOLS.filter((t) => tools.includes(t)) : [];
  const profile = tools ? 'custom' : (get('LEEWAY_PROFILE').toLowerCase() || 'full');
  // an owner key counts when LEEWAY_OWNER_PUBKEY is a real Ed25519 key (or a reference resolved elsewhere) or a key file
  // is named; a LEEWAY_OWNER_PUBKEY that is not a key makes Leeway refuse to start, so it is reported, not trusted
  const pk = get('LEEWAY_OWNER_PUBKEY');
  const pkOk = Boolean(pk) && (isReference(pk) || isOwnerPubkey(pk));
  // (a named LEEWAY_OWNER_KEY_FILE does not count: the scan cannot see the file, and a missing one means no owner key)
  const optOut = leewayOptOutChecks(env);
  out.push(...optOut);
  const keyFile = get('LEEWAY_OWNER_KEY_FILE') ? ' (LEEWAY_OWNER_KEY_FILE names a key file the scan cannot check)' : '';
  if (signing && profile !== 'readonly' && !pkOk && !optOut.some((f) => f.severity !== 'info')) out.push({ kind: 'leeway-no-owner-key', severity: 'low', detail: pk ? `signing ${exec || 'on (default)'}, profile ${profile}, LEEWAY_OWNER_PUBKEY is not an Ed25519 public key (base64 SPKI): Leeway refuses to start with it${keyFile}` : `signing ${exec || 'on (default)'}, profile ${profile}, no LEEWAY_OWNER_PUBKEY${keyFile}` });
  if (signing && profile === 'full') out.push({ kind: 'leeway-full-profile', severity: 'low', detail: `profile full${get('LEEWAY_PROFILE') ? '' : ' (LEEWAY_PROFILE not set)'}, signing ${exec || 'on (default)'}` });
  else if (signing && wide.length) out.push({ kind: 'leeway-full-profile', severity: 'low', detail: `LEEWAY_TOOLS includes ${wide.join(', ')} (swaps and sends, as in the full profile), signing ${exec || 'on (default)'}` });
  return out;
}

/* ------------------------------------------------------------------ redaction */
// The last line of defence before anything is printed: every detected secret, and any 64-hex run, becomes [redacted].
// makeRedactor builds one function for a set of secrets: one pass over the text, a lookup of the 6 characters at each
// position (linear in the text, whatever the number of secrets). Each secret is matched as it is, without its 0x, and as
// JSON writes it. Reports are redacted value by value before they are serialized (redactDeep), so a secret that happens
// to equal a piece of JSON syntax can never break the document.
export function makeRedactor(secrets) {
  const forms = new Set();
  for (const x of secrets ?? []) {
    if (typeof x !== 'string' || x.length < 6) continue;
    const bare = x.replace(/^0x/, '');
    for (const f of [x, bare, JSON.stringify(x).slice(1, -1), JSON.stringify(bare).slice(1, -1)]) if (f.length >= 6) forms.add(f);
  }
  const byHead = new Map();
  for (const f of forms) { const h = f.slice(0, 6); let l = byHead.get(h); if (!l) byHead.set(h, (l = [])); l.push(f); }
  for (const l of byHead.values()) l.sort((a, b) => b.length - a.length);
  return (text) => {
    let s = String(text);
    if (byHead.size && s.length >= 6) {
      let out = '', last = 0, i = 0;
      while (i + 6 <= s.length) {
        const l = byHead.get(s.slice(i, i + 6));
        const f = l && l.find((x) => s.startsWith(x, i));
        if (f) { out += `${s.slice(last, i)}[redacted]`; i += f.length; last = i; } else i++;
      }
      s = out + s.slice(last);
    }
    return s.replace(/[0-9a-fA-F]{64}/g, '[redacted]');
  };
}
export const redact = (text, secrets) => makeRedactor(secrets)(text);
/** A copy of a report (plain JSON data) with every string value redacted. */
export function redactDeep(v, r) {
  if (typeof v === 'string') return r(v);
  if (Array.isArray(v)) return v.map((x) => redactDeep(x, r));
  if (v && typeof v === 'object') {
    const o = {};
    for (const k of Object.keys(v)) Object.defineProperty(o, k, { value: redactDeep(v[k], r), enumerable: true, writable: true, configurable: true });
    return o;
  }
  return v;
}
