#!/usr/bin/env node
// The policy check action's locked engine: actions/policy-check/engine/package.json and package-lock.json, which pin
// leeway-mcp@<the action's default version> AND every package it depends on (version, resolved URL, integrity).
// The action installs its default engine with `npm ci` from this lockfile (src/leeway.mjs), and the standalone
// repository gets a package-lock.json derived from it (scripts/export-action-repo.mjs), so `npm ci` works there too.
//
//   node scripts/action-engine-lock.mjs            write engine/ from server/package.json + server/package-lock.json
//   node scripts/action-engine-lock.mjs --check    exit 1 unless engine/ is what the write would produce
//   node scripts/action-engine-lock.mjs --integrity sha512-...   also record leeway-mcp's own tarball integrity
//                                                  (`npm view leeway-mcp@<version> dist.integrity`, once published)
//
// leeway-mcp's dependency tree is the server's own production lockfile when server/package.json is that version (the
// package is published from server/). When this checkout's server is a newer version, the lock is left as it is and
// only checked for consistency: regenerate it when the action's default version moves. Offline, no dependency.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const ENGINE_NAME = 'policy-check-engine';
const EXACT = /^\d+\.\d+\.\d+$/;
const INTEGRITY = /^sha512-[A-Za-z0-9+/]{86}==$/;

/** The default leeway-mcp version of the action (src/leeway.mjs DEFAULT_LEEWAY_VERSION, read as text). */
export function actionDefaultVersion(actionDir = path.join(root, 'actions', 'policy-check')) {
  const v = /export const DEFAULT_LEEWAY_VERSION = '([^']+)';/.exec(fs.readFileSync(path.join(actionDir, 'src', 'leeway.mjs'), 'utf8'))?.[1];
  if (!v || !EXACT.test(v)) throw new Error(`DEFAULT_LEEWAY_VERSION is not an exact X.Y.Z (${v})`);
  return v;
}

/** { pkg, lock } for leeway-mcp@version from the server's package.json and lockfile. */
export function buildEngineLock({ version, serverPkg, serverLock, integrity = null }) {
  if (!EXACT.test(version)) throw new Error(`not an exact version: ${version}`);
  if (serverPkg.name !== 'leeway-mcp' || serverPkg.version !== version) throw new Error(`server/package.json is leeway-mcp ${serverPkg.version}, not ${version}: the lock can only be built from the release it pins`);
  if (serverLock.lockfileVersion !== 3 || !serverLock.packages?.['']) throw new Error('server/package-lock.json is not a lockfile v3');
  if (integrity !== null && !INTEGRITY.test(integrity)) throw new Error('--integrity wants the sha512-... value npm shows as dist.integrity');
  const deps = { ...(serverPkg.dependencies ?? {}) };
  if (JSON.stringify(serverLock.packages[''].dependencies ?? {}) !== JSON.stringify(deps)) throw new Error('server/package-lock.json does not match server/package.json dependencies: run npm install in server/ first');
  const packages = { '': { name: ENGINE_NAME, dependencies: { 'leeway-mcp': version } } };
  packages['node_modules/leeway-mcp'] = {
    version,
    resolved: `https://registry.npmjs.org/leeway-mcp/-/leeway-mcp-${version}.tgz`,
    ...(integrity ? { integrity } : {}),
    license: serverPkg.license,
    dependencies: deps,
    ...(serverPkg.bin ? { bin: serverPkg.bin } : {}),
    ...(serverPkg.engines ? { engines: serverPkg.engines } : {}),
  };
  for (const [k, v] of Object.entries(serverLock.packages)) {
    if (!k) continue;
    if (v.dev) continue; // the server's test-only packages are not leeway-mcp's dependencies
    if (k === 'node_modules/leeway-mcp') throw new Error('server/package-lock.json holds a leeway-mcp package');
    if (!v.resolved || !v.integrity) throw new Error(`server/package-lock.json: ${k} has no resolved URL or integrity`);
    const { devOptional, ...rest } = v;
    packages[k] = devOptional ? { ...rest, optional: true } : rest;
  }
  const pkg = { name: ENGINE_NAME, private: true, description: `The leeway-mcp engine of the policy check action, locked (scripts/action-engine-lock.mjs)`, dependencies: { 'leeway-mcp': version }, ...(serverPkg.overrides ? { overrides: serverPkg.overrides } : {}) };
  const lock = { name: ENGINE_NAME, lockfileVersion: 3, requires: true, packages };
  return { pkg, lock };
}

/** Problems with a lock (structure and pins), empty when it is consistent. */
export function lockProblems({ pkg, lock }, version) {
  const p = [];
  if (pkg?.dependencies?.['leeway-mcp'] !== version || Object.keys(pkg?.dependencies ?? {}).length !== 1) p.push(`engine/package.json must depend on leeway-mcp ${version} only`);
  if (lock?.lockfileVersion !== 3) p.push('engine/package-lock.json is not a lockfile v3');
  if (lock?.packages?.['']?.dependencies?.['leeway-mcp'] !== version) p.push('the lock root does not pin leeway-mcp');
  if (lock?.packages?.['node_modules/leeway-mcp']?.version !== version) p.push(`the lock does not hold leeway-mcp ${version}`);
  for (const [k, v] of Object.entries(lock?.packages ?? {})) {
    if (!k || k === 'node_modules/leeway-mcp') continue;
    if (!/^node_modules\/(@[a-z0-9._-]+\/)?[a-z0-9._-]+(\/node_modules\/(@[a-z0-9._-]+\/)?[a-z0-9._-]+)*$/i.test(k)) p.push(`odd package path ${k}`);
    if (!/^https:\/\/registry\.npmjs\.org\//.test(v.resolved ?? '')) p.push(`${k}: not resolved from registry.npmjs.org`);
    if (!/^sha512-/.test(v.integrity ?? '')) p.push(`${k}: no sha512 integrity`);
    if (v.dev) p.push(`${k}: a dev package in the engine lock`);
  }
  return p;
}

function main(argv) {
  const check = argv.includes('--check');
  const i = argv.indexOf('--integrity');
  const engineDir = path.join(root, 'actions', 'policy-check', 'engine');
  const version = actionDefaultVersion();
  const read = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
  const serverPkg = read(path.join(root, 'server', 'package.json'));
  let current = null;
  try { current = { pkg: read(path.join(engineDir, 'package.json')), lock: read(path.join(engineDir, 'package-lock.json')) }; } catch { /* none yet */ }
  const keepIntegrity = current?.lock?.packages?.['node_modules/leeway-mcp']?.version === version ? current.lock.packages['node_modules/leeway-mcp'].integrity ?? null : null;
  const integrity = i >= 0 ? argv[i + 1] : keepIntegrity;
  if (serverPkg.version !== version) {
    // the server moved on: the lock stays (it describes the published default), checked for consistency only
    const p = current ? lockProblems(current, version) : ['engine/ is missing'];
    if (p.length) { console.error(`action-engine-lock: ${p.join('; ')}`); process.exit(1); }
    console.error(`action-engine-lock: server is ${serverPkg.version}, the action pins ${version}: lock kept, consistent`);
    return;
  }
  const want = buildEngineLock({ version, serverPkg, serverLock: read(path.join(root, 'server', 'package-lock.json')), integrity });
  const text = (o) => `${JSON.stringify(o, null, 2)}\n`;
  if (check) {
    const p = current ? lockProblems(current, version) : ['engine/ is missing'];
    if (!current || text(current.pkg) !== text(want.pkg) || text(current.lock) !== text(want.lock)) p.push('engine/ differs from server/package-lock.json: run node scripts/action-engine-lock.mjs');
    if (p.length) { console.error(`action-engine-lock: ${p.join('; ')}`); process.exit(1); }
    console.error(`action-engine-lock: engine/ pins leeway-mcp ${version} and ${Object.keys(want.lock.packages).length - 2} dependencies${want.lock.packages['node_modules/leeway-mcp'].integrity ? '' : ' (leeway-mcp tarball integrity not recorded yet)'}`);
    return;
  }
  fs.mkdirSync(engineDir, { recursive: true });
  fs.writeFileSync(path.join(engineDir, 'package.json'), text(want.pkg));
  fs.writeFileSync(path.join(engineDir, 'package-lock.json'), text(want.lock));
  console.error(`action-engine-lock: wrote engine/ for leeway-mcp ${version} (${Object.keys(want.lock.packages).length - 2} dependencies)`);
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try { main(process.argv.slice(2)); } catch (e) { console.error(`action-engine-lock: ${e.message}`); process.exit(1); }
}
