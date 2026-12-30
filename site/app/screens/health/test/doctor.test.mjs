// Health card truth tests: the doctor parser against real `leeway-mcp doctor` output (fixtures/, made by
// gen-doctor-fixtures.mjs running server/src/index.js doctor in scratch homes), its labels against the code that prints
// them, the scorecard's honesty rules, the console bridge, the phone-side store, Setup's plan check, and the shared CSS
// block that health.css and setup.css both carry. Pure: reads files and git objects, writes nothing.
// Run: node site/app/screens/health/test/doctor.test.mjs
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const screens = path.resolve(here, '../..');
const root = path.resolve(screens, '../../..');
const load = (rel) => import(pathToFileURL(path.join(screens, rel)).href);

// a phone's two storages, in memory (state.js and bridge.js read them through globalThis)
const memStorage = () => { const m = new Map(); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), key: (i) => [...m.keys()][i] ?? null, get length() { return m.size; }, _m: m }; };
globalThis.sessionStorage = memStorage();
globalThis.localStorage = memStorage();

const D = await load('health/doctor.js');
const S = await load('health/score.js');
const B = await load('health/bridge.js');
const ST = await load('health/state.js');
const M = await load('setup/model.js');
const V = await load('setup/verify.js');

let failed = 0, passed = 0, skipped = 0;
const check = (name, ok, extra = '') => { if (ok) { passed++; console.log(`✓ ${name}`); } else { failed++; console.log(`✕ ${name}${extra ? `  · ${String(extra).slice(0, 400)}` : ''}`); } };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const git = (...a) => { try { return execFileSync('git', ['-C', root, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 << 20 }); } catch { return null; } };

// ---------- the fixtures: real doctor output ----------
const FIX = Object.fromEntries(fs.readdirSync(path.join(here, 'fixtures')).filter((f) => /^doctor-.+\.txt$/.test(f)).map((f) => [f.slice(7, -4), fs.readFileSync(path.join(here, 'fixtures', f), 'utf8')]));
check('six doctor fixtures are there', same(Object.keys(FIX).sort(), ['container', 'fresh', 'ledger-broken', 'mainnet-unkeyed', 'payments-stopped', 'setup-readonly']), Object.keys(FIX).join(','));
const DOC = {};
for (const [name, text] of Object.entries(FIX)) {
  const d = (DOC[name] = D.parseDoctor(text));
  check(`${name}: parses as doctor output, v1.9.0, not --health`, d.ok && d.version === '1.9.0' && d.health === false, JSON.stringify({ ok: d.ok, v: d.version, why: d.why }));
  check(`${name}: every row has a known label`, d.unknown.length === 0, d.unknown.join(', '));
  check(`${name}: its problem and warning count is the footer doctor printed`, d.counts && d.countsMatch === true, JSON.stringify(d.counts));
  const rowLines = text.split('\n').filter((l) => /^\s{2}[✓!✗] /.test(l));
  check(`${name}: one row per mark line (${rowLines.length})`, d.rows.length === rowLines.length);
  check(`${name}: every fix line is kept with its row`, d.rows.filter((r) => r.fix).length === text.split('\n').filter((l) => /^\s+fix: /.test(l)).length);
}
const footer = { fresh: [1, 7], 'setup-readonly': [0, 5], 'payments-stopped': [3, 7], container: [0, 4], 'ledger-broken': [2, 5], 'mainnet-unkeyed': [3, 8] };
for (const [n, [p, w]] of Object.entries(footer)) check(`${n}: ${p} problem(s) · ${w} warning(s)`, same(DOC[n].counts, { problems: p, warnings: w }), JSON.stringify(DOC[n].counts));

// ---------- the same output after a trip through a terminal or a chat ----------
for (const [name, text] of Object.entries(FIX)) {
  const base = DOC[name].rows.map((r) => [r.status, r.label]);
  const collapsed = text.split('\n').map((l) => (/^\s*[✓!✗] /.test(l) ? l.replace(/^(\s*[✓!✗]) /, '$1 ').replace(/(\S)\s{2,}/g, '$1 ') : l)).join('\n');
  const c = D.parseDoctor(collapsed);
  check(`${name}: padding collapsed to one space (a chat app) still gives every label`, same(c.rows.map((r) => [r.status, r.label]), base), c.unknown.join(', '));
  const crlf = D.parseDoctor(text.replace(/\n/g, '\r\n'));
  check(`${name}: CRLF line ends`, same(crlf.rows.map((r) => [r.status, r.label, r.detail]), DOC[name].rows.map((r) => [r.status, r.label, r.detail])));
  const ansi = D.parseDoctor(text.replace(/^(\s*)([✓!✗])/gm, '$1\u001b[32m$2\u001b[0m'));
  check(`${name}: ANSI colour codes`, same(ansi.rows.map((r) => [r.status, r.label]), base));
}
{
  const t = FIX.container.replace(/✓/g, '✔').replace(/✗/g, '×');
  check('look-alike marks (✔ ×) read as ✓ ✗', same(D.parseDoctor(t).rows.map((r) => r.status), DOC.container.rows.map((r) => r.status)));
  check('empty paste', D.parseDoctor('  \n ').why === 'empty');
  check('text that is not doctor output', D.parseDoctor('hello\nworld').ok === false && D.parseDoctor('hello').why === 'not_doctor');
  check('a doctor header without rows', D.parseDoctor('Leeway doctor · v1.9.0\n').why === 'no_rows');
  check('a paste longer than any doctor output is refused', D.parseDoctor('x'.repeat(D.MAX_TEXT + 1)).why === 'too_long');
  check('at most MAX_ROWS rows', D.parseDoctor(Array.from({ length: D.MAX_ROWS + 50 }, () => '  ✓ node                 v24').join('\n')).rows.length === D.MAX_ROWS);
  const hl = D.parseDoctor('Leeway doctor --health · v1.9.0\n  ✗ ledger               broken at seq 4\n      fix: run `leeway-mcp ledger verify`\n\n1 problem · 6 warnings\n');
  check('--health: only ✗ rows, its warning count is not held against the rows', hl.ok && hl.health && hl.countsMatch === true && hl.rows[0].fix === 'run `leeway-mcp ledger verify`');
  const unk = D.parseDoctor('Leeway doctor · v9.0.0\n  ✓ quantum flux         stable\n  ! rpc hyperevm-testnet custom\n');
  check('a label a newer doctor prints: kept by its column, marked unknown', unk.rows[0].label === 'quantum flux' && unk.rows[0].detail === 'stable' && unk.unknown.includes('quantum flux'));
  check('an rpc <chain> row', unk.rows[1].label === 'rpc hyperevm-testnet' && !unk.rows[1].unknown);
  check('control characters and bidi overrides are dropped', D.parseDoctor('Leeway doctor · v1.9.0\n  ✓ node                 v24\u202e\u0007x').rows[0].detail === 'v24x');
  check('fixCommands: backticked leeway-mcp commands, made runnable with npx, no <placeholders>', same(D.fixCommands('run `leeway-mcp isolate` or `leeway-mcp approve <id>`, then `npx -y leeway-mcp doctor`; not `rm -rf`'), ['npx -y leeway-mcp isolate', 'npx -y leeway-mcp doctor']));
  check('limitsOf: the policy limits row', same(D.limitsOf('daily $1,050.00 · per-tx $25.50 · hard cap $500.00 · micro $1.00'), { daily: 1050, perTx: 25.5, hard: 500, micro: 1 }));
}

// ---------- labels: the parser knows every row doctor prints ----------
{
  const EMIT = /(?:\b(?:ok|warn|bad)|\))\(\s*'(\s*[a-z][^'\n]{0,60})'/g, LIST = /\[\[\s*'([a-z][^'\n]{0,40} lock)'/g;
  const grab = (text, into) => { for (const re of [EMIT, LIST]) for (const m of String(text ?? '').matchAll(re)) into.add(m[1].trim()); };
  const main = new Set();
  // doctor's rows: console.js doctor() and channelChecks() (their ok/warn/bad), and the Owner Console's doctor rows
  const dir = path.join(root, 'server', 'src');
  for (const f of ['console.js', 'ownerconsole/doctor.js']) if (fs.existsSync(path.join(dir, f))) grab(fs.readFileSync(path.join(dir, f), 'utf8'), main);
  for (const m of fs.readFileSync(path.join(dir, 'console.js'), 'utf8').matchAll(/\['approvals lock'[^\]]*\], \['(ledger lock)'/g)) main.add(m[1]);
  // the one label left out of LABELS on purpose (doctor.js says why); it still parses by its column
  const EXCEPT = new Set(['safe proposals']);
  const missing = [...main].filter((l) => !D.LABELS.includes(l) && !EXCEPT.has(l));
  check(`every row label server/src prints is in LABELS (${main.size} found)`, missing.length === 0, missing.join(', '));
  check('the left-out label still parses by its padded column', (() => { const r = D.parseDoctor('Leeway doctor · v1.9.0\n  ✓ safe proposals       none pending').rows[0]; return r.label === 'safe proposals' && r.detail === 'none pending'; })());
  // labels from branches not on npm yet (1.10, the Owner Console): checked where the clone has them
  const later = new Set();
  const refs = [['next/1.10', 'server/src/console.js'], ['next/1.10-owner-console-polish', 'server/src/ownerconsole/doctor.js'], ['next/1.10-owner-console-polish', 'server/src/console.js']];
  let seen = 0;
  for (const [ref, file] of refs) { const t = git('show', `${ref}:${file}`); if (t != null) { seen++; grab(t, later); } }
  if (seen) {
    const unknownHere = D.LABELS.filter((l) => !main.has(l) && !later.has(l));
    check(`every label in LABELS is printed by main or a 1.10 branch (${seen} branch files read)`, unknownHere.length === 0, unknownHere.join(', '));
  } else { skipped++; console.log('- skipped: the 1.10 branches are not in this clone'); }
  check('LABELS has no duplicates', new Set(D.LABELS).size === D.LABELS.length);
}

// ---------- the scorecard ----------
const DEF = M.DEFAULT_LIMITS;
const card = (name, more = {}) => S.scorecard({ doc: DOC[name], latest: '1.9.0', defaults: DEF, ...more });
const st = (sc) => Object.fromEntries(sc.items.map((i) => [i.id, i.status]));
const EXPECT = {
  fresh: { 'owner-key': 'todo', pin: 'todo', approvals: 'todo', isolation: 'todo', limits: 'ok', stop: 'todo', ledger: 'ok', version: 'ok' },
  'setup-readonly': { 'owner-key': 'ok', pin: 'ok', approvals: 'ok', isolation: 'todo', limits: 'ok', stop: 'todo', ledger: 'ok', version: 'ok' },
  'payments-stopped': { 'owner-key': 'ok', pin: 'todo', approvals: 'bad', isolation: 'todo', limits: 'warn', stop: 'warn', ledger: 'ok', version: 'ok' },
  container: { 'owner-key': 'ok', pin: 'ok', approvals: 'ok', isolation: 'warn', limits: 'ok', stop: 'todo', ledger: 'ok', version: 'ok' },
  'ledger-broken': { 'owner-key': 'ok', pin: 'ok', approvals: 'ok', isolation: 'todo', limits: 'ok', stop: 'warn', ledger: 'bad', version: 'ok' },
  'mainnet-unkeyed': { 'owner-key': 'bad', pin: 'todo', approvals: 'todo', isolation: 'todo', limits: 'bad', stop: 'todo', ledger: 'ok', version: 'ok' },
};
for (const [n, want] of Object.entries(EXPECT)) check(`${n}: scorecard`, same(st(card(n)), want), JSON.stringify(st(card(n))));
{
  const scores = Object.fromEntries(Object.keys(EXPECT).map((n) => [n, card(n).score]));
  check('a fresh machine scores below a finished read-only setup', scores.fresh < scores['setup-readonly'], JSON.stringify(scores));
  check('a mainnet without an owner key scores lowest of all', Object.values(scores).every((s) => s >= scores['mainnet-unkeyed']), JSON.stringify(scores));
  check('grades follow the score', card('fresh').grade === 'Not protected yet' && card('setup-readonly').grade === 'Good, a few steps left');
  check('8 items, all checked when doctor ran and the release is known', card('fresh').total === 8 && card('fresh').checked === 8);
  check('nothing pasted: nothing scored, every item "not checked"', (() => { const sc = S.scorecard({}); return sc.score === null && sc.checked === 0 && sc.items.every((i) => i.status === 'unknown') && sc.grade === 'Not checked yet'; })());
  // isolation honesty: "isolated" only on doctor's own ✓ isolation row
  for (const n of Object.keys(DOC)) {
    const iso = card(n).items.find((i) => i.id === 'isolation');
    const tick = D.rowsOf(DOC[n], 'isolation').some((r) => r.status === 'ok');
    check(`${n}: isolation is OK only when doctor ticks it`, (iso.status === 'ok') === tick, iso.status);
  }
  const same0 = card('setup-readonly').items.find((i) => i.id === 'isolation');
  check('no container or separate-user signal: says "same OS user" and "not a lock", fix is isolate', /Same OS user/.test(same0.say) && /not a lock/.test(same0.say) && same0.cmds.includes(S.CMD.isolate));
  const cont = card('container').items.find((i) => i.id === 'isolation');
  check('a container doctor did not tick: "not hardened yet", not isolated', cont.status === 'warn' && /not hardened/.test(cont.say));
  const fake = D.parseDoctor('Leeway doctor · v1.9.0\n  ✓ isolation            separate OS user (uid 1001)\n');
  check('a ✓ isolation row for a separate user: OK, as its own OS user', S.scorecard({ doc: fake }).items.find((i) => i.id === 'isolation').say === 'As its own OS user.');
  // the stop drill is your own note, never a doctor finding
  const drill = card('fresh', { drill: { at: Date.UTC(2026, 11, 24) } }).items.find((i) => i.id === 'stop');
  check('stop: the drill you marked is your own note (source "you")', drill.status === 'ok' && drill.source === 'you' && /2026-12-24/.test(drill.say));
  const nod = card('fresh').items.find((i) => i.id === 'stop');
  check('stop: not tried, the fix is the one-minute drill', nod.status === 'todo' && nod.cmds[0] === 'npx -y leeway-mcp stop --for 1m --reason drill');
  check('stop: doctor\'s ✗ stop switch row wins over a drill note', card('payments-stopped', { drill: { at: 1 } }).items.find((i) => i.id === 'stop').status === 'warn');
  // version: never from npm here; the homepage badge
  check('version: older than the release badge', (() => { const v = card('fresh', { latest: '1.10.0' }).items.find((i) => i.id === 'version'); return v.status === 'warn' && v.cmds[0] === 'npx -y leeway-mcp@latest doctor'; })());
  check('version: no badge, not checked', card('fresh', { latest: null }).items.find((i) => i.id === 'version').status === 'unknown');
  check('cmpVersion', S.cmpVersion('1.9.0', '1.10.0') === -1 && S.cmpVersion('1.10.0', '1.9.0') === 1 && S.cmpVersion('1.9.0', '1.9.0') === 0 && S.cmpVersion('x', '1.0.0') === null);
  check('ledger-broken: the fix is ledger verify', card('ledger-broken').items.find((i) => i.id === 'ledger').cmds.includes(S.CMD.verify));
  check('fresh: the owner key fix is setup', card('fresh').items.find((i) => i.id === 'owner-key').cmds.includes(S.CMD.setup));
  check('"also flagged" holds only rows no item covers, problems first', (() => { const f = card('mainnet-unkeyed').flagged; return f.length > 0 && f[0].status === 'bad' && f.every((r) => !['isolation', 'ledger', 'owner key'].includes(r.label)); })());
  check('urgent: a problem comes before a heavier to-do', S.urgent(card('payments-stopped').items)[0].id === 'approvals' && S.urgent(card('mainnet-unkeyed').items).slice(0, 2).map((i) => i.id).join() === 'owner-key,limits');
  check('urgent: then by weight; OK and not-checked items are left out', S.urgent(card('fresh').items)[0].id === 'owner-key' && S.urgent(card('container').items).every((i) => i.status !== 'ok' && i.status !== 'unknown'));
  for (const it of S.ITEMS) check(`item ${it.id}: says what it is and why it matters`, it.what.length > 20 && it.why.length > 20);
  const everyCmd = Object.values(EXPECT).length && Object.keys(DOC).flatMap((n) => card(n).items.flatMap((i) => i.cmds));
  check('every fix command is a runnable npx leeway-mcp command without placeholders', everyCmd.every((c) => /^npx -y leeway-mcp(@latest)? [a-z]/.test(c) && !/[<>]/.test(c)), everyCmd.filter((c) => !/^npx -y leeway-mcp/.test(c)).join(' | '));
  check('the CMD table names real subcommands', ['setup', 'owner-key', 'isolate', 'ledger', 'stop', 'doctor'].every((s) => fs.readFileSync(path.join(root, 'server', 'src', 'index.js'), 'utf8').includes(`'${s}'`)));
}

// ---------- the Owner Console bridge ----------
{
  const now = Date.UTC(2026, 11, 25, 12);
  const body = { kind: 'state', generated_at: now - 60_000, machine: { id: 'm1', label: 'studio\u202e-mac' }, console: { v: 1 }, stop: null,
    ledger: { ok: true, entries: 42 }, trust: { label: 'confirmed', probation: false }, today: { spent_usd: 3, left_usd: 47, daily_limit_usd: 50, per_tx_limit_usd: 25, count: 2 },
    sessions: [{ id: 's' }], pending: [{ id: 'p', memo: 'secret agent text' }], recent: [{ memo: 'x' }] };
  const sum = B.summarize(body, now);
  check('summarize: keeps the health facts', sum && sum.ledger.ok && sum.ledger.entries === 42 && sum.today.daily_limit_usd === 50 && sum.trust.label === 'confirmed' && sum.stop === null);
  check('summarize: never keeps pending requests, recent entries, sessions or agent text', !JSON.stringify(sum).includes('secret') && !('pending' in sum) && !('recent' in sum) && !('sessions' in sum));
  check('summarize: control and bidi characters out of the machine label', sum.machine === 'studio -mac');
  check('summarize: not a state body', B.summarize({ kind: 'ack' }) === null && B.summarize(null) === null && B.summarize({ kind: 'state' }) === null);
  check('publish, then read back', B.publishConsoleState(body, { now }) === true && B.readConsoleState({ now }).ledger.entries === 42);
  check('stored under the health namespace in sessionStorage', globalThis.sessionStorage.getItem(B.KEY) != null && B.KEY.startsWith('lw:health:'));
  check('older than a day: not used', B.readConsoleState({ now: now + 25 * 3600_000 }) === null);
  check('a state that is not one is not published', B.publishConsoleState({ kind: 'nope' }) === false);
  const con = B.readConsoleState({ now });
  const sc = S.scorecard({ con });
  check('console alone: ledger and limits from it, marked as from the Owner Console', st(sc).ledger === 'ok' && st(sc).limits === 'ok' && sc.items.find((i) => i.id === 'ledger').source === 'console');
  B.publishConsoleState({ ...body, stop: { since: '2026-12-25T11:00:00Z', by: 'owner' }, ledger: { ok: false, entries: 7 }, trust: { label: 'unconfirmed', probation: true } }, { now });
  const sc2 = S.scorecard({ con: B.readConsoleState({ now }) });
  check('console: stopped, broken ledger, key on probation', st(sc2).stop === 'warn' && st(sc2).ledger === 'bad' && st(sc2)['owner-key'] === 'warn');
  B.clearConsoleState();
  check('clear', B.readConsoleState({ now }) === null);
}

// ---------- what the phone keeps ----------
{
  const doc = ST.saveDoctor(FIX.container, { now: 5 });
  check('saveDoctor: parses and keeps the paste', doc.ok && ST.loadDoctor().at === 5 && ST.loadDoctor().doc.rows.length === DOC.container.rows.length);
  check('saveDoctor: a paste that is not doctor output is not kept', ST.saveDoctor('nope').ok === false && ST.loadDoctor().at === 5);
  check('the paste is in sessionStorage (gone when Telegram closes the app), under lw:health:', globalThis.sessionStorage.getItem('lw:health:doctor') != null);
  ST.forgetDoctor();
  check('forgetDoctor', ST.loadDoctor() === null);
  check('the drill note survives in localStorage', ST.markDrill({ now: 9 }).at === 9 && ST.loadDrill().at === 9 && globalThis.localStorage.getItem('lw:health:drill') != null);
  ST.clearDrill();
  check('clearDrill', ST.loadDrill() === null);
}

// ---------- Setup's Verify: does doctor show what you chose ----------
{
  const c = M.defaults();
  const p = V.planMatch(DOC['setup-readonly'], c);
  check('read-only defaults: profile and limits as chosen', same(p.map((x) => x.status), ['ok', 'ok']) && /as you chose/.test(p[1].say), JSON.stringify(p));
  const other = V.planMatch(DOC['setup-readonly'], { ...c, profile: 'full' });
  check('another profile than doctor shows: a warning that says both', other[0].status === 'warn' && /readonly/.test(other[0].say) && /full/.test(other[0].say));
  const loose = { ...c, profile: 'payments', daily: '100', perTx: '50', hard: '500' };
  const lp = V.planMatch(DOC['setup-readonly'], loose)[1];
  check('looser limits than the defaults, seen by a plain-terminal doctor (config.env): OK, and it says why', lp.status === 'ok' && /config\.env/.test(lp.say), lp.say);
  check('shellLimits: config.env keeps only what is at or below the defaults', same(V.shellLimits(loose), { daily: 50, perTx: 25, hard: 500 }) && same(V.shellLimits({ ...c, daily: '10', perTx: '5', hard: '900' }), { daily: 10, perTx: 5, hard: 500 }));
  const tight = V.planMatch(DOC['setup-readonly'], { ...c, daily: '10', perTx: '5', hard: '100' })[1];
  check('tighter limits than doctor shows: a warning', tight.status === 'warn');
  check('no doctor rows for them: not checked', same(V.planMatch(D.parseDoctor('Leeway doctor · v1.9.0\n  ✓ node                 v24'), c).map((x) => x.status), ['unknown', 'unknown']));
}

// ---------- the CSS block both screens carry ----------
{
  const block = (file, scope) => {
    const t = fs.readFileSync(path.join(screens, file), 'utf8');
    const a = t.indexOf('/* ── shared view block: begin ── */'), b = t.indexOf('/* ── shared view block: end ── */');
    return a < 0 || b < a ? null : t.slice(a, b).split(scope).join('.scr-X');
  };
  const hb = block('health/health.css', '.scr-health'), sb = block('setup/setup.css', '.scr-setup');
  check('health.css and setup.css carry the same shared view block', hb && sb && hb === sb && hb.length > 1000);
  for (const cls of ['hl-ring__arc', 'hl-cmd__copy', 'hl-item__more', 'hl-item__dot']) check(`shared block styles .${cls}`, hb?.includes(`.${cls}`));
}

console.log(`\nhealth doctor + score + bridge: ${passed} passed, ${failed} failed${skipped ? `, ${skipped} skipped` : ''}`);
process.exitCode = failed ? 1 : 0;
