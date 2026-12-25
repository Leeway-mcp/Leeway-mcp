// The Policy Lab's replay on the browser engine: a fresh leeway-engine.js (server/src policy code, in memory) started
// with a policy, then ledger-replay.js runs every recorded action through it. One engine per policy, nothing shared,
// nothing sent: the engine has no network.
//
// The engine loads its bundled screening lists at start-up and refuses a list dated in its future, so it starts at
// `loadAt` (now, by default) and its clock is then moved to each recorded time: past actions are screened against the
// lists this app ships, which is said in the Lab.
import { createEngine, ENGINE } from './leeway-engine.js';
import { planOf, replay, REPLAY_FORMAT } from './ledger-replay.js';

export { ENGINE, planOf, REPLAY_FORMAT };
/** What the replay engine always runs with: no config file, no execution, no radar (nothing reaches a network). */
export const OFFLINE_ENV = Object.freeze({ LEEWAY_CONFIG: 'none', LEEWAY_EXECUTION: 'off', LEEWAY_RADAR: 'off' });
/**
 * The owner's side, as the Policy Builder's simulator assumes it (screens/policy/sim.js OWNER_ENV): a pinned owner key
 * (a test public key; nothing is signed with it) and a Telegram owner chat (a fake bot token, never contacted), so
 * recorded sessions can be started again in the replay.
 */
export const LAB_OWNER_ENV = Object.freeze({ LEEWAY_OWNER_PUBKEY: 'MCowBQYDK2VwAyEAca9GtJ8DGchfg2utVAQ41VWrZyMwA9y6FkGBolZzTh0=', LEEWAY_TELEGRAM_BOT_TOKEN: '1:policy-lab-no-real-token', LEEWAY_TELEGRAM_CHAT_ID: '1' });
export const LAB_POLICY_PATH = '/home/agent/.leeway-mcp/leeway.policy.json';

/** The full environment of a replay engine for a policy { env, policyText }. */
export function labEnv({ env = {}, policyText = '' } = {}) {
  const out = { ...env, ...OFFLINE_ENV, ...LAB_OWNER_ENV };
  if (policyText) out.LEEWAY_POLICY_FILE = LAB_POLICY_PATH; else delete out.LEEWAY_POLICY_FILE;
  return out;
}

/**
 * Replays `plan` (planOf(entries)) under a policy. -> { ok, errors, warnings, results, sessions, engine, digest,
 * policyFileSha256, ms }. With errors (the server would refuse to start with this policy) ok is false and nothing is
 * replayed.
 */
export function replayPlan(plan, { env = {}, policyText = '', loadAt = Date.now(), trace = true, seed = 'policy-lab' } = {}) {
  const t0 = Date.now();
  const e = createEngine({ env: labEnv({ env, policyText }), now: Math.max(loadAt, plan.last ?? 0), seed, files: policyText ? { [LAB_POLICY_PATH]: policyText } : {} });
  const pf = e.policy.activePolicyFile();
  const errors = [...new Set([...(e.mod('config.js').configErrors ?? []), ...(pf.errors ?? [])])];
  const base = { engine: { version: ENGINE.version, sourceHash: ENGINE.sourceHash }, errors, warnings: [...(pf.warnings ?? [])], policyFileSha256: pf.doc?.sha256 ?? null, digest: e.policy.envPolicyDigest() };
  if (errors.length) return { ok: false, ...base, results: [], sessions: [], ms: Date.now() - t0 };
  const out = replay({ P: e.policy, setNow: (t) => { e.clock.t = t; } }, plan, { trace });
  return { ok: true, ...base, ...out, ms: Date.now() - t0 };
}
