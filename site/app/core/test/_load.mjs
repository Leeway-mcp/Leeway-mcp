// Test helper: loads site/app/core/*.js as ES modules on any Node version. site/ has no package.json, and Node 18 does
// not detect ES module syntax in a .js file, so the files are copied into a temp folder marked "type": "module".
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const coreDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const repoRoot = path.resolve(coreDir, '../../..');

let dir = null;
export async function loadCore(name) {
  if (!dir) {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-miniapp-core-'));
    fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}\n');
    for (const f of fs.readdirSync(coreDir)) if (f.endsWith('.js')) fs.copyFileSync(path.join(coreDir, f), path.join(dir, f));
    process.on('exit', () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ } });
  }
  return import(pathToFileURL(path.join(dir, `${name}.js`)).href);
}

export function reporter(title) {
  let failed = 0, passed = 0;
  const check = (name, ok, extra = '') => {
    if (ok) passed++; else failed++;
    console.log(`${ok ? '✓' : '✕'} ${name}${!ok && extra ? `  · ${extra}` : ''}`);
  };
  const done = () => {
    console.log(`\n${title}: ${passed} passed, ${failed} failed`);
    process.exitCode = failed ? 1 : 0;
  };
  return { check, done };
}
