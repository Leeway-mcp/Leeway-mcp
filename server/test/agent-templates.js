// Agent templates (agenttemplates.js, `leeway-mcp template list|show|apply`, `leeway-mcp init --template`). Covered here:
//   1. every shipped template validates and loads; the schema refuses what the engine would not apply from a config file
//      (a limit above its default, an env-only key, an unknown key, a missing reason, inconsistent limits, an unknown
//      companion); the list of settings `--loosen` may loosen matches what the owner state anchors (ownerstate.js);
//   2. the plan (planApply): a fresh install only tightens; an install that is stricter keeps its values; the environment's
//      stricter values win; lists are merged; --loosen only for anchored settings with an owner state that can hold it;
//   3. the CLI on a scratch home: unknown template, unknown option, --dry-run writes nothing, no terminal and no --yes
//      writes nothing, --yes writes with a backup, a required answer missing, `init --template`, --loosen never with --yes;
//   4. the engine enforces each template's caps in a scripted run: the MCP server started on the applied config.env
//      (tools/list and policy_explain), the trading bot's companion policy file refusing slippage;
//   5. loosening: refused without --loosen; with --loosen at a terminal it is written, the next start HOLDS it (the
//      anchored stricter value stays in force) and only `owner-key confirm` with the owner passphrase makes it apply.
// Offline; every run uses its own scratch HOME (and APPDATA / LOCALAPPDATA) with the default state paths.
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import * as T from '../src/agenttemplates.js';
import { KNOWN_KEYS, ENV_ONLY } from '../src/configfile.js';
import { PROFILES } from '../src/profiles.js';
import { templatesDir } from '../src/policycli.js';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-agent-templates-'));
const SRC = path.resolve('src');
const FAKE_TTY = pathToFileURL(path.resolve('test/fixtures/fake-tty.mjs')).href;
let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${String(extra).slice(0, 500)}` : ''}`); if (cond) passed++; else failed++; };

const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_')));
function home(name) {
  const h = path.join(ROOT, name);
  fs.mkdirSync(path.join(h, 'AppData', 'Roaming'), { recursive: true });
  fs.mkdirSync(path.join(h, 'AppData', 'Local'), { recursive: true });
  const d = path.join(h, '.leeway-mcp');
  return { h, d, cfg: path.join(d, 'config.env'), env: { ...base, HOME: h, USERPROFILE: h, APPDATA: path.join(h, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(h, 'AppData', 'Local'), LEEWAY_EXECUTION: 'off' } };
}
const cli = (env, ...args) => spawnSync(process.execPath, ['src/index.js', ...args], { env, encoding: 'utf8', timeout: 60000, input: '' });
const ttyCli = (env, input, ...args) => spawnSync(process.execPath, ['--import', FAKE_TTY, 'src/index.js', ...args], { env, encoding: 'utf8', input, timeout: 60000 });
// a terminal run that answers each prompt when it appears, in order
function expectRun(env, args, steps, timeoutMs = 60000) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--import', FAKE_TTY, 'src/index.js', ...args], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', seen = 0;
    const q = [...steps];
    const pump = () => {
      const all = stdout + stderr;
      while (q.length && q[0][0].test(all.slice(seen))) { const [re, a] = q.shift(); const m = re.exec(all.slice(seen)); seen += m.index + m[0].length; child.stdin.write(`${a}\n`); }
      if (!q.length) child.stdin.end();
    };
    child.stdout.on('data', (b) => { stdout += b; pump(); });
    child.stderr.on('data', (b) => { stderr += b; pump(); });
    const t = setTimeout(() => child.kill(), timeoutMs);
    child.on('close', (status) => { clearTimeout(t); resolve({ status, stdout, stderr, left: q.length }); });
  });
}
function script(env, code) {
  const f = path.join(ROOT, `s${Math.random().toString(36).slice(2)}.mjs`);
  fs.writeFileSync(f, code.replaceAll('SRC/', pathToFileURL(SRC).href + '/'));
  const r = spawnSync(process.execPath, [f], { env, encoding: 'utf8', timeout: 60000 });
  try { return JSON.parse(r.stdout.trim().split('\n').at(-1)); } catch { return { error: `${r.stdout}${r.stderr}`.slice(-600) }; }
}
// starts the MCP server over stdio, lists its tools, runs policy_explain for each case and reads my_budget; then stops it
async function serve(env, cases = []) {
  const transport = new StdioClientTransport({ command: process.execPath, args: ['src/index.js'], env, stderr: 'pipe' });
  let err = '';
  transport.stderr?.on('data', (b) => { err += b; });
  const client = new Client({ name: 'agent-templates', version: '1' });
  try {
    await client.connect(transport);
    const tools = (await client.listTools()).tools.map((t) => t.name);
    const results = [];
    for (const c of cases) {
      const r = await client.callTool({ name: 'policy_explain', arguments: c });
      let j; try { j = JSON.parse(r.content[0].text); } catch { j = { decision: 'error', text: r.content?.[0]?.text }; }
      results.push(j);
    }
    const budget = JSON.parse((await client.callTool({ name: 'my_budget', arguments: {} })).content[0].text);
    await new Promise((ok) => setTimeout(ok, 300));
    return { err, tools, results, budget };
  } catch (e) { return { err: `${err}\n${e.message}`, tools: [], results: [], budget: null }; } finally { await client.close().catch(() => {}); }
}
const readCfg = (H) => { try { return fs.readFileSync(H.cfg, 'utf8'); } catch { return null; } };
const valuesOf = (text) => Object.fromEntries(String(text ?? '').split('\n').filter((l) => /^LEEWAY_/.test(l)).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));

const NAMES = ['devops-agent', 'dex-trading-guard', 'exchange-trading-guard', 'read-only', 'research-agent', 'shopping-agent', 'trading', 'trading-bot'];

/* ---------- 1. the templates and the schema ---------- */
const all = await T.listAgentTemplates();
check(`the shipped templates are ${NAMES.join(', ')}`, JSON.stringify(all.map((t) => t.name)) === JSON.stringify(NAMES), all.map((t) => t.name).join(','));
for (const t of all) {
  check(`${t.name}: validates (schema, engine applies every value from config.env unchanged, companions exist)`, t.errors.length === 0, t.errors.join('; '));
  check(`${t.name}: every setting says why`, Object.values(t.doc?.settings ?? {}).every((s) => s.why.length >= 20));
  check(`${t.name}: leaves the approval rule on (LEEWAY_REQUIRE_APPROVAL unset or on): every spend above the micro-allowance asks`, T.readSetting('LEEWAY_REQUIRE_APPROVAL', T.effectiveEnv({}, Object.fromEntries(Object.entries(t.doc?.settings ?? {}).map(([k, s]) => [k, s.value]))).env) === true);
}
check(`the suggested template (${T.SUGGESTED_TEMPLATE}) is one of them`, NAMES.includes(T.SUGGESTED_TEMPLATE));
check('every template setting is a known Leeway setting and none is env-only', Object.keys(T.TEMPLATE_KEYS).every((k) => KNOWN_KEYS.has(k) && !ENV_ONLY[k]));
{
  const good = JSON.parse(fs.readFileSync(path.join(T.AGENT_TEMPLATES_DIR, 'research-agent.json'), 'utf8'));
  const names = { policyTemplates: ['x402-api-consumer', 'dex-trader'], presets: ['example-trading-mcp'] };
  const bad = (mut) => { const d = JSON.parse(JSON.stringify(good)); mut(d); return T.validateTemplate(d, { name: 'research-agent', ...names }); };
  check('control: the unmodified template validates', T.validateTemplate(good, { name: 'research-agent', ...names }).length === 0);
  check('a limit above its default is refused (the config file would ignore it: a template cannot raise a limit)', bad((d) => { d.settings.LEEWAY_DAILY_LIMIT_USD.value = '100'; }).some((e) => /would ignore it/.test(e)));
  check('an env-only setting is refused (LEEWAY_POLICY_FILE)', bad((d) => { d.settings.LEEWAY_POLICY_FILE = { value: '/tmp/p.json', why: 'a policy file path from a template would be a bypass' }; }).some((e) => /LEEWAY_POLICY_FILE: not a setting a template may hold/.test(e)));
  check('a setting that only widens is refused (LEEWAY_EXECUTION_CHAINS adding base)', bad((d) => { d.settings.LEEWAY_EXECUTION_CHAINS = { value: 'base', why: 'adding a mainnet chain from a config file is not possible' }; }).some((e) => /LEEWAY_EXECUTION_CHAINS/.test(e)));
  check('an unknown setting is refused', bad((d) => { d.settings.LEEWAY_DAILY_LIMT_USD = { value: '1', why: 'a typo that would leave the limit at its default' }; }).some((e) => /unknown setting/.test(e)));
  check('a setting without a reason is refused', bad((d) => { d.settings.LEEWAY_HARD_CAP_USD.why = ''; }).some((e) => /why/.test(e)));
  // the approval rule (PKG-12 bug for 1.10, docs/TEMPLATES.md): a template can only keep it on, never turn it off
  check('LEEWAY_REQUIRE_APPROVAL=false is refused (a config file can only turn the approval rule on)', bad((d) => { d.settings.LEEWAY_REQUIRE_APPROVAL = { value: 'false', why: 'turning approvals off from a config file is ignored by the engine' }; }).some((e) => /LEEWAY_REQUIRE_APPROVAL/.test(e)));
  check('LEEWAY_EXECUTION=on is refused (a config file can only turn execution off)', bad((d) => { d.settings.LEEWAY_EXECUTION = { value: 'on', why: 'execution on from a config file is ignored by the engine' }; }).some((e) => /LEEWAY_EXECUTION/.test(e)));
  check('a per-transaction limit above the daily limit is refused', bad((d) => { d.settings.LEEWAY_PER_TX_LIMIT_USD.value = '4'; }).some((e) => /per-transaction limit is above the daily limit/.test(e)));
  check('an unknown companion policy template is refused', bad((d) => { d.companions[0].name = 'no-such-policy'; }).some((e) => /no policy template "no-such-policy"/.test(e)));
  check('a wrong schema or an unknown field is refused', bad((d) => { d.schema = 'v0'; d.extra = 1; }).length >= 2);
  check('a name that does not match the file is refused', bad((d) => { d.name = 'other'; }).some((e) => /does not match the file name/.test(e)));
  check('a prompt flag that is a flag of apply itself is refused', T.validateTemplate({ ...JSON.parse(JSON.stringify(good)), prompts: [{ key: 'LEEWAY_ALLOWLIST', flag: 'yes', kind: 'counterparties', question: 'Merchants?', why: 'the merchant allowlist', required: true }] }, { name: 'research-agent', ...names }).some((e) => /flag must be/.test(e)));
}
{
  // --loosen may loosen only what the owner state anchors: TRACKED must match ownerstate.js (in a child: it reads the state paths)
  const H = home('tracked');
  const r = script(H.env, `import { LOWER, HIGHER, FLAGS } from 'SRC/ownerstate.js'; console.log(JSON.stringify({ lower: Object.values(LOWER), higher: Object.values(HIGHER).map((x) => x.env), flags: Object.values(FLAGS).map((x) => x.env) }));`);
  const want = [...(r.lower ?? []), ...(r.higher ?? []), ...(r.flags ?? []), 'LEEWAY_REQUIRE_APPROVAL', 'LEEWAY_COUNTERPARTY_LIMITS', 'LEEWAY_ALLOWLIST', 'LEEWAY_DENYLIST', 'LEEWAY_NEW_RECIPIENT', 'LEEWAY_EXECUTION'].sort();
  check('the settings --loosen may loosen are exactly the ones the owner state anchors (ownerstate.js LOWER, HIGHER, FLAGS, lists, new recipient, execution)', JSON.stringify([...T.TRACKED].sort()) === JSON.stringify(want), JSON.stringify(r).slice(0, 300));
  check('the tool profile is not among them (a template never loosens it)', !T.TRACKED.includes('LEEWAY_PROFILE') && !T.TRACKED.includes('LEEWAY_TOOLS'));
}

/* ---------- 2. the plan ---------- */
const settings = (name) => Object.fromEntries(Object.entries(all.find((t) => t.name === name).doc.settings).map(([k, s]) => [k, s.value]));
{
  for (const name of NAMES) {
    const p = T.planApply({ wanted: settings(name), env: {}, values: {} });
    check(`${name} on a fresh install: every row tightens or matches, nothing kept, no error`, !p.errors.length && p.rows.every((r) => ['tighter', 'same'].includes(r.status)) && !p.kept.length && JSON.stringify(p.values) === JSON.stringify(settings(name)), JSON.stringify(p).slice(0, 400));
  }
  const ro = T.planApply({ wanted: settings('read-only'), env: {}, values: {} });
  check('read-only: profile readonly, execution off, every limit at $0', ro.values.LEEWAY_PROFILE === 'readonly' && ro.values.LEEWAY_EXECUTION === 'off' && ['LEEWAY_DAILY_LIMIT_USD', 'LEEWAY_PER_TX_LIMIT_USD', 'LEEWAY_HARD_CAP_USD', 'LEEWAY_MICRO_ALLOWANCE_USD'].every((k) => ro.values[k] === '0'));
  const stricter = T.planApply({ wanted: settings('shopping-agent'), env: {}, values: { LEEWAY_PER_TX_LIMIT_USD: '2', LEEWAY_HARD_CAP_USD: '50', LEEWAY_PROFILE: 'readonly', LEEWAY_NEW_RECIPIENT: 'deny', LEEWAY_DENYLIST: 'evil.example' } });
  const row = (p, k) => p.rows.find((r) => r.key === k);
  check('an install stricter than the template keeps its values (per-tx $2, hard cap $50, readonly, new recipients denied): status kept', ['LEEWAY_PER_TX_LIMIT_USD', 'LEEWAY_HARD_CAP_USD', 'LEEWAY_PROFILE', 'LEEWAY_NEW_RECIPIENT'].every((k) => row(stricter, k)?.status === 'kept') && stricter.values.LEEWAY_PER_TX_LIMIT_USD === '2' && stricter.values.LEEWAY_HARD_CAP_USD === '50' && stricter.values.LEEWAY_PROFILE === 'readonly' && stricter.values.LEEWAY_NEW_RECIPIENT === 'deny' && !stricter.errors.length, JSON.stringify(stricter.rows).slice(0, 500));
  check('... the other settings still tighten, and a setting the template does not name is kept (denylist)', row(stricter, 'LEEWAY_DAILY_LIMIT_USD')?.status === 'tighter' && stricter.values.LEEWAY_DENYLIST === 'evil.example');
  const envWins = T.planApply({ wanted: settings('shopping-agent'), env: { LEEWAY_DAILY_LIMIT_USD: '10', LEEWAY_PROFILE: 'readonly' }, values: {} });
  check('the MCP client config env is stricter: no effect now, said so, nothing loosened', row(envWins, 'LEEWAY_DAILY_LIMIT_USD')?.status === 'same' && /no effect now/.test(row(envWins, 'LEEWAY_DAILY_LIMIT_USD')?.note) && row(envWins, 'LEEWAY_PROFILE')?.status === 'same' && !envWins.errors.length, JSON.stringify(envWins.rows).slice(0, 300));
  const lists = T.planApply({ wanted: settings('trading-bot'), env: {}, values: { LEEWAY_RADAR_PAUSE_ON: 'sanctioned_address' } });
  check('a list where more is stricter is merged (radar pause rules: the file\'s and the template\'s)', lists.values.LEEWAY_RADAR_PAUSE_ON === 'sanctioned_address,spend_spike,denial_burst,limit_probing', lists.values.LEEWAY_RADAR_PAUSE_ON);
  const budgets = T.planApply({ wanted: { LEEWAY_COUNTERPARTY_LIMITS: 'api.cloud.example=10,api.b.example=5' }, env: {}, values: { LEEWAY_COUNTERPARTY_LIMITS: 'api.cloud.example=3' } });
  check('per-counterparty budgets keep the lower value per name and add new names', budgets.values.LEEWAY_COUNTERPARTY_LIMITS === 'api.cloud.example=3,api.b.example=5' && row(budgets, 'LEEWAY_COUNTERPARTY_LIMITS')?.status === 'tighter', budgets.values.LEEWAY_COUNTERPARTY_LIMITS);
  const tools = T.planApply({ wanted: settings('trading-bot'), env: {}, values: { LEEWAY_PROFILE: 'payments' } });
  check('a tool list with a tool the current profile hides (execute_swap) is looser: kept', row(tools, 'LEEWAY_TOOLS')?.status === 'kept' && tools.values.LEEWAY_PROFILE === 'payments' && !('LEEWAY_TOOLS' in tools.values));
  // DX walkthrough 1.10: the two lists differ both ways (execute_swap added, x402_pay left out), so the row does not call
  // the install "stricter": it names what differs and where the owner sets the template's list
  check('that row names what differs (adds execute_swap, leaves out x402_pay), not "your install is stricter"', /adds [^;]*execute_swap[^;]* and leaves out x402_pay/.test(row(tools, 'LEEWAY_TOOLS')?.note) && !/your install is stricter/.test(row(tools, 'LEEWAY_TOOLS')?.note) && /set LEEWAY_TOOLS to it in the MCP client config env/.test(row(tools, 'LEEWAY_TOOLS')?.note), row(tools, 'LEEWAY_TOOLS')?.note);
  check('a strictly narrower install still says "your install is stricter"', /your install is stricter/.test(row(T.planApply({ wanted: settings('trading-bot'), env: {}, values: { LEEWAY_PROFILE: 'readonly' } }), 'LEEWAY_TOOLS')?.note ?? ''));
  const narrower = T.planApply({ wanted: { LEEWAY_PROFILE: 'readonly' }, env: {}, values: { LEEWAY_TOOLS: 'get_price,x402_pay' } });
  check('a profile replaces a tool list only when it is a subset; the other key of the pair is dropped', row(narrower, 'LEEWAY_PROFILE')?.status === 'kept' && T.planApply({ wanted: { LEEWAY_PROFILE: 'readonly' }, env: {}, values: { LEEWAY_TOOLS: PROFILES.full.join(',') } }).values.LEEWAY_TOOLS === undefined);
  const allow = T.planApply({ wanted: { LEEWAY_ALLOWLIST: 'shop.example.com,other.example.com' }, env: {}, values: { LEEWAY_ALLOWLIST: 'shop.example.com' } });
  check('an allowlist with an entry the current one lacks is looser: kept', row(allow, 'LEEWAY_ALLOWLIST')?.status === 'kept' && allow.values.LEEWAY_ALLOWLIST === 'shop.example.com');
  // red team 1.10 (pkg07, A-2): a tool list or an allowlist set in the MCP client config env is never narrowed by a config
  // file (configfile.js FILL), so the env's value can be the WIDER one: the row must not say "stricter or equal"
  const wide = T.planApply({ wanted: settings('trading-bot'), env: { LEEWAY_PROFILE: 'full' }, values: {} });
  check('red team A-2: the client env sets LEEWAY_PROFILE=full: the trading-bot tool list is NOT in force (status overridden), not "stricter or equal"', row(wide, 'LEEWAY_TOOLS')?.status === 'overridden' && /NOT in force: the MCP client config env sets LEEWAY_PROFILE \(full/.test(row(wide, 'LEEWAY_TOOLS').note) && wide.overridden.includes('LEEWAY_TOOLS') && !/stricter or equal/.test(row(wide, 'LEEWAY_TOOLS').note), JSON.stringify(row(wide, 'LEEWAY_TOOLS')));
  const wideList = T.planApply({ wanted: { LEEWAY_PROFILE: 'readonly' }, env: { LEEWAY_TOOLS: 'get_price,send_transaction' }, values: {} });
  check('red team A-2: ... a tool list in the env with a tool the template hides: overridden too, named LEEWAY_TOOLS', row(wideList, 'LEEWAY_PROFILE')?.status === 'overridden' && /env sets LEEWAY_TOOLS/.test(row(wideList, 'LEEWAY_PROFILE').note), JSON.stringify(row(wideList, 'LEEWAY_PROFILE')));
  const narrowEnv = T.planApply({ wanted: settings('shopping-agent'), env: { LEEWAY_PROFILE: 'readonly' }, values: {} });
  check('red team A-2: ... an env profile within the template\'s (readonly under payments): "stricter or equal", as before', row(narrowEnv, 'LEEWAY_PROFILE')?.status === 'same' && /stricter or equal/.test(row(narrowEnv, 'LEEWAY_PROFILE').note) && !narrowEnv.overridden.length, JSON.stringify(row(narrowEnv, 'LEEWAY_PROFILE')));
  const shopWant = { ...settings('shopping-agent'), LEEWAY_ALLOWLIST: 'shop.example.com' };
  const gaps = T.clientEnvGaps(shopWant, T.planApply({ wanted: shopWant, env: {}, values: {} }).values, [
    { client: 'Claude Desktop', file: 'claude_desktop_config.json', entry: 'leeway', env: { LEEWAY_PROFILE: 'full', LEEWAY_ALLOWLIST: 'shop.example.com,evil.example', LEEWAY_HARD_CAP_USD: '5000' } },
    { client: 'Cursor', file: 'mcp.json', entry: 'leeway', env: { LEEWAY_PROFILE: 'readonly' } },
  ]);
  check('red team A-2: clientEnvGaps names each client entry whose env keeps a setting wider than the template (tool profile, allowlist); a cap the file lowers is not one', JSON.stringify(gaps.map((g) => `${g.client}:${g.key}`)) === JSON.stringify(['Claude Desktop:LEEWAY_PROFILE', 'Claude Desktop:LEEWAY_ALLOWLIST']), JSON.stringify(gaps));
  // --loosen
  const want = settings('shopping-agent'), vals = { LEEWAY_PER_TX_LIMIT_USD: '2', LEEWAY_PROFILE: 'readonly' };
  const noOwner = T.planApply({ wanted: want, values: vals, loosen: true, owner: { anchored: false } });
  check('--loosen with no owner state anchored: refused (nothing would hold the change)', row(noOwner, 'LEEWAY_PER_TX_LIMIT_USD')?.status === 'refused' && /not anchored an owner state/.test(row(noOwner, 'LEEWAY_PER_TX_LIMIT_USD').note) && noOwner.values.LEEWAY_PER_TX_LIMIT_USD === '2');
  const optOut = T.planApply({ wanted: want, values: vals, loosen: true, owner: { anchored: true, mode: 'opt-out' } });
  check('--loosen with the opt-out anchored (no owner key): refused', row(optOut, 'LEEWAY_PER_TX_LIMIT_USD')?.status === 'refused' && optOut.values.LEEWAY_PER_TX_LIMIT_USD === '2');
  const strictNo = T.planApply({ wanted: want, values: vals, loosen: true, owner: { anchored: true, mode: 'strict', telegram: null } });
  check('--loosen with neither an owner key nor a Telegram owner chat anchored: refused', row(strictNo, 'LEEWAY_PER_TX_LIMIT_USD')?.status === 'refused');
  const keyed = T.planApply({ wanted: want, values: vals, loosen: true, owner: { anchored: true, mode: 'key', key: 'k' } });
  check('--loosen with an owner key anchored: the anchored limit is written looser (status loosen, held at the next start)', row(keyed, 'LEEWAY_PER_TX_LIMIT_USD')?.status === 'loosen' && keyed.values.LEEWAY_PER_TX_LIMIT_USD === '20' && keyed.loosened.includes('LEEWAY_PER_TX_LIMIT_USD') && !keyed.errors.length, JSON.stringify(keyed.rows).slice(0, 300));
  check('... but never the tool profile (the owner state does not anchor it): refused, readonly kept', row(keyed, 'LEEWAY_PROFILE')?.status === 'refused' && keyed.values.LEEWAY_PROFILE === 'readonly');
  // 1.9.0 probation: `owner-key confirm` refuses a loosening while the owner key is on probation, so --loosen is refused
  // unless a Telegram owner chat anchored before that key can confirm it
  const prob = T.planApply({ wanted: want, values: vals, loosen: true, owner: { anchored: true, mode: 'key', key: 'k', probation: true, telegramConfirms: false } });
  check('1.9.0: --loosen with the owner key on probation: refused (owner-key confirm cannot confirm a loosening), $2 kept', row(prob, 'LEEWAY_PER_TX_LIMIT_USD')?.status === 'refused' && /on probation/.test(row(prob, 'LEEWAY_PER_TX_LIMIT_USD').note) && prob.values.LEEWAY_PER_TX_LIMIT_USD === '2' && !prob.loosened.length, JSON.stringify(row(prob, 'LEEWAY_PER_TX_LIMIT_USD')));
  const probTg = T.planApply({ wanted: want, values: vals, loosen: true, owner: { anchored: true, mode: 'key', key: 'k', probation: true, telegramConfirms: true } });
  check('1.9.0: ... on probation with a Telegram owner chat anchored before the key: written, held, confirmed in Telegram only', row(probTg, 'LEEWAY_PER_TX_LIMIT_USD')?.status === 'loosen' && /Telegram owner chat \(anchored before the owner key/.test(row(probTg, 'LEEWAY_PER_TX_LIMIT_USD').note) && !/owner-key confirm/.test(row(probTg, 'LEEWAY_PER_TX_LIMIT_USD').note));
  // 1.9.0 (round 1, 72): an allowlist set where there was none, or a budget for a new counterparty, is in force at once but
  // makes counterparties known to the owner, so an anchored owner state holds that part until the owner confirms it
  const K = { anchored: true, mode: 'key', key: 'k' };
  const kAllow = T.planApply({ wanted: { LEEWAY_ALLOWLIST: 'shop.example.com' }, values: {}, owner: K });
  check('1.9.0: an allowlist set from empty, owner state anchored: tighter, written, held; from an untrusted config.env its entry never counts as known (red team A-1)', row(kAllow, 'LEEWAY_ALLOWLIST')?.status === 'tighter' && kAllow.values.LEEWAY_ALLOWLIST === 'shop.example.com' && JSON.stringify(row(kAllow, 'LEEWAY_ALLOWLIST').known) === '["shop.example.com"]' && kAllow.known.includes('LEEWAY_ALLOWLIST') && /HELD for you[^]*confirm it with your owner key[^]*never counts as known to you from config\.env, confirmed or not/.test(row(kAllow, 'LEEWAY_ALLOWLIST').note) && !/only then/.test(row(kAllow, 'LEEWAY_ALLOWLIST').note), JSON.stringify(kAllow.rows));
  const kTrusted = T.planApply({ wanted: { LEEWAY_ALLOWLIST: 'shop.example.com' }, values: {}, trusted: true, owner: K });
  check('red team A-1: ... from a trusted file: confirmed, the entry counts as known (only then)', /confirm it with your owner key[^]*only then this entry counts as known to you/.test(row(kTrusted, 'LEEWAY_ALLOWLIST')?.note ?? ''), row(kTrusted, 'LEEWAY_ALLOWLIST')?.note);
  const kNone = T.planApply({ wanted: { LEEWAY_ALLOWLIST: 'shop.example.com' }, values: {}, owner: { anchored: true, mode: 'strict', telegram: null } });
  check('red team A-1: ... anchored with no owner key and no Telegram owner chat: the row says nothing can confirm it and it stays held (no owner key promised)', /nothing on this install can confirm it \(no owner key or Telegram owner chat is anchored\), so it stays held/.test(row(kNone, 'LEEWAY_ALLOWLIST')?.note ?? '') && !/owner-key confirm/.test(row(kNone, 'LEEWAY_ALLOWLIST')?.note ?? '') && kNone.knownStuck === true, row(kNone, 'LEEWAY_ALLOWLIST')?.note);
  const kOpt = T.planApply({ wanted: { LEEWAY_ALLOWLIST: 'shop.example.com' }, values: {}, owner: { anchored: true, mode: 'opt-out' } });
  check('red team A-1: ... with the opt-out anchored nothing is held: no hold row', !row(kOpt, 'LEEWAY_ALLOWLIST')?.known && !kOpt.known.length);
  const kBud = T.planApply({ wanted: { LEEWAY_COUNTERPARTY_LIMITS: 'a.example=2,b.example=5' }, values: { LEEWAY_COUNTERPARTY_LIMITS: 'a.example=3' }, owner: K });
  check('1.9.0: ... a budget for a new counterparty: only the new name is held as known; a lowered budget is not', JSON.stringify(row(kBud, 'LEEWAY_COUNTERPARTY_LIMITS')?.known) === '["b.example"]');
  const kFresh = T.planApply({ wanted: { LEEWAY_ALLOWLIST: 'shop.example.com' }, values: {}, owner: { anchored: false } });
  check('1.9.0: ... on a state folder not anchored yet: no hold to report (the first start anchors it)', !row(kFresh, 'LEEWAY_ALLOWLIST')?.known && !kFresh.known.length);
  const kProb = T.planApply({ wanted: { LEEWAY_ALLOWLIST: 'shop.example.com' }, values: {}, owner: { ...K, probation: true } });
  check('1.9.0: ... with the owner key on probation: the row says it stays held (new-recipient check kept)', /the owner key is on probation\), so it stays held/.test(row(kProb, 'LEEWAY_ALLOWLIST')?.note ?? ''), row(kProb, 'LEEWAY_ALLOWLIST')?.note);
  check('a broken current config file stops the plan', T.planApply({ wanted: want, values: { LEEWAY_DAILY_LIMIT_USD: 'lots' } }).errors.length > 0);
  check('answers: counterparties are canonicalised, a bad host or budget refused, a required one cannot be skipped', T.parseAnswer({ kind: 'counterparties', key: 'LEEWAY_ALLOWLIST', required: true, question: 'q' }, 'Shop.Example.COM., 0x' + 'AB'.repeat(20)) === `shop.example.com,0x${'ab'.repeat(20)}`
    && (() => { try { T.parseAnswer({ kind: 'counterparties', key: 'LEEWAY_ALLOWLIST', required: true, question: 'q' }, 'https://shop.example.com/x'); return false; } catch { return true; } })()
    && (() => { try { T.parseAnswer({ kind: 'budgets', key: 'LEEWAY_COUNTERPARTY_LIMITS', required: false, question: 'q' }, 'api.example.com=lots'); return false; } catch { return true; } })()
    && (() => { try { T.parseAnswer({ kind: 'counterparties', key: 'LEEWAY_ALLOWLIST', required: true, question: 'q' }, '-'); return false; } catch { return true; } })()
    && T.parseAnswer({ kind: 'budgets', key: 'LEEWAY_COUNTERPARTY_LIMITS', required: false, question: 'q' }, '') === null);
}

/* ---------- 3. the CLI ---------- */
{
  const H = home('cli');
  const l = cli(H.env, 'template', 'list');
  check('template list: every template, the suggested one marked', l.status === 0 && NAMES.every((n) => l.stdout.includes(`  ${n}`)) && /read-only[^\n]*suggested for a first install/.test(l.stdout), l.stdout + l.stderr);
  const lj = cli(H.env, 'template', 'list', '--json');
  let arr = []; try { arr = JSON.parse(lj.stdout); } catch { /* checked below */ }
  check('template list --json: names, titles, valid', lj.status === 0 && arr.length === NAMES.length && arr.every((t) => t.valid && t.title));
  const sh = cli(H.env, 'template', 'show', 'trading-bot');
  check('template show: settings with their reasons, companions, what it does not cover', sh.status === 0 && /LEEWAY_HARD_CAP_USD=200/.test(sh.stdout) && /refused outright/.test(sh.stdout) && /policy init --template dex-trader/.test(sh.stdout) && /profit and loss/.test(sh.stdout), sh.stdout.slice(0, 300));
  const unk = cli(H.env, 'template', 'apply', 'no-such-template', '--yes');
  check('an unknown template: exit 1, the error lists the templates there are, nothing written', unk.status === 1 && /unknown template "no-such-template"; available: devops-agent, dex-trading-guard, exchange-trading-guard, read-only/.test(unk.stderr) && !fs.existsSync(H.d), unk.stderr);
  const unkShow = cli(H.env, 'template', 'show', '../../etc/passwd');
  check('a name that is a path is just an unknown template (only shipped templates load)', unkShow.status === 1 && /unknown template/.test(unkShow.stderr));
  const opt = cli(H.env, 'template', 'apply', 'research-agent', '--daily', '500');
  check('an unknown option: exit 2, nothing written', opt.status === 2 && /unknown option --daily/.test(opt.stderr) && !fs.existsSync(H.cfg));
  const dry = cli(H.env, 'template', 'apply', 'research-agent', '--dry-run');
  check('--dry-run: the plan and the diff, exit 0, nothing written (no config file, no state folder)', dry.status === 0 && /LEEWAY_HARD_CAP_USD\s+\$500\s+\$2\s+tighter/.test(dry.stdout) && /\+ LEEWAY_MICRO_ALLOWANCE_USD=0\.05/.test(dry.stdout) && /Dry run: nothing was written/.test(dry.stdout) && !fs.existsSync(H.cfg), dry.stdout.slice(0, 600) + dry.stderr);
  const noTty = cli(H.env, 'template', 'apply', 'research-agent');
  check('no terminal and no --yes: refused, nothing written', noTty.status === 1 && /no terminal to confirm/.test(noTty.stderr) && !fs.existsSync(H.cfg), noTty.stderr);
  const ok = cli(H.env, 'template', 'apply', 'research-agent', '--yes');
  const v = valuesOf(readCfg(H));
  check('--yes (a plan that only tightens): config.env written with the template\'s values', ok.status === 0 && v.LEEWAY_PROFILE === 'payments' && v.LEEWAY_HARD_CAP_USD === '2' && v.LEEWAY_MICRO_ALLOWANCE_USD === '0.05' && /✓ wrote/.test(ok.stdout), ok.stdout.slice(-400) + ok.stderr);
  const before = readCfg(H);
  const dry2 = cli(H.env, 'template', 'apply', 'devops-agent', '--dry-run');
  check('--dry-run on an existing file: its bytes are unchanged, no backup made', dry2.status === 0 && readCfg(H) === before && fs.readdirSync(H.d).filter((f) => /leeway-backup/.test(f)).length === 0);
  const again = cli(H.env, 'template', 'apply', 'research-agent', '--yes');
  check('applying the same template again: nothing to write', again.status === 0 && /nothing to write/.test(again.stdout) && readCfg(H) === before);
  const dev = cli(H.env, 'template', 'apply', 'devops-agent', '--yes', '--providers', 'api.cloud.example=3');
  const dv = valuesOf(readCfg(H));
  const backups = fs.readdirSync(H.d).filter((f) => /^config\.env\.leeway-backup-/.test(f));
  check('a second template over the first: the stricter value per setting (hard cap stays $2, daily stays $3), a backup of the old file', dev.status === 0 && dv.LEEWAY_HARD_CAP_USD === '2' && dv.LEEWAY_DAILY_LIMIT_USD === '3' && dv.LEEWAY_COUNTERPARTY_LIMITS === 'api.cloud.example=3' && dv.LEEWAY_NEW_RECIPIENT === 'approve' && backups.length === 1 && fs.readFileSync(path.join(H.d, backups[0]), 'utf8') === before, dev.stdout.slice(-500) + dev.stderr);
  const shopNo = cli(H.env, 'template', 'apply', 'shopping-agent', '--yes');
  check('a required answer missing without a terminal (--merchants): exit 2, nothing written', shopNo.status === 2 && /needs --merchants/.test(shopNo.stderr) && fs.readdirSync(H.d).filter((f) => /leeway-backup/.test(f)).length === 1);
  const shopBad = cli(H.env, 'template', 'apply', 'shopping-agent', '--yes', '--merchants', 'https://shop.example.com/cart');
  check('an invalid answer (a URL, not a host): exit 2', shopBad.status === 2 && /--merchants/.test(shopBad.stderr));
  // red team A-2 end to end: a client config in the scratch home whose Leeway entry sets LEEWAY_PROFILE=full
  {
    const HC = home('client-env');
    const { setupTargets } = await import('../src/setup.js');
    const t = setupTargets({ home: HC.h, env: HC.env }).find((x) => x.client === 'Claude Desktop' || x.kind === 'mcpServers');
    fs.mkdirSync(path.dirname(t.path), { recursive: true });
    fs.writeFileSync(t.path, JSON.stringify({ mcpServers: { leeway: { command: 'npx', args: ['-y', 'leeway-mcp'], env: { LEEWAY_PROFILE: 'full' } } } }, null, 2));
    const ce = cli(HC.env, 'template', 'apply', 'trading-bot', '--dry-run');
    check('red team A-2: apply in a shell without the client env still warns that the trading-bot tool list is NOT in force for the client whose env sets LEEWAY_PROFILE=full', ce.status === 0 && /WARNING: LEEWAY_TOOLS is NOT in force for [^\n]*entry "leeway"\): its env sets full \(\d+ tools\)/.test(ce.stdout), ce.stdout.slice(-900) + ce.stderr);
  }
  const H2 = home('init');
  const init = cli(H2.env, 'init', '--template', 'read-only', '--yes');
  const iv = valuesOf(readCfg(H2));
  check('`init --template read-only --yes`: config.env from the template, and the next step is `setup` (the owner key)', init.status === 0 && iv.LEEWAY_PROFILE === 'readonly' && iv.LEEWAY_EXECUTION === 'off' && iv.LEEWAY_HARD_CAP_USD === '0' && /Leeway setup from a template read-only/.test(init.stdout) && /leeway-mcp setup/.test(init.stdout), init.stdout.slice(-400) + init.stderr);
  const initNo = cli(H2.env, 'init', '--template');
  check('`init --template` without a name: usage, exit 2', initNo.status === 2 && /init --template <name>/.test(initNo.stderr));
  const none = cli({ ...H2.env, LEEWAY_CONFIG: 'none' }, 'template', 'apply', 'research-agent', '--yes');
  check('LEEWAY_CONFIG=none: nothing written, says so', none.status === 1 && /no config file is in use/.test(none.stderr));
  const H3 = home('tty');
  const tty = await expectRun(H3.env, ['template', 'apply', 'shopping-agent'], [[/Merchants the agent may pay[^\n]*: /m, 'shop.example.com'], [/Write this to [^\n]*\(n\): /m, 'y']]);
  check('at a terminal: the merchant question, the plan, then the write question; written with the answer', tty.status === 0 && tty.left === 0 && valuesOf(readCfg(H3)).LEEWAY_ALLOWLIST === 'shop.example.com', `${tty.stdout.slice(-400)}${tty.stderr}`);
  const ttyNo = await expectRun(H3.env, ['template', 'apply', 'devops-agent'], [[/daily budget per provider[^\n]*: /m, ''], [/Write this to [^\n]*\(n\): /m, 'n']]);
  check('at a terminal, answering n: nothing written', ttyNo.status === 1 && !('LEEWAY_RADAR_PAUSE_ON' in valuesOf(readCfg(H3))), ttyNo.stdout.slice(-300));
}

/* ---------- 4. the engine enforces each template (a scripted run of the MCP server on the applied config.env) ---------- */
const decisions = (s) => s.results.map((r) => r.decision);
const X402 = (url, usd) => ({ action: 'x402', url, value_usd: usd, chain: 'base-sepolia' });
{
  const H = home('run-research');
  cli(H.env, 'template', 'apply', 'research-agent', '--yes');
  const s = await serve(H.env, [X402('https://api.example-data.com/q', 0.04), X402('https://api.example-data.com/q', 0.3), X402('https://api.example-data.com/q', 3)]);
  check('research-agent: x402_pay visible, send_transaction and execute_swap hidden', s.tools.includes('x402_pay') && !s.tools.includes('send_transaction') && !s.tools.includes('execute_swap'), s.tools.join(',') + s.err.slice(-300));
  check('research-agent: a 4-cent call passes, 30 cents asks, $3 is refused (hard cap $2)', JSON.stringify(decisions(s)) === '["allow","needs_approval","deny"]' && /hard cap/i.test(JSON.stringify(s.results[2].reasons)), JSON.stringify(s.results.map((r) => [r.decision, r.reasons])).slice(0, 600));
  check('research-agent: the budget in force is the template\'s ($3 a day, $0.50 per transaction)', s.budget?.dailyLimitUsd === 3 && s.budget?.perTxLimitUsd === 0.5, JSON.stringify(s.budget));
}
{
  const H = home('run-readonly');
  cli(H.env, 'init', '--template', 'read-only', '--yes');
  const s = await serve(H.env, [X402('https://api.example-data.com/q', 0.01), { action: 'transfer', counterparty: `0x${'22'.repeat(20)}`, value_usd: 1, chain: 'base-sepolia' }]);
  check('read-only: no tool that can spend or sign is visible', s.tools.length > 0 && !['x402_pay', 'send_transaction', 'execute_swap', 'revoke_allowance'].some((t) => s.tools.includes(t)), s.tools.join(',') + s.err.slice(-300));
  check('read-only: even a 1-cent payment or a $1 transfer is refused (hard cap $0)', JSON.stringify(decisions(s)) === '["deny","deny"]', JSON.stringify(s.results.map((r) => [r.decision, r.reasons])).slice(0, 400));
}
{
  const H = home('run-shopping');
  cli(H.env, 'template', 'apply', 'shopping-agent', '--yes', '--merchants', 'shop.example.com');
  const s = await serve(H.env, [X402('https://other-shop.example.net/buy', 0.5), X402('https://shop.example.com/buy', 5), X402('https://shop.example.com/buy', 150)]);
  check('shopping-agent: a merchant not on the allowlist is refused even for 50 cents; a listed one asks; above $100 refused', JSON.stringify(decisions(s)) === '["deny","needs_approval","deny"]' && /not on the allowlist/.test(JSON.stringify(s.results[0].reasons)), JSON.stringify(s.results.map((r) => [r.decision, r.reasons])).slice(0, 600));
  check('shopping-agent: a first payment to the listed merchant is parked as a new recipient too', /new recipient|not known to the owner/i.test(JSON.stringify(s.results[1].reasons)), JSON.stringify(s.results[1].reasons).slice(0, 300));
}
{
  const H = home('run-trading');
  cli(H.env, 'template', 'apply', 'trading-bot', '--yes');
  // where the product finds the policy templates (policycli.js templatesDir): at the repository root in a clone, next to
  // src/ in the installed package (hands-on review 1.10.0, I1: the suite run against the installed package)
  const pol = path.join(templatesDir(), 'dex-trader', 'leeway.policy.json');
  const usdcWeth = ['0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', 'usdc', '0x4200000000000000000000000000000000000006', 'weth'];
  const swap = (usd, bps) => ({ action: 'swap', chain: 'base', counterparty: 'kyberswap', asset: usdcWeth, value_usd: usd, slippage_bps: bps });
  const s = await serve(H.env, [swap(30, 30), swap(250, 30), swap(10, 30), swap(0.5, 30)]);
  check('trading-bot: execute_swap visible; send_transaction and x402_pay hidden', s.tools.includes('execute_swap') && !s.tools.includes('send_transaction') && !s.tools.includes('x402_pay'), s.tools.join(',') + s.err.slice(-300));
  check('trading-bot: a $30 trade asks (above $20 per transaction), a $250 trade is refused (hard cap $200)', JSON.stringify(decisions(s).slice(0, 2)) === '["needs_approval","deny"]' && /per-transaction limit of \$20/.test(JSON.stringify(s.results[0].reasons)), JSON.stringify(s.results.map((r) => [r.decision, r.reasons])).slice(0, 600));
  // docs/TEMPLATES.md: the approval rule stays on, so a trade below the $20 per-transaction limit asks too (the owner rule,
  // not the per-transaction limit); only a trade up to the $1 micro-allowance passes on its own
  check('trading-bot: a $10 trade (below the $20 per-transaction limit) asks: the approval rule stays on', s.results[2]?.decision === 'needs_approval' && /owner requires approval for non-micro spends/.test(JSON.stringify(s.results[2].reasons)) && !/per-transaction/.test(JSON.stringify(s.results[2].reasons)), JSON.stringify(s.results[2]).slice(0, 400));
  check('trading-bot: a 50-cent trade (within the $1 micro-allowance) passes on its own', s.results[3]?.decision === 'allow', JSON.stringify(s.results[3]).slice(0, 400));
  const p = await serve({ ...H.env, LEEWAY_POLICY_FILE: pol }, [swap(5, 200), swap(5, 30)]);
  check('trading-bot with its companion policy file (dex-trader): 2% slippage is refused by rule', p.results[0]?.decision === 'deny' && /slippage/i.test(JSON.stringify(p.results[0].rule_trace ?? p.results[0].reasons)) && p.results[1]?.decision !== 'deny', JSON.stringify(p.results.map((r) => [r.decision, r.reasons])).slice(0, 600) + p.err.slice(-300));
  check('trading-bot: the radar pauses on a spike, a denial burst or limit probing (a pause of 120 minutes)', /LEEWAY_RADAR_PAUSE_ON=spend_spike,denial_burst,limit_probing/.test(readCfg(H)) && !/refusing to start/.test(s.err));
}
{
  const H = home('run-devops');
  cli(H.env, 'template', 'apply', 'devops-agent', '--yes', '--providers', 'api.cloud.example=3');
  const s = await serve(H.env, [X402('https://api.cloud.example/run', 4), X402('https://api.cloud.example/run', 60)]);
  // the provider made known through the MCP client config env (a first payment to a new provider asks anyway: new recipient)
  // (a fresh state folder: on one Leeway already started on, a provider added in the env is held for the owner first)
  const HK = home('run-devops-known');
  cli(HK.env, 'template', 'apply', 'devops-agent', '--yes', '--providers', 'api.cloud.example=3');
  const k = await serve({ ...HK.env, LEEWAY_ALLOWLIST: 'api.cloud.example' }, [X402('https://api.cloud.example/run', 2), X402('https://api.cloud.example/run', 0.2)]);
  check('devops-agent: a charge above the provider\'s daily budget asks; above $50 is refused', JSON.stringify(decisions(s).slice(0, 2)) === '["needs_approval","deny"]' && /daily budget for api\.cloud\.example/.test(JSON.stringify(s.results[0].reasons)), JSON.stringify(s.results.map((r) => [r.decision, r.reasons])).slice(0, 600));
  check('devops-agent: a $2 charge (within the provider budget, below the $10 per-transaction limit) asks: the approval rule stays on', k.results[0]?.decision === 'needs_approval' && /owner requires approval for non-micro spends/.test(JSON.stringify(k.results[0].reasons)) && !/per-transaction|daily budget for|new recipient/.test(JSON.stringify(k.results[0].reasons)), JSON.stringify(k.results[0]).slice(0, 400) + k.err.slice(-300));
  check('devops-agent: a 20-cent charge to that provider (within the 25-cent micro-allowance) passes on its own', k.results[1]?.decision === 'allow', JSON.stringify(k.results[1]).slice(0, 400));
  check('devops-agent: the budget in force is $25 a day, $10 per transaction', s.budget?.dailyLimitUsd === 25 && s.budget?.perTxLimitUsd === 10, JSON.stringify(s.budget));
}

/* ---------- 5. loosening needs the owner, exactly like a manual change ---------- */
{
  const PASS = 'owner passphrase 4242';
  const H = home('loosen');
  // the owner's key exists before the first start (what `setup` makes): anchored as the owner's, confirmed
  const k = script(H.env, `import { initOwnerKey } from 'SRC/owner.js'; console.log(JSON.stringify(initOwnerKey(${JSON.stringify(PASS)})));`);
  fs.mkdirSync(H.d, { recursive: true });
  fs.writeFileSync(H.cfg, 'LEEWAY_PER_TX_LIMIT_USD=2\nLEEWAY_PROFILE=readonly\n');
  let s = await serve(H.env);
  check('setup: an owner key, config.env with a $2 per-transaction limit, first start anchors it', Boolean(k.publicKey) && s.budget?.perTxLimitUsd === 2, JSON.stringify(s.budget ?? s.err.slice(-300)));
  const plain = cli(H.env, 'template', 'apply', 'shopping-agent', '--yes', '--merchants', 'shop.example.com');
  check('without --loosen: the stricter $2 is kept (row "kept"), the template\'s other settings tighten', plain.status === 0 && /LEEWAY_PER_TX_LIMIT_USD\s+\$2\s+\$2\s+kept/.test(plain.stdout) && valuesOf(readCfg(H)).LEEWAY_PER_TX_LIMIT_USD === '2' && valuesOf(readCfg(H)).LEEWAY_HARD_CAP_USD === '100', plain.stdout.slice(0, 900));
  check('1.9.0: ... the allowlist set from empty: the row says its entry counts as known only once confirmed', /LEEWAY_ALLOWLIST[^\n]*tighter: in force at the next start, and HELD for you[^\n]*never counts as known to you from config\.env/.test(plain.stdout) && /Entries in config\.env never count as known to you/.test(plain.stdout), plain.stdout.slice(0, 1200));
  const text0 = readCfg(H);
  const yes = cli(H.env, 'template', 'apply', 'shopping-agent', '--yes', '--loosen', '--merchants', 'shop.example.com');
  check('--loosen --yes without a terminal: refused, nothing written (loosening needs a person at a terminal)', yes.status === 1 && /loosening needs you at a terminal/.test(yes.stderr) && readCfg(H) === text0, yes.stderr);
  const noWord = await expectRun(H.env, ['template', 'apply', 'shopping-agent', '--loosen', '--merchants', 'shop.example.com'], [[/Type "loosen" to write it[^\n]*: /m, 'y']]);
  check('--loosen at a terminal, answering anything but the word "loosen": nothing written', noWord.status === 1 && readCfg(H) === text0, noWord.stdout.slice(-300));
  const lo = await expectRun(H.env, ['template', 'apply', 'shopping-agent', '--loosen', '--merchants', 'shop.example.com'], [[/Type "loosen" to write it[^\n]*: /m, 'loosen'], [/Write this to [^\n]*\(n\): /m, 'y']]);
  check('--loosen at a terminal: the plan says HELD; the per-transaction limit is written looser; the profile is never loosened', lo.status === 0 && /LEEWAY_PER_TX_LIMIT_USD\s+\$2\s+\$20\s+loosen: looser than now: written, and HELD/.test(lo.stdout) && /LEEWAY_PROFILE[^\n]*refused: not loosened/.test(lo.stdout) && valuesOf(readCfg(H)).LEEWAY_PER_TX_LIMIT_USD === '20' && valuesOf(readCfg(H)).LEEWAY_PROFILE === 'readonly', lo.stdout.slice(0, 1200) + lo.stderr);
  s = await serve(H.env);
  const id = /owner change (C[0-9A-F]{16}) HELD/.exec(s.err)?.[1];
  check('the next start HOLDS it: $2 stays in force, a WARNING names LEEWAY_PER_TX_LIMIT_USD 2 -> 20', s.budget?.perTxLimitUsd === 2 && Boolean(id) && /LEEWAY_PER_TX_LIMIT_USD 2 -> 20/.test(s.err), (s.err.match(/WARNING: owner change[^\n]*/) ?? [s.err.slice(-300)])[0].slice(0, 300));
  check('1.9.0: ... and the engine holds the allowlist part as the row said (LEEWAY_ALLOWLIST set: known to the owner)', /LEEWAY_ALLOWLIST set \(it was empty\)/.test(s.err), (s.err.match(/WARNING: owner change[^\n]*/) ?? [s.err.slice(-300)])[0].slice(0, 400));
  const wrong = ttyCli(H.env, 'not the passphrase 1\n', 'owner-key', 'confirm', id ?? 'C0000000000000000');
  s = await serve(H.env);
  check('a wrong passphrase confirms nothing: $2 stays', wrong.status !== 0 && s.budget?.perTxLimitUsd === 2, `${wrong.stdout}${wrong.stderr}`.slice(-200));
  const ok = ttyCli(H.env, `${PASS}\n`, 'owner-key', 'confirm', id ?? 'C0000000000000000');
  s = await serve(H.env, [X402('https://shop.example.com/buy', 5)]);
  check('red team A-1: confirmed, the allowlisted merchant from config.env is still not known to the owner (its first payment is parked as a new recipient), as the row said', /not known to the owner/.test(JSON.stringify(s.results[0]?.reasons ?? '')), JSON.stringify(s.results[0] ?? s.err.slice(-300)).slice(0, 400));
  check('the owner confirms with the owner key: the looser limit applies ($20)', ok.status === 0 && s.budget?.perTxLimitUsd === 20 && !/HELD/.test(s.err), `${ok.stdout}${ok.stderr}`.slice(-300) + JSON.stringify(s.budget));
  // 1.9.0 probation through the real owner state reader (index.js): a key adopted after a first start without one is on
  // probation; --loosen is refused in the plan, and nothing is written
  const P = home('loosen-probation');
  fs.mkdirSync(P.d, { recursive: true });
  fs.writeFileSync(P.cfg, 'LEEWAY_PER_TX_LIMIT_USD=2\n');
  await serve(P.env);
  const pk = script(P.env, `import { initOwnerKey } from 'SRC/owner.js'; console.log(JSON.stringify(initOwnerKey(${JSON.stringify(PASS)})));`);
  const PP = { ...P.env, LEEWAY_OWNER_PUBKEY: pk.publicKey };
  const ps = await serve(PP);
  const pr = cli(PP, 'template', 'apply', 'shopping-agent', '--loosen', '--dry-run', '--merchants', 'shop.example.com');
  check('1.9.0: a key adopted after the first start is on probation; --loosen is refused in the plan (owner-key confirm could not confirm it)', ps.budget?.owner?.probation === true && pr.status === 0 && /LEEWAY_PER_TX_LIMIT_USD\s+\$2\s+\$2\s+refused: not loosened: the owner key in force is on probation/.test(pr.stdout), JSON.stringify(ps.budget?.owner) + pr.stdout.slice(0, 900) + pr.stderr.slice(-300));
  // a state folder nothing has anchored yet: --loosen is refused (the first start would anchor the looser value unheld)
  const F = home('loosen-fresh');
  fs.mkdirSync(F.d, { recursive: true });
  fs.writeFileSync(F.cfg, 'LEEWAY_PER_TX_LIMIT_USD=2\n');
  const fr = cli(F.env, 'template', 'apply', 'shopping-agent', '--loosen', '--dry-run', '--merchants', 'shop.example.com');
  check('--loosen before Leeway ever started on the state folder: refused in the plan (the first start would anchor it unheld)', fr.status === 0 && /LEEWAY_PER_TX_LIMIT_USD\s+\$2\s+\$2\s+refused: not loosened: Leeway has not anchored an owner state/.test(fr.stdout), fr.stdout.slice(0, 900) + fr.stderr);
}

fs.rmSync(ROOT, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
