// The presets against the templates they say they come from. Every value a preset marks 'template' must be the
// template's own; every setting of an agent template must be in its preset; a value the template asks for is marked
// 'answer'; anything else is the builder's, with a reason.
//   agent templates (coming in 1.10): test/agent-templates-1.10.json holds their names and values (no prose), taken
//     from server/src/agent-templates at next/1.10 097dcf23; when that commit is in the clone, the fixture is checked
//     against it too
//   policy templates (this version): examples/policies/templates/<name>/leeway.policy.json
// Offline.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PRESETS } from '../presets.js';
import { CHAINS, FIELD, PINNED_ASSET } from '../fields.js';
import { presetSetup, envOf, commandsOf, policyDocOf } from '../model.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..', '..', '..', '..');
let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${String(extra).slice(0, 1200)}` : ''}`); if (cond) passed++; else failed++; };
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const FIX = JSON.parse(fs.readFileSync(path.join(HERE, 'agent-templates-1.10.json'), 'utf8'));
const policyTemplate = (name) => JSON.parse(fs.readFileSync(path.join(ROOT, 'examples', 'policies', 'templates', name, 'leeway.policy.json'), 'utf8'));

// the fixture against next/1.10 itself, when the clone has it (a shallow CI checkout does not)
let have = false;
try { execFileSync('git', ['-C', ROOT, 'cat-file', '-e', `${FIX.commit}^{commit}`], { stdio: 'ignore' }); have = true; } catch { /* not in this clone */ }
if (have) {
  for (const [name, f] of Object.entries(FIX.templates)) {
    const t = JSON.parse(execFileSync('git', ['-C', ROOT, 'show', `${FIX.commit}:${FIX.path}/${name}.json`], { encoding: 'utf8' }));
    const settings = Object.fromEntries(Object.entries(t.settings).map(([k, v]) => [k, v.value]));
    check(`fixture ${name}: the same settings, prompts and companions as ${FIX.path}/${name}.json at ${FIX.commit}`, eq(settings, f.settings) && eq((t.prompts || []).map((p) => ({ key: p.key, flag: p.flag })), f.prompts) && eq((t.companions || []).map((c) => c.name), f.companions));
  }
  const list = execFileSync('git', ['-C', ROOT, 'ls-tree', '--name-only', `${FIX.commit}:${FIX.path}`], { encoding: 'utf8' }).split('\n').filter((n) => n.endsWith('.json')).map((n) => n.replace(/\.json$/, '')).sort();
  check(`the fixture has every agent template at ${FIX.commit} (${list.join(', ')})`, eq(list, Object.keys(FIX.templates).sort()));
} else console.log(`- ${FIX.commit} is not in this clone: the fixture is taken as it is`);

const agentPresets = PRESETS.filter((p) => p.source.kind === 'agent-template');
check('every agent template has a preset, and only those', eq(agentPresets.map((p) => p.source.name).sort(), Object.keys(FIX.templates).sort()));
for (const p of PRESETS) {
  const from = p.from || {};
  for (const [k, why] of Object.entries(from)) if (why && typeof why === 'object') check(`${p.title}: the builder's ${k} says why`, typeof why.builder === 'string' && why.builder.length > 20);
  for (const k of Object.keys(p.env)) check(`${p.title}: ${k} is a setting the builder knows`, Boolean(FIELD[k]));
  if (p.source.kind === 'agent-template') {
    const t = FIX.templates[p.source.name];
    check(`${p.title}: marked as an agent template (built as 1.10, first on npm in 1.14.0)`, p.source.next === true);
    const own = Object.fromEntries(Object.entries(p.env).filter(([k]) => from[k] === undefined || from[k] === 'template'));
    check(`${p.title}: every setting of ${p.source.name} is in the preset with the template's value`, Object.entries(t.settings).every(([k, v]) => p.env[k] === v), JSON.stringify({ preset: p.env, template: t.settings }));
    check(`${p.title}: and no other setting is passed off as the template's`, Object.keys(own).every((k) => Object.prototype.hasOwnProperty.call(t.settings, k)), JSON.stringify(Object.keys(own).filter((k) => !(k in t.settings))));
    for (const q of t.prompts) check(`${p.title}: ${q.key}, which the template asks for (--${q.flag}), is a sample answer`, from[q.key] === 'answer' && Boolean(p.env[q.key]));
    if (t.companions.length && p.source.companion) check(`${p.title}: its companion ${p.source.companion} is one the template names`, t.companions.includes(p.source.companion));
    const cmd = commandsOf(presetSetup(p.id), '1.9.0').find((c) => c.id === 'template');
    check(`${p.title}: the template command is marked as the agent template's and names ${p.source.name}${t.prompts[0] ? ` with --${t.prompts[0].flag}` : ''}`, cmd?.next === true && cmd.cmd.startsWith(`npx -y leeway-mcp init --template ${p.source.name}`) && (!t.prompts[0] || cmd.cmd.includes(` --${t.prompts[0].flag} `)), cmd?.cmd);
  } else {
    check(`${p.title}: a policy template of this version, not marked as an agent template`, !p.source.next && fs.existsSync(path.join(ROOT, p.source.path)));
    check(`${p.title}: no template command (policy templates are applied with policy init)`, !commandsOf(presetSetup(p.id), '1.9.0').some((c) => c.id === 'template'));
  }
}

// Solo builder <- testnet-only
{
  const t = policyTemplate('testnet-only'), p = PRESETS.find((x) => x.id === 'solo');
  const deny = t.rules.find((r) => r.effect === 'deny').when.chain, budget = t.rules.find((r) => r.budget).budget;
  check('Solo builder: $5 an action, $20 a day, as testnet-only budgets them (then the owner decides)', Number(p.env.LEEWAY_PER_TX_LIMIT_USD) === budget.per_tx_usd && Number(p.env.LEEWAY_DAILY_LIMIT_USD) === budget.daily_usd && budget.over === 'needs_approval');
  check('Solo builder: the chains are the ones testnet-only does not refuse', eq(CHAINS.map((c) => c.id).filter((c) => !deny.includes(c)), p.chains), JSON.stringify(p.chains));
  check('Solo builder: and they are this version\'s testnets', p.chains.every((c) => CHAINS.find((x) => x.id === c)?.testnet));
}
// Team <- team-budget
{
  const t = policyTemplate('team-budget'), p = PRESETS.find((x) => x.id === 'team');
  const team = t.rules.find((r) => r.name === 'team-budget').budget, ceil = t.rules.find((r) => r.name === 'team-ceiling').budget;
  const big = t.rules.find((r) => r.name === 'no-large-actions').when.usd.min, chains = t.rules.find((r) => r.name === 'base-and-testnets-only').when.chain.not_in;
  check('Team: $50 an action and $200 a day pass, then approval (team-budget)', Number(p.env.LEEWAY_PER_TX_LIMIT_USD) === team.per_tx_usd && Number(p.env.LEEWAY_DAILY_LIMIT_USD) === team.daily_usd && team.over === 'needs_approval');
  check('Team: the $500 ceiling refuses (team-ceiling)', p.ceiling === ceil.daily_usd && ceil.over === 'deny');
  check('Team: above $250 refused (no-large-actions refuses from $250.01; the hard cap refuses above $250)', Number(p.env.LEEWAY_HARD_CAP_USD) === Math.floor(big) && big - Number(p.env.LEEWAY_HARD_CAP_USD) <= 0.01 + 1e-9);
  check('Team: Base and the testnets (base-and-testnets-only)', eq(p.chains, chains));
  const doc = policyDocOf(presetSetup('team'));
  check('Team: the exported policy file has the chains rule and the ceiling', doc.rules.some((r) => r.name === 'allowed-chains' && eq(r.when.chain.not_in, chains)) && doc.rules.some((r) => r.name === 'daily-ceiling' && r.budget.daily_usd === 500 && r.budget.over === 'deny'));
}
// Trading <- trading-bot + dex-trader
{
  const t = policyTemplate('dex-trader'), p = PRESETS.find((x) => x.id === 'trading');
  const base = t.rules.find((r) => r.name === 'base-only').when.chain.not_in, tokens = t.rules.find((r) => r.name === 'listed-tokens-only').when.asset.not_in;
  check('Trading: Base only, as dex-trader', eq(p.chains, base));
  check('Trading: USDC (by its pinned address on Base) and the native coin are on dex-trader\'s token list', tokens.includes(PINNED_ASSET.base) && tokens.includes('native') && eq(p.assets, ['usdc', 'native']));
  check('Trading: signing on Base is opted in (LEEWAY_EXECUTION_CHAINS), so the trades reach the policy', p.env.LEEWAY_EXECUTION_CHAINS === 'base' && envOf(presetSetup('trading')).LEEWAY_EXECUTION_CHAINS === 'base');
}
console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
