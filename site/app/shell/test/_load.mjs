// Test helper: loads site/app/shell/*.js (the pure modules: router, registry, ctx, tgx, copy) as ES modules on any Node
// version (site/ has no package.json; Node 18 does not detect ES module syntax in a .js file), from a temp copy marked
// "type": "module". Screen modules are loaded the same way from site/app/screens/<id>/ with loadTree().
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const shellDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const appDir = path.resolve(shellDir, '..');

let dir = null;
function tmp() {
  if (dir) return dir;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-miniapp-shell-'));
  fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}\n');
  process.on('exit', () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ } });
  return dir;
}
export async function loadShell(name) {
  const d = path.join(tmp(), 'shell');
  if (!fs.existsSync(d)) {
    fs.mkdirSync(d);
    for (const f of fs.readdirSync(shellDir)) if (f.endsWith('.js')) fs.copyFileSync(path.join(shellDir, f), path.join(d, f));
    // ctx.js gives screens a silent ctx.sound by default (core/sound/index.js)
    const soundDir = path.join(shellDir, '..', 'core', 'sound'), sd = path.join(tmp(), 'core', 'sound');
    fs.mkdirSync(sd, { recursive: true });
    for (const f of fs.readdirSync(soundDir)) if (f.endsWith('.js')) fs.copyFileSync(path.join(soundDir, f), path.join(sd, f));
  }
  return import(pathToFileURL(path.join(d, `${name}.js`)).href);
}

/**
 * Imports a module of the whole app (e.g. 'screens/index.js') from a temp copy of site/app/. matchMedia is stubbed
 * (ui/fx.js reads prefers-reduced-motion at import); nothing else of the DOM is touched at import time.
 */
export async function loadApp(rel) {
  const d = path.join(tmp(), 'app');
  if (!fs.existsSync(d)) fs.cpSync(appDir, d, { recursive: true, filter: (src) => !/[\\/]node_modules([\\/]|$)/.test(src) });
  if (typeof globalThis.matchMedia !== 'function') {
    globalThis.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
  }
  return import(pathToFileURL(path.join(d, rel)).href);
}

export function reporter(title) {
  let failed = 0, passed = 0;
  const check = (name, ok, extra = '') => {
    if (ok) passed++; else failed++;
    console.log(`${ok ? '✓' : '✕'} ${name}${!ok && extra ? `  · ${extra}` : ''}`);
  };
  const done = () => { console.log(`\n${title}: ${passed} passed, ${failed} failed`); process.exitCode = failed ? 1 : 0; };
  return { check, done };
}
