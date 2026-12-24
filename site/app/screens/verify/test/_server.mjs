// Runs one job of server-child.mjs (leeway-mcp's own server/src) in a child process with a scratch HOME, APPDATA,
// LOCALAPPDATA and TEMP under `root` and no LEEWAY_* from this process, so it never touches a real ~/.leeway-mcp.
// Used by parity.test.mjs and browser.smoke.mjs.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(HERE, '..', '..', '..', '..', '..');
export const SRC = process.env.LEEWAY_ENGINE_SERVER_SRC || path.join(ROOT, 'server', 'src');
export const scratchRoot = (tag) => fs.mkdtempSync(path.join(process.env.TMPDIR || process.env.TEMP || os.tmpdir(), `lw-verify-${tag}-`));

export function childEnv(dir) {
  const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_')));
  const h = path.join(dir, 'home');
  fs.mkdirSync(h, { recursive: true });
  return { ...base, HOME: h, USERPROFILE: h, APPDATA: path.join(h, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(h, 'AppData', 'Local'), XDG_CONFIG_HOME: path.join(h, '.config'), XDG_STATE_HOME: path.join(h, '.local', 'state'), TEMP: dir, TMP: dir, TMPDIR: dir };
}
let jobN = 0;
export function serverJob(root, job) {
  const dir = path.join(root, `j${jobN++}`);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'job.json');
  fs.writeFileSync(file, JSON.stringify({ ...job, dir }));
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [path.join(HERE, 'server-child.mjs')], { env: { ...childEnv(dir), PARITY_SRC: SRC, PARITY_JOB: file }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    const timer = setTimeout(() => p.kill(), 180_000);
    p.on('close', () => { clearTimeout(timer); try { resolve(JSON.parse(out.trim().split('\n').pop())); } catch { resolve({ error: `${out}${err}`.slice(-1500) }); } });
  });
}
