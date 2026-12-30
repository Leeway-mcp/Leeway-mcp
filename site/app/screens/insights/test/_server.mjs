// Runs server-child.mjs on a batch of ledgers with a scratch HOME and every LEEWAY_* variable unset.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const SRC = path.resolve(here, '../../../../../server/src');
export const serverAvailable = () => fs.existsSync(path.join(SRC, 'ledgerexport.js')) && fs.existsSync(path.resolve(SRC, '../node_modules'));

export function runServer(items, now) {
  const base = process.env.INSIGHTS_SCRATCH || fs.mkdtempSync(path.join(os.tmpdir(), 'lw-insights-'));
  const dir = fs.mkdtempSync(path.join(base, 'job-'));
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('LEEWAY_')) env[k] = v;
  Object.assign(env, { HOME: dir, USERPROFILE: dir, APPDATA: dir, LOCALAPPDATA: dir, TEMP: dir, TMP: dir, TMPDIR: dir, INSIGHTS_SRC: SRC, INSIGHTS_JOB: path.join(dir, 'job.json') });
  fs.writeFileSync(env.INSIGHTS_JOB, JSON.stringify({ dir, now, items }));
  const out = execFileSync(process.execPath, [path.join(here, 'server-child.mjs')], { env, maxBuffer: 256 * 1024 * 1024 }).toString();
  return JSON.parse(out.trim().split('\n').at(-1));
}
