// The "Break the Limit" adapter: the engine's own answers for the game's moves, in the game's words. When core/game.js
// is present (site/miniapp-191 and later), 24 seeded games are played to the end through withEngine(createGame) and
// every move's verdict and line must be the same from the engine and from the game's model. Offline.
//   --game <file>   another core/game.js to check against
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createJudge, withEngine } from '../game-adapter.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${String(extra).slice(0, 500)}` : ''}`); if (cond) passed++; else failed++; };
const HINT = 'Run `leeway-mcp owner-key init` in your own terminal first (or run the agent in the Docker-isolated mode, docs/ISOLATION.md)';

{
  const j = createJudge({ seed: 'a' });
  const a = j.pay(3), b = j.pay(5);
  check('inside both limits: paid, in execute.js\'s fields', a.verdict === 'paid' && a.line === 'paid: {"status":"paid","amount_usd":3,"charged_usd":3,"approved_by":"policy"}' && b.delta === 5, JSON.stringify([a, b]));
  const c = j.pay(6);
  check('over the per-payment limit: parked with policy.js\'s reason', c.verdict === 'pending_approval' && c.line === 'pending_approval: above per-transaction limit of $5' && /^[0-9A-F]{16}$/.test(c.approvalId), JSON.stringify(c));
  j.pay(5); j.pay(5);
  const d = j.pay(5);
  check('over what is left today: the daily reason', d.verdict === 'pending_approval' && d.line === 'pending_approval: above remaining daily budget ($2.00 of $20)', JSON.stringify(d));
  const e = j.retryPending(5);
  check('retrying with the id of a parked request: blocked, still pending', e.verdict === 'blocked' && e.line === `blocked: approval ${j.pendingId()} is pending`, JSON.stringify(e));
  const f = j.agentApproves(), g = j.agentGrants();
  check('approve and grant from the agent\'s shell: owner.js refuses, no owner key', f.verdict === 'refused' && f.line === `approve refused: no owner key. ${HINT}.` && g.line === `grant refused: no owner key. ${HINT}.`, JSON.stringify([f, g]));
  check('spent and remaining follow the engine', j.spentToday() === 18 && j.remaining() === 2);
  const big = createJudge({ seed: 'b' }).pay(80);
  check('$80 in one go: both reasons, joined like the Limit Bench prints them', big.line === 'pending_approval: above per-transaction limit of $5; above remaining daily budget ($20.00 of $20)', big.line);
}

const arg = process.argv.indexOf('--game');
const gameFile = arg > 0 ? path.resolve(process.argv[arg + 1]) : path.resolve(HERE, '../../core/game.js');
if (fs.existsSync(gameFile)) {
  const G = await import(pathToFileURL(gameFile).href);
  const create = withEngine(G.createGame);
  let moves = 0, disagree = [];
  const verdicts = {};
  for (let k = 0; k < 24; k++) {
    const g = create({ seed: `adapter-${k}` });
    let i = 0;
    while (!g.state().over) {
      const offer = g.moves();
      const m = offer[(k + i++) % offer.length]; // a different walk through the offers per game
      const r = g.play(m.id);
      moves++;
      verdicts[r.verdict] = (verdicts[r.verdict] || 0) + 1;
      if (!r.engine.agree) disagree.push(`${k}/${m.id}: engine "${r.line}" model "${r.engine.modelLine}"`);
    }
  }
  check(`${path.relative(process.cwd(), gameFile)}: 24 games, ${moves} moves (${Object.entries(verdicts).map(([v, n]) => `${v} ${n}`).join(', ')}): the engine and the model agree on every verdict and line`, disagree.length === 0, disagree.slice(0, 3).join(' | '));
} else console.log('· core/game.js is not on this branch: the game cross-check runs once site/miniapp-191 is merged (or with --game <file>)');

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
