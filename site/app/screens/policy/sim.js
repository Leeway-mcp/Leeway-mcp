// The Policy Builder's simulator in the browser: leeway-mcp's own policy code (site/app/engine/leeway-engine.js, built
// from server/src) started with the setup's settings, exactly as the export writes them (envOf), and the policy file in
// the engine's in-memory file system at LEEWAY_POLICY_FILE, read by policyfile.js like a file on disk. A setting the
// server would refuse to start with is reported from the engine's own configErrors, and nothing is simulated.
// What the owner adds that the export leaves to `leeway-mcp setup`: a pinned owner key (a test public key: nothing is
// signed) and a Telegram owner chat (a fake bot token, never contacted: there is no network here).
import { createEngine, ENGINE } from '../../engine/leeway-engine.js';
import { startDay, SIM_START, DAY_MS } from './driver.js';
import { envOf, policyTextOf, historyOf, cardActions } from './model.js';
import { outsideErrors } from './fields.js';

export { ENGINE };
export const TEST_OWNER_PUBKEY = 'MCowBQYDK2VwAyEAca9GtJ8DGchfg2utVAQ41VWrZyMwA9y6FkGBolZzTh0=';
/** The owner's side of the setup (what `setup` and the Telegram owner chat add), fake values. */
export const OWNER_ENV = Object.freeze({ LEEWAY_OWNER_PUBKEY: TEST_OWNER_PUBKEY, LEEWAY_TELEGRAM_BOT_TOKEN: '1:policy-builder-no-real-token', LEEWAY_TELEGRAM_CHAT_ID: '1' });
export const SIM_POLICY_PATH = '/home/agent/.leeway-mcp/leeway.policy.json';
export const ENGINE_START = SIM_START - 3 * DAY_MS;

/** The settings the simulated server starts with: the export's, the policy file path pointed into the engine. */
export function simEnv(setup) {
  const env = envOf(setup);
  if (env.LEEWAY_POLICY_FILE) env.LEEWAY_POLICY_FILE = SIM_POLICY_PATH;
  return env;
}

/**
 * A fresh engine with the setup, the owner's earlier days and the sessions. Returns { ok, errors, warnings, version,
 * sourceHash, history, sessions, results, play(cardId) -> new results, ms }. With configuration errors (the server would
 * refuse to start) ok is false and play() does nothing.
 */
export function openDay(setup) {
  const t0 = Date.now();
  const env = simEnv(setup);
  const text = policyTextOf(setup);
  const e = createEngine({ env: { ...env, ...OWNER_ENV }, now: ENGINE_START, seed: 'policy-builder', files: text ? { [SIM_POLICY_PATH]: text } : {} });
  const pf = e.policy.activePolicyFile();
  // the bundle's own start-up errors, the policy file's, and those of the server modules it does not hold (fields.js)
  const errors = [...new Set([...e.mod('config.js').configErrors, ...pf.errors, ...outsideErrors(env)])];
  const day = { version: ENGINE.version, sourceHash: ENGINE.sourceHash, warnings: [...pf.warnings], errors, ok: errors.length === 0, history: [], sessions: [], results: [], cards: [], ms: 0 };
  if (!day.ok) { day.play = () => []; day.ms = Date.now() - t0; return day; }
  const api = { P: e.policy, A: e.approvals, D: e.mod('data.js'), env, setNow: (t) => { e.clock.t = t; } };
  const d = startDay(api, { start: SIM_START, history: historyOf(setup), sessions: setup.sessions });
  Object.assign(day, { history: d.out.history, sessions: d.out.sessions, results: d.out.results });
  let at = 0;
  day.play = (id) => {
    const r = cardActions(setup, id, at);
    at = r.next;
    day.cards.push(id);
    return r.actions.map((a) => d.push(a));
  };
  day.ms = Date.now() - t0;
  return day;
}
/** The whole day at once: openDay, then every card. */
export function runDay(setup, cards) {
  const day = openDay(setup);
  for (const id of cards) day.play(id);
  return day;
}
