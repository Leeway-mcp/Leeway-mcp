#!/usr/bin/env node
// The nightly template run (.github/workflows/templates.yml), also usable locally: packs this server (`npm pack`),
// installs the tarball into a scratch folder, then runs each template's test (test/template-<name>.js) with
// LEEWAY_TEMPLATE_TESTS=required, so a missing dependency or Python is a failure and not a skip. x402-agent and
// cloudflare-agent pack and install the package themselves; pydantic-ai and mcp-budget get the installed package
// through LEEWAY_TEMPLATE_PACKAGE. Every template runs offline (its own network guard); only the dependency installs
// reach the npm registry (and the Python ones PyPI, in the workflow). Nothing here reads a secret; the children get
// none of the caller's LEEWAY_* variables except LEEWAY_TEMPLATE_PYTHON (which Python to use), and LEEWAY_CONFIG=none.
// Wall-clock time per template goes to stdout and, when GITHUB_STEP_SUMMARY is set, to the job summary as a table.
// Usage: node scripts/template-runs.mjs [--only x402-agent,mcp-budget]
// Exit code: 0 when every template passed, 1 otherwise.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SERVER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const TEMPLATES = ['x402-agent', 'cloudflare-agent', 'pydantic-ai', 'mcp-budget'];
// the templates whose test takes an installed package (the other two pack and install it themselves)
export const USES_PACKAGE = new Set(['pydantic-ai', 'mcp-budget']);

/** Seconds, one decimal. */
export const secs = (ms) => (Math.round(ms / 100) / 10).toFixed(1);

/** The job summary for `rows` ([{ name, ok, ms }]): a Markdown table, plain text only (names come from TEMPLATES). */
export function summaryMarkdown(rows, { os: osName, node, version, packMs }) {
  const lines = [
    `### Templates from the packed package (leeway-mcp ${version})`,
    '',
    `${osName}, Node ${node}${packMs != null ? `; pack and install ${secs(packMs)} s` : ''}. Offline runs; only dependency installs use the network.`,
    '',
    '| Template | Result | Wall clock |',
    '|---|---|---|',
    ...rows.map((r) => `| \`${r.name}\` | ${r.ok ? 'passed' : '**failed**'} | ${secs(r.ms)} s |`),
    '',
  ];
  return lines.join('\n');
}

function main() {
  const onlyArg = process.argv.indexOf('--only');
  const only = onlyArg > 0 ? String(process.argv[onlyArg + 1] ?? '').split(',').filter(Boolean) : TEMPLATES;
  const unknown = only.filter((n) => !TEMPLATES.includes(n));
  if (unknown.length || !only.length) { console.error(`unknown template: ${unknown.join(', ') || '(none given)'}; known: ${TEMPLATES.join(', ')}`); process.exit(2); }

  const version = JSON.parse(fs.readFileSync(path.join(SERVER, 'package.json'), 'utf8')).version;
  // realpathSync.native: the canonical long path. GitHub's Windows runners set TEMP to an 8.3 short name (C:\Users\RUNNER~1\...),
  // which the JavaScript realpathSync keeps; `leeway-mcp new` resolves with realpathSync.native, so a short scratch path
  // made the write guard read every write of `new` as outside demo/ (the nightly Windows failure since 2026-12-14).
  const scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-template-runs-')));
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.toUpperCase().startsWith('LEEWAY_')));
  // the one LEEWAY_* setting passed on: which Python the pydantic-ai test uses
  if (process.env.LEEWAY_TEMPLATE_PYTHON) env.LEEWAY_TEMPLATE_PYTHON = process.env.LEEWAY_TEMPLATE_PYTHON;
  Object.assign(env, { LEEWAY_TEMPLATE_TESTS: 'required', LEEWAY_CONFIG: 'none' });
  // npm.cmd needs a shell on Windows: one quoted command line (the arguments are ours: flags and scratch paths)
  const npm = (args, cwd) => (process.platform === 'win32'
    ? spawnSync(`npm ${args.map((a) => (/[\s"]/.test(a) ? `"${a}"` : a)).join(' ')}`, { cwd, env, encoding: 'utf8', shell: true, timeout: 900_000, windowsHide: true })
    : spawnSync('npm', args, { cwd, env, encoding: 'utf8', timeout: 900_000 }));

  // 1. pack and install, once, for the tests that take an installed package
  let pkgDir = null, packMs = null;
  if (only.some((n) => USES_PACKAGE.has(n))) {
    const t0 = Date.now();
    const packDir = path.join(scratch, 'pack'), inst = path.join(scratch, 'inst');
    fs.mkdirSync(packDir); fs.mkdirSync(inst);
    const pack = npm(['pack', '--json', '--pack-destination', packDir], SERVER);
    let file = null;
    try { file = JSON.parse(pack.stdout.slice(pack.stdout.indexOf('[')))[0].filename; } catch { /* below */ }
    const tgz = file ? path.join(packDir, path.basename(file)) : null;
    if (pack.status !== 0 || !tgz || !fs.existsSync(tgz)) { console.error(`npm pack failed: ${(pack.stderr || '').slice(-800)}`); process.exit(1); }
    fs.writeFileSync(path.join(inst, 'package.json'), '{ "name": "inst", "private": true }\n');
    const i = npm(['install', '--no-save', '--ignore-scripts', '--no-audit', '--no-fund', tgz], inst);
    pkgDir = path.join(inst, 'node_modules', 'leeway-mcp');
    if (i.status !== 0 || !fs.existsSync(path.join(pkgDir, 'package.json'))) { console.error(`installing the tarball failed: ${(i.stderr || '').slice(-800)}`); process.exit(1); }
    packMs = Date.now() - t0;
    console.log(`packed and installed leeway-mcp ${version} in ${secs(packMs)} s`);
  }

  // 2. each template, one at a time, with its output on this terminal
  const rows = [];
  for (const name of only) {
    console.log(`\n=== template ${name} ===`);
    const t0 = Date.now();
    const r = spawnSync(process.execPath, [path.join('test', `template-${name}.js`)], {
      cwd: SERVER, stdio: 'inherit', timeout: 1_800_000,
      env: USES_PACKAGE.has(name) ? { ...env, LEEWAY_TEMPLATE_PACKAGE: pkgDir } : env,
    });
    rows.push({ name, ok: r.status === 0, ms: Date.now() - t0 });
  }
  try { fs.rmSync(scratch, { recursive: true, force: true }); } catch { /* Windows: a file still open */ }

  const md = summaryMarkdown(rows, { os: `${os.type()} ${os.arch()}`, node: process.versions.node, version, packMs });
  console.log(`\n${md}`);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${md}\n`);
  process.exit(rows.every((r) => r.ok) ? 0 : 1);
}

if (path.resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) main();
