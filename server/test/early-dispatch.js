// Early commands in index.js: `try` (trylaunch.js), `replay` (replay-early.js), `scan` (scan-entry.js), `new`
// (new-entry.js) and `merchant` (merchant-entry.js) each run before the config file is loaded and exit. Checks: they
// are the first imports of index.js, in a fixed order and before load-config.js; each acts only on its own exact
// argv[2] and the five names differ, so none can take another's command; what they load for every other command is Node
// built-ins and npm packages, never a Leeway module that reads settings or state; and each command runs end to end
// without creating ~/.leeway-mcp. Offline.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (cond) passed++; else failed++; };

const EARLY = [['trylaunch.js', 'try'], ['replay-early.js', 'replay'], ['scan-entry.js', 'scan'], ['new-entry.js', 'new'], ['merchant-entry.js', 'merchant']];

/* ---- order in index.js ---- */
const index = fs.readFileSync(path.join(SRC, 'index.js'), 'utf8');
const imports = [...index.matchAll(/^import\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/gm)].map((m) => m[1]);
check('index.js: the first imports are trylaunch.js, replay-early.js, scan-entry.js, new-entry.js, merchant-entry.js, then load-config.js', JSON.stringify(imports.slice(0, 6)) === JSON.stringify(['./trylaunch.js', './replay-early.js', './scan-entry.js', './new-entry.js', './merchant-entry.js', './load-config.js']), imports.slice(0, 6).join(' '));

/* ---- each acts on its own exact command only ---- */
const names = new Set();
for (const [file, cmd] of EARLY) {
  const src = fs.readFileSync(path.join(SRC, file), 'utf8');
  const conds = [...src.matchAll(/process\.argv\[2\]\s*===\s*'([^']+)'/g)].map((m) => m[1]);
  const otherArgv = /process\.argv\[(?!2\])/.test(src.replace(/process\.argv\.slice\([23]\)/g, ''));
  check(`${file}: acts only when argv[2] === '${cmd}' (no prefix, no other argument read to decide)`, conds.length === 1 && conds[0] === cmd && !otherArgv && !/argv\[2\]\s*(?:\.startsWith|\.includes|==(?!=))/.test(src), conds.join(','));
  check(`${file}: the ${cmd} branch exits the process`, new RegExp(`if \\(process\\.argv\\[2\\] === '${cmd}'\\)[\\s\\S]{0,600}process\\.exit\\(`).test(src));
  names.add(cmd);
}
check('the five early commands are distinct', names.size === EARLY.length);

/* ---- what they load: no Leeway module that reads settings or state ---- */
const ALLOWED = new Set(['trylaunch.js', 'replay-early.js', 'replay.js', 'scan-entry.js', 'scan.js', 'scan-core.js', 'scan-analyze.js', 'scan-repo.js', 'scan-sarif.js', 'scan-suggest.js', 'bip39-english.js', 'new-entry.js', 'new.js',
  // presets.js (scan --suggest, 1.8.0) reads the preset files bundled in src/upstream-presets: node built-ins only, no
  // environment variable, no settings, no state
  'presets.js',
  // cliopts.js (1.10): the option table every command checks its words against; no import, no environment, no state
  'cliopts.js',
  // merchant.js signs with the isomorphic cores (no Node API in them, no settings, no state)
  'merchant-entry.js', 'merchant.js', 'merchant-core.js', 'verified-core.js', 'policy-core.js']);
function closure(file, seen = new Set()) {
  if (seen.has(file)) return seen;
  seen.add(file);
  const src = fs.readFileSync(path.join(SRC, file), 'utf8');
  // static imports and import() with a literal: every relative module this file can load in this process
  const rel = [...src.matchAll(/(?:^import\s+(?:[^'"]*?\s+from\s+)?|import\(\s*)['"](\.{1,2}\/[^'"]+)['"]/gm)].map((m) => path.normalize(path.join(path.dirname(file), m[1])).replace(/\\/g, '/'));
  for (const r of rel) closure(r, seen);
  return seen;
}
for (const [file] of EARLY) {
  const c = [...closure(file)];
  const extra = c.filter((f) => !ALLOWED.has(f));
  check(`${file}: loads only ${[...ALLOWED].filter((f) => c.includes(f)).join(', ')} (no config, policy, ledger or state module)`, extra.length === 0, extra.join(','));
}
{
  // new.js: Node built-ins only (no npm package either), and no module that could open a socket
  const src = fs.readFileSync(path.join(SRC, 'new.js'), 'utf8');
  const specs = [...src.matchAll(/(?:^import\s+(?:[^'"]*?\s+from\s+)?|import\(\s*)['"]([^'"]+)['"]/gm)].map((m) => m[1]);
  check('new.js imports only node:crypto (the manifest SHA-256), node:fs, node:os, node:path and node:url', specs.length > 0 && specs.every((x) => ['node:crypto', 'node:fs', 'node:os', 'node:path', 'node:url'].includes(x)), specs.join(','));
  check('new.js reads no environment variable to decide where templates come from or where files go', !/process\.env/.test(src));
  // the scan is dependency-free: the GitHub Action runs it from the unpacked tarball, with no node_modules to resolve from
  const bare = [];
  for (const f of closure('scan-entry.js')) {
    const src = fs.readFileSync(path.join(SRC, f), 'utf8');
    for (const m of src.matchAll(/(?:^import\s+(?:[^'"]*?\s+from\s+)?|import\(\s*|require\(\s*)['"]([^'"]+)['"]/gm)) if (!/^(node:|\.{1,2}\/)/.test(m[1])) bare.push(`${f}: ${m[1]}`);
    if (/import\(\s*[^'"\s)]/.test(src) || /require\(/.test(src)) bare.push(`${f}: a computed import() or require()`);
  }
  check('scan-entry.js and everything it loads import only node: built-ins and each other (no npm package, no computed import)', bare.length === 0, bare.join(', '));
}
{
  const src = fs.readFileSync(path.join(SRC, 'trylaunch.js'), 'utf8');
  check('trylaunch.js runs try.js in a child process (never imports it)', !/^import[^\n]*try\.js|import\(\s*['"][^'"]*try\.js/m.test(src) && /spawnSync\(/.test(src));
}

/* ---- end to end: each command is its own, nothing written to the home folder ---- */
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-early-'));
const env = { ...process.env, HOME: home, USERPROFILE: home, LEEWAY_CONFIG: '' };
for (const k of Object.keys(env)) if (/^LEEWAY_/.test(k) && k !== 'LEEWAY_CONFIG') delete env[k];
const run = (args) => spawnSync(process.execPath, [path.join(SRC, 'index.js'), ...args], { env, encoding: 'utf8', timeout: 120_000 });
{
  const r = run(['replay', '--list', '--json']);
  let list = null; try { list = JSON.parse(r.stdout); } catch {}
  check('replay --list --json: the incident list, from replay.js', r.status === 0 && Array.isArray(list) && list.length > 0 && list.every((i) => typeof i.id === 'string' && Array.isArray(i.cases)), `exit ${r.status}`);
}
{
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-early-scan-'));
  const r = run(['scan', '--json', '--no-project', '--home', empty]);
  let rep = null; try { rep = JSON.parse(r.stdout); } catch {}
  check('scan --json: the scan report, from scan.js', r.status === 0 && rep?.tool === 'leeway-mcp scan' && rep.readOnly === true, `exit ${r.status}`);
  fs.rmSync(empty, { recursive: true, force: true });
}
{
  const r = run(['merchant']);
  check('merchant: the usage, from merchant.js (exit 2)', r.status === 2 && /usage: leeway-mcp merchant init/.test(r.stdout + r.stderr), `exit ${r.status}`);
}
{
  const r = run(['new']);
  check('new: the template list, from new.js', r.status === 0 && /^usage: leeway-mcp new \[<template>\] \[<dir>\]/.test(r.stdout), `exit ${r.status}`);
}
for (const [, cmd] of EARLY) {
  const r = run(['help', cmd]);
  check(`help ${cmd}: index.js prints the usage line of ${cmd} (help is not an early command)`, r.status === 0 && new RegExp(`^usage: leeway-mcp ${cmd} `, 'm').test(r.stdout) && !/^usage: leeway-mcp \S+ /m.test(r.stdout.replace(new RegExp(`^usage: leeway-mcp ${cmd} .*$`, 'gm'), '')), r.stdout.split('\n')[0]);
}
check('no command created ~/.leeway-mcp', !fs.existsSync(path.join(home, '.leeway-mcp')));
fs.rmSync(home, { recursive: true, force: true });

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
