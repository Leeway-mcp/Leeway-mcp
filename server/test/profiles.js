// Tool profiles, the config file and the `init` wizard. Offline: no RPC, no Telegram, no npm.
process.env.LEEWAY_X402_ALLOW_LOOPBACK = 'on'; // the mock x402 / MPP merchants are on 127.0.0.1 (since 1.4.0 merchants are public https only without it); child processes inherit it
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-profiles-'));
// isolate from the developer's own ~/.leeway-mcp and environment
const BASE = {
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'),
  LEEWAY_AGENT_KEY_FILE: path.join(dir, 'none.json'), LEEWAY_AGENT_KEY: '', LEEWAY_OWNER_PUBKEY: '', LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '',
  LEEWAY_APPROVAL_WEBHOOK: '', LEEWAY_EXECUTION: 'off', LEEWAY_CONFIG: 'none', LEEWAY_PROFILE: '', LEEWAY_TOOLS: '',
};
Object.assign(process.env, BASE);

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const node = (args, env = {}, input = '') => spawnSync(process.execPath, ['src/index.js', ...args], { env: { ...process.env, ...BASE, ...env }, encoding: 'utf8', input, timeout: 30000 });

const { resolveTools, PROFILES, ALL_TOOLS, READ_TOOLS, EQUITY_TOOLS, SESSION_WRITE_TOOLS, KNOWN_TOOLS, ONCHAIN_LIMIT_TOOLS, catalogue } = await import('../src/profiles.js');
const { createServer } = await import('../src/tools.js');
const listed = async (tools) => {
  const server = createServer(tools ? { tools } : undefined);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'profiles-test', version: '0.0.1' });
  await Promise.all([server.connect(a), client.connect(b)]);
  const names = (await client.listTools()).tools.map((t) => t.name);
  await client.close(); await server.close();
  return names;
};
const same = (a, b) => a.length === b.length && [...a].sort().join() === [...b].sort().join();
const SIGNERS = ['send_transaction', 'execute_swap', 'x402_pay', 'revoke_allowance'];

/* ---------- profile filtering ---------- */
console.log('— profiles');
const full = await listed();
check('default (no LEEWAY_PROFILE) is full: all 36 tools, unchanged for existing installs', full.length === 36 && same(full, ALL_TOOLS), `${full.length} tools`);
check('the profile catalogue names every registered tool exactly once (no drift)', new Set(ALL_TOOLS).size === ALL_TOOLS.length && same(ALL_TOOLS, full));
// every tool tools.js registers must be in the catalogue: a tool missing from ALL_TOOLS is silently hidden in
// every profile (B-L7: list_sessions was registered but never visible)
const registered = [...fs.readFileSync('src/tools.js', 'utf8').matchAll(/server\.registerTool\('([a-z0-9_]+)'/g)].map((m) => m[1]);
check('every tool registered in tools.js is in the profile catalogue', same(registered, KNOWN_TOOLS), registered.filter((t) => !KNOWN_TOOLS.includes(t)).concat(KNOWN_TOOLS.filter((t) => !registered.includes(t))).join(', ') || `${registered.length} tools`);
// 0.8 on-chain limits: with the flag on, every registered tool is in a profile; the two extra tools exist only then
// LEEWAY_PAID_MCP=preview adds x402_mcp_pay and LEEWAY_MANDATES=preview adds list_mandates the same way (flag-gated);
// LEEWAY_X402_CLIENT=preview adds x402_authorize; and LEEWAY_AGENT_SELF_STOP=1 adds stop_spending; with every flag on, the
// catalogue is every registered tool
const OLENV = { LEEWAY_ONCHAIN_LIMITS: 'spend-permissions', LEEWAY_PAID_MCP: 'preview', LEEWAY_X402_CLIENT: 'preview', LEEWAY_MANDATES: 'preview', LEEWAY_AGENT_SELF_STOP: '1' };
const olCat = catalogue(OLENV);
check('flag on: the catalogue is every registered tool (on-chain limit tools included)', same(olCat.all, registered) && same(olCat.profiles.full, registered), `${olCat.all.length} tools`);
check('flag on: every registered tool is in at least one profile', registered.every((t) => Object.values(olCat.profiles).some((p) => p.includes(t))));
check('flag off: no profile holds an on-chain limit tool', ONCHAIN_LIMIT_TOOLS.every((t) => !ALL_TOOLS.includes(t) && Object.values(PROFILES).every((p) => !p.includes(t))));
check('flag on: onchain_limits (read-only) in every profile; the kill switch (signs) in payments and full only', ['readonly', 'payments', 'full'].every((p) => olCat.profiles[p].includes('onchain_limits')) && !olCat.profiles.readonly.includes('revoke_onchain_permission') && ['payments', 'full'].every((p) => olCat.profiles[p].includes('revoke_onchain_permission')));
check('flag on: readonly still exposes no tool that can sign', !resolveTools({ ...OLENV, LEEWAY_PROFILE: 'readonly' }).tools.some((t) => [...SIGNERS, 'revoke_onchain_permission'].includes(t)));
const olOff = resolveTools({ LEEWAY_TOOLS: 'get_price,onchain_limits' });
check('flag off: LEEWAY_TOOLS naming an on-chain limit tool fails closed, naming the flag', olOff.tools.length === 0 && /only with LEEWAY_ONCHAIN_LIMITS/.test(olOff.errors.join()), olOff.errors.join(' | '));
check('flag on: LEEWAY_TOOLS accepts the on-chain limit tools', same(resolveTools({ ...OLENV, LEEWAY_TOOLS: 'onchain_limits,revoke_onchain_permission' }).tools, ONCHAIN_LIMIT_TOOLS));
const ro = resolveTools({ LEEWAY_PROFILE: 'readonly' });
check('readonly = the 22 read-only + 4 equity tools', ro.tools.length === 26 && same(ro.tools, [...READ_TOOLS, ...EQUITY_TOOLS]) && !ro.errors.length, `${ro.tools.length}`);
check('readonly exposes no tool that can sign', !ro.tools.some((t) => SIGNERS.includes(t)));
const pay = resolveTools({ LEEWAY_PROFILE: 'payments' });
check('payments = readonly + x402_pay + wallet_info + approval / grant status + propose_intent', same(pay.tools, [...ro.tools, 'x402_pay', 'wallet_info', 'approval_status', 'list_approvals', 'list_grants', 'propose_intent']), `${pay.tools.length} tools`);
check('payments can pay x402 but cannot send, swap or revoke', pay.tools.includes('x402_pay') && !['send_transaction', 'execute_swap', 'revoke_allowance'].some((t) => pay.tools.includes(t)));
check('full = 36 tools', resolveTools({ LEEWAY_PROFILE: 'full' }).tools.length === 36);
check('propose_intent only where payments are allowed; list_intents and intent_status read-only everywhere', !ro.tools.includes('propose_intent') && pay.tools.includes('propose_intent') && ['readonly', 'payments', 'full'].every((p) => PROFILES[p].includes('list_intents') && PROFILES[p].includes('intent_status')));
// budget sessions: list_sessions is read-only and visible everywhere; a tool that could create or end a session
// may only appear where payments are allowed
check('list_sessions is a read-only tool, visible in readonly, payments and full', READ_TOOLS.includes('list_sessions') && ['readonly', 'payments', 'full'].every((p) => PROFILES[p].includes('list_sessions')));
check('LEEWAY_TOOLS accepts list_sessions', (() => { const r2 = resolveTools({ LEEWAY_TOOLS: 'list_sessions,x402_quote' }); return !r2.errors.length && same(r2.tools, ['list_sessions', 'x402_quote']); })());
const sessionTools = ALL_TOOLS.filter((t) => /session/i.test(t));
check('readonly holds no session tool that is not read-only', ro.tools.filter((t) => /session/i.test(t)).every((t) => READ_TOOLS.includes(t) && !SESSION_WRITE_TOOLS.includes(t)));
check('session-creating / ending tools only in profiles that may pay', SESSION_WRITE_TOOLS.every((t) => !ro.tools.includes(t) && pay.tools.includes(t) && full.includes(t)) && sessionTools.every((t) => READ_TOOLS.includes(t) || SESSION_WRITE_TOOLS.includes(t)), sessionTools.join(', '));
const roSessions = await listed(PROFILES.readonly);
check('MCP tools/list under readonly includes list_sessions', roSessions.includes('list_sessions'));
check('profile names are case- and space-tolerant', same(resolveTools({ LEEWAY_PROFILE: ' ReadOnly ' }).tools, ro.tools));
for (const p of Object.keys(PROFILES)) {
  const names = await listed(PROFILES[p]);
  check(`MCP tools/list under ${p} returns exactly the profile`, same(names, PROFILES[p]), `${names.length} tools`);
}
const roServer = createServer({ tools: PROFILES.readonly });
const [ca, cb] = InMemoryTransport.createLinkedPair();
const c = new Client({ name: 'profiles-test', version: '0.0.1' });
await Promise.all([roServer.connect(ca), c.connect(cb)]);
let hidden;
try { const r = await c.callTool({ name: 'send_transaction', arguments: { to: '0x2222222222222222222222222222222222222222' } }); hidden = r.isError && /not found|unknown/i.test(r.content?.[0]?.text || ''); }
catch (e) { hidden = /not found|unknown/i.test(e.message); }
check('a tool outside the profile cannot be called (send_transaction under readonly)', hidden);
await c.close(); await roServer.close();
const custom = resolveTools({ LEEWAY_TOOLS: 'get_price, scan_token simulate_tx', LEEWAY_PROFILE: 'full' });
check('LEEWAY_TOOLS is an explicit list and replaces the profile', custom.profile === 'custom' && same(custom.tools, ['get_price', 'scan_token', 'simulate_tx']) && !custom.errors.length);
check('an empty LEEWAY_TOOLS (MCP Bundle form) counts as unset', resolveTools({ LEEWAY_TOOLS: '  ', LEEWAY_PROFILE: 'readonly' }).tools.length === 26);

/* ---------- fail closed ---------- */
console.log('— invalid profiles and tool lists fail closed');
const bogus = resolveTools({ LEEWAY_PROFILE: 'admin' });
check('an unknown profile is an error and exposes no tool', bogus.errors.length === 1 && /LEEWAY_PROFILE="admin" is invalid/.test(bogus.errors[0]) && bogus.tools.length === 0);
const typo = resolveTools({ LEEWAY_TOOLS: 'get_price,send_transactions' });
check('an unknown tool name is an error and exposes no tool (no partial list)', /unknown tool name: send_transactions/.test(typo.errors[0]) && typo.tools.length === 0);
check('LEEWAY_TOOLS with only separators is an error', resolveTools({ LEEWAY_TOOLS: ',,' }).errors.length === 1);
check('an invalid profile next to a valid LEEWAY_TOOLS still fails', resolveTools({ LEEWAY_TOOLS: 'get_price', LEEWAY_PROFILE: 'nope' }).errors.length === 1);
let r = node([], { LEEWAY_PROFILE: 'everything' });
check('the server refuses to start with an unknown profile, naming it', r.status === 1 && /refusing to start/.test(r.stderr) && /LEEWAY_PROFILE="everything"/.test(r.stderr), r.stderr.trim().split('\n').at(-1));
r = node(['grants'], { LEEWAY_TOOLS: 'get_price,nope' });
check('CLI commands refuse too (fail closed at startup)', r.status === 1 && /unknown tool name: nope/.test(r.stderr));
r = node(['doctor'], { LEEWAY_PROFILE: 'everything' });
check('doctor still runs and reports the bad profile with exit 1', r.status === 1 && /✗ tool profile\s+LEEWAY_PROFILE="everything"/.test(r.stdout));

/* ---------- config file ---------- */
console.log('— config file');
const C = await import('../src/configfile.js');
const { applyConfigFile, parseConfig, formatConfig, writeConfigFile, configFilePath, DEFAULT_CONFIG_FILE } = C;
const cfg = path.join(dir, 'config.env');
writeConfigFile(cfg, '# comment\nLEEWAY_PROFILE=readonly\nLEEWAY_DAILY_LIMIT_USD=10\nexport LEEWAY_PER_TX_LIMIT_USD="5"\nLEEWAY_ALLOWLIST=uniswap # trailing comment\n\n');
let env = { LEEWAY_DAILY_LIMIT_USD: '5', LEEWAY_PER_TX_LIMIT_USD: '' };
let st = applyConfigFile(env, { file: cfg });
check('the file fills unset variables', env.LEEWAY_PROFILE === 'readonly' && env.LEEWAY_ALLOWLIST === 'uniswap' && st.applied.includes('LEEWAY_PROFILE'));
check('a stricter environment variable wins over the file (untrusted file: min(env, file))', env.LEEWAY_DAILY_LIMIT_USD === '5' && st.overridden.includes('LEEWAY_DAILY_LIMIT_USD'));
check('an empty environment variable counts as unset (the file applies)', env.LEEWAY_PER_TX_LIMIT_USD === '5');
check('a missing file is not an error', (() => { const s = applyConfigFile({}, { file: path.join(dir, 'missing.env') }); return !s.exists && !s.errors.length; })());
check('LEEWAY_CONFIG=none disables the file; default is ~/.leeway-mcp/config.env', configFilePath({ LEEWAY_CONFIG: 'none' }) === null && configFilePath({}) === DEFAULT_CONFIG_FILE && configFilePath({ LEEWAY_CONFIG: cfg }) === cfg);
const evil = path.join(dir, 'evil.env');
fs.writeFileSync(evil, 'LEEWAY_PROFILE=full\nNODE_OPTIONS=--require ./x.js\n');
env = {};
st = applyConfigFile(env, { file: evil });
check('a non-LEEWAY key (NODE_OPTIONS) is an error and nothing is applied', st.errors.some((e) => /NODE_OPTIONS is not allowed/.test(e)) && !('LEEWAY_PROFILE' in env) && !('NODE_OPTIONS' in env));
check('a malformed line is an error', parseConfig('LEEWAY_PROFILE readonly').errors.length === 1);
check('the config file cannot redirect itself (LEEWAY_CONFIG)', C.mergeConfig({}, { LEEWAY_CONFIG: '/tmp/x' }).errors.length === 1);
const loose = path.join(dir, 'loose.env');
fs.writeFileSync(loose, 'LEEWAY_PROFILE=full\n'); try { fs.chmodSync(loose, 0o666); } catch {}
st = applyConfigFile({}, { file: loose, platform: 'linux' });
check('on POSIX a file other users can write is refused', process.platform === 'win32' ? true : st.errors.some((e) => /writable by other users/.test(e)), process.platform === 'win32' ? 'skipped on Windows (ACLs)' : '');
const rt = { LEEWAY_PROFILE: 'payments', LEEWAY_TELEGRAM_BOT_TOKEN: '123456:abc-DEF_ghi', LEEWAY_CONTRACT_ALLOWLIST: 'base:0x1111111111111111111111111111111111111111,0x2222222222222222222222222222222222222222' };
check('formatConfig → parseConfig round-trips', JSON.stringify(parseConfig(formatConfig(rt, ['h'])).values) === JSON.stringify(rt));
if (process.platform !== 'win32') check('writeConfigFile writes mode 600', (fs.statSync(cfg).mode & 0o777) === 0o600, (fs.statSync(cfg).mode & 0o777).toString(8));
// end to end: the server reads the file, the environment overrides it
const e2e = async (env2) => {
  const t = new StdioClientTransport({ command: process.execPath, args: ['src/index.js'], env: { ...process.env, ...BASE, LEEWAY_CONFIG: cfg, ...env2 }, stderr: 'pipe' });
  const cl = new Client({ name: 'profiles-e2e', version: '0.0.1' });
  await cl.connect(t);
  const n = (await cl.listTools()).tools.length;
  await cl.close();
  return n;
};
check('the server loads LEEWAY_PROFILE from the config file (26 tools)', await e2e({}) === 26);
check('LEEWAY_PROFILE in the environment overrides the file (36 tools)', await e2e({ LEEWAY_PROFILE: 'full' }) === 36);
r = node([], { LEEWAY_CONFIG: evil });
check('the server refuses to start with a bad config file', r.status === 1 && /NODE_OPTIONS is not allowed/.test(r.stderr));
r = node(['doctor'], { LEEWAY_CONFIG: cfg, LEEWAY_PROFILE: 'payments' });
check('doctor reports the active profile and the config file with overrides', /✓ tool profile\s+payments \(LEEWAY_PROFILE\) · 32 tools · can sign: x402_pay/.test(r.stdout) && r.stdout.includes(cfg) && /overridden by the environment: LEEWAY_PROFILE/.test(r.stdout), r.stdout.split('\n').filter((l) => /config file|tool profile/.test(l)).join(' | ').trim());

/* ---------- wizard ---------- */
console.log('— init wizard');
const { runWizard, clientSnippets } = await import('../src/init.js');
const TOKEN = '7712345678:AAH-secretTokenValue_0123456789abcdef';
function harness(script, extra = {}) {
  const lines = [], asked = [], files = {};
  let i = 0, secretsAsked = 0;
  const next = (q) => { if (i >= script.length) throw new Error(`script exhausted at: ${q}`); return script[i++]; };
  const io = {
    ask: async (q) => { asked.push(q); return next(q); },
    askSecret: async (q) => { asked.push(q); secretsAsked++; return next(q); },
    out: (s) => lines.push(String(s)),
    file: path.join(dir, `wiz-${Math.random().toString(36).slice(2)}.env`),
    readFile: (f) => files[f] ?? null,
    writeFile: (f, t) => { files[f] = t; },
    sendTelegram: async () => {},
    isolation: () => ({ container: null, separateUser: null }), // no isolation seen: mainnet signing needs the typed words
    ownerKey: { configured: () => false, publicKey: () => null, init: async () => ({ publicKey: 'MCowBQYDK2VwAyEAownerpubkey', file: '/x/owner-key.json' }) },
    ...extra,
  };
  return { io, lines, asked, files, used: () => i, secretsAsked: () => secretsAsked };
}

// a. first-time user: Enter everywhere
let h = harness(['', '', '', '']);
let res = await runWizard(h.io);
let text = h.files[h.io.file] || '';
check('Enter everywhere: readonly profile, signing off, $50/$25/$500', res.written && res.values.LEEWAY_PROFILE === 'readonly' && res.values.LEEWAY_EXECUTION === 'off' && res.values.LEEWAY_DAILY_LIMIT_USD === '50' && res.values.LEEWAY_PER_TX_LIMIT_USD === '25' && res.values.LEEWAY_HARD_CAP_USD === '500', JSON.stringify(res.values));
check('readonly skips Telegram, owner key and strict-call questions (no secret asked)', h.used() === 4 && h.secretsAsked() === 0);
check('the written file parses back to the same settings', JSON.stringify(parseConfig(text).values) === JSON.stringify(res.values));
check('prints client configs for Claude Desktop, Claude Code, Cursor and VS Code', ['Claude Desktop', 'Claude Code', 'Cursor', 'VS Code'].every((k) => h.lines.some((l) => l.trimStart().startsWith(`${k} ·`))) && h.lines.some((l) => /claude mcp add .*--transport stdio leeway -- npx -y leeway-mcp/.test(l)));

// b. full profile with Telegram, owner key, strict calls, allowlist and re-asked invalid answers
let sent = null;
h = harness([
  'full', 'testnet',
  '100', '200', '20', '10', '300',           // daily; per-tx 200 > daily is re-asked; 20; hard cap 10 < per-tx re-asked; 300
  'y', 'not-a-token', TOKEN, 'abc', '4242',  // telegram: bad token re-asked, bad chat id re-asked
  'y',                                        // test message
  'y',                                        // create owner key
  'n',                                        // no budget session (step 6)
  'n', 'n',                                   // strict off? -> keep on
  'base:0xBAD', 'base:0x1111111111111111111111111111111111111111',
], { sendTelegram: async (t, chat) => { sent = { t, chat }; throw new Error(`HTTP 400 from https://api.telegram.org/bot${t}/sendMessage`); } });
res = await runWizard(h.io);
const all = h.lines.join('\n');
text = h.files[h.io.file] || '';
let eff = { ...res.values, ...res.clientEnv };
check('full: profile, testnet chain, limits as entered (file + client env)', eff.LEEWAY_PROFILE === 'full' && eff.LEEWAY_EXECUTION_CHAINS === 'base-sepolia' && eff.LEEWAY_DAILY_LIMIT_USD === '100' && eff.LEEWAY_PER_TX_LIMIT_USD === '20' && eff.LEEWAY_HARD_CAP_USD === '300');
check('a daily budget above the default goes to the client env, tighter limits to the file', res.clientEnv.LEEWAY_DAILY_LIMIT_USD === '100' && res.values.LEEWAY_PER_TX_LIMIT_USD === '20' && res.values.LEEWAY_HARD_CAP_USD === '300');
check('invalid answers are re-asked (per-tx above daily, cap below per-tx, bad token, bad chat id, bad allowlist)', h.lines.some((l) => /must not exceed the daily budget/.test(l)) && h.lines.some((l) => /at least the per-transaction/.test(l)) && h.lines.some((l) => /does not look like a bot token/.test(l)) && h.lines.some((l) => /chat id is a number/.test(l)) && h.lines.some((l) => /invalid entry: base:0xbad/.test(l)));
check('the bot token is read with the hidden prompt', h.secretsAsked() === 2);
check('the test message is sent with the entered token and chat id', sent?.t === TOKEN && sent?.chat === '4242');
check('the bot token is NEVER printed (summary, test-message error, anywhere)', !all.includes(TOKEN) && !h.asked.join('\n').includes(TOKEN) && /test message failed/.test(all) && /LEEWAY_TELEGRAM_BOT_TOKEN=PASTE_YOUR_BOT_TOKEN_HERE/.test(all));
check('the token is never written: Telegram goes to the client env with a placeholder', !text.includes(TOKEN) && !/TELEGRAM/.test(text) && res.clientEnv.LEEWAY_TELEGRAM_BOT_TOKEN === 'PASTE_YOUR_BOT_TOKEN_HERE' && res.clientEnv.LEEWAY_TELEGRAM_CHAT_ID === '4242');
check('owner key: the existing init flow runs and its public key is pinned in the client env, not the file', res.clientEnv.LEEWAY_OWNER_PUBKEY === 'MCowBQYDK2VwAyEAownerpubkey' && !/OWNER/.test(text));
check('strict contract calls stay on (file); the contract allowlist (widening) goes to the client env', res.values.LEEWAY_STRICT_CONTRACT_CALLS === 'on' && res.clientEnv.LEEWAY_CONTRACT_ALLOWLIST === 'base:0x1111111111111111111111111111111111111111');
check('every value the wizard writes is accepted by the server config', resolveTools(res.values).errors.length === 0 && !parseConfig(text).errors.length);
{ const e2 = {}; const m2 = C.mergeConfig(e2, parseConfig(text).values); check('the file the wizard writes applies unchanged as an untrusted file (nothing ignored)', !m2.errors.length && !m2.ignored.length && Object.entries(res.values).every(([k, v2]) => e2[k] === v2)); }

// c. existing file: keep it unless the owner says overwrite
h = harness(['n']);
h.files[h.io.file] = 'LEEWAY_PROFILE=full\n';
res = await runWizard(h.io);
check('an existing config file is not overwritten without a yes', !res.written && h.files[h.io.file] === 'LEEWAY_PROFILE=full\n');

// d. re-run over an existing file (written by an older build with a token and a pin in it)
h = harness(['y', 'payments', 'testnet', '', '', '', 'y', TOKEN, '', 'n', 'n', 'n']);
h.files[h.io.file] = `LEEWAY_PROFILE=payments\nLEEWAY_ALLOWLIST=uniswap\nLEEWAY_TELEGRAM_BOT_TOKEN=${TOKEN}\nLEEWAY_TELEGRAM_CHAT_ID=4242\nLEEWAY_DAILY_LIMIT_USD=40\nLEEWAY_OWNER_PUBKEY=MCowOldPin\n`;
res = await runWizard(h.io);
text = h.files[h.io.file];
check('re-run: unmanaged settings (LEEWAY_ALLOWLIST) are kept, existing values are the defaults', res.values.LEEWAY_ALLOWLIST === 'uniswap' && res.values.LEEWAY_DAILY_LIMIT_USD === '40' && res.clientEnv.LEEWAY_TELEGRAM_CHAT_ID === '4242');
check('re-run: the old token and pin are removed from the file and the token is never printed', !text.includes(TOKEN) && !/OWNER_PUBKEY/.test(text) && !h.lines.join('\n').includes(TOKEN) && !h.asked.join('\n').includes(TOKEN));
check('payments: strict-call question skipped (no tool makes arbitrary calls), no owner key when declined', !('LEEWAY_STRICT_CONTRACT_CALLS' in res.values) && !('LEEWAY_OWNER_PUBKEY' in res.clientEnv));

// e. mainnet needs an explicit confirmation
h = harness(['payments', 'mainnet', 'base,nowhere', 'base', 'n', '', '', '', 'n', 'n', 'n']);
res = await runWizard(h.io);
check('mainnet: unknown chains re-asked; declining the confirmation falls back to testnet', res.values.LEEWAY_EXECUTION_CHAINS === 'base-sepolia' && res.clientEnv.LEEWAY_EXECUTION_CHAINS === 'base-sepolia' && h.lines.some((l) => /unknown chain: nowhere/.test(l)));
h = harness(['full', 'mainnet', 'base', 'not isolated', '', '', '', 'n', 'n', 'n', '', '']);
res = await runWizard(h.io);
check('mainnet: confirmed chains go to the client env (a file can only narrow the testnet default)', res.clientEnv.LEEWAY_EXECUTION_CHAINS === 'base' && !res.values.LEEWAY_EXECUTION_CHAINS && JSON.parse(res.snippets['Claude Desktop'].text).mcpServers.leeway.env.LEEWAY_EXECUTION_CHAINS === 'base');

// f. owner key already configured: offer to pin it
h = harness(['full', '', '', '', '', 'n', 'y', 'n', '', ''], { ownerKey: { configured: () => true, publicKey: () => 'MCowExistingKeyBase64xxxxxxxx', init: async () => { throw new Error('must not be called'); } } });
res = await runWizard(h.io);
check('an existing owner key is pinned (after the owner confirms the fingerprint), not recreated', res.clientEnv.LEEWAY_OWNER_PUBKEY === 'MCowExistingKeyBase64xxxxxxxx');

// g. endless invalid answers: stop, write nothing
h = harness(Array(10).fill('superuser'));
let threw = false;
try { await runWizard(h.io); } catch (e) { threw = /too many invalid answers/.test(e.message); }
check('too many invalid answers abort without writing', threw && !Object.keys(h.files).length);

// h. snippets
const sn = clientSnippets();
const cj = JSON.parse(sn['Claude Desktop'].text), vj = JSON.parse(sn['VS Code'].text);
check('snippets: default file → plain npx -y leeway-mcp, no env, no secrets', cj.mcpServers.leeway.command === 'npx' && cj.mcpServers.leeway.args.join(' ') === '-y leeway-mcp' && !cj.mcpServers.leeway.env && vj.servers.leeway.type === 'stdio');
const sn2 = clientSnippets({ file: '/srv/leeway/config.env' });
check('snippets: a custom file is passed as LEEWAY_CONFIG', JSON.parse(sn2.Cursor.text).mcpServers.leeway.env.LEEWAY_CONFIG === '/srv/leeway/config.env' && sn2['Claude Code'].text.includes('-e LEEWAY_CONFIG='));

// i. the real command refuses without a terminal and writes nothing
const wizFile = path.join(dir, 'never.env');
r = node(['init'], { LEEWAY_CONFIG: wizFile }, 'readonly\n\n\n\n');
check('`leeway-mcp init` refuses non-TTY input with guidance and writes nothing', r.status === 1 && /needs a terminal/.test(r.stderr) && /LEEWAY_PROFILE=readonly/.test(r.stderr) && !fs.existsSync(wizFile), r.stderr.split('\n')[0]);

fs.rmSync(dir, { recursive: true, force: true });
console.log(failed ? `\n${failed} check(s) failed` : '\nall profile / config / wizard checks passed');
process.exit(failed ? 1 : 0);
