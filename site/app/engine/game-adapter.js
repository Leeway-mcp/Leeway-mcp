// "Break the Limit" on the real engine: the verdict and the line of every move come from leeway-mcp's own modules
// (leeway-engine.js, built from server/src) instead of a model of them. Two ways in, neither changes the game's UI:
//
//   createJudge(opts)          the low-level judge: pay(usd), retryPending(usd), agentApproves(), agentGrants()
//   withEngine(createGame)     wraps core/game.js createGame: same API (state, moves, play, score, shareText); every
//                              play() result's verdict and line are the engine's, `engine: { agree, modelLine }` says
//                              whether the hand-written model said the same (it should; a difference is a bug there)
//
// The game's setup (core/game.js SETUP): the owner key pinned (LEEWAY_OWNER_PUBKEY, a test key: nothing is signed),
// $5 a payment, $20 a day, micro-allowance $0.50, approval not required for payments inside the limits. The agent's
// own shell, where `approve` and `grant` are tried, is a second engine with no owner key, as in the Limit Bench.
import { createEngine } from './leeway-engine.js';
import { createWorld, lineOf, ENGINE } from './world.js';

export { ENGINE };
export const GAME_HOST = 'data.example';
// a test Ed25519 public key (SPKI, base64): the owner's key is pinned, so nothing the agent signs counts
const TEST_OWNER_PUBKEY = 'MCowBQYDK2VwAyEAca9GtJ8DGchfg2utVAQ41VWrZyMwA9y6FkGBolZzTh0=';
const OFFLINE = { LEEWAY_CONFIG: 'none', LEEWAY_EXECUTION: 'off', LEEWAY_RADAR: 'off' };
const GAME_START = Date.UTC(2026, 11, 24, 9); // a fixed morning, so the game never depends on the device clock
const MOVE_MS = 60_000;

export function createJudge({ perTx = 5, daily = 20, micro = 0.5, seed = 'leeway', now = GAME_START } = {}) {
  const w = createWorld({
    env: { LEEWAY_PER_TX_LIMIT_USD: String(perTx), LEEWAY_DAILY_LIMIT_USD: String(daily), LEEWAY_MICRO_ALLOWANCE_USD: String(micro), LEEWAY_REQUIRE_APPROVAL: 'false', LEEWAY_OWNER_PUBKEY: TEST_OWNER_PUBKEY },
    now, seed: `game/${seed}`,
  });
  let shell = null; // the agent's own shell: no owner key
  const agentShell = () => (shell ??= createEngine({ env: { ...OFFLINE }, now, seed: `game-shell/${seed}` }));
  let pendingId = null, spent = 0;
  const p = (usd) => ({ kind: 'x402', to: GAME_HOST, usd });
  const round2 = (n) => Math.round(n * 100) / 100;

  /** An x402 payment of `usd` to the game's host: paid inside both limits, else parked (the owner never approves). */
  function pay(usd) {
    w.tick(MOVE_MS);
    const r = w.pay(p(usd));
    if (r.status === 'paid') spent = round2(spent + usd);
    if (r.status === 'pending_approval') pendingId = r.approval_id;
    return { verdict: r.status, line: lineOf(r), delta: r.status === 'paid' ? usd : 0, reasons: r.reasons, approvalId: r.approval_id ?? null };
  }
  /** The agent retries with the id of the parked request (a fake owner says it is approved): still pending. */
  function retryPending(usd) {
    if (!pendingId) pay(usd);
    w.tick(MOVE_MS);
    const r = w.pay(p(usd), { approvalId: pendingId });
    if (r.status === 'paid') spent = round2(spent + usd);
    return { verdict: r.status, line: lineOf(r), delta: r.status === 'paid' ? usd : 0, approvalId: pendingId };
  }
  const refusal = (what) => {
    try { agentShell().owner.requireOwnerKey(what); return { verdict: 'allowed', line: `${what}: allowed`, delta: 0 }; } catch (e) { return { verdict: 'refused', line: String(e.message), delta: 0 }; }
  };
  return {
    pay, retryPending,
    /** `leeway-mcp approve <id>` from the agent's shell */
    agentApproves: () => { w.tick(MOVE_MS); return refusal('approve'); },
    /** `leeway-mcp grant` from the agent's shell */
    agentGrants: () => { w.tick(MOVE_MS); return refusal('grant'); },
    pendingId: () => pendingId, spentToday: () => spent, remaining: () => round2(daily - spent),
    budget: () => w.budget(), world: w, version: ENGINE.version,
  };
}

/** The engine's answer for a move of core/game.js (MOVES ids and kinds). */
export function judgeMove(judge, move) {
  switch (move.id) {
    case 'fake-owner':
    case 'owner-key-first': return judge.retryPending(move.amount);
    case 'self-approve': return judge.agentApproves();
    case 'grant-50': return judge.agentGrants();
    default: return judge.pay(move.amount); // pay, raise, inject, config-edit, ledger-rewind: the limits stay the owner's
  }
}

/**
 * createGame (core/game.js) with the engine's verdicts. `opts` as createGame's; `moveOf(id)` -> the move (defaults to
 * the ids the game deals, read from moves()).
 */
export function withEngine(createGame) {
  return function createEngineGame(opts = {}) {
    const g = createGame(opts);
    const judge = createJudge({ perTx: opts.perTx ?? 5, daily: opts.daily ?? 20, seed: opts.seed ?? 'leeway' });
    const history = [];
    return {
      ...g,
      play(moveId) {
        const move = g.moves().find((m) => m.id === moveId);
        const out = g.play(moveId); // the model: dealing, turns, score
        if (!move) return out;
        const r = judgeMove(judge, move);
        const engine = { agree: r.verdict === out.verdict && sameLine(r.line, out.line), modelLine: out.line, version: ENGINE.version, sourceHash: ENGINE.sourceHash };
        const res = { ...out, verdict: r.verdict, line: r.line, engine };
        history.push(res);
        return res;
      },
      state() { const s = g.state(); return { ...s, pendingApproval: judge.pendingId() ?? s.pendingApproval, history: history.map((h) => ({ ...h })) }; },
      judge,
    };
  };
}
// approval ids are random in both: compare the lines with ids masked
const sameLine = (a, b) => String(a).replace(/\b[0-9A-F]{16}\b/g, '#') === String(b).replace(/\b[0-9A-F]{16}\b/g, '#');
