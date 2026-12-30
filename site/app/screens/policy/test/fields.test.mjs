// The builder's catalogue of settings against leeway-mcp: every default is the bundle's own (site/app/engine, built
// from server/src), every name is read by server/src, the chains and pinned assets are data.js's, the tool lists and
// the start-up checks the bundle does not hold (profiles.js, wallet.js, radar.js) say what server/src says, and what
// the builder shows as coming in 1.10 is on next/1.10 and not in this version. Offline. The server is read in a child
// process with a scratch HOME (roundtrip-child.mjs, mode catalogue).
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createEngine, ENGINE } from '../../../engine/leeway-engine.js';
import { FIELDS, FIELD, CHAINS, CHAINS_NEXT, PINNED_ASSET, MONEY_TOOL, PROFILE_NAMES, RADAR_RULES, moneyTools, toolCatalogue, outsideErrors } from '../fields.js';
import { OWNER_ENV } from '../sim.js';
import { SIM_START, EXECUTION_OFF_TEXT } from '../driver.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..', '..', '..', '..');
const SRC = process.env.LEEWAY_ENGINE_SERVER_SRC || path.join(ROOT, 'server', 'src');
let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${String(extra).slice(0, 1200)}` : ''}`); if (cond) passed++; else failed++; };
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const engine = (env) => createEngine({ env, now: SIM_START, seed: 'fields' });

// 1. defaults: the bundle's policy with nothing set
{
  const e = engine({});
  const p = e.policy.policy;
  const map = { LEEWAY_PER_TX_LIMIT_USD: p.perTxLimitUsd, LEEWAY_DAILY_LIMIT_USD: p.dailyLimitUsd, LEEWAY_HARD_CAP_USD: p.hardCapUsd, LEEWAY_MICRO_ALLOWANCE_USD: p.microAllowanceUsd, LEEWAY_MAX_MICRO_PER_HOUR: p.maxMicroPerHour, LEEWAY_REQUIRE_APPROVAL: p.requireApproval, LEEWAY_NEW_RECIPIENT: p.newRecipient, LEEWAY_MAX_TX_PER_HOUR: p.maxTxPerHour, LEEWAY_LOOKALIKE_PREFIX: p.lookalikePrefix, LEEWAY_LOOKALIKE_SUFFIX: p.lookalikeSuffix, LEEWAY_SESSION_MAX_HOURS: p.sessionMaxHours, LEEWAY_GRANT_MAX_HOURS: p.grantMaxHours };
  for (const [k, v] of Object.entries(map)) check(`${k}: the default is the engine's (${v})`, FIELD[k].def === v, `builder ${FIELD[k].def}`);
  check('LEEWAY_SESSION_DAILY_CAP_USD: no default of its own, the daily limit', FIELD.LEEWAY_SESSION_DAILY_CAP_USD.def === null && p.sessionDailyCapUsd === p.dailyLimitUsd);
  check('LEEWAY_MICRO_DAILY_USD: no default of its own', FIELD.LEEWAY_MICRO_DAILY_USD.def === null && p.microDailyUsd === null);
  const withKey = engine({ ...OWNER_ENV }).policy.agentBudget(null, SIM_START).microDailyUsd, without = e.policy.agentBudget(null, SIM_START).microDailyUsd;
  check(`  and it is, as the builder says, the daily limit with an owner key ($${withKey}), $5 without ($${without})`, withKey === p.dailyLimitUsd && without === 5 && /the daily limit with an owner key, \$5 without/.test(FIELD.LEEWAY_MICRO_DAILY_USD.defText));
  check('LEEWAY_UNATTENDED: off unless deny (config.js)', FIELD.LEEWAY_UNATTENDED.def === 'off' && e.mod('config.js').unattendedSetting({}).deny === false && e.mod('config.js').unattendedSetting({ LEEWAY_UNATTENDED: 'deny' }).deny === true && eq(FIELD.LEEWAY_UNATTENDED.options, ['off', 'deny']));
  check('LEEWAY_NEW_RECIPIENT: the options are config.js NEW_RECIPIENT_MODES', eq(FIELD.LEEWAY_NEW_RECIPIENT.options, e.mod('config.js').NEW_RECIPIENT_MODES));
  check('nothing set: the engine starts without a configuration error', e.mod('config.js').configErrors.length === 0);
  const lk = (v) => engine({ LEEWAY_LOOKALIKE_PREFIX: String(v) }).mod('config.js').configErrors.length === 0;
  check(`look-alike characters: ${FIELD.LEEWAY_LOOKALIKE_PREFIX.min} to ${FIELD.LEEWAY_LOOKALIKE_PREFIX.max}, as the engine accepts`, !lk(FIELD.LEEWAY_LOOKALIKE_PREFIX.min - 1) && lk(FIELD.LEEWAY_LOOKALIKE_PREFIX.min) && lk(FIELD.LEEWAY_LOOKALIKE_PREFIX.max) && !lk(FIELD.LEEWAY_LOOKALIKE_PREFIX.max + 1));
  const D = e.mod('data.js');
  check(`the chains are data.js's (${CHAINS.length})`, eq(CHAINS.map((c) => c.id).sort(), Object.keys(D.CHAINS).sort()));
  check('the testnets are marked as such', CHAINS.filter((c) => c.testnet).map((c) => c.id).sort().join() === 'base-sepolia,elysium-testnet,polygon-amoy,sepolia');
  check(`the pinned assets are data.js X402_USDC (${Object.keys(PINNED_ASSET).length} chains, USDG on Robinhood Chain)`, eq(PINNED_ASSET, Object.fromEntries(Object.entries(D.X402_USDC).map(([k, v]) => [k, String(v.address).toLowerCase()]))) && D.pinSymbol(D.X402_USDC.robinhood).toUpperCase() === 'USDG');
  check(`the bundle is the version the exports pin (${ENGINE.version})`, /^\d+\.\d+\.\d+$/.test(ENGINE.version));
}

// 2. every name the builder writes is read by server/src
{
  const src = [];
  const walk = (d) => { for (const f of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, f.name); if (f.isDirectory()) walk(p); else if (f.name.endsWith('.js')) src.push(fs.readFileSync(p, 'utf8')); } };
  walk(SRC);
  const all = src.join('\n');
  for (const f of FIELDS) check(`${f.key} is read by server/src`, all.includes(`'${f.key}'`) || all.includes(`env.${f.key}`) || all.includes(`"${f.key}"`));
  check('LEEWAY_POLICY_FILE is read by server/src', all.includes('env.LEEWAY_POLICY_FILE'));
  const sig = fs.readFileSync(path.join(SRC, 'signers', 'index.js'), 'utf8'), wal = fs.readFileSync(path.join(SRC, 'wallet.js'), 'utf8');
  check("the signing check's texts are the server's (signers/index.js, wallet.js)", sig.includes('is not enabled. Enabled: ') && sig.includes('Set LEEWAY_EXECUTION_CHAINS to opt in') && wal.includes(`EXECUTION_OFF_TEXT = '${EXECUTION_OFF_TEXT}'`) && wal.includes("list(env.LEEWAY_EXECUTION_CHAINS ?? 'base-sepolia')"));
  check(`LEEWAY_EXECUTION_CHAINS defaults to ${FIELD.LEEWAY_EXECUTION_CHAINS.def}, as wallet.js`, wal.includes(`env.LEEWAY_EXECUTION_CHAINS ?? '${FIELD.LEEWAY_EXECUTION_CHAINS.def}'`));
}

// 3. the tool lists and the start-up checks of profiles.js and radar.js, from server/src in a child
const BAD = [
  {}, { LEEWAY_PROFILE: 'readonly' }, { LEEWAY_PROFILE: 'Payments' }, { LEEWAY_PROFILE: 'full' }, { LEEWAY_PROFILE: 'everything' },
  { LEEWAY_TOOLS: 'x402_pay,get_price' }, { LEEWAY_TOOLS: 'x402_pay teleport' }, { LEEWAY_TOOLS: 'a,b' }, { LEEWAY_TOOLS: ',' }, { LEEWAY_TOOLS: 'stop_spending' }, { LEEWAY_TOOLS: 'stop_spending', LEEWAY_AGENT_SELF_STOP: '1' },
  { LEEWAY_TOOLS: 'onchain_limits,revoke_onchain_permission,list_mandates' }, { LEEWAY_TOOLS: 'onchain_limits' }, { LEEWAY_TOOLS: 'x402_mcp_pay' }, { LEEWAY_PROFILE: 'nope', LEEWAY_TOOLS: 'x402_pay' },
  { LEEWAY_RADAR_PAUSE_ON: 'spend_spike,denial_burst' }, { LEEWAY_RADAR_PAUSE_ON: 'all' }, { LEEWAY_RADAR_PAUSE_ON: 'Spend_Spike, nope' }, { LEEWAY_RADAR_PAUSE_MIN: '0' }, { LEEWAY_RADAR_PAUSE_MIN: '1440' }, { LEEWAY_RADAR_PAUSE_MIN: '1441' }, { LEEWAY_RADAR_PAUSE_MIN: 'x' }, { LEEWAY_RADAR_PAUSE_MIN: '2.5' },
];
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-policy-fields-'));
const h = path.join(dir, 'home');
fs.mkdirSync(h, { recursive: true });
const planFile = path.join(dir, 'plan.json');
fs.writeFileSync(planFile, JSON.stringify({ mode: 'catalogue', clockStart: SIM_START, plan: { envs: BAD } }));
const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_')));
const r = spawnSync(process.execPath, [path.join(HERE, 'roundtrip-child.mjs')], { env: { ...base, HOME: h, USERPROFILE: h, APPDATA: path.join(h, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(h, 'AppData', 'Local'), XDG_CONFIG_HOME: path.join(h, '.config'), XDG_STATE_HOME: path.join(h, '.local', 'state'), TEMP: dir, TMP: dir, TMPDIR: dir, RT_SRC: SRC, RT_PLAN: planFile }, encoding: 'utf8', timeout: 120_000 });
let S = null;
try { S = JSON.parse(r.stdout.trim().split('\n').pop()); } catch { /* reported below */ }
check('server/src answers (profiles.js, radar.js, data.js)', Boolean(S), `${r.stdout}${r.stderr}`.slice(-1200));
if (S) {
  check(`the tool catalogue is profiles.js's (${S.all.length} tools)`, eq(toolCatalogue({}), S.all), JSON.stringify(S.all));
  check(`  and with LEEWAY_AGENT_SELF_STOP=1 (${S.selfStop.length}, stop_spending added)`, eq(toolCatalogue({ LEEWAY_AGENT_SELF_STOP: '1' }), S.selfStop));
  check(`the profiles are profiles.js's (${Object.keys(S.profiles).join(', ')}; default ${S.defaultProfile})`, eq(PROFILE_NAMES, Object.keys(S.profiles)) && S.defaultProfile === 'full');
  for (const [p, tools] of Object.entries(S.profiles)) check(`profile ${p}: its money tools are the builder's (${moneyTools({ LEEWAY_PROFILE: p }).join(', ') || 'none'})`, eq(moneyTools({ LEEWAY_PROFILE: p }).sort(), tools.filter((t) => Object.values(MONEY_TOOL).includes(t)).sort()));
  check("the radar rules are radar.js's", eq(RADAR_RULES, S.rules));
  check("data.js on the server has the bundle's chains and pins", eq(S.chains.sort(), CHAINS.map((c) => c.id).sort()) && eq(S.pins, PINNED_ASSET));
  for (const [i, env] of BAD.entries()) {
    const want = [...S.envs[i].tools.errors, ...S.envs[i].radar];
    const got = outsideErrors(env);
    const tools = S.envs[i].tools;
    const money = tools.errors.length ? [] : tools.tools.filter((t) => Object.values(MONEY_TOOL).includes(t)).sort();
    check(`${JSON.stringify(env)}: ${want.length ? `refused with the server's words (${want.length})` : 'accepted'}, money tools ${money.join(', ') || 'none'}`, eq(got.sort(), want.sort()) && (want.length > 0 || eq(moneyTools(env).sort(), money)), `builder ${JSON.stringify(got)} | server ${JSON.stringify(want)}`);
  }
}
check('LEEWAY_EXECUTION: only on / off words pass (wallet.js)', outsideErrors({ LEEWAY_EXECUTION: 'off' }).length === 0 && outsideErrors({ LEEWAY_EXECUTION: 'Yes' }).length === 0 && outsideErrors({ LEEWAY_EXECUTION: 'disabled' })[0] === 'LEEWAY_EXECUTION="disabled" is invalid: expected on or off (also true / 1 / yes, false / 0 / no)');
try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* left */ }

// 4. coming in 1.10: on next/1.10, not in this version
{
  const ids = CHAINS.map((c) => c.id);
  check('the 1.10 chains are not chains of this version', CHAINS_NEXT.every((c) => !ids.includes(c.id)));
  let have = false;
  try { execFileSync('git', ['-C', ROOT, 'cat-file', '-e', '097dcf23^{commit}'], { stdio: 'ignore' }); have = true; } catch { /* shallow clone */ }
  if (have) {
    const data = execFileSync('git', ['-C', ROOT, 'show', '097dcf23:server/src/data.js'], { encoding: 'utf8', maxBuffer: 64 << 20 });
    check(`the 1.10 chains are in data.js on next/1.10 (${CHAINS_NEXT.map((c) => c.id).join(', ')})`, CHAINS_NEXT.every((c) => data.includes(`'${c.id}'`) || data.includes(`"${c.id}"`) || new RegExp(`\\b${c.id.replace('-', '\\-')}\\s*:`).test(data)));
    const tpl = execFileSync('git', ['-C', ROOT, 'show', '097dcf23:server/src/init.js'], { encoding: 'utf8', maxBuffer: 64 << 20 });
    check('init --template is on next/1.10 (init.js)', /--template/.test(tpl));
  } else console.log('- next/1.10 (097dcf23) is not in this clone: its checks are skipped');
}
console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
