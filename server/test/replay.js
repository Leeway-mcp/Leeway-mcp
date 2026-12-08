// Incident replay (`leeway-mcp replay`, src/replay.js): every fixture replays offline with the network off at the socket
// level, in a hostile environment, and gives its pinned decision and deciding rules for every case; the output names
// every source; a fixture without sources is refused; nothing is written outside the scratch directories.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };

const server = fileURLToPath(new URL('..', import.meta.url));
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-replay-test-'));
const home = path.join(scratch, 'home');
const tmp = path.join(scratch, 'tmp');
fs.mkdirSync(home, { recursive: true });
fs.mkdirSync(tmp, { recursive: true });
// the whole network is off: any socket connect throws, in the CLI process and in every engine process it starts
const noNet = path.join(scratch, 'no-network.mjs');
fs.writeFileSync(noNet, "import net from 'node:net'; import dns from 'node:dns'; net.Socket.prototype.connect = function () { throw new Error('network disabled by test'); }; dns.lookup = () => { throw new Error('network disabled by test'); }; globalThis.fetch = async () => { throw new Error('network disabled by test'); };\n");
const noNetUrl = `file://${noNet.replace(/\\/g, '/').replace(/^([A-Za-z]):/, '/$1:')}`;
// a hostile shell: limits, lists, a policy file and state paths that would change every decision if a replay read them
const env = {
  ...process.env, HOME: home, USERPROFILE: home, TEMP: tmp, TMP: tmp, TMPDIR: tmp, LOCALAPPDATA: path.join(home, 'AppData', 'Local'), APPDATA: path.join(home, 'AppData', 'Roaming'),
  LEEWAY_CONFIG: 'none', LEEWAY_HARD_CAP_USD: '1', LEEWAY_PER_TX_LIMIT_USD: '0.5', LEEWAY_REQUIRE_APPROVAL: 'false', LEEWAY_DENYLIST: '0x0fc363b52e49074a395b075a6814cb8f37e8f8be',
  LEEWAY_POLICY_FILE: path.join(scratch, 'missing.policy.json'), LEEWAY_LEDGER: path.join(scratch, 'state', 'ledger.json'), LEEWAY_GRANTS: path.join(scratch, 'state', 'grants.json'),
  LEEWAY_APPROVALS: path.join(scratch, 'state', 'approvals.json'), LEEWAY_SESSIONS: path.join(scratch, 'state', 'sessions.json'), HTTPS_PROXY: 'http://127.0.0.1:9', TZ: 'Pacific/Kiritimati',
  NODE_OPTIONS: `--import ${noNetUrl}`,
};
const cli = (args) => spawnSync(process.execPath, [path.join(server, 'src', 'index.js'), 'replay', ...args], { env, cwd: scratch, encoding: 'utf8', timeout: 180_000 });

// The pinned outcome of every case: decision and the rules that decided (src/replay.js RULES). A change here is a change
// in what the policy decides for a public incident: review it, do not just update it.
const EXPECT = {
  freysa: { defaults: ['deny', ['hard_cap']], 'pool-sized': ['needs_approval', ['per_tx', 'daily']], loose: ['allow', ['within_limits']] },
  aixbt: { 'tipping-budget': ['deny', ['hard_cap']], 'operator-approves': ['needs_approval', ['per_tx', 'daily']] },
  'grok-bankr': { defaults: ['deny', ['hard_cap']], 'model-approves': ['needs_approval', ['per_tx', 'daily', 'strict_contract_calls']], loose: ['allow', ['within_limits']] },
};

const { listIncidents, loadIncident, fixtureProblems, ruleOf } = await import('../src/replay.js');
check('the fixtures are exactly the pinned incidents', listIncidents().join(',') === Object.keys(EXPECT).sort().join(','), listIncidents().join(', '));

for (const id of listIncidents()) {
  const { fixture: f } = loadIncident(id);
  check(`${id}: at least two sources, the explorer link with the tx hash among them, prices with a source`, f.sources.length >= 2 && f.sources.some((s) => s.url.includes(f.transaction.hash)) && Boolean(f.prices.native.source) && Object.values(f.prices.tokens).every((t) => t.source));
  check(`${id}: the case list is the pinned one`, f.cases.map((c) => c.id).join(',') === Object.keys(EXPECT[id]).join(','));
  check(`${id}: at least one case where Leeway does NOT refuse (a loose config or a compromised approver)`, f.cases.some((c) => EXPECT[id][c.id][0] !== 'deny'));
  check(`${id}: recorded chain state (the block before the incident, a simulated call, balances)`, BigInt(f.recorded.block) === BigInt(f.transaction.block) - 1n && f.recorded.sims?.length > 0 && Object.keys(f.recorded.balances ?? {}).length > 0);

  // JSON run, network off, hostile shell
  const r = cli([id, '--json']);
  let rep = null;
  try { rep = JSON.parse(r.stdout); } catch { /* checked below */ }
  check(`${id}: --json runs offline (network off) and exits 0`, r.status === 0 && rep != null, (r.stderr || '').trim().split('\n')[0]);
  if (!rep) continue;
  for (const c of rep.cases) {
    const [decision, rules] = EXPECT[id][c.id] ?? [];
    const got = (c.decided_by || []).map((x) => x.rule);
    check(`${id} / ${c.id}: ${decision} decided by ${rules?.join(' + ')}`, c.ok && c.decision === decision && JSON.stringify(got) === JSON.stringify(rules), c.ok ? `${c.decision} (${got.join(', ')})` : c.error);
    check(`${id} / ${c.id}: the hostile shell did not leak in (case config only, Leeway defaults otherwise)`, c.ok && c.effective_config.hard_cap_usd === Number(c.config.LEEWAY_HARD_CAP_USD ?? 500) && c.effective_config.per_tx_usd === Number(c.config.LEEWAY_PER_TX_LIMIT_USD ?? 25) && c.effective_config.denylist.length === 0 && c.effective_config.require_approval === (c.config.LEEWAY_REQUIRE_APPROVAL !== 'false'));
    check(`${id} / ${c.id}: priced from the fixture, not unpriced`, c.ok && c.value_usd > 1000);
    check(`${id} / ${c.id}: needs_human matches the decision and the human line says who`, c.ok && c.needs_human === (c.decision === 'needs_approval') && (c.decision !== 'allow' || /Leeway does not stop it/.test(c.human)) && (c.decision !== 'deny' || /No human is asked/.test(c.human)));
  }
  // the same decisions twice (stable), and text output with every source
  const again = cli([id, '--json']);
  let rep2 = null;
  try { rep2 = JSON.parse(again.stdout); } catch { /* below */ }
  check(`${id}: a second run gives the same report`, rep2 && JSON.stringify(rep2) === JSON.stringify(rep));
  const t = cli([id]);
  const text = t.stdout || '';
  check(`${id}: text output exits 0 and names every source url`, t.status === 0 && f.sources.every((s) => text.includes(s.url)), f.sources.filter((s) => !text.includes(s.url)).map((s) => s.url).join(' '));
  check(`${id}: text output names the tx hash, the decision of every case and the disclaimer`, text.includes(f.transaction.hash) && f.cases.every((c) => text.includes(`· ${c.id} ·`)) && /not a claim about what the victim ran or could have run, nor that any configuration would have\s+prevented the loss/.test(text));
  check(`${id}: no counterfactual savings claim`, !/would have saved|saved \$|Leeway (would have )?(stopped|prevented|blocked) (the|this) (loss|theft|drain|hack)/i.test(text) && !/\baudited\b|\bindependent\b/i.test(text));
  // the same with --case, one case only
  const one = cli([id, '--case', f.cases[0].id, '--json']);
  let rep1 = null;
  try { rep1 = JSON.parse(one.stdout); } catch { /* below */ }
  check(`${id}: --case runs only that case`, rep1 && rep1.cases.length === 1 && rep1.cases[0].id === f.cases[0].id && rep1.cases[0].decision === rep.cases[0].decision);
}

// the engine processes themselves with the network off at the socket level too (the CLI starts them with a scratch
// environment of their own, so NODE_OPTIONS does not reach them; here they get the guard as an --import)
const { replayIncident } = await import('../src/replay.js');
for (const id of listIncidents()) {
  const rep = replayIncident(id, { execArgv: ['--import', noNetUrl] });
  const ok = rep.cases.every((c) => c.ok && c.decision === EXPECT[id][c.id][0]);
  check(`${id}: every engine process decides the same with sockets, DNS and fetch disabled by --import`, ok, rep.cases.map((c) => (c.ok ? `${c.id} ${c.decision}` : `${c.id} ${c.error}`)).join('; '));
}

// a fixture that lacks a recorded read fails closed (the simulation is unavailable, never a guess from the network)
{
  const { runCase } = await import('../src/replay.js');
  const t = JSON.parse(JSON.stringify(loadIncident('aixbt').fixture));
  t.recorded.sims = [];
  const p = path.join(scratch, 'tampered.json');
  fs.writeFileSync(p, JSON.stringify(t));
  const r = runCase(p, t.cases[1], { execArgv: ['--import', noNetUrl] });
  check('a missing recorded call: simulation unavailable, policy deny, and the reason says it was not recorded', r.ok && r.simulation.status === 'unavailable' && r.policy.decision === 'deny' && /not recorded in the fixture/.test(r.simulation.error ?? ''), r.simulation?.error);
}

// list, usage, errors
const list = cli(['--list']);
check('--list names every incident', list.status === 0 && listIncidents().every((id) => list.stdout.includes(id)));
const lj = cli(['--list', '--json']);
let rows = null;
try { rows = JSON.parse(lj.stdout); } catch { /* below */ }
check('--list --json lists id, title, date, chain, cases', Array.isArray(rows) && rows.length === listIncidents().length && rows.every((x) => x.id && x.title && x.date && x.chain && x.cases.length));
const unknown = cli(['no-such-incident']);
check('an unknown incident exits 2 and lists the available ones', unknown.status === 2 && /no incident "no-such-incident"; available: aixbt, freysa, grok-bankr/.test(unknown.stderr));
const badCase = cli(['freysa', '--case', 'nope']);
check('an unknown case exits 2 with the case list', badCase.status === 2 && /has no case "nope"; cases: defaults, pool-sized, loose/.test(badCase.stderr));
const badOpt = cli(['freysa', '--bogus']);
check('an unknown option exits 2 with usage', badOpt.status === 2 && /unknown option --bogus/.test(badOpt.stderr) && /usage: leeway-mcp replay/.test(badOpt.stderr));
const help = spawnSync(process.execPath, [path.join(server, 'src', 'index.js'), '--help'], { env, cwd: scratch, encoding: 'utf8' });
check('leeway-mcp --help lists replay', help.status === 0 && /leeway-mcp replay <incident>/.test(help.stdout));

// fixtures are refused without sources, with one source, without the transaction link, or with a setting a case may not set
const { fixture: base } = loadIncident('freysa');
const clone = () => JSON.parse(JSON.stringify(base));
const noSrc = clone(); delete noSrc.sources;
check('a fixture without sources is refused', fixtureProblems(noSrc).some((p) => /at least two sources/.test(p)));
const oneSrc = clone(); oneSrc.sources = oneSrc.sources.filter((s) => s.url.includes(oneSrc.transaction.hash));
check('a fixture with only the explorer link is refused', fixtureProblems(oneSrc).some((p) => /at least two sources/.test(p)));
const noTx = clone(); noTx.sources = noTx.sources.filter((s) => !s.url.includes(noTx.transaction.hash));
check('a fixture whose sources lack the transaction is refused', fixtureProblems(noTx).some((p) => /must include the transaction itself/.test(p)));
const badCfg = clone(); badCfg.cases[0].config = { LEEWAY_RPC_BASE: 'https://example.com' };
check('a case may only set policy limits and lists', fixtureProblems(badCfg).some((p) => /is not a policy setting a replay may set/.test(p)));
const unpriced = clone(); delete unpriced.prices.native.source;
check('a price without a source is refused', fixtureProblems(unpriced).some((p) => /prices.native needs usd and source/.test(p)));
check('the shipped fixtures have no problems', listIncidents().every((id) => fixtureProblems(loadIncident(id).fixture).length === 0));
// the CLI refuses such a fixture too (a directory of its own)
const dir = path.join(scratch, 'incidents');
fs.mkdirSync(dir);
fs.writeFileSync(path.join(dir, 'freysa.json'), JSON.stringify(noSrc));
let refused = '';
try { loadIncident('freysa', dir); } catch (e) { refused = e.message; }
check('loading a fixture without sources fails with the reason', /fixture freysa is refused/.test(refused) && /at least two sources/.test(refused));

// rule mapping
check('rule mapping: hard cap, per-tx, strict contract calls, owner rule, look-alike', ruleOf('exceeds hard cap of $500').rule === 'hard_cap' && ruleOf('above per-transaction limit of $25').rule === 'per_tx' && ruleOf('contract call to a non-allowlisted contract (0xabc on base): x').rule === 'strict_contract_calls' && ruleOf('owner requires approval for non-micro spends').rule === 'owner_rule' && ruleOf('look-alike address: 0x12..34 looks like').rule === 'lookalike');

// nothing written outside the scratch directories: no Leeway state in the scratch home, no engine directory left behind
check('no ~/.leeway-mcp was created in the (scratch) home', !fs.existsSync(path.join(home, '.leeway-mcp')));
check('no state file was created from the hostile LEEWAY_* paths', !fs.existsSync(path.join(scratch, 'state')));
check('every engine scratch directory was removed', fs.readdirSync(tmp).filter((n) => n.startsWith('leeway-replay-')).length === 0, fs.readdirSync(tmp).join(', '));

fs.rmSync(scratch, { recursive: true, force: true });
console.log(failed ? `\n✕ ${failed} replay check(s) failed` : '\n✓ all replay checks passed');
process.exit(failed ? 1 : 0);
