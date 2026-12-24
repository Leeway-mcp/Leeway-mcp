// `leeway-mcp watch` (docs/WATCH.md): the live, read-only view of the decisions in the ledger. Offline, every state path,
// HOME and temp folder in a scratch folder. Feeds ledger entries through policy.js (spends, a parked request, a denial, a
// stop, a refusal while stopped, a resume) and checks both outputs (--json lines and the text table), --since, colour
// on and off, follow mode picking up entries other processes write, hostile strings, a broken ledger, a pre-0.6 ledger,
// and that watch writes nothing and never needs the ledger lock (it finishes while another process holds the lock).
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, '..');
const FAKE_TTY = path.join(HERE, 'fixtures', 'fake-tty.mjs');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-watch-'));
const stateEnv = (dir) => ({
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'), LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_INTENTS: path.join(dir, 'intents.json'),
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_UPSTREAMS_FILE: path.join(dir, 'upstreams.json'), LEEWAY_IDEMPOTENCY: path.join(dir, 'idem'),
});
const dir = path.join(root, 'state');
const home = path.join(root, 'home');
for (const d of [dir, home, path.join(root, 'tmp')]) fs.mkdirSync(d, { recursive: true });
for (const k of Object.keys(process.env)) if (k.toUpperCase().startsWith('LEEWAY_') || k === 'NO_COLOR') delete process.env[k];
Object.assign(process.env, {
  ...stateEnv(dir), LEEWAY_CONFIG: 'none', LEEWAY_OWNER_PUBKEY: '', LEEWAY_UNKEYED_OWNER: 'agent-can-approve',
  HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'appdata'), LOCALAPPDATA: path.join(home, 'localappdata'), TEMP: path.join(root, 'tmp'), TMP: path.join(root, 'tmp'), TMPDIR: path.join(root, 'tmp'),
  LEEWAY_DAILY_LIMIT_USD: '10', LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_HARD_CAP_USD: '100', LEEWAY_MICRO_ALLOWANCE_USD: '1',
  LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', LEEWAY_REQUIRE_APPROVAL: 'false', LEEWAY_RADAR: 'off', LEEWAY_EXECUTION: 'off',
});

const P = await import('../src/policy.js');
let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const watch = (args, { env = process.env, tty = false } = {}) => spawnSync(process.execPath, [...(tty ? ['--import', pathToFileURL(FAKE_TTY).href] : []), 'src/index.js', 'watch', ...args], { cwd: SERVER, env, encoding: 'utf8', timeout: 60_000 });
const jsonLines = (s) => s.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
// every file under the scratch folder with its size and mtime: watch must leave all of them as they are
const snapshot = (d) => { const out = {}; const walk = (p) => { for (const n of fs.readdirSync(p)) { const f = path.join(p, n); const st = fs.statSync(f); if (st.isDirectory()) walk(f); else out[path.relative(d, f)] = `${st.size}:${st.mtimeMs}`; } }; walk(d); return out; };
const sameSnap = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const waitFor = async (pred, ms = 20_000) => { const t = Date.now(); while (!pred()) { if (Date.now() - t > ms) return false; await new Promise((r) => setTimeout(r, 25)); } return true; };

const A = '0x1111111111111111111111111111111111111111', B = '0x2222222222222222222222222222222222222222';
const now = Date.now();
const today = new Date(now).toISOString().slice(0, 10);
const mcp = (upstream, mcpTool) => ({ tool: 'mcp_upstream', upstream, mcpTool, chain: 'base', asset: 'USDC' });
const spend = (usd, cp, meta, at = Date.now()) => P.record({ valueUsd: usd, counterparty: cp, memo: `mcp ${meta.upstream}/${meta.mcpTool} ${usd} USDC to ${cp}`, meta, now: at });

try {
  console.log('-- feed the ledger');
  const old = new Date(now - 90 * 60_000);
  spend(2, A, mcp('coinbase', 'send'), old.getTime()); // 90 minutes ago: outside --since 1h
  spend(4, A, mcp('coinbase', 'send'));
  spend(3, B, mcp('circle', 'circle_transfer_usdc'));
  P.recordEvent('approval_requested', { usd: 3, counterparty: A, approval: 'ABCDEF0123456789', reasons: ['above remaining daily budget ($1.00 of $10)'], tool: 'mcp_upstream', upstream: 'coinbase', mcpTool: 'send' });
  P.recordEvent('policy_denied', { usd: 30, counterparty: 'api.example.com', reasons: ['above the hard cap'], tool: 'x402' });
  // hostile strings: an escape sequence and a bidi override in what the ledger holds
  spend(0.5, 'evil.example', { tool: 'x402' });
  P.recordEvent('policy_denied', { usd: 1, counterparty: 'news.example', reasons: ['refused \u001b[2J\u001b[31mRED\u202eoverride'], tool: 'x402' });
  const st = P.stopSpending({ by: 'cli', reason: 'drill' });
  P.recordEvent('policy_denied', { usd: 1, counterparty: A, reasons: [P.stopReason(P.spendStop())], tool: 'mcp_upstream', upstream: 'coinbase', mcpTool: 'send' });
  check('(setup) spending is stopped and the ledger verifies', Boolean(P.spendStop()) && P.verifyLedger().ok);
  const spentToday = [2, 4, 3, 0.5].filter((_, i) => i > 0 || old.toISOString().slice(0, 10) === today).reduce((a, b) => a + b, 0);

  const before = snapshot(root);

  console.log('-- --json');
  const j = watch(['--json', '--no-follow', '--since', 'all']);
  check('watch --json --no-follow exits 0', j.status === 0, j.stderr.slice(-300));
  const lines = jsonLines(j.stdout);
  check('every line is JSON with v: 1, and the output is ASCII only', lines.every((l) => l.v === 1) && /^[\x00-\x7f]*$/.test(j.stdout));
  check('the first line says what it watches: the ledger, since when, the limits', lines[0].type === 'start' && lines[0].ledger === P.ledgerPaths().log && lines[0].limits.dailyUsd === 10 && lines[0].follow === false);
  const d = lines.filter((l) => l.type === 'decision');
  check('decisions in ledger order: paid ×4, parked, denied ×2, stop, stopped', d.map((x) => x.status).join(',') === 'paid,paid,paid,parked,denied,paid,denied,stop,stopped', d.map((x) => x.status).join(','));
  const p2 = d[1];
  check('a paid line: amount, merchant, via (upstream/tool) and what let it through', p2.usd === 4 && p2.merchant === A && p2.via === 'coinbase/send' && p2.by === 'policy');
  check('a paid line carries the day budget after it (settled spends)', p2.budget?.limitUsd === 10 && p2.budget.day === today && typeof p2.budget.remainingUsd === 'number');
  const parked = d.find((x) => x.status === 'parked');
  check('a parked line: who decides (the owner, request id) and why', parked.usd === 3 && parked.by === 'owner ABCDEF0123456789' && /remaining daily budget/.test(parked.reason));
  check('a denied line: amount and the reason', d[4].usd === 30 && d[4].reason === 'above the hard cap' && d[4].via === 'x402');
  check('the stop line: by and reason; the refusal after it reads "stopped"', d[7].by === 'cli' && d[7].reason === 'drill' && d[7].seq === st.seq && d[8].status === 'stopped' && d[8].reason === 'spending is stopped');
  check('control and direction characters never reach the output', !JSON.stringify(d[6]).includes('\\u001b') && !JSON.stringify(d[6]).includes('\\u202e') && /refused \[2J \[31mRED override/.test(d[6].reason), d[6].reason);
  const status = lines.at(-1);
  check('the last line is the status: stopped (by, reason, seq), chain ok, today\'s budget', status.type === 'status' && status.stopped === true && status.stop.by === 'cli' && status.stop.reason === 'drill' && status.stop.seq === st.seq && status.chain.ok === true && status.budget.spentUsd === spentToday && status.budget.remainingUsd === Math.max(0, 10 - spentToday), JSON.stringify(status));

  const s1 = jsonLines(watch(['--json', '--no-follow', '--since', '1h']).stdout).filter((l) => l.type === 'decision');
  check('--since 1h leaves out the spend 90 minutes ago, and keeps its amount in the day total', s1.length === d.length - 1 && s1[0].usd === 4 && (old.toISOString().slice(0, 10) !== today || s1[0].budget.spentUsd === 6), `${s1.length} ${s1[0]?.budget?.spentUsd}`);
  const sToday = jsonLines(watch(['--json', '--no-follow']).stdout).filter((l) => l.type === 'decision');
  check('without --since: today (UTC) only', sToday.length === d.filter((x) => x.at.slice(0, 10) === today).length);
  check('--since with a bad value, a missing value or an unknown option: exit 2', watch(['--since', 'yesterday']).status === 2 && watch(['--since']).status === 2 && watch(['--colour']).status === 2);

  console.log('-- text');
  const t = watch(['--no-follow', '--since', 'all']);
  check('text mode exits 0, and without a terminal there is no colour', t.status === 0 && !t.stdout.includes('\x1b'), t.stderr.slice(-200));
  check('a header with the columns', /LEEWAY · watch/.test(t.stdout) && /UTC\s+STATUS\s+AMOUNT\s+MERCHANT/.test(t.stdout) && /LEFT TODAY/.test(t.stdout));
  check('rows: ● PAID $4.00 with the short address, ◐ PARKED with its reason, ✕ DENIED', /● PAID\s+\$4\.00\s+0x1111…1111/.test(t.stdout) && /◐ PARKED\s+\$3\.00/.test(t.stdout) && /└ above remaining daily budget/.test(t.stdout) && /✕ DENIED\s+\$30\.00\s+api\.example\.com/.test(t.stdout));
  check('the stop as a banner row and the refusal under it', /■ SPENDING STOPPED by cli, reason given by cli \(their words, not Leeway's\): "drill"/.test(t.stdout) && /■ STOPPED\s+\$1\.00/.test(t.stdout));
  check('the status line: budget bar, spent of the limit, what is left, STOPPED', /\[[#.]{20}\] \$\d+\.\d\d of \$10 spent today · \$\d+\.\d\d left\s+STOPPED since \d\d:\d\d UTC by cli/.test(t.stdout), t.stdout.split('\n').at(-2));
  check('the approval id is cut to 8 characters in the table (whole in --json)', /owner ABCDEF01\b/.test(t.stdout) && !t.stdout.includes('ABCDEF0123456789'));
  const c = watch(['--no-follow', '--since', 'all'], { tty: true });
  check('on a terminal: colour (green PAID, red-background stop banner) and a gold title', c.stdout.includes('\x1b[32m● PAID') && c.stdout.includes('\x1b[1;97;41m') && c.stdout.includes('\x1b[38;5;179m'));
  check('--no-color and NO_COLOR turn colour off on a terminal', !watch(['--no-follow', '--no-color'], { tty: true }).stdout.includes('\x1b[3') && !watch(['--no-follow'], { tty: true, env: { ...process.env, NO_COLOR: '1' } }).stdout.includes('\x1b[3'));
  check('no escape sequence from the ledger reaches the terminal (only the view\'s own)', !/\x1b\[2J/.test(c.stdout) && !c.stdout.includes('\u202e'));

  console.log('-- read-only');
  check('watch wrote nothing: every file under the scratch folder is as it was', sameSnap(before, snapshot(root)));
  // another process holds the ledger lock for 8 s: watch still reads, prints and exits (it never asks for the lock)
  const held = path.join(root, 'held'), released = path.join(root, 'released');
  const holder = spawn(process.execPath, ['--input-type=module', '-e', `
    import fs from 'node:fs';
    const P = await import(${JSON.stringify(pathToFileURL(path.join(SERVER, 'src', 'policy.js')).href)});
    const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    P.withLock(() => { fs.writeFileSync(${JSON.stringify(held)}, '1'); sleep(8000); });
    fs.writeFileSync(${JSON.stringify(released)}, '1');`], { cwd: SERVER, env: process.env, stdio: 'ignore' });
  await waitFor(() => fs.existsSync(held));
  const tl = Date.now();
  const wl = await new Promise((resolve) => { const ch = spawn(process.execPath, ['src/index.js', 'watch', '--json', '--no-follow', '--since', 'all'], { cwd: SERVER, env: process.env }); let o = ''; ch.stdout.on('data', (b) => { o += b; }); ch.on('exit', (code) => resolve({ code, out: o })); });
  check('while another process holds the ledger lock, watch reads the ledger and exits before the lock is let go', wl.code === 0 && !fs.existsSync(released) && jsonLines(wl.out).filter((l) => l.type === 'decision').length === d.length, `${Date.now() - tl} ms, released: ${fs.existsSync(released)}`);
  await new Promise((r) => holder.on('exit', r));

  console.log('-- follow');
  const f = spawn(process.execPath, ['src/index.js', 'watch', '--json', '--since', 'all'], { cwd: SERVER, env: process.env });
  let fo = '';
  f.stdout.on('data', (b) => { fo += b; });
  const fl = () => fo.split('\n').filter((l) => l.trim()).map((l) => { try { return JSON.parse(l); } catch { return {}; } });
  check('follow: the history first, then the status', await waitFor(() => fl().some((l) => l.type === 'status')));
  const r = P.resumeSpending({ by: 'cli' });
  const e1 = spend(1.25, B, mcp('circle', 'circle_transfer_usdc'));
  check('follow: a resume and a payment another process writes show up, in order', await waitFor(() => fl().some((l) => l.type === 'decision' && l.seq === e1.seq)) && fl().filter((l) => l.type === 'decision').slice(-2).map((l) => l.status).join(',') === 'resume,paid', fl().filter((l) => l.type === 'decision').slice(-2).map((l) => l.status).join(','));
  check('follow: the resume names the stop it lifts; the status says live again', r.resumed && fl().find((l) => l.status === 'resume')?.upTo === st.seq && await waitFor(() => fl().filter((l) => l.type === 'status').at(-1)?.stopped === false));
  const e2 = spend(0.75, A, mcp('coinbase', 'send'));
  // the day budget is per UTC day: when 00:00 UTC passes during the test (the Windows run of f7aab19c), the paid line is
  // the first day's after the spends of the new day only
  const sawE2 = await waitFor(() => fl().some((l) => l.seq === e2.seq));
  const b2 = fl().find((l) => l.seq === e2.seq)?.budget ?? {};
  const e1Day = fl().find((l) => l.seq === e1.seq)?.at?.slice(0, 10);
  const want = b2.day === today ? spentToday + 2 : e1Day === b2.day ? 2 : 0.75;
  check('follow: the paid line carries the day budget after it', sawE2 && b2.spentUsd === want, `${JSON.stringify(b2)} (want ${want}, e1 on ${e1Day}, test day ${today})`);
  f.kill();
  await new Promise((res) => f.on('exit', res));

  const ft = spawn(process.execPath, ['src/index.js', 'watch', '--no-color'], { cwd: SERVER, env: process.env });
  let fto = '';
  ft.stdout.on('data', (b) => { fto += b; });
  await waitFor(() => /LEFT TODAY/.test(fto) && /spent today/.test(fto));
  P.stopSpending({ by: 'telegram', reason: 'film take' });
  check('follow, text: a stop written by another process appears as a banner and in the status line', await waitFor(() => /■ SPENDING STOPPED by telegram(, |[^\n]*\n {11}└ )reason given by telegram \(their words, not Leeway's\): "film take"/.test(fto) && /STOPPED since \d\d:\d\d UTC by telegram/.test(fto)), fto.split('\n').slice(-3).join(' | '));
  ft.kill();
  await new Promise((res) => ft.on('exit', res));

  console.log('-- a broken ledger, a pre-0.6 ledger, no ledger');
  const bdir = path.join(root, 'broken');
  fs.mkdirSync(bdir);
  const raw = fs.readFileSync(path.join(dir, 'ledger.jsonl'), 'utf8').split('\n');
  raw[1] = raw[1].replace('"valueUsd":4', '"valueUsd":0.4');
  fs.writeFileSync(path.join(bdir, 'ledger.jsonl'), raw.join('\n'));
  fs.copyFileSync(path.join(dir, 'ledger.head.json'), path.join(bdir, 'ledger.head.json'));
  const benv = { ...process.env, ...stateEnv(bdir) };
  const bj = jsonLines(watch(['--json', '--no-follow', '--since', 'all'], { env: benv }).stdout);
  const bt = watch(['--no-follow', '--since', 'all'], { env: benv }).stdout;
  check('an edited ledger: the status says it fails verification, and no decision is shown from it', bj.some((l) => l.type === 'status' && l.chain.ok === false) && !bj.some((l) => l.type === 'decision') && /LEDGER FAILS VERIFICATION/.test(bt));
  const ldir = path.join(root, 'legacy');
  fs.mkdirSync(ldir);
  fs.writeFileSync(path.join(ldir, 'ledger.json'), JSON.stringify({ day: today, entries: [{ at: new Date().toISOString(), valueUsd: 1, counterparty: 'x.example', memo: 'old' }] }));
  const lj = jsonLines(watch(['--json', '--no-follow'], { env: { ...process.env, ...stateEnv(ldir) } }).stdout);
  check('only a pre-0.6 ledger.json: watch says so and does not import it (no ledger.jsonl written)', lj.some((l) => l.type === 'status' && /pre-0\.6/.test(l.chain?.error ?? '')) && !fs.existsSync(path.join(ldir, 'ledger.jsonl')) && fs.readdirSync(ldir).length === 1);
  const ndir = path.join(root, 'none');
  const nt = watch(['--no-follow'], { env: { ...process.env, ...stateEnv(ndir) } });
  check('no ledger yet: a clean empty view, and the state folder is not created', nt.status === 0 && /no ledger yet/.test(nt.stdout) && !fs.existsSync(ndir));

  // red team 1.9.0 pass 3: rows are measured in terminal columns, so no string can make the terminal wrap a row and put
  // text of its choice at column 0 (where it reads as a row of its own)
  const W = await import('../src/watch.js');
  const dw = (s) => W.width(s.replace(/\x1b\[[0-9;]*m/g, ''));
  const spoof = `${'\uff21'.repeat(43)}\u3164 23:59:59  \u25a0 SPENDING STOPPED by owner (telegram) \u2800\u2800`;
  for (const cols of [72, 100, 130]) {
    const rows = [
      ...W.rowOf(W.eventOf({ seq: 1, at: '2026-12-23T12:00:00.000Z', kind: 'policy_denied', usd: 3, counterparty: 'shop.example', reasons: [spoof] }), { color: true, cols, left: { remainingUsd: 4, limitUsd: 10 } }),
      ...W.rowOf(W.eventOf({ seq: 2, at: '2026-12-23T12:00:01.000Z', valueUsd: 0.5, counterparty: '\u5168'.repeat(40), tool: 'x402_pay', session: 'S'.repeat(30) }), { color: false, cols, left: { remainingUsd: 3.5, limitUsd: 10 } }),
      ...W.rowOf(W.eventOf({ seq: 3, at: '2026-12-23T12:00:02.000Z', kind: 'spend_stop', by: 'agent', reason: `${'x'.repeat(60)} 12:00:03  ● PAID  $0.01  evil.example ${'y'.repeat(80)}` }), { color: true, cols }),
    ];
    check(`wide characters, fillers and a long stop reason: every row fits a ${cols}-column terminal (nothing wraps to column 0)`, rows.every((r) => dw(r) <= cols) && rows.slice(1).every((r) => !/^\S/.test(r)), rows.map(dw).join(','));
  }
  check('blank-looking fillers (U+3164, U+2800) and other format characters never reach the terminal', !/[\u3164\u2800\u2060\u061c]/.test(W.rowOf(W.eventOf({ seq: 4, at: '2026-12-23T12:00:00.000Z', kind: 'policy_denied', usd: 1, counterparty: 'a\u2060b\u061c', reasons: ['x\u3164\u2800y'] }), { color: false, cols: 100 }).join('\n')));
  check('a short stop reason stays on the banner line', W.rowOf(W.eventOf({ seq: 5, at: '2026-12-23T12:00:00.000Z', kind: 'spend_stop', by: 'cli', reason: 'drill' }), { color: false, cols: 100 }).length === 1);
} finally {
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
console.log(failed ? `\n${failed} watch check(s) FAILED` : '\nall watch checks passed');
process.exit(failed ? 1 : 0);
