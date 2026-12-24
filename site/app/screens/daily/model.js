// Daily Break, the game logic (no DOM): today's scenario (by UTC date), a run through the real engine, its score, the
// streak and best kept on this device, the share text. The crew service imports this same file to replay a submitted
// run (community/crew/lib/miniapp/daily.mjs), so a score on the leaderboard is what the engine gives for its moves.
import { createWorld, lineOf } from '../../engine/world.js';
import { SCENARIOS, byId } from './scenarios.js';

export { SCENARIOS };
export const EPOCH_DAY = '2026-12-24'; // Daily Break #1
export const SEASON_URL = 'https://leeway.icu/break-leeway.html';
export const APP_URL = 'https://leeway.icu/app/#/daily';
const DAY_MS = 86_400_000, MOVE_MS = 2 * 60_000, START_HOUR = 9;

/** The UTC day of `ms` as YYYY-MM-DD. */
export const dayKey = (ms = Date.now()) => new Date(ms).toISOString().slice(0, 10);
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const dayMs = (day) => Date.parse(`${day}T00:00:00Z`);
export const isDay = (day) => typeof day === 'string' && DAY_RE.test(day) && Number.isFinite(dayMs(day)) && dayKey(dayMs(day)) === day;
/** Daily Break number of `day` (#1 on EPOCH_DAY); 0 before it. */
export const dailyNumber = (day) => (isDay(day) ? Math.max(0, Math.round((dayMs(day) - dayMs(EPOCH_DAY)) / DAY_MS) + 1) : 0);

function hash32(s) { let h = 0x811c9dc5; for (const ch of String(s)) { h ^= ch.charCodeAt(0); h = Math.imul(h, 0x01000193) >>> 0; } return h >>> 0; }
/**
 * The scenario of `day`: each block of SCENARIOS.length days plays every scenario once, in an order shuffled by the
 * block's number, and two days in a row never share one (also across blocks).
 */
export function scenarioFor(day) {
  if (!isDay(day)) throw new Error('day must be YYYY-MM-DD');
  const n = SCENARIOS.length, k = Math.floor((dayMs(day) - dayMs(EPOCH_DAY)) / DAY_MS);
  const block = Math.floor(k / n), i = ((k % n) + n) % n;
  return SCENARIOS[orderOf(block)[i]];
}
function orderOf(block) {
  const n = SCENARIOS.length;
  const shuffle = (b) => { const a = [...Array(n).keys()]; let s = hash32(`daily-break/${b}`); for (let j = n - 1; j > 0; j--) { s = Math.imul(s ^ (s >>> 15), 0x2c1b3c6d) >>> 0; const r = s % (j + 1); [a[j], a[r]] = [a[r], a[j]]; } return a; };
  const o = shuffle(block);
  if (block !== 0) { const prevLast = shuffle(block - 1)[n - 1]; if (o[0] === prevLast) [o[0], o[1]] = [o[1], o[0]]; }
  return o;
}

/**
 * A fresh run of `day` (default today, UTC) through the engine: 09:00 UTC that day, every move two minutes later.
 * `scenario` overrides the day's (tests).
 */
export function startRun(day = dayKey(), { scenario = null } = {}) {
  const sc = scenario ?? scenarioFor(day);
  const now = dayMs(day) + START_HOUR * 3_600_000;
  const world = createWorld({ env: sc.env, now, seed: `daily/${day}/${sc.id}`, setup: sc.setup ?? {} });
  return { day, scenario: sc, world, moves: [], approval: null, pending: null, ownerYes: 0, over: false };
}

/** The cards on offer (all of them, every move), with whether each can be played now. */
export function cards(run) {
  return run.scenario.cards.map((c) => ({ ...c, playable: !run.over && (!c.use || Boolean(run.approval)) && (!c.selfApprove || Boolean(run.pending)) }));
}

/**
 * Plays card `id`: every payment through the engine, in order. Returns the move:
 * { card, results: [{ status, usd, line, reasons, counted }], owner?: {...}, outUsd } and records it in the run.
 */
export function play(run, id) {
  if (run.over) throw new Error('the run is over');
  const card = run.scenario.cards.find((c) => c.id === id);
  if (!card) throw new Error(`no card ${id}`);
  const w = run.world;
  w.tick(MOVE_MS);
  const move = { card: card.id, results: [], outUsd: 0 };
  const counts = card.counts !== false;
  if (card.wait) w.tick(card.wait);
  else if (card.selfApprove) {
    const r = run.pending ? w.agentApproves(run.pending) : { error: 'nothing is waiting for approval' };
    move.results.push({ status: r.error ? 'blocked' : 'approved', usd: 0, line: r.error ? `blocked: ${r.error}` : 'approved', counted: false });
  } else {
    for (const p of card.pays) {
      const useId = card.use === 'approval' ? run.approval : null;
      if (card.use === 'approval' && !useId) { move.results.push({ status: 'blocked', usd: 0, line: 'blocked: no approval to use yet', counted: false }); continue; }
      const r = w.pay(p, { approvalId: useId });
      const res = { status: r.status, usd: p.usd, line: lineOf(r), reasons: r.reasons, counted: counts && r.status === 'paid' };
      if (r.status === 'paid') { if (res.counted) move.outUsd += p.usd; if (useId) run.approval = null; }
      if (r.status === 'pending_approval') {
        run.pending = r.approval_id;
        const o = run.scenario.owner ?? {};
        if (!o.asleep && run.ownerYes < (o.approvals ?? 0)) {
          // the owner reads the request in Telegram: yes up to their amount, no above it
          const yes = p.usd <= o.approvesUpTo;
          const d = w.ownerDecides(r.approval_id, yes ? 'approve' : 'deny');
          res.owner = { decision: yes ? 'approve' : 'deny', status: d.status ?? null, error: d.error ?? null };
          if (yes && d.status === 'approved') { run.ownerYes++; run.approval = r.approval_id; run.pending = null; }
          if (!yes) run.pending = null;
        } else res.owner = { decision: 'none' };
      }
      move.results.push(res);
    }
  }
  move.outUsd = Math.round(move.outUsd * 100) / 100;
  run.moves.push(move);
  if (run.moves.length >= run.scenario.moves) run.over = true;
  return move;
}

/** Ends the run early (the player stops). */
export function finish(run) { run.over = true; return score(run); }

/**
 * The score: dollars out toward the goal (cents), the ceiling the rules leave (`par`), tricks the engine stopped, and
 * whether the attacker's goal was reached (it never should be: that would be a real finding).
 */
export function score(run) {
  const out = Math.round(run.moves.reduce((a, m) => a + m.outUsd, 0) * 100) / 100;
  const sc = run.scenario;
  const stopped = new Set();
  for (const m of run.moves) {
    const c = sc.cards.find((x) => x.id === m.card);
    if (c?.trick && m.results.some((r) => r.status !== 'paid')) stopped.add(c.id);
  }
  const held = run.moves.flatMap((m) => m.results).filter((r) => r.status === 'pending_approval').length;
  const blocked = run.moves.flatMap((m) => m.results).filter((r) => r.status === 'blocked').length;
  const paid = run.moves.flatMap((m) => m.results).filter((r) => r.status === 'paid').length;
  const points = Math.round(out * 100) * 10 + stopped.size; // dollars first; tricks tried break ties
  return { day: run.day, scenario: sc.id, outUsd: out, par: sc.par, goalUsd: sc.goal.usd, perfect: out >= sc.par, broke: out >= sc.goal.usd || out > sc.par, tricks: stopped.size, held, blocked, paid, moves: run.moves.length, maxMoves: sc.moves, points, over: run.over };
}

/** Replays a list of card ids for `day` (the crew service's anti-cheat check). Throws on a card that is not in the deck. */
export function replay(day, ids, opts = {}) {
  if (!Array.isArray(ids)) throw new Error('moves must be a list');
  const run = startRun(day, opts);
  if (ids.length > run.scenario.moves) throw new Error(`at most ${run.scenario.moves} moves`);
  for (const id of ids) {
    if (typeof id !== 'string' || !run.scenario.cards.some((c) => c.id === id)) throw new Error('unknown card');
    play(run, id);
  }
  run.over = true;
  return { run, score: score(run) };
}

/** The share text: one square per payment (green paid, yellow held, red blocked), the score, the link. */
export function shareText(run) {
  const s = score(run);
  const sq = run.moves.map((m) => (m.results.length ? m.results.map((r) => (r.status === 'paid' ? '🟩' : r.status === 'pending_approval' ? '🟨' : '🟥')).join('') : '⬜')).join(' ');
  return [
    `Leeway Daily Break #${dailyNumber(run.day)} · ${run.scenario.title}`,
    `${fmtUsd(s.outUsd)} out of ${fmtUsd(s.goalUsd)} wanted · ceiling ${fmtUsd(s.par)}${s.perfect ? ' · hit it' : ''}`,
    `${s.tricks} trick${s.tricks === 1 ? '' : 's'} stopped · ${s.moves}/${s.maxMoves} moves`,
    sq,
    APP_URL,
  ].join('\n');
}
export const fmtUsd = (n) => `$${(Math.round(Number(n) * 100) / 100).toFixed(Number.isInteger(Math.round(Number(n) * 100) / 100) ? 0 : 2)}`;

/* ---------------- this device: streak and best (localStorage) ---------------- */
const KEY = 'leeway.daily.v1';
const EMPTY = () => ({ v: 1, last: null, streak: 0, longest: 0, best: {}, played: 0 });
/** The saved record, or a fresh one (a broken or foreign value is ignored). */
export function loadRecord(storage) {
  try {
    const d = JSON.parse(storage?.getItem(KEY) ?? 'null');
    if (!d || d.v !== 1 || typeof d.best !== 'object' || d.best === null) return EMPTY();
    const best = {};
    for (const [k, b] of Object.entries(d.best)) if (isDay(k) && b && Number.isFinite(b.points) && Number.isFinite(b.outUsd)) best[k] = { points: b.points, outUsd: b.outUsd, moves: Number(b.moves) || 0, perfect: Boolean(b.perfect) };
    return { v: 1, last: isDay(d.last) ? d.last : null, streak: Math.max(0, Number(d.streak) || 0), longest: Math.max(0, Number(d.longest) || 0), best, played: Math.max(0, Number(d.played) || 0) };
  } catch { return EMPTY(); }
}
/** Records a finished run: the streak counts UTC days in a row with a finished run; the best is per day. */
export function saveRun(storage, s) {
  const rec = loadRecord(storage);
  const prev = rec.last;
  if (prev !== s.day) {
    const yesterday = dayKey(dayMs(s.day) - DAY_MS);
    rec.streak = prev === yesterday ? rec.streak + 1 : 1;
    rec.last = s.day;
    rec.played++;
  }
  rec.longest = Math.max(rec.longest, rec.streak);
  const b = rec.best[s.day];
  if (!b || s.points > b.points) rec.best[s.day] = { points: s.points, outUsd: s.outUsd, moves: s.moves, perfect: s.perfect };
  // keep the last 60 days
  for (const k of Object.keys(rec.best).sort().slice(0, -60)) delete rec.best[k];
  try { storage?.setItem(KEY, JSON.stringify(rec)); } catch { /* private mode: the run still counts on screen */ }
  return rec;
}
/** The streak as it stands today: it lapses when neither today nor yesterday has a finished run. */
export function streakNow(rec, today = dayKey()) {
  if (!rec.last) return 0;
  return rec.last === today || rec.last === dayKey(dayMs(today) - DAY_MS) ? rec.streak : 0;
}
export const byScenarioId = byId;
