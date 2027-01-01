#!/usr/bin/env node
// Builds the Claude Desktop one-click bundle: server/dist/leeway-mcp-<version>.mcpb and the same file as
// server/dist/leeway-mcp.mcpb (the stable release-asset name the site links to, see mcpb-config.mjs)
// (MCP Bundle, formerly DXT; spec: https://github.com/modelcontextprotocol/mcpb/blob/main/MANIFEST.md).
//
//   1. stages server/dist/mcpb/ = mcpb/manifest.json + mcpb/icon.png + LICENSE
//                                 + server/{src,package.json,package-lock.json,README.md}
//   2. installs the production dependency tree into the stage (npm ci --omit=dev)
//   3. boots the staged server over stdio and writes its real tool list into the manifest
//   4. `mcpb validate` the staged manifest, then `mcpb pack` it, then `mcpb info` the result
//   5. install test: `mcpb unpack` the packed file into a fresh directory, fill in the manifest's mcp_config the way
//      Claude Desktop does (${__dirname}, user_config defaults) and run that command with a scratch HOME and no
//      LEEWAY_* from this shell: the defaults must list exactly the readonly profile, the full profile must list
//      every tool with signing still off, and an invalid profile must refuse to start
//
// Uses the official CLI, pinned: npx @anthropic-ai/mcpb@2.1.2. Needs network for npm ci and npx.
// Usage: node server/scripts/build-mcpb.mjs   or   npm run build:mcpb   (exit 1 on any failure)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { MCPB_ASSET, mcpbVersionedAsset, resolveMcpConfig } from './mcpb-config.mjs';
import { catalogue } from '../src/profiles.js';

const MCPB_CLI = '@anthropic-ai/mcpb@2.1.2';
const server = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = path.resolve(server, '..');
const dist = path.join(server, 'dist');
const stage = path.join(dist, 'mcpb');
const fail = (m) => { console.error('✕', m); process.exit(1); };
const win = process.platform === 'win32';
// npm/npx are .cmd shims on Windows and need a shell there; quote arguments so paths with spaces survive.
const q = (a) => (win && /[\s&()^|<>]/.test(a) ? `"${a}"` : a);
const run = (cmd, args, cwd) => execFileSync(cmd, win ? args.map(q) : args, { cwd, stdio: 'inherit', shell: win });

const pkg = JSON.parse(fs.readFileSync(path.join(server, 'package.json'), 'utf8'));
const manifest = JSON.parse(fs.readFileSync(path.join(server, 'mcpb', 'manifest.json'), 'utf8'));
const version = pkg.version;
if (manifest.version !== version) fail(`server/mcpb/manifest.json version ${manifest.version} does not match server/package.json ${version}`);
const indexSrc = fs.readFileSync(path.join(server, 'src', 'index.js'), 'utf8');
if (!indexSrc.includes(`const VERSION = '${version}';`)) fail(`VERSION in server/src/index.js does not match ${version}`);

/* ---------- 1. stage ---------- */
fs.rmSync(stage, { recursive: true, force: true });
fs.mkdirSync(path.join(stage, 'server'), { recursive: true });
fs.cpSync(path.join(server, 'src'), path.join(stage, 'server', 'src'), { recursive: true });
for (const f of ['package.json', 'package-lock.json', 'README.md']) fs.copyFileSync(path.join(server, f), path.join(stage, 'server', f));
fs.copyFileSync(path.join(server, 'mcpb', 'icon.png'), path.join(stage, 'icon.png'));
fs.copyFileSync(path.join(root, 'LICENSE'), path.join(stage, 'LICENSE'));

/* ---------- 2. production dependencies ---------- */
console.log('· npm ci --omit=dev (staged server)');
run('npm', ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], path.join(stage, 'server'));

// Every server this script starts runs with a scratch HOME (state, ledger, config.env) and no LEEWAY_* from this shell.
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-mcpb-'));
process.on('exit', () => fs.rmSync(scratch, { recursive: true, force: true }));
const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^LEEWAY_/i.test(k)));
Object.assign(baseEnv, { HOME: scratch, USERPROFILE: scratch, APPDATA: path.join(scratch, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(scratch, 'AppData', 'Local') });

/* ---------- 3. real tool list from the staged server ---------- */
const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
const client = new Client({ name: 'build-mcpb', version });
await client.connect(new StdioClientTransport({
  command: process.execPath,
  args: [path.join(stage, 'server', 'src', 'index.js')],
  env: { ...baseEnv, LEEWAY_CONFIG: 'none', LEEWAY_PROFILE: 'full', LEEWAY_EXECUTION: 'false' }, // every tool
  cwd: scratch,
  stderr: 'ignore',
}));
const { tools } = await client.listTools();
await client.close();
if (!tools.length) fail('the staged server listed no tools');
const firstSentence = (s = '') => { const t = s.replace(/\s+/g, ' ').trim(); const m = t.match(/^.+?[.!?](?=\s|$)/); return (m ? m[0] : t).slice(0, 240); };
manifest.tools = tools.map((t) => ({ name: t.name, description: firstSentence(t.description) }));
delete manifest.$schema; // editor hint only; keep the packed manifest to spec fields
fs.writeFileSync(path.join(stage, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
console.log(`· manifest: ${manifest.tools.length} tools from the staged server`);

/* ---------- 4. validate, pack, inspect ---------- */
const out = path.join(dist, mcpbVersionedAsset(version));
const stable = path.join(dist, MCPB_ASSET);
for (const f of [out, stable, path.join(dist, `leeway-${version}.mcpb`)]) fs.rmSync(f, { force: true });
console.log(`· npx ${MCPB_CLI} validate`);
run('npx', ['-y', MCPB_CLI, 'validate', path.join(stage, 'manifest.json')], server);
console.log(`· npx ${MCPB_CLI} pack`);
run('npx', ['-y', MCPB_CLI, 'pack', stage, out], server);
if (!fs.existsSync(out)) fail(`mcpb pack did not produce ${out}`);
run('npx', ['-y', MCPB_CLI, 'info', out], server);

/* ---------- 5. install test from the packed file ---------- */
const installed = path.join(dist, 'mcpb-installed');
fs.rmSync(installed, { recursive: true, force: true });
console.log(`· npx ${MCPB_CLI} unpack (install test)`);
run('npx', ['-y', MCPB_CLI, 'unpack', out, installed], server);
const packed = JSON.parse(fs.readFileSync(path.join(installed, 'manifest.json'), 'utf8'));
if (packed.version !== version) fail(`unpacked manifest version ${packed.version} is not ${version}`);
const boot = async (userValues) => {
  const cfg = resolveMcpConfig(packed, installed, userValues);
  const c = new Client({ name: 'mcpb-install-test', version });
  await c.connect(new StdioClientTransport({ command: cfg.command === 'node' ? process.execPath : cfg.command, args: cfg.args, env: { ...baseEnv, ...cfg.env }, cwd: scratch, stderr: 'ignore' }));
  try {
    return { cfg, names: (await c.listTools()).tools.map((t) => t.name).sort() };
  } finally { await c.close(); }
};
// `doctor` of the installed server, with the same command and settings Claude Desktop would use
const doctor = (userValues) => {
  const cfg = resolveMcpConfig(packed, installed, userValues);
  const r = spawnSync(process.execPath, [...cfg.args, 'doctor'], { env: { ...baseEnv, ...cfg.env }, cwd: scratch, encoding: 'utf8', timeout: 120000 });
  return `${r.stdout || ''}${r.stderr || ''}`;
};
const same = (a, b) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
const def = await boot({});
if (def.cfg.env.LEEWAY_PROFILE !== 'readonly' || def.cfg.env.LEEWAY_EXECUTION !== 'false') fail(`bundle defaults are not readonly with signing off: ${JSON.stringify(def.cfg.env)}`);
const want = catalogue(def.cfg.env).profiles.readonly;
if (!same(def.names, want)) fail(`installed bundle (defaults) lists ${def.names.length} tools, expected the ${want.length} of the readonly profile`);
console.log(`· installed with defaults: ${def.names.length} tools, exactly the readonly profile, signing off`);
const full = await boot({ tool_profile: 'full' });
const wantFull = catalogue(full.cfg.env).profiles.full;
if (!same(full.names, wantFull)) fail(`installed bundle (tool_profile=full) lists ${full.names.length} tools, expected ${wantFull.length}`);
const doc = doctor({ tool_profile: 'full' });
// signing off, as a ✓ row, or since 1.10 (doctor F1) a ! row when the profile lists signing tools that every call refuses;
// any other execution row (on, a chain list, off only by the owner state) fails
if (!/^\s*(?:✓ execution\s+off \(LEEWAY_EXECUTION=off\): no tool can sign|! execution\s+off \(LEEWAY_EXECUTION=off\), but the tool profile lists \S)/m.test(doc)) fail(`doctor of the installed bundle does not report signing off with Allow signing unticked:\n${doc.slice(0, 1500)}`);
console.log(`· installed with tool_profile=full: ${full.names.length} tools, doctor reports signing off`);
let refused = false;
try { await boot({ tool_profile: 'everything' }); } catch { refused = true; }
if (!refused) fail('an invalid tool profile did not stop the installed server');
console.log('· installed with an invalid tool profile: refuses to start');

fs.copyFileSync(out, stable);
console.log(`✓ ${path.relative(root, out)} (${(fs.statSync(out).size / 1024 / 1024).toFixed(1)} MB) and ${path.relative(root, stable)}`);
