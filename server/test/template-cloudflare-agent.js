// The cloudflare-agent template from the packed package, as a user gets it: `npm pack`, install the tarball into a temp
// folder, `leeway-mcp new cloudflare-agent demo` from that install (with a network and write guard: no socket, writes only
// inside demo/), `npm install` in demo/ (leeway-mcp from the tarball, the template's pinned dependencies from the npm
// cache or the registry), then the project's own `npm run typecheck` and `npm test` (offline: agent.ts --offline).
// Everything runs with HOME, USERPROFILE, APPDATA, LOCALAPPDATA and the temp folders inside a scratch folder, and no
// LEEWAY_* variable; ~/.leeway-mcp of that scratch home must not exist afterwards.
//
// The install needs the template's dependencies (agents, @x402/*, the MCP SDKs, viem, zod, typescript, @types/node) from the npm cache or the registry. When
// they cannot be installed (offline machine, empty cache) the test says so and exits 0, unless
// LEEWAY_TEMPLATE_TESTS=required (CI), where that is a failure.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SERVER = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const REQUIRED = process.env.LEEWAY_TEMPLATE_TESTS === 'required';
// the template runs its .ts files with Node's type stripping (22.18+, as its package.json says)
{
  const [a, b] = process.versions.node.split('.').map(Number);
  if (!(a > 22 || (a === 22 && b >= 18))) { console.log(`- the cloudflare-agent template needs Node 22.18+ (this is ${process.versions.node}): ${REQUIRED ? 'required here' : 'skipped'}`); process.exit(REQUIRED ? 1 : 0); }
}
// realpathSync.native: the canonical long path. GitHub's Windows runners set TEMP to an 8.3 short name (C:\Users\RUNNER~1\...),
// which the JavaScript realpathSync keeps; `leeway-mcp new` resolves with realpathSync.native, so a short scratch path
// made the write guard read every write of `new` as outside demo/ (the nightly Windows failure since 2026-12-14).
const scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-tpl-cf-')));
const home = path.join(scratch, 'home'), tmp = path.join(scratch, 'tmp');
for (const d of [path.join(home, 'AppData', 'Local'), path.join(home, 'AppData', 'Roaming'), tmp]) fs.mkdirSync(d, { recursive: true });
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.toUpperCase().startsWith('LEEWAY_') && k !== 'NODE_OPTIONS'));
Object.assign(env, { HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'), TEMP: tmp, TMP: tmp, TMPDIR: tmp, npm_config_update_notifier: 'false', npm_config_fund: 'false', npm_config_audit: 'false' });
if (process.env.npm_config_cache) env.npm_config_cache = process.env.npm_config_cache;

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (!cond) failed++; return Boolean(cond); };
const win = process.platform === 'win32';
const q = (s) => `"${s}"`;
// npm.cmd needs a shell on Windows: one quoted command line
const npm = (args, cwd, timeout = 600_000) => {
  const t0 = Date.now();
  const r = win ? spawnSync(`npm ${args.map((a) => (/[\s"]/.test(a) ? q(a) : a)).join(' ')}`, { cwd, env, encoding: 'utf8', shell: true, timeout, windowsHide: true }) : spawnSync('npm', args, { cwd, env, encoding: 'utf8', timeout });
  return { ...r, ms: Date.now() - t0 };
};
const done = (code) => { try { fs.rmSync(scratch, { recursive: true, force: true }); } catch { /* Windows: a child may still hold a file */ } process.exit(code); };

/* ---------- 1. npm pack ---------- */
const packDir = path.join(scratch, 'pack');
fs.mkdirSync(packDir);
const pack = npm(['pack', '--json', '--pack-destination', packDir], SERVER);
let info = null;
try { info = JSON.parse(pack.stdout.slice(pack.stdout.indexOf('['))); } catch { /* checked */ }
const tgz = info?.[0]?.filename ? path.join(packDir, path.basename(info[0].filename)) : null;
if (!check('npm pack builds the package', pack.status === 0 && tgz && fs.existsSync(tgz), (pack.stderr || pack.error?.message || '').slice(-400))) done(1);
const tplFiles = info[0].files.filter((f) => f.path.startsWith('templates/cloudflare-agent/'));
const tplBytes = tplFiles.reduce((s, f) => s + f.size, 0);
const manifest = JSON.parse(fs.readFileSync(path.join(SERVER, 'templates', 'manifest.json'), 'utf8'))['cloudflare-agent'];
check('the package ships exactly the template files of the manifest (nothing untracked: no .env, node_modules, lockfile or state/)', JSON.stringify(tplFiles.map((f) => f.path.slice('templates/cloudflare-agent/'.length)).sort()) === JSON.stringify(Object.keys(manifest).sort()), tplFiles.map((f) => f.path).join(' '));
check('...and templates/manifest.json', info[0].files.some((f) => f.path === 'templates/manifest.json'));
check(`the package ships templates/cloudflare-agent (${tplFiles.length} files, ${tplBytes} bytes; package ${info[0].size} bytes packed, ${info[0].unpackedSize} unpacked)`, tplFiles.some((f) => f.path === 'templates/cloudflare-agent/package.json') && tplFiles.some((f) => f.path === 'templates/cloudflare-agent/_gitignore') && tplFiles.some((f) => f.path === 'templates/cloudflare-agent/test/run.ts'));

/* ---------- 2. install the tarball, `new` from the install, under a network and write guard ---------- */
const inst = path.join(scratch, 'install');
fs.mkdirSync(inst);
fs.writeFileSync(path.join(inst, 'package.json'), '{ "name": "inst", "private": true }\n');
const i1 = npm(['install', '--prefer-offline', '--no-save', '--ignore-scripts', tgz], inst);
if (i1.status !== 0) {
  console.log(`- the tarball could not be installed (${(i1.stderr || '').split('\n').filter(Boolean).at(-1) ?? i1.error?.message}): ${REQUIRED ? 'required here' : 'skipped (set LEEWAY_TEMPLATE_TESTS=required to make this a failure)'}`);
  if (REQUIRED) failed++;
  done(failed ? 1 : 0);
}
const entry = path.join(inst, 'node_modules', 'leeway-mcp', 'src', 'index.js');
const guardFile = path.join(scratch, 'guard.cjs');
fs.writeFileSync(guardFile, `
const fs = require('fs'), path = require('path'), net = require('net'), tls = require('tls'), dns = require('dns'), http = require('http'), https = require('https'), dgram = require('dgram'), mod = require('module');
const deny = (what) => { try { fs.writeSync(2, 'GUARD: ' + what + '\\n'); } catch {} process.exit(99); };
for (const [o, ks] of [[net, ['connect', 'createConnection']], [net.Socket.prototype, ['connect']], [tls, ['connect']], [dns, ['lookup', 'resolve', 'resolve4', 'resolve6']], [http, ['request', 'get']], [https, ['request', 'get']], [dgram, ['createSocket']]]) for (const k of ks) o[k] = () => deny('network ' + k);
globalThis.fetch = () => deny('network fetch');
const allow = path.resolve(process.env.GUARD_ALLOW).toLowerCase();
// demo/ itself, or its temporary build folder next to it (.demo.leeway-new-XXXXXX), renamed into place at the end
const build = (p) => { for (let d = path.resolve(String(p)).toLowerCase(); path.dirname(d) !== d; d = path.dirname(d)) if (path.dirname(d) === path.dirname(allow) && path.basename(d).startsWith('.' + path.basename(allow) + '.leeway-new-')) return true; return false; };
const ok = (p) => { const r = path.relative(allow, path.resolve(String(p)).toLowerCase()); return r === '' || (!r.startsWith('..') && !path.isAbsolute(r)) || build(p); };
for (const k of ['writeFileSync', 'appendFileSync', 'mkdirSync', 'mkdtempSync', 'rmSync', 'rmdirSync', 'unlinkSync', 'copyFileSync', 'symlinkSync', 'cpSync', 'writeFile', 'mkdir']) { const orig = fs[k]; fs[k] = (p, ...r) => (ok(p) ? orig(p, ...r) : deny('write ' + k + ' ' + p)); }
{ const ren = fs.renameSync; fs.renameSync = (a, b, ...r) => (ok(a) && ok(b) ? ren(a, b, ...r) : deny('rename ' + a + ' -> ' + b)); }
const open = fs.openSync; fs.openSync = (p, f = 'r', ...r) => (typeof f === 'string' && /^rs?$/.test(f) ? open(p, f, ...r) : ok(p) ? open(p, f, ...r) : deny('open ' + p));
mod.syncBuiltinESMExports();
`);
const work = path.join(scratch, 'work');
fs.mkdirSync(work);
const demo = path.join(work, 'demo');
const t0 = Date.now();
const made = spawnSync(process.execPath, ['--require', guardFile, entry, 'new', 'cloudflare-agent', 'demo'], { cwd: work, env: { ...env, GUARD_ALLOW: demo }, encoding: 'utf8', timeout: 60_000 });
const newMs = Date.now() - t0;
console.log(`  $ leeway-mcp new cloudflare-agent demo\n${made.stdout.replace(/^/gm, '  ')}`);
check(`\`leeway-mcp new cloudflare-agent demo\` from the installed package: exit 0, no socket, writes only in demo/ (${newMs} ms)`, made.status === 0 && !/GUARD/.test(made.stderr), `${made.status} ${made.stderr}`);
const version = JSON.parse(fs.readFileSync(path.join(SERVER, 'package.json'), 'utf8')).version;
const pkg = JSON.parse(fs.readFileSync(path.join(demo, 'package.json'), 'utf8'));
check(`the project pins leeway-mcp ${version} exactly`, pkg.dependencies['leeway-mcp'] === version);
check('the note says preview (paid MCP tools) and names the tutorial', /preview/i.test(made.stdout) && /docs\/tutorials\/cloudflare-agent\.md/.test(made.stdout));
check('the next three commands are printed', /Next:\n {2}cd demo\n {2}npm install\n {2}npm start\n/.test(made.stdout.replace(/\r/g, '')));
check('.gitignore is in place (shipped as _gitignore)', fs.existsSync(path.join(demo, '.gitignore')) && !fs.existsSync(path.join(demo, '_gitignore')));
check('nothing else was written in the work folder', JSON.stringify(fs.readdirSync(work)) === '["demo"]');

/* ---------- 3. npm install in the project, then its own typecheck and offline test ---------- */
const i2 = npm(['install', '--prefer-offline', '--no-save', tgz], demo);
if (i2.status !== 0) {
  console.log(`- the template's dependencies could not be installed (${(i2.stderr || '').split('\n').filter(Boolean).at(-1) ?? i2.error?.message}): ${REQUIRED ? 'required here' : 'skipped (set LEEWAY_TEMPLATE_TESTS=required to make this a failure)'}`);
  if (REQUIRED) failed++;
  done(failed ? 1 : 0);
}
check(`npm install in the project (${Math.round(i2.ms / 1000)} s)`, fs.existsSync(path.join(demo, 'node_modules', 'agents', 'package.json')) && JSON.parse(fs.readFileSync(path.join(demo, 'node_modules', 'leeway-mcp', 'package.json'), 'utf8')).version === version);
const tc = npm(['run', 'typecheck'], demo, 300_000);
check(`npm run typecheck (tsc, strict) (${Math.round(tc.ms / 1000)} s)`, tc.status === 0, `${tc.stdout}${tc.stderr}`.slice(-1500));
const test = npm(['test'], demo, 400_000);
console.log(test.stdout.split('\n').filter((l) => /^(ok|FAIL) /.test(l)).map((l) => `  ${l}`).join('\n'));
check(`npm test in the project: the demo offline end to end and its guards (${Math.round(test.ms / 1000)} s)`, test.status === 0 && /all cloudflare-agent checks passed/.test(test.stdout), `${test.stdout}${test.stderr}`.slice(-2500));
check('nothing was written under the scratch HOME\'s .leeway-mcp', !fs.existsSync(path.join(home, '.leeway-mcp')));
console.log(`\ntiming: new ${newMs} ms, npm install ${Math.round(i2.ms / 1000)} s, typecheck ${Math.round(tc.ms / 1000)} s, npm test ${Math.round(test.ms / 1000)} s`);
console.log(failed ? `\n${failed} check(s) FAILED` : '\nall template checks passed');
done(failed ? 1 : 0);
