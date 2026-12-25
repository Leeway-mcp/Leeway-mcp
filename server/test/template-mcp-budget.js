// The mcp-budget template (configuration only): `leeway-mcp new mcp-budget demo` from this checkout into a scratch
// folder (CLI, with a network guard and HOME in scratch), then:
//   - the files land under their client names (.mcp.json, .cursor/mcp.json, .vscode/mcp.json), and match the manifest
//   - each config is valid JSON in its client's shape, and all three start the same server entry
//   - that entry is the README one-click entry (npx -y leeway-mcp) with the payments profile instead of readonly;
//     VS Code's form is { type: "stdio", ...entry }, like the install links
//   - testnet only, approvals on, limits tighter than Leeway's defaults, no auto-approve, no secret
//   - the project's own `npm run check` (node check.mjs) passes, and refuses each broken variant
// No network, no npm install (the template has no code that needs one).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as N from '../src/new.js';
import { catalogue } from '../src/profiles.js';

const SERVER = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const ROOT = path.join(SERVER, '..');
let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (!cond) failed++; return Boolean(cond); };
// LEEWAY_TEMPLATE_PACKAGE=<folder of an installed leeway-mcp tarball> (the nightly template run): `new` runs from that
// package instead of this checkout's server/
const PKG = process.env.LEEWAY_TEMPLATE_PACKAGE ? fs.realpathSync(process.env.LEEWAY_TEMPLATE_PACKAGE) : SERVER;
if (PKG !== SERVER) {
  const pv = JSON.parse(fs.readFileSync(path.join(PKG, 'package.json'), 'utf8'));
  if (!check(`running from the packed package ${PKG} (leeway-mcp ${pv.version}, no test/ folder)`, pv.name === 'leeway-mcp' && pv.version === JSON.parse(fs.readFileSync(path.join(SERVER, 'package.json'), 'utf8')).version && !fs.existsSync(path.join(PKG, 'test')))) process.exit(1);
}

// realpathSync.native: the canonical long path. GitHub's Windows runners set TEMP to an 8.3 short name (C:\Users\RUNNER~1\...),
// which the JavaScript realpathSync keeps; `leeway-mcp new` resolves with realpathSync.native, so a short scratch path
// made the write guard read every write of `new` as outside demo/ (the nightly Windows failure since 2026-12-14).
const scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-tpl-budget-')));
const home = path.join(scratch, 'home'), tmp = path.join(scratch, 'tmp'), work = path.join(scratch, 'work');
for (const d of [path.join(home, 'AppData', 'Local'), path.join(home, 'AppData', 'Roaming'), tmp, work]) fs.mkdirSync(d, { recursive: true });
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.toUpperCase().startsWith('LEEWAY_') && k !== 'NODE_OPTIONS'));
Object.assign(env, { HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'), TEMP: tmp, TMP: tmp, TMPDIR: tmp });
const guard = path.join(scratch, 'guard.cjs');
fs.writeFileSync(guard, `const net = require('net'), tls = require('tls'), dns = require('dns'), http = require('http'), https = require('https'), mod = require('module');
const deny = (w) => { require('fs').writeSync(2, 'GUARD: ' + w + '\\n'); process.exit(99); };
for (const [o, ks] of [[net, ['connect', 'createConnection']], [net.Socket.prototype, ['connect']], [tls, ['connect']], [dns, ['lookup', 'resolve']], [http, ['request', 'get']], [https, ['request', 'get']]]) for (const k of ks) o[k] = () => deny('network ' + k);
globalThis.fetch = () => deny('network fetch');
mod.syncBuiltinESMExports();
`);

/* ---------- 1. new ---------- */
const made = spawnSync(process.execPath, ['--require', guard, path.join(PKG, 'src', 'index.js'), 'new', 'mcp-budget', 'demo'], { cwd: work, env, encoding: 'utf8', timeout: 60_000 });
check('`leeway-mcp new mcp-budget demo`: exit 0, no socket', made.status === 0 && !/GUARD/.test(made.stderr), `${made.status} ${made.stderr}`);
check('...prints the next three commands', /Next:\n {2}cd demo\n {2}npm install\n {2}npm run check\n/.test(made.stdout.replace(/\r/g, '')), made.stdout);
const demo = path.join(work, 'demo');
const tree = (d, rel = '') => fs.readdirSync(path.join(d, rel)).sort().flatMap((n) => { const r = rel ? `${rel}/${n}` : n; return fs.statSync(path.join(d, r)).isDirectory() ? [`${r}/`, ...tree(d, r)] : [r]; });
const got = fs.existsSync(demo) ? tree(demo) : [];
check('the client configs land under their real names (.mcp.json, .cursor/mcp.json, .vscode/mcp.json) and nothing keeps a shipped name', JSON.stringify(got) === JSON.stringify(['.cursor/', '.cursor/mcp.json', '.gitignore', '.mcp.json', '.vscode/', '.vscode/mcp.json', 'README.md', 'budget.json', 'check.mjs', 'package.json']), got.join(' '));
const manifest = JSON.parse(fs.readFileSync(path.join(SERVER, 'templates', N.MANIFEST_FILE), 'utf8'))['mcp-budget'];
let shippedOk = true;
try { N.readTemplate(path.join(N.TEMPLATES_DIR, 'mcp-budget'), manifest); } catch (e) { shippedOk = e.message; }
check('the shipped template is exactly its manifest entry (SHA-256 per file)', shippedOk === true, shippedOk);
const version = N.runningVersion();
const pkg = JSON.parse(fs.readFileSync(path.join(demo, 'package.json'), 'utf8'));
check(`package.json pins leeway-mcp ${version} exactly and has no other dependency`, JSON.stringify(pkg.dependencies) === JSON.stringify({ 'leeway-mcp': version }) && !pkg.devDependencies);
check('nothing written under the scratch HOME (.leeway-mcp)', !fs.existsSync(path.join(home, '.leeway-mcp')));

/* ---------- 2. the configs ---------- */
const read = (rel) => { try { return JSON.parse(fs.readFileSync(path.join(demo, ...rel.split('/')), 'utf8')); } catch (e) { return { error: e.message }; } };
const claude = read('.mcp.json'), cursor = read('.cursor/mcp.json'), vscode = read('.vscode/mcp.json');
check('Claude Code .mcp.json: { mcpServers: { leeway } }', JSON.stringify(Object.keys(claude)) === '["mcpServers"]' && JSON.stringify(Object.keys(claude.mcpServers ?? {})) === '["leeway"]', JSON.stringify(claude));
check('Cursor .cursor/mcp.json: { mcpServers: { leeway } }', JSON.stringify(Object.keys(cursor)) === '["mcpServers"]' && JSON.stringify(Object.keys(cursor.mcpServers ?? {})) === '["leeway"]', JSON.stringify(cursor));
check('VS Code .vscode/mcp.json: { servers: { leeway: { type: "stdio", ... } } }', JSON.stringify(Object.keys(vscode)) === '["servers"]' && vscode.servers?.leeway?.type === 'stdio', JSON.stringify(vscode));
const entry = claude.mcpServers?.leeway;
check('Cursor starts exactly the Claude Code entry', JSON.stringify(cursor.mcpServers?.leeway) === JSON.stringify(entry));
check('VS Code starts { type: "stdio", ...the same entry } (the install-link form)', JSON.stringify(vscode.servers?.leeway) === JSON.stringify({ type: 'stdio', ...entry }));
const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
const block = readme.match(/<!-- one-click config:[^>]*-->\r?\n```json\r?\n([\s\S]*?)\r?\n```/)?.[1];
const oneClick = block ? JSON.parse(block).mcpServers?.leeway : null;
check('the entry runs what the README one-click config and the install links run (command, args, the same env keys plus three more limits)', Boolean(oneClick) && entry?.command === oneClick.command && JSON.stringify(entry.args) === JSON.stringify(oneClick.args) && JSON.stringify(Object.keys(entry)) === JSON.stringify(Object.keys(oneClick)) && Object.keys(oneClick.env).every((k) => k in entry.env), JSON.stringify(oneClick));
const e = entry?.env ?? {};
check('payments profile instead of readonly; approvals on', e.LEEWAY_PROFILE === 'payments' && e.LEEWAY_REQUIRE_APPROVAL === 'true');
const TESTNETS = ['base-sepolia', 'sepolia', 'polygon-amoy', 'elysium-testnet'];
check('signing on Base Sepolia only (testnet)', e.LEEWAY_EXECUTION === 'on' && e.LEEWAY_EXECUTION_CHAINS === 'base-sepolia' && TESTNETS.includes(e.LEEWAY_EXECUTION_CHAINS));
check('limits tighter than Leeway\'s defaults ($50/day, $25/tx, $500 hard cap, $1 micro) and nothing passes without you or a session', Number(e.LEEWAY_DAILY_LIMIT_USD) <= 50 && Number(e.LEEWAY_PER_TX_LIMIT_USD) <= 25 && Number(e.LEEWAY_HARD_CAP_USD) <= 500 && Number(e.LEEWAY_MICRO_ALLOWANCE_USD) === 0 && Number(e.LEEWAY_PER_TX_LIMIT_USD) <= Number(e.LEEWAY_HARD_CAP_USD));
const tools = catalogue(e).profiles.payments;
check('the payments profile pays x402 and cannot send, swap, approve or revoke', tools.includes('x402_pay') && tools.includes('my_budget') && !['send_transaction', 'execute_swap', 'revoke_allowance'].some((t) => tools.includes(t)), tools.join(' '));
const allText = ['.mcp.json', '.cursor/mcp.json', '.vscode/mcp.json'].map((r) => fs.readFileSync(path.join(demo, ...r.split('/')), 'utf8')).join('\n');
check('no auto-approve, always-allow or trust setting in any config', !/auto.?approve|always.?allow|"trust"|permissions/i.test(allText));
check('no key, token, secret, webhook or passphrase setting in any config', !/KEY|TOKEN|SECRET|WEBHOOK|PASSPHRASE|PASSWORD|SMTP/.test(allText));

/* ---------- 3. npm run check, and its refusals ---------- */
const run = spawnSync(process.execPath, ['--require', guard, 'check.mjs'], { cwd: demo, env, encoding: 'utf8', timeout: 30_000 });
check('the project\'s `npm run check` passes (no socket) and prints the owner\'s session start command', run.status === 0 && /npx leeway-mcp session start --merchant api\.example\.com --budget 1 --per-payment 0\.1 --max-payments 10 --hours 8/.test(run.stdout) && /owner-key init/.test(run.stdout), `${run.status} ${run.stdout}${run.stderr}`);
const { checkProject } = await import(pathToFileURL(path.join(demo, 'check.mjs')).href);
check('checkProject() on the shipped folder (underscore names) finds nothing', checkProject(path.join(N.TEMPLATES_DIR, 'mcp-budget')).problems.length === 0, checkProject(path.join(N.TEMPLATES_DIR, 'mcp-budget')).problems.join(' | '));
const variant = (name, edit, want) => {
  const d = path.join(scratch, `v-${name}`);
  fs.cpSync(demo, d, { recursive: true });
  edit(d);
  const p = checkProject(d).problems;
  check(`check refuses: ${name}`, p.some((x) => want.test(x)), p.join(' | ') || 'no problem found');
};
const edit = (rel, fn) => (d) => { const f = path.join(d, ...rel.split('/')); fs.writeFileSync(f, JSON.stringify(fn(JSON.parse(fs.readFileSync(f, 'utf8'))), null, 2)); };
variant('a mainnet chain', edit('.mcp.json', (c) => { c.mcpServers.leeway.env.LEEWAY_EXECUTION_CHAINS = 'base'; return c; }), /testnets only/);
variant('a testnet plus a mainnet', edit('.vscode/mcp.json', (c) => { c.servers.leeway.env.LEEWAY_EXECUTION_CHAINS = 'base-sepolia,ethereum'; return c; }), /testnets only|differs/);
variant('an auto-approve list', edit('.cursor/mcp.json', (c) => { c.mcpServers.leeway.autoApprove = ['x402_pay']; return c; }), /auto-approval/);
variant('a key in a config', edit('.mcp.json', (c) => { c.mcpServers.leeway.env.LEEWAY_AGENT_KEY_FILE = '/tmp/k'; return c; }), /no secret/);
variant('approvals off', edit('.mcp.json', (c) => { c.mcpServers.leeway.env.LEEWAY_REQUIRE_APPROVAL = 'false'; return c; }), /REQUIRE_APPROVAL/);
variant('two clients that disagree', edit('.cursor/mcp.json', (c) => { c.mcpServers.leeway.env.LEEWAY_DAILY_LIMIT_USD = '50'; return c; }), /differs/);
variant('a second server', edit('.mcp.json', (c) => { c.mcpServers.other = { command: 'npx', args: ['-y', 'other'] }; return c; }), /exactly one server/);
variant('a session above the daily limit', edit('budget.json', (b) => ({ ...b, budget_usd: '6' })), /at most LEEWAY_DAILY_LIMIT_USD/);
variant('a wildcard merchant', edit('budget.json', (b) => ({ ...b, merchants: ['*.example.com'] })), /exact host names/);
variant('a merchant with a scheme', edit('budget.json', (b) => ({ ...b, merchants: ['https://api.example.com'] })), /exact host names/);
variant('a missing VS Code config', (d) => fs.rmSync(path.join(d, '.vscode'), { recursive: true }), /VS Code/);
// settings that would let whoever edits a config approve its own spends: refused with what they mean, not as "a secret"
const envEdit = (k, v) => (d) => { for (const [rel, key] of [['.mcp.json', 'mcpServers'], ['.cursor/mcp.json', 'mcpServers'], ['.vscode/mcp.json', 'servers']]) edit(rel, (c) => { c[key].leeway.env[k] = v; return c; })(d); };
let refusedN = 0;
const refusedAs = (name, k, v, want) => {
  const d = path.join(scratch, `o-${++refusedN}`);
  fs.cpSync(demo, d, { recursive: true });
  envEdit(k, v)(d);
  const p = checkProject(d).problems;
  check(`check refuses: ${name}`, p.some((x) => want.test(x)) && !p.some((x) => /no secret/.test(x)), p.join(' | ') || 'no problem found');
};
refusedAs('the owner-key opt-out (what it means, not "a secret")', 'LEEWAY_UNKEYED_OWNER', 'agent-can-approve', /LEEWAY_UNKEYED_OWNER is never set here: it lets anything running as your OS user, including the agent, approve/);
refusedAs('an owner key file in a config', 'LEEWAY_OWNER_KEY_FILE', '/tmp/my-key.json', /LEEWAY_OWNER_KEY_FILE is never set here/);
refusedAs('a $40,000 micro-allowance', 'LEEWAY_MICRO_ALLOWANCE_USD', '40000', /LEEWAY_MICRO_ALLOWANCE_USD is at most 1 /);
refusedAs('a $50,000 per-payment limit', 'LEEWAY_PER_TX_LIMIT_USD', '50000', /LEEWAY_PER_TX_LIMIT_USD is at most 25 /);
refusedAs('a daily limit above $50', 'LEEWAY_DAILY_LIMIT_USD', '51', /LEEWAY_DAILY_LIMIT_USD is at most 50 /);
refusedAs('a hard cap above $500', 'LEEWAY_HARD_CAP_USD', '10000', /LEEWAY_HARD_CAP_USD is at most 500 /);
{
  const d = path.join(scratch, 'o-micro');
  fs.cpSync(demo, d, { recursive: true });
  envEdit('LEEWAY_PER_TX_LIMIT_USD', '0.5')(d);
  envEdit('LEEWAY_MICRO_ALLOWANCE_USD', '0.8')(d);
  check('check refuses: a micro-allowance above the per-payment limit', checkProject(d).problems.some((x) => /LEEWAY_MICRO_ALLOWANCE_USD is at most LEEWAY_PER_TX_LIMIT_USD/.test(x)), checkProject(d).problems.join(' | '));
}
{
  const d = path.join(scratch, 'o-pinned');
  fs.cpSync(demo, d, { recursive: true });
  envEdit('LEEWAY_OWNER_PUBKEY', 'MCowBQYDK2VwAyEAnDJkrU+wSKAemAiGS6aRdz4IwFM1xj25S5IqofF+2dI=')(d);
  check('check accepts a pinned LEEWAY_OWNER_PUBKEY (public) in all three configs', checkProject(d).problems.length === 0, checkProject(d).problems.join(' | '));
}
const readmeTpl = fs.readFileSync(path.join(demo, 'README.md'), 'utf8');
check('README says the agent can edit project-scope configs, so the pin protects only while it cannot, and recommends user scope', /a coding agent that can write files there can edit them/.test(readmeTpl) && /protects you only while the agent cannot edit these files/.test(readmeTpl) && /user-scope config/.test(readmeTpl));
{
  const d = path.join(scratch, 'v-windows');
  fs.cpSync(demo, d, { recursive: true });
  edit('.mcp.json', (c) => { c.mcpServers.leeway.command = 'cmd'; c.mcpServers.leeway.args = ['/c', 'npx', '-y', 'leeway-mcp']; return c; })(d);
  check('check accepts the native-Windows form of Claude Code\'s entry (cmd /c npx -y leeway-mcp)', checkProject(d).problems.length === 0, checkProject(d).problems.join(' | '));
  edit('.mcp.json', (c) => { c.mcpServers.leeway.args = ['/c', 'npx', '-y', 'other-server']; return c; })(d);
  check('...but not cmd /c with another server', checkProject(d).problems.length > 0);
}

check('nothing written under the scratch HOME at the end either', !fs.existsSync(path.join(home, '.leeway-mcp')));
try { fs.rmSync(scratch, { recursive: true, force: true }); } catch { /* Windows */ }
console.log(failed ? `\n${failed} check(s) FAILED` : '\nall mcp-budget template checks passed');
process.exit(failed ? 1 : 0);
