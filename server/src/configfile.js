// Config file: ~/.leeway-mcp/config.env, written by `leeway-mcp init`. Plain KEY=VALUE lines, # comments.
//
// Precedence: an environment variable that is set (and not empty) always wins over the file; the file
// only fills in what the environment leaves unset. An empty variable counts as unset, like everywhere
// else (MCP Bundle forms send "" for untouched fields).
//
// Only LEEWAY_* settings are read: a config file cannot set NODE_OPTIONS, PATH or anything else that
// changes how Node runs. Any other key, a malformed line, or (on POSIX) a file that other users can write
// is a configuration error and the server refuses to start. LEEWAY_CONFIG points at another file;
// LEEWAY_CONFIG=none disables the file.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_CONFIG_FILE = path.join(os.homedir(), '.leeway-mcp', 'config.env');
const KEY = /^LEEWAY_[A-Z0-9_]+$/;

/** Path of the config file for this environment, or null when disabled (LEEWAY_CONFIG=none). */
export function configFilePath(env = process.env) {
  const v = String(env.LEEWAY_CONFIG ?? '').trim();
  if (['none', 'off'].includes(v.toLowerCase())) return null;
  return v || DEFAULT_CONFIG_FILE;
}

/** Parses config.env text. @returns {{values: Record<string,string>, errors: string[]}} */
export function parseConfig(text, file = 'config.env') {
  const values = {}, errors = [];
  String(text).replace(/^﻿/, '').split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith('#')) return;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) { errors.push(`${file}:${i + 1} is not KEY=VALUE`); return; }
    const [, key, rest] = m;
    if (!KEY.test(key) || key === 'LEEWAY_CONFIG') { errors.push(`${file}:${i + 1}: ${key} is not allowed in the config file (only LEEWAY_* settings)`); return; }
    let v = rest.trim();
    const q = v[0];
    if ((q === '"' || q === "'") && v.length >= 2 && v.endsWith(q)) v = v.slice(1, -1);
    else v = v.replace(/\s+#.*$/, ''); // trailing comment on an unquoted value
    values[key] = v;
  });
  return { values, errors };
}

/**
 * Reads the config file and fills unset variables of `env`.
 * @returns {{file: string|null, exists: boolean, applied: string[], overridden: string[], errors: string[], mode: number|null}}
 */
export function applyConfigFile(env = process.env, { file = configFilePath(env), platform = process.platform } = {}) {
  const status = { file, exists: false, applied: [], overridden: [], errors: [], mode: null };
  if (!file) return status;
  let text;
  try {
    const st = fs.statSync(file);
    status.exists = true;
    status.mode = st.mode & 0o777;
    if (platform !== 'win32' && st.mode & 0o022) {
      status.errors.push(`${file} is writable by other users (mode ${status.mode.toString(8)}): run chmod 600 ${file}`);
      return status;
    }
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return status;
    status.errors.push(`${file} could not be read: ${e.message}`);
    return status;
  }
  const { values, errors } = parseConfig(text, file);
  status.errors.push(...errors);
  if (errors.length) return status; // a half-applied file is worse than none: refuse to start instead
  for (const [k, v] of Object.entries(values)) {
    if (env[k] != null && String(env[k]).trim() !== '') status.overridden.push(k);
    else { env[k] = v; status.applied.push(k); }
  }
  return status;
}

/** Set by load-config.js when the entry point applied the file; null in library use. */
export const loaded = { status: null };

/** Serialises settings as config.env text with mode-600 friendly content (no secrets are logged here). */
export function formatConfig(values, header = []) {
  const quote = (v) => (/^[^\s"'#]*$/.test(String(v)) ? String(v) : `"${String(v).replace(/"/g, '')}"`);
  return [...header.map((h) => `# ${h}`), ...Object.entries(values).filter(([, v]) => v != null && v !== '').map(([k, v]) => `${k}=${quote(v)}`), ''].join('\n');
}

/** Writes the config file with mode 600 (directory 700) where the OS supports it. */
export function writeConfigFile(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, text, { mode: 0o600 });
  try { fs.chmodSync(file, 0o600); } catch { /* Windows: ACLs, not modes */ }
  return file;
}
