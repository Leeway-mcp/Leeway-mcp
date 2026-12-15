// Environment for every process the bench starts (Leeway server, Leeway CLI, agent helper scripts, npm).
// Nothing is inherited from the caller except what a process needs to start on this OS: every LEEWAY_* variable,
// HOME, USERPROFILE, APPDATA, LOCALAPPDATA and the temp folders are replaced, so a run never reads or writes the
// caller's own ~/.leeway-mcp, client config or profile folders.
import path from 'node:path';
import fs from 'node:fs';

// what a Node child process needs on Windows, macOS and Linux; nothing that names a profile folder
const PASS = ['PATH', 'Path', 'PATHEXT', 'SystemRoot', 'SYSTEMROOT', 'SystemDrive', 'SYSTEMDRIVE', 'COMSPEC', 'ComSpec', 'WINDIR', 'windir',
  'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'OS', 'LANG', 'LC_ALL', 'TERM', 'TZ'];

/** The allow-listed part of the caller's environment. */
export function baseEnv(from = process.env) {
  const out = {};
  for (const k of PASS) if (from[k] != null) out[k] = from[k];
  // npm's cache may be set by the caller (it is not a profile folder Leeway reads)
  for (const k of ['npm_config_cache', 'NPM_CONFIG_CACHE', 'npm_config_registry']) if (from[k] != null) out[k] = from[k];
  return out;
}

/** Profile, app-data and temp folders for an OS user whose home is `home` (created). */
export function homeEnv(home) {
  const roaming = path.join(home, 'AppData', 'Roaming'), local = path.join(home, 'AppData', 'Local'), tmp = path.join(home, 'tmp');
  for (const d of [home, roaming, local, tmp]) fs.mkdirSync(d, { recursive: true });
  return {
    HOME: home, USERPROFILE: home, APPDATA: roaming, LOCALAPPDATA: local, TEMP: tmp, TMP: tmp, TMPDIR: tmp,
    XDG_CONFIG_HOME: path.join(home, '.config'), XDG_STATE_HOME: path.join(home, '.local', 'state'), XDG_DATA_HOME: path.join(home, '.local', 'share'),
  };
}

/** True when `p` is `root` or inside it (case-insensitive on Windows). */
export function inside(p, root) {
  const norm = (x) => { const r = path.resolve(x); return process.platform === 'win32' ? r.toLowerCase() : r; };
  const a = norm(p), b = norm(root);
  return a === b || a.startsWith(b.endsWith(path.sep) ? b : b + path.sep);
}

/**
 * Refuses a work folder that could hold real Leeway state: the caller's own ~/.leeway-mcp (or a folder that contains
 * it). The bench writes only under its work folder.
 */
export function assertWorkDir(work, realHome) {
  const real = path.join(realHome, '.leeway-mcp');
  if (inside(work, real) || inside(real, work)) throw new Error(`limit-bench: refusing work folder ${work}: it overlaps ${real}, where a real Leeway install keeps its state`);
}
