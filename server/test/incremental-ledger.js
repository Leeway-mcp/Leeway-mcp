// The incremental ledger verifier, the radar's incremental pass and the chunked idempotency expiry pass
// (docs/design/incremental-ledger.md):
//   - tamper scenarios under the incremental path, each in its own process with its own ledger (a process that saw the
//     ledger go backwards remembers it for life): truncate, rewrite an old entry (same length, different length, with
//     the chain recomputed), same-tick edits (in and beyond the last 64 KiB: background re-hash), swap the file, rewind
//     the head marker, appends by other processes (concurrent, under the lock), a partly written line, mtime tricks,
//     an old-byte edit plus an append, and the background re-hash scheduled after a burst of writes; (1.5.0) a same-length
//     edit to an earlier line read back through the compact cache (hashes and offsets), the passkey memo and the radar;
//   - equivalence: the incremental day totals (stateAt) and the radar's incremental pass (detectLive) against a full
//     recompute (the pre-change stateAt; detect over ledgerSnapshot) over random ledgers, fresh and appended to;
//   - the idempotency expiry pass stays within its budget and still expires everything, a chunk per pass.
// Offline, every file under a temp folder.
// (1.3.0) LEEWAY_UNKEYED_OWNER, the opt-out npm test sets for suites written before owner actions needed an owner key,
// survives this suite's LEEWAY_* scrubbing; test/owner-key.js tests the default.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const srcUrl = (f) => pathToFileURL(path.join(HERE, '..', 'src', f)).href;
const GENESIS = '0'.repeat(64);
const HOUR = 3_600_000, DAY = 24 * HOUR;
const canonical = (v) => (v && typeof v === 'object' && !Array.isArray(v)
  ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`
  : JSON.stringify(v));
const hashOf = ({ hash, ...rest }) => createHash('sha256').update(canonical(rest)).digest('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function rng(seed) { let a = seed >>> 0; return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
// chained JSONL lines (the format policy.js appends) for entry bodies, continuing from `prev` at seq `seq0` + 1
function chain(bodies, prev = GENESIS, seq0 = 0) {
  return bodies.map((b, i) => { const e = { seq: seq0 + i + 1, ...b, prev }; e.hash = hashOf(e); prev = e.hash; return JSON.stringify(e); });
}
const lastOf = (lines) => JSON.parse(lines[lines.length - 1]);
function envFor(dir) {
  return {
    LEEWAY_CONFIG: 'none', HOME: dir, USERPROFILE: dir,
    LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'), LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'),
    LEEWAY_IDEMPOTENCY: path.join(dir, 'idempotency'), LEEWAY_VERIFIED_DIR: path.join(dir, 'verified'), LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_OWNER_PUBKEY: '',
    LEEWAY_DAILY_LIMIT_USD: '100000', LEEWAY_PER_TX_LIMIT_USD: '10', LEEWAY_HARD_CAP_USD: '100', LEEWAY_MICRO_ALLOWANCE_USD: '1', LEEWAY_MAX_TX_PER_HOUR: '100000', LEEWAY_MAX_MICRO_PER_HOUR: '100000', LEEWAY_REQUIRE_APPROVAL: 'false',
    LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: '', LEEWAY_COUNTERPARTY_LIMITS: '', LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_APPROVAL_WEBHOOK: '', LEEWAY_AGENTS: '', LEEWAY_AGENT_ID: '',
  };
}
const scrubbed = () => { const e = { ...process.env }; for (const k of Object.keys(e)) if (k.startsWith('LEEWAY_') && k !== 'LEEWAY_UNKEYED_OWNER') delete e[k]; return e; };

/* ================= tamper scenarios (one child process each) ================= */

const N = 400; // about 150 KiB: well past the 64 KiB tail the request path compares
function baseBodies(n, t0) {
  return Array.from({ length: n }, (_, i) => { const at = new Date(t0 + i * 60_000).toISOString(); return { at, day: at.slice(0, 10), valueUsd: 0.5, counterparty: `m${i % 7}.example`, memo: `tx 0x${createHash('sha256').update(String(i)).digest('hex')} on base-sepolia`, tool: 'tx', chain: 'base-sepolia' }; });
}
// entry i (0-based) of `lines` changed by fn; `rechain`: every hash from there on recomputed (a valid chain)
function edited(lines, i, fn, rechain = false) {
  const es = lines.map((l) => JSON.parse(l));
  es[i] = fn({ ...es[i] });
  if (!rechain) { const out = [...lines]; out[i] = JSON.stringify(es[i]); return out; }
  const bodies = es.map(({ seq, prev, hash, ...b }) => b);
  return chain(bodies);
}
const flipDigit = (s) => s.replace(/0x([0-9a-f])/, (m, c) => `0x${c === 'a' ? 'b' : 'a'}`);

async function scenario(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `leeway-incr-${name}-`));
  Object.assign(process.env, envFor(dir));
  const log = process.env.LEEWAY_LEDGER_LOG, head = path.join(dir, 'ledger.head.json');
  const results = [];
  const check = (label, ok, detail = '') => results.push({ label: `${name}: ${label}`, ok: Boolean(ok), detail: ok ? '' : String(detail).slice(0, 400) });
  const t0 = Date.now() - 2 * DAY;
  const lines = chain(baseBodies(N, t0));
  const text = (ls) => ls.join('\n') + '\n';
  fs.writeFileSync(log, text(lines));
  fs.writeFileSync(head, JSON.stringify({ seq: N, hash: lastOf(lines).hash, at: lastOf(lines).at }));
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(log, old, old);
  const P = await import(srcUrl('policy.js'));
  const R = await import(srcUrl('radar.js'));
  const evalNow = () => P.evaluate({ valueUsd: 0.5, merchant: 'shop.example' });
  const state = () => { evalNow(); const s = P.ledgerChainState(), live = P.ledgerLive(); return { chainOk: s.chainOk, lines: s.lines, live, rw: P.ledgerRewind() }; };
  const settle = async () => { await sleep(2100); evalNow(); }; // the cache's last look at the file is settled (no same-tick ambiguity)
  const s0 = state();
  check('control: the generated ledger verifies through the cache', s0.chainOk && s0.lines === N && s0.live.ok && !s0.rw.rewound && P.verifyLedgerFull().ok, JSON.stringify({ ...s0, live: s0.live.ok }));
  await settle();
  const gen0 = P.ledgerLive().gen;
  const otherProcess = (code) => new Promise((res, rej) => {
    const c = spawn(process.execPath, ['--input-type=module', '-e', `const P = await import(${JSON.stringify(srcUrl('policy.js'))}); ${code}`], { env: { ...scrubbed(), ...envFor(dir) }, stdio: ['ignore', 'ignore', 'pipe'] });
    let err = ''; c.stderr.on('data', (d) => { err += d; });
    c.on('exit', (code2) => (code2 === 0 ? res() : rej(new Error(`child exit ${code2}: ${err.slice(-500)}`))));
  });

  switch (name) {
    case 'truncate': {
      fs.truncateSync(log, Buffer.byteLength(text(lines.slice(0, N - 3))));
      const s = state();
      check('a truncated ledger is a rewind this process remembers', s.lines === N - 3 && s.rw.rewound && s.rw.kind === 'process', JSON.stringify(s.rw));
      check('verify_ledger fails on it', !P.verifyLedgerFull().ok);
      break;
    }
    case 'rewrite-same-length': {
      const st = fs.statSync(log);
      fs.writeFileSync(log, text(edited(lines, 4, (e) => ({ ...e, memo: flipDigit(e.memo) }))));
      fs.utimesSync(log, st.atime, st.mtime); // mtime restored: only ctime shows the write
      const s = state();
      check('an old entry rewritten with the same length (mtime restored) is seen on the next call', !s.chainOk && !s.live.ok && s.live.firstBadSeq === 5, JSON.stringify({ chainOk: s.chainOk, bad: s.live.firstBadSeq }));
      check('the radar pass reports ledger_unverified at that entry', (() => { const a = R.detectLive(); return a.length === 1 && a[0].rule === 'ledger_unverified' && a[0].seqs[0] === 5; })());
      await sleep(50); // a later file-clock tick than the edit (within one tick, only content tells: see same-tick-deep)
      fs.writeFileSync(log, text(lines));
      fs.utimesSync(log, st.atime, st.mtime);
      const r = state();
      check('the restore is seen too (chain intact, no rewind)', r.chainOk && r.live.ok && !r.rw.rewound, JSON.stringify({ chainOk: r.chainOk, rw: r.rw }));
      break;
    }
    case 'same-tick-deep': {
      fs.writeFileSync(log, text(edited(lines, 4, (e) => ({ ...e, memo: flipDigit(e.memo) }))));
      P._assumeSameTickForTest(); // as if the edit kept every file time (within one clock tick of the last change)
      const s = state();
      check('documented gap: a same-tick edit beyond the last 64 KiB is not re-hashed on the request path', s.chainOk && s.live.gen === gen0, JSON.stringify({ chainOk: s.chainOk }));
      const v = await P.reverifyLedger();
      const r = state();
      check('the background re-hash finds it and the cache starts over', v.ok === false && !r.chainOk && r.live.firstBadSeq === 5 && r.live.gen !== gen0, JSON.stringify({ v, chainOk: r.chainOk, bad: r.live.firstBadSeq }));
      check('the radar pass then reports ledger_unverified', R.detectLive()[0]?.rule === 'ledger_unverified');
      break;
    }
    case 'same-tick-tail': {
      fs.writeFileSync(log, text(edited(lines, N - 3, (e) => ({ ...e, memo: flipDigit(e.memo) }))));
      P._assumeSameTickForTest({ settled: false });
      const s = state();
      check('a same-tick edit within the last 64 KiB is seen on the next call (tail compare)', !s.chainOk && s.live.firstBadSeq === N - 2, JSON.stringify({ chainOk: s.chainOk, bad: s.live.firstBadSeq }));
      break;
    }
    case 'rewrite-shorter':
    case 'rewrite-longer': {
      const d = name === 'rewrite-shorter' ? (m) => m.slice(0, -1) : (m) => `${m}x`;
      fs.writeFileSync(log, text(edited(lines, 4, (e) => ({ ...e, memo: d(e.memo) }))));
      const s = state();
      check('an old entry rewritten with a different length is seen on the next call', !s.chainOk && s.live.firstBadSeq === 5, JSON.stringify({ chainOk: s.chainOk, bad: s.live.firstBadSeq }));
      break;
    }
    case 'recompute-chain': {
      fs.writeFileSync(log, text(edited(lines, 4, (e) => ({ ...e, valueUsd: 0.05 }), true)));
      const s = state();
      check('a rewrite with the chain recomputed verifies, but is a rewind this process remembers', s.chainOk && s.rw.rewound && s.rw.kind === 'process', JSON.stringify(s.rw));
      check('verify_ledger fails on it (went backwards)', P.verifyLedgerFull().ok === false);
      break;
    }
    case 'swap-file': {
      fs.writeFileSync(`${log}.new`, text(lines));
      fs.renameSync(`${log}.new`, log);
      const s = state();
      check('the same bytes in a new file (rename over it): re-read, no rewind', s.chainOk && s.live.gen !== gen0 && !s.rw.rewound, JSON.stringify({ gen: [gen0, s.live.gen], rw: s.rw }));
      fs.writeFileSync(`${log}.new`, text(edited(lines, 4, (e) => ({ ...e, valueUsd: 0.05 }), true)));
      fs.renameSync(`${log}.new`, log);
      const r = state();
      check('a rebuilt ledger swapped in is a rewind', r.chainOk && r.rw.rewound && r.rw.kind === 'process', JSON.stringify(r.rw));
      break;
    }
    case 'rewind-head': {
      const h = (m) => { fs.writeFileSync(head, JSON.stringify(m)); return P.ledgerRewind(); };
      const e300 = JSON.parse(lines[299]);
      check('head marker beyond the ledger: shorter', h({ seq: N + 5, hash: 'f'.repeat(64), at: e300.at }).kind === 'shorter');
      check('head marker naming an earlier entry with another hash: different', h({ seq: 300, hash: 'e'.repeat(64), at: e300.at }).kind === 'different');
      check('head marker naming an earlier entry correctly: not a rewind (read from the cache)', h({ seq: 300, hash: e300.hash, at: e300.at }).rewound === false);
      fs.rmSync(head);
      check('head marker deleted: no-marker', P.ledgerRewind().kind === 'no-marker');
      h({ seq: N, hash: lastOf(lines).hash, at: lastOf(lines).at });
      check('restored marker: no rewind', P.ledgerRewind().rewound === false);
      break;
    }
    case 'other-process': {
      await otherProcess("for (let i = 0; i < 5; i++) P.record({ valueUsd: 0.25, counterparty: 'other.example', memo: 'other ' + i });");
      const s = state();
      check('appends by another process are ingested incrementally (no re-read)', s.chainOk && s.lines === N + 5 && s.live.gen === gen0 && !s.rw.rewound, JSON.stringify({ lines: s.lines, gen: [gen0, s.live.gen] }));
      const racers = [0, 1].map((j) => otherProcess(`for (let i = 0; i < 20; i++) P.record({ valueUsd: 0.1, counterparty: 'race${j}.example', memo: 'race ' + i });`));
      for (let i = 0; i < 20; i++) { P.record({ valueUsd: 0.1, counterparty: 'here.example', memo: `here ${i}` }); await sleep(5); }
      await Promise.all(racers);
      const r = state(), v = P.verifyLedgerFull();
      check('three processes appending at once under the lock: one chain, the cache equals the file', v.ok && v.entries === N + 65 && r.lines === N + 65 && r.chainOk && r.live.gen === gen0 && r.live.head === v.head, JSON.stringify({ v: v.entries, lines: r.lines, gen: [gen0, r.live.gen] }));
      break;
    }
    case 'partial-line': {
      const [next] = chain([{ at: new Date().toISOString(), day: new Date().toISOString().slice(0, 10), valueUsd: 1, counterparty: 'late.example', memo: 'partial' }], lastOf(lines).hash, N);
      fs.appendFileSync(log, next.slice(0, 40));
      const s = state();
      check('a partly written line waits (not ingested, not a break)', s.chainOk && s.lines === N && s.live.gen === gen0);
      fs.appendFileSync(log, `${next.slice(40)}\n`);
      const r = state();
      check('once complete it is ingested and verified incrementally', r.chainOk && r.lines === N + 1 && r.live.gen === gen0 && !r.rw.rewound, JSON.stringify({ lines: r.lines, gen: [gen0, r.live.gen] }));
      const [after] = chain([{ at: new Date().toISOString(), day: new Date().toISOString().slice(0, 10), valueUsd: 1, counterparty: 'late.example', memo: 'after garbage' }], JSON.parse(next).hash, N + 1);
      fs.appendFileSync(log, '{"garbage":');
      fs.appendFileSync(log, `${after}\n`);
      const g = state();
      check('a torn line followed by a valid one breaks the chain at that line', !g.chainOk && g.live.firstBadSeq === N + 2, JSON.stringify({ chainOk: g.chainOk, bad: g.live.firstBadSeq }));
      break;
    }
    case 'mtime-tricks': {
      const future = new Date(Date.now() + HOUR);
      fs.utimesSync(log, future, future);
      const s = state();
      check('mtime moved to the future: re-read, still intact', s.chainOk && !s.rw.rewound && s.live.gen !== gen0);
      fs.writeFileSync(log, text(edited(lines, N - 3, (e) => ({ ...e, memo: flipDigit(e.memo) }))));
      fs.utimesSync(log, future, future);
      const e = state();
      check('an in-place edit with the future mtime put back is seen', !e.chainOk && e.live.firstBadSeq === N - 2);
      fs.writeFileSync(log, text(lines));
      const past = new Date(Date.now() - 30 * DAY);
      fs.utimesSync(log, past, past);
      const p = state();
      check('restored with an mtime a month back: re-read, intact', p.chainOk && !p.rw.rewound);
      const st = fs.statSync(log);
      await sleep(50);
      fs.writeFileSync(log, text(edited(lines, 4, (x) => ({ ...x, memo: flipDigit(x.memo) }))));
      fs.utimesSync(log, st.atime, st.mtime);
      const q = state();
      check('an old-entry edit with that past mtime restored is seen (ctime)', !q.chainOk && q.live.firstBadSeq === 5);
      break;
    }
    case 'old-edit-plus-append': {
      const kept = edited(lines, 4, (e) => ({ ...e, memo: flipDigit(e.memo) }));
      const [next] = chain([{ at: new Date().toISOString(), day: new Date().toISOString().slice(0, 10), valueUsd: 1, counterparty: 'late.example', memo: 'appended' }], lastOf(lines).hash, N);
      fs.writeFileSync(log, text([...kept, next]));
      const s = state();
      check('documented gap: an old-byte edit plus an append that keeps the tail is ingested on the request path', s.lines === N + 1);
      const v = await P.reverifyLedger();
      const r = state();
      check('the background re-hash finds the edit', v.ok === false && !r.chainOk && r.live.firstBadSeq === 5, JSON.stringify({ v, bad: r.live.firstBadSeq }));
      break;
    }
    case 'background-after-burst': {
      for (let i = 0; i < 3; i++) P.record({ valueUsd: 0.1, counterparty: 'burst.example', memo: `burst ${i}` });
      const now = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean);
      fs.writeFileSync(log, text(edited(now, 4, (e) => ({ ...e, memo: flipDigit(e.memo) }))));
      P._assumeSameTickForTest({ settled: false });
      const s = state();
      check('control: the deep same-tick edit is not seen at once', s.chainOk);
      // due SETTLE_MS after the burst, and at most every REVERIFY_GAP_MS (10 s; the cold read's own check ran at start-up)
      let r = state();
      for (let i = 0; i < 30 && r.chainOk; i++) { await sleep(500); r = state(); }
      check('the background re-hash scheduled after the burst found it without being called', !r.chainOk && r.live.firstBadSeq === 5, JSON.stringify({ chainOk: r.chainOk }));
      break;
    }
    case 'times-restored-rechain': {
      // red team AB-1: on Windows the owner can put every NTFS time back, ChangeTime included, after an in-place write.
      // Simulated portably: the forged file's identity is taken as the one last seen, and as settled
      const forged = edited(lines, 10, (e) => ({ ...e, memo: flipDigit(e.memo) }), true); // same length, chain recomputed
      const m10 = JSON.parse(lines[9]);
      fs.writeFileSync(log, text(forged));
      fs.writeFileSync(head, JSON.stringify({ seq: 10, hash: m10.hash, at: m10.at })); // marker lowered: a fresh reader agrees
      P._settleClockForTest(3_600_000); // its times read as an hour old: put back
      P._assumeSameTickForTest({ settled: true });
      const s = state();
      check('a same-size rebuilt history with every file time put back is seen on the next call (the head record differs)', s.rw.rewound && s.rw.kind === 'process', JSON.stringify(s.rw));
      check('verify_ledger fails on it', !P.verifyLedgerFull().ok);
      check('and every spend that moves value is blocked', evalNow().decision === 'deny');
      break;
    }
    case 'times-restored-deep': {
      fs.writeFileSync(log, text(edited(lines, 5, (e) => ({ ...e, memo: flipDigit(e.memo) })))); // chain broken at 6, tail kept
      P._settleClockForTest(3_600_000);
      P._assumeSameTickForTest({ settled: true });
      check('control: the request path alone does not re-read the middle of the file', state().chainOk);
      const v = P.verifyLedgerFull();
      const s = state();
      check('verify_ledger fails AND makes the cache start over (prefix digest), so decisions see it at once', !v.ok && !s.chainOk && s.live.firstBadSeq === 6 && evalNow().decision === 'deny', JSON.stringify({ v: v.ok, chainOk: s.chainOk, bad: s.live.firstBadSeq }));
      break;
    }
    case 'times-restored-snapshot': {
      fs.writeFileSync(log, text(edited(lines, 5, (e) => ({ ...e, memo: flipDigit(e.memo) }))));
      P._settleClockForTest(3_600_000);
      P._assumeSameTickForTest({ settled: true });
      const snap = P.ledgerSnapshot();
      check('ledgerSnapshot (radar reports, export) fails and the cache starts over too', !snap.ok && snap.firstBadSeq === 6 && !state().chainOk, JSON.stringify({ ok: snap.ok, bad: snap.firstBadSeq }));
      break;
    }
    case 'unterminated-tail': {
      // red team AB-4: an unterminated tail is scanned once, never re-read on every call, and has a length cap
      fs.appendFileSync(log, '{"seq":' + 'x'.repeat(2 * 1024 * 1024));
      evalNow();
      const orig = fs.readSync;
      let bytes = 0;
      fs.readSync = function (...a) { const n = orig.apply(this, a); bytes += n; return n; };
      try { for (let i = 0; i < 5; i++) evalNow(); } finally { fs.readSync = orig; }
      check('later decisions read no more of it (only the tail compare and the head marker)', bytes < 5 * (64 * 1024 + 4096), `${bytes} bytes for 5 decisions`);
      const s = state();
      check('a line past the 1 MiB cap breaks the chain (fail closed), the entries before it stay ingested', !s.chainOk && s.lines === N && /longer than/.test(s.live.error) && evalNow().decision === 'deny', JSON.stringify({ chainOk: s.chainOk, lines: s.lines, err: s.live.error }));
      break;
    }
    case 'torn-line-append': {
      const before = P.agentBudget().spentTodayUsd;
      fs.appendFileSync(log, '{');
      evalNow();
      P.record({ valueUsd: 0.9, counterparty: 'x.example', memo: 'real spend' });
      const all = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean);
      check('a torn line never swallows the next real entry: it is ended first, the entry is a line of its own', all.at(-2) === '{' && JSON.parse(all.at(-1)).memo === 'real spend', JSON.stringify(all.slice(-2)).slice(0, 200));
      const v = P.verifyLedgerFull();
      check('the chain fails at the torn line, and the real spend still counts', !v.ok && v.firstBadSeq === N + 1 && Math.abs(P.agentBudget().spentTodayUsd - (before + 0.9)) < 1e-9, JSON.stringify({ v: v.firstBadSeq, spent: [before, P.agentBudget().spentTodayUsd] }));
      break;
    }
    case 'unreadable': {
      // red team AB-5: a ledger that cannot be read in full (another process's byte-range lock, an I/O error) is a failed
      // check, never an empty ledger; simulated by failing the full reads, as a lock on byte 0 does
      const busy = () => Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
      const origRead = fs.readFileSync, origOpen = fs.promises.open;
      let calls = 0;
      const off = P.onLedgerReverifyFailed(() => { calls++; });
      fs.readFileSync = function (f, ...a) { if (String(f) === log) throw busy(); return origRead.call(this, f, ...a); };
      fs.promises.open = async function (f, ...a) { if (String(f) === log) throw busy(); return origOpen.call(this, f, ...a); };
      try {
        const v = P.verifyLedgerFull();
        check('verify_ledger says the ledger cannot be read (not ok, not 0 entries of a valid ledger)', !v.ok && /cannot be read \(EBUSY\)/.test(v.error), JSON.stringify(v).slice(0, 200));
        const r = await P.reverifyLedger();
        check('the background re-hash reports a failure and tells the listeners (radar)', r.ok === false && r.unreadable && calls >= 1, JSON.stringify({ r, calls }));
        check('the radar pass reports ledger_unverified (unreadable)', R.detectLive()[0]?.key === 'ledger_unverified:unreadable');
        check('every spend that moves value is blocked meanwhile', evalNow().decision === 'deny');
      } finally { fs.readFileSync = origRead; fs.promises.open = origOpen; off(); }
      const r2 = await P.reverifyLedger();
      check('once readable again, a completed re-hash lifts it', r2.ok === true && evalNow().decision === 'allow' && R.detectLive().length === 0, JSON.stringify(r2));
      break;
    }
    case 'same-length-earlier-line': {
      // 1.5.0 memory round: the cache keeps chain hashes and line offsets instead of entries, the passkey memo keeps byte
      // ranges instead of records. A same-length edit to an earlier line, made within one file-clock tick (so the request
      // path's time and tail checks cannot see it), must still be caught wherever entries are read back
      const at = new Date(Date.now() - DAY).toISOString(), day = at.slice(0, 10), sig = Buffer.alloc(64, 7).toString('base64');
      const extra = chain([
        { at, day, kind: 'approval_decided', approval: 'A1B2C3', paramsHash: 'f'.repeat(64), decision: 'approve', by: 'owner', proof: { via: 'owner', sig } },
        { at, day, kind: 'passkey_revoked', cred: 'ab'.repeat(16), label: 'first', anchor: { seq: N + 1, hash: 'x' }, proof: { via: 'owner', sig } },
        { at, day, kind: 'passkey_revoked', cred: 'cd'.repeat(16), label: 'second' },
      ], lastOf(lines).hash, N);
      const all = [...lines, ...extra];
      fs.appendFileSync(log, text(extra));
      fs.writeFileSync(head, JSON.stringify({ seq: all.length, hash: lastOf(all).hash, at }));
      const s1 = state();
      const pk1 = P.ledgerPasskeys(), dec1 = P.ledgerDecisionsOf(['A1B2C3']);
      const live1 = P.ledgerLive();
      check('control: the verified entries read back from the file equal the ledger (from the start and from a later entry)', s1.chainOk && live1.n === all.length && JSON.stringify(live1.entries) === JSON.stringify(all.map((l) => JSON.parse(l))) && JSON.stringify(live1.entriesFrom(N - 2)) === JSON.stringify(all.slice(N - 2).map((l) => JSON.parse(l))) && live1.entriesFrom(all.length).length === 0);
      check('control: a spend read back is the object the day totals hold (one copy)', live1.entriesFrom(N - 1)[0] === P.ledgerLive().entriesFrom(N - 1)[0]);
      check('control: passkey state and the first decision come from the compact records', pk1 && pk1.revocations.length === 2 && pk1.revocations[0].label === 'first' && pk1.revocations[0].proof.sig === sig && pk1.revocations[1].proof === undefined && P.ledgerPasskeys({ only: new Set(['cd'.repeat(16)]) }).revocations.map((r) => r.label).join() === 'second' && dec1.get('A1B2C3')?.decision === 'approve' && dec1.get('A1B2C3')?.proof?.sig === sig && dec1.get('A1B2C3').seq === N + 1, JSON.stringify({ pk: pk1?.revocations, dec: [...dec1] }));
      // the head marker check reads the marked entry's hash from the cache's verified hashes
      const markAt = (seq, hash) => fs.writeFileSync(head, JSON.stringify({ seq, hash, at }));
      markAt(10, JSON.parse(all[9]).hash);
      const okMark = P.ledgerRewind();
      markAt(10, JSON.parse(all[10]).hash);
      const badMark = P.ledgerRewind();
      markAt(-1, '');
      const negMark = P.ledgerRewind();
      markAt(all.length, lastOf(all).hash);
      check('the head marker check uses the verified hash of the marked entry (an earlier seq: right hash passes, wrong hash and a bogus seq are a rewind)', !okMark.rewound && badMark.rewound && badMark.kind === 'different' && negMark.rewound, JSON.stringify({ okMark, badMark, negMark }));
      const liveA = P.ledgerLive(), liveB = P.ledgerLive(), size0 = fs.statSync(log).size;
      fs.writeFileSync(log, text(edited(all, 4, (e) => ({ ...e, memo: flipDigit(e.memo) }))));
      P._assumeSameTickForTest(); // as if the edit kept every file time
      check('the edit keeps the length and the request path does not see it (documented gap)', fs.statSync(log).size === size0 && P.ledgerChainState().chainOk);
      let errA = null; try { liveA.entriesFrom(2); } catch (e) { errA = e; }
      const after = P.ledgerLive();
      check('re-reading from a later entry checks each line against its verified chain hash: it throws and the cache starts over at once', errA?.code === 'ELEDGERCHANGED' && !after.ok && after.firstBadSeq === 5, JSON.stringify({ err: errA?.message, ok: after.ok, bad: after.firstBadSeq }));
      let errB = null; try { void liveB.entries; } catch (e) { errB = e; }
      check('re-reading from the start checks the bytes against the running digest: it throws too', errB?.code === 'ELEDGERCHANGED', String(errB?.message));
      check('the radar pass reports ledger_unverified at that entry', (() => { const a = R.detectLive(); return a.length === 1 && a[0].rule === 'ledger_unverified' && a[0].seqs[0] === 5; })());
      check('passkey state fails closed (the memo prefix digest no longer matches; the full check fails at entry 5)', P.ledgerPasskeys() === null && P.ledgerPasskeys({ only: new Set() }) === null);
      check('no decision is read from the ledger, verify_ledger fails at entry 5, and spending is refused', P.ledgerDecisionsOf(['A1B2C3']).size === 0 && P.verifyLedger().firstBadSeq === 5 && evalNow().decision === 'deny');
      break;
    }
    case 'radar-reread-same-tick': {
      // the radar's incremental pass reads the entries appended since its last pass again: a same-tick, same-length edit to
      // one of them that the request path cannot see (more than 64 KiB before the end, file times kept) never reaches its index
      R.detectLive(); // the index is at the head
      const more = chain(baseBodies(300, Date.now() - HOUR), lastOf(lines).hash, N);
      const all = [...lines, ...more];
      fs.appendFileSync(log, text(more));
      fs.writeFileSync(head, JSON.stringify({ seq: all.length, hash: lastOf(all).hash, at: lastOf(all).at }));
      P.ledgerChainState(); // ingested and verified, the radar not run yet
      fs.writeFileSync(log, text(edited(all, N, (e) => ({ ...e, memo: flipDigit(e.memo) })))); // the first new line
      P._assumeSameTickForTest();
      check('the request path does not see it (more than 64 KiB before the end, file times kept)', Buffer.byteLength(text(more.slice(1))) > 64 * 1024 && P.ledgerChainState().chainOk && P.ledgerLive().ok);
      const a = R.detectLive();
      check('the radar pass reads the new entries back, finds the edit, and reports ledger_unverified at it', a.length === 1 && a[0].rule === 'ledger_unverified' && a[0].seqs[0] === N + 1, JSON.stringify(a.map((x) => [x.rule, x.seqs])));
      check('the cache started over: spending is refused', !P.ledgerChainState().chainOk && evalNow().decision === 'deny');
      break;
    }
    default: check('known scenario', false, name);
  }
  process.stdout.write(`RESULT ${JSON.stringify(results)}\n`);
  process.exit(0);
}

const SCENARIOS = ['truncate', 'rewrite-same-length', 'same-tick-deep', 'same-tick-tail', 'rewrite-shorter', 'rewrite-longer', 'recompute-chain', 'swap-file', 'rewind-head', 'other-process', 'partial-line', 'mtime-tricks', 'old-edit-plus-append', 'background-after-burst', 'times-restored-rechain', 'times-restored-deep', 'times-restored-snapshot', 'unterminated-tail', 'torn-line-append', 'unreadable', 'same-length-earlier-line', 'radar-reread-same-tick'];

if (process.argv[2] === '--scenario') await scenario(process.argv[3]);

let passed = 0, failed = 0;
const check = (label, ok, detail = '') => { if (ok) { passed++; console.log(`✓ ${label}`); } else { failed++; console.log(`✗ ${label}${detail ? `  · ${detail}` : ''}`); } };

{
  const runOne = (name) => new Promise((res) => {
    const c = spawn(process.execPath, [fileURLToPath(import.meta.url), '--scenario', name], { env: scrubbed(), stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    c.stdout.on('data', (d) => { out += d; }); c.stderr.on('data', (d) => { err += d; });
    c.on('exit', (code) => {
      const line = out.split('\n').find((l) => l.startsWith('RESULT '));
      res(line ? JSON.parse(line.slice(7)) : [{ label: `${name}: scenario ran`, ok: false, detail: `exit ${code}: ${err.slice(-600)}` }]);
    });
  });
  const queue = [...SCENARIOS], all = [];
  await Promise.all(Array.from({ length: 4 }, async () => { while (queue.length) { const n = queue.shift(); all.push([n, await runOne(n)]); } }));
  for (const n of SCENARIOS) for (const r of all.find(([m]) => m === n)[1]) check(r.label, r.ok, r.detail);
}

/* ================= equivalence: incremental == full recompute over random ledgers ================= */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-incr-eq-'));
Object.assign(process.env, envFor(dir));
const log = process.env.LEEWAY_LEDGER_LOG;
const claimsFile = path.join(dir, 'ledger.claims.json');
const P = await import(srcUrl('policy.js'));
const R = await import(srcUrl('radar.js'));
const I = await import(srcUrl('idempotency.js'));

// the stateAt() of before this change, over parsed entries (the reference); per-counterparty totals summed raw and
// rounded once, as since 1.0.4
const round = (n) => Number(n.toFixed(6));
const dayOf = (t) => new Date(t).toISOString().slice(0, 10);
const agentOf = (x) => (x?.agentId == null ? null : String(x.agentId));
const sameAgent = (x, id) => agentOf(x) === (id == null || id === '' ? null : String(id));
function stateRef(entries, claims, now, agent) {
  const byDay = new Map();
  for (const e of entries) { if (typeof e.valueUsd !== 'number' || (e.kind && e.kind !== 'mandate_used')) continue; if (!byDay.has(e.day)) byDay.set(e.day, []); byDay.get(e.day).push(e); }
  const t = new Date(now).getTime(), day = dayOf(t);
  const mine = agent === undefined ? () => true : (x) => sameAgent(x, agent);
  const pending = claims.filter((x) => typeof x.at === 'number' && x.at <= t && (agent === undefined || sameAgent({ agentId: x.agent }, agent))).map((x) => ({ at: new Date(x.at).toISOString(), day: dayOf(x.at), valueUsd: x.usd, counterparty: x.who || '', ...(x.action && { action: x.action }), ...(!x.journal && { open: true }) }));
  // since 1.5.3 an open hold (not yet journalled) counts in today's totals whatever day it was asked on
  const today = [...(byDay.get(day) ?? []).filter(mine), ...pending.filter((e) => e.open || e.day === day)];
  const byCounterparty = {};
  for (const e of today) if (e.counterparty) byCounterparty[e.counterparty] = (byCounterparty[e.counterparty] ?? 0) + e.valueUsd;
  for (const k of Object.keys(byCounterparty)) byCounterparty[k] = round(byCounterparty[k]); // since 1.0.4: summed raw, rounded once
  const hour = [...[...new Set([dayOf(t - HOUR), day])].flatMap((d) => (byDay.get(d) ?? []).filter(mine)), ...pending]
    .filter((e) => { const at = Date.parse(e.at); return at > t - HOUR && at <= t; });
  return { day, today, byCounterparty, spentUsd: round(today.reduce((a, e) => a + e.valueUsd, 0)), lastHour: { transactions: hour.length, microPayments: hour.filter((e) => e.valueUsd > 0 && e.valueUsd <= P.policy.microAllowanceUsd).length } };
}
const fileEntries = () => fs.readFileSync(log, 'utf8').split('\n').filter((s) => s.trim()).map((s) => JSON.parse(s));
const norm = (s) => JSON.stringify({ day: s.day, spentUsd: s.spentUsd, lastHour: s.lastHour, byCounterparty: Object.entries(s.byCounterparty), today: s.today });

{
  const T = Date.parse('2026-12-07T00:30:00.000Z');
  const genSpends = (rand, n, from, to, jitter) => {
    const ts = Array.from({ length: n }, () => from + Math.floor(rand() * (to - from))).sort((a, b) => a - b);
    if (jitter) for (let i = 1; i < ts.length; i++) if (rand() < 0.08) ts[i] -= Math.floor(rand() * 10 * 60_000); // slightly out of order
    return ts.map((t) => {
      const at = new Date(t).toISOString();
      const v = [0, 0.3, 0.99, 1, 1.0000001, 2.5, 0.1 + rand() * 30, rand() * 0.9, 7.123456789][Math.floor(rand() * 9)];
      const body = { at, day: rand() < 0.03 ? dayOf(t - DAY) : at.slice(0, 10), valueUsd: Number(v.toFixed(Math.floor(rand() * 9))), counterparty: ['', 'a.example', 'b.example', '0x' + '1'.repeat(40), 'c.example'][Math.floor(rand() * 5)], memo: 'eq' };
      const ag = rand(); if (ag < 0.3) body.agentId = 'a1'; else if (ag < 0.5) body.agentId = 'a2';
      return rand() < 0.1 ? { kind: 'policy_denied', at, day: at.slice(0, 10), usd: 5 } : rand() < 0.05 ? { kind: 'mandate_used', mandate: 'M1', ...body } : body;
    });
  };
  let compared = 0, mismatches = [];
  for (let seed = 1; seed <= 8; seed++) {
    const rand = rng(seed);
    let lines = chain(genSpends(rand, 300 + Math.floor(rand() * 400), T - 2 * DAY, T + 3 * HOUR, seed % 2));
    fs.writeFileSync(log, lines.join('\n') + '\n');
    const claims = Array.from({ length: Math.floor(rand() * 5) }, () => ({ at: T - Math.floor(rand() * 2 * HOUR) + HOUR, usd: Number((rand() * 3).toFixed(2)), who: ['a.example', '', 'd.example'][Math.floor(rand() * 3)], until: Date.now() + DAY, ...(rand() < 0.5 && { agent: 'a1' }) }));
    fs.writeFileSync(claimsFile, JSON.stringify({ claims }));
    for (let round2 = 0; round2 < 3; round2++) {
      const es = fileEntries();
      for (const now of [T, T - 31 * 60_000, T + 2 * HOUR, T - 20 * HOUR, T + 59 * 60_000]) {
        for (const agent of [undefined, null, 'a1', 'a2', 'zz', '']) {
          const a = norm(P._stateAtForTest(now, agent)), b = norm(stateRef(es, claims, now, agent));
          compared++;
          if (a !== b && mismatches.length < 3) mismatches.push({ seed, round2, now, agent, a: a.slice(0, 300), b: b.slice(0, 300) });
        }
      }
      // append more (incremental ingestion), including entries at the window edges
      const more = chain(genSpends(rand, 40, Math.max(T - 2 * HOUR, Date.parse(lastOf(lines).at)), T + 3 * HOUR, seed % 2), lastOf(lines).hash, lines.length);
      fs.appendFileSync(log, more.join('\n') + '\n');
      lines = [...lines, ...more];
    }
  }
  check(`policy: incremental day totals == the previous full stateAt (${compared} comparisons over 8 random ledgers, in time order and slightly out of order, fresh and appended to, 6 agent filters, pending claims)`, mismatches.length === 0, JSON.stringify(mismatches));
}

{
  // radar: rich random ledgers (every rule has material), times clustered in the last day, some out of order
  const cps = ['a.example', 'b.example', 'c.example', '0x' + '2'.repeat(40), 'd.example', 'e.example', 'f.example'];
  const methods = ['0xa9059cbb', '0x095ea7b3', '0x12345678'], tos = ['0x' + '3'.repeat(40), '0x' + '4'.repeat(40)];
  const SANCT = '0x' + '5'.repeat(40);
  let approvalSeq = 0;
  const genRadar = (rand, n, from, to, ids) => {
    const ts = Array.from({ length: n }, () => (rand() < 0.55 ? to - Math.floor(rand() * 26 * HOUR) : from + Math.floor(rand() * (to - from)))).sort((a, b) => a - b);
    for (let i = 1; i < ts.length; i++) if (rand() < 0.07) ts[i] -= Math.floor(rand() * 20 * 60_000);
    return ts.map((t) => {
      const at = new Date(t).toISOString(), day = at.slice(0, 10), k = rand();
      const amount = [0.5, 0.92, 0.95, 1, 9.1, 9.5, 9.99, 10, 95, 99, 3.33, 0.1 + rand() * 40][Math.floor(rand() * 12)];
      const extra = () => ({ ...(rand() < 0.3 && { urlKey: ['u1', 'u2', 'u3'][Math.floor(rand() * 3)] }), ...(rand() < 0.3 && { method: methods[Math.floor(rand() * 3)], to: tos[Math.floor(rand() * 2)], chain: rand() < 0.5 ? 'base' : 'base-sepolia' }), ...(rand() < 0.2 && { agentId: rand() < 0.5 ? 'a1' : 'a2' }) });
      if (k < 0.42) {
        const tool = rand() < 0.2 ? 'mpp' : rand() < 0.5 ? 'x402' : 'tx';
        return { at, day, valueUsd: amount, counterparty: rand() < 0.04 ? `new${++approvalSeq}.example` : cps[Math.floor(rand() * cps.length)], memo: `${tool} pay`, tool, ...(tool === 'mpp' && { nonce: `0x${['aa', 'bb', 'cc'][Math.floor(rand() * 3)]}${'0'.repeat(62)}` }), ...extra() };
      }
      if (k < 0.57) return { kind: 'policy_denied', at, day, usd: amount, counterparty: cps[Math.floor(rand() * cps.length)], ...(rand() < 0.15 && { sanctioned: [{ address: SANCT, list: 'OFAC SDN', list_date: '2026-11-01' }] }), ...(rand() < 0.1 && { dropped: 2 }), ...(rand() < 0.05 && { aggregate: true }), ...extra() };
      if (k < 0.67) { const id = `A${(++approvalSeq).toString(16).toUpperCase().padStart(6, '0')}`; ids.push(id); return { kind: 'approval_requested', at, day, approval: id, usd: amount, expiresAt: new Date(t + Math.floor(rand() * 3 * HOUR)).toISOString(), counterparty: cps[Math.floor(rand() * cps.length)], ...extra() }; }
      if (k < 0.75 && ids.length) { const id = ids[Math.floor(rand() * ids.length)]; return { kind: 'approval_decided', at, day, approval: id, decision: rand() < 0.6 ? 'approve' : 'deny', useBy: new Date(t + Math.floor(rand() * 2 * HOUR)).toISOString() }; }
      if (k < 0.79 && ids.length) return { kind: 'approval_used', at, day, approval: ids[Math.floor(rand() * ids.length)] };
      if (k < 0.92) return { kind: 'link_auth_failed', at, day, ...(rand() < 0.5 && ids.length && { approval: ids[Math.floor(rand() * ids.length)] }) };
      return { kind: 'session_started', session: `S${Math.floor(rand() * 5)}`, at, day };
    });
  };
  const cfgs = [
    ['default', R.loadRadarConfig({}).cfg],
    ['strict', R.loadRadarConfig({ LEEWAY_RADAR_SPIKE_FACTOR: '1.5', LEEWAY_RADAR_SPIKE_MIN_USD: '1', LEEWAY_RADAR_DENIAL_BURST: '3', LEEWAY_RADAR_NEAR_LIMIT_COUNT: '2', LEEWAY_RADAR_UNUSUAL_HOUR_MIN_HISTORY: '3', LEEWAY_RADAR_EXPIRED_APPROVALS: '1', LEEWAY_RADAR_PRICE_CHANGE_PCT: '5', LEEWAY_RADAR_NEW_COUNTERPARTY_MIN_USD: '1' }).cfg],
    ['quiet', R.loadRadarConfig({ LEEWAY_RADAR_QUIET_HOURS_UTC: '0-7', LEEWAY_RADAR_DENIAL_WINDOW_MIN: '60' }).cfg],
  ];
  const limits = { perTxLimitUsd: 10, microAllowanceUsd: 1, hardCapUsd: 100 };
  let compared = 0, fallback = 0;
  const mismatches = [], rules = new Set();
  const T = Date.parse('2026-12-07T09:00:00.000Z');
  for (let seed = 11; seed <= 20; seed++) {
    const rand = rng(seed), ids = [];
    let lines = chain(genRadar(rand, 250 + Math.floor(rand() * 500), T - 45 * DAY, T, ids));
    fs.writeFileSync(log, lines.join('\n') + '\n');
    let end = T;
    for (let step = 0; step < 4; step++) {
      const maxT = Math.max(...fileEntries().map((e) => Date.parse(e.at)));
      for (const now of [maxT, maxT + 1000, maxT + 5 * HOUR, maxT - 30 * 60_000]) {
        if (now < maxT) fallback++;
        for (const [, cfg] of cfgs) {
          for (const hours of [undefined, 1, 72]) {
            const full = R.detect({ now, hours, cfg, limits, snapshot: P.ledgerSnapshot() });
            const live = R.detectLive({ now, hours, cfg, limits });
            for (const a of full) rules.add(a.rule);
            compared++;
            if (JSON.stringify(full) !== JSON.stringify(live) && mismatches.length < 2) mismatches.push({ seed, step, now, hours, cfg: cfg.quietHours.size ? 'quiet' : cfg.spikeFactor, full: JSON.stringify(full.map((a) => [a.rule, a.key])).slice(0, 400), live: JSON.stringify(live.map((a) => [a.rule, a.key])).slice(0, 400) });
          }
        }
      }
      // append a batch after the head (the incremental path), sometimes reaching back in time
      const more = chain(genRadar(rand, 30 + Math.floor(rand() * 60), end - 2 * HOUR, end + 3 * HOUR, ids), lastOf(lines).hash, lines.length);
      end += 3 * HOUR;
      fs.appendFileSync(log, more.join('\n') + '\n');
      lines = [...lines, ...more];
    }
  }
  const expected = ['first_counterparty', 'spend_spike', 'denial_burst', 'limit_probing', 'new_contract_method', 'unusual_hours', 'x402_price_change', 'approvals_expired', 'link_guessing', 'sanctioned_address', 're_signed_nonce'];
  check(`radar: detectLive == detect over the full verified snapshot (${compared} comparisons, 10 random ledgers, 4 appends each, 3 configs, 3 windows; ${fallback * 9} with future-dated entries)`, mismatches.length === 0, JSON.stringify(mismatches));
  check('radar: the random ledgers exercise every rule', expected.every((r) => rules.has(r)), `missing: ${expected.filter((r) => !rules.has(r)).join(', ')}`);
  // the server pass reads the cache: no ledger bytes re-read beyond the appended ones (the cache keeps no entries, so the
  // pass reads the entries appended since its last pass once more, checked against their chain hashes; the server runs a
  // pass after every append, so first a pass brings the radar's index up to the head, as in the server)
  R.detectLive();
  const orig = fs.readSync;
  let bytes = 0;
  fs.readSync = function (...a) { const n = orig.apply(this, a); bytes += n; return n; };
  try {
    const before = fs.statSync(log).size;
    P.record({ valueUsd: 0.5, counterparty: 'a.example', memo: 'read count' });
    const appended = fs.statSync(log).size - before;
    bytes = 0;
    R.detectLive();
    check('radar: a pass after an append reads at most the appended bytes plus the 64 KiB tail compare', bytes <= appended + 64 * 1024 + 4096, `${bytes} bytes read for ${appended} appended`);
  } finally { fs.readSync = orig; }
}

/* ================= idempotency: the expiry pass stays in budget, a chunk per pass ================= */
{
  fs.mkdirSync(I.idempotencyDir, { recursive: true });
  const old = new Date(Date.now() - 3 * DAY), iso = old.toISOString();
  const K = 5000;
  for (let i = 0; i < K; i++) {
    const scope = I.toolScope(`exp-${Math.floor(i / 1000)}`), key = `old-${i}`, f = I.recordFileForTest(scope, key);
    fs.writeFileSync(f, JSON.stringify({ v: 1, key, scope, tool: 'send_transaction', hash: 'h', state: 'done', startedAt: iso, attemptAt: iso, pid: 0, finishedAt: iso, op: 0, outcome: { status: 'failed', reason: 'stub' } }));
    fs.utimesSync(f, old, old);
  }
  for (let i = 0; i < 50; i++) {
    const scope = I.toolScope('fresh'), key = `new-${i}`, now = new Date().toISOString();
    fs.writeFileSync(I.recordFileForTest(scope, key), JSON.stringify({ v: 1, key, scope, tool: 'send_transaction', hash: 'h', state: 'done', startedAt: now, attemptAt: now, pid: 0, finishedAt: now, op: 0, outcome: { status: 'failed', reason: 'stub' } }));
  }
  fs.writeFileSync(I.metaFileForTest(), JSON.stringify({ op: 10 * I.KEY_TTL_MS, lastAt: Date.now() - 1000, inserts: 0 }));
  const passes = [];
  let r = null;
  for (let i = 0; i < 400; i++) {
    const t = Date.now(); fs.readdirSync(I.idempotencyDir).sort(); const listMs = Date.now() - t;
    r = I.scanForTest(Date.now());
    passes.push({ ...r, listMs });
    if (r.total === 50 && r.cursor == null) break;
  }
  const over = passes.filter((p) => p.ms > Math.max(150, p.listMs) + 60);
  check(`idempotency: every expiry pass stays within its 150 ms budget, the folder listing included (${passes.length} passes over ${K} expired records, slowest ${Math.max(...passes.map((p) => p.ms))} ms)`, over.length === 0, JSON.stringify(over.slice(0, 3)));
  check('idempotency: the first pass stops on budget and leaves a cursor (chunked)', passes[0].cursor != null && passes.length > 1, JSON.stringify(passes[0]));
  check('idempotency: chunk by chunk, every expired record goes and the fresh ones stay', r.total === 50 && fs.readdirSync(I.idempotencyDir).filter((n) => /^[0-9a-f]{16}-[0-9a-f]{32}\.json$/.test(n)).length === 50, JSON.stringify(r));
}

console.log(failed ? `\n${failed} check(s) failed, ${passed} passed` : `\nincremental ledger: all ${passed} checks passed`);
process.exit(failed ? 1 : 0);
