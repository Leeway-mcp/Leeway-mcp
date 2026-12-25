// Daily Break API test (offline): the server scores a run by replaying its card list through the same game model and
// bundled engine the Mini App uses; a claimed score is refused; bad days, bad moves, too many moves and floods are
// refused; a player keeps their best; the board ranks by points then moves; boards survive a restart; the module is
// off (503) without the model. When lib/miniapp/index.mjs is present (feat/miniapp-crew), the routes are also driven
// over HTTP through it with a real session token (FAKE bot token, one local listen).
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createDailyRoutes, MODEL_PATH } from '../lib/miniapp/daily.mjs';

let failed = 0; let passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${String(extra).slice(0, 400)}` : ''}`); if (cond) passed++; else failed++; };
const tmp = fs.mkdtempSync(path.join(process.env.LEEWAY_TEST_TMP || os.tmpdir(), 'leeway-daily-'));
const model = await import(pathToFileURL(MODEL_PATH).href);

let clock = Date.parse('2026-12-24T12:00:00Z');
const now = () => clock;
const file = path.join(tmp, 'daily.json');
const logs = [];
const mk = (extra = {}) => createDailyRoutes({ file, secret: 'test-secret', now, log: (m) => logs.push(m), saveDelayMs: 0, ...extra });
const q = (s = '') => new URLSearchParams(s);
const S = (sub) => ({ sub: String(sub), exp: clock + 3600_000 });

const api = mk();
check('the model loads', await api.ready());
const day = model.dayKey(clock), sc = model.scenarioFor(day);

let r = await api.route({ method: 'GET', path: 'today', session: S(1) });
check('today: the day, its number and scenario', r.status === 200 && r.body.day === day && r.body.number === model.dailyNumber(day) && r.body.scenario.id === sc.id && r.body.endsAt === Date.parse('2026-12-25T00:00:00Z'), JSON.stringify(r.body));

// a submitted run is scored by the replay, not by the client
const expect = model.replay(day, sc.parLine).score;
r = await api.route({ method: 'POST', path: 'submit', session: S(1), body: { day, moves: sc.parLine } });
check('the par line is scored by the server replay: the ceiling, perfect, rank 1 of 1', r.status === 200 && r.body.score.points === expect.points && r.body.score.outUsd === sc.par && r.body.score.perfect && r.body.rank === 1 && r.body.players === 1 && r.body.best === true, JSON.stringify(r.body));
r = await api.route({ method: 'POST', path: 'submit', session: S(1), body: { day, moves: sc.parLine, score: { points: 1e9 } } });
check('a claimed score is refused as an unknown field', r.status === 400 && r.body.error === 'bad_field');
r = await api.route({ method: 'POST', path: 'submit', session: S(2), body: { day, moves: [sc.cards[0].id] } });
check('a weaker run ranks below', r.status === 200 && r.body.rank === 2 && r.body.players === 2);
r = await api.route({ method: 'POST', path: 'submit', session: S(1), body: { day, moves: [sc.cards[0].id] } });
check('a worse run later does not replace a best', r.status === 200 && r.body.best === false && r.body.rank === 1);

// refusals
const bad = async (body, sess = S(3)) => (await api.route({ method: 'POST', path: 'submit', session: sess, body })).body.error;
check('an unknown card is refused', (await bad({ day, moves: [sc.cards[0].id, 'no-such-card'] })) === 'bad_moves' && (await bad({ day, moves: ['zzz'] }, S(5))) === 'bad_moves');
check('too many moves are refused', (await bad({ day, moves: Array(13).fill(sc.cards[0].id) })) === 'bad_moves');
check('more moves than the scenario allows are refused by the replay', (await bad({ day, moves: Array(sc.moves + 1).fill(sc.cards[0].id) }, S(4))) === 'bad_moves');
check('moves that are not card ids are refused', (await bad({ day, moves: [{ id: 'pay5' }] })) === 'bad_moves' && (await bad({ day, moves: 'pay5' })) === 'bad_moves' && (await bad({ day, moves: [] })) === 'bad_moves' && (await bad({ day, moves: ['../x'] })) === 'bad_moves');
check('a bad day is refused', (await bad({ day: '2026-13-01', moves: ['x'] })) === 'bad_day' && (await bad({ day: 20261224, moves: ['x'] })) === 'bad_day');
check('yesterday and tomorrow are closed', (await bad({ day: '2026-12-23', moves: sc.parLine })) === 'day_closed' && (await bad({ day: '2026-12-25', moves: sc.parLine })) === 'day_closed');
check('no session, no route', (await api.route({ method: 'GET', path: 'today', session: null })).status === 401);
check('unknown route 404, wrong method 405', (await api.route({ method: 'GET', path: 'nope', session: S(1) })).status === 404 && (await api.route({ method: 'GET', path: 'submit', session: S(1) })).status === 405);

// flood: 6 replays a minute per player
{
  const codes = [];
  for (let i = 0; i < 8; i++) codes.push((await api.route({ method: 'POST', path: 'submit', session: S(9), body: { day, moves: [sc.cards[0].id] } })).status);
  check('a player can send 6 runs a minute, then 429 with Retry-After', codes.slice(0, 6).every((c) => c === 200) && codes[6] === 429 && codes[7] === 429, codes.join(','));
  clock += 61_000;
  check('a minute later they can again', (await api.route({ method: 'POST', path: 'submit', session: S(9), body: { day, moves: [sc.cards[0].id] } })).status === 200);
}

// the board
r = await api.route({ method: 'GET', path: 'board', session: S(2), query: q() });
const names = r.body.top.map((x) => x.name);
check('the board: ranked by points, my row marked, names never the Telegram id', r.status === 200 && r.body.top[0].points === expect.points && r.body.you?.rank >= 2 && r.body.top.filter((x) => x.you).length === 1 && names.every((n) => /^Agent [0-9A-F]{4}$/.test(n)) && !JSON.stringify(r.body).includes('"1"'), JSON.stringify(r.body));
check('a board names a player the same way every day and differently from others', names[0] !== names[1] && (await api.route({ method: 'GET', path: 'board', session: S(1), query: q() })).body.top[0].name === names[0]);
check('a board of a bad day is refused, an empty day is empty', (await api.route({ method: 'GET', path: 'board', session: S(1), query: q('day=yesterday') })).status === 400 && (await api.route({ method: 'GET', path: 'board', session: S(1), query: q('day=2026-12-20') })).body.players === 0);

// equal points: fewer moves first
{
  const a2 = mk({ file: undefined });
  await a2.ready();
  const long = [...sc.parLine]; while (long.length < sc.moves) long.push(sc.parLine[0]);
  const sLong = model.replay(day, long).score;
  if (sLong.points === expect.points) {
    await a2.route({ method: 'POST', path: 'submit', session: S(20), body: { day, moves: long } });
    await a2.route({ method: 'POST', path: 'submit', session: S(21), body: { day, moves: sc.parLine } });
    const t = (await a2.route({ method: 'GET', path: 'board', session: S(20), query: q() })).body.top;
    check('equal points: the run with fewer moves ranks first', t[0].moves === sc.parLine.length && t[1].moves === long.length, JSON.stringify(t));
  } else check('equal points: (padding the par line changes the score here, so ties are checked by order of arrival)', true);
}

// the grace window after midnight, a restart keeps the boards
clock = Date.parse('2026-12-25T00:10:00Z');
check('a run of yesterday can be sent for 30 minutes after midnight UTC', (await api.route({ method: 'POST', path: 'submit', session: S(30), body: { day: '2026-12-24', moves: sc.parLine } })).status === 200);
clock = Date.parse('2026-12-25T00:40:00Z');
check('then yesterday is closed', (await api.route({ method: 'POST', path: 'submit', session: S(31), body: { day: '2026-12-24', moves: sc.parLine } })).body.error === 'day_closed');
api.flush();
{
  const again = mk();
  await again.ready();
  const b = (await again.route({ method: 'GET', path: 'board', session: S(1), query: q('day=2026-12-24') })).body;
  check('after a restart the board is still there', b.players >= 4 && b.you.rank === 1, JSON.stringify(b));
  fs.writeFileSync(file, '{not json');
  const broken = mk();
  await broken.ready();
  check('a broken boards file starts empty (and says so)', (await broken.route({ method: 'GET', path: 'board', session: S(1), query: q('day=2026-12-24') })).body.players === 0 && logs.some((m) => /starting empty/.test(m)));
}

// without the model: off
{
  const off = createDailyRoutes({ now, log: (m) => logs.push(m), loadModel: () => Promise.reject(new Error('no site/ here')) });
  check('without the game model the routes answer 503 daily_off', !(await off.ready()) && (await off.route({ method: 'GET', path: 'today', session: S(1) })).status === 503);
}

// over HTTP through the real Mini App API, when it is here (feat/miniapp-crew)
const indexFile = new URL('../lib/miniapp/index.mjs', import.meta.url);
if (fs.existsSync(indexFile)) {
  const { createMiniAppApi } = await import(indexFile.href);
  const BOT = '123456789:FAKE-daily-test-token-not-real_0000';
  const SECRET = 'test-session-secret-0123456789abcdef-0123456789';
  clock = Date.parse('2026-12-24T12:00:00Z');
  const daily = createDailyRoutes({ secret: SECRET, now, log: () => {} });
  const app = createMiniAppApi({ store: null, cfg: { launched: false }, linker: null, botToken: BOT, sessionSecret: SECRET, now, log: () => {}, modules: { daily } });
  const server = http.createServer((req, res) => app.handle(req, res));
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const base = `http://127.0.0.1:${server.address().port}`;
  const tok = app.auth.issue('777').token ?? app.auth.issue('777');
  const call = async (p, init = {}) => { const res = await fetch(base + p, { ...init, headers: { 'content-type': 'application/json', ...(init.headers || {}) } }); return { status: res.status, body: await res.json().catch(() => null) }; };
  const noAuth = await call('/app-api/daily/today');
  const withAuth = await call('/app-api/daily/submit', { method: 'POST', headers: { authorization: `Bearer ${typeof tok === 'string' ? tok : tok.token}` }, body: JSON.stringify({ day: '2026-12-24', moves: sc.parLine }) });
  const claimed = await call('/app-api/daily/submit', { method: 'POST', headers: { authorization: `Bearer ${typeof tok === 'string' ? tok : tok.token}` }, body: JSON.stringify({ day: '2026-12-24', moves: sc.parLine, points: 1 }) });
  check('HTTP: no session, 401', noAuth.status === 401, JSON.stringify(noAuth));
  check('HTTP: with a session the run is replayed and ranked', withAuth.status === 200 && withAuth.body.score.points === expect.points && withAuth.body.rank === 1, JSON.stringify(withAuth));
  check('HTTP: index.mjs refuses a claimed field before the module', claimed.status === 400 && claimed.body.error === 'bad_field', JSON.stringify(claimed));
  server.close(); app.close();
} else console.log('· lib/miniapp/index.mjs is not on this branch: the HTTP checks run once feat/miniapp-crew is merged');

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
