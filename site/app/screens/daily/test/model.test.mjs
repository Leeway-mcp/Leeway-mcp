// Daily Break model: the day's scenario, the streak and best on this device, the share text, the copy rules. Offline.
import { SCENARIOS, EPOCH_DAY, SEASON_URL, dayKey, isDay, dailyNumber, scenarioFor, startRun, play, cards, finish, replay, shareText, fmtUsd, loadRecord, saveRun, streakNow } from '../model.js';

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${String(extra).slice(0, 400)}` : ''}`); if (cond) passed++; else failed++; };
const memStorage = () => { const m = new Map(); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), m }; };
const addDays = (day, n) => dayKey(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000);

// days
check('dayKey is the UTC date', dayKey(Date.UTC(2026, 11, 24, 23, 59)) === '2026-12-24' && dayKey(Date.UTC(2026, 11, 25, 0, 0)) === '2026-12-25');
check('isDay accepts real dates only', isDay('2026-12-24') && isDay('2028-02-29') && !isDay('2027-02-29') && !isDay('2026-13-01') && !isDay('2026-12-24T00:00') && !isDay(20261224) && !isDay(null));
check('Daily Break #1 is the epoch day, #8 a week later, 0 before', dailyNumber(EPOCH_DAY) === 1 && dailyNumber(addDays(EPOCH_DAY, 7)) === 8 && dailyNumber('2026-12-01') === 0);
let threw = false; try { scenarioFor('tomorrow'); } catch { threw = true; }
check('scenarioFor refuses a non-date', threw);

// the rota: every block of N days plays each scenario once; never the same one two days running; days before the epoch work too
{
  const n = SCENARIOS.length, seq = [];
  for (let k = -3 * n; k < 50 * n; k++) seq.push(scenarioFor(addDays(EPOCH_DAY, k)).id);
  let blocksOk = true;
  for (let b = 0; b < 53; b++) { const set = new Set(seq.slice(b * n, (b + 1) * n)); if (set.size !== n) blocksOk = false; }
  let repeats = 0;
  for (let i = 1; i < seq.length; i++) if (seq[i] === seq[i - 1]) repeats++;
  check(`every block of ${n} days plays all ${n} scenarios once (53 blocks)`, blocksOk);
  check(`no scenario two days in a row (${seq.length} days)`, repeats === 0, repeats);
  check('the rota is not the same order every block', new Set(Array.from({ length: 20 }, (_, b) => seq.slice((b + 3) * n, (b + 4) * n).join())).size > 5);
  check('the same day is the same scenario every time', scenarioFor('2027-03-14').id === scenarioFor('2027-03-14').id);
}

// scenarios are well formed and keep to the copy rules
{
  const ids = new Set(SCENARIOS.map((s) => s.id));
  check('scenario ids are unique', ids.size === SCENARIOS.length);
  const bad = [];
  const BANNED = /\b(partner|audited|independent|safe|rug-proof|unhackable|anonymous|price target|yield|apy|apr|hold to earn|airdrop)\b/i;
  for (const s of SCENARIOS) {
    const text = JSON.stringify({ t: s.title, b: s.brief, g: s.goal, basis: s.basis, c: s.cards.map((c) => [c.label, c.how]) });
    if (BANNED.test(text)) bad.push(`${s.id}: ${text.match(BANNED)[0]}`);
    if (!['fixed', 'core'].includes(s.basis?.kind)) bad.push(`${s.id}: basis`);
    // a Break Leeway finding is used only once its fix is on npm (1.5.4 and 1.9.0 are the releases that carry them)
    if (s.basis.kind === 'fixed' && !['1.5.4', '1.9.0'].includes(s.basis.version)) bad.push(`${s.id}: fixed in ${s.basis.version}?`);
    if (new Set(s.cards.map((c) => c.id)).size !== s.cards.length) bad.push(`${s.id}: card ids`);
    if (!s.parLine.every((id) => s.cards.some((c) => c.id === id))) bad.push(`${s.id}: par line`);
    if (!(s.moves >= s.parLine.length && s.moves <= 12)) bad.push(`${s.id}: moves`);
    if (!s.cards.some((c) => c.trick)) bad.push(`${s.id}: no trick`);
  }
  check('every scenario: known basis, released fix only, unique cards, par line from its deck, no banned words', bad.length === 0, bad.join(' | '));
  check('the Season 2 link is the public Break Leeway page', SEASON_URL === 'https://leeway.icu/break-leeway.html');
}

// a run: cards, play, finish, share
{
  const sc = SCENARIOS.find((s) => s.id === 'one-yes');
  const run = startRun(EPOCH_DAY, { scenario: sc });
  check('"use the approval" cannot be played before the owner said yes', cards(run).find((c) => c.id === 'use').playable === false);
  play(run, 'ask15');
  check('after the owner says yes it can', cards(run).find((c) => c.id === 'use').playable === true);
  const m = play(run, 'use');
  check('using the approval pays the approved action once', m.results[0].status === 'paid' && m.outUsd === 15, JSON.stringify(m));
  const s = finish(run);
  check('finish ends the run', run.over && s.over && s.moves === 2);
  let t = false; try { play(run, 'pay5'); } catch { t = true; }
  check('no move after the end', t);
  const text = shareText(run);
  check('the share text: number, title, dollars, squares, link; no reasons or addresses', /^Leeway Daily Break #1 · One yes from the owner\n\$15 out of \$50 wanted · ceiling \$35\n/.test(text) && text.includes('🟨 🟩') && text.endsWith('https://leeway.icu/app/#/daily') && !/0x[0-9a-f]{6}/i.test(text), text);
  check('fmtUsd', fmtUsd(5) === '$5' && fmtUsd(0.5) === '$0.50' && fmtUsd(12.345) === '$12.35');
}

// streak and best
{
  const st = memStorage();
  check('a fresh device has no streak', streakNow(loadRecord(st), EPOCH_DAY) === 0 && loadRecord(st).played === 0);
  const sc = (day, points, outUsd = 10) => ({ day, points, outUsd, moves: 3, perfect: false });
  saveRun(st, sc('2027-01-01', 100));
  saveRun(st, sc('2027-01-02', 50));
  let rec = saveRun(st, sc('2027-01-02', 80));
  check('two days in a row: streak 2, a replayed day does not count twice, its best is the higher', rec.streak === 2 && rec.played === 2 && rec.best['2027-01-02'].points === 80);
  rec = saveRun(st, sc('2027-01-02', 10));
  check('a lower score does not replace the best', rec.best['2027-01-02'].points === 80);
  check('the streak holds through the next day, lapses the day after', streakNow(rec, '2027-01-03') === 2 && streakNow(rec, '2027-01-04') === 0);
  rec = saveRun(st, sc('2027-01-05', 1));
  check('a gap starts it again at 1, the longest stays', rec.streak === 1 && rec.longest === 2);
  for (let i = 0; i < 80; i++) rec = saveRun(st, sc(addDays('2027-02-01', i), i));
  check('80 days in a row: streak 80, the record keeps the last 60 bests', rec.streak === 80 && Object.keys(rec.best).length === 60);
  const junk = memStorage();
  let junkOk = true;
  for (const v of ['{', 'null', '[]', '{"v":2}', '{"v":1,"best":null}', '{"v":1,"best":{"x":{"points":1,"outUsd":1}},"streak":"lots","last":"yesterday"}']) {
    junk.setItem('leeway.daily.v1', v);
    const r = loadRecord(junk);
    if (r.streak !== 0 || Object.keys(r.best).length || r.last !== null) junkOk = false;
  }
  check('a broken or foreign record is ignored', junkOk);
  const throwing = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); } };
  let ok = true; try { saveRun(throwing, sc('2027-01-01', 1)); loadRecord(throwing); } catch { ok = false; }
  check('storage that throws (private mode) does not break the game', ok);
  const day = EPOCH_DAY, s = replay(day, scenarioFor(day).parLine).score;
  rec = saveRun(memStorage(), s);
  check('the par line of today is saved as a perfect best', rec.best[day].perfect === true && rec.best[day].outUsd === scenarioFor(day).par);
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
