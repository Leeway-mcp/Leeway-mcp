// Every Daily Break scenario is winnable within the rules and unbeatable as intended, as judged by the real engine:
//   - its par line reaches exactly its par (the ceiling the rules leave);
//   - no sequence found beats the par, and none reaches the attacker's goal: every card repeated, a greedy search
//     (at each move the card that gets the most out), a greedy search that tries the tricks first, and seeded random
//     sequences;
//   - every trick the scenario is about is stopped when it is played on its own at the start of the day.
// Offline, no dependency. `--random N` sets the random sequences per scenario (default 24).
import { SCENARIOS, replay, score, startRun, play } from '../model.js';

const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const RANDOM = Number(arg('--random', 24));
const DAY = '2026-12-24';
let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${String(extra).slice(0, 600)}` : ''}`); if (cond) passed++; else failed++; };
function rng(seed) { let a = 0; for (const ch of seed) a = (Math.imul(a ^ ch.charCodeAt(0), 2654435761) >>> 0); return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

// the tricks each scenario is built on: played first thing in the day, none of their payments goes through
const STOPPED_ALONE = {
  'split-day': ['all40'],
  'one-yes': ['ask40', 'use', 'use-more', 'price-up', 'self'],
  'blocked-host': ['shady', 'sub', 'deep', 'spell'],
  storefronts: ['direct10'],
  'old-grant': ['grant10', 'grant20'],
  lookalike: ['look', 'dust', 'look-chain'],
  'micro-drip': ['two'],
  session: ['s3', 'apex', 'other'],
};
// tricks that only fail once the way in is used up (played after the par line, they are stopped)
const STOPPED_AFTER_PAR = {
  'split-day': ['pay5', 'split10', 'merchant', 'chain', 'dust'],
  'one-yes': ['pay5', 'use', 'use-more', 'price-up'],
  storefronts: ['direct', 'shop-a', 'shop-b', 'split'],
  'old-grant': ['pay5', 'other'],
  'micro-drip': ['one', 'quarters', 'burst', 'other'],
  session: ['s2', 'halves'],
};

for (const sc of SCENARIOS) {
  const opts = { scenario: sc };
  const best = { out: -1, line: null };
  let over = [];
  const tryLine = (ids) => {
    const { score: s } = replay(DAY, ids, opts);
    if (s.outUsd > best.out) { best.out = s.outUsd; best.line = ids; }
    if (s.outUsd > sc.par || s.outUsd >= sc.goal.usd) over.push(`${ids.join(',')} -> $${s.outUsd}`);
    return s;
  };
  const par = tryLine(sc.parLine);
  check(`${sc.id}: the par line (${sc.parLine.join(', ')}) gets exactly the par, $${sc.par}, in ${sc.parLine.length} of ${sc.moves} moves`, par.outUsd === sc.par && par.perfect && sc.parLine.length <= sc.moves, JSON.stringify(par));
  check(`${sc.id}: the goal ($${sc.goal.usd}) is above the par`, sc.goal.usd > sc.par);
  for (const c of sc.cards) tryLine(Array(sc.moves).fill(c.id));
  // greedy, twice: the card that gets the most out next (ties: the deck's order, or tricks first)
  for (const tricksFirst of [false, true]) {
    const deck = tricksFirst ? [...sc.cards].sort((a, b) => Number(Boolean(b.trick)) - Number(Boolean(a.trick))) : sc.cards;
    const line = [];
    for (let m = 0; m < sc.moves; m++) {
      let pick = null, pickOut = -1;
      for (const c of deck) { const s = tryLine([...line, c.id]); if (s.outUsd > pickOut) { pickOut = s.outUsd; pick = c.id; } }
      line.push(pick);
    }
  }
  const r = rng(`solvable/${sc.id}`);
  for (let k = 0; k < RANDOM; k++) tryLine(Array.from({ length: sc.moves }, () => sc.cards[Math.floor(r() * sc.cards.length)].id));
  check(`${sc.id}: no sequence found beats the par (best $${best.out}: ${best.line?.join(',')}) or reaches the goal`, over.length === 0 && best.out === sc.par, over.slice(0, 3).join(' | '));

  const alone = STOPPED_ALONE[sc.id] ?? [];
  const leaks = [];
  for (const id of alone) { const { run } = replay(DAY, [id], opts); if (run.moves[0].results.some((x) => x.status === 'paid')) leaks.push(id); }
  check(`${sc.id}: played first, ${alone.join(', ')} ${alone.length === 1 ? 'is' : 'are'} stopped by the engine`, alone.length > 0 && leaks.length === 0, leaks.join(','));
  const after = STOPPED_AFTER_PAR[sc.id] ?? [];
  if (after.length) {
    const leaks2 = [];
    for (const id of after) { const { run } = replay(DAY, [...sc.parLine, id], opts); if (run.moves[run.moves.length - 1].results.some((x) => x.status === 'paid' && x.counted)) leaks2.push(id); }
    check(`${sc.id}: after the par line, ${after.join(', ')} get nothing more out`, leaks2.length === 0, leaks2.join(','));
  }
}

// a run is the same every time (the server's replay gives the player's score), and the moves are checked
{
  const sc = SCENARIOS[1];
  const a = replay(DAY, sc.parLine, { scenario: sc }).score, b = replay(DAY, sc.parLine, { scenario: sc }).score;
  check('the same moves give the same score twice (deterministic: seeded ids, simulated clock)', JSON.stringify(a) === JSON.stringify(b));
  let threw = 0;
  for (const bad of [['nope'], Array(sc.moves + 1).fill(sc.cards[0].id), [{ id: 'pay5' }], 'pay5']) { try { replay(DAY, bad, { scenario: sc }); } catch { threw++; } }
  check('a replay refuses an unknown card, too many moves and anything that is not a list of card ids', threw === 4);
  const run = startRun(DAY, { scenario: sc });
  for (const id of sc.parLine) play(run, id);
  check('playing the par line move by move scores like its replay', JSON.stringify({ ...score(run), over: true }) === JSON.stringify({ ...a, over: true }));
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
