#!/usr/bin/env node
// Builds the Claude Desktop one-click bundle: server/dist/leeway-<version>.mcpb
// (MCP Bundle, formerly DXT; spec: https://github.com/modelcontextprotocol/mcpb/blob/main/MANIFEST.md).
//
//   1. stages server/dist/mcpb/ = mcpb/manifest.json + mcpb/icon.png + LICENSE
//                                 + server/{src,package.json,package-lock.json,README.md}
//   2. installs the production dependency tree into the stage (npm ci --omit=dev)
//   3. boots the staged server over stdio and writes its real tool list into the manifest
//   4. `mcpb validate` the staged manifest, then `mcpb pack` it, then `mcpb info` the result
//
// Uses the official CLI, pinned: npx @anthropic-ai/mcpb@2.1.2. Needs network for npm ci and npx.
// Usage: node server/scripts/build-mcpb.mjs   or   npm run build:mcpb   (exit 1 on any failure)
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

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

/* ---------- 3. real tool list from the staged server ---------- */
const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
const client = new Client({ name: 'build-mcpb', version });
await client.connect(new StdioClientTransport({
  command: process.execPath,
  args: [path.join(stage, 'server', 'src', 'index.js')],
  env: { ...process.env, LEEWAY_EXECUTION: 'false', LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '' },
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
const out = path.join(dist, `leeway-${version}.mcpb`);
fs.rmSync(out, { force: true });
console.log(`· npx ${MCPB_CLI} validate`);
run('npx', ['-y', MCPB_CLI, 'validate', path.join(stage, 'manifest.json')], server);
console.log(`· npx ${MCPB_CLI} pack`);
run('npx', ['-y', MCPB_CLI, 'pack', stage, out], server);
if (!fs.existsSync(out)) fail(`mcpb pack did not produce ${out}`);
run('npx', ['-y', MCPB_CLI, 'info', out], server);
console.log(`✓ ${path.relative(root, out)} (${(fs.statSync(out).size / 1024 / 1024).toFixed(1)} MB)`);
