// Reduce-only stop (1.15, docs/STOP.md "Reduce-only stop"): while every stop in force is a reduce-only stop
// (`leeway-mcp stop --reduce-only`, Telegram /reduce, `leeway-mcp resume --reduce-only`), new exposure is refused as under
// a full stop, but a transaction made only of calls on the owner's exit list (LEEWAY_REDUCE_EXITS) still signs when its
// simulation shows it is an exit (reduceonly-core.js exitVerdict): value comes back to the wallet, nothing moves away from
// the base assets, nothing is granted, every leg is priced. Revokes pass as under any stop.
//
// Four checkpoints, as for the full stop:
//   policy.js stopLayer     the decision is a deny that names the stop, and keeps the decision before it (PRE_STOP)
//   reduceExitGate (here)   after the simulation: a valid exit gets that decision back, with a verdict bound to its params
//   execute.js gate()       lets a stopped action through only with such a verdict while the stop is still reduce-only,
//                           and registers the exact calls with the signer (stopguard.js passExitOnce)
//   stopguard.js stopCalls  the signer passes a registered exit only while the stop in force is still reduce-only
// An owner approval used for an exit is checked under the ledger lock the same way (policy.js markApprovalUsed).
//
// The exit list and base assets are anchored in the owner state (ownerstate.js `limits.reduce`): adding an exit or a base
// asset is a held loosening. A config file may only narrow the exit list (configfile.js); LEEWAY_REDUCE_BASE is env-only.
import './configfile.js'; // the config file is merged into process.env before the settings below are read
import { configErrors } from './config.js';
import { CHAINS, X402_USDC } from './data.js';
import { TOKENS } from './onchain.js';
import { PRE_STOP, PRE_VERDICT, REDUCE_MODE } from './policy.js';
import { takesAway } from './stopguard.js';
import { tradeFacts, tradingConfig } from './trading.js';
import { parseExits, parseBase, formatExits, formatBase, reduceStateOf, reduceStricter, reduceLooser, exitsOf, baseOf, exitVerdict, intersectExits } from './reduceonly-core.js';

export { parseExits, parseBase, formatExits, formatBase, reduceStateOf, reduceStateInvalid, exitVerdict, intersectExits, exitsWithin, exitsOf, baseOf, EXIT_MAX_LOSS_PCT_DEFAULT } from './reduceonly-core.js';
export const REDUCE_KEYS = ['LEEWAY_REDUCE_EXITS', 'LEEWAY_REDUCE_BASE'];
const lc = (s) => String(s ?? '').toLowerCase();
const CHAIN_NAMES = Object.keys(CHAINS);

/** The default base assets of `chain` (an unset LEEWAY_REDUCE_BASE): its known stablecoins, as 'chain:0xtoken'. */
export function defaultBase(chain) {
  const c = lc(chain), out = new Set();
  const pin = X402_USDC[c];
  if (pin?.address) out.add(`${c}:${lc(pin.address)}`);
  const t = TOKENS[c] || {};
  for (const sym of ['USDC', 'USDBC', 'USDT', 'DAI', 'USDG']) if (t[sym]) out.add(`${c}:${lc(t[sym][0])}`);
  return out;
}
export const BASE_OPTS = { defaults: defaultBase, chains: CHAIN_NAMES };

/** The reduce-only settings from `env`. Never throws: invalid values are in `errors` (the server refuses to start). */
export function loadReduceConfig(env = process.env) {
  const exits = parseExits(env.LEEWAY_REDUCE_EXITS, { chains: CHAIN_NAMES });
  const base = parseBase(env.LEEWAY_REDUCE_BASE, { chains: CHAIN_NAMES });
  // an invalid value fails closed: no exit at all, the default base
  const errors = [...exits.errors, ...base.errors];
  return { cfg: { exits: exits.errors.length ? { set: true, entries: new Map(), errors: [] } : exits, base: base.errors.length ? { set: false, assets: new Set(), errors: [] } : base }, errors };
}
const loaded = loadReduceConfig();
configErrors.push(...loaded.errors);
/** The settings as this process's environment and config file set them (before the owner state applied the anchored ones). */
export const reduceConfigured = Object.freeze({ ...loaded.cfg });
/** The settings in force (the owner state tightens them: applyReduceState). */
export const reduceConfig = { ...loaded.cfg };

/** Puts the owner state's reduce settings in force: the stricter of the anchored state `t` and this process's own. */
export function applyReduceState(t) {
  const eff = reduceStricter(reduceStateOf(reduceConfigured), t ?? null, BASE_OPTS);
  reduceConfig.exits = exitsOf(eff);
  reduceConfig.base = baseOf(eff);
  return reduceConfig;
}
/** Whether `token` ('native' or an address) is a base asset on `chain` with the settings in force. */
export function isBase(chain, token, cfg = reduceConfig) {
  const k = `${lc(chain)}:${lc(token)}`;
  return cfg.base?.set ? cfg.base.assets.has(k) : defaultBase(chain).has(k);
}
/** The settings in one line each (doctor, docs). */
export function reduceSummary(cfg = reduceConfig) {
  return { exits: cfg.exits?.set ? [...cfg.exits.entries.values()].length : 0, exits_text: formatExits(cfg.exits) || null, base: cfg.base?.set ? formatBase(cfg.base) : 'default (the known stablecoins of each chain)' };
}
/** How `b` (owner state form) is looser than `a`, as sentences (ownerstate.js looser). */
export const reduceLooserOf = (a, b) => reduceLooser(a, b, BASE_OPTS);
/** The stricter of `a` and `b` (owner state form) in every part (ownerstate.js stricterOf). */
export const reduceStricterOf = (a, b) => reduceStricter(a, b, BASE_OPTS);
/** The reduce settings as this process configures them, in the owner state's form (ownerstate.js stateWithKey). */
export const reduceStateConfigured = () => reduceStateOf(reduceConfigured);
export { intersectExits as intersectExitLists };

const canon = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(',')}}` : Array.isArray(v) ? `[${v.map(canon).join(',')}]` : JSON.stringify(typeof v === 'bigint' ? v.toString() : v ?? null));
/** The key that binds an exit verdict to the parameters the gate signs (execute.js gate). */
export const exitParamsKey = (params) => canon(params);

/**
 * After the simulation (execute.js guardCalls, executeTx): when `policy` is the reduce-only stop's deny and the action
 * had another decision before the stop, checks whether the calls are an exit. A valid exit gets that decision back, tagged
 * `reduceExit` (bound to `params`); anything else stays the stop's deny, with why it is not an exit. Never looser than the
 * decision before the stop: the layers after this one (strict contract calls, trading limits, the gate) apply as usual.
 */
export function reduceExitGate(policy, { chain, calls, sim, from, params }) {
  const pre = policy?.[PRE_STOP];
  if (!policy || policy.decision !== 'deny' || policy.stopped?.mode !== REDUCE_MODE || !pre) return policy;
  const facts = tradeFacts({ chain, calls, sim, cfg: tradingConfig });
  const v = exitVerdict(facts, { exits: reduceConfig.exits, isBase: (c, t) => isBase(c, t), from, maxLossPct: tradingConfig.maxLossPct ?? null, isRevoke: (c) => takesAway(chain, { to: c.to, data: c.data, value: c.valued ? '1' : '0' }), rotationCap: tradingConfig.active === true && tradingConfig.dailyLossUsd != null });
  if (!v.ok) {
    const { [PRE_STOP]: _drop, [PRE_VERDICT]: _v, ...rest } = policy;
    return { ...rest, reasons: [...policy.reasons, v.why] };
  }
  const note = `reduce-only stop: an exit (${v.kind}: ${v.entries.slice(0, 3).join(', ')}) on the owner's exit list, $${v.inUsd.toFixed(2)} back to the wallet`;
  return { ...pre, reasons: [...(pre.reasons ?? []), note], reduceExit: { kind: v.kind, ...(v.rotation && { rotation: true }), key: exitParamsKey(params), stop: policy.stopped.seq, calls: calls.map((c) => ({ to: lc(c.to), data: lc(c.data || '0x'), value: c.valueWei ?? c.value ?? 0 })) }, reduceStop: policy.stopped, [PRE_VERDICT]: policy[PRE_VERDICT] ?? 'DO_NOT_SIGN' };
}
/**
 * The simulation `sim` with the reduce-only exit check applied (execute.js, before the verdict is read): {sim, policy}.
 * An exit gets back the decision and the verdict it had before the stop; a refused one keeps the stop's deny with why it
 * is not an exit. Anything that is not a reduce-only stop's deny is returned as it is.
 */
export function reduceExitSim(sim, policy, args) {
  const p = reduceExitGate(policy, args);
  if (p === policy) return { sim, policy };
  return { sim: { ...sim, policy: p, ...(p.reduceExit && { verdict: p[PRE_VERDICT] }) }, policy: p };
}
/**
 * The trading settings an exit is checked with: the daily loss cap does not refuse it and pulls no stop (its loss is
 * recorded). A rotation (an exit that turns a token into another that is not a base asset, `rotation`) counts into the
 * daily loss cap, and crossing it pulls a full stop (L1).
 */
export function exitTradingCfg(cfg = tradingConfig, { rotation = false } = {}) {
  if (rotation) return { ...cfg, lossStop: 'full', overReduce: true };
  const c = { ...cfg, dailyLossUsd: null };
  c.active = !c.routers.all || !c.tokens.all || c.maxLossPct != null;
  return c;
}
