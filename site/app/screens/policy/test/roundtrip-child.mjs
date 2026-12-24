// Child process of roundtrip.test.mjs: leeway-mcp's own server/src started with the configuration the Policy Builder
// exported (the LEEWAY_* env of the MCP client config, LEEWAY_POLICY_FILE pointing at the exported policy file written
// to the scratch folder), in the order index.js loads it: load-config.js first. Prints one JSON line. Started with a
// scratch state folder (HOME, USERPROFILE, APPDATA, LOCALAPPDATA, TEMP under a temp directory, no LEEWAY_* from the
// caller): it never reads or writes a real ~/.leeway-mcp. Not run on its own.
//
//   RT_SRC    the server/src folder to import
//   RT_PLAN   a JSON file: { mode: 'sim' | 'config', clockStart, plan } (plan: driver.js simulate(); actions with `at`)
//
// mode config: imports what index.js imports before it decides to start (tools.js and the modules with start-up
//   checks) and prints the configuration errors it would refuse to start with, the policy file it loaded, the tools
//   and the chains it signs on.
// mode sim:    runs the same day as the screen (driver.js simulate) on server/src policy.js / approvals.js / data.js.
//   The checks before the policy come from the server too: profiles.js activeTools and signers/index.js
//   assertSignerReady (with a stand-in signer that needs no key: only its execution checks are used).
// The clock: Date.now() and new Date() read a simulated time that only the simulation moves, as in the browser engine.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const { mode, clockStart, plan } = JSON.parse(fs.readFileSync(process.env.RT_PLAN, 'utf8'));
const clock = { t: clockStart };
const RealDate = globalThis.Date;
globalThis.Date = class extends RealDate {
  constructor(...a) { if (a.length === 0) super(clock.t); else super(...a); }
  static now() { return clock.t; }
};
const imp = (f) => import(pathToFileURL(path.join(process.env.RT_SRC, f)).href);
await imp('load-config.js');
const { configErrors } = await imp('config.js');
const P = await imp('policy.js');

if (mode === 'catalogue') {
  // for fields.test.mjs: the tool catalogue, the start-up checks of profiles.js and radar.js for each env in plan.envs,
  // and the radar rules (server/src, read here so the test process never imports the server)
  const Pr = await imp('profiles.js'), R = await imp('radar.js'), D = await imp('data.js');
  process.stdout.write(`${JSON.stringify({
    all: Pr.catalogue({}).all, selfStop: Pr.catalogue({ LEEWAY_AGENT_SELF_STOP: '1' }).all, profiles: Pr.catalogue({}).profiles, defaultProfile: Pr.DEFAULT_PROFILE, rules: R.RULES,
    chains: Object.keys(D.CHAINS), pins: Object.fromEntries(Object.entries(D.X402_USDC).map(([k, v]) => [k, String(v.address).toLowerCase()])),
    envs: plan.envs.map((env) => ({ tools: Pr.resolveTools(env), radar: R.loadRadarConfig(env).errors })),
  })}\n`);
} else if (mode === 'config') {
  // what index.js loads before its configErrors check (each module adds the errors it finds when it loads)
  for (const f of ['tools.js', 'wallet.js', 'approvals.js', 'sanctions.js', 'telegram.js', 'ownertrust.js', 'probation.js', 'tganchor.js', 'ownerstate.js', 'notify.js', 'console.js', 'owner.js', 'team.js', 'elicit.js', 'profiles.js', 'radar.js']) await imp(f);
  const { activeTools } = await imp('profiles.js');
  const { execution } = await imp('wallet.js');
  const pf = P.activePolicyFile();
  process.stdout.write(`${JSON.stringify({ configErrors: [...new Set(configErrors)], policyFile: { loaded: Boolean(pf.doc), errors: pf.errors, rules: pf.doc?.rules?.map((r) => r.name) ?? [] }, tools: activeTools.tools, toolSource: activeTools.source, execution: { enabled: execution.enabled, chains: execution.chains } })}\n`);
} else {
  const A = await imp('approvals.js'), D = await imp('data.js');
  const { activeTools } = await imp('profiles.js');
  const { assertSignerReady } = await imp('signers/index.js');
  const { simulate, normalizeIds, MONEY_TOOL, toolRefusal, executionRefusal } = await import('../driver.js');
  const stand = { name: 'stand-in', cfg: { name: 'stand-in', errors: [] } };
  const precheck = (a) => {
    const tool = MONEY_TOOL[a.kind];
    if (!activeTools.tools.includes(tool)) return toolRefusal(tool, activeTools.source === 'LEEWAY_TOOLS' ? 'LEEWAY_TOOLS' : `profile ${activeTools.profile}`);
    try { assertSignerReady(stand, a.chain); } catch (e) { return executionRefusal(String(e.message)); }
    return null;
  };
  const errors = [...new Set(configErrors)];
  const out = errors.length ? { configErrors: errors } : simulate({ P, A, D, precheck, setNow: (t) => { clock.t = t; } }, plan);
  process.stdout.write(`${JSON.stringify(normalizeIds(out))}\n`);
}
