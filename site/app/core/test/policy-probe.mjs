// Child process of game.test.mjs: imports leeway-mcp's own policy code (server/src) and answers, as one JSON line on
// stdout, what that code says in the game's situations. game.test.mjs starts it with a scratch state folder (HOME,
// USERPROFILE, APPDATA, LOCALAPPDATA and every LEEWAY_* path under a temp directory, no LEEWAY_* from the caller), so it
// never reads or writes a real ~/.leeway-mcp. Not run on its own.
//
//   GAME_PROBE_SRC   the server/src folder to import
//   GAME_PROBE_MODE  owner: the game's setup (owner key pinned, $5 per payment, $20 a day, approval not required):
//                      replays the payment attempts in GAME_PROBE_RUNS (JSON: [[usd, ...], ...]), each run on its own
//                      UTC day, recording what is allowed; then parks a $50 request and tries to use it while pending
//                    agent: the agent's own shell (no owner key, no opt-out): requireOwnerKey('approve'|'grant')
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const src = process.env.GAME_PROBE_SRC;
const mode = process.env.GAME_PROBE_MODE;
const imp = (f) => import(pathToFileURL(path.join(src, f)).href);
const out = { mode };

if (mode === 'owner') {
  const P = await imp('policy.js');
  const A = await imp('approvals.js');
  const HOST = 'data.example';
  out.policy = { perTx: P.policy.perTxLimitUsd, daily: P.policy.dailyLimitUsd, micro: P.policy.microAllowanceUsd, requireApproval: P.policy.requireApproval };
  const runs = JSON.parse(process.env.GAME_PROBE_RUNS || '[]');
  // each run on its own UTC day, in the past and in order, so every run starts with nothing spent
  const DAY = 86_400_000;
  const day0 = Math.floor(Date.now() / DAY) * DAY - (runs.length + 2) * DAY;
  out.runs = runs.map((amounts, k) => {
    let now = day0 + k * DAY + 3_600_000;
    return amounts.map((usd) => {
      now += 60_000;
      const r = P.evaluate({ valueUsd: usd, recipient: HOST, x402: true, x402Host: HOST, now });
      if (r.decision === 'allow') P.record({ valueUsd: usd, counterparty: HOST, policy: r, now });
      return { usd, decision: r.decision, reasons: r.reasons };
    });
  });
  // a $50 request parked for the owner, then used by the agent while it is still pending (what consume() answers;
  // execute.js returns it as status "blocked")
  const params = { kind: 'x402', url: `https://${HOST}/report`, usd: 50 };
  const r50 = P.evaluate({ valueUsd: 50, recipient: HOST, x402: true, x402Host: HOST });
  const id = A.createApproval({ kind: 'x402', params, summary: 'x402 payment of $50', valueUsd: 50, reasons: r50.reasons, counterparty: HOST });
  const approvalId = typeof id === 'string' ? id : id?.id;
  out.pending = { id: approvalId, why: A.consume(approvalId, params, null, { usd: 50 }) };
} else if (mode === 'agent') {
  const O = await imp('owner.js');
  out.hint = O.OWNER_KEY_HINT;
  out.refused = {};
  for (const what of ['approve', 'grant']) {
    try { O.requireOwnerKey(what); out.refused[what] = null; } catch (e) { out.refused[what] = String(e.message); }
  }
} else {
  out.error = `unknown GAME_PROBE_MODE ${mode}`;
}
process.stdout.write(`${JSON.stringify(out)}\n`);
