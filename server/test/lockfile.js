// The cross-process file lock (src/lockfile.js), red team AK-1: a lock left empty (a holder killed between creating and
// writing it, or a write that failed) is taken over within a few seconds instead of after LOCK.staleMs; a lock naming
// this process's own pid from before it started (pid reuse) is taken over at once; a live holder is never broken, with
// or without a heartbeat; the lock never appears empty while it is taken and released; the private `.new` files of
// processes that are gone are swept; where hard links fail, the lock is created by an exclusive open, and a write that
// fails leaves no lock behind. Offline; all files live in a temp dir.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-lockfile-'));
const L = await import('../src/lockfile.js');
const lockUrl = pathToFileURL(path.resolve('src', 'lockfile.js')).href;

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const timed = (fn) => { const t = Date.now(); let err = null; try { fn(); } catch (e) { err = e; } return { ms: Date.now() - t, err }; };
const exited = (ch) => new Promise((ok) => (ch.exitCode != null || ch.signalCode != null ? ok() : ch.on('exit', ok)));
const tokenOf = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')).token ?? null; } catch { return null; } };
const leftovers = (d) => fs.readdirSync(d).filter((n) => /\.(new|stale|breaking)$/.test(n));
// a child that takes `file` and holds it for `ms` (with or without a heartbeat), printing "held <token>" once it has it
const holder = (file, ms, beat) => new Promise((ok) => {
  const code = `const L = await import(${JSON.stringify(lockUrl)}); L.withFileLock(() => { process.stdout.write('held\\n'); const end = Date.now() + ${ms}; while (Date.now() < end) { ${beat ? 'L.lockHeartbeat(); ' : ''}Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50); } }, ${JSON.stringify(file)});`;
  const ch = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'inherit'] });
  ch.stdout.on('data', (d) => { if (String(d).includes('held')) ok(ch); });
});

// 1. an empty lock (its holder killed between creating and writing it) is taken over after LOCK.emptyGraceMs, not staleMs
{
  const file = path.join(dir, 'empty.lock');
  fs.writeFileSync(file, '');
  let ran = false;
  const r = timed(() => L.withFileLock(() => { ran = true; }, file));
  check(`an empty lock is taken over within a few seconds (${r.ms} ms; grace ${L.LOCK.emptyGraceMs} ms, stale ${L.LOCK.staleMs} ms)`, ran && !r.err && r.ms >= L.LOCK.emptyGraceMs - 500 && r.ms < L.LOCK.emptyGraceMs + 4000 && !fs.existsSync(file), String(r.err ?? ''));
  fs.writeFileSync(file, '{"pid":');
  const old = (Date.now() - 2 * L.LOCK.emptyGraceMs) / 1000;
  fs.utimesSync(file, old, old);
  const r2 = timed(() => L.withFileLock(() => {}, file));
  check('an unreadable lock older than the grace is taken over at once', !r2.err && r2.ms < 1000 && !fs.existsSync(file), `${r2.ms} ms ${r2.err ?? ''}`);
  check('… and nothing is left beside it', leftovers(dir).length === 0, leftovers(dir).join(', '));
}

// 2. a lock naming this process's own pid, taken before this process started (pid reuse after a crash), is taken at once
{
  const file = path.join(dir, 'own.lock');
  fs.writeFileSync(file, JSON.stringify({ pid: process.pid, host: os.hostname(), token: 'previous-incarnation', started: new Date(Date.now() - process.uptime() * 1000 - 5000).toISOString() }));
  let ran = false;
  const r = timed(() => L.withFileLock(() => { ran = true; }, file));
  check(`a stale lock naming our own pid is taken over at once (${r.ms} ms)`, ran && !r.err && r.ms < 1000 && !fs.existsSync(file), String(r.err ?? ''));
  // our own pid with a start after this process began (another thread of this process took it): not abandoned
  fs.writeFileSync(file, JSON.stringify({ pid: process.pid, host: os.hostname(), token: 'other-thread', started: new Date().toISOString() }));
  const info = { mtimeMs: fs.statSync(file).mtimeMs, owner: JSON.parse(fs.readFileSync(file, 'utf8')), file };
  check('a fresh lock naming our own pid taken after this process started is not abandoned', L.abandoned(info) === false);
  fs.rmSync(file, { force: true });
}

// 3. a live holder is never broken: with a heartbeat, and without one for longer than the empty grace
{
  const file = path.join(dir, 'live.lock');
  for (const beat of [true, false]) {
    const ms = L.LOCK.emptyGraceMs + 2000;
    const ch = await holder(file, ms, beat);
    const t0 = tokenOf(file);
    const saved = L.LOCK.waitMs;
    L.LOCK.waitMs = L.LOCK.emptyGraceMs + 1000;
    const r = timed(() => L.withFileLock(() => {}, file));
    L.LOCK.waitMs = saved;
    check(`a live holder ${beat ? 'with' : 'without'} a heartbeat is not broken: the waiter gives up (${r.ms} ms), the lock is still the holder's`, r.err?.code === 'ELOCKBUSY' && t0 && tokenOf(file) === t0, String(r.err ?? 'taken'));
    let ran = false;
    const r2 = timed(() => L.withFileLock(() => { ran = true; }, file));
    check(`… a waiter that waits longer gets it once the holder releases it (${r2.ms} ms)`, ran && !r2.err && !fs.existsSync(file), String(r2.err ?? ''));
    await exited(ch);
  }
}

// 4. the lock never appears empty: a reader polls it while four processes take and release it in a loop
{
  const file = path.join(dir, 'busy.lock');
  const code = `const L = await import(${JSON.stringify(lockUrl)}); for (let i = 0; i < 150; i++) L.withFileLock(() => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1); }, ${JSON.stringify(file)});`;
  const kids = Array.from({ length: 4 }, () => spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: 'ignore' }));
  let reads = 0, empty = 0, done = false;
  Promise.all(kids.map(exited)).then(() => { done = true; });
  while (!done) {
    for (let i = 0; i < 200; i++) {
      let s = null;
      try { s = fs.readFileSync(file, 'utf8'); } catch { /* not held right now */ }
      if (s === null) continue;
      reads++;
      try { JSON.parse(s); } catch { empty++; }
    }
    await new Promise((r) => setImmediate(r));
  }
  check(`the lock is never seen empty or partly written while taken and released (${reads} reads of a held lock)`, reads > 0 && empty === 0 && kids.every((k) => k.exitCode === 0), `${empty} empty or partial`);
  check('… and the processes leave nothing behind', !fs.existsSync(file) && leftovers(dir).length === 0, leftovers(dir).join(', '));
}

// 5. a breaker sweeps the private files of processes that are gone, and leaves a live process's alone
{
  const file = path.join(dir, 'sweep.lock');
  const dead = Number(spawnSync(process.execPath, ['-e', 'console.log(process.pid)']).stdout.toString().trim());
  const deadNew = `${file}.${dead}.${'ab'.repeat(12)}.new`;
  fs.writeFileSync(deadNew, JSON.stringify({ pid: dead, host: os.hostname(), token: 'ab'.repeat(12), started: new Date().toISOString() }));
  const ch = await holder(path.join(dir, 'other.lock'), 3000, true);
  const liveNew = `${file}.${ch.pid}.${'cd'.repeat(12)}.new`;
  fs.writeFileSync(liveNew, JSON.stringify({ pid: ch.pid, host: os.hostname(), token: 'cd'.repeat(12), started: new Date().toISOString() }));
  fs.writeFileSync(file, JSON.stringify({ pid: dead, host: os.hostname(), token: 'dead-holder', started: new Date().toISOString() }));
  let ran = false;
  L.withFileLock(() => { ran = true; }, file);
  check('a breaker removes the private file a dead process left and keeps a live process\'s', ran && !fs.existsSync(deadNew) && fs.existsSync(liveNew) && !fs.existsSync(file));
  fs.rmSync(liveNew, { force: true });
  await exited(ch);
}

// 6. no hard links: an exclusive open and a write; a write that fails leaves no lock behind
{
  const sub = fs.mkdtempSync(path.join(dir, 'nolink-'));
  const file = path.join(sub, 'x.lock');
  const link = fs.linkSync, write = fs.writeSync;
  fs.linkSync = () => { throw Object.assign(new Error('operation not supported'), { code: 'ENOTSUP' }); };
  let inside = null;
  try { L.withFileLock(() => { inside = tokenOf(file); }, file); } finally { fs.linkSync = link; }
  check('without hard links the lock is created by an exclusive open, with its owner in it', typeof inside === 'string' && !fs.existsSync(file) && leftovers(sub).length === 0, leftovers(sub).join(', '));
  fs.writeSync = () => { throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' }); };
  let err = null;
  try { L.withFileLock(() => {}, file); } catch (e) { err = e; } finally { fs.writeSync = write; }
  check('a write that fails removes the lock it created before the error is thrown', err?.code === 'ENOSPC' && !fs.existsSync(file), String(err ?? 'no error'));
  let ran = false;
  L.withFileLock(() => { ran = true; }, file);
  check('… and the next caller takes the lock at once', ran && !fs.existsSync(file));
}

fs.rmSync(dir, { recursive: true, force: true });
console.log(failed ? `\n${failed} check(s) failed` : '\nall lock file checks passed');
process.exit(failed ? 1 : 0);
