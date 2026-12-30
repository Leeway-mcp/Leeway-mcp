// Mini App: Daily Break routes (/app-api/daily/*). A run is scored HERE, never by the client: the browser sends the day
// and its list of card ids, and this module replays them through the same game model and the same bundled leeway-mcp
// engine the Mini App plays with (site/app/screens/daily/model.js -> site/app/engine/leeway-engine.js). A score the
// client claims is not even accepted as a field.
//
//   GET  /app-api/daily/today           { day, number, scenario: { id, title }, endsAt }
//   POST /app-api/daily/submit          { day, moves: [cardId, ...] } -> { score, rank, players, best }
//   GET  /app-api/daily/board[?day=]    { day, players, top: [{ rank, name, points, outUsd, moves, perfect, you }], you }
//
// Sessions: index.mjs runs auth.requireSession before any module route; `session.sub` (the Telegram id) keys a
// player's best, and it never leaves this module: the board shows a name derived from it with a keyed hash.
// Mount (server.mjs, one line): createMiniAppApi({ ..., modules: { daily: createDailyRoutes({ file: <data>/daily.json, secret }) } })
// Only node built-ins. Off (503 daily_off) when the game model cannot be loaded (site/ not next to community/).
import { createHmac, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { cleanStaleTemps, writeFileAtomic } from '../obs/atomic.mjs';

export const DAILY_LIMITS = Object.freeze({
  submitsPerMinute: 6, // a replay is ~0.1 s of engine work
  // replays not in the cache run one at a time, each after a turn of the event loop (a replay is 40-60 ms of synchronous
  // CPU, measured): a submit burst queues instead of freezing every other request; above replayQueueMax waiting the
  // submit gets 503 busy with Retry-After (about replayQueueMax x 50 ms of wait at most)
  replayQueueMax: 40, replayBusyRetryS: 3,
  maxMoves: 12, maxCardId: 24,
  daysKept: 14, playersPerDay: 100_000, boardTop: 20,
  graceMs: 30 * 60_000, // a run started before midnight UTC can still be sent for half an hour
  cacheEntries: 2000,
  // the sorted board is kept per day and rebuilt only after a change; on a big board (more than exactBoardMax players)
  // the top list may lag a burst of submits by up to boardStaleMs (a player's own rank is always exact)
  exactBoardMax: 2000, boardStaleMs: 1000,
});
const HERE = path.dirname(fileURLToPath(import.meta.url));
export const MODEL_PATH = path.resolve(HERE, '../../../../site/app/screens/daily/model.js');
const CARD_RE = /^[a-z0-9][a-z0-9-]{0,23}$/;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86_400_000;
const err = (status, error, message, headers) => ({ status, body: { error, message }, ...(headers ? { headers } : {}) });

/**
 * @param {object} [o]
 * @param {string} [o.file]          where the boards are kept (JSON, written atomically); memory only when omitted
 * @param {string} [o.secret]        key for the board names (CREW_MINIAPP_SESSION_SECRET is fine); random per process if omitted
 * @param {() => number} [o.now]
 * @param {() => Promise<object>} [o.loadModel]  the game model (default: import MODEL_PATH)
 * @param {(m: string) => void} [o.log]
 */
export function createDailyRoutes(o = {}) {
  const now = o.now || Date.now;
  const log = o.log || ((m) => console.log(`[crew] app-api daily: ${m}`));
  const secret = o.secret || randomBytes(32).toString('hex');
  const L = { ...DAILY_LIMITS, ...(o.limits || {}) };
  let model = null, modelErr = null;
  const modelReady = (o.loadModel || (() => import(pathToFileURL(MODEL_PATH).href)))()
    .then((m) => {
      model = m;
      // o.warm: one replay now, so the engine's first-run cost (~0.5 s of compiling, measured in the load test) is paid at
      // start and not by the first player, with every other request waiting behind it
      if (o.warm) { try { const d = m.dayKey(now()); const c = m.scenarioFor(d)?.cards?.[0]?.id; if (c) m.replay(d, [c]); } catch { /* a warm-up only */ } }
    })
    .catch((e) => { modelErr = e; log(`Daily Break off: the game model did not load (${String(e.message).slice(0, 120)})`); });

  // boards: { [day]: { [sub]: { points, outUsd, moves, perfect, tricks, at } } }
  let boards = Object.create(null);
  if (o.file) cleanStaleTemps(o.file);
  if (o.file) {
    try {
      const raw = JSON.parse(fs.readFileSync(o.file, 'utf8'));
      if (raw && raw.v === 1 && raw.boards && typeof raw.boards === 'object') {
        for (const [d, b] of Object.entries(raw.boards)) if (DAY_RE.test(d) && b && typeof b === 'object') boards[d] = Object.assign(Object.create(null), b);
      }
    } catch (e) { if (e.code !== 'ENOENT') log(`could not read ${path.basename(o.file)}: ${String(e.message).slice(0, 120)}; starting empty`); }
  }
  let dirty = false, saving = null;
  function save() {
    if (!o.file) return;
    dirty = true;
    if (saving) return;
    saving = setTimeout(() => {
      saving = null;
      if (!dirty) return;
      dirty = false;
      try { writeFileAtomic(o.file, JSON.stringify({ v: 1, boards }), { mode: 0o600 }); } catch (e) { dirty = true; log(`could not save the boards: ${String(e.message).slice(0, 120)}`); }
    }, o.saveDelayMs ?? 200);
    saving.unref?.();
  }
  function flush() { if (saving) { clearTimeout(saving); saving = null; } if (dirty && o.file) { dirty = false; writeFileAtomic(o.file, JSON.stringify({ v: 1, boards }), { mode: 0o600 }); } }
  function prune(today) {
    const keep = new Set(Array.from({ length: L.daysKept }, (_, i) => new Date(Date.parse(`${today}T00:00:00Z`) - i * DAY_MS).toISOString().slice(0, 10)));
    for (const d of Object.keys(boards)) if (!keep.has(d)) { delete boards[d]; delete ranked[d]; delete ver[d]; }
  }

  const hits = new Map();
  function limited(sub) {
    const t = now(); const xs = (hits.get(sub) || []).filter((x) => t - x < 60_000);
    if (xs.length >= L.submitsPerMinute) { hits.set(sub, xs); return Math.max(1, Math.ceil((60_000 - (t - xs[0])) / 1000)); }
    xs.push(t); hits.set(sub, xs);
    if (hits.size > 50_000) for (const [k, v] of hits) if (!v.length || t - v[v.length - 1] >= 60_000) hits.delete(k);
    return 0;
  }
  const cache = new Map();
  let chain = Promise.resolve(); let queued = 0; let refusedBusy = 0;
  const turn = () => new Promise((r) => setImmediate(r));
  /** The score of a run: from the cache, or from a queued replay. Returns null when the replay queue is full. */
  function scoreOf(day, moves) {
    const key = `${day}|${moves.join(',')}`;
    if (cache.has(key)) return Promise.resolve(cache.get(key));
    if (queued >= L.replayQueueMax) { refusedBusy++; return null; }
    queued++;
    const p = chain.then(turn).then(() => {
      try {
        if (cache.has(key)) return cache.get(key); // the same run was queued twice
        const { score } = model.replay(day, moves);
        if (cache.size >= L.cacheEntries) cache.delete(cache.keys().next().value);
        cache.set(key, score);
        return score;
      } finally { queued--; }
    });
    chain = p.catch(() => {});
    return p;
  }
  const nameOf = (sub) => `Agent ${createHmac('sha256', secret).update(`daily-name/${sub}`).digest('hex').slice(0, 4).toUpperCase()}`;
  const order = (a, b) => b[1].points - a[1].points || a[1].moves - b[1].moves || a[1].at - b[1].at;
  // sorted boards, rebuilt only after a change (every home screen reads the board: no sort per request)
  const ranked = Object.create(null); // day -> { ver, at, rows, pos: Map(sub -> index), players }
  const ver = Object.create(null); // day -> changes so far
  function sortedOf(day) {
    const b = boards[day]; const v = ver[day] || 0; const c = ranked[day];
    if (c && (c.ver === v || (c.players > L.exactBoardMax && now() - c.at < L.boardStaleMs))) return c;
    const rows = Object.entries(b).sort(order);
    const pos = new Map(); rows.forEach(([k], i) => pos.set(k, i));
    return (ranked[day] = { ver: v, at: now(), rows, pos, players: rows.length });
  }
  function rankIn(day, sub) {
    const b = boards[day];
    if (!b) return { rank: null, players: 0, rows: [] };
    const c = sortedOf(day);
    const e = sub == null ? undefined : b[sub];
    let rank = null;
    if (e && c.ver === (ver[day] || 0)) rank = c.pos.get(sub) + 1;
    else if (e) {
      // the cached order is a moment old: count who is ahead (the same order and tie-break as the sort)
      let ahead = 0; let before = true;
      for (const k in b) { if (k === sub) { before = false; continue; } const d = order([k, b[k]], [sub, e]); if (d < 0 || (d === 0 && before)) ahead++; }
      rank = ahead + 1;
    }
    return { rank, players: c.ver === (ver[day] || 0) ? c.players : Object.keys(b).length, rows: c.rows };
  }
  const row = (rank, sub, e, me) => ({ rank, name: nameOf(sub), points: e.points, outUsd: e.outUsd, moves: e.moves, perfect: e.perfect, you: sub === me });
  const today = () => model.dayKey(now());

  async function route({ method, path: sub = '', session, body, query }) {
    await modelReady;
    if (!model) return err(503, 'daily_off', 'Daily Break is not available right now.');
    if (!session?.sub) return err(401, 'no_session', 'Please sign in again.');
    const me = String(session.sub);
    if (sub === 'today') {
      if (method !== 'GET') return err(405, 'method', 'Method not allowed.');
      const day = today(), sc = model.scenarioFor(day);
      return { status: 200, body: { ok: true, day, number: model.dailyNumber(day), scenario: { id: sc.id, title: sc.title }, endsAt: Date.parse(`${day}T00:00:00Z`) + DAY_MS } };
    }
    if (sub === 'board') {
      if (method !== 'GET') return err(405, 'method', 'Method not allowed.');
      const day = query?.get?.('day') || today();
      if (!model.isDay(day)) return err(400, 'bad_day', 'Bad day.');
      const { rank, players, rows } = rankIn(day, me);
      const top = rows.slice(0, L.boardTop).map(([k, e], i) => row(i + 1, k, e, me));
      const mine = rank ? row(rank, me, boards[day][me], me) : null;
      return { status: 200, body: { ok: true, day, players, top, you: mine } };
    }
    if (sub === 'submit') {
      if (method !== 'POST') return err(405, 'method', 'Method not allowed.');
      if (!body || typeof body !== 'object' || Array.isArray(body)) return err(400, 'bad_json', 'Send a JSON object.');
      for (const k of Object.keys(body)) if (k !== 'day' && k !== 'moves') return err(400, 'bad_field', `Unknown field "${String(k).slice(0, 30)}".`);
      const { day, moves } = body;
      if (typeof day !== 'string' || !model.isDay(day)) return err(400, 'bad_day', 'Bad day.');
      const t = now(), td = model.dayKey(t), yd = model.dayKey(t - DAY_MS);
      const open = day === td || (day === yd && t - Date.parse(`${td}T00:00:00Z`) < L.graceMs);
      if (!open) return err(409, 'day_closed', day > td ? 'That day has not started yet.' : 'That day is over. Play today\'s Daily Break.');
      if (!Array.isArray(moves) || moves.length === 0 || moves.length > L.maxMoves || !moves.every((m) => typeof m === 'string' && CARD_RE.test(m))) return err(400, 'bad_moves', 'Send the moves as a list of card ids.');
      const wait = limited(me);
      if (wait) return err(429, 'rate_limited', 'Too many runs sent. Please wait a minute.', { 'retry-after': String(wait) });
      const pending = scoreOf(day, moves);
      if (!pending) return err(503, 'busy', 'Many runs are being checked right now. Please send it again in a few seconds.', { 'retry-after': String(L.replayBusyRetryS) });
      let score;
      try { score = await pending; } catch (e) { return err(400, 'bad_moves', String(e.message).slice(0, 80)); }
      if (score.broke) log(`a run went past the ceiling on ${day} (${score.scenario}): look at it`); // a real finding, never expected
      const b = boards[day] || (boards[day] = Object.create(null));
      const prev = b[me];
      let best = false;
      if (!prev && Object.keys(b).length >= L.playersPerDay) return err(503, 'busy', 'The board is full for today.');
      if (!prev || score.points > prev.points || (score.points === prev.points && score.moves < prev.moves)) {
        b[me] = { points: score.points, outUsd: score.outUsd, moves: score.moves, perfect: score.perfect, tricks: score.tricks, at: t };
        ver[day] = (ver[day] || 0) + 1;
        best = true;
        prune(td);
        save();
      }
      const { rank, players } = rankIn(day, me);
      return { status: 200, body: { ok: true, score, best, rank, players } };
    }
    return err(404, 'not_found', 'Not found.');
  }
  /**
   * Read-only, for the weekly digest (lib/digest): what one player did on the `days` UTC days up to `at` (today
   * included), from the boards this module keeps (DAILY_LIMITS.daysKept). Never writes, never needs the game model.
   * -> { days: [{ day, rank, players, points, perfect }], played, bestRank, streak, streakCapped }
   * streak: consecutive days played up to today, or up to yesterday while today is not played yet.
   */
  function statsFor(sub, { days = 7, at = now() } = {}) {
    const me = String(sub ?? '');
    const n = Math.max(1, Math.min(L.daysKept, Math.floor(days) || 7));
    const key = (i) => new Date(at - i * DAY_MS).toISOString().slice(0, 10);
    const list = [];
    for (let i = n - 1; i >= 0; i--) {
      const d = key(i);
      const e = me && boards[d] ? boards[d][me] : null;
      if (!e) continue;
      const { rank, players } = rankIn(d, me);
      list.push({ day: d, rank, players, points: e.points, perfect: !!e.perfect });
    }
    let streak = 0;
    const playedOn = (d) => !!(me && boards[d] && boards[d][me]);
    let i = playedOn(key(0)) ? 0 : 1;
    while (i < L.daysKept && playedOn(key(i))) { streak++; i++; }
    const ranks = list.map((x) => x.rank).filter((r) => Number.isInteger(r));
    return { days: list, played: list.length, bestRank: ranks.length ? Math.min(...ranks) : null, streak, streakCapped: streak > 0 && i >= L.daysKept };
  }
  return { route, fields: { submit: ['day', 'moves'] }, ready: () => modelReady.then(() => Boolean(model)), flush, statsFor, stats: () => ({ replayQueued: queued, replayRefusedBusy: refusedBusy, cached: cache.size }), get error() { return modelErr; } };
}
